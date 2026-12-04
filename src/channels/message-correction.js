import {join} from 'node:path'
import {atomicWrite,readRegular,withLock,failure} from '../runtime/files.js'
import {hash} from '../memory/format.js'
import {assertConversationReply,assertNoConversationReplySecrets} from './message-safety.js'
import {notificationAudience} from '../../packages/dingtalk-core/group-notification.js'

const digestOf=items=>hash(JSON.stringify(items))

export function createMessageCorrection({channels,query,prepareReply,stateDirectory}){
 const ready=group=>{
  const context=channels.groupContext(group),transport=context&&channels.transports.get(context.channelId)
  if(!transport?.correctMessage||!transport.readCorrectionTarget||!transport.correctionIdentity?.()||transport.canSend?.()===false)
   throw failure('CHANNEL_CORRECTION_UNAVAILABLE')
  return {context,identity:transport.correctionIdentity()}
 }
 return async function correct({source,notificationId,messageId,action,text,recipientActorIds,generation},exec,validate){
  if(!['edit','recall','recall-and-resend'].includes(action))throw failure('CHANNEL_CORRECTION_INVALID')
  if((notificationId===undefined)===(messageId===undefined))throw failure('CHANNEL_CORRECTION_TARGET_REQUIRED')
  const matches=messageId===undefined?[]:await query('notification.by-message-id',{messageId})
  const old=notificationId!==undefined?await query('notification.get',{notificationId}):matches.length===1?matches[0]:undefined
  notificationId=old?.id
  const payload=old?.payload,oldGroup=payload?.conversationId,target=source.groupId,receipt=old?.receipt
  if(!['router-reply','platform-reply'].includes(old?.kind)||old.state!=='delivered'||!receipt?.messageId||!oldGroup||
     payload.artifact||payload.artifactFiles?.length||payload.taskDelivery||payload.audience==='operator')
   throw failure('CHANNEL_CORRECTION_DELIVERED_TEXT_REQUIRED')
  const origin=payload.sourceId&&await query('source.get',{sourceId:payload.sourceId})
  const from=ready(oldGroup),to=ready(target)
  const principal=to.context.participants[source.actorId]
  if(!origin||origin.groupId!==oldGroup||!principal||from.identity!==to.identity
     ||from.context.participants[origin.actorId]!==principal||action==='edit'&&oldGroup!==target)
   throw failure('CHANNEL_CORRECTION_SOURCE_MISMATCH')
  if(receipt.conversationId&&receipt.conversationId!==from.context.conversationId)
   throw failure('CHANNEL_CORRECTION_RECEIPT_MISMATCH')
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
}
