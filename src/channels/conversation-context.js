import {notificationAudience} from '../../packages/dingtalk-core/group-notification.js'
import {mapIndependentReads} from '../runtime/parallel-read.js'
import {routerTaskContext} from './router-task-context.js'
import {routerTaskSummary} from './router-task-view.js'

const fail=code=>{throw Object.assign(new Error(code),{code})}
const checkedPage=({offset=0,limit=10}={})=>{
 if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(limit)||limit<1||limit>100)fail('ROUTER_CONTEXT_PAGE_INVALID')
 return {offset,limit}
}
const terminal=['completed','failed','closed','cancelled']
const columns=['taskId','sessionId','status','control','drained','requirementRevision','controlRevision','contextRevision','arrangementRevision','runSequence','leaseEpoch','updatedAt','archivedAt']
const taskProjection=`json_object(${columns.map(key=>`'${key}',json_extract(t.body,'$.${key}')`).join(',')},'title',substr(json_extract(t.body,'$.title'),1,160),'pendingQuestionCount',(SELECT count(*) FROM json_each(t.body,'$.humanRequests') WHERE json_extract(value,'$.status')='waiting-reply'))`
const refs=values=>{if(!Array.isArray(values)||values.some(value=>typeof value!=='string'||!value))fail('ROUTER_CONTEXT_REFERENCE_INVALID');return JSON.stringify([...new Set(values)])}

/** Current SQLite projections never create a second ledger. */
export function queryTaskIndex(db,{conversationId,sourceIds=[],taskIds=[],includeRecentTerminal=false,keywords=[],ownerActorIds,...page},{dependenciesReady,nextStepFor}={}){
 const {offset,limit}=checkedPage(page),sources=refs(sourceIds),tasks=refs(taskIds)
 let where=`coalesce((SELECT json_extract(r.body,'$.conversationId') FROM dynamic_router_work_routes r WHERE r.id=t.id),json_extract(t.body,'$.groupId'))=? AND ((json_extract(t.body,'$.archivedAt') IS NULL AND (? OR json_extract(t.body,'$.status') NOT IN (${terminal.map(()=>'?').join(',')}))) OR t.id IN (SELECT value FROM json_each(?)) OR EXISTS (SELECT 1 FROM dynamic_source_links l WHERE json_extract(l.body,'$.conversationId')=? AND json_extract(l.body,'$.taskId')=t.id AND json_extract(l.body,'$.sourceId') IN (SELECT value FROM json_each(?))))`
 const args=[conversationId,includeRecentTerminal===true?1:0,...terminal,tasks,conversationId,sources]
 if(ownerActorIds!==undefined){
  where+=" AND json_extract(t.body,'$.ownerActorId') IN (SELECT value FROM json_each(?))"
  args.push(refs(ownerActorIds))
 }
 if(keywords.length){
  if(!Array.isArray(keywords)||keywords.length>12||keywords.some(k=>typeof k!=='string'||!k.trim()||k.length>160))fail('ROUTER_CONTEXT_REFERENCE_INVALID')
  where+=` AND EXISTS (SELECT 1 FROM json_each(?) k WHERE instr(lower(t.id||' '||coalesce(json_extract(t.body,'$.title'),'')||' '||coalesce(json_extract(t.body,'$.objective'),'')),lower(k.value))>0)`
  args.push(JSON.stringify(keywords))
 }
 const table='(SELECT id,body FROM dynamic_tasks UNION ALL SELECT id,body FROM dynamic_archived_tasks)'
 const total=db.prepare(`SELECT count(*) AS n FROM ${table} t WHERE ${where}`).get(...args).n
 const rows=db.prepare(`SELECT ${taskProjection} AS projection FROM ${table} t WHERE ${where} ORDER BY json_extract(t.body,'$.updatedAt') DESC,t.id LIMIT ? OFFSET ?`).all(...args,limit,offset)
 return {asOf:new Date().toISOString(),tasks:rows.map(row=>{
  const task=JSON.parse(row.projection),step=nextStepFor?.(task.taskId)
  const nextStep=step&&{action:step.action.slice(0,160),owner:step.owner.slice(0,80),expectedAt:step.expectedAt,
    ...step.waitKind?{waitKind:step.waitKind}:{}}
  return {...task,...nextStep?{nextStep}:{},...dependenciesReady?{dependenciesReady:dependenciesReady(task)}:{},projection:'index',detailAvailable:true}
 }),total,hasMore:offset+rows.length<total,nextOffset:offset+rows.length}
}

export function queryReplyHistory(db,{conversationId,sourceId,taskId,notificationId,keyword,cursor,limit=10}){
 if([sourceId,taskId,notificationId,keyword].filter(value=>value!==undefined).length!==1)fail('ROUTER_REPLY_SELECTOR_REQUIRED')
 if(!Number.isSafeInteger(limit)||limit<1||limit>100||cursor!==undefined&&(!Number.isSafeInteger(cursor)||cursor<1))fail('ROUTER_CONTEXT_PAGE_INVALID')
 const clauses=["json_extract(n.body,'$.payload.conversationId')=?","json_extract(n.body,'$.kind') IN ('triage-reply','router-reply','schedule-reply','cross-channel-reply','platform-reply','fixed-topic-reply','question','status')"],args=[conversationId]
 if(keyword!==undefined){
  if(typeof keyword!=='string'||!keyword.trim()||keyword.length>160)fail('ROUTER_REPLY_KEYWORD_INVALID')
  clauses.push("json_extract(n.body,'$.state')='delivered' AND json_type(n.body,'$.payload.text')='text' AND json_type(n.body,'$.payload.artifact') IS NULL AND instr(lower(json_extract(n.body,'$.payload.text')),lower(?))>0")
  args.push(keyword.trim())
 }
 if(sourceId!==undefined){clauses.push("json_extract(n.body,'$.payload.sourceId')=?");args.push(sourceId)}
 if(taskId!==undefined){clauses.push("(json_extract(n.body,'$.taskId')=? OR json_extract(n.body,'$.payload.completionBinding.taskId')=? OR json_extract(n.body,'$.payload.blockedBinding.taskId')=? OR EXISTS (SELECT 1 FROM json_each(n.body,'$.payload.taskIds') WHERE value=?))");args.push(taskId,taskId,taskId,taskId)}
 if(notificationId!==undefined){
  // The initiating Router may check the exact receipt without browsing the destination's history.
  clauses[0]="(json_extract(n.body,'$.payload.conversationId')=? OR (json_extract(n.body,'$.kind')='cross-channel-reply' AND json_extract(n.body,'$.payload.crossChannelRequest.conversationId')=?))"
  args.push(conversationId)
  clauses.push('n.id=?');args.push(notificationId)
 }
 if(cursor!==undefined){clauses.push('n.rowid<?');args.push(cursor)}
 const rows=db.prepare(`SELECT n.rowid AS sequence,n.body FROM dynamic_notifications n WHERE ${clauses.join(' AND ')} ORDER BY n.rowid DESC LIMIT ?`).all(...args,limit+1)
 const selected=rows.slice(0,limit),replies=selected.map(row=>{
  const n=JSON.parse(row.body),p=n.payload??{},text=p.text??''
  const fields={notificationId:n.notificationId??n.id,kind:n.kind,...p.completionBinding?{completionEventId:p.completionBinding.eventId}:{},replyPurpose:p.replyPurpose,sourceId:p.sourceId,messageVersion:p.sourceVersion??p.sourceRef?.messageVersion,taskId:n.taskId??p.completionBinding?.taskId??p.blockedBinding?.taskId??p.taskIds?.[0],state:n.state,createdAt:n.createdAt,updatedAt:n.updatedAt,deliveredAt:n.deliveredAt}
  const {recipientActorIds,atAll}=notificationAudience(p)
  const crossChannelRecipients=notificationId&&n.kind==='cross-channel-reply'&&p.crossChannelRequest?.conversationId===conversationId
   ?(p.channelDestination?.type==='chat'?(p.actorId?[p.actorId]:[]):recipientActorIds??[]):undefined
  const delivery=p.taskDelivery?{
   deliveryId:p.deliveryId??n.id,
   ...p.artifact?{file:{name:p.artifact.fileName,id:p.artifact.artifactId,...p.artifact.producer?.outputRef?.startsWith('reported:')?{path:p.artifact.producer.outputRef.slice('reported:'.length)}:{}}}:{},
   recipientActorIds:recipientActorIds??[],...atAll===true?{atAll:true}:{},
  }:undefined
  return {...Object.fromEntries(Object.entries(fields).filter(([,value])=>value!==undefined)),...delivery?{delivery}:{},...crossChannelRecipients?{recipientActorIds:crossChannelRecipients}:{},...notificationId?{text}:{textPreview:text.slice(0,400),truncated:text.length>400}}
 })
 return {asOf:new Date().toISOString(),replies,hasMore:rows.length>limit,nextCursor:rows.length>limit?selected.at(-1).sequence:null}
}

/** Facts are separate from immutable admitted business packets. */
export async function conversationContext(query,conversationId,{sources=[],taskIds=[],router=false,readConcurrency=1,events=[]}={}){
 const sourceIds=new Set(sources.map(source=>source.sourceId)),tasks=new Set(taskIds)
 const quotedSources=sources.filter(source=>source.quote?.messageId),quoted=await mapIndependentReads(quotedSources,readConcurrency,source=>query('router.source-current',{conversationId,sourceId:source.sourceId}))
 const sourceQuoteLinks=[],taskReceiptQuotes=new Map()
 for(const [index,current] of quoted.entries())if(current?.quote?.currentSourceId){sourceIds.add(current.quote.currentSourceId);if(current.quote.status==='current')sourceQuoteLinks.push({sourceId:quotedSources[index].sourceId,messageVersion:quotedSources[index].version,quoteSourceId:current.quote.currentSourceId,quoteMessageVersion:current.quote.currentMessageVersion})}
 for(const [index,current] of quoted.entries())if(current?.quote?.taskIds?.length){
  taskReceiptQuotes.set(quotedSources[index].sourceId,current.quote.taskIds)
  for(const id of current.quote.taskIds)tasks.add(id)
 }
 const links=await mapIndependentReads([...sourceIds],readConcurrency,sourceId=>query('router.source-links',{sourceId}))
 const sourceTaskLinks=[]
 for(const rows of links)for(const link of rows)if(link.conversationId===conversationId){tasks.add(link.taskId);if(sourceIds.has(link.sourceId)&&Number.isSafeInteger(link.messageVersion)&&link.messageVersion>0)sourceTaskLinks.push({sourceId:link.sourceId,messageVersion:link.messageVersion,taskId:link.taskId,relation:link.relation})}
 const exact=sources.map(source=>{const ids=[...new Set([...(taskReceiptQuotes.get(source.sourceId)??[]),...sourceTaskLinks.filter(link=>link.sourceId===source.sourceId&&link.messageVersion===source.version||sourceQuoteLinks.some(quote=>quote.sourceId===source.sourceId&&quote.messageVersion===source.version&&quote.quoteSourceId===link.sourceId&&quote.quoteMessageVersion===link.messageVersion)).map(link=>link.taskId)])];return {sourceId:source.sourceId,messageVersion:source.version,status:ids.length===1?'matched':ids.length?'ambiguous':'unmatched',taskIds:ids}})
 const matched=[...new Set(exact.filter(row=>row.status==='matched'&&Number.isSafeInteger(row.messageVersion)).flatMap(row=>row.taskIds))]
 const taskHandoffs=router?await mapIndependentReads(matched,readConcurrency,taskId=>routerTaskContext(query,conversationId,taskId)):[]
 const completionEvents=events.filter(event=>event.kind==='task.completed'&&event.taskId&&event.taskEventId)
 const completionContexts=router?await mapIndependentReads(completionEvents,readConcurrency,event=>routerTaskContext(query,conversationId,event.taskId,{completionEvent:event})):[]
 const selectors=[...[...sourceIds].map(sourceId=>({sourceId})),...[...tasks].map(taskId=>({taskId}))]
 const reads=[...router?[()=>query('router.task-index',{conversationId,sourceIds:[...sourceIds],taskIds:[...tasks]})]:[],...selectors.map(selector=>async()=>({...selector,...await query('router.reply-history',{conversationId,...selector})}))]
 const values=await mapIndependentReads(reads,readConcurrency,read=>read())
 return {asOf:new Date().toISOString(),historicalReferenceOnly:true,sourceQuoteLinks,sourceTaskLinks,...router?{taskIndex:values[0],taskMatches:exact,taskHandoffs,completionContexts}:{},replyIndex:values.slice(router?1:0)}
}

export const currentContextPolicy='Host 当前账本投影（不是新交办或授权）：prepared仅表示已冻结，unknown需查询原通知，delivered才表示已确认送达。任务向需求提出者发出的提问和任务状态回复也纳入回复索引；同一问题已有通知时查原通知状态，不换措辞重复提问。同一承接不重复发送；实际进度追问应回答新事实或具体阻断。状态以本轮索引或只读查询为准，不以旧摘要推断；本轮sourceTaskLinks保留确切来源版本→任务绑定，taskIndex含当前状态与修订；当前来源或sourceQuoteLinks中Host核验的当前精确引用有唯一匹配且版本/要求足够时，明确要求执行才可直接用于Router安排，单纯查状态或进度只读不派发，不机械再次查询。同名、缺失、歧义或需要完整要求/进展/完成证据时仍查询；引用不是业务授权，Host继续校验当前来源、版本与回执。taskMatches 仅按当前精确来源/已核验引用绑定；unmatched 只表示没有精确来源绑定，不表示没有原任务。matched 的 taskHandoffs 已含接续所需原要求、状态及版本，明确要求执行、requiresFullRead=false且本次范围未变时直接交原执行会话，不重复列任务或读记忆/Skill目录。疑似续办但没有可确认的 taskId 时先找候选；有候选但要求、范围或证据仍不够时，按 taskId 精确读 detail=handoff/full，不凭同名或旧摘要重开。completionContexts 绑定本批完成命令，给任务记录结论、限制和原消息版本的真实回复状态；记录不等于独立核验，prepared/unknown仍不等于送达，已有进展回复不等于本次完成已回复。文字结果使用本轮taskOutcomeReplies里的绑定；完成附件使用该eventId作completionEventId。Host按完成事件及原sourceId/版本固定通知身份；completionReply只认该次回执，delivered不重发，prepared/unknown沿原编号对账。completion.requiresFullRead=true、证据/限制截断或需依赖验收/附件时先按taskId读full，不从预览补猜。先回复有证据的阶段结果，无关记忆维护不阻塞答复。分页剩余内容按需查询，通知预览不是完整正文。'
export const progressTaskView=task=>({task:routerTaskSummary(task),asOf:new Date().toISOString(),...Object.fromEntries(['requirements','request','completion','humanRequests'].filter(key=>task[key]!==undefined).map(key=>[key,task[key]]))})
