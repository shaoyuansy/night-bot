import {createHash} from 'node:crypto'

export const inject=['channels']

const publicFields=new Set(['enabled','channelId','receivePaused','feishu_app_id','feishu_app_secret_env','feishu_bot_open_id','feishu_domain','feishu_listen','feishu_writes_authorized'])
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
  if(config.receivePaused===true)throw failure('FEISHU_INGRESS_CONTROL_UNSUPPORTED')
  if(!['feishu','lark'].includes(config.feishu_domain??'feishu'))throw failure('FEISHU_CONFIG_INVALID','feishu_domain')
  const appSecret=env[secretEnv]
  if(typeof appSecret!=='string'||!appSecret)throw failure('FEISHU_CREDENTIALS_REQUIRED',secretEnv)
  return {channelId:identifier(config.channelId,'FEISHU_CHANNEL_ID_INVALID'),appId:identifier(config.feishu_app_id,'FEISHU_APP_ID_REQUIRED'),appSecret,botOpenId:config.feishu_bot_open_id===undefined?undefined:identifier(config.feishu_bot_open_id,'FEISHU_BOT_OPEN_ID_INVALID'),domain:config.feishu_domain??'feishu',listen:config.feishu_listen===true,writesAuthorized:config.feishu_writes_authorized===true}
}

export function apply(ctx,config,dependencies={}){
  if(config.enabled!==true)return
  const options=settings(config,dependencies.env??process.env),pending=new Set()
  let sdk,client,ws,botOpenId=options.botOpenId,closed=false,stopPromise,clientPromise
  const loadSdk=async()=>sdk??=dependencies.sdk??await import('@larksuiteoapi/node-sdk')
  const getClient=()=>clientPromise??=(async()=>{
    const api=await loadSdk()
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
  const receiveEvent=async data=>{
    if(closed)throw failure('FEISHU_CHANNEL_CLOSED')
    const message=data?.message,sender=data?.sender
    if(message?.message_type!=='text'||!['p2p','group'].includes(message.chat_type)||sender?.sender_type!=='user')return
    const type=message.chat_type==='p2p'?'chat':'chat-room',mentions=(message.mentions??[]).map(mention=>mention.id?.open_id).filter(id=>typeof id==='string'&&id),mentionedAgent=botOpenId!==undefined&&mentions.includes(botOpenId)
    if(type==='chat-room'&&!mentionedAgent)return
    const text=parseText(message.content,'FEISHU_MESSAGE_CONTENT_INVALID')
    if(!text.trim())return
    await ctx.channels.receive({type,channelId:options.channelId,conversationId:identifier(message.chat_id,'FEISHU_CONVERSATION_ID_INVALID'),senderId:identifier(sender.sender_id?.open_id,'FEISHU_SENDER_ID_INVALID'),messageId:identifier(message.message_id,'FEISHU_MESSAGE_ID_INVALID'),text,...sentAt(message.create_time)?{sentAt:sentAt(message.create_time)}:{},...message.parent_id?{quotedMessage:{messageId:message.parent_id}}:{},...mentions.length?{mentions,mentionedAgent}:{}})
  }
  const onEvent=data=>{
    const work=receiveEvent(data);pending.add(work)
    work.finally(()=>pending.delete(work)).catch(()=>{})
    return work
  }
  const start=async()=>{
    if(!options.listen||closed)return
    const api=await loadSdk(),instance=await getClient()
    if(botOpenId===undefined){
      const response=await instance.request({method:'GET',url:'/open-apis/bot/v3/info'}),data=assertApi(response,'read bot info')
      botOpenId=identifier(data.bot?.open_id??response.bot?.open_id,'FEISHU_BOT_OPEN_ID_INVALID')
    }
    if(closed)return
    const eventDispatcher=new api.EventDispatcher({}).register({'im.message.receive_v1':onEvent})
    ws=new api.WSClient({appId:options.appId,appSecret:options.appSecret,domain:options.domain==='lark'?api.Domain.Lark:api.Domain.Feishu})
    await ws.start({eventDispatcher})
  }
  const unregister=ctx.channels.registerTransport(options.channelId,{
    capabilities:{conversationTypes:['chat','chat-room'],quotedReplies:['chat','chat-room']},
    canSend:()=>!closed&&options.writesAuthorized,
    async send(envelope){
      requireSend()
      const api=await getClient();requireSend()
      const request={msg_type:'text',content:content(mentionedText(envelope)),uuid:deliveryUuid(options.channelId,envelope.deliveryKey)}
      const response=envelope.replyToMessageId
        ?await api.im.message.reply({path:{message_id:identifier(envelope.replyToMessageId,'FEISHU_MESSAGE_ID_INVALID')},data:request})
        :await api.im.message.create({params:{receive_id_type:'chat_id'},data:{...request,receive_id:identifier(envelope.conversationId,'FEISHU_CONVERSATION_ID_INVALID')}})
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
  const stop=()=>stopPromise??=(async()=>{
    closed=true
    const socket=ws;ws=undefined
    const results=await Promise.allSettled([...socket?[socket.close({force:true})]:[],...pending]);unregister()
    const errors=results.filter(result=>result.status==='rejected').map(result=>result.reason)
    if(errors.length)throw new AggregateError(errors,'Feishu channel drain failed')
  })()
  ctx.on('night/ready',start)
  ctx.on('night/stopping',stop)
  ctx.effect(()=>stop)
}
