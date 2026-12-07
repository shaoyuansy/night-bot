import {join} from 'node:path'
import {atomicWrite,readRegular,withLock,failure} from '../runtime/files.js'
import {hash} from '../memory/format.js'
import {assertConversationReply,assertNoConversationReplySecrets} from './message-safety.js'
import {notificationAudience} from '../../packages/dingtalk-core/group-notification.js'

const digestOf=items=>hash(JSON.stringify(items))

export function createMessageCorrection({channels,query,prepareReply,stateDirectory}){
 const ready=context=>{
  const transport=context&&channels.transports.get(context.channelId)
  if(!transport?.correctMessage||!transport.readCorrectionTarget||!transport.correctionIdentity?.()||transport.canSend?.()===false)
   throw failure('CHANNEL_CORRECTION_UNAVAILABLE')
  return {context,identity:transport.correctionIdentity(),directoryDirectRecallNamespace:transport.directoryDirectRecallNamespace}
 }
 const correctionFile=(from,receipt)=>join(stateDirectory,'channels','message-corrections',digestOf([from.identity,from.context.conversationId,receipt.messageId])+'.json')
 const isRecordedRecall=rows=>Object.values(rows).some(row=>['recalled','replacement-queued'].includes(row.state))
 const find=async({notificationId,messageId})=>{
  if((notificationId===undefined)===(messageId===undefined))throw failure('CHANNEL_CORRECTION_TARGET_REQUIRED')
  const matches=messageId===undefined?[]:await query('notification.by-message-id',{messageId})
  return notificationId!==undefined?await query('notification.get',{notificationId}):matches.length===1?matches[0]:undefined
 }
 const authenticate=source=>{
  const to=ready(channels.groupContext(source.groupId)),participants=to.context.participants
  const principal=Object.hasOwn(participants,source.actorId)?participants[source.actorId]:undefined
  return {to,principal}
 }
 const directTarget=(payload,receipt,{to,principal},originalRequester=false)=>{
   const direct=payload.directRecipient
   const destination=payload.channelDestination
   if(destination?.type!=='chat'||!destination.channelId||!destination.conversationId||
      !receipt.conversationId||receipt.conversationId!==destination.conversationId)
    throw failure('CHANNEL_CORRECTION_RECEIPT_MISMATCH')
   const from=ready(destination)
   if(!from.directoryDirectRecallNamespace||from.directoryDirectRecallNamespace!==to.directoryDirectRecallNamespace||
      !principal||!direct.peerId||(!originalRequester&&principal!==to.identity&&principal!==direct.peerId)||!direct.accountId||direct.accountId!==from.identity||from.identity!==to.identity)
    throw failure('CHANNEL_CORRECTION_SOURCE_MISMATCH')
   return from
 }
 const boundPrivateTarget=(payload,receipt,{to,principal})=>{
  const from=ready(channels.groupContext(payload.conversationId))
  if(from.context.type!=='chat'||!from.directoryDirectRecallNamespace||
     from.directoryDirectRecallNamespace!==to.directoryDirectRecallNamespace||
     principal!==to.identity||from.identity!==to.identity||
     !receipt.conversationId||receipt.conversationId!==from.context.conversationId)
   throw failure('CHANNEL_CORRECTION_SOURCE_MISMATCH')
  return from
 }
 const privateRecipientScope=(recipient,requester)=>{
  if(requester.principal!==requester.to.identity)
   throw failure('CHANNEL_CORRECTION_SOURCE_MISMATCH')
  const normal=x=>x?.trim().normalize('NFKC').toLowerCase()
  const target=normal(recipient)
  const matches=(channels.routerDeliveryTargets?.()??[]).filter(x=>x.conversationType==='chat'&&
   [x.channelId,x.channelName,x.conversationName].some(value=>normal(value)===target))
  if(matches.length!==1)throw failure('CHANNEL_CORRECTION_RECIPIENT_UNRESOLVED')
  const binding=ready(channels.groupContext(matches[0].scopeId))
  if(binding.identity!==requester.to.identity||binding.directoryDirectRecallNamespace!==requester.to.directoryDirectRecallNamespace)
   throw failure('CHANNEL_CORRECTION_SOURCE_MISMATCH')
  return matches[0]
 }
 const connectedTarget=async(payload,receipt,{to,principal},target,action)=>{
  const oldGroup=payload.conversationId
   const origin=payload.sourceId&&await query('source.get',{sourceId:payload.sourceId})
   const from=ready(channels.groupContext(oldGroup))
   const senderRecall=action==='recall'&&principal===to.identity&&from.context.type==='chat'
   if(senderRecall)boundPrivateTarget(payload,receipt,{to,principal})
   if(!origin||origin.groupId!==oldGroup||!principal||from.identity!==to.identity
      ||!senderRecall&&from.context.participants[origin.actorId]!==principal||action==='edit'&&oldGroup!==target)
    throw failure('CHANNEL_CORRECTION_SOURCE_MISMATCH')
   if(receipt.conversationId&&receipt.conversationId!==from.context.conversationId)
    throw failure('CHANNEL_CORRECTION_RECEIPT_MISMATCH')
   return from
 }
 const correct=async function({source,notificationId,messageId,action,text,recipientActorIds,generation},exec,validate){
  if(!['edit','recall','recall-and-resend'].includes(action))throw failure('CHANNEL_CORRECTION_INVALID')
  const old=await find({notificationId,messageId})
  notificationId=old?.id
  const payload=old?.payload,oldGroup=payload?.conversationId,target=source.groupId,receipt=old?.receipt
  const direct=old?.kind==='cross-channel-reply'&&payload?.directRecipient
  if(!(['router-reply','platform-reply'].includes(old?.kind)||direct)||old.state!=='delivered'||!receipt?.messageId||!oldGroup||
     payload.artifact||payload.artifactFiles?.length||payload.taskDelivery||payload.audience==='operator')
   throw failure('CHANNEL_CORRECTION_DELIVERED_TEXT_REQUIRED')
  const {to,principal}=authenticate(source)
  let from
  if(direct){
   // Directory deliveries have no subscribed source conversation. Authorize
   // the exact recipient or original requester for a known send receipt.
   if(action!=='recall')throw failure('CHANNEL_CORRECTION_DIRECT_RECALL_ONLY')
   const originId=payload.crossChannelRequest?.sourceId
   const origin=principal!==payload.directRecipient.peerId&&originId?await query('source.get',{sourceId:originId}):undefined
   const originalRequester=origin?.groupId===source.groupId&&origin.actorId===source.actorId
   from=directTarget(payload,receipt,{to,principal},originalRequester)
  }else from=await connectedTarget(payload,receipt,{to,principal},target,action)
  if(action!=='recall-and-resend'&&recipientActorIds!==undefined)
   throw failure('CHANNEL_CORRECTION_AUDIENCE_REQUIRES_RESEND')
  if(action==='recall'&&text!==undefined)throw failure('CHANNEL_CORRECTION_TEXT_INVALID')
  const recipients=action==='recall'?[]:action==='edit'?notificationAudience(payload).recipientActorIds??[]
   :recipientActorIds??(to.context.type==='chat-room'?[source.actorId]:[])
  if(new Set(recipients).size!==recipients.length||recipients.some(id=>!Object.hasOwn(to.context.participants,id)))
   throw failure('CHANNEL_CORRECTION_RECIPIENT_MISMATCH')
  if(action!=='recall'){
   if(typeof text!=='string'||!text.trim()||text.length>8000||text.includes('<@'))throw failure('CHANNEL_CORRECTION_TEXT_INVALID')
   assertConversationReply(text,[notificationId,oldGroup,target,receipt.messageId,principal,...recipients,...recipients.map(id=>to.context.participants[id])])
   assertNoConversationReplySecrets(text)
  }
  const selection=digestOf([source.sourceId,source.version]),digest=digestOf([notificationId,action,text,recipients])
  const key=digestOf([from.identity,from.context.conversationId,receipt.messageId])
  const file=correctionFile(from,receipt)
  const replacementId='channel-correction:'+digestOf([key,selection])
  return withLock(file+'.lock',async()=>{
   await validate()
   exec.signal?.throwIfAborted()
   const rows=JSON.parse(await readRegular(file)??'{}'),prior=rows[selection]
   if(prior&&prior.digest!==digest)throw failure('CHANNEL_CORRECTION_CONFLICT')
   if(prior?.state==='edited')return {state:'edited'}
   if(action==='recall'&&isRecordedRecall(rows))return {state:'recalled',notificationId}
   if(prior?.state==='replacement-queued'){
    const replacement=await query('notification.get',{notificationId:replacementId})
    return {state:replacement?.state==='delivered'?'replacement-delivered':'replacement-queued',notificationId:replacementId}
   }
   if(prior?.state==='started'||Object.entries(rows).some(([id,row])=>id!==selection&&row.state!=='edited'))
    throw failure('CHANNEL_CORRECTION_RECONCILE_REQUIRED')
   const save=async state=>{rows[selection]={state,digest,at:new Date().toISOString()};await atomicWrite(file,JSON.stringify(rows)+'\n')}
   if(!prior){
    const retractionScope=action==='recall'&&(channels.routerDeliveryTargets?.()??[])
      .filter(x=>x.conversationType==='chat'&&x.conversationId===receipt.conversationId)
    if(retractionScope?.length===1&&await query('notification.private-retraction',{scopeId:retractionScope[0].scopeId,messageId:receipt.messageId}))
      return {state:'recalled',notificationId}
    if(await channels.transportCall('readCorrectionTarget',old,{messageId:receipt.messageId})!==true)
      throw failure('CHANNEL_CORRECTION_TARGET_UNCONFIRMED')
    await validate()
    exec.signal?.throwIfAborted()
    await save('started')
    const result=await channels.transportCall('correctMessage',old,{action,messageId:receipt.messageId,text})
    if(result?.messageId!==receipt.messageId||result?.conversationId!==from.context.conversationId||
       (action==='edit'?result.edited!==true:result.recalled!==true))throw failure('CHANNEL_CORRECTION_UNCONFIRMED')
    await save(action==='edit'?'edited':'recalled')
   }
   if(action==='edit')return {state:'edited'}
   if(action==='recall')return {state:'recalled',notificationId}
   // A crash after the recall can only resume this same replacement. The normal
   // outbox owns send deduplication; a recall never grants access to a new scope.
   await validate()
   exec.signal?.throwIfAborted()
   const {notification}=await prepareReply({source,generation,outboundId:replacementId,text,recipientActorIds:recipients,
    unquoted:true,replyPurpose:'direct-answer'},exec)
   await save('replacement-queued')
   return {state:notification.state==='delivered'?'replacement-delivered':'replacement-queued',notificationId:replacementId}
  })
 }
 // Directory sends have no inbound subscription. Only the authenticated
 // recipient can resolve their receipts, and no private body is returned.
 correct.lookupDirectReceipt=async({source,notificationId,messageId,keyword,recipient,offset=0,limit=5})=>{
  let requester
  try{requester=authenticate(source)}catch{return undefined}
  if(!requester.principal||!requester.to.directoryDirectRecallNamespace)return undefined
  const target=recipient?privateRecipientScope(recipient,requester):undefined
  const project=async old=>{
   const payload=old?.payload,receipt=old?.receipt
   const direct=old?.kind==='cross-channel-reply'&&payload?.directRecipient
   const bound=['router-reply','platform-reply'].includes(old?.kind)&&target?.scopeId===payload?.conversationId
   if((!direct&&!bound)||old.state!=='delivered'||
      !receipt?.messageId||!payload.conversationId||payload.artifact||payload.artifactFiles?.length||
      payload.taskDelivery||payload.audience==='operator')return undefined
   if(target&&receipt.conversationId!==target.conversationId)return undefined
   let from
   try{from=direct?directTarget(payload,receipt,requester):boundPrivateTarget(payload,receipt,requester)}catch{return undefined}
   const recorded=isRecordedRecall(JSON.parse(await readRegular(correctionFile(from,receipt))??'{}'))
   const retracted=recorded||target&&await query('notification.private-retraction',{scopeId:target.scopeId,messageId:receipt.messageId})
   const sentAt=receipt.sentAt??receipt.observedAt??old.updatedAt
   return {state:retracted?'recalled':'delivered',notificationId:old.id,messageId:receipt.messageId,...!retracted?{correction:'recall'}:{},...sentAt?{sentAt}:{}}
  }
  if(notificationId!==undefined||messageId!==undefined)return project(await find({notificationId,messageId}))
  if(keyword!==undefined&&(typeof keyword!=='string'||!keyword.trim()||keyword.length>160)||
     !Number.isSafeInteger(limit)||limit<1||limit>10||!Number.isSafeInteger(offset)||offset<0||offset>10000||offset&&!target)throw failure('CHANNEL_CORRECTION_LOOKUP_INVALID')
  // A verified sender can search their own sent receipts by an explicit keyword.
  const senderAccount=requester.principal===requester.to.identity
  if(senderAccount&&!keyword?.trim())return {rows:[]}
  const channelIds=[]
  for(const [channelId,transport] of channels.transports){
   if(transport.directoryDirectRecallNamespace===requester.to.directoryDirectRecallNamespace&&
      transport.correctionIdentity?.()===requester.to.identity&&transport.canSend?.()!==false)
    channelIds.push(channelId)
  }
  const rows=await query('notification.directory-direct-receipts',{channelIds,accountId:requester.to.identity,...senderAccount?{}:{peerId:requester.principal},keyword:keyword?.trim(),limit,...target?{scopeId:target.scopeId,conversationId:target.conversationId,offset}:{}})
  return {rows:(await Promise.all(rows.slice(0,limit).map(project))).filter(Boolean),...target&&rows.length>limit?{nextOffset:offset+limit}:{}}
 }
 correct.lookupConnectedRecall=async({source,keyword,cursor})=>{
  if(typeof keyword!=='string'||!keyword.trim()||keyword.length>160||
     cursor!==undefined&&(!Number.isSafeInteger(cursor)||cursor<1))throw failure('CHANNEL_CORRECTION_LOOKUP_INVALID')
  const requester=authenticate(source)
  if(!requester.principal)return {rows:[]}
  const scopes=[]
  for(const {scopeId,conversationType} of channels.routerDeliveryTargets?.()??[]){
   if(conversationType!=='chat-room')continue
   let from
   try{from=ready(channels.groupContext(scopeId))}catch{continue}
   if(from.identity!==requester.to.identity)continue
   const actorIds=Object.entries(from.context.participants).filter(([,principal])=>principal===requester.principal).map(([actorId])=>actorId)
   if(actorIds.length)scopes.push({groupId:scopeId,nativeId:from.context.conversationId,actorIds})
  }
  if(!scopes.length)return {rows:[]}
  const notices=await query('notification.connected-recall-receipts',{scopes,keyword:keyword.trim(),cursor})
  const rows=[]
  for(const {notice:old} of notices.slice(0,10)){
   let from
   try{from=await connectedTarget(old.payload,old.receipt,requester,source.groupId,'recall')}catch{continue}
   const recorded=isRecordedRecall(JSON.parse(await readRegular(correctionFile(from,old.receipt))??'{}'))
   rows.push({notificationId:old.id,state:recorded?'recalled':'delivered',sentAt:old.receipt.sentAt??old.receipt.observedAt??old.updatedAt})
  }
  return {rows,...notices.length>10?{nextCursor:notices[9].sequence}:{}}
 }
 return correct
}
