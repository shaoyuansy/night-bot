import {completionResultView} from './router-task-context.js'
import {routerTriageConclusion} from './triage-conclusion.js'
import {conversationSource} from './message-safety.js'

const pick=(value,keys)=>Object.fromEntries(keys.filter(key=>value[key]!==undefined).map(key=>[key,value[key]]))

// Live and interrupted settlements must commit the same idempotency request.
export function followUpSettlementArgs(packetSource,args){
  const id=packetSource.eventIds?.[0]
  if(packetSource.kind!=='conversation-router'||packetSource.eventIds?.length!==1||!id||
    args.eventIds.length!==1||args.eventIds[0]!==id||args.inspectionReviews?.length||args.noTaskDispositions?.length)return null
  return {eventIds:[id],followUpEventId:id}
}

/** Model input is a business view, never a replacement for the durable inbox.
 * Keep user text, quotes and attachments exact. Delivery receipts, retry tokens,
 * duplicate identifiers and source-processing bookkeeping stay with the Host.
 */
export function routerModelEvent(event,{compactCompletion=false,fullSelfCheckIds=false}={}){
  const view=pick(event,['id','kind','sourceId','messageVersion','taskId','taskEventId','directRouter','suppressChannelOutcome'])
  if(event.kind==='router.follow-up')view.followUp=pick(event.wake,['occurrenceAt','sourceId','sourceVersion','actorId','instruction'])
  if(event.selfCheck)view.selfCheck=!fullSelfCheckIds&&event.kind==='router.self-check'&&event.selfCheck.taskIds.length>200?{...event.selfCheck,taskIds:event.selfCheck.taskIds.slice(0,200),totalTasks:event.selfCheck.taskIds.length}:event.selfCheck
  if(event.schedule)view.schedule=event.schedule
  if(event.assessmentReplacement){
    const {destinationName,textAlreadyDelivered}=event.assessmentReplacement
    view.replaceUnsentReply={tool:destinationName?'resident_channel_send':'resident_router_reply',
      ...destinationName?{destinationName}:{},...textAlreadyDelivered?{textAlreadyDelivered}:{}}
  }
  if(event.outcomeAssessment)view.outcomeAssessment={review:event.outcomeAssessment.review,...event.outcomeReviewRequested?(event.outcomeAssessment.failureCode?{failureCode:event.outcomeAssessment.failureCode}:{}):{decision:event.outcomeAssessment.decision}}
  if(event.kind==='router.dependency-recheck')view.dependencyRecheck=event.dependencyRecheck
  if(event.kind==='router.lookup.completed'||event.kind==='router.self-check.completed')view.lookupResult=pick(event.lookupResult,['lookupId','sourceId','messageVersion','state','completedAt','summary','limitations','selfCheckDiagnostics','nextCursor','retryCursor'])
  if(event.kind==='router.self-check.completed'&&event.lookupResult?.snapshots)view.lookupResult.snapshots=event.lookupResult.snapshots
  if(event.kind==='router.materials.completed')Object.assign(view,pick(event,['materialsResult','materialsRequest']))
  if(event.kind==='operator.message')view.operator=pick(event.operator,['requestId','actorId','text','destination'])
  if(event.source){
    const source=conversationSource(event.source)
    view.source=pick(source,['sourceId','conversationId','messageId','version','actorId','senderName','channel','text','quote','resources','timestamp','retracted','authorizationRevoked','triageHold','archiveRestoreHold'])
  }else Object.assign(view,pick(event,['sourceId','messageVersion']))
  const conclusion=routerTriageConclusion(event)
  if(conclusion)view.triageConclusion=conclusion
  if(event.triageReply){
    const reply=event.triageReply
    // State must not be interpreted as a receipt: prepared/unknown is not sent.
    view.triageReply={id:reply.id,kind:reply.kind,state:reply.state,payload:{text:reply.payload?.text}}
  }
  // Task event payloads carry completion/effect evidence, not source delivery
  // bookkeeping. Preserve their exact semantics until a dedicated DTO exists.
  if(event.taskEvent!==undefined)view.taskEvent=compactCompletion&&event.taskEvent.kind==='task.completed'?{...pick(event.taskEvent,['id','kind','taskId','commandId','taskDecisionReceiptId','requirementRevision','controlRevision','contextRevision','runSequence','leaseEpoch','recordedAt']),result:completionResultView(event.taskEvent.result),detailAvailable:true}:event.taskEvent
  return view
}

export function routerModelBody(row,batch,options={}){
  return {conversationId:row.id,generation:row.generation,events:batch.map(event=>routerModelEvent(event,options))}
}

/** 128 KiB packing target, not a truncation limit. A single larger original is
 * delivered intact and alone; never silently drop the tail of user instructions.
 */
export function routerModelBatch(row,inbox){
  const batch=[]
  let users=0
  for(const event of inbox){
    if(batch.length&&[event.kind,batch[0].kind].some(kind=>['router.follow-up','router.self-check','router.dependency-recheck','router.reuse.result','router.schedule'].includes(kind)))break
    if(batch.length&&(event.kind==='router.self-check.completed'||batch[0].kind==='router.self-check.completed')
      &&(event.kind!==batch[0].kind||!event.selfCheck?.readyAt||event.selfCheck.readyAt!==batch[0].selfCheck?.readyAt||event.selfCheck.round!==batch[0].selfCheck?.round))break
    if(batch.length&&(event.outcomeAssessment||batch[0].outcomeAssessment))break
    if(batch.length&&(event.kind==='operator.message')!==(batch[0].kind==='operator.message'))break
    if(batch.length&&(event.suppressChannelOutcome===true)!==(batch[0].suppressChannelOutcome===true))break
    if(['source.message','operator.message'].includes(event.kind)&&users>=15)break
    const candidate=[...batch,event]
    if(batch.length&&Buffer.byteLength(JSON.stringify(routerModelBody(row,candidate)))>131072)break
    batch.push(event)
    if(['source.message','operator.message'].includes(event.kind))users++
  }
  return batch
}
