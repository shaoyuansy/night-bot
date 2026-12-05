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
  }else{
   const origin=payload.sourceId&&await query('source.get',{sourceId:payload.sourceId})
   from=ready(channels.groupContext(oldGroup))
   if(!origin||origin.groupId!==oldGroup||!principal||from.identity!==to.identity
      ||from.context.participants[origin.actorId]!==principal||action==='edit'&&oldGroup!==target)
    throw failure('CHANNEL_CORRECTION_SOURCE_MISMATCH')
   if(receipt.conversationId&&receipt.conversationId!==from.context.conversationId)
    throw failure('CHANNEL_CORRECTION_RECEIPT_MISMATCH')
  }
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
  const file=join(stateDirectory,'channels','message-corrections',key+'.json')
  const replacementId='channel-correction:'+digestOf([key,selection])
  return withLock(file+'.lock',async()=>{
   await validate()
   exec.signal?.throwIfAborted()
   const rows=JSON.parse(await readRegular(file)??'{}'),prior=rows[selection]
   if(prior&&prior.digest!==digest)throw failure('CHANNEL_CORRECTION_CONFLICT')
   if(prior?.state==='edited')return {state:'edited'}
   if(action==='recall'&&prior?.state==='recalled')return {state:'recalled',notificationId}
   if(prior?.state==='replacement-queued'){
    const replacement=await query('notification.get',{notificationId:replacementId})
    return {state:replacement?.state==='delivered'?'replacement-delivered':'replacement-queued',notificationId:replacementId}
   }
   if(prior?.state==='started'||Object.entries(rows).some(([id,row])=>id!==selection&&row.state!=='edited'))
    throw failure('CHANNEL_CORRECTION_RECONCILE_REQUIRED')
   const save=async state=>{rows[selection]={state,digest,at:new Date().toISOString()};await atomicWrite(file,JSON.stringify(rows)+'\n')}
   if(!prior){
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
 correct.lookupDirectReceipt=async({source,notificationId,messageId,keyword,limit=5})=>{
  let requester
  try{requester=authenticate(source)}catch{return undefined}
  if(!requester.principal||!requester.to.directoryDirectRecallNamespace)return undefined
  const project=old=>{
   const payload=old?.payload,receipt=old?.receipt
   if(old?.kind!=='cross-channel-reply'||old.state!=='delivered'||!payload?.directRecipient||
      !receipt?.messageId||!payload.conversationId||payload.artifact||payload.artifactFiles?.length||
      payload.taskDelivery||payload.audience==='operator')return undefined
   try{directTarget(payload,receipt,requester)}catch{return undefined}
   const sentAt=receipt.sentAt??receipt.observedAt??old.updatedAt
   return {state:'delivered',notificationId:old.id,messageId:receipt.messageId,correction:'recall',...sentAt?{sentAt}:{}}
  }
  if(notificationId!==undefined||messageId!==undefined)return project(await find({notificationId,messageId}))
  if(keyword!==undefined&&(typeof keyword!=='string'||!keyword.trim()||keyword.length>160)||
     !Number.isSafeInteger(limit)||limit<1||limit>10)throw failure('CHANNEL_CORRECTION_LOOKUP_INVALID')
  // A verified sender can search their own sent receipts by an explicit keyword.
  const senderAccount=requester.principal===requester.to.identity
  if(senderAccount&&!keyword?.trim())return {rows:[]}
  const channelIds=[]
  for(const [channelId,transport] of channels.transports){
   if(transport.directoryDirectRecallNamespace===requester.to.directoryDirectRecallNamespace&&
      transport.correctionIdentity?.()===requester.to.identity&&transport.canSend?.()!==false)
    channelIds.push(channelId)
  }
  const rows=await query('notification.directory-direct-receipts',{channelIds,accountId:requester.to.identity,...senderAccount?{}:{peerId:requester.principal},keyword:keyword?.trim(),limit})
  return {rows:rows.map(project).filter(Boolean)}
 }
 return correct
}
