import {createHash} from 'node:crypto'
import {join} from 'node:path'
import {atomicWrite,readRegular} from '../../src/runtime/files.js'

export const inject=['channels','runtimePaths']
export const channelIngressControl=1

const publicFields=new Set(['enabled','channelId','receivePaused','feishu_app_id','feishu_app_secret_env','feishu_bot_open_id','feishu_domain','feishu_listen','feishu_writes_authorized'])
// 固定版本 SDK 的默认 HTTP 实例没有超时，握手只在显式传入超时后才会放弃；心跳看门狗单位是秒，未设置即不检测静默断线。
const requestTimeoutMs=15000,handshakeTimeoutMs=15000,pingTimeoutSec=30
const failure=(code,detail,properties={})=>Object.assign(new Error(detail?`${code}: ${detail}`:code),{code,...properties})
const identifier=(value,code)=>{if(typeof value!=='string'||!value.trim()||value.length>256)throw failure(code);return value}
const content=text=>JSON.stringify({text})
const parseText=(raw,code)=>{
  let value
  try{value=JSON.parse(raw)}catch{throw failure(code)}
  if(value===null||typeof value!=='object'||Array.isArray(value)||typeof value.text!=='string')throw failure(code)
  return value.text
}
const sentAt=value=>{
  const milliseconds=Number(value)
  return Number.isFinite(milliseconds)&&milliseconds>0?new Date(milliseconds).toISOString():undefined
}
const assertApi=(response,operation)=>{
  if(!response||response.code!==undefined&&response.code!==0)throw failure('FEISHU_API_ERROR',`${operation} (${response?.code??'no-response'}${response?.msg?`: ${response.msg}`:''})`)
  return response.data??response
}
// 平台以业务码或 4xx 明确拒绝时才视为未发送；超时、断线、5xx 等效果不明的情况保持未知。
const explicitRejection=(response,httpStatus)=>Number.isInteger(response?.code)&&response.code!==0&&Number.isInteger(httpStatus)&&httpStatus<500&&!/timeout|timed out|超时/iu.test(typeof response?.msg==='string'?response.msg:'')
const sendRejection=(response,operation,envelope,httpStatus)=>Object.assign(failure('CHANNEL_SEND_REJECTED',`${operation} (${response.code}${response.msg?`: ${String(response.msg).slice(0,512)}`:''})`),{
  knownNotSent:true,retryable:false,origin:'feishu_api',operation,serverErrorCode:String(response.code),
  proof:{kind:'channel-send-rejected',origin:'feishu_api',operation,platformCode:response.code,platformMessage:typeof response.msg==='string'?response.msg.slice(0,512):'',httpStatus,
    conversationId:envelope.conversationId,...envelope.replyToMessageId?{replyToMessageId:envelope.replyToMessageId}:{replyToMessageId:null},idempotencyKey:envelope.deliveryKey}})
const deliveryUuid=(channelId,deliveryKey)=>{
  const hex=createHash('sha256').update(JSON.stringify(['feishu',channelId,identifier(deliveryKey,'FEISHU_DELIVERY_KEY_INVALID')])).digest('hex').slice(0,32)
  return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`
}
const mentionedText=envelope=>{
  const ids=[...new Set([...envelope.recipientIds??[],...envelope.replyToParticipantId?[envelope.replyToParticipantId]:[]])]
  const mentions=[...envelope.atAll?['all']:[],...ids].map(id=>`<at user_id="${identifier(id,'FEISHU_RECIPIENT_INVALID')}"></at>`).join('')
  return mentions?`${mentions} ${envelope.text}`:envelope.text
}

function settings(config,env){
  for(const key of Object.keys(config))if(!publicFields.has(key))throw failure('FEISHU_CONFIG_INVALID',key)
  const secretEnv=config.feishu_app_secret_env??'FEISHU_APP_SECRET'
  if(!/^[A-Z_][A-Z0-9_]*$/.test(secretEnv))throw failure('FEISHU_CONFIG_INVALID','feishu_app_secret_env')
  if(config.receivePaused!==undefined&&typeof config.receivePaused!=='boolean'||config.feishu_listen!==undefined&&typeof config.feishu_listen!=='boolean'||config.feishu_writes_authorized!==undefined&&typeof config.feishu_writes_authorized!=='boolean')throw failure('FEISHU_CONFIG_INVALID')
  if(!['feishu','lark'].includes(config.feishu_domain??'feishu'))throw failure('FEISHU_CONFIG_INVALID','feishu_domain')
  const appSecret=env[secretEnv]
  if(typeof appSecret!=='string'||!appSecret)throw failure('FEISHU_CREDENTIALS_REQUIRED',secretEnv)
  // SDK 对格式不符的 appId 只打日志并直接返回，不触发任何连接回调，因此在配置阶段拒绝。
  const appId=identifier(config.feishu_app_id,'FEISHU_APP_ID_REQUIRED')
  if(!/^cli_[0-9a-fA-F]{16}$/.test(appId))throw failure('FEISHU_APP_ID_INVALID')
  return {channelId:identifier(config.channelId,'FEISHU_CHANNEL_ID_INVALID'),appId,appSecret,botOpenId:config.feishu_bot_open_id===undefined?undefined:identifier(config.feishu_bot_open_id,'FEISHU_BOT_OPEN_ID_INVALID'),domain:config.feishu_domain??'feishu',listen:config.feishu_listen===true,writesAuthorized:config.feishu_writes_authorized===true,receivePaused:config.receivePaused===true}
}

export function apply(ctx,config,dependencies={}){
  if(config.enabled!==true)return
  const options=settings(config,dependencies.env??process.env),pending=new Set()
  let sdk,client,ws,botOpenId=options.botOpenId,closed=false,paused=options.receivePaused,stopPromise,clientPromise,state='idle',lastError,reconnectTimer,reconnectAttempts=0
  const cursorKey=createHash('sha256').update(JSON.stringify([options.channelId,options.domain,options.appId])).digest('hex')
  const cursorFile=ctx.runtimePaths?.state&&join(ctx.runtimePaths.state,'channels','feishu',cursorKey+'.json')
  const cursors=new Map(),unresolved=new Set(),admissions=new Set()
  let cursorLoad,cursorWrites=Promise.resolve(),cursorDirty=false,recovery,needsRecovery=true,recoveryError,recoveryEpoch=0
  const loadCursors=()=>cursorLoad??=(async()=>{
    const saved=cursorFile?await readRegular(cursorFile):undefined
    for(const [id,type,at,gaps]of saved===undefined?[]:JSON.parse(saved))cursors.set(id,{type,at,gaps:new Map(gaps)})
  })()
  const advanceCursor=(id,type,at,{onlyNew=false,failed,accepted,advance=true}={})=>{
    if(!Number.isSafeInteger(at)||at<=0)return Promise.resolve()
    const operation=cursorWrites.then(async()=>{
      const prior=cursors.get(id)
      if(prior&&onlyNew&&!cursorDirty)return
      const gaps=new Map(prior?.gaps)
      const changed=failed!==undefined?gaps.get(failed)!==at:accepted!==undefined&&gaps.has(accepted)
      if(failed!==undefined)gaps.set(failed,at)
      else if(accepted!==undefined)gaps.delete(accepted)
      let through=Math.max(prior?.at??at,advance?at:0)
      for(const missingAt of gaps.values())through=Math.min(through,missingAt)
      for(const item of admissions)if(item.conversationId===id)through=Math.min(through,item.at)
      if(prior?.at===through&&!changed&&!cursorDirty)return
      cursors.set(id,{type,at:through,gaps})
      cursorDirty=true
      if(cursorFile)await atomicWrite(cursorFile,JSON.stringify([...cursors].map(([key,row])=>[key,row.type,row.at,...row.gaps.size?[[...row.gaps]]:[]]))+'\n')
      cursorDirty=false
    })
    cursorWrites=operation.catch(error=>log('warn','CURSOR_FAILED',{code:error?.code??error?.name}))
    return operation
  }
  const loadSdk=async()=>sdk??=dependencies.sdk??await import('@larksuiteoapi/node-sdk')
  const getClient=()=>clientPromise??=(async()=>{
    const api=await loadSdk()
    // SDK 默认 HTTP 实例不设超时：取 token 或读 Bot 信息在黑洞连接上会一直挂起，渠道会停在 connecting 且永不进入重建。
    api.defaultHttpInstance.defaults.timeout=requestTimeoutMs
    return client=new api.Client({appId:options.appId,appSecret:options.appSecret,domain:options.domain==='lark'?api.Domain.Lark:api.Domain.Feishu})
  })()
  const requireSend=()=>{if(closed||!options.writesAuthorized)throw Object.assign(failure('FEISHU_CHANNEL_WRITES_DISABLED'),{knownNotSent:true})}
  const getMessage=async messageId=>{
    const api=await getClient(),response=await api.im.message.get({path:{message_id:identifier(messageId,'FEISHU_MESSAGE_ID_INVALID')},params:{user_id_type:'open_id'}}),data=assertApi(response,'read message')
    const item=data.items?.find(candidate=>candidate.message_id===messageId)
    if(!item)throw failure('FEISHU_MESSAGE_NOT_FOUND')
    if(item.msg_type!=='text')throw failure('FEISHU_MESSAGE_TYPE_UNSUPPORTED')
    const conversationId=identifier(item.chat_id,'FEISHU_MESSAGE_SCOPE_INVALID'),senderId=identifier(item.sender?.id,'FEISHU_MESSAGE_SENDER_INVALID'),parentId=item.parent_id??item.upper_message_id
    return {messageId,conversationId,senderId,text:parseText(item.body?.content,'FEISHU_MESSAGE_CONTENT_INVALID'),...sentAt(item.create_time)?{sentAt:sentAt(item.create_time)}:{},...parentId?{quotedMessage:{messageId:parentId}}:{}}
  }
  const readMessage=async source=>{
    const message=await getMessage(source.messageId)
    if(message.conversationId!==source.conversationId)throw failure('FEISHU_MESSAGE_SCOPE_MISMATCH')
    return message
  }
  // SDK 对已处理的事件不打日志：每条事件在这里留痕，否则"已收到并处理"与"平台未推送"在日志里无法区分。只记标识与处理结果，不记消息正文。
  const log=(level,code,fields={})=>ctx.logger?.[level]?.(`FEISHU_${code} ${JSON.stringify({channelId:options.channelId,...fields})}`)
  const eventFacts=data=>{const message=data?.message;return {messageType:message?.message_type,chatType:message?.chat_type,senderType:data?.sender?.sender_type,...message?.message_id?{messageId:message.message_id}:{}}}
  const outcome=result=>Object.fromEntries(['ok','duplicate','accepted','processing','reason'].filter(key=>result?.[key]!==undefined).map(key=>[key,result[key]]))
  // 会话名称只用于展示和按名称定位：群名读群信息，单聊读对方名字。后台查询，不阻塞接收；
  // 无权限或查不到就保持未命名。结果缓存一小时，同一会话的并发查询合并为一次。
  const names=new Map(),nameLookups=new Map(),nameTtlMs=3600*1000
  const resolveName=(conversationId,type,openId)=>{
    const cached=names.get(conversationId)
    if((cached&&Date.now()-cached.at<nameTtlMs)||nameLookups.has(conversationId))return
    const work=(async()=>{
      let name
      try{
        const api=await getClient(),response=type==='chat-room'?await api.im.chat.get({path:{chat_id:conversationId}}):await api.contact.v3.user.get({path:{user_id:openId},params:{user_id_type:'open_id'}})
        if(response?.code===0)name=type==='chat-room'?response.data?.name:response.data?.user?.name
      }catch{/* 名称查不到不影响接收 */}
      names.set(conversationId,{name:typeof name==='string'&&name.trim()?name.trim().slice(0,128):undefined,at:Date.now()})
    })().finally(()=>nameLookups.delete(conversationId))
    nameLookups.set(conversationId,work)
  }
  const receiveEvent=async(data,{history=false}={})=>{
    if(closed)throw failure('FEISHU_CHANNEL_CLOSED')
    const message=data?.message,sender=data?.sender
    if(message?.message_type!=='text'||!['p2p','group'].includes(message.chat_type)||sender?.sender_type!=='user'){log('info','EVENT_SKIPPED',{reason:'unsupported',...eventFacts(data)});return}
    const type=message.chat_type==='p2p'?'chat':'chat-room',mentions=(message.mentions??[]).map(mention=>mention.id?.open_id).filter(id=>typeof id==='string'&&id),mentionedAgent=botOpenId!==undefined&&mentions.includes(botOpenId)
    const text=parseText(message.content,'FEISHU_MESSAGE_CONTENT_INVALID')
    if(!text.trim()){log('info','EVENT_SKIPPED',{reason:'empty',...eventFacts(data)});return}
    // 群文本不按 @ 过滤：是否关联任务或回复由 Router 结合 mentionedAgent 判断。
    const input={type,channelId:options.channelId,conversationId:identifier(message.chat_id,'FEISHU_CONVERSATION_ID_INVALID'),senderId:identifier(sender.sender_id?.open_id,'FEISHU_SENDER_ID_INVALID'),messageId:identifier(message.message_id,'FEISHU_MESSAGE_ID_INVALID'),text,...sentAt(message.create_time)?{sentAt:sentAt(message.create_time)}:{},...message.parent_id?{quotedMessage:{messageId:message.parent_id}}:{},...(type==='chat-room'||mentions.length)?{mentions,mentionedAgent}:{}}
    const facts={type,conversationId:input.conversationId,messageId:input.messageId,senderId:input.senderId}
    const {conversationId,messageId}=input,at=Date.parse(input.sentAt)
    const admission=!history&&Number.isFinite(at)?{conversationId,at}:undefined
    if(admission)admissions.add(admission)
    const checkpoint=fields=>advanceCursor(conversationId,message.chat_type,at,fields)
    let result
    try{
      if(!history&&!cursors.has(conversationId))await checkpoint({onlyNew:true})
      if(paused){if(!history)log('info','EVENT_PAUSED',{...eventFacts(data)});return}
      resolveName(conversationId,type,input.senderId)
      try{result=await ctx.channels.receive(input)}
      catch(error){
        if(error?.code!=='CHANNEL_MESSAGE_ID_CONFLICT'){
          if(!history)await checkpoint({failed:messageId,advance:false})
          log('warn','EVENT_FAILED',{...facts,code:error?.code??error?.name});throw error
        }
        await checkpoint({accepted:messageId,advance:false})
        if(!history)throw error
        return
      }
      if(!history&&result?.ok===false&&result.processing!=='ignored')
        await checkpoint({failed:messageId,advance:false})
    }finally{if(admission)admissions.delete(admission)}
    if(result?.ok===true||result?.processing==='ignored'){
      const advance=!history&&!needsRecovery&&!recovery&&!unresolved.has(conversationId)
      const write=checkpoint({accepted:messageId,advance})
      if(history)await write;else write.catch(()=>{})
    }
    log('info','EVENT_RECEIVED',{...facts,...outcome(result),ingress:history?'backfill':'live'})
    return result
  }
  const onEvent=data=>{
    const work=receiveEvent(data);pending.add(work)
    work.finally(()=>pending.delete(work)).catch(()=>{})
    return work
  }
  const restoreMessages=()=>{
    if(closed||paused||state!=='ready'||recovery)return recovery
    if(!cursors.size){needsRecovery=false;return}
    needsRecovery=true
    const epoch=recoveryEpoch
    const interrupted=()=>closed||paused||state!=='ready'||epoch!==recoveryEpoch
    recovery=(async()=>{
      await cursorWrites
      const through=Date.now()
      for(const [conversationId,{type,at}]of [...cursors]){
        if(interrupted())return
        try{
          const api=await getClient()
          let token
          for(;;){
            const response=await api.im.message.list({params:{container_id_type:'chat',container_id:conversationId,
              start_time:String(Math.max(0,Math.floor(at/1000)-1)),end_time:String(Math.floor(through/1000)),sort_type:'ByCreateTimeAsc',
              page_size:50,...token?{page_token:token}:{}}})
            const page=assertApi(response,'list missed messages')
            for(const item of page.items??[]){
              if(interrupted())return
              if(item.chat_id!==conversationId||item.deleted||item.sender?.sender_type!=='user'||item.sender.id_type!=='open_id')continue
              const result=await receiveEvent({sender:{sender_type:'user',sender_id:{open_id:item.sender.id}},
                message:{message_id:item.message_id,chat_id:conversationId,chat_type:type,message_type:item.msg_type,
                  content:item.body?.content,create_time:item.create_time,parent_id:item.parent_id,
                  mentions:(item.mentions??[]).map(entry=>({id:{open_id:entry.id}}))}},{history:true})
              if(result?.ok===false&&result.processing!=='ignored')throw failure('FEISHU_HISTORY_INGRESS_FAILED')
            }
            if(!page.has_more)break
            if(!page.page_token||page.page_token===token)throw failure('FEISHU_HISTORY_CURSOR_INVALID')
            token=page.page_token
          }
          if(interrupted())return
          await advanceCursor(conversationId,type,through)
          unresolved.delete(conversationId)
        }catch(error){
          unresolved.add(conversationId)
          log('warn','HISTORY_RECOVERY_FAILED',{conversationId,code:error?.code??error?.name})
        }
      }
      recoveryError=unresolved.size?'FEISHU_HISTORY_RECOVERY_FAILED':undefined
      needsRecovery=false
    })().catch(error=>{recoveryError='FEISHU_HISTORY_RECOVERY_FAILED';log('warn','HISTORY_RECOVERY_FAILED',{code:error?.code??error?.name})})
      .finally(()=>{recovery=undefined;if(epoch!==recoveryEpoch)restoreMessages()})
    return recovery
  }
  const start=async()=>{
    if(!options.listen||closed)return
    await loadCursors()
    const api=await loadSdk(),instance=await getClient()
    if(botOpenId===undefined){
      const response=await instance.request({method:'GET',url:'/open-apis/bot/v3/info'}),data=assertApi(response,'read bot info')
      botOpenId=identifier(data.bot?.open_id??response.bot?.open_id,'FEISHU_BOT_OPEN_ID_INVALID')
    }
    if(closed)return
    const eventDispatcher=new api.EventDispatcher({}).register({'im.message.receive_v1':onEvent})
    // 状态只跟随 SDK 生命周期：start() 只发起连接、不等握手，首次握手成功以 onReady 为准。
    // 重连责任：会话内断线由 SDK 自动重连，插件不监听断线自行重连；只有初始化失败，或 SDK
    // 明确终止（onError，此时它的重连循环已经结束）时，插件才按退避重建会话，两者不会同时进行。
    // 握手卡住和心跳丢失同样交给 SDK 的重连循环：handshakeTimeoutMs 到期按可重试失败重试；
    // pingTimeout 秒内没有任何入站帧就断开并触发 onReconnecting，重试耗尽后才是 onError。
    ws=new api.WSClient({appId:options.appId,appSecret:options.appSecret,domain:options.domain==='lark'?api.Domain.Lark:api.Domain.Feishu,handshakeTimeoutMs,wsConfig:{pingTimeout:pingTimeoutSec},
      onReady:()=>{if(!closed){reconnectAttempts=0;state='ready';lastError=undefined;log('info','CHANNEL_READY');restoreMessages()}},
      onReconnecting:()=>{if(!closed){state='reconnecting';needsRecovery=true;recoveryEpoch++;log('info','CHANNEL_RECONNECTING')}},
      onReconnected:()=>{if(!closed){state='ready';log('info','CHANNEL_RECONNECTED');restoreMessages()}},
      onError:error=>{if(!closed)rebuild('long connection stopped','FEISHU_WS_FAILED',String(error?.message??error))}})
    await ws.start({eventDispatcher})
    if(closed)await ws.close({force:true})
  }
  const rebuild=(subject,code,detail)=>{
    const socket=ws;ws=undefined;socket?.close({force:true})
    state='error';needsRecovery=true;recoveryEpoch++;lastError={code,message:detail.slice(0,300)}
    if(closed)return
    const delay=Math.min(60000,5000*2**Math.min(4,reconnectAttempts++))
    ctx.logger?.warn?.(`Feishu channel ${options.channelId} ${subject}: ${lastError.message}; re-establishing in ${delay}ms`)
    clearTimeout(reconnectTimer)
    reconnectTimer=setTimeout(()=>{reconnectTimer=undefined;connect().catch(()=>{})},delay)
  }
  // 初始化失败只记录在渠道自身状态并按退避重试，不沿 night/ready 阻断 Router、Web 和其他渠道。
  const connect=async()=>{
    if(!options.listen||closed)return
    state='connecting'
    try{await start()}
    catch(error){rebuild('unavailable',error?.code??'FEISHU_CONNECT_FAILED',String(error?.message??error))}
  }
  const unregister=ctx.channels.registerTransport(options.channelId,{
    capabilities:{conversationTypes:['chat','chat-room'],quotedReplies:['chat','chat-room']},
    canSend:()=>!closed&&options.writesAuthorized,
    status:()=>({state,lastError}),
    async send(envelope){
      requireSend()
      const api=await getClient();requireSend()
      const request={msg_type:'text',content:content(mentionedText(envelope)),uuid:deliveryUuid(options.channelId,envelope.deliveryKey)}
      const operation=envelope.replyToMessageId?'im.message.reply':'im.message.create'
      let response
      try{
        response=envelope.replyToMessageId
          ?await api.im.message.reply({path:{message_id:identifier(envelope.replyToMessageId,'FEISHU_MESSAGE_ID_INVALID')},data:request})
          :await api.im.message.create({params:{receive_id_type:'chat_id'},data:{...request,receive_id:identifier(envelope.conversationId,'FEISHU_CONVERSATION_ID_INVALID')}})
      }catch(error){
        const status=error?.response?.status,body=error?.response?.data
        if(explicitRejection(body,status))throw sendRejection(body,operation,envelope,status)
        throw Object.assign(failure('FEISHU_SEND_UNKNOWN',`${operation}: ${error?.code??error?.message??'transport failure'}`),{cause:error})
      }
      if(explicitRejection(response,200))throw sendRejection(response,operation,envelope,200)
      const data=assertApi(response,'send message'),messageId=identifier(data.message_id,'FEISHU_SEND_RECEIPT_INVALID')
      if(data.chat_id!==undefined&&data.chat_id!==envelope.conversationId)throw failure('FEISHU_SEND_SCOPE_MISMATCH')
      return {messageId,conversationId:envelope.conversationId}
    },
    async readback(envelope,notification){
      const messageId=notification.ack?.messageId??notification.ack?.sendReceipt?.messageId
      if(messageId===undefined)return
      const message=await getMessage(messageId)
      if(message.conversationId!==envelope.conversationId)throw failure('FEISHU_READBACK_SCOPE_MISMATCH')
      return message
    },
    readMessage
  })
  const ingressControl={
    version:1,backfill:'history',
    get available(){return !closed&&options.listen},
    getStatus(){
      if(closed||!options.listen)return {state:'unavailable',errorCode:closed?'CHANNEL_PLUGIN_NOT_READY':'CHANNEL_INGRESS_LISTEN_DISABLED'}
      if(paused)return {state:'paused',errorCode:null}
      if(recoveryError&&!recovery)return {state:'error',errorCode:recoveryError}
      if(!recovery&&[...cursors.values()].some(row=>row.gaps.size))return {state:'error',errorCode:'FEISHU_HISTORY_INGRESS_GAP'}
      return {state:state==='ready'&&!recovery?'receiving':'recovering',errorCode:null}
    },
    // 暂停只拦新事件，已接纳的接收继续跑完；长连接保持不断，恢复后只收后续消息（无法补拉）。
    async setPaused(value){
      if(typeof value!=='boolean')throw failure('FEISHU_CONFIG_INVALID')
      if(!ingressControl.available)throw failure('CHANNEL_INGRESS_CONTROL_UNAVAILABLE')
      paused=value
      if(paused){needsRecovery=true;recoveryEpoch++;await Promise.allSettled([...pending])}
      else restoreMessages()
      return ingressControl.getStatus()
    }
  }
  // "已应用"与健康只认 channels.plugins 里的登记（设置端口、Web 卡片与 CLI 同源）：只注册 transport 会被判为配置未应用、健康未报告。
  // healthy 只凭 SDK 的 onReady 置位；未开监听时没有连接，按已就绪但未监听报告。
  const unregisterPlugin=ctx.channels.registerPlugin(options.channelId,{get health(){
    if(closed)return {healthy:false,state:'stopped',listening:false}
    if(state==='ready')return {healthy:true,state:'ready',listening:true}
    if(state==='error')return {healthy:false,state:'error',listening:false,...lastError?.code?{lastError:lastError.code}:{}}
    if(!options.listen)return {healthy:false,state:'ready',listening:false}
    return {healthy:false,state:state==='reconnecting'?'recovering':'starting',listening:false}
  },conversationDisplayName:context=>names.get(context.conversationId)?.name,ingressControl})
  const stop=()=>stopPromise??=(async()=>{
    closed=true;clearTimeout(reconnectTimer);reconnectTimer=undefined
    const socket=ws;ws=undefined
    const results=await Promise.allSettled([...socket?[socket.close({force:true})]:[],...pending,...recovery?[recovery]:[]]);await cursorWrites;unregister();unregisterPlugin()
    const errors=results.filter(result=>result.status==='rejected').map(result=>result.reason)
    if(errors.length)throw new AggregateError(errors,'Feishu channel drain failed')
  })()
  ctx.on('night/ready',()=>{connect().catch(()=>{})})
  ctx.on('night/stopping',stop)
  ctx.effect(()=>stop)
}
