import {MAX_TASK_ATTACHMENT_BYTES} from '../../tasks/material-limits.js'
import {dwsEnvironment,dwsAccountPolicy} from './dws-environment.js'
import {join} from 'node:path'
import {createDwsAdapter,formatDwsGroupReplyText,formatDwsReplyText} from '../../../packages/dingtalk-core/dws-adapter.js'
import {createNodeDwsRunner} from '../../../packages/dingtalk-core/dws-runner.js'
import {messageTimestamp,normalizeHistoryMessage,startDwsBridge} from '../../../packages/dingtalk-core/dws-bridge.js'
import {sendWorkflowNotification,notificationOpenTaskId} from '../../../packages/dingtalk-core/group-message.js'
import {readTaskNotificationDelivery,readOperatorNotificationDelivery,recallOperatorNotification} from '../../../packages/dingtalk-core/task-notification-readback.js'
import {readTaskFileDelivery} from '../../../packages/dingtalk-core/task-final-delivery.js'
import {createNativeDwsObserver,nativeDwsCommands,nativeDwsObservation} from '../../../packages/dingtalk-core/native-dws-send.js'
import {privateDirectory,atomicWrite,withLock,failure} from '../../runtime/files.js'
import {prepareSecrets} from '../../runtime/paths.js'
import {dingtalkBindingKey} from './dingtalk-config.js'
import {resolveDingtalkBinding,verifyDingtalkBinding,searchDingtalkRecipients,resolveTarget} from './dingtalk-binding.js'
import {dingtalkChannelPaths,openDingtalkIngress,assertDingtalkStoragePath,assertDingtalkTargetSwitch,readDingtalkBinding} from './dingtalk-storage.js'
import {hash} from '../../memory/format.js'
import {dingtalkIngressAdapter,dingtalkInputFingerprint,isBoundPrivateAuthor,retainedDingtalkDuplicate,readExactDingtalkMessages} from './dingtalk-ingress.js'
import {observeDwsLogin} from './dingtalk-auth.js'
export {validateConfig} from './dingtalk-config.js'
export const name='night-channel-dingtalk-dws',inject=['channels','runtimePaths']
export const channelLifecycle=1
export const channelIngressControl=1
/** Optional channel plugin; retaining the attributed rich CLI adapter/bridge
 * keeps history, subscriptions, media/docs/files and receipt recovery available. */
export async function apply(ctx,config={},dependencies={}){
  if(config.enabled!==true)return
  const channelId=config.channelId,paths=ctx.runtimePaths
  if(!channelId||!config.profile||!['chat','chat-room'].includes(config.conversationType))throw failure('DINGTALK_PLUGIN_NORMALIZED_CONFIG_REQUIRED')
  if(config.receivePaused!==undefined&&typeof config.receivePaused!=='boolean')throw failure('DINGTALK_SETTINGS_INVALID')
  config={...config,receivePaused:config.receivePaused===true}
  if(paths.mode!=='portable')throw failure('DINGTALK_PORTABLE_LAYOUT_REQUIRED')
  const {privateHome,workspace,cache,bindingFile,ingressFile}=dingtalkChannelPaths(paths,channelId,config.storageKey)
  const accountPolicy=dwsAccountPolicy(config.accountMode)
  const environment=dwsEnvironment(paths,privateHome,cache,{accountMode:accountPolicy.mode,...dependencies.environment?{inherited:dependencies.environment}:{}})
  for(const directory of [...accountPolicy.mode==='private'?[privateHome,join(privateHome,'config'),join(privateHome,'keychain')]:[],workspace,cache])await privateDirectory(directory)
  const runnerFor=cwd=>dependencies.runner?{...dependencies.runner,cwd}:createNodeDwsRunner({executable:config.executable??'dws',cwd,env:environment}),runner=runnerFor(workspace)
  let app,adapter,stopBridge,ingressStore,stopAuthObserver,progressReader,readyBound=false,terminal=false,closed=false,cursorError=false,deferredReadError,targetValidated=false
  let health={healthy:false,configured:true,state:'starting'},startTail=Promise.resolve(),settingsTail=Promise.resolve(),ingressTail=Promise.resolve()
  const ingressCalls=new Set()
  const readSavedBinding=async()=>{
    const saved=await readDingtalkBinding(bindingFile)
    if(saved&&config.binding&&(Object.keys(saved).some(key=>saved[key]!==config.binding[key])||Object.keys(config.binding).some(key=>saved[key]!==config.binding[key])))throw failure('DINGTALK_BINDING_CHANGED')
    return saved
  }
  const bind=async()=>{
    await assertDingtalkStoragePath(paths,bindingFile)
    await assertDingtalkStoragePath(paths,ingressFile)
    await withLock(bindingFile+'.lock',async()=>{
      const saved=await readSavedBinding()
      const binding=await resolveDingtalkBinding({...config,binding:saved??config.binding},{runner,onDisplayName:name=>{config.conversationName=name}})
      if(saved===undefined)await atomicWrite(bindingFile,JSON.stringify(binding)+'\n')
      Object.assign(config,{profile:binding.profile,binding,groupId:config.conversationType==='chat-room'?binding.conversationId:undefined,groups:config.conversationType==='chat-room'?[binding.conversationId]:[],directPeers:config.conversationType==='chat'?[binding.peerId]:[],assistantActorId:binding.actorId})
    })
    adapter=createDwsAdapter({enabled:true,writesAuthorized:config.writesAuthorized===true,profile:config.profile,runner})
    progressReader=Object.freeze({module:new URL('./dingtalk-progress-reader.js',import.meta.url).href,
      options:{channelId,type:config.conversationType,conversationId:config.binding.conversationId,profile:config.profile,
        executable:config.executable??'dws',cwd:workspace,paths:{temp:paths.temp},privateHome,cache,accountMode:accountPolicy.mode}})
  }
  let closing,preparing,unregister=()=>{},unregisterPlugin=()=>{},stopObserver=()=>{},stopOperator
  const stop=()=>closing??=(async()=>{
    closed=true
    const errors=[]
    for(const action of [()=>preparing,()=>stopAuthObserver?.(),()=>startTail,()=>settingsTail,()=>stopBridge?.setIngressPaused(true),()=>stopBridge?.(),()=>Promise.allSettled([...ingressCalls]),()=>ingressStore?.drain()])try{await action()}catch(error){errors.push(error)}
    if(errors.length)throw new AggregateError(errors,'DINGTALK_SHUTDOWN_FAILED')
    await stopObserver();await prepareSecrets(paths)
    unregister();unregisterPlugin();stopOperator?.()
  })()
  dependencies.registerStopAndDrain?.(stop)
  ctx.effect(()=>stop,'DWS channel shutdown');ctx.on('night/stopping',stop)
  const privatePeers=config.operatorNotifications===true?config.operatorPeers:[]
  const normalize=(raw,fallback)=>{const value=normalizeHistoryMessage({...raw,conversationId:raw.conversationId??raw.groupId,createTime:raw.createTime??raw.occurredAt},fallback);if(value.quotedMessage){value.quotedMessage.text=value.quotedMessage.content??'';const sender=raw.quotedMessage?.senderOpenDingTalkId??raw.quotedMessage?.senderId;if(sender)value.quotedMessage.senderOpenDingTalkId=sender}return value}
  const assertTarget=(conversationId,type=config.conversationType)=>{if(closed)throw failure('DINGTALK_CHANNEL_DISABLED');if(!readyBound)throw failure('DINGTALK_CHANNEL_NOT_READY');if(conversationId!==config.binding.conversationId||type!==config.conversationType)throw failure('DINGTALK_TARGET_NOT_BOUND')}
  const assertCorrectionTarget=(envelope,notification,messageId,action)=>{
    if(!envelope.directRecipient)return assertTarget(envelope.conversationId,envelope.type)
    const {directRecipient,channelDestination}=notification.payload??{}
    const receipt=notification.receipt
    if(action!=='recall'||notification.kind!=='cross-channel-reply'||notification.state!=='delivered'||
      envelope.type!=='chat'||channelDestination?.type!=='chat'||channelDestination.channelId!==envelope.channelId||
      channelDestination.conversationId!==envelope.conversationId||!directRecipient?.peerId||
      directRecipient.peerId!==envelope.directRecipient.peerId||directRecipient.accountId!==config.binding.actorId||
      envelope.directRecipient.accountId!==config.binding.actorId||!messageId||
      receipt?.messageId!==messageId||receipt.conversationId!==envelope.conversationId)
      throw failure('DINGTALK_TARGET_NOT_BOUND')
  }
  const requireSend=()=>{if(!readyBound||!config.enabled||closed)throw failure('DINGTALK_CHANNEL_DISABLED')}
  const typed=(notification,envelope)=>({...notification,payload:{...notification.payload,conversationId:envelope.conversationId,sourceMessageId:envelope.replyToMessageId,replyToMessageId:envelope.replyToMessageId,actorId:envelope.replyToParticipantId??envelope.senderId,replyToSenderOpenDingTalkId:envelope.replyToParticipantId,atOpenDingTalkIds:envelope.recipientIds,text:envelope.text}})
  const notifications={canDisclose:()=>readyBound&&!closed&&config.enabled&&config.writesAuthorized===true,
    send:notification=>{requireSend();if(notification.payload.audience!=='operator')assertTarget(notification.payload.conversationId);return notification.payload.audience==='operator'?adapter.sendSelfIntent({userId:notification.payload.recipientUserId,text:notification.payload.text,idempotencyKey:notification.id,taskId:notification.taskId,humanRequestId:notification.payload.humanRequestId}):sendWorkflowNotification(adapter,notification)},
    readback:notification=>notification.payload.audience==='operator'?readOperatorNotificationDelivery(adapter,notification):readTaskNotificationDelivery(adapter,notification,{senderActorId:config.assistantActorId}),
    sendFile:(_notification,file)=>{if(file.size>MAX_TASK_ATTACHMENT_BYTES)throw failure('CHANNEL_FILE_DELIVERY_TOO_LARGE');requireSend();assertTarget(_notification.payload.conversationId);return createDwsAdapter({enabled:true,writesAuthorized:config.writesAuthorized===true,profile:config.profile,runner:runnerFor(file.directory)}).sendGroupFile({groupId:_notification.payload.conversationId,fileName:file.fileName,idempotencyKey:_notification.id})},
    readbackFile:notification=>readTaskFileDelivery(adapter,notification),querySendStatus:id=>adapter.querySendStatus(id),recall:notification=>recallOperatorNotification(adapter,notification)}
  // Operator notifications also participate in this channel's authority gate
  // and join barrier, even though they do not carry a conversation envelope.
  for(const method of ['send','sendFile','readback','readbackFile','querySendStatus','recall']){
    const invoke=notifications[method]
    notifications[method]=(...args)=>{
      ctx.channels.assertLifecycle(channelId,{read:['readback','readbackFile','querySendStatus'].includes(method)})
      return ctx.channels.trackChannelCall(channelId,()=>invoke(...args))
    }
  }
  const inBoundScope=context=>readyBound&&context?.channelId===channelId&&context.type===config.conversationType&&context.conversationId===config.binding.conversationId
  const outboundAccountKey=account=>account.corpId&&account.actorId?hash(JSON.stringify(['dingtalk-dws',account.corpId,account.actorId])):undefined
  unregister=ctx.channels.registerTransport(channelId,{outboundAccountKey:()=>readyBound&&config.binding?outboundAccountKey(config.binding):undefined,canSend:()=>readyBound&&!closed&&config.enabled&&config.writesAuthorized===true,
    resolveRecipient:async ({type,by,target})=>{
      requireSend()
      const account=config.binding
      const selection=by==='name'?{[type==='chat'?'userName':'groupName']:target}:{[type==='chat'?'openDingTalkId':'groupId']:target}
      return {...await resolveTarget(runner,{conversationType:type,...selection},account),accountId:account.actorId,accountKey:outboundAccountKey(account)}
    },
    searchRecipients:args=>{requireSend();return searchDingtalkRecipients(runner,config.binding.profile,args)},
    progressMessageReader:context=>!closed&&inBoundScope(context)?progressReader:undefined,
    formatNewReplyText:config.conversationType==='chat-room'?formatDwsGroupReplyText:formatDwsReplyText,
    privatePeer:input=>inBoundScope(input)&&input.type==='chat'&&isBoundPrivateAuthor(config.binding,input.senderId)?config.binding.peerId:undefined,
    capabilities:{account:accountPolicy,privateSubscription:{scope:'explicit-peers',peerCount:privatePeers.length+(config.conversationType==='chat'?1:0)},conversationTypes:[config.conversationType],files:[config.conversationType],maxAttachmentSendBytes:MAX_TASK_ATTACHMENT_BYTES,quotedReplies:[config.conversationType],standaloneMarkdown:true},
    send:(envelope,notification)=>{requireSend();if(envelope.directRecipient){if(config.binding.actorId!==envelope.directRecipient.accountId)throw failure("DINGTALK_BOUND_ACCOUNT_CHANGED");return envelope.type==="chat"?adapter.sendDirectIntent({openDingTalkId:envelope.directRecipient.peerId,text:envelope.text,idempotencyKey:notification.id}):sendWorkflowNotification(adapter,typed(notification,envelope))}assertTarget(envelope.conversationId,envelope.type);return envelope.type==='chat'?adapter.sendDirectIntent({openDingTalkId:config.binding.peerId,text:envelope.text,textFormat:notification.payload.textFormat,idempotencyKey:notification.id,conversationId:envelope.conversationId,replyToMessageId:envelope.replyToMessageId,replyToSenderId:envelope.replyToParticipantId??envelope.senderId??config.binding.peerId}):notifications.send(typed(notification,envelope))},
    readback:async(envelope,notification)=>{
      if(envelope.directRecipient){if(config.binding.actorId!==envelope.directRecipient.accountId)return undefined}else assertTarget(envelope.conversationId,envelope.type)
      if(envelope.type!=='chat')return notifications.readback(typed(notification,envelope))
      const receipt=notification.ack??notification.receipt,openTaskId=notificationOpenTaskId(receipt)
      if(!openTaskId){
        const messageId=receipt?.messageId??receipt?.sendReceipt?.messageId??receipt?.sendReceipt?.messageRef?.openMessageId??receipt?.messageRef?.openMessageId??receipt?.result?.openMessageId??receipt?.result?.messageId
        if(messageId)return notifications.readback({...typed(notification,envelope),ack:{...receipt,messageId}})
        return undefined // No send acknowledgement: never infer permission to resend.
      }
      const status=await adapter.querySendStatus(openTaskId),conversationId=status.messageRef?.openConversationId??status.result?.openConversationId,messageId=status.messageRef?.openMessageId??status.result?.openMessageId
      if(status.result?.sendStatus!=='SUCCESS'||conversationId!==envelope.conversationId||!messageId)return undefined
      return {messageId,conversationId,identity:'send-receipt',mentionVerification:'unavailable',observedAt:new Date().toISOString()}
    },
    directoryDirectRecallNamespace:'dingtalk-dws',
    correctionIdentity:()=>readyBound&&!closed?config.binding.actorId:undefined,
    readCorrectionTarget:async(envelope,notification,{messageId})=>{
      requireSend();assertCorrectionTarget(envelope,notification,messageId,'recall')
      if(config.writesAuthorized!==true)throw failure('DINGTALK_CHANNEL_DISABLED')
      const current=await adapter.readMessage(envelope.conversationId,messageId)
      if((current.senderOpenDingTalkId??current.senderId)!==config.binding.actorId)throw failure('DINGTALK_CORRECTION_AUTHOR_MISMATCH')
      return true
    },
    correctMessage:async(envelope,notification,{action,messageId,text})=>{
      requireSend();assertCorrectionTarget(envelope,notification,messageId,action)
      if(config.writesAuthorized!==true)throw failure('DINGTALK_CHANNEL_DISABLED')
      if(action==='edit')return adapter.editMessage({groupId:envelope.conversationId,messageId,text,atOpenDingTalkIds:envelope.recipientIds,atAll:envelope.atAll})
      const response=await adapter.recallMessage(messageId),ack=response.data??response
      if(response.ok===false||ack.recallStatus!=='SUCCESS'&&ack.result?.recallStatus!=='SUCCESS'&&ack.success!==true&&ack.result?.success!==true)
        throw failure('DINGTALK_RECALL_UNCONFIRMED')
      return {messageId,conversationId:envelope.conversationId,recalled:true}
    },
    sendFile:(envelope,notification,file)=>{
      requireSend();assertTarget(envelope.conversationId,envelope.type)
      if(envelope.type!=='chat')return notifications.sendFile(typed(notification,envelope),file)
      return createDwsAdapter({enabled:true,writesAuthorized:config.writesAuthorized===true,profile:config.profile,runner:runnerFor(file.directory)})
        .sendDirectFile({openDingTalkId:config.binding.peerId,fileName:file.fileName,idempotencyKey:notification.id})
    },readbackFile:(envelope,notification)=>{assertTarget(envelope.conversationId,envelope.type);return notifications.readbackFile(typed(notification,envelope))},
    readMessage:async({conversationId,messageId})=>{assertTarget(conversationId);return normalize(await adapter.readMessage(conversationId,messageId),conversationId)},
    readResource:({conversationId,messageId,resource,signal,saveFile})=>{assertTarget(conversationId);return adapter.readMessageResource(conversationId,messageId,resource,{signal,saveFile})},
    readMentioned:({conversationId,messageId,resource})=>{assertTarget(conversationId);return adapter.isMessageMentioned(conversationId,messageId,resource?.occurredAt)}})
  const channelInputFor=(message,retraction)=>({type:config.conversationType,channelId,
    ...config.conversationName?{conversationName:config.conversationName}:{},
    ...message.senderName&&message.senderName.trim()!==message.senderOpenDingTalkId?{senderName:message.senderName}:{},
    conversationId:message.groupId,senderId:message.senderOpenDingTalkId,messageId:message.messageId,text:retraction?'[消息已撤回]':message.text||'[attachment]',
    ...message.occurredAt?{sentAt:message.occurredAt}:{},
    ...retraction?{platformFlags:retraction}:{
      ...typeof message.mentionedAgent==='boolean'?{mentionedAgent:message.mentionedAgent}:{},...message.mentions?{mentions:message.mentions}:{},
      ...message.messageAiSendFlag?{platformFlags:{messageAiSendFlag:message.messageAiSendFlag,automated:message.messageAiSendFlag==='DWS'}}:{},
      ...message.resourceRefs?.length?{resourceRefs:message.resourceRefs}:{},
      ...message.quotedMessage?.messageId?{quotedMessage:{messageId:message.quotedMessage.messageId,text:message.quotedMessage.text??'',...message.quotedMessage.senderOpenDingTalkId?{senderId:message.quotedMessage.senderOpenDingTalkId}:{}}}:{}
    }})
  const markCursorError=()=>{cursorError=true;health={...health,healthy:false,state:'error',lastError:'DINGTALK_CURSOR_PERSIST_FAILED'}}
  const writeCursor=operation=>operation.catch(error=>{markCursorError();throw error})
  const earlyStore=()=>{
    const writer=app.tasks.store?.channelIngress
    if(!writer)throw failure('DINGTALK_INGRESS_RECEIPT_STORE_REQUIRED')
    return writer
  }
  const liveReceipts=new WeakMap()
  const earlyScope=()=>hash(JSON.stringify(['dingtalk-dws',channelId,dingtalkBindingKey(config.binding)]))
  const boundedText=value=>typeof value==='string'?value.slice(0,65536):undefined
  const incomingKey=(message,retraction)=>hash(JSON.stringify([message.messageId,message.text,message.quotedMessage?.messageId,
    message.quotedMessage?.text??message.quotedMessage?.content,retraction&&[retraction.senderId,retraction.at]]))
  const priorIntake=(message,retraction)=>earlyStore().readDeferred?.(earlyScope(),incomingKey(message,retraction),message.messageId)
  const recordIncoming=(message,retraction)=>{
    assertTarget(message.groupId)
    const quote=message.quotedMessage,eventKey=incomingKey(message,retraction)
    const rawActor=message.senderOpenDingTalkId
    // Evidence from the verified subscription, not an authenticated message author.
    const payload={text:boundedText(message.text),actorHint:typeof rawActor==='string'?rawActor.slice(0,256):null,
      actorVerified:typeof rawActor==='string'&&!!rawActor&&message.senderIdentityVerified!==false,
      ...quote?{quote:{messageId:boundedText(quote.messageId),text:boundedText(quote.text??quote.content)}}:{},
      ...retraction?{recall:{senderId:boundedText(retraction.senderId),at:boundedText(retraction.at)}}:{}}
    return earlyStore().record({scope:earlyScope(),eventKey,nativeId:message.messageId,occurredAt:message.occurredAt,payload})
  }
  const recordLive=message=>{liveReceipts.set(message,recordIncoming(message))}
  const disposeIncoming=(eventKey,messageId,state='settled')=>{
    if(eventKey!==undefined)earlyStore().dispose(earlyScope(),eventKey,messageId,state)
  }
  const deferredResult=()=>({accepted:false,processing:'deferred',reason:'CHANNEL_NOTIFICATION_IDENTITY_PENDING'})
  const receiveHistoryMessage=async(raw,{type=config.conversationType,recheck=false,preserveRecorded=false}={})=>{
    const message=normalize(raw,raw.groupId??raw.conversationId)
    if(type!==config.conversationType)throw failure('DWS_CHAT_NOT_AUTHORIZED')
    if(message.groupId!==config.binding.conversationId||!message.messageId)throw failure('DWS_PLUGIN_AUTHENTICATED_IDENTITY_REQUIRED')
    // An IDs-only legacy cursor is not a transport receipt and cannot gain
    // observational authority from retrying its first history projection.
    const retainedIntake=!recheck||priorIntake(message,raw.retraction)?.payload.actorVerified===true
    const eventKey=liveReceipts.get(raw)??recordIncoming(message,raw.retraction)
    if(type==='chat'&&!isBoundPrivateAuthor(config.binding,message.senderOpenDingTalkId))throw failure('DWS_CHAT_NOT_AUTHORIZED')
    if(!message.senderOpenDingTalkId)throw failure('DWS_PLUGIN_AUTHENTICATED_IDENTITY_REQUIRED')
    const sameAccountPrivate=type==='chat'&&message.senderOpenDingTalkId===config.binding.actorId
    if(recheck&&!ingressStore.snapshot().deferredMessages?.some(row=>row.messageId===message.messageId))return
    if(raw.retraction){
      if(typeof raw.retraction.senderId!=='string'||!raw.retraction.senderId||typeof raw.retraction.at!=='string'||!Number.isFinite(Date.parse(raw.retraction.at))
        ||sameAccountPrivate&&(message.senderIdentityVerified===false||raw.retraction.senderId!==config.binding.actorId))throw failure('DINGTALK_RECALL_IDENTITY_INVALID')
    }
    const retraction=raw.retraction?{retracted:true,retractedBy:ctx.channels.identity({...channelInputFor(message),senderId:raw.retraction.senderId}).principal,retractedAt:raw.retraction.at}:undefined
    let channelInput=channelInputFor(message,retraction),identity=ctx.channels.identity(channelInput),verifiedSender=message.senderIdentityVerified!==false
    if(retraction)await writeCursor(ingressStore.recall({messageId:message.messageId,senderId:message.senderOpenDingTalkId,recallerId:raw.retraction.senderId,occurredAt:raw.retraction.at,...verifiedSender?{verifiedSender:true}:{}}))
    return ctx.channels.withInputTarget(identity.envelope,async()=>{
      const consumed=(result,{retracted=channelInput.platformFlags?.retracted===true}={})=>{
        disposeIncoming(eventKey,message.messageId)
        return writeCursor(ingressStore.consumed(message,{retracted})).then(()=>result)
      }
      if(app.tasks.isOwnNotification({groupId:identity.sessionId,messageId:message.messageId}))return consumed({accepted:false,processing:'ignored',reason:'own-notification',channelType:type,conversationId:message.groupId})
      if(sameAccountPrivate&&!verifiedSender){
        // 历史投影没有 open ID；用原消息回读证明同账号作者，再继续接纳。
        const [proof]=await readExactDingtalkMessages(runner,config.binding,[message])
        if(proof.senderOpenDingTalkId!==config.binding.actorId)throw failure('DINGTALK_HISTORY_IDENTITY_INVALID')
        verifiedSender=true
      }
      const {deferredMessages=[],pendingRecalls=[]}=ingressStore.snapshot()
      // 已记录的撤回优先于历史旧正文。
      if(!retraction&&pendingRecalls.some(row=>row.messageId===message.messageId))return deferredResult()
      const context=ctx.channels.groupContext(identity.sessionId),prior=context?.messageFacts?.[message.messageId]
      if(prior){
        channelInput.messageVersion=prior.version??1
        identity=ctx.channels.identity(channelInput)
        const sourceId='im:'+hash(JSON.stringify([identity.sessionId,message.messageId,channelInput.messageVersion]))
        const source=await app.tasks.store?.query({kind:'source.get',sourceId})
        ctx.channels.assertInputTarget(identity.envelope)
        const payloadHash=dingtalkInputFingerprint(identity)
        const needsInboxProof=verifiedSender&&!retraction&&!prior.retracted&&source?.routed===true
          &&source.actorId===identity.principal&&!source.inboxAccountKey&&prior.payloadHash===payloadHash
        const retained=()=>consumed({accepted:false,duplicate:true,processing:'processed',reason:'retained-source',channelType:type,conversationId:message.groupId})
        if(prior.retracted){
          if(source?.retracted)return consumed({accepted:false,duplicate:true,processing:'ignored',reason:'message-retracted',channelType:type,conversationId:message.groupId},{retracted:true})
          // 上下文先于业务账本提交；冷恢复只补完原墓碑，不复活旧正文。
          const sender=context.participants[prior.actorId]
          if(!sender||!prior.retraction)throw failure('DINGTALK_RETRACTION_UNSETTLED')
          channelInput={...channelInputFor({...message,senderOpenDingTalkId:sender,occurredAt:prior.occurredAt},prior.retraction),messageVersion:prior.version}
        }else if(preserveRecorded&&source){
          if(source.actorId!==identity.principal)throw failure('CHANNEL_MESSAGE_ID_CONFLICT')
          if(!needsInboxProof)return retained()
        }else if(prior.payloadHash===payloadHash){
          if(source?.routed===true&&source.actorId===identity.principal&&!needsInboxProof)return retained()
        }else{
          if(!source&&!retraction)throw failure('DINGTALK_MESSAGE_REVISION_UNSETTLED')
          const actorId=source?.actorId??prior.actorId
          if(actorId!==undefined&&actorId!==identity.principal)throw failure('CHANNEL_MESSAGE_ID_CONFLICT')
          const options={quoteSenderIds:[config.binding.actorId,...Object.values(context.participants??{})]}
          if(retainedDingtalkDuplicate(identity,prior,source,options))return retained()
          if(!retraction){
            // 差异事件可能迟到；只以同账号精确回读的当前版本接纳修订。
            const latest=normalize(await adapter.readMessage(config.binding.conversationId,message.messageId),config.binding.conversationId)
            if(latest.groupId!==message.groupId||latest.messageId!==message.messageId||latest.senderOpenDingTalkId!==message.senderOpenDingTalkId)throw failure('DINGTALK_MESSAGE_REVISION_IDENTITY_INVALID')
            verifiedSender=sameAccountPrivate||latest.senderIdentityVerified!==false
            channelInput={...channelInputFor(latest),messageVersion:prior.version??1}
            identity=ctx.channels.identity(channelInput)
            if(retainedDingtalkDuplicate(identity,prior,source,options))return retained()
          }
          if(prior.payloadHash!==dingtalkInputFingerprint(ctx.channels.identity(channelInput)))channelInput.messageVersion=(prior.version??1)+1
        }
      }
      const defer=async(dependsOn,error=failure('CHANNEL_NOTIFICATION_IDENTITY_PENDING'))=>{
        try{
          await writeCursor(ingressStore.deferred(message,dependsOn))
          disposeIncoming(eventKey,message.messageId,'deferred')
        }catch(cause){throw Object.assign(error,{cause})}
        return deferredResult()
      }
      const quoteId=channelInput.quotedMessage?.messageId
      const dependsOn=deferredMessages.find(row=>row.messageId===message.messageId)?.dependsOn??quoteId
      if(!retraction&&dependsOn!==message.messageId&&deferredMessages.some(row=>row.messageId===dependsOn))return defer(dependsOn)
      let result
      try{result=await ctx.channels.receive(channelInput,{deferNotificationIdentity:true,verifiedSender})}
      catch(error){
        if(error.code!=='CHANNEL_NOTIFICATION_IDENTITY_PENDING')throw error
        const held=await defer(undefined,error)
        if(retainedIntake&&!retraction&&!quoteId&&verifiedSender&&message.senderOpenDingTalkId===config.binding.actorId
          &&typeof app.tasks.observeDeferredChannelIngress==='function'){
          try{await app.tasks.observeDeferredChannelIngress({conversationId:identity.sessionId,scope:earlyScope(),eventKey,nativeId:message.messageId})}
          catch{ctx.logger.warn('DINGTALK_INGRESS_EVIDENCE_FAILED')}
        }
        return held
      }
      return consumed(result)
    })
  }
  const enqueueIngress=async(raw,options)=>{
    const operation=ingressTail.then(()=>receiveHistoryMessage(raw,options))
    ingressTail=operation.catch(()=>{})
    ingressCalls.add(operation)
    try{return await operation}finally{ingressCalls.delete(operation)}
  }
  const acceptHistoryMessage=(raw,options)=>{
    if(closed||!app||!readyBound||!config.enabled)return Promise.reject(failure('CHANNEL_PLUGIN_NOT_READY'))
    if(config.receivePaused||health.ingress?.paused)return Promise.reject(failure('CHANNEL_INGRESS_PAUSED'))
    return enqueueIngress(raw,options)
  }
  const receiveRecall=(row,options)=>enqueueIngress({groupId:config.binding.conversationId,messageId:row.messageId,senderOpenDingTalkId:row.senderId,senderIdentityVerified:row.verifiedSender===true,text:'[消息已撤回]',occurredAt:row.occurredAt,retraction:{senderId:row.recallerId,at:row.occurredAt}},options)
  const recoverRecalls=async()=>{
    const {pendingRecalls=[],deferredMessages=[]}=ingressStore.snapshot()
    for(const row of pendingRecalls)if(!deferredMessages.some(item=>item.messageId===row.messageId))await receiveRecall(row)
  }
  let earlyAfter=0
  const retryDeferredIngress=async(conversationId,isCurrent)=>{
    const groupId=ctx.channels.identity({type:config.conversationType,channelId,conversationId,senderId:config.binding.peerId??config.binding.actorId,messageId:'namespace-only',text:'namespace-only'}).sessionId
    let readFailed=false
    const firstReceipts=earlyStore().pending(earlyScope(),earlyAfter)
    earlyAfter=firstReceipts.length===32?firstReceipts.at(-1).sequence:0
    for(const row of firstReceipts){
      if(closed||!isCurrent())return
      const {nativeId:messageId,occurredAt,eventKey}=row
      // The early receipt gives a native identity, not authority to replay the captured body.
      // Old ids-only deferred/recall records still use their original exact recovery below.
      if(ingressStore.snapshot().deferredMessages?.some(item=>item.messageId===messageId)
        ||ingressStore.snapshot().pendingRecalls?.some(item=>item.messageId===messageId)){
        disposeIncoming(eventKey,messageId,'deferred')
        continue
      }
      try{
        if(row.payload.recall){
          const {senderId,at}=row.payload.recall
          if(!row.payload.actorHint||!senderId||!at)throw failure('DINGTALK_RECALL_IDENTITY_INVALID')
          await receiveRecall({messageId,occurredAt:at,senderId:row.payload.actorHint,recallerId:senderId,verifiedSender:row.payload.actorVerified})
        }else{
          const [raw]=await readExactDingtalkMessages(runner,config.binding,[{messageId,occurredAt}])
          if(closed||!isCurrent())return
          const result=await acceptHistoryMessage(raw)
          disposeIncoming(eventKey,messageId,result?.processing==='deferred'?'deferred':'settled')
        }
        if(row.payload.recall)disposeIncoming(eventKey,messageId,ingressStore.snapshot().pendingRecalls?.some(item=>item.messageId===messageId)?'deferred':'settled')
      }catch{readFailed=true;ctx.logger.warn('DINGTALK_DEFERRED_READ_FAILED')}
    }
    for(const {messageId,dependsOn,occurredAt} of ingressStore.snapshot().deferredMessages??[]){
      if(closed||!isCurrent())return
      const {deferredMessages=[],pendingRecalls=[]}=ingressStore.snapshot()
      if(!deferredMessages.some(row=>row.messageId===messageId)||deferredMessages.some(row=>row.messageId===dependsOn))continue
      try{
        const recall=pendingRecalls.find(row=>row.messageId===messageId)
        if(recall){await receiveRecall(recall,{recheck:true});continue}
        if(app.tasks.isOwnNotification({groupId,messageId})){await writeCursor(ingressStore.consumed({messageId,occurredAt}));continue}
        const raw=await adapter.readMessage(conversationId,messageId)
        if(closed||!isCurrent())return
        // The ordinary history projection can omit the verified open ID.
        // Keep the old deferred path; only refine an exact unquoted candidate.
        if(!dependsOn&&(!raw.senderOpenDingTalkId||raw.senderIdentityVerified===false)&&!raw.quotedMessage){
          let exact
          try{[exact]=await readExactDingtalkMessages(runner,config.binding,[{messageId,occurredAt}])}catch{}
          if(closed||!isCurrent())return
          if(exact&&exact.senderOpenDingTalkId===config.binding.actorId&&!exact.quotedMessage
            &&priorIntake(normalize(exact,conversationId))?.payload.actorVerified===true){
            await acceptHistoryMessage(exact,{recheck:true})
            continue
          }
        }
        if(!Number.isFinite(messageTimestamp(raw.createTime??raw.occurredAt)))throw failure('DINGTALK_HISTORY_IDENTITY_INVALID')
        await acceptHistoryMessage(raw,{recheck:true})
      }catch{readFailed=true;ctx.logger.warn('DINGTALK_DEFERRED_READ_FAILED')}
    }
    deferredReadError=readFailed?'DINGTALK_DEFERRED_READ_FAILED':undefined
  }
  const serialize=work=>{const operation=settingsTail.then(work);settingsTail=operation.catch(()=>{});return operation}
  const persistPaused=async()=>{
    const state=ingressStore.snapshot()
    try{await ingressStore.saveBridgeState({...state,paused:true,pausedAt:state.pausedAt??new Date().toISOString()})}
    catch(error){cursorError=true;health={...health,healthy:false,state:'error',lastError:'DINGTALK_CURSOR_PERSIST_FAILED'};throw error}
  }
  const changeIngress=async(paused,{enabled=config.enabled}={})=>{
    const previous=config.receivePaused,wasEnabled=config.enabled
    // A resumed listener may call back immediately. Its persisted bridge gate
    // remains closed until the resume write has succeeded.
    if(!paused)config.receivePaused=false
    if(enabled)config.enabled=true
    try{
      if(stopBridge)await stopBridge.setIngressPaused(!enabled||paused)
      else if(ingressStore&&(paused||!enabled))await persistPaused()
      config.receivePaused=paused
      if(paused)await Promise.allSettled([...ingressCalls])
    }catch(error){config.receivePaused=previous;config.enabled=wasEnabled;throw error}
  }
  const ingressControl={version:1,backfill:'history',
    get available(){return !closed&&config.listen!==false},
    getStatus(){
      if(closed||config.listen===false)return {state:'unavailable',errorCode:closed?'CHANNEL_PLUGIN_NOT_READY':'CHANNEL_INGRESS_LISTEN_DISABLED'}
      if(cursorError||health.state==='error')return {state:'error',errorCode:cursorError?'DINGTALK_CURSOR_PERSIST_FAILED':health.lastError??'DINGTALK_START_FAILED'}
      if(config.receivePaused&&ingressStore?.snapshot().paused)return {state:'paused',errorCode:null}
      if(!config.enabled||!readyBound||!stopBridge)return {state:'unavailable',errorCode:!config.enabled?'DINGTALK_CHANNEL_DISABLED':health.lastError??'DINGTALK_CHANNEL_NOT_READY'}
      if(health.ingress?.paused)return {state:'paused',errorCode:null}
      const groups=health.groups??[]
      if(groups.some(group=>group.backfill?.state==='failed'))return {state:'error',errorCode:'DINGTALK_HISTORY_RECOVERY_FAILED'}
      if(health.ingress?.recovering||!groups.length||groups.some(group=>group.listener?.state!=='ready'||group.backfill?.state!=='ok'||group.backfill?.recoveryRequired))return {state:'recovering',errorCode:null}
      return {state:'receiving',errorCode:null}
    },
    recoverPaused:({pausedAt,checkOnly})=>serialize(async()=>{
      await preparing
      const snapshot=()=>{
        if(closed||!app||!readyBound||!config.enabled||config.conversationType!=='chat-room'||!ingressControl.available)throw failure('CHANNEL_INGRESS_UNAVAILABLE')
        ctx.channels.assertLifecycle(channelId)
        const state=ingressStore.snapshot()
        if(!config.receivePaused||!state.paused||state.pausedAt!==pausedAt||ingressControl.getStatus().state!=='paused')throw failure('CHANNEL_INGRESS_PAUSE_CONFLICT')
        return state
      }
      const state=snapshot(),within=row=>Date.parse(row.occurredAt)<Date.parse(pausedAt)
      const pending=(state.deferredMessages??[]).filter(within)
      const recalls=new Set((state.pendingRecalls??[]).map(row=>row.messageId))
      await verifyDingtalkBinding(config,{runner})
      const rows=await readExactDingtalkMessages(runner,config.binding,pending.filter(row=>!recalls.has(row.messageId)),{before:pausedAt})
      snapshot()
      const report={pausedAt,checkOnly,selected:pending.length,verified:rows.length,sameAccount:rows.filter(row=>row.senderOpenDingTalkId===config.binding.actorId).length,accepted:0,deduplicated:0,remaining:pending.length}
      if(checkOnly)return report
      // Only the operator's durable paused candidates may enter the normal ingestion chain.
      for(const row of rows){
        const current=snapshot()
        if(current.pendingRecalls?.some(item=>item.messageId===row.messageId))continue
        const outcome=await enqueueIngress(row,{recheck:true,preserveRecorded:true})
        if(outcome?.accepted)report.accepted++
        else if(outcome?.duplicate||outcome?.reason==='own-notification')report.deduplicated++
      }
      report.remaining=(snapshot().deferredMessages??[]).filter(within).length
      return report
    }),
    setPaused:paused=>serialize(async()=>{
      if(typeof paused!=='boolean')throw failure('DINGTALK_SETTINGS_INVALID')
      if(!ingressControl.available)throw failure('CHANNEL_INGRESS_CONTROL_UNAVAILABLE')
      await preparing
      if(closed||!app||!ingressStore)throw failure('CHANNEL_PLUGIN_NOT_READY')
      if(!paused&&readyBound&&config.enabled)await verifyDingtalkBinding(config,{runner})
      await changeIngress(paused)
      return ingressControl.getStatus()
    }),
  }
  const plugin={channelId,get bindingIdentity(){return config.binding?{...config.binding}:undefined},get bindingActive(){return readyBound&&!closed},get name(){return config.name??channelId},get enabled(){return config.enabled},
    ingressControl,
    setEnabled:enabled=>serialize(async()=>{
      if(typeof enabled!=='boolean')throw failure('DINGTALK_ENABLED_INVALID')
      if(closed||!app)throw failure('CHANNEL_PLUGIN_NOT_READY')
      if(enabled)await verifyDingtalkBinding(config,{runner})
      await changeIngress(config.receivePaused,{enabled})
      config.enabled=enabled
      return {enabled:config.enabled,health:plugin.health}
    }),
    updateLive:settings=>serialize(async()=>{
      if(closed||!app)throw failure('CHANNEL_PLUGIN_NOT_READY')
      if(typeof settings.enabled!=='boolean'||typeof settings.writesAuthorized!=='boolean'||settings.receivePaused!==undefined&&typeof settings.receivePaused!=='boolean')throw failure('DINGTALK_SETTINGS_INVALID')
      if(settings.enabled&&!config.enabled)await verifyDingtalkBinding(config,{runner})
      const receivePaused=settings.receivePaused??config.receivePaused
      if(settings.enabled!==config.enabled||receivePaused!==config.receivePaused)await changeIngress(receivePaused,{enabled:settings.enabled})
      Object.assign(config,{name:settings.name,enabled:settings.enabled,writesAuthorized:settings.writesAuthorized})
      if(readyBound)adapter=createDwsAdapter({enabled:true,writesAuthorized:config.writesAuthorized,profile:config.profile,runner})
      return {enabled:config.enabled,health:plugin.health}
    }),
    updateSettings:settings=>serialize(async()=>{
      if(!settings||Object.keys(settings).some(key=>!['name'].includes(key))||settings.name!==undefined&&(typeof settings.name!=='string'||!settings.name.trim()))throw failure('DINGTALK_SETTINGS_INVALID')
      if(settings.name!==undefined)config.name=settings.name
      return {enabled:config.enabled,name:config.name??channelId}
    }),accountPolicy,get adapter(){return adapter},notifications,acceptHistoryMessage,get channelDisplayName(){return config.name??channelId},conversationDisplayName:context=>!closed&&inBoundScope(context)?config.conversationName:undefined,commands:nativeDwsCommands,observation:nativeDwsObservation,createObserver:options=>createNativeDwsObserver({...options,resolveNotificationScope:notification=>{
    const context=ctx.channels.groupContext(notification.payload?.conversationId)
    if(!inBoundScope(context)||context.type==='chat'&&!ctx.channels.targetMatches(context,{type:'chat',conversationId:config.binding.conversationId,peerId:config.binding.peerId}))return
    return {channelId,conversationId:context.conversationId,senderId:config.binding.actorId,querySendStatus:id=>adapter.querySendStatus(id)}
  }}),get health(){const {groups,...value}=health,deferredCount=ingressStore?.snapshot().deferredMessages?.length??0;return {...value,deferredCount,...deferredCount&&deferredReadError?{deferredReadError}:{},...groups?{conversations:groups.map(({groupId,...entry})=>({conversationId:groupId,...entry}))}:{}}},get accountDirectory(){return accountPolicy.mode==='private'?privateHome:undefined}}
  unregisterPlugin=ctx.channels.registerPlugin(channelId,plugin)
  stopObserver=ctx.channels.registerOperationObserver(channelId,plugin);stopOperator=config.operatorNotifications===true?ctx.channels.registerOperatorNotifications(channelId,notifications):undefined
  plugin.stopAndDrain=stop
  const startBridge=async()=>{
    if(closed)return
    await recoverRecalls()
    const contextId=ctx.channels.identity({type:config.conversationType,channelId,conversationId:config.binding.conversationId,senderId:config.binding.peerId??'namespace-only',messageId:'namespace-only',text:'namespace-only'}).sessionId
    const retained=ctx.channels.groupContext(contextId)
    for(const [messageId,fact]of Object.entries(retained?.messageFacts??{}))if(fact.retracted){
      await receiveHistoryMessage({groupId:config.binding.conversationId,messageId,senderOpenDingTalkId:retained.participants[fact.actorId],text:'[消息已撤回]',occurredAt:fact.occurredAt})
    }
    if(config.listen===false){health={healthy:false,configured:true,state:'ready',listening:false};return}
    if(config.receivePaused||!config.enabled)await persistPaused()
    const groups=[config.binding.conversationId],keyOf=groupId=>ctx.channels.identity({type:config.conversationType,channelId,conversationId:groupId,senderId:config.conversationType==='chat'?config.binding.peerId:'namespace-only',messageId:'namespace-only',text:'namespace-only'}).sessionId
    const facade=new Proxy(app.runtime,{get(target,key){
      if(key==='listGroups')return()=>groups.map(group=>facade.getGroup(typeof group==='string'?group:group.groupId))
      if(key==='getGroup')return groupId=>{const data=target.getGroup(keyOf(groupId)),context=ctx.channels.groupContext(keyOf(groupId));return {...data,groupId,messages:(data?.messages??[]).map(message=>({...message,senderOpenDingTalkId:context?.participants[message.senderOpenDingTalkId]??message.senderOpenDingTalkId})),outbox:data?.outbox??[]}}
      if(key==='ingest')return raw=>acceptHistoryMessage(raw)
      if(key==='isOwnNotification')return raw=>app.tasks.isOwnNotification({...raw,groupId:keyOf(raw.groupId)})
      if(key==='isWorkflowGroup')return()=>false
      if(key==='onGroupSubscribed'||key==='onGroupUnsubscribed'||key==='onOutboxAppended')return()=>()=>{}
      if(key==='isTaskSessionMode')return()=>true
      if(key==='taskSessionNotifications')return true
      return Reflect.get(target,key)
    }})
    const {paused,pausedAt,recoveryFromAt}=ingressStore.snapshot(),ingressState={paused,pausedAt,recoveryFromAt}
    const ingressFrom=({recovering})=>{
      const state=ingressStore.snapshot()
      const earlier=(left,right)=>left&&(!right||Date.parse(left)<=Date.parse(right))?left:right
      const from=earlier(state.recoveryFromAt,health.groups?.[0]?.backfill?.recoveryFromAt)
      if(!recovering)return from
      const anchor=(state.deferredMessages??[]).reduce((time,row)=>earlier(time,row.occurredAt),state.consumedAt)
      return earlier(from,anchor&&new Date(Math.max(0,Date.parse(anchor)-30_000)).toISOString())
    }
    const completeGroupRange=async(_id,range)=>{
      await recoverRecalls()
      await writeCursor(ingressStore.completedRange(range))
      if(!(Date.parse(ingressStore.snapshot().backfillThroughAt??'')>=Date.parse(range.end)))throw failure('DINGTALK_HISTORY_RECOVERY_FAILED')
    }
    stopBridge=startDwsBridge({privatePeerIds:privatePeers,operatorRepliesEnabled:config.operatorNotifications===true,runtime:facade,adapter:{...dingtalkIngressAdapter(adapter,config,{runner,getFromAt:ingressFrom,retryDeferredIngress,completeGroupRange,onRecall:acceptHistoryMessage,beforeRangeRead:recoverRecalls}),recordIncoming:recordLive},logger:{info:()=>{},warn:()=>ctx.logger.warn('DWS_CHANNEL_IO_FAILED'),error:()=>ctx.logger.warn('DWS_CHANNEL_IO_FAILED')},humanUserId:config.humanUserId,currentDwsUserName:config.currentUserName,ingressState,saveIngressState:state=>ingressStore.saveBridgeState(state).catch(error=>{cursorError=true;health={...health,healthy:false,state:'error',lastError:'DINGTALK_CURSOR_PERSIST_FAILED'};throw error}),onHealthChange:value=>{health={...value,configured:true,state:closed?'stopped':cursorError?'error':value.ingress?.paused?'paused':value.ingress?.recovering?'recovering':'listening',...cursorError?{healthy:false,lastError:'DINGTALK_CURSOR_PERSIST_FAILED'}:{}}}})
    // Shutdown also writes a paused checkpoint. Only the Host-selected user
    // preference keeps a new process paused; ordinary restarts resume recovery.
    // Explicit operator-approval subscriptions remain a separate control path.
    if(ingressState.paused&&!config.receivePaused&&config.enabled)await stopBridge.setIngressPaused(false)
  }
  const attemptStart=()=>{
    const operation=startTail.then(async()=>{
      if(closed||readyBound||terminal)return
      try{
        const prepare=async()=>{
          if(config.storageKey!==undefined)await assertDingtalkTargetSwitch(paths,channelId,config.binding)
          await bind()
          if(closed)throw failure('DINGTALK_CHANNEL_DISABLED')
          ingressStore??=await openDingtalkIngress(paths,channelId,{storageKey:config.storageKey,fromAt:app.config.resident.taskSessions.ingressEpoch})
        }
        if(config.storageKey!==undefined&&!targetValidated){
          const binding=config.binding
          await assertDingtalkStoragePath(paths,bindingFile)
          const includeAllScopes=await readSavedBinding()===undefined
          await app.tasks.withChannelTargetSwitch({channelId,includeAllScopes,nextTarget:{type:binding.conversationType,conversationId:binding.conversationId,peerId:binding.peerId}},prepare,{activate:true,publish:()=>{readyBound=true}})
        }else{await prepare();readyBound=true}
        await serialize(startBridge)
        ctx.logger.info?.('DINGTALK_CHANNEL_BOUND '+JSON.stringify({channelId,conversationType:config.conversationType}))
      }catch(error){
        readyBound=false
        if(error.code==='DINGTALK_AUTH_REQUIRED'){health={healthy:false,configured:true,state:'waiting-auth',lastError:'DINGTALK_AUTH_REQUIRED'};ctx.logger.info?.('DINGTALK_CHANNEL_WAITING_AUTH '+JSON.stringify({channelId}))}
        else{terminal=true;health={healthy:false,configured:true,state:'error',lastError:typeof error.code==='string'&&/^[A-Z_]+$/.test(error.code)?error.code:'DINGTALK_START_FAILED'};ctx.logger.warn(health.lastError)}
      }
    })
    startTail=operation.catch(()=>{})
    return operation
  }
  plugin.start=async(application,options={})=>{
    targetValidated=options.targetValidated===true
    if(closed)return
    app=application
    // Repeated ready events must retain the same observer and its shutdown handle.
    preparing??=(async()=>{
      try{
        ingressStore=await openDingtalkIngress(paths,channelId,{storageKey:config.storageKey,fromAt:app.config.resident.taskSessions.ingressEpoch})
        if(config.receivePaused)await persistPaused()
        if(closed)return
        stopAuthObserver=await (dependencies.observeLogin??observeDwsLogin)(environment,{onLogin:attemptStart,onError:error=>{if(!readyBound){terminal=true;health={healthy:false,configured:true,state:'error',lastError:error.code}}else ctx.logger.warn(error.code)}})
      }catch(error){terminal=true;health={healthy:false,configured:true,state:'error',lastError:typeof error.code==='string'?error.code:'DINGTALK_AUTH_OBSERVATION_FAILED'}}
    })()
    await preparing
    await attemptStart()
  }
  ctx.on('night/ready',application=>plugin.start(application))
}
