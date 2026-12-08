import {Buffer} from 'node:buffer'
import {createHash} from 'node:crypto'
import {isDeepStrictEqual} from 'node:util'
import {inspectionVersion} from '../tasks/inspection.js'
import {routerTaskSummary} from './router-task-view.js'

const replyId=parts=>'router-operation:'+createHash('sha256').update(JSON.stringify(parts)).digest('hex')
export const completionReplyId=(conversationId,eventId,sourceId,messageVersion)=>replyId([conversationId,'completion-reply',eventId,sourceId,messageVersion])
export const reassessedReplyId=(base,replacementId)=>replacementId?replyId(['reassessed-reply',base,replacementId]):base
export const crossChannelReplyId=(eventId,scopeId)=>replyId(['cross-channel-reply',eventId,scopeId])
export const normalizeDeliveryDestination=value=>typeof value==='string'?value.normalize('NFKC').replace(/\s+/gu,'').toLowerCase():''
export const assessmentOperationId=event=>'apply-outcome-assessment:'+event.id+':'+event.outcomeAssessment.key
export const blockedReplyId=(conversationId,eventId)=>replyId([conversationId,'continued-blocked-reply',eventId])
const stoppedExecution=event=>event?.kind==='task.inspection'&&event.reason==='execution-failed'&&event.expected?.drained===true&&(!!event.sessionId||!!event.brief?.technicalFailure)
export const isTaskOutcome=event=>event?.kind==='task.completed'||event?.kind==='task.blocked'&&event.resultSource==='pi-task-result'||stoppedExecution(event)
export const suppressChannelOutcome=task=>!!task.webTaskOutcome
 &&task.webTaskOutcome.requirementRevision===task.requirementRevision
 &&task.webTaskOutcome.controlRevision===task.controlRevision
 &&(task.webTaskOutcome.contextRevision===(task.contextRevision??0)
 ||Number.isInteger(task.webTaskOutcome.leaseEpoch)&&task.webTaskOutcome.leaseEpoch===task.leaseEpoch)
 ||task.supplements?.some(row=>row.suppressChannelOutcome===true
 &&row.contextRevision===task.contextRevision&&row.requirementRevision===task.requirementRevision)===true
export const outcomeOriginId=task=>task?.metadata?.authorizationSourceId??task?.metadata?.work?.sourceId??task?.sourceRefs?.[0]
export const isOutcomeChannelSource=(source,conversationId)=>source?.groupId===conversationId&&['im','chat','chat-room'].includes(source.channel)&&source.routed===true
export function currentOutcomeBinding(task,event,conversationId,scope=task?.groupId){
 if(!isTaskOutcome(event)||!task||event.taskId!==task.taskId||scope!==conversationId||task.archivedAt||task.archiveRestoreHold||task.archiveRestore?.reviewRequired
   ||event.requirementRevision!==task.requirementRevision||event.controlRevision!==task.controlRevision)return
 if(event.kind==='task.completed'){
  const completion=task.completion
  if(task.status!=='completed'||completion?.commandId!==event.commandId||completion?.requirementRevision!==event.requirementRevision||completion?.controlRevision!==event.controlRevision)return
 }else if(stoppedExecution(event)){
  if(task.status!=='active'||task.control!=='active'||!task.inspection?.pending||task.inspection.key!==event.inspectionKey
    ||!isDeepStrictEqual(event.expected,inspectionVersion(task))
    ||(event.sessionId!==undefined?event.sessionId!==task.sessionId:!isDeepStrictEqual(event.brief.technicalFailure,task.technicalFailure)))return
 }else{
  const decision=task.lastDecision
  if(task.status!=='active'||task.control!=='active'||decision?.action!=='blocked'||!isDeepStrictEqual(decision,event.result)
    ||decision.requirementRevision!==task.requirementRevision||decision.controlRevision!==task.controlRevision||decision.contextRevision!==(task.contextRevision??0))return
 }
 return {eventId:event.id,taskId:task.taskId,...event.commandId!==undefined?{commandId:event.commandId}:{},requirementRevision:event.requirementRevision,controlRevision:event.controlRevision}
}
const bounded=(values,max=8)=>({items:(Array.isArray(values)?values:[]).slice(0,max),truncated:Array.isArray(values)&&values.length>max})
const clip=(value,max=2048)=>typeof value==='string'?value.slice(0,max):''
// The reply anchor is stable. Compare actual messages from the same goal,
// including supplements made before a same-goal restart.
export function outcomeHandoffSources(task,event,originalSourceId){
 const floor=task.metadata?.routerReplyScopeSince
 const first=Number.isSafeInteger(floor)&&floor>0&&floor<=event.requirementRevision?floor:event.requirementRevision
 const seen=new Set([originalSourceId]),refs=[]
 for(const row of (task.metadata?.routerHandoffs??[]).toReversed()){
  if(row.requirementRevision<first||row.requirementRevision>event.requirementRevision
    ||row.contextRevision>(event.contextRevision??task.contextRevision??0)
    ||seen.has(row.sourceId)||!task.sourceRefs.includes(row.sourceId))continue
  seen.add(row.sourceId);refs.push(row)
 }
 return refs.reverse()
}
// Bounded original excerpts; no model or Host infers which instruction wins.
export const OUTCOME_SOURCE_PREVIEW_BYTES=1024
export const outcomeOverviewRefs=refs=>refs.length<=8?refs:[refs[0],...refs.slice(-3)]
export function outcomeSourceExcerpt(value,max=OUTCOME_SOURCE_PREVIEW_BYTES){
 const bytes=Buffer.from(value)
 if(bytes.length<=max)return {text:value}
 const count=Math.floor((max-7)/2)
 const left=new TextDecoder().decode(bytes.subarray(0,count),{stream:true})
 let start=bytes.length-count
 while((bytes[start]&0xc0)===0x80)start++
 return {text:left+' […] '+new TextDecoder().decode(bytes.subarray(start)),textTruncated:true}
}
async function outcomeSourceUpdates(query,conversationId,refs,max){
 const updates=[]
 for(const ref of refs){
  const source=await query('router.source-current',{conversationId,sourceId:ref.sourceId})
  if(source?.sourceId!==ref.sourceId||source.conversationId!==conversationId||source.version!==ref.messageVersion
    ||source.retracted||source.authorizationRevoked||source.triageHold||source.archiveRestoreHold||typeof source.text!=='string')continue
  updates.push({sourceId:source.sourceId,messageVersion:source.version,...outcomeSourceExcerpt(source.text,max)})
 }
 return updates
}
// Internal review must receive accepted scope updates even if no channel reply is allowed.
async function reviewRequirementUpdates(query,conversationId,task,event){
 const refs=outcomeHandoffSources(task,event,outcomeOriginId(task))
 const recent=refs.slice(-3).reverse()
 const updates=await outcomeSourceUpdates(query,conversationId,recent,OUTCOME_SOURCE_PREVIEW_BYTES)
 return updates.map(update=>{
  const ref=recent.find(item=>item.sourceId===update.sourceId)
  const handoff=typeof ref.text==='string'?outcomeSourceExcerpt(ref.text):undefined
  return {...update,requirementRevision:ref.requirementRevision,...handoff?{acceptedHandoff:handoff}:{}}
 })
}
export async function outcomeReplyScope(query,conversationId,task,event,original,{maxPreviewBytes=OUTCOME_SOURCE_PREVIEW_BYTES}={}){
 const refs=outcomeHandoffSources(task,event,original.sourceId),sample=outcomeOverviewRefs(refs)
 const updates=await outcomeSourceUpdates(query,conversationId,sample,maxPreviewBytes)
 const source=outcomeSourceExcerpt(original.text,maxPreviewBytes)
 return {outcomeEventId:event.id,sourceId:original.sourceId,messageVersion:original.version,...source,
  ...updates.length?{updates}:{},
  ...sample.length<refs.length?{sourceHistory:{totalRefs:refs.length,nextOffset:0}}:{}}
}
export async function outcomeReplySourcePage(query,conversationId,task,event,original,{offset=0,limit=8,includeOriginal=false}={}){
 if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(limit)||limit<1||limit>12)
  throw Object.assign(Error('ROUTER_TASK_PAGE_INVALID'),{code:'ROUTER_TASK_PAGE_INVALID'})
 const refs=outcomeHandoffSources(task,event,original.sourceId)
 const next=Math.min(offset+limit,refs.length)
 return {outcomeEventId:event.id,...includeOriginal&&offset===0?{original:{sourceId:original.sourceId,messageVersion:original.version,...outcomeSourceExcerpt(original.text)}}:{},
  items:await outcomeSourceUpdates(query,conversationId,refs.slice(offset,next),OUTCOME_SOURCE_PREVIEW_BYTES),
  nextOffset:next<refs.length?next:null}
}

// Use the existing handoff for precisely the run just reviewed, not a second record.
export function outcomeContinuationText(task,event){
 const continuation=task.metadata?.routerOutcomeContinuation
 return typeof continuation?.text==='string'&&continuation.requirementRevision===event.requirementRevision
  &&continuation.controlRevision===event.controlRevision&&continuation.contextRevision===(event.contextRevision??task.contextRevision??0)
  ?continuation.text:undefined
}

export function reviewReturnStreak(task,event){
 const count=task.metadata?.routerOutcomeContinuation?.reviewReturnStreak
 return event.taskId===task.taskId&&!isAchievedWorkOutcome(event)&&outcomeContinuationText(task,event)
  &&Number.isSafeInteger(count)&&count>0?count:0
}

// Project only the previous result named by the current same-goal handoff.
 // This is a comparison baseline, not a second task record or authorization.
export function previousReworkResult(task,current,previous){
 if(!outcomeContinuationText(task,current)||!isTaskOutcome(previous)||previous.taskId!==task.taskId
  // An exact same-goal reopen still increments requirementRevision once.
  ||!Number.isSafeInteger(previous.requirementRevision)||previous.requirementRevision+1!==current.requirementRevision
  ||!Number.isSafeInteger(previous.runSequence)||!Number.isSafeInteger(current.runSequence)
  ||previous.runSequence>=current.runSequence||!previous.result)return undefined
 const {action,summary,evidence,limitations}=completionResultView(previous.result)
 return {eventId:previous.id,runSequence:previous.runSequence,action,summary:clip(summary,560),
  evidence:evidence.slice(0,2),limitations:limitations.slice(0,2).map(x=>clip(x,220))}
}

// Only an explicit successful Work result, not an old completion, a normal
// model stop, or the end of a blocked round, is ready for direct delivery.
export const isAchievedWorkOutcome=event=>event?.kind==='task.completed'
 &&event.result?.workConclusion==='achieved'&&event.result?.action==='complete'

export function completionResultView(result){
 const value=result??{},evidence=bounded(value.evidence),limitations=bounded(value.limitations)
 const refs=evidence.items.map(item=>typeof item==='string'?clip(item,300):Object.fromEntries(['ref','path','id','summary'].filter(k=>typeof item?.[k]==='string').map(k=>[k,clip(item[k],300)])))
 return {...typeof value.action==='string'?{action:value.action}:{},
  ...value.workConclusion==='achieved'||value.workConclusion==='not-achieved'?{workConclusion:value.workConclusion}:{},
  ...value.nextStep?{nextStep:{action:clip(value.nextStep.action,1600),owner:clip(value.nextStep.owner,240),deadline:clip(value.nextStep.deadline,40),deadlineEstimated:value.nextStep.deadlineEstimated===true}}:{},
  summary:clip(value.summary),evidence:refs,limitations:limitations.items.map(x=>clip(x,512)),
  detailAvailable:true,omittedFields:Object.keys(value).filter(key=>!['action','summary','evidence','limitations','artifactFiles','artifacts','deliveryFiles','workConclusion','nextStep'].includes(key)),truncated:evidence.truncated||limitations.truncated||JSON.stringify(value.evidence??[]).length>JSON.stringify(refs).length||JSON.stringify(value.limitations??[]).length>JSON.stringify(limitations.items.map(x=>clip(x,512))).length||typeof value.summary==='string'&&value.summary.length>2048,
  artifactCount:Array.isArray(value.artifactFiles)?value.artifactFiles.length:0}
}
const retryableOutcomeReadCodes=new Set(['ETIMEDOUT','ECONNRESET','ECONNREFUSED','EAI_AGAIN','SQLITE_BUSY','SQLITE_LOCKED'])
export const interruptedOutcomeRead=error=>{
 for(let e=error,i=0;e&&i<4;e=e.cause,i++)if(retryableOutcomeReadCodes.has(e.code))return true
 return false
}
async function readCompletionReply(query,args){
 try{return await query('router.reply-history',args)}
 catch(error){
  if(!interruptedOutcomeRead(error))throw error
  return query('router.reply-history',args)
 }
}
// Read projections only: current Host commands still recheck source, generation,
// revisions, dependencies, effects and the original single execution session.
export async function routerTaskContext(query,conversationId,taskId,{completionEvent}={}){
 const task=await query('task.get',{taskId})
 if(!task||(task.metadata?.routerOwned?await query('router.work-scope',{taskId}):task.groupId)!==conversationId||task.conversationId&&task.conversationId!==conversationId)return {status:'unavailable',taskId}
 const summary=routerTaskSummary(task),request=clip(task.request),dependencies=await query('router.dependencies',{conversationId,taskId}),selected=bounded(dependencies)
 const value={status:'ready',task:summary,request,requestTruncated:typeof task.request==='string'&&task.request.length>request.length,
  dependencies:selected.items,dependenciesTruncated:selected.truncated,readOnly:true,asOf:new Date().toISOString()}
 value.requiresFullRead=!!task.archiveRestoreHold||!!task.archiveRestore?.reviewRequired||value.requestTruncated||selected.truncated||!!summary.truncatedFields?.length
 if(completionEvent){
  const proof=completionEvent.taskEvent
  if(completionEvent.taskId!==taskId||completionEvent.kind!=='task.completed'||proof?.kind!=='task.completed'||proof.taskId!==taskId||proof.id!==completionEvent.taskEventId||proof.commandId!==task.completion?.commandId||task.status!=='completed'||proof.requirementRevision!==task.requirementRevision||proof.controlRevision!==task.controlRevision||task.completion.requirementRevision!==task.requirementRevision||task.completion.controlRevision!==task.controlRevision||task.archivedAt||task.archiveRestoreHold||task.archiveRestore?.reviewRequired)return {...value,completion:{status:'stale',eventId:completionEvent.taskEventId}}
  const sources=bounded(task.sourceRefs),sourceViews=[]
  for(const sourceId of sources.items){
   const source=await query('router.source-current',{conversationId,sourceId})
   if(source?.sourceId!==sourceId||source.conversationId!==conversationId||!Number.isSafeInteger(source.version)||source.retracted||source.authorizationRevoked||source.triageHold||source.archiveRestoreHold){sourceViews.push({sourceId,status:'unavailable'});continue}
   const receipts=await query('router.reply-history',{conversationId,sourceId,limit:3})
   const notificationId=completionReplyId(conversationId,proof.id,sourceId,source.version),completionReply=await readCompletionReply(query,{conversationId,notificationId,limit:1})
   sourceViews.push({sourceId,messageId:source.messageId,messageVersion:source.version,actorId:source.actorId,status:'current',completionReply:{...completionReply,notificationId,replies:completionReply.replies.filter(row=>row.notificationId===notificationId&&row.sourceId===sourceId&&row.messageVersion===source.version&&row.completionEventId===proof.id)},replyHistory:{...receipts,replies:receipts.replies.filter(row=>row.sourceId===sourceId&&row.messageVersion===source.version)}})
  }
  const origin=sourceViews.find(source=>source.sourceId===outcomeOriginId(task))
  const originReceipt=origin?.completionReply?.replies[0]
  const channelDelivery=isAchievedWorkOutcome(proof)?originReceipt
   ?{status:'receipt-recorded',notificationId:originReceipt.notificationId,receiptState:originReceipt.state}
   :{status:completionEvent.suppressChannelOutcome||proof.suppressChannelOutcome||suppressChannelOutcome(task)?'suppressed':origin?.status==='current'?'not-queued':'origin-unavailable'}:undefined
  const reviewHandoff=outcomeContinuationText(task,proof)
  let beforeRework
  if(reviewHandoff){
   const eventId=task.metadata.routerOutcomeContinuation.eventId
   if(typeof eventId==='string'&&eventId){
    try{
     const [previous]=await query('router.batch-events',{conversationId,eventIds:[eventId]})
     beforeRework=previousReworkResult(task,proof,previous?.taskEvent)
    }catch(error){if(error.code!=='ROUTER_EVENT_SCOPE')throw error}
   }
  }
  const requirementUpdates=isAchievedWorkOutcome(proof)?[]:await reviewRequirementUpdates(query,conversationId,task,proof)
  const returns=reviewReturnStreak(task,proof)
  value.completion={...channelDelivery?{channelDelivery}:{},...returns?{reviewReturnStreak:returns}:{},...requirementUpdates.length?{requirementUpdates}:{},...reviewHandoff?{reviewHandoff:outcomeSourceExcerpt(reviewHandoff)}:{},...beforeRework?{beforeRework}:{},status:'current',eventId:proof.id,commandId:proof.commandId,summary:clip(task.completion.summary),summaryTruncated:typeof task.completion.summary==='string'&&task.completion.summary.length>2048,
   result:completionResultView(task.completion.result),sources:sourceViews,sourcesTruncated:sources.truncated,at:task.completion.at,
   evidenceStatus:'recorded-task-result-not-independent-verification'}
  value.completion.requiresFullRead=value.completion.summaryTruncated||value.completion.result.truncated||!!value.completion.result.omittedFields.length
  value.completion.fullRequiredFor=['dependency-evaluation','artifact-delivery']
 }
 return value
}
