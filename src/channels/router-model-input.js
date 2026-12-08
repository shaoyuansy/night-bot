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

export function intakeEvidenceSettlementArgs(source,args){
  const id=source.eventIds?.[0]
  if(source.kind!=='conversation-router'||source.intakeEvidenceOnly!==true||source.eventIds?.length!==1||!id
    ||args.eventIds?.length!==1||args.eventIds[0]!==id)return null
  return {eventIds:[id],intakeEvidenceOnly:true}
}

/** Model input is a business view, never a replacement for the durable inbox.
 * Keep user text, quotes and attachments exact. Delivery receipts, retry tokens,
 * duplicate identifiers and source-processing bookkeeping stay with the Host.
 */
export function routerModelEvent(event,{compactCompletion=false,fullSelfCheckIds=false}={}){
  const view=pick(event,['id','kind','sourceId','messageVersion','taskId','taskEventId','directRouter','suppressChannelOutcome'])
  if(event.kind==='router.follow-up')view.followUp=pick(event.wake,['occurrenceAt','sourceId','sourceVersion','actorId','instruction'])
  if(event.outcomeGapReview)view.outcomeGapReview={originalInboxId:event.outcomeGapReview,
    gap:'执行结果已入账，但尚无对应的复核处置记录。',
    resolvedWhen:'同一原任务和执行结果有可核对的交付、关闭、打回继续执行或有效待推进记录。'}
  if(event.selfCheck){
    const {historicalReview,plannedKeys,...selfCheck}=event.selfCheck
    if(historicalReview)selfCheck.historicalReview=true
    view.selfCheck=!fullSelfCheckIds&&event.kind==='router.self-check'&&selfCheck.taskIds.length>200
      ?{...selfCheck,taskIds:selfCheck.taskIds.slice(0,200),totalTasks:selfCheck.taskIds.length}:selfCheck
  }
  if(event.externalProgress)view.externalProgress=event.externalProgress
  if(event.schedule)view.schedule=pick(event.schedule,['scheduleId','occurrenceAt','instruction','targetTaskId'])
  if(event.scheduleOriginResult)view.scheduleOriginResult=event.scheduleOriginResult
  if(event.scheduleOccurrences)view.scheduleOccurrences=event.scheduleOccurrences
  if(event.assessmentReplacement){
    const {destinationName,textAlreadyDelivered}=event.assessmentReplacement
    view.replaceUnsentReply={tool:destinationName?'resident_channel_send':'resident_router_reply',
      ...destinationName?{destinationName}:{},...textAlreadyDelivered?{textAlreadyDelivered}:{}}
  }
  if(event.outcomeAssessment)view.outcomeAssessment={review:event.outcomeAssessment.review,...event.outcomeReviewRequested?(event.outcomeAssessment.failureCode?{failureCode:event.outcomeAssessment.failureCode}:{}):{decision:event.outcomeAssessment.decision}}
  if(event.kind==='router.dependency-recheck')view.dependencyRecheck=event.dependencyRecheck
  if(event.dependencyChange)view.dependencyChange=event.dependencyChange
  if(event.kind==='router.lookup.completed'||event.kind==='router.self-check.completed')view.lookupResult=pick(event.lookupResult,['lookupId','sourceId','messageVersion','state','completedAt','summary','limitations','recordedWork','selfCheckDiagnostics','nextCursor','retryCursor'])
  if(event.kind==='router.lookup.completed'&&event.lookupResult?.state==='completed'){
    if(event.lookupResult.linkEvidence)view.lookupResult.linkEvidence=event.lookupResult.linkEvidence
    if(event.lookupResult.history?.length)view.lookupResult.olderEvidenceTaskIds=event.lookupResult.history.map(item=>item.taskId)
    if(event.lookupResult.linkEvidenceTruncated)view.lookupResult.linkEvidenceTruncated=true
  }
  if(event.kind==='router.self-check.completed'&&event.lookupResult?.snapshots)view.lookupResult.snapshots=event.lookupResult.snapshots
  if(event.kind==='router.materials.completed')Object.assign(view,pick(event,['materialsResult','materialsRequest']))
  if(event.kind==='router.intake-evidence')view.intakeEvidence=pick(event.intakeEvidence,['nativeId','occurredAt','reason','authorization'])
  if(event.kind==='operator.message')view.operator=pick(event.operator,['requestId','actorId','text','destination'])
  if(event.kind==='source.retracted'){
    view.retraction=event.retraction
    view.retractionGuidance='原消息已撤回，不再作为当前指令或授权。按仍有效的信息判断是否需要调整后续工作；不把撤回当成新请求、自动取消任务或回滚既成操作。'
  }
  if(event.source){
    const source=conversationSource(event.source)
    if(source.authorizationRevoked||source.retracted){
      delete source.text;delete source.quote;delete source.resources
    }
    view.source=pick(source,['sourceId','conversationId','messageId','version','actorId','senderName','channel','text','quote','resources','timestamp','retracted','authorizationRevoked','triageHold','archiveRestoreHold'])
  }else Object.assign(view,pick(event,['sourceId','messageVersion']))
  const withdrawn=event.source?.authorizationRevoked||event.source?.retracted
  const conclusion=withdrawn?undefined:routerTriageConclusion(event)
  if(conclusion)view.triageConclusion=conclusion
  if(event.triageReply&&!withdrawn){
    const reply=event.triageReply
    // State must not be interpreted as a receipt: prepared/unknown is not sent.
    view.triageReply={id:reply.id,kind:reply.kind,state:reply.state,payload:{text:reply.payload?.text}}
  }
  // Task event payloads carry completion/effect evidence, not source delivery
  // bookkeeping. Preserve their exact semantics until a dedicated DTO exists.
  const taskEvent=event.taskEvent
  if(taskEvent!==undefined){
   const {scheduleOccurrences:_,...record}=taskEvent
   view.taskEvent=compactCompletion&&event.taskEvent.kind==='task.completed'?{...pick(event.taskEvent,['id','kind','taskId','commandId','taskDecisionReceiptId','requirementRevision','controlRevision','contextRevision','runSequence','leaseEpoch','recordedAt']),result:completionResultView(event.taskEvent.result),detailAvailable:true}:record
  }
  return view
}

const routerPacketPrefix='Router 请求：'
const routerPacketMessage=message=>message.role==='custom'&&message.customType==='night.business-input'
  &&message.details?.source?.kind==='conversation-router'
const parseRouterBody=text=>{
  if(typeof text!=='string'||!text.startsWith(routerPacketPrefix))return
  try{
    const body=JSON.parse(text.slice(routerPacketPrefix.length))
    if(Array.isArray(body?.events))return body
  }catch{}
}
const isLookupEvent=event=>event?.kind==='router.lookup.completed'&&event.lookupResult
const lookupMetadata=(result,state)=>({...pick(result,['lookupId','sourceId','messageVersion','completedAt']),state})

function mapRouterPacketLookups(message,mapLookup){
  const mapText=text=>{
    const body=parseRouterBody(text)
    if(!body)return text
    let changed=false
    const events=body.events.map(event=>{
      if(!isLookupEvent(event))return event
      const lookupResult=mapLookup(event)
      if(lookupResult===event.lookupResult)return event
      changed=true
      return {...event,lookupResult}
    })
    return changed?routerPacketPrefix+JSON.stringify({...body,events}):text
  }
  if(typeof message.content==='string'){
    const content=mapText(message.content)
    return content===message.content?message:{...message,content}
  }
  if(!Array.isArray(message.content))return message
  let changed=false
  const content=message.content.map(block=>{
    if(block?.type!=='text')return block
    const text=mapText(block.text)
    if(text===block.text)return block
    changed=true
    return {...block,text}
  })
  return changed?{...message,content}:message
}

/** Durable journal and packet identity are left intact. Each inference receives
 * only the fresh active lookup results and historical callback metadata. */
export function redactHistoricalRouterLookups(messages,isCurrent){
  let current=false
  return messages.map(message=>{
    if(routerPacketMessage(message)){
      current=isCurrent(message.details.packetId,message.details.source)
      if(!current)return mapRouterPacketLookups(message,event=>lookupMetadata(event.lookupResult,'historical'))
    }
    if(!current&&message.role==='toolResult'&&['resident_inbox_query','resident_inbox_link_task'].includes(message.toolName))
      return {...message,content:[{type:'text',text:'历史收件查询结果已省略；需要时按当前来源重新核对。'}]}
    return message
  })
}
export async function refreshRouterIntakeEvidence(messages,isCurrent,readEvidence,signal){
  return Promise.all(messages.map(async message=>{
    const source=message.details?.source
    if(!routerPacketMessage(message)||source?.intakeEvidenceOnly!==true||source.eventIds?.length!==1
      ||!isCurrent(message.details.packetId,source))return message
    signal?.throwIfAborted()
    const evidence=await readEvidence(source.conversationId,source.eventIds[0])
    signal?.throwIfAborted()
    const play=text=>{
      const body=parseRouterBody(text),event=body?.events?.[0]
      if(body?.events?.length!==1||event.kind!=='router.intake-evidence'||event.id!==source.eventIds[0])return text
      return routerPacketPrefix+JSON.stringify({...body,events:[{...event,intakeEvidence:{...event.intakeEvidence,
        state:evidence?'unverified':'unavailable',...evidence??{}}}]})
    }
    const content=typeof message.content==='string'?play(message.content):
      Array.isArray(message.content)?message.content.map(block=>block?.type==='text'?{...block,text:play(block.text)}:block):message.content
    return {...message,content}
  }))
}
export async function refreshActiveRouterLookups(messages,isCurrent,readEvents,signal){
  return Promise.all(messages.map(async message=>{
    if(!routerPacketMessage(message)||!isCurrent(message.details.packetId,message.details.source))return message
    const blocks=Array.isArray(message.content)?message.content.filter(block=>block?.type==='text').map(block=>block.text):[message.content]
    const eventIds=[...new Set(blocks.flatMap(text=>parseRouterBody(text)?.events??[]).filter(event=>
      isLookupEvent(event)&&event.lookupResult.state==='completed'&&typeof event.id==='string').map(event=>event.id))]
    if(!eventIds.length)return message
    signal?.throwIfAborted()
    const rows=await readEvents(message.details.source.conversationId,eventIds)
    signal?.throwIfAborted()
    const byId=new Map(rows.map(row=>[row.id,row]))
    return mapRouterPacketLookups(message,event=>{
      if(event.lookupResult.state!=='completed')return event.lookupResult
      const row=byId.get(event.id)
      if(!row||row.kind!=='router.lookup.completed'||row.lookupResult?.lookupId!==event.lookupResult.lookupId||row.state!=='pending')
        return lookupMetadata(event.lookupResult,'discarded')
      if(row.lookupResult.state!=='completed')return lookupMetadata(event.lookupResult,row.lookupResult.state)
      // Keep the durable packet and older receipts intact. This model context
      // reports incomplete history without offering Router a next-page target.
      const {olderEvidenceTaskIds,...active}=event.lookupResult
      return olderEvidenceTaskIds?.length?{...active,historyNotExhausted:true}:event.lookupResult
    })
  }))
}

export function routerModelBody(row,batch,options={}){
  return {conversationId:row.id,generation:row.generation,events:batch.map(event=>routerModelEvent(event,options))}
}

/** 128 KiB packing target, not a truncation limit. A single larger original is
 * delivered intact and alone; never silently drop the tail of user instructions.
 */
export const ROUTER_MODEL_USER_BATCH_SIZE=15
export const requiresDueFollowUpDisposition=event=>!!(event.selfCheck?.followUpPlanId||event.externalProgress?.followUpDispositionRequired)

export function routerModelBatch(row,inbox,userBatchSize=ROUTER_MODEL_USER_BATCH_SIZE){
  const batch=[]
  let users=0
  for(const event of inbox){
    // A failed disposition must hold only its own receipt, not other tasks.
    if(batch.length&&(requiresDueFollowUpDisposition(event)||requiresDueFollowUpDisposition(batch[0])))break
    const reminders=event.selfCheck?.taskReminder&&batch[0]?.selfCheck?.taskReminder
    if(batch.length&&reminders&&batch.length>=15)break
    if(batch.length&&!reminders&&[event.kind,batch[0].kind].some(kind=>['router.follow-up','router.self-check','router.dependency-recheck','router.reuse.result','router.schedule'].includes(kind)))break
    if(batch.length&&(event.kind==='router.external-progress.completed')!==(batch[0].kind==='router.external-progress.completed'))break
    if(batch.length&&(event.kind==='router.self-check.completed'||batch[0].kind==='router.self-check.completed')
      &&(event.kind!==batch[0].kind||!event.selfCheck?.readyAt||event.selfCheck.readyAt!==batch[0].selfCheck?.readyAt||event.selfCheck.round!==batch[0].selfCheck?.round))break
    if(batch.length&&(event.outcomeAssessment||batch[0].outcomeAssessment))break
    if(batch.length&&[event.kind,batch[0].kind].includes('router.intake-evidence'))break
    if(batch.length&&(event.kind==='operator.message')!==(batch[0].kind==='operator.message'))break
    if(batch.length&&(event.suppressChannelOutcome===true)!==(batch[0].suppressChannelOutcome===true))break
    if(['source.message','operator.message'].includes(event.kind)&&users>=userBatchSize)break
    const candidate=[...batch,event]
    if(batch.length&&Buffer.byteLength(JSON.stringify(routerModelBody(row,candidate)))>131072)break
    batch.push(event)
    if(['source.message','operator.message'].includes(event.kind))users++
  }
  return batch
}
