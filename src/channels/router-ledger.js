import {taskIsClosed} from '../tasks/lifecycle-status.js'
import {normalizeHistoricalClose} from './router-operator-close.js'
import {createExternalProgressLedger,externalProgressSchema,followUpWaitKinds,progressGoalKey} from './router-external-progress.js'
import {LOOKUP_TIMEOUT_MS,LOOKUP_LINK_EVIDENCE_BYTES,lookupTaskReadable} from './router-lookup-constants.js'
import {GLOBAL_ROUTER_SCOPE,GLOBAL_ROUTER_SESSION} from './router-identity.js'
import {ROUTER_SELF_CHECK_TIMEOUT_MS,ROUTER_TASK_REMINDER_INTERVAL,ROUTER_SELF_CHECK_BATCH_MS,ROUTER_SELF_CHECK_PAGE_SIZE,ROUTER_SELF_CHECK_CLOCK,selfCheckEvent,canReviewSelfCheckGroup,unavailableSelfCheckPage,selfCheckReviewCandidate,selfCheckIdleCandidate,taskGoalDelivered,selfCheckTaskScope,STANDALONE_SELF_CHECK_SCOPE} from './router-self-check.js'
import {collaborationKey,peerRoles,peerAvailable,sameCollaboration,peerMessageKey,peerWaitReceiptId} from '../tasks/peer-work.js'
import {bindTaskMilestone,taskMilestonePending} from '../tasks/milestone-notification.js'
import {triageHandoff,routerTriageConclusion} from './triage-conclusion.js'
import {inspectionHoldsExecution,inspectionIsCurrent,interruptionIsCurrent,taskWaitIdentity,MIN_WAIT_RECHECK_MS} from '../tasks/inspection.js'
import {checkArrangementRange,queryArrangementHistory} from './router-arrangement-history.js'
import {queryTaskIndex,queryReplyHistory} from './conversation-context.js'
import {createHash} from 'node:crypto'
import {containsSecret} from '../memory/format.js'
import {assessmentOperationId,reassessedReplyId,crossChannelReplyId,normalizeDeliveryDestination,blockedReplyId,completionReplyId,completionResultView,currentOutcomeBinding,isOutcomeChannelSource,isTaskOutcome,outcomeHandoffSources,outcomeOverviewRefs,outcomeSourceExcerpt,outcomeContinuationText,previousReworkResult,reviewReturnStreak,outcomeOriginId,suppressChannelOutcome,isAchievedWorkOutcome} from './router-task-context.js'
import {querySourceHistory,queryCurrentSource,queryWorkCurrentSource,queryWorkSourceHistory,queryRouterInboxHistory,sourceHistorySchema} from './source-history.js'
import {normalizeRouterHandoff,recordRouterHandoff,ROUTER_HANDOFF_POLICY} from './router-handoff.js'
import {assertConversationReply,assertNoConversationReplySecrets} from './message-safety.js'

export const routerSchemaVersion = '1'
export const routerTables = ['conversations','router_inbox','triage','source_links','dependencies','completion_evaluations','router_rotations','router_actions','router_upgrade_audit']
export const routerWorkSchema = `
CREATE TABLE IF NOT EXISTS dynamic_router_work_routes(id TEXT PRIMARY KEY,body TEXT NOT NULL CHECK(json_valid(body)));
CREATE INDEX IF NOT EXISTS dynamic_router_work_conversation ON dynamic_router_work_routes(json_extract(body,'$.conversationId'));
CREATE INDEX IF NOT EXISTS dynamic_dependency_prerequisite ON dynamic_dependencies(json_extract(body,'$.prerequisiteTaskId'));
CREATE INDEX IF NOT EXISTS dynamic_dependency_late_completion ON dynamic_dependencies(json_extract(body,'$.lateCompletionEventId'))
 WHERE json_extract(body,'$.lateCompletionEventId') IS NOT NULL;
`
export const routerSchema = routerTables.map(name => `CREATE TABLE IF NOT EXISTS dynamic_${name}(id TEXT PRIMARY KEY,body TEXT NOT NULL CHECK(json_valid(body)));`).join('\n') + `
${sourceHistorySchema}
${routerWorkSchema}
CREATE INDEX IF NOT EXISTS dynamic_source_link_task ON dynamic_source_links(json_extract(body,'$.taskId'),json_extract(body,'$.conversationId'));
CREATE INDEX IF NOT EXISTS dynamic_source_link_source ON dynamic_source_links(json_extract(body,'$.conversationId'),json_extract(body,'$.sourceId'));
CREATE UNIQUE INDEX IF NOT EXISTS dynamic_router_event ON dynamic_router_inbox(json_extract(body,'$.conversationId'),json_extract(body,'$.eventId'));
CREATE UNIQUE INDEX IF NOT EXISTS dynamic_dependency_pair ON dynamic_dependencies(json_extract(body,'$.taskId'),json_extract(body,'$.prerequisiteTaskId'));
`
const deliverableQueueRow = `json_extract(body,'$.state')='pending'
  AND json_extract(body,'$.deliveryHold') IS NULL AND json_extract(body,'$.sharedHold') IS NULL`
const lookupReplyQueueRow = `json_extract(body,'$.kind')='router.lookup.completed'`
const selfCheckQueueRow = `json_extract(body,'$.kind') IN ('router.self-check','router.self-check.completed','router.external-progress.completed')`
export const routerPendingQueueIndex = `DROP INDEX IF EXISTS dynamic_router_foreground_queue;
DROP INDEX IF EXISTS dynamic_router_background_self_check_queue;
CREATE INDEX IF NOT EXISTS dynamic_router_pending_queue
 ON dynamic_router_inbox(json_extract(body,'$.conversationId')) WHERE ${deliverableQueueRow};
-- Rebuilding the inbox observer performs one lookup per stored message.
CREATE INDEX IF NOT EXISTS dynamic_router_inbox_source
 ON dynamic_router_inbox(json_extract(body,'$.sourceId')) WHERE json_type(body,'$.sourceId')='text';
CREATE INDEX IF NOT EXISTS dynamic_router_foreground_queue_v2
 ON dynamic_router_inbox(json_extract(body,'$.conversationId')) WHERE ${deliverableQueueRow} AND NOT ${selfCheckQueueRow};
CREATE INDEX IF NOT EXISTS dynamic_router_background_self_check_queue_v2
 ON dynamic_router_inbox(json_extract(body,'$.conversationId')) WHERE ${deliverableQueueRow} AND ${selfCheckQueueRow};
CREATE INDEX IF NOT EXISTS dynamic_router_self_check_window
 ON dynamic_router_inbox(json_extract(body,'$.conversationId'),json_extract(body,'$.selfCheck.round'),json_extract(body,'$.selfCheck.readyAt'))
 WHERE json_extract(body,'$.kind')='router.self-check.completed';
CREATE INDEX IF NOT EXISTS dynamic_router_progress_window
 ON dynamic_router_inbox(json_extract(body,'$.conversationId'),json_extract(body,'$.selfCheck.round'),json_extract(body,'$.selfCheck.readyAt'))
 WHERE json_extract(body,'$.kind')='router.external-progress.completed';`
// 以派生索引筛出还需要核对的行，不为巡检解码整份 Router 历史。
const outcomeCandidates = `json_extract(body,'$.trackOutcome')=1 AND json_extract(body,'$.suppressChannelOutcome') IS NOT 1
 AND (json_extract(body,'$.state')='pending' OR json_extract(body,'$.state')='consumed' AND (json_extract(body,'$.outcomeDisposition.kind')='not-reported' OR json_extract(body,'$.reuseDecisionPending')=1))`
const selfCheckPageSize=ROUTER_SELF_CHECK_PAGE_SIZE
const readySelfCheck=`coalesce(json_extract(body,'$.selfCheck.readyAt'),0)<=?`
const selfCheckCreatedAt="json_extract(body,'$.createdAt')"
const selfCheckRecentCandidate=`json_extract(body,'$.state') IN ('pending','consumed')
  AND json_extract(body,'$.kind') IN ('source.message','task.completed','task.blocked')`
const scheduleSourceId=(body="body")=>`json_extract(${body},'$.requestIdentity.routerSchedule.scheduleId')`
const scheduleOccurrence=(body="body")=>`julianday(json_extract(${body},'$.requestIdentity.routerSchedule.occurrenceAt'))`
const scheduleTaskOrigin=(body="body")=>`coalesce(json_extract(${body},'$.metadata.authorizationSourceId'),json_extract(${body},'$.metadata.work.sourceId'),json_extract(${body},'$.sourceRefs[0]'))`
const outcomeGapRows = `${outcomeCandidates} AND json_extract(body,'$.state')='consumed'
 AND json_extract(body,'$.kind')='task.completed' AND json_extract(body,'$.sharedHold') IS NULL
 AND json_extract(body,'$.deliveryHold') IS NULL`
const peerWaitTaskRows="json_extract(body,'$.status')='active' AND json_extract(body,'$.drained')=1 AND json_extract(body,'$.metadata.work.cooperative')=1"
const outcomeGapPageSize=32
export const routerOutcomeInspectionIndex = externalProgressSchema+`CREATE TABLE IF NOT EXISTS dynamic_task_routine_review(
 task_id TEXT PRIMARY KEY, evidence_key TEXT NOT NULL, reviewed_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS dynamic_router_schedule_source
 ON dynamic_sources(${scheduleSourceId()},${scheduleOccurrence()} DESC,id) WHERE ${scheduleSourceId()} IS NOT NULL;
CREATE INDEX IF NOT EXISTS dynamic_router_schedule_inbox
 ON dynamic_router_inbox(json_extract(body,'$.schedule.scheduleId')) WHERE json_extract(body,'$.kind')='router.schedule';
CREATE INDEX IF NOT EXISTS dynamic_delivered_task_quote ON dynamic_notifications(json_extract(body,'$.payload.conversationId'),json_extract(body,'$.receipt.messageId'))
 WHERE json_extract(body,'$.state')='delivered';
CREATE INDEX IF NOT EXISTS dynamic_router_schedule_reply_event
 ON dynamic_notifications(json_extract(body,'$.payload.scheduleEventId')) WHERE json_extract(body,'$.kind')='schedule-reply';
DROP INDEX IF EXISTS dynamic_router_schedule_task_origin;
CREATE INDEX IF NOT EXISTS dynamic_router_schedule_task_origin_v2
 ON dynamic_tasks(${scheduleTaskOrigin()},id);
CREATE INDEX IF NOT EXISTS dynamic_router_outcome_pending_decision
 ON dynamic_router_inbox(json_extract(body,'$.state'),json_extract(body,'$.createdAt')) WHERE ${outcomeCandidates};
CREATE INDEX IF NOT EXISTS dynamic_router_outcome_gap_order
 ON dynamic_router_inbox(${selfCheckCreatedAt},id) WHERE ${outcomeGapRows};
CREATE INDEX IF NOT EXISTS dynamic_router_self_check_recent
 ON dynamic_router_inbox(${selfCheckCreatedAt},id) WHERE ${selfCheckRecentCandidate};
CREATE INDEX IF NOT EXISTS dynamic_router_self_check_scope_recent
 ON dynamic_router_inbox(json_extract(body,'$.conversationId'),${selfCheckCreatedAt} DESC,id) WHERE ${selfCheckRecentCandidate};
CREATE INDEX IF NOT EXISTS dynamic_assistance_gap_inbox ON dynamic_router_inbox(id)
  WHERE json_extract(body,'$.state')='pending' AND json_type(body,'$.selfCheck.taskReminder.assistanceGap')='object';
CREATE INDEX IF NOT EXISTS dynamic_assistance_send_due ON dynamic_task_progress_followup(json_extract(body,'$.assistanceRegisteredAt'),task_id)
  WHERE json_type(body,'$.assistanceRegisteredAt')='text' AND json_type(body,'$.assistanceNoticeId') IS NULL;
CREATE INDEX IF NOT EXISTS dynamic_task_next_step_due
 ON dynamic_task_progress_followup(json_extract(body,'$.nextStep.expectedAt'),task_id)
 WHERE json_type(body,'$.nextStep.expectedAt')='text' AND json_extract(body,'$.reminderSent') IS NOT 1;
DROP INDEX IF EXISTS dynamic_router_self_check_planned;
CREATE INDEX IF NOT EXISTS dynamic_router_lookup_history
 ON dynamic_router_actions(json_extract(body,'$.conversationId'),json_extract(body,'$.result.lookup.completedAt') DESC,id)
 WHERE json_extract(body,'$.result.lookup.state')='completed' AND json_type(body,'$.result.lookup.sourceId')='text';
CREATE INDEX IF NOT EXISTS dynamic_router_self_check_accepted
 ON dynamic_router_actions(json_extract(body,'$.result.lookup.selfCheckEventId'));
DROP INDEX IF EXISTS dynamic_task_self_check_candidate;
CREATE INDEX IF NOT EXISTS dynamic_task_peer_wait_candidates ON dynamic_tasks(id) WHERE ${peerWaitTaskRows};
CREATE INDEX IF NOT EXISTS dynamic_task_work_group ON dynamic_tasks(json_extract(body,'$.metadata.work.id'));
CREATE INDEX IF NOT EXISTS dynamic_router_cross_channel_effect
 ON dynamic_notifications(json_extract(body,'$.payload.crossChannelRequest.effectId')) WHERE json_extract(body,'$.kind')='cross-channel-reply';
CREATE TABLE IF NOT EXISTS dynamic_reuse_audiences(id TEXT PRIMARY KEY,body TEXT NOT NULL CHECK(json_valid(body)));
CREATE INDEX IF NOT EXISTS dynamic_router_reuse_task ON dynamic_tasks(json_extract(body,'$.metadata.routerReuse.key')) WHERE json_type(body,'$.metadata.routerReuse.key')='text';
CREATE INDEX IF NOT EXISTS dynamic_router_related_task ON dynamic_tasks(json_extract(body,'$.metadata.routerRelated.key')) WHERE json_type(body,'$.metadata.routerRelated.key')='text';
CREATE INDEX IF NOT EXISTS dynamic_router_reuse_audience ON dynamic_reuse_audiences(json_extract(body,'$.taskId'));
`
const fail = code => { throw Object.assign(new Error(code), {code}) }
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const required = value => typeof value === 'string' && value.length ? value : fail('ROUTER_ARGUMENT_INVALID')
const bounded = (value, max = 15) => Number.isSafeInteger(value ?? max) && (value ?? max) > 0 && (value ?? max) <= max ? value ?? max : fail('ROUTER_ARGUMENT_INVALID')

// 仅由任务账本事务调用；不持有第二个数据库或模型历史。
export function createRouterLedger({db, get, put, all, reduce, wake, saveTask, blockers, taskHumanWait, digest, verifyDependencyArtifact, taskWebInputHistory=()=>[], taskWebReopenSources=()=>[]}) {
  const rows = name => all(`dynamic_${name}`)
  const read = (name, id, optional = false) => get(`dynamic_${name}`, id, optional)
  const write = (name, row) => put(`dynamic_${name}`, row)
  const changed = result => ({result, dispatchEligible:false})
  const viewExternalTask=(id,scope)=>{
    const task=read('tasks',id,true)
    if(selfScope(task)!==scope)return
    const source=task&&read('sources',outcomeOriginId(task),true)
    if(!source||(scope===STANDALONE_SELF_CHECK_SCOPE?source.channel!=='web':source.groupId!==scope)||source.actorId!==task.ownerActorId||source.retracted||source.authorizationRevoked||source.triageHold||source.archiveRestoreHold||!latest(source))return
    return task
  }
  const externalProgress=createExternalProgressLedger({db,changed,conversationOf,taskFor:viewExternalTask,viewTask:viewExternalTask,enqueue,reviewEvidenceKey:routineReviewKey,assistanceReceiptValid,assistanceIntentValid,
    deliveryWindow:(scope,round,now)=>{
      const event=read('router_inbox',round,true),root=dueFollowUpRoot(event)
      return selfCheckDeliveryWindow({conversationId:scope,selfCheckEventId:root?.id??round},now,150,true)
    },
    dueTaskForRound:(scope,round)=>{
      const event=read('router_inbox',round,true),root=dueFollowUpRoot(event)
      if(!root)return
      if(event.conversationId!==scope||event.state!=='pending'||event.sharedHold||event.deliveryHold)fail('ROUTER_FOLLOW_UP_WATCH_SCOPE')
      return root.taskId
    }})
  // Dispatch scope is Router bookkeeping, not a Work channel or memory group.
  const workRoute=task=>task?.metadata?.routerOwned===true?read('router_work_routes',task.taskId,true):undefined
  const taskScope=task=>task?.metadata?.routerOwned===true?workRoute(task)?.conversationId:task?.conversationId??task?.groupId
  const selfScope=task=>taskScope(task)??selfCheckTaskScope(task)
  const outcomeBinding=(task,event,conversationId)=>currentOutcomeBinding(task,event,conversationId,taskScope(task))
  const dependencyEvidenceRefs=result=>(result?.evidence??[]).map(item=>typeof item==='string'?item:item?.ref??item?.path??item?.id)
    .filter(ref=>typeof ref==='string')
  const dependencyCompletionEvidence=(task,completionEventId)=>({
    completionEventId,prerequisiteRequirementRevision:task.requirementRevision,evidenceRefs:dependencyEvidenceRefs(task.completion.result),
  })
  function readEvent(id){
    const found=db.prepare('SELECT body FROM dynamic_task_events WHERE id=? UNION ALL SELECT body FROM dynamic_archived_task_events WHERE id=?').all(id,id)
    if(found.length>1)fail('ROUTER_EVENT_IDENTITY_CONFLICT')
    return found.length?JSON.parse(found[0].body):null
  }
  // 复用现有会话/消息/版本索引，不能为每条候选反复解码全部来源正文。
  const newerSource = db.prepare("SELECT 1 FROM dynamic_sources WHERE json_extract(body,'$.groupId')=? AND json_extract(body,'$.messageId')=? AND json_extract(body,'$.version')>? LIMIT 1")
  const latest = source => !newerSource.get(source.groupId,source.messageId,source.version)
  function sourceOf(a, scheduling = false) {
    const source = read('sources', required(a.sourceId))
    if (source.version !== a.messageVersion || !scheduling && (!latest(source) || source.authorizationRevoked || source.triageHold || source.archiveRestoreHold)) fail('ROUTER_SOURCE_STALE')
    if (a.conversationId !== undefined && source.groupId !== a.conversationId) fail('ROUTER_CONVERSATION_SCOPE')
    return source
  }
  function followUpSource(sourceId,version,group,actor){
    const row=read('sources',sourceId,true)
    return row?.channel==='im'&&row.actorId===actor&&row.groupId===group&&row.version===version
      &&!row.retracted&&!row.authorizationRevoked&&!row.triageHold&&!row.archiveRestoreHold&&latest(row)
  }
  function validFollowUp(wake,conversationId){
    return !!wake&&followUpSource(wake.grantSourceId,wake.grantVersion,wake.grantGroupId,wake.actorId)
      &&followUpSource(wake.sourceId,wake.sourceVersion,conversationId,wake.actorId)
  }
  function conversationOf(a, business = true) {
    const row = read('conversations', required(a.conversationId))
    if (a.generation !== undefined && row.generation !== a.generation || business && row.phase !== 'active') fail('ROUTER_GENERATION_STALE')
    return row
  }
  const scheduleGrantId=id=>`router-schedule-grant:${id}`
  const scheduleGrant=id=>read('router_actions',scheduleGrantId(id),true)
  function scheduleAuthority(source,conversationId,actorId,version){
    return isOutcomeChannelSource(source,conversationId)
      &&source.actorId===actorId&&source.version===version&&!source.retracted&&!source.authorizationRevoked
      &&!source.triageHold&&!source.archiveRestoreHold&&latest(source)
  }
  function scheduleGrantTask(grant){
    if(!grant||grant.revoked)return null
    const task=read('tasks',grant.taskId,true),source=read('sources',grant.sourceId,true)
    const originId=outcomeOriginId(task),origin=originId&&read('sources',originId,true)
    return task&&!taskIsClosed(task)&&taskScope(task)===grant.conversationId&&task.ownerActorId===grant.actorId&&!task.archivedAt
      &&!task.archiveRestoreHold&&!task.archiveRestore?.reviewRequired
      &&scheduleAuthority(source,grant.conversationId,grant.actorId,grant.messageVersion)
      &&scheduleAuthority(origin,grant.conversationId,grant.actorId,origin?.version)?task:null
  }
  function legacyReminderOrigins(event){
    if(event?.kind!=='router.schedule'||event.state!=='pending'||event.sharedHold||event.deliveryHold
      ||event.conversationId!==GLOBAL_ROUTER_SCOPE||!event.schedule||event.schedule.targetTaskId||scheduleGrant(event.schedule.scheduleId)
      ||event.scheduleOriginResult!=='ready')
      fail('ROUTER_SCHEDULE_EVENT_REQUIRED')
    const origins=new Map()
    for(const proof of event.scheduleOriginProofs??[]){
      const origin=proof?.sourceId&&read('sources',proof.sourceId,true)
      if(origin&&scheduleAuthority(origin,origin.groupId,origin.actorId,proof.messageVersion))
        origins.set(origin.actorId,origin)
    }
    // All sources are from the same admitted conversation. Never mix scopes.
    if(!origins.size||new Set([...origins.values()].map(row=>row.groupId)).size!==1)
      fail('ROUTER_SCHEDULE_ORIGIN_UNPROVEN')
    return origins
  }
  const legacyGrant=(taskId,origin)=>({taskId,sourceId:origin.sourceId,actorId:origin.actorId,
    conversationId:origin.groupId,messageVersion:origin.version})
  function optionalContinuation(value,eventId){
    if(value===undefined)return undefined
    if(typeof value!=='string'||!value.trim()||value.length>2000)fail('ROUTER_CONTINUATION_INVALID')
    return {eventId,text:value.trim()}
  }
  function boundScheduleTask(event,conversationId,allowConsumed=false){
    if(event?.kind!=='router.schedule'||(event.state!=='pending'&&!(allowConsumed&&event.state==='consumed'))||event.sharedHold||event.deliveryHold
      ||event.conversationId!==conversationId||!event.schedule?.targetTaskId)fail('ROUTER_SCHEDULE_EVENT_REQUIRED')
    // A confirmed legacy reminder is scoped only for this occurrence, never a
    // permanent grant or a replacement timer.
    if(event.legacyReminderOrigin){
      if(scheduleGrant(event.schedule.scheduleId))fail('ROUTER_SCHEDULE_GRANT_STALE')
      const origin=read('sources',event.legacyReminderOrigin.sourceId,true)
      const task=origin&&origin.groupId===conversationId&&origin.version===event.legacyReminderOrigin.messageVersion
        &&scheduleGrantTask(legacyGrant(event.schedule.targetTaskId,origin))
      if(!selfCheckReviewCandidate(task))fail('ROUTER_SCHEDULE_GRANT_STALE')
      return task
    }
    const grant=scheduleGrant(event.schedule.scheduleId)
    if(grant?.revision!==event.schedule.grantRevision||grant?.taskId!==event.schedule.targetTaskId
      ||grant?.conversationId!==conversationId)fail('ROUTER_SCHEDULE_GRANT_STALE')
    return scheduleGrantTask(grant)??fail('ROUTER_SCHEDULE_GRANT_STALE')
  }
  function selfCheckAcceptedTasks(eventId,taskIds){
    return db.prepare(`SELECT DISTINCT task.value AS taskId FROM dynamic_router_actions action
        JOIN json_each(action.body,'$.result.lookup.taskIds') task
        WHERE json_extract(action.body,'$.result.lookup.selfCheckEventId')=? AND task.value IN (SELECT value FROM json_each(?))
        ORDER BY taskId`).all(eventId,JSON.stringify(taskIds)).map(row=>row.taskId)
  }
  function settleDelegatedReview(a){
    const conversation=conversationOf(a),event=read('router_inbox',a.eventId,true)
    if(event?.kind!=='router.self-check.completed'||event.conversationId!==conversation.id
      ||event.state!=='pending'||event.sharedHold||event.deliveryHold||event.selfCheck?.historicalReview
      ||event.lookupResult?.state!=='completed'||!['summary','evidence-page'].includes(event.selfCheck?.mode)
      ||event.selfCheck.taskIds.length!==1)return changed({settled:false})
    const [taskId]=event.selfCheck.taskIds,mode=event.selfCheck.mode
    const cursor=mode==='evidence-page'?event.lookupResult.nextCursor:null
    if(mode==='evidence-page'&&(typeof cursor!=='string'||!cursor)
      ||selfScope(read('tasks',taskId,true))!==conversation.id)return changed({settled:false})
    const receipts=db.prepare(`SELECT id,body FROM dynamic_router_actions
      WHERE json_extract(body,'$.conversationId')=?
        AND json_extract(body,'$.result.lookup.conversationId')=?
        AND json_extract(body,'$.result.lookup.selfCheckEventId')=?
        AND json_extract(body,'$.result.lookup.mode')='evidence-page'
        AND json_extract(body,'$.result.lookup.taskIds')=?
        AND json_extract(body,'$.result.lookup.cursor') IS ? LIMIT 2`)
      .all(conversation.id,conversation.id,event.id,JSON.stringify([taskId]),cursor)
    if(receipts.length!==1)return changed({settled:false})
    const lookup=JSON.parse(receipts[0].body).result.lookup
    if(lookup.id!==receipts[0].id)return changed({settled:false})
    if(lookup.state==='completed'){
      const callback=read('router_inbox','router-event:'+hash([conversation.id,'lookup:'+lookup.id]),true)
      if(callback?.kind!=='router.self-check.completed'||callback.conversationId!==conversation.id
        ||!['pending','consumed'].includes(callback.state)||callback.sharedHold||callback.deliveryHold
        ||callback.selfCheck?.requestEventId!==event.id
        ||callback.selfCheck.taskIds?.length!==1||callback.selfCheck.taskIds[0]!==taskId
        ||callback.selfCheck.mode!=='evidence-page'||callback.lookupResult?.lookupId!==lookup.id
        ||callback.lookupResult.state!=='completed')return changed({settled:false})
    }else if(lookup.state!=='pending'||!(Date.parse(lookup.deadlineAt)>Date.now()))return changed({settled:false})
    command('router.settle',{conversationId:conversation.id,generation:conversation.generation,
      eventIds:[event.id],operationId:'self-check-evidence-delegated:'+event.id})
    return changed({settled:read('router_inbox',event.id,true)?.state==='consumed'})
  }
  function selfCheckDeliveryWindow(lookup,now,windowMs,external=false){
    const parent=read('router_inbox',lookup.selfCheckEventId,true)
    const round=parent?.selfCheck?.round??parent?.id??lookup.selfCheckEventId
    if(windowMs===0)return {round}
    const previous=db.prepare(`SELECT json_extract(body,'$.selfCheck.readyAt') AS readyAt
      FROM dynamic_router_inbox WHERE json_extract(body,'$.kind')=${external?"'router.external-progress.completed'":"'router.self-check.completed'"}
      AND json_extract(body,'$.conversationId')=? AND json_extract(body,'$.selfCheck.round')=?
      AND json_extract(body,'$.selfCheck.readyAt')>? ORDER BY readyAt LIMIT 1`).get(lookup.conversationId,round,now)
    return {round,readyAt:previous?.readyAt??now+windowMs}
  }
  function enqueue(conversationId, eventId, payload) {
    const id = `router-event:${hash([conversationId,eventId])}`
    const prior = read('router_inbox', id, true)
    if (prior) return prior
    const row = {id,conversationId,eventId,...payload,state:'pending',createdAt:new Date().toISOString()}
    write('router_inbox',row)
    return row
  }
  // An audience link is deliberately not a task source/approval, peer link,
  // or group membership. The Work stays in its original scope.
  const audienceId=source=>`reuse-audience:${hash([source.groupId,source.sourceId,source.version])}`
  const reuseReplyId=row=>`router-operation:${hash([row.conversationId,'reuse-outcome',row.id])}`
  const activeChannelSource=(source,conversationId)=>isOutcomeChannelSource(source,conversationId)&&source.actorId
    &&!source.retracted&&!source.authorizationRevoked&&!source.triageHold&&!source.archiveRestoreHold&&latest(source)
  const reusableTask=(task,record)=>task?.metadata?.routerReuse?.key===record.key
    &&task.requirementRevision===record.requirementRevision&&(task.contextRevision??0)===record.contextRevision
    &&!task.archivedAt&&!task.archiveRestoreHold&&!task.archiveRestore?.reviewRequired
  const sharedKey=value=>typeof value==='string'?value.normalize('NFKC').trim().replace(/\s+/gu,' ').toLowerCase():''
  function currentSharedPlan(conversation,source){
    const event=sourceMessageEvent(source)
    return conversation.sharedSessionId===GLOBAL_ROUTER_SESSION&&activeChannelSource(source,conversation.id)
      &&event?.state==='pending'&&!event.sharedHold&&!event.deliveryHold&&!source.resources?.length
  }
  function relatedPlan(a,conversation,source){
    if(a.relatedSubject===undefined)return
    const key=sharedKey(a.relatedSubject)
    if(!key||key.length>500||!currentSharedPlan(conversation,source)||a.peerRequestEventId!==undefined
      ||a.tasks.some(task=>task.sourceRefs?.some(id=>id!==source.sourceId)))fail('ROUTER_RELATED_SCOPE')
    assertNoConversationReplySecrets(key)
    const fingerprint=hash(key)
    const candidates=all('dynamic_tasks',`WHERE json_type(body,'$.metadata.routerRelated.key')='text'
      AND json_extract(body,'$.metadata.routerRelated.key')=? AND coalesce((SELECT json_extract(r.body,'$.conversationId') FROM dynamic_router_work_routes r WHERE r.id=dynamic_tasks.id),json_extract(body,'$.groupId'))<>?
      AND json_extract(body,'$.status')='active' AND json_extract(body,'$.control')='active'`,[fingerprint,conversation.id])
    const relatedWork=candidates.some(task=>{
      const record=task.metadata.routerRelated,origin=read('sources',record.sourceId,true)
      return task.requirementRevision===record.requirementRevision&&(task.contextRevision??0)===record.contextRevision
        &&!task.archivedAt&&!task.archiveRestoreHold&&!task.archiveRestore?.reviewRequired&&activeChannelSource(origin,taskScope(task))
        &&origin.version===record.sourceVersion&&read('conversations',taskScope(task),true)?.sharedSessionId===conversation.sharedSessionId
    })
    return {relatedWork,record:{key:fingerprint,sourceId:source.sourceId,sourceVersion:source.version}}
  }
  function reusePlan(a,conversation,source){
    if(a.reusableObjective===undefined)return
    const key=sharedKey(a.reusableObjective)
    if(!key||key.length>500||!currentSharedPlan(conversation,source)
      ||a.tasks.length!==1||a.tasks[0]?.workRole!=='investigation'||a.tasks[0]?.reportsFinal!==true
      ||a.tasks[0].sourceRefs?.some(id=>id!==source.sourceId)||a.tasks[0].milestone!==undefined||a.dependencies?.length||a.peerRequestEventId!==undefined)
      fail('ROUTER_REUSE_SCOPE')
    const id=audienceId(source),prior=read('reuse_audiences',id,true)
    if(prior)fail('ROUTER_REUSE_ALREADY_LINKED')
    if(sourceLinks.get(source.groupId,source.sourceId,source.version))fail('ROUTER_REUSE_ALREADY_LINKED')
    assertNoConversationReplySecrets(key)
    const fingerprint=hash(key)
    const matches=all('dynamic_tasks',`WHERE json_type(body,'$.metadata.routerReuse.key')='text'
      AND json_extract(body,'$.metadata.routerReuse.key')=? AND coalesce((SELECT json_extract(r.body,'$.conversationId') FROM dynamic_router_work_routes r WHERE r.id=dynamic_tasks.id),json_extract(body,'$.groupId'))<>?
      AND json_extract(body,'$.status') IN ('active','completed') AND json_extract(body,'$.control')='active'`,[fingerprint,conversation.id]).filter(task=>{
      const record=task.metadata.routerReuse,origin=read('sources',record.sourceId,true)
      const settled=task.status==='completed'&&read('router_inbox',`router-event:${hash([taskScope(task),'task-completed:'+task.completion?.commandId])}`,true)?.state!=='pending'
      return !settled&&reusableTask(task,record)&&activeChannelSource(origin,taskScope(task))&&origin.version===record.sourceVersion
        &&read('conversations',taskScope(task),true)?.sharedSessionId===conversation.sharedSessionId
    })
    if(matches.length>1)fail('ROUTER_REUSE_AMBIGUOUS')
    if(!matches.length)return {record:{key:fingerprint,sourceId:source.sourceId,sourceVersion:source.version}}
    const task=matches[0],record=task.metadata.routerReuse
    write('reuse_audiences',{id,taskId:task.taskId,conversationId:source.groupId,sourceId:source.sourceId,messageVersion:source.version,
      actorId:source.actorId,requirementRevision:record.requirementRevision,contextRevision:record.contextRevision})
    return {reused:{status:'reused',sourceId:source.sourceId,messageVersion:source.version}}
  }
  const reuseAudiences=taskId=>all('dynamic_reuse_audiences',"WHERE json_extract(body,'$.taskId')=?",[taskId]).filter(a=>!a.outcomeQueued)
  function publishReuseAudiences(audiences,eventId,result,terminal){
    const groups=new Set()
    for(const audience of audiences){
      const source=read('sources',audience.sourceId,true)
      if(terminal){audience.outcomeQueued=true;write('reuse_audiences',audience)}
      if(!activeChannelSource(source,audience.conversationId)||source.version!==audience.messageVersion||source.actorId!==audience.actorId)continue
      enqueue(audience.conversationId,`reuse-outcome:${hash([audience.id,eventId])}`,{kind:'router.reuse.result',sourceId:source.sourceId,messageVersion:source.version,reuseResult:typeof result==='string'?{text:result}:result})
      groups.add(audience.conversationId)
    }
    return [...groups]
  }
  function endChangedReuse(task){
    const record=task.metadata?.routerReuse
    if(!record||task.control!=='cancelled'&&reusableTask(task,record))return []
    const result={change:task.control==='cancelled'?'cancelled':'scope-changed'}
    return publishReuseAudiences(reuseAudiences(task.taskId),`changed:${task.requirementRevision}:${task.contextRevision}:${task.controlRevision}`,result,true)
  }
  function currentReuseAudiences(task){
    const record=task?.metadata?.routerReuse
    if(!record||!reusableTask(task,record))return []
    return reuseAudiences(task.taskId).filter(a=>{
      const source=read('sources',a.sourceId,true)
      return a.requirementRevision===record.requirementRevision&&a.contextRevision===record.contextRevision
        &&activeChannelSource(source,a.conversationId)&&source.version===a.messageVersion&&source.actorId===a.actorId
    })
  }
  function queueReuseOutcomes(row,event,decision){
    if(!row.trackOutcome)return []
    const task=read('tasks',row.taskId,true)
    if(!outcomeBinding(task,event,row.conversationId))return []
    const audiences=currentReuseAudiences(task),groups=new Set()
    if(!audiences.length)return []
    const selected=new Map((decision?.replies??[]).map(reply=>[reply.audienceId,reply.text]))
    const skipped=new Set(decision?.skipAudienceIds??[])
    // A source may be withdrawn while Router is deciding; only current rows are eligible.
    for(const audience of audiences){
      const text=selected.get(audience.id)
      if(text!==undefined){
        for(const id of publishReuseAudiences([audience],event.id,text,event.kind==='task.completed'))groups.add(id)
      }else if(event.kind==='task.completed'&&skipped.has(audience.id)){
        audience.outcomeQueued=true
        audience.outcomeDecision='no-reply'
        write('reuse_audiences',audience)
      }
    }
    if(event.kind==='task.completed')row.reuseDecisionPending=audiences.some(audience=>!selected.has(audience.id)&&!skipped.has(audience.id))
    return [...groups]
  }
  function transferReuse(previous,next){
    const record=previous.metadata?.routerReuse
    if(!record||!reusableTask(previous,record))return
    const requirementRevision=next.requirementRevision,contextRevision=next.contextRevision??0
    next.metadata.routerReuse={...record,requirementRevision,contextRevision}
    for(const audience of reuseAudiences(previous.taskId)){
      if(audience.requirementRevision===record.requirementRevision&&audience.contextRevision===record.contextRevision)
        write('reuse_audiences',{...audience,taskId:next.taskId,requirementRevision,contextRevision})
    }
    delete previous.metadata.routerReuse
    saveTask(previous)
  }
  function reuseDelivery(q){
    conversationOf(q)
    const row=read('router_inbox',required(q.eventId),true)
    if(row?.kind!=='router.reuse.result'||row.conversationId!==q.conversationId||row.state!=='pending'||row.sharedHold||row.deliveryHold)
      fail('ROUTER_REUSE_RESULT_SCOPE')
    const source=read('sources',row.sourceId,true)
    if(!activeChannelSource(source,row.conversationId)||source.version!==row.messageVersion)return null
    return {source,...row.reuseResult,notificationId:reuseReplyId(row)}
  }
  function routeSource(source){
    if(source.routed)return changed({source})
    sourceOf({sourceId:source.sourceId,messageVersion:source.version,conversationId:source.groupId})
    const event=enqueue(source.groupId,`source:${source.sourceId}`,{kind:'source.message',sourceId:source.sourceId,messageVersion:source.version,directRouter:true})
    source.routed=true;source.routedAt=new Date().toISOString();source.routeReceipt={kind:'router',eventId:event.id};write('sources',source)
    return changed({source,routerEvents:[event]})
  }
  function sourceMessageEvent(source) {
    if(source.routeReceipt?.kind!=='router')return
    const event=read('router_inbox',source.routeReceipt.eventId,true)
    return event?.kind==='source.message'&&event.sourceId===source.sourceId&&event.messageVersion===source.version&&event.conversationId===source.groupId?event:undefined
  }
  function triageConclusion(event,source){
    if(event.triageDecisionId===undefined)return undefined // Never backfill old/in-flight packets.
    const row=read('triage',event.triageDecisionId,true),decision=row?.decision
    if(!row||row.id!==`triage:${event.sourceId}`||row.state!=='committed'||row.conversationId!==event.conversationId||row.sourceId!==event.sourceId||row.messageVersion!==event.messageVersion||decision?.sourceId!==row.sourceId||decision.messageVersion!==row.messageVersion||decision.needsHandling!==true)fail('ROUTER_TRIAGE_BINDING_INVALID')
    const value={decisionId:row.id,conversationId:row.conversationId,sourceId:row.sourceId,messageVersion:row.messageVersion,...triageHandoff(decision.handoff)}
    return routerTriageConclusion({...event,source,triageConclusion:value})
  }
  const pendingInbox = (conversationId, deliverable) => rows('router_inbox').filter(row=>row.conversationId===conversationId&&row.state==='pending'&&(!deliverable||!row.deliveryHold&&!row.sharedHold&&(row.selfCheck?.readyAt??0)<=Date.now()))
  const sourceLinks=db.prepare("SELECT body FROM dynamic_source_links WHERE json_extract(body,'$.conversationId')=? AND json_extract(body,'$.sourceId')=? AND json_extract(body,'$.messageVersion')=?")
  const compactedSourceLinks=db.prepare(`SELECT json_extract(body,'$.taskId') AS taskId FROM dynamic_source_links
    WHERE json_extract(body,'$.conversationId')=? AND json_extract(body,'$.sourceId')=? AND json_extract(body,'$.messageVersion')=? LIMIT 12`)
  const heldReplies=db.prepare(`SELECT body FROM (SELECT body FROM dynamic_notifications UNION ALL SELECT body FROM dynamic_archived_notifications)
    WHERE json_extract(body,'$.payload.conversationId')=? AND json_extract(body,'$.payload.sourceId')=?
    AND coalesce(json_extract(body,'$.payload.sourceVersion'),json_extract(body,'$.payload.sourceRef.messageVersion'))=?`)
  const heldDependencies=db.prepare("SELECT body FROM dynamic_dependencies WHERE json_extract(body,'$.taskId')=? ORDER BY id")
  const heldArrangement=db.prepare(`SELECT body FROM dynamic_task_events WHERE json_extract(body,'$.kind')='task.arranged'
    AND json_extract(body,'$.taskId')=? AND json_extract(body,'$.sourceId')=? AND json_extract(body,'$.messageVersion')=?
    ORDER BY json_extract(body,'$.arrangementRevision') DESC LIMIT 1`)
  const reviewHoldId=row=>row?.deliveryHold?.handoffId??(row?.sharedHold?'shared:'+hash(row.sharedHold):undefined)
  function heldSource(row){
    if(row?.state!=='pending'||row.kind!=='source.message'||!reviewHoldId(row))return
    const source=read('sources',row.sourceId,true)
    if(source?.groupId===row.conversationId&&source.version===row.messageVersion&&source.channel!=='internal'
      &&!source.retracted&&!source.authorizationRevoked&&!source.triageHold&&!source.archiveRestoreHold&&latest(source))return source
  }
  const evidenceText=(value,limit)=>typeof value==='string'?value.slice(0,limit):''
  function heldEvidence(row){
    const args=[row.conversationId,row.sourceId,row.messageVersion]
    const dependencyPreview=({prerequisiteTaskId,prerequisiteRequirementRevision,condition,state,authorizationSourceId,authorizationSourceVersion})=>{
      const prior=read('tasks',prerequisiteTaskId,true)
      const currentPrerequisiteTitle=prior?.groupId===row.conversationId?evidenceText(prior.title||prior.objective,512):''
      return {prerequisiteTaskId,prerequisiteRequirementRevision,currentPrerequisiteTitle,condition:evidenceText(condition,512),state,authorizationSourceId,authorizationSourceVersion}
    }
    return {
      tasks:sourceLinks.all(...args).map(({body})=>JSON.parse(body)).flatMap(link=>{
        const task=read('tasks',link.taskId,true)
        if(task?.groupId!==row.conversationId)return []
        const title=evidenceText(task.title,512),objective=evidenceText(task.objective,4096),request=evidenceText(task.request,4096),anchor=evidenceText(link.anchor,4096)
        const requirements=Array.isArray(task.requirements)?task.requirements:[]
        const requirementPreviews=requirements.slice(0,20).map(value=>evidenceText(value,512))
        const current=heldDependencies.all(task.taskId).map(({body})=>JSON.parse(body))
        const historical=heldArrangement.get(task.taskId,row.sourceId,row.messageVersion)
        const original=historical&&JSON.parse(historical.body)
        const dependencies=current.map(dependencyPreview)
        const sourceArrangement=original&&{arrangementRevision:original.arrangementRevision,dependencies:original.dependencies.map(dependencyPreview)}
        const truncated=(task.title?.length??0)>title.length||(task.objective?.length??0)>objective.length||(task.request?.length??0)>request.length
          ||(link.anchor?.length??0)>anchor.length||requirements.length!==requirementPreviews.length||requirements.some((item,index)=>item!==requirementPreviews[index])
          ||current.some((item,index)=>item.condition!==dependencies[index].condition)
          ||original?.dependencies.some((item,index)=>item.condition!==sourceArrangement.dependencies[index].condition)
        const eligible=!truncated&&!!(request.trim()||objective.trim())&&!task.archivedAt&&!task.archiveRestoreHold&&!task.archiveRestore?.reviewRequired
          &&task.status!=='failed'&&!taskIsClosed(task)&&['create','task.supplement','task.revise','task.reopen','task.resume','task.arrange','task.control'].includes(link.relation)
        return [{taskId:task.taskId,relation:link.relation,status:task.status,requirementRevision:task.requirementRevision,controlRevision:task.controlRevision,
          title,objective,request,sourceExcerpt:anchor,requirements:requirementPreviews,arrangementRevision:task.arrangementRevision??1,dependencies,
          ...sourceArrangement?{sourceArrangement}:{},truncated:!!truncated,eligible}]
      }),
      replies:heldReplies.all(...args).map(({body})=>JSON.parse(body)).map(n=>{
        const {text:stored,replyPurpose:purpose,completionBinding,taskDelivery}=n.payload
        const text=evidenceText(stored,8000),truncated=(stored?.length??0)>text.length
        const eligible=n.state==='delivered'&&n.kind==='router-reply'&&purpose==='direct-answer'&&!completionBinding&&!taskDelivery&&!!text.trim()&&!truncated
        return {notificationId:n.id,kind:n.kind,state:n.state,purpose,text,truncated,eligible}
      })
    }
  }
  function mayReleaseHold(row){
    // Only clear the restriction belonging to the checked hold, never a separate unknown effect.
    const released=new Set(row.heldReviews?.filter(review=>review.decision==='continue').map(review=>review.handoffId))
    return rows('router_rotations').every(rotation=>rotation.conversationId!==row.conversationId
      ||rotation.id===row.deliveryHold?.handoffId||released.has(rotation.id)||!rotation.recovery?.unknownSourceIds.includes(row.sourceId))
  }
  function independentSource(pending, excluded){
    return pending.find(row=>{
      if(excluded.has(row.id)||row.kind!=='source.message')return false
      const source=read('sources',row.sourceId,true)
      return source?.groupId===row.conversationId&&source.version===row.messageVersion&&!source.authorizationRevoked&&!source.retracted&&!source.triageHold&&!source.archiveRestoreHold&&latest(source)
    })
  }
  const scheduledSource=task=>taskScope(task)===GLOBAL_ROUTER_SCOPE&&outcomeOriginId(task)
    ?read('sources',outcomeOriginId(task),true)?.requestIdentity?.routerSchedule:null
  function scheduledRunSources(task,claimedWakes){
    const schedules=new Map()
    for(const {payload} of claimedWakes){
      if(!payload?.routerScheduleEventId||payload.requirementRevision!==task.requirementRevision
        ||payload.controlRevision!==task.controlRevision)continue
      const row=read('router_inbox',payload.routerScheduleEventId,true)
      if(row?.kind==='router.schedule'&&row.conversationId===taskScope(task)&&row.schedule?.targetTaskId===task.taskId)
        schedules.set(row.id,{scheduleId:row.schedule.scheduleId,occurrenceAt:row.schedule.occurrenceAt,
          instruction:row.schedule.instruction,targetTaskId:task.taskId})
    }
    return [...schedules.values()]
  }
  function boundOutcomeSchedule(eventId,conversationId,taskId){
    const row=read('router_inbox',required(eventId),true)
    const event=row?.taskEventId&&readEvent(row.taskEventId)
    if(row?.state!=='pending'||row.conversationId!==conversationId||row.sharedHold||row.deliveryHold
      ||!['task.completed','task.blocked'].includes(row.kind)||!event||event.taskId!==taskId)
      fail('ROUTER_SCHEDULE_EVENT_REQUIRED')
    for(const occurrence of event.scheduleOccurrences??[]){
      if(occurrence.targetTaskId!==taskId)continue
      const anchors=all('dynamic_router_inbox',`WHERE json_extract(body,'$.kind')='router.schedule'
        AND json_extract(body,'$.schedule.scheduleId')=? AND json_extract(body,'$.conversationId')=?
        AND json_extract(body,'$.schedule.occurrenceAt')=? AND json_extract(body,'$.schedule.targetTaskId')=?
        AND json_extract(body,'$.schedule.instruction')=?`,
      [occurrence.scheduleId,conversationId,occurrence.occurrenceAt,taskId,occurrence.instruction])
      if(anchors.length===1)return anchors[0].id
    }
    fail('ROUTER_SCHEDULE_EVENT_REQUIRED')
  }
  function currentMaterialSource(conversationId,id,version){
    const source=read('sources',id,true)
    return source?.groupId===conversationId&&source.version===version&&latest(source)
      &&!source.retracted&&!source.authorizationRevoked&&!source.triageHold&&!source.archiveRestoreHold
  }
  function currentMaterialTask(conversationId,job){
    const task=read('tasks',job.taskId,true)
    return currentMaterialSource(conversationId,job.sourceId,job.messageVersion)
      &&taskScope(task)===conversationId&&task?.sourceRefs.includes(job.sourceId)
      &&(!job.saveOriginal||read('sources',job.requestSourceId,true)?.actorId===task.ownerActorId)
  }
  const lookupSnapshotMatches=(task,snap)=>task.requirementRevision===snap.requirementRevision&&task.controlRevision===snap.controlRevision
    &&(task.contextRevision??0)===snap.contextRevision&&(task.runSequence??0)===snap.runSequence&&task.status===snap.status&&(task.leaseEpoch??0)===snap.leaseEpoch
    &&(snap.drained===undefined||task.drained===snap.drained)
  const canProjectLookupTask=(task,conversationId)=>lookupTaskReadable(task,taskScope(task),conversationId)
  function recentLookupWork(lookup,taskId){
    if(lookup?.selfCheckEventId||lookup?.arrangement||lookup?.historyCursor||!lookup?.taskIds?.includes(taskId)
      ||!currentMaterialSource(lookup.conversationId,lookup.sourceId,lookup.messageVersion))return null
    const task=read('tasks',taskId,true)
    if(!canProjectLookupTask(task,lookup.conversationId))return null
    const prior=db.prepare(`SELECT body FROM dynamic_task_events
      WHERE json_extract(body,'$.taskId')=? AND json_extract(body,'$.kind')='task.completed'
      AND json_extract(body,'$.runSequence')<=?
      ORDER BY sequence DESC LIMIT 1`).get(taskId,task.runSequence??0)
    const event=prior&&JSON.parse(prior.body),summary=event?.result?.summary
    if(!Number.isSafeInteger(event?.runSequence)||event.runSequence<1||typeof event.recordedAt!=='string'
      ||!Number.isFinite(Date.parse(event.recordedAt))||typeof summary!=='string'||!summary.trim()||containsSecret(summary))return null
    return {taskId,runSequence:event.runSequence,recordedAt:event.recordedAt,currentRunSequence:task.runSequence??0,
      ...typeof task.drained==='boolean'?{currentExecutionDrained:task.drained}:{},
      relation:task.status==='completed'&&task.completion?.commandId===event.commandId?'current-completion':'earlier-completion',
      sameRequirement:event.requirementRevision===task.requirementRevision,
      ...['complete','blocked','wait','continue'].includes(event.result.action)?{action:event.result.action}:{},summary:summary.trim().slice(0,320)}
  }
  function projectedLookup(row){
    const result=row.lookupResult
    if(row.kind!=='router.lookup.completed'||result?.state!=='completed')return result
    const {lookupId,sourceId,messageVersion,completedAt}=result
    const current=currentMaterialSource(row.conversationId,sourceId,messageVersion)
    const valid=current&&Array.isArray(result.snapshots)&&result.snapshots.every(snap=>{
      const task=read('tasks',snap.taskId,true)
      return canProjectLookupTask(task,row.conversationId)&&lookupSnapshotMatches(task,snap)
    })
    // Keep durable receipt and event byte-identical; only redact a stale
    // projected callback. The stale summary may also contain a raw link.
    return valid?result:{lookupId,sourceId,messageVersion,completedAt,state:current?'stale':'discarded'}
  }
  function internalReassessment(row){
    if(row?.kind!=='router.external-progress.completed')return null
    const id=row.externalProgress?.reassessment?.investigationTaskId
    const task=id&&read('tasks',id,true)
    const completionId=task?.completion?.commandId
    const event=completionId&&readEvent('task-completed:'+completionId)
    const proof=task?.metadata?.progressReassessment
    const binding=row.externalProgress?.internalWork
    return task?.status==='completed'&&task.control==='active'&&!task.archivedAt&&!task.archiveRestoreHold
      &&!task.archiveRestore?.reviewRequired&&selfScope(task)===row.conversationId
      &&event?.kind==='task.completed'&&event.taskId===id&&row.eventId===event.id
      &&event.requirementRevision===task.requirementRevision&&event.controlRevision===task.controlRevision
      &&proof?.investigationTaskId===id&&proof.taskId===row.externalProgress.reassessment.taskId
      &&(!binding||binding.taskId===id&&binding.completionEventId===event.id)?task:null
  }
  function internalReviewTask(row){
    if(row?.kind!=='task.completed'||!row.taskId)return null
    const task=read('tasks',row.taskId,true),event=row.taskEventId&&readEvent(row.taskEventId)
    return task?.metadata?.internalReview===true&&outcomeBinding(task,event,row.conversationId)?task:null
  }
  const internalReviewWork=task=>task?.metadata?.internalReview===true||!!task?.metadata?.progressReassessment
  function internalReassessmentReceipt(task,scope){
    if(!task?.metadata?.progressReassessment||!scope||selfScope(task)!==scope||!task.completion?.commandId)return null
    const id='router-event:'+hash([scope,'task-completed:'+task.completion.commandId])
    const row=read('router_inbox',id,true)
    return internalReassessment(row)?.taskId===task.taskId?row:null
  }
  // Legacy internal results can have a consumed receipt without the later settlement marker.
  // Re-expose the evidence to Router without replaying the result or closing the task here.
  const internalResultProcessed=(task,scope)=>!!task?.completion?.internalSettledAt
    ||(()=>{
      const row=internalReassessmentReceipt(task,scope)
      return row?.state==='consumed'&&!row.sharedHold&&!row.deliveryHold
    })()
  function archiveInternalReview(task,row){
    if(!task||task.completion.internalSettledAt)return
    task.completion.internalSettledAt=new Date().toISOString()
    saveTask(task)
    const proof=task.metadata.progressReassessment??task.metadata.internalReviewParent
    const parent=proof&&read('tasks',proof.taskId,true)
    if(!parent||selfScope(parent)!==row.conversationId||parent.archivedAt||parent.archiveRestoreHold||parent.archiveRestore?.reviewRequired
      ||proof.goalKey!==progressGoalKey(parent))return
    // A continuation can already have advanced the task revision; keep the
    // reference with the version actually investigated, not as current proof.
    const evidence={taskId:task.taskId,completionCommandId:task.completion.commandId,eventId:row.id,taskVersion:proof.taskVersion}
    parent.internalReviewEvidence=[...(parent.internalReviewEvidence??[]).filter(item=>item.taskId!==task.taskId),evidence].slice(-20)
    saveTask(parent)
  }
  function externalEvidence(row){
    const internal=internalReassessment(row)
    const result={...externalProgress.project(row),...internal?{internalWorkTaskId:internal.taskId}:{},...dueFollowUpRoot(row)?{followUpDispositionRequired:true}:{}}
    const proof=row.externalProgress?.reassessment
    if(proof){
      const parent=read('tasks',proof.taskId,true)
      const current=externalProgress.reassessmentView(parent,row.conversationId,proof)
      return current?{...result,reassessment:current,evidence:row.externalProgress.evidence}:result
    }
    return result
  }
  function inboxEvent(row){
    if(row.state==='pending'&&row.selfCheck?.taskReminder){
      const task=read('tasks',row.taskId,true)
      const follow=task&&externalProgress.followUp(task,row.conversationId)
      if(!currentPlannedReview(row,task,follow))return {...row,selfCheck:{...row.selfCheck,taskReminderStale:true}}
      row={...row,selfCheck:{...row.selfCheck,taskReminder:{...row.selfCheck.taskReminder,...follow?.collaborators?.length?{collaborators:follow.collaborators}:{}}}}
    }
    const source=row.sourceId?read('sources',row.sourceId):undefined,conclusion=triageConclusion(row,source)
    const taskEvent=row.taskEventId?readEvent(row.taskEventId):undefined
    const occurrences=taskEvent?.scheduleOccurrences
    const schedule=row.schedule??occurrences?.[0]??(['task.completed','task.blocked'].includes(row.kind)?scheduledSource(read('tasks',row.taskId,true)):null)
    const assessmentActionReceipt=row.state==='pending'?assessedOperation(row):null
    let materialsResult=row.materialsResult,materialsRequest
    if(materialsResult){
      const {resources,reason,...ref}=materialsResult
      if(!currentMaterialSource(row.conversationId,ref.requestSourceId,ref.requestMessageVersion))materialsResult={fetchId:ref.fetchId,state:'discarded'}
      else {
        materialsRequest=read('sources',ref.requestSourceId).text
        if(!currentMaterialTask(row.conversationId,ref))materialsResult={...ref,state:'stale'}
      }
    }
    const dependencyReviewState=row.initialAssessment&&row.state==='pending'?initialReview(row).state:undefined
    return {...row,source,...row.externalProgress?{externalProgress:externalEvidence(row)}:{},...row.lookupResult?{lookupResult:projectedLookup(row)}:{},...dependencyReviewState?{dependencyReviewState}:{},...materialsResult?{materialsResult,materialsRequest}:{},...assessmentActionReceipt?{assessmentActionReceipt}:{},...schedule?{schedule}:{},triageReply:row.triageReplyId?read('notifications',row.triageReplyId):undefined,taskEvent,...occurrences?.length>1?{scheduleOccurrences:occurrences}:{},...conclusion?{triageConclusion:conclusion}:{}}
  }
  function dependencyRecheckTarget(a){
    const conversation=conversationOf(a)
    if(!conversation.sharedSessionId)fail('ROUTER_DEPENDENCY_RECHECK_SCOPE')
    const source=sourceOf(a),original=sourceMessageEvent(source),task=read('tasks',required(a.taskId),true)
    if(source.retracted||!original||original.state!=='consumed'||original.sharedHold||original.deliveryHold
      ||!task||taskScope(task)!==conversation.id||task.status!=='active'||!reviewableTask(task,source))fail('ROUTER_DEPENDENCY_RECHECK_SCOPE')
    return {conversation,source,task}
  }
  function reviewableTask(task,source){
    return task.control==='active'&&task.drained&&!task.archivedAt&&!task.archiveRestoreHold&&!task.archiveRestore?.reviewRequired
      &&task.ownerActorId===source.actorId&&task.sourceRefs?.includes(source.sourceId)&&!taskHumanWait(task)&&!blockers(task.taskId).operations.length
      &&!db.prepare(`SELECT 1 FROM dynamic_router_inbox WHERE json_extract(body,'$.conversationId')=?
        AND (json_extract(body,'$.taskId')=? OR json_extract(body,'$.sourceId')=?)
        AND (json_extract(body,'$.sharedHold') IS NOT NULL OR json_extract(body,'$.deliveryHold') IS NOT NULL) LIMIT 1`).get(source.groupId,task.taskId,source.sourceId)
  }
  function dependencyRecheckEdge(edge,{conversation,source,task}){
    if(edge.taskId!==task.taskId||edge.conversationId!==conversation.id||edge.state!=='pending'||edge.archiveRestoreHold
      ||edge.authorizationSourceId!==source.sourceId||edge.authorizationSourceVersion!==source.version
      ||edge.requirementRevision!==task.requirementRevision||edge.controlRevision!==task.controlRevision||edge.arrangementRevision!==(task.arrangementRevision??1))return
    const prior=read('tasks',edge.prerequisiteTaskId,true),assessment=read('completion_evaluations',edge.evaluationId??'',true)
    if(!prior||taskScope(prior)!==conversation.id||prior.status!=='completed'||prior.requirementRevision!==edge.prerequisiteRequirementRevision
      ||!reviewableTask(prior,source)||!assessment||assessment.decision!=='wait'||assessment.dependencyId!==edge.id
      ||assessment.prerequisiteRequirementRevision!==edge.prerequisiteRequirementRevision||assessment.requirementRevision!==edge.requirementRevision
      ||assessment.controlRevision!==edge.controlRevision||assessment.arrangementRevision!==edge.arrangementRevision)return
    const result=prior.completion?.result,event=readEvent(assessment.completionEventId)
    if(event?.kind!=='task.completed'||!outcomeBinding(prior,event,conversation.id)
      ||digest(event.result)!==digest(result)||!result?.evidence?.some(item=>typeof(item?.ref??item?.path??item?.id??item)==='string'))return
    const original=read('router_inbox',`router-event:${hash([conversation.id,event.id])}`,true)
    if(original?.state!=='consumed'||original.sharedHold||original.deliveryHold||!original.evaluations?.includes(assessment.id))return
    return {dependencyId:edge.id,prerequisiteTaskId:prior.taskId,completionEventId:event.id,condition:edge.condition,
      prerequisiteRequirementRevision:edge.prerequisiteRequirementRevision,requirementRevision:edge.requirementRevision,
      controlRevision:edge.controlRevision,arrangementRevision:edge.arrangementRevision}
  }
  const recheckKey=(source,edge)=>`dependency-recheck:${hash([source.sourceId,source.version,edge.materialReview
    ?{dependencyId:edge.dependencyId,priorEvaluationId:edge.materialReview.priorEvaluationId}:edge])}`
  const inboxByEvent=(conversationId,eventId)=>read('router_inbox',`router-event:${hash([conversationId,eventId])}`,true)
  function pinnedHistoricalCompletion(edge,prior,source){
    // The local operator may restore an old edge, not create a new authority.
    // Limit recovery to the unchanged same-owner source of a legacy Web reopen;
    // do not turn cancelled, newly edited, archived or superseded work into proof.
    if(!prior||taskScope(prior)!==edge.conversationId||prior.status!=='completed'||prior.control!=='active'||!prior.drained
      ||prior.archivedAt||prior.archiveRestoreHold||prior.archiveRestore?.reviewRequired
      ||prior.requirementRevision!==edge.prerequisiteRequirementRevision+1
      ||prior.webTaskOutcome?.requirementRevision!==prior.requirementRevision
      ||prior.webTaskOutcome.controlRevision!==prior.controlRevision
      ||!prior.supplements?.some(row=>row.requirementRevision===prior.requirementRevision&&row.webTaskInput?.controlRevision===prior.controlRevision)
      ||!source||source.sourceId!==outcomeOriginId(prior)||source.version!==edge.authorizationSourceVersion
      ||source.groupId!==edge.conversationId||source.actorId!==prior.ownerActorId
      ||source.retracted||source.authorizationRevoked||source.triageHold||source.archiveRestoreHold
      ||!latest(source)||!reviewableTask(prior,source))return
    const candidates=db.prepare(`SELECT body FROM dynamic_task_events WHERE json_extract(body,'$.taskId')=?
      AND json_extract(body,'$.kind')='task.completed' AND json_extract(body,'$.requirementRevision')=? LIMIT 2`)
      .all(prior.taskId,edge.prerequisiteRequirementRevision)
    if(candidates.length!==1)return
    const event=JSON.parse(candidates[0].body),original=inboxByEvent(edge.conversationId,event.id)
    if(!event.commandId||event.id!=='task-completed:'+event.commandId||event.result?.action!=='complete'
      ||!dependencyEvidenceRefs(event.result).length||original?.taskId!==prior.taskId||original.taskEventId!==event.id
      ||original.state!=='consumed'||original.sharedHold||original.deliveryHold||!original.suppressChannelOutcome
      ||original.outcomeDisposition?.kind!=='channel-delivery-suppressed')return
    return event
  }
  function historicalDependencyDispatch(edge,prior,source,evaluation){
    if(!evaluation?.historicalPrerequisite||evaluation.decision!=='satisfied'||evaluation.dependencyId!==edge.id
      ||evaluation.historicalPrerequisite.requirementRevision!==prior?.requirementRevision
      ||evaluation.historicalPrerequisite.controlRevision!==prior?.controlRevision)return
    const event=pinnedHistoricalCompletion(edge,prior,source)
    if(event?.id!==evaluation.completionEventId)return
    const material=evaluation.materialReview
    if(material&&verifyDependencyArtifact?.(prior.taskId,material.path)!==material.sha256)return
    return event
  }
  function initialDependencyEdge(edge,{historical=false,materialPath}={}){
    if(!edge||edge.state!=='pending'||edge.evaluationId&&!materialPath)return
    const {taskId,prerequisiteTaskId,conversationId,authorizationSourceId,authorizationSourceVersion}=edge
    const task=read('tasks',taskId,true),prior=read('tasks',prerequisiteTaskId,true),source=read('sources',authorizationSourceId,true)
    if(!task||!prior||taskScope(task)!==conversationId||taskScope(prior)!==conversationId||task.status!=='active'
      ||task.archivedAt||prior.archivedAt
      ||edge.requirementRevision!==task.requirementRevision||edge.controlRevision!==task.controlRevision
      ||edge.arrangementRevision!==(task.arrangementRevision??1)||!historical&&edge.prerequisiteRequirementRevision!==prior.requirementRevision)return
    // A same-conversation dependency can join work requested by different people.
    // Each side must still have its own current origin and owner binding.
    const validOrigin=(owner,origin)=>origin&&origin.channel!=='internal'&&origin.groupId===conversationId&&origin.actorId===owner.ownerActorId
      &&owner.sourceRefs?.includes(origin.sourceId)&&!origin.retracted&&!origin.authorizationRevoked&&latest(origin)
    if(source?.version!==authorizationSourceVersion||!validOrigin(task,source))return
    const originId=outcomeOriginId(prior),origin=originId&&read('sources',originId,true)
    if(!validOrigin(prior,origin))return
    const event=historical?pinnedHistoricalCompletion(edge,prior,source)
      :prior.completion?.commandId&&readEvent('task-completed:'+prior.completion.commandId)
    // Archive-review holds are transient; verify the current event binding without treating a hold as supersession.
    if(event?.kind!=='task.completed'||unfinishedDependencyResult(event.result)||!historical&&(!outcomeBinding({...prior,archiveRestoreHold:false,archiveRestore:undefined},event,conversationId)
      ||digest(event.result)!==digest(prior.completion.result)))return
    let materialReview
    if(materialPath){
      const waiting=read('completion_evaluations',edge.evaluationId??'',true)
      const initialProof={dependencyId:edge.id,prerequisiteTaskId,completionEventId:event.id,condition:edge.condition,historical:true,
        prerequisiteRequirementRevision:edge.prerequisiteRequirementRevision,requirementRevision:edge.requirementRevision,
        controlRevision:edge.controlRevision,arrangementRevision:edge.arrangementRevision}
      const originalReview=inboxByEvent(conversationId,recheckKey(source,initialProof))
      if(!historical||task.leaseEpoch!==0||waiting?.decision!=='wait'||waiting.materialReview||!waiting.historicalPrerequisite
        ||waiting.historicalPrerequisite.requirementRevision!==prior.requirementRevision||waiting.historicalPrerequisite.controlRevision!==prior.controlRevision
        ||waiting.dependencyId!==edge.id||waiting.completionEventId!==event.id||waiting.evidence?.includes(materialPath)
        ||originalReview?.state!=='consumed'||originalReview.sharedHold||originalReview.deliveryHold||!originalReview.evaluations?.includes(waiting.id)
        ||!event.result.artifacts?.includes(materialPath))return
      const sha256=verifyDependencyArtifact?.(prior.taskId,materialPath)
      if(!sha256)return
      materialReview={priorEvaluationId:waiting.id,path:materialPath,sha256}
    }
    const proof={dependencyId:edge.id,prerequisiteTaskId,completionEventId:event.id,condition:edge.condition,...historical?{historical:true}:{},
      ...materialReview?{materialReview}:{},
      prerequisiteRequirementRevision:edge.prerequisiteRequirementRevision,requirementRevision:edge.requirementRevision,
      controlRevision:edge.controlRevision,arrangementRevision:edge.arrangementRevision}
    return {task,prior,source,origin,proof,event,original:inboxByEvent(conversationId,event.id)}
  }
  const unfinishedDependencyResult=result=>result?.workConclusion==='not-achieved'||result?.action==='blocked'
  const dependentEdges=taskId=>all('dynamic_dependencies',"WHERE json_extract(body,'$.prerequisiteTaskId')=?",[taskId])
  function dependencyChangeContext(task,event,scope){
    if(!['task.changed','task.completed','task.blocked','task.inspection'].includes(event.kind))return
    const reason=task.control==='cancelled'||task.status==='closed'?'cancelled':task.control==='paused'?'paused'
      :event.kind==='task.inspection'&&event.reason!=='wait-overdue'?'interrupted'
      :event.kind==='task.blocked'||event.kind==='task.completed'&&unfinishedDependencyResult(event.result)?'blocked'
      :event.kind==='task.changed'?'changed':null
    if(!reason)return
    const edges=dependentEdges(task.taskId).filter(edge=>{
      const dependent=read('tasks',edge.taskId,true)
      return edge.conversationId===scope&&dependent?.status==='active'&&dependent.control==='active'&&!dependent.archivedAt
        &&!edge.archiveRestoreHold&&edge.requirementRevision===dependent.requirementRevision
        &&edge.controlRevision===dependent.controlRevision&&edge.arrangementRevision===(dependent.arrangementRevision??1)
        &&(reason!=='changed'||edge.prerequisiteRequirementRevision!==task.requirementRevision)
    })
    if(edges.length)return {reason,prerequisiteTaskId:task.taskId,prerequisiteRequirementRevision:task.requirementRevision,
      affected:edges.slice(0,20).map(({id,taskId,condition,prerequisiteRequirementRevision,arrangementRevision})=>
        ({dependencyId:id,taskId,condition,prerequisiteRequirementRevision,arrangementRevision})),total:edges.length}
  }
  function initialDependencyReady({task,prior,source,origin}){
    return !source.triageHold&&!source.archiveRestoreHold&&!origin.triageHold&&!origin.archiveRestoreHold
      &&reviewableTask(task,source)&&reviewableTask(prior,origin)
  }
  function enqueueDependencyReview(conversationId,source,taskId,proof,initialAssessment){
    return enqueue(conversationId,recheckKey(source,proof),{kind:'router.dependency-recheck',taskId,
      dependencyRecheck:{sourceId:source.sourceId,messageVersion:source.version,...proof},...initialAssessment?{initialAssessment:true}:{}})
  }
  function enqueueInitialDependency(edge,settledEvent){
    const found=initialDependencyEdge(edge)
    if(!found||found.original&&(found.original.state!=='consumed'||found.original.deliveryHold||found.original.sharedHold
      ||settledEvent&&found.original.id!==settledEvent))return
    enqueueDependencyReview(edge.conversationId,found.source,edge.taskId,found.proof,true)
  }
  function initialReview(row){
    const {sourceId,messageVersion,...expected}=row.dependencyRecheck
    const edge=read('dependencies',expected.dependencyId,true),found=initialDependencyEdge(edge,{historical:expected.historical===true,materialPath:expected.materialReview?.path})
    if(!found||edge.taskId!==row.taskId||edge.conversationId!==row.conversationId||found.source.sourceId!==sourceId
      ||found.source.version!==messageVersion||digest(found.proof)!==digest(expected))return {state:'stale'}
    return {state:!edge.archiveRestoreHold&&initialDependencyReady(found)?'ready':'waiting',found}
  }
  function dependencyRecheckProposal(a){
    const scope=dependencyRecheckTarget(a),{conversation,source,task}=scope
    const edges=heldDependencies.all(task.taskId).flatMap(({body})=>{
      const edge=JSON.parse(body)
      const first=a.materialPath?initialDependencyEdge(edge,{historical:true,materialPath:a.materialPath})
        :initialDependencyEdge(edge)??initialDependencyEdge(edge,{historical:true})
      const initialAssessment=!!first&&(!first.original||first.proof.historical)&&!edge.archiveRestoreHold&&first.source.sourceId===source.sourceId
        &&first.source.version===source.version&&initialDependencyReady(first)
      const found=initialAssessment?first.proof:a.materialPath?null:dependencyRecheckEdge(edge,scope)
      if(!found)return []
      // An existing receipt, including wait, rules out re-enqueue on the same proof.
      const key=recheckKey(source,found)
      return inboxByEvent(conversation.id,key)?[]:[{key,...found,...initialAssessment?{initialAssessment:true}:{}}]
    }).sort((left,right)=>left.key.localeCompare(right.key))
    if(!edges.length)fail('ROUTER_DEPENDENCY_RECHECK_EMPTY')
    return {conversationId:conversation.id,generation:conversation.generation,sourceId:source.sourceId,
      messageVersion:source.version,taskId:task.taskId,edges}
  }
  function sourceOnlyTask(task,source,quote,resetSelection=false){
    if(source.channel==='internal'||task.metadata?.routerInputPolicy===ROUTER_HANDOFF_POLICY)return
    if(resetSelection&&task.metadata)delete task.metadata.routerSourceSelection
    task.metadata={...task.metadata,routerInputPolicy:'source-only-v1',...quote?{routerSourceSelection:{sourceId:source.sourceId,messageVersion:source.version,quote}}:{}}
  }
  function dependenciesReady(task) {
    return all('dynamic_dependencies',"WHERE json_extract(body,'$.taskId')=?",[task.taskId]).every(row => {
      const prior = read('tasks',row.prerequisiteTaskId,true), authorization = read('sources',row.authorizationSourceId,true)
      return row.state === 'satisfied' && !row.archiveRestoreHold && row.requirementRevision === task.requirementRevision
        && row.controlRevision === task.controlRevision && row.arrangementRevision === (task.arrangementRevision ?? 1)
        && prior?.status === 'completed' && prior.drained && prior.control === 'active'
        && (prior.requirementRevision === row.prerequisiteRequirementRevision
          || !!historicalDependencyDispatch(row,prior,authorization,read('completion_evaluations',row.evaluationId??'',true)))
        && !taskHumanWait(prior) && !blockers(prior.taskId).operations.length
        && authorization?.version === row.authorizationSourceVersion
    })
  }
  function link(task, source, relation, anchor) {
    if (anchor !== undefined && (typeof anchor !== 'string' || !anchor || !source.text.includes(anchor))) fail('ROUTER_SOURCE_ANCHOR_INVALID')
    const id = `source-link:${hash([task.taskId,source.sourceId,source.version,relation,anchor ?? null])}`
    write('source_links',{id,taskId:task.taskId,conversationId:source.groupId,sourceId:source.sourceId,messageVersion:source.version,relation,anchor:anchor ?? null})
  }
  function dependency(task,input,source,graph) {
    const prior=read('tasks',required(input.prerequisiteTaskId))
    if(task.taskId===prior.taskId||taskScope(task)!==source.groupId||taskScope(prior)!==source.groupId||prior.control==='cancelled')fail('ROUTER_DEPENDENCY_INVALID')
    required(input.condition)
    const seen=new Set()
    const visit=id=>{if(id===task.taskId)fail('ROUTER_DEPENDENCY_CYCLE');if(seen.has(id))return;seen.add(id);for(const row of graph.filter(row=>row.taskId===id))visit(row.prerequisiteTaskId)}
    visit(prior.taskId)
    const id=`dependency:${hash([task.taskId,prior.taskId])}`
    if(graph.some(row=>row.taskId===task.taskId&&row.prerequisiteTaskId===prior.taskId))fail('ROUTER_DEPENDENCY_EXISTS')
    const row={id,dependencyId:id,taskId:task.taskId,conversationId:source.groupId,prerequisiteTaskId:prior.taskId,prerequisiteRequirementRevision:prior.requirementRevision,requirementRevision:task.requirementRevision,controlRevision:task.controlRevision,arrangementRevision:task.arrangementRevision??1,authorizationSourceId:source.sourceId,authorizationSourceVersion:source.version,condition:input.condition,state:'pending'}
    if(prior.status==='completed'&&prior.completion?.commandId)row.lateCompletionEventId='task-completed:'+prior.completion.commandId
    return row
  }
  function arrange(task,action,source,operationId,commandId) {
    if(action.expectedArrangementRevision!==(task.arrangementRevision??1))fail('ROUTER_ARRANGEMENT_STALE')
    if(!Array.isArray(action.dependencies)||action.dependencies.length>30)fail('ROUTER_DEPENDENCIES_REQUIRED')
    const previousDependencies=rows('dependencies').filter(row=>row.taskId===task.taskId)
    const previousEvaluations=rows('completion_evaluations').filter(row=>row.taskId===task.taskId)
    const previousArrangementRevision=task.arrangementRevision??1
    task.arrangementRevision=previousArrangementRevision+1
    const graph=rows('dependencies').filter(row=>row.taskId!==task.taskId),dependencies=[]
    for(const input of action.dependencies){const row=dependency(task,input,source,[...graph,...dependencies]);dependencies.push(row)}
    // 原件先冻结进任务自己的审计事件；移除的条件和评估不再充当活动执行权限。
    for(const row of previousDependencies)db.prepare('DELETE FROM dynamic_dependencies WHERE id=?').run(row.id)
    for(const row of previousEvaluations)db.prepare('DELETE FROM dynamic_completion_evaluations WHERE id=?').run(row.id)
    for(const row of dependencies)write('dependencies',row)
    task.sourceRefs=[...new Set([...(task.sourceRefs??[]),source.sourceId])]
    task.appliedOperations=[...new Set([...(task.appliedOperations??[]),operationId])]
    saveTask(task);link(task,source,'task.arrange',action.quote)
    for(const row of dependencies)if(row.lateCompletionEventId)enqueueInitialDependency(row)
    taskEvent({id:`task-arranged:${commandId}`,kind:'task.arranged',taskId:task.taskId,operationId,sourceId:source.sourceId,messageVersion:source.version,previousArrangementRevision,arrangementRevision:task.arrangementRevision,previousDependencies,previousEvaluations,dependencies})
    wake(task.taskId,'task.arrange',{arrangementRevision:task.arrangementRevision},`wake:${commandId}`)
    return changed({task,dependencies})
  }
  const reassessmentInFlight=(taskId)=>{
    const task=read('tasks',taskId,true)
    return peerAvailable(task)&&(!task.drained||!task.leaseEpoch&&!task.technicalFailure&&!task.sessionFailure)
  }
  function taskEvent(event) {
    const task = read('tasks',event.taskId,true)
    const review=task?.metadata?.progressReassessment
    const conversationId=taskScope(task)??(review||event.kind==='task.inspection'&&event.standalone===true?selfScope(task):undefined)
    if (conversationId) {
      const outcome=isTaskOutcome(event)
      const muted=outcome&&(event.suppressChannelOutcome===true||suppressChannelOutcome(task)||event.kind==='task.completed'&&task.metadata?.work?.reportsFinal===false)
      const outcomePolicy=muted?{suppressChannelOutcome:true}:{}
      const dependencyChange=dependencyChangeContext(task,event,conversationId)
      if(event.kind==='task.peer.request'&&readEvent(event.id)&&digest(readEvent(event.id).request)!==digest(event.request))fail('TASK_PEER_MESSAGE_CONFLICT')
      if(!readEvent(event.id))db.prepare('INSERT INTO dynamic_task_events(id,body) VALUES (?,?)').run(event.id,JSON.stringify({...event,...outcomePolicy,eventVersion:1,requirementRevision:task.requirementRevision,controlRevision:task.controlRevision,recordedAt:new Date().toISOString()}))
      if(review&&event.kind==='task.completed'){
        const result=completionResultView(event.result)
        const origin=task.metadata.selfCheckParent?.eventId
        const root=origin&&dueFollowUpRoot(read('router_inbox',origin,true))
        return enqueue(conversationId,event.id,{kind:'router.external-progress.completed',externalProgress:{
          observations:[],internalWork:{taskId:task.taskId,completionEventId:event.id},reassessment:review,evidence:result,
          ...root?.taskId===review.taskId?{followUpEventId:root.id}:{}}})
      }
      // 普通等待只保留审计；已排空的技术失败复用自己的巡检事件回报。
      // reportsFinal=false 只抑制对外回报。内部结果也须送 Router 判定如何结清。
      const inspectionReport=event.kind==='task.blocked'&&event.resultSource!=='pi-task-result'&&(task.technicalFailure||task.sessionFailure
        ||task.lastDecision?.limitations?.some(code=>['TASK_SESSION_NO_SUBMISSION','TASK_EFFECT_UNCERTAIN_NO_REPLAY','TASK_JOB_UNCERTAIN_NO_REPLAY'].includes(code)))
      if(event.kind==='task.waiting'||inspectionReport)return
      return enqueue(conversationId,event.id,{kind:event.kind,taskId:task.taskId,taskEventId:event.id,...outcome?{trackOutcome:true}:{},
        ...dependencyChange?{dependencyChange}:{},...outcomePolicy})
    }
  }
  function teamOutcome(task,event){
    if(!task?.metadata?.work?.reportsFinal||event?.kind!=='task.completed'||!outcomeBinding(task,event,taskScope(task)))return null
    const work=task.metadata.work
    const scope = `WHERE json_extract(body,'$.ownerActorId')=?
      AND json_extract(body,'$.metadata.work.id')=? AND json_extract(body,'$.metadata.work.sourceId')=?`
    const keys=[task.ownerActorId,work.id,work.sourceId]
    const members=[...all('dynamic_tasks',scope,keys),...all('dynamic_archived_tasks',scope,keys)].sort((a,b)=>a.taskId.localeCompare(b.taskId))
    if(members.length<2)return null
    const ids=new Set(members.map(member=>member.taskId)),feedback=[],facts=[]
    const views=members.map(member=>{
      const decision=member.completion?.result??member.lastDecision
      const failed=member.interruption?.requirementRevision===member.requirementRevision&&member.status!=='completed'
      const blocked=decision?.action==='blocked'&&(!!member.completion||decision.requirementRevision===member.requirementRevision&&decision.controlRevision===member.controlRevision)
      const where="WHERE json_extract(body,'$.taskId')=? AND json_extract(body,'$.kind')='task.peer.message'"
      const wakes=[...all('dynamic_archived_wakes',where+' ORDER BY sequence',[member.taskId]),...all('dynamic_wakes',where+' ORDER BY rowid',[member.taskId])]
        .filter(w=>w.payload.targetRequirementRevision===member.requirementRevision&&ids.has(w.payload.senderTaskId))
      for(const w of wakes)facts.push([w.id,w.state])
      const pending=wakes.filter(w=>w.state!=='acked')
      for(const w of [...pending.slice(-4),...wakes.filter(w=>w.state==='acked').slice(-2)])
        feedback.push({id:w.id,from:w.payload.senderTaskId,to:member.taskId,state:w.state,text:w.payload.text.slice(0,500)})
      return {taskId:member.taskId,role:member.metadata.work.role,reportsFinal:member.metadata.work.reportsFinal,
        status:member.status,control:member.control,drained:member.drained,requirementRevision:member.requirementRevision,
        controlRevision:member.controlRevision,contextRevision:member.contextRevision??0,leaseEpoch:member.leaseEpoch,
        failed:!!failed,blocked:!!blocked,pendingFeedback:pending.length,
        ...member.archivedAt?{archivedAt:member.archivedAt}:{},
        ...decision?{result:completionResultView(decision)}:{},
        ...member.completion?{completionCommandId:member.completion.commandId}:{}}
    })
    return {eventId:event.id,snapshotId:hash([event.id,views,facts]),needsReview:views.some(member=>member.failed||member.blocked),members:views,feedback}
  }
  function checkTeamOutcome(task,event,review){
    if(isAchievedWorkOutcome(event)&&!review)return
    const team=teamOutcome(task,event)
    if(!review){if(team?.needsReview)fail('ROUTER_TEAM_REVIEW_REQUIRED');return}
    const evidence=new Set((task.completion?.result?.evidence??[]).map(item=>typeof item==='string'?item:item?.ref??item?.path??item?.id))
    if(!team||review.snapshotId!==team.snapshotId||!['verified','limited'].includes(review.decision)
      ||review.decision==='verified'&&(task.completion.result?.action!=='complete'||!Array.isArray(review.evidence)||!review.evidence.length||review.evidence.length>8||review.evidence.some(ref=>typeof ref!=='string'||!evidence.has(ref)))
      ||review.decision==='limited'&&(typeof review.reason!=='string'||!review.reason.trim()||review.reason.length>1024))fail('ROUTER_TEAM_REVIEW_INVALID')
    return {snapshotId:review.snapshotId,decision:review.decision,...review.decision==='verified'?{evidence:review.evidence}:{reason:review.reason}}
  }
  function settleResolvedInspections(task){
    const inspection=task.inspection,operationId=inspection?.resolvedOperationId,conversationId=selfScope(task)
    if(!conversationId||inspection?.reason!=='execution-failed'||inspection.pending!==false||!inspection.resolvedAt||!operationId)return
    const action=read('router_actions',`router-action:${hash([conversationId,operationId])}`,true)?.result
    const receipt=action?.task
    if(receipt?.taskId!==task.taskId||receipt.sessionId!==task.sessionId||receipt.inspection?.key!==inspection.key
      ||receipt.inspection?.resolvedOperationId!==operationId||receipt.inspection.pending!==false)return
    if(receipt.controlRevision<=inspection.controlRevision){
      const wake=action.wakeId&&read('wakes',action.wakeId,true)
      if(receipt.controlRevision!==inspection.controlRevision||wake?.kind!=='router.self-check.resume'
        ||wake.taskId!==task.taskId||wake.payload?.inspectionKey!==inspection.key)return
    }
    const conversation=read('conversations',conversationId,true)
    if(!conversation)return
    for(const row of all('dynamic_router_inbox',"WHERE json_extract(body,'$.state')='pending' AND json_extract(body,'$.kind')='task.inspection' AND json_extract(body,'$.taskId')=?",[task.taskId])){
      const event=readEvent(row.taskEventId)
      if(!event||row.conversationId!==conversationId||row.eventId!==event.id||event.taskId!==task.taskId||event.kind!=='task.inspection'||event.sessionId!==task.sessionId
        ||event.inspectionKey!==inspection.key||event.reason!==inspection.reason||event.requirementRevision!==inspection.requirementRevision
        ||event.controlRevision!==inspection.controlRevision||event.expected?.contextRevision!==inspection.contextRevision
        ||event.expected?.leaseEpoch!==inspection.leaseEpoch||outcomeBinding(task,event,conversationId))continue
      row.state='consumed';row.processedGeneration=conversation.generation;row.processedCursor=++conversation.cursor
      row.inspectionDisposition={kind:'resolved-by-task-action',operationId,inspectionKey:inspection.key}
      if(row.trackOutcome)row.outcomeDisposition=outcomeDisposition(row,event)
      write('router_inbox',row);write('conversations',conversation)
    }
  }
  function outcomeDisposition(row,event){
    if(row.suppressChannelOutcome===true||event?.suppressChannelOutcome===true)return {kind:'channel-delivery-suppressed'}
    const task=read('tasks',row.taskId,true),binding=outcomeBinding(task,event,row.conversationId)
    if(!binding)return {kind:'superseded'}
    if(row.outcomeDisposition?.kind==='router-review-requested')return row.outcomeDisposition
    if(row.outcomeDisposition?.kind==='router-continued')return row.outcomeDisposition
    if(row.outcomeDisposition?.kind==='router-chose-no-reply')return row.outcomeDisposition
    const assessed=assessmentNotice(row)
    if(assessed)return assessmentNoticeDisposition(assessed)
    const sources=(task.sourceRefs??[]).map(id=>read('sources',id,true)).filter(Boolean)
    const ids=row.assessmentReplacement?[]:event.kind==='task.completed'?sources.map(source=>completionReplyId(row.conversationId,event.id,source.sourceId,source.version))
      :[blockedReplyId(row.conversationId,event.id)]
    for(const id of ids){
      const notice=read('notifications',id,true),p=notice?.payload,b=p?.completionBinding??p?.blockedBinding
      if(b?.eventId===event.id&&b.taskId===task.taskId&&p.conversationId===row.conversationId&&(!p.taskDelivery||p.taskDelivery.taskId===task.taskId))return {kind:'notification-frozen',notificationId:id}
    }
    const cross=!row.assessmentReplacement&&all('dynamic_notifications',"WHERE json_extract(body,'$.kind')='cross-channel-reply' AND json_extract(body,'$.payload.crossChannelRequest.effectId')=? LIMIT 1",[event.id])[0]
    if(cross)return {kind:'notification-frozen',notificationId:cross.id}
    if(row.conversationId===GLOBAL_ROUTER_SCOPE&&scheduledSource(task)){
      const scheduleNotice=db.prepare(`SELECT id FROM dynamic_notifications
        WHERE json_extract(body,'$.kind')='schedule-reply' AND json_extract(body,'$.payload.scheduleEventId')=?
        ORDER BY json_extract(body,'$.state')='delivered' DESC,id LIMIT 1`).get(row.id)
      if(scheduleNotice)return {kind:'notification-frozen',notificationId:scheduleNotice.id}
    }
    const origin=sources.find(source=>source.sourceId===outcomeOriginId(task))
    if(!isOutcomeChannelSource(origin,row.conversationId)||origin.actorId!==task.ownerActorId||origin.authorizationRevoked||origin.retracted||origin.triageHold||origin.archiveRestoreHold||!latest(origin))return {kind:'channel-source-unavailable'}
    return {kind:'not-reported'}
  }
  function workRoundDisposition(row,event){
    if(!row.trackOutcome||!event)return
    const task=read('tasks',row.taskId,true)
    if(!task||task.metadata?.internalReview||task.metadata?.progressReassessment)return
    // Explicit incomplete Work and technical stops are different from legacy
    // result formats and side-effect reconciliation. Do not backfill guesses.
    if(event.result?.workConclusion!=='not-achieved'&&event.kind!=='task.inspection')return
    if(taskGoalDelivered(task)||task.status==='closed'||task.status==='cancelled'||task.control==='cancelled'||task.completion?.internalSettledAt)
      return {kind:'terminal'}
    if(task.control==='paused')return {kind:'explicitly-paused',controlRevision:task.controlRevision}
    const continuation=task.metadata?.routerOutcomeContinuation
    if(continuation?.eventId===row.id&&continuation.requirementRevision===task.requirementRevision
      &&continuation.controlRevision===task.controlRevision&&continuation.contextRevision===(task.contextRevision??0))
      return {kind:'continued',requirementRevision:task.requirementRevision,controlRevision:task.controlRevision}
    if(!outcomeBinding(task,event,row.conversationId))return {kind:'superseded'}
    if(row.outcomeDisposition?.kind==='router-review-requested')return {kind:'review-delegated',reviewEventId:row.outcomeDisposition.reviewEventId}
    const follow=externalProgress.followUp(task,row.conversationId),step=reminderStep(task,follow)
    const reminder=step&&inboxByEvent(row.conversationId,'task-reminder:'+hash([task.taskId,step]))
    if(step&&reminder?.state!=='consumed'&&!reminder?.sharedHold&&!reminder?.deliveryHold)
      return {kind:'following-up',planId:followUpStepId(follow.nextStep),expectedAt:step.expectedAt,version:step.version}
    return {kind:'required'}
  }
  function isCurrentOutcomeRow(row,event){
    if(!event||row.taskId!==event.taskId||row.kind!==event.kind)return false
    if(row.outcomeGapReview){
      const original=read('router_inbox',row.outcomeGapReview,true)
      return original?.state==='consumed'&&!original.sharedHold&&!original.deliveryHold&&original.conversationId===row.conversationId
        &&original.taskId===row.taskId&&original.taskEventId===event.id&&row.eventId==='outcome-gap:'+original.id
        &&original.outcomeGapReviewEventId===row.id&&row.outcomeDisposition?.kind!=='router-review-requested'
    }
    if(row.outcomeGapReviewEventId)return false
    if(row.eventId===event.id)return row.outcomeDisposition?.kind!=='router-review-requested'
    if(row.outcomeReviewRequested!==true)return false
    // Review takes over the same completion. Only the original row's exact
    // hand-off can replace it; ordinary retries are not a new outcome.
    const original=read('router_inbox',row.outcomeReviewOriginalId??`router-event:${hash([row.conversationId,event.id])}`,true)
    return original?.taskEventId===event.id&&original.taskId===row.taskId&&original.kind===row.kind&&original.conversationId===row.conversationId
      &&original.state==='consumed'&&original.outcomeDisposition?.kind==='router-review-requested'
      &&original.outcomeDisposition.reviewEventId===row.id&&row.eventId==='outcome-review:'+original.id
  }
  function inspectOutcomes(overdueBefore){
    const candidates=db.prepare(`SELECT body FROM dynamic_router_inbox WHERE ${outcomeCandidates}
      AND (json_extract(body,'$.state')='consumed' OR json_type(body,'$.deliveryHold')='object'
        OR json_extract(body,'$.createdAt')<=?)`).all(required(overdueBefore))
    return candidates.flatMap(({body})=>{
      const row=JSON.parse(body),event=row.taskEventId&&readEvent(row.taskEventId)
      if(!event||!isCurrentOutcomeRow(row,event)&&!row.assessmentReplacement||outcomeDisposition(row,event).kind!=='not-reported')return []
      const code=row.deliveryHold?'ROUTER_OUTCOME_HELD':row.state==='consumed'?'ROUTER_OUTCOME_NOT_REPORTED':'ROUTER_OUTCOME_OVERDUE'
      return [{id:'router-outcome:'+row.id,code,taskEventId:event.id,conversationId:row.conversationId,taskId:row.taskId,at:row.createdAt}]
    })
  }
  function outcomeGap(row,event,{includeNotified=false}={}){
    if(row?.kind!=='task.completed'||row.state!=='consumed'||!row.trackOutcome||row.suppressChannelOutcome
      ||row.sharedHold||row.deliveryHold||row.outcomeGapReview&&!includeNotified||!isCurrentOutcomeRow(row,event)
      ||outcomeDisposition(row,event).kind!=='not-reported')return false
    const task=read('tasks',row.taskId,true)
    if(!task?.drained||task.recovering||task.archivedAt||task.status!=='completed'||task.control!=='active'
      ||taskGoalDelivered(task)||task.completion?.internalSettledAt||task.metadata?.internalReview
      ||task.metadata?.progressReassessment||task.archiveRestoreHold||task.archiveRestore?.reviewRequired)return false
    const decision=workRoundDisposition(row,event)
    return (!decision||decision.kind==='required')&&!reminderStep(task,externalProgress.followUp(task,row.conversationId))
  }
  function hasOwnedAuditGap(ids=[]){
    return ids.some(id=>{
      const row=read('router_inbox',id,true)
      return !!(row?.outcomeGapReview||row?.selfCheck?.peerWaitGap||row?.selfCheck?.taskStateGap||row?.selfCheck?.taskReminder?.waitBindingGap||row?.selfCheck?.taskReminder?.assistanceGap)
    })
  }
  function currentPeerPark(task){
    if(!selfCheckIdleCandidate(task)||task.completion||task.metadata?.work?.cooperative!==true)return
    const wakes=all('dynamic_wakes',"WHERE json_extract(body,'$.taskId')=?",[task.taskId])
    if(wakes.some(wake=>wake.state!=='acked'))return
    return wakes.find(wake=>wake.kind==='task.peer.park-permit'&&wake.state==='acked'
      &&wake.payload.senderLease===task.leaseEpoch
      &&read('receipts',peerWaitReceiptId(task.taskId,task.leaseEpoch,wake.id),true)?.result?.parked===true)
  }
  function peerWaitAudit(task){
    const permit=currentPeerPark(task)
    if(!permit)return
    const scope=selfScope(task),source=read('sources',task.metadata.work.sourceId,true)
    if(!scope||!source||source.groupId!==scope||source.actorId!==task.ownerActorId
      ||!latest(source)||source.retracted||source.authorizationRevoked||source.triageHold||source.archiveRestoreHold)return
    let {eventId,targetTaskId}=permit.payload
    if(!eventId){
      const oldMessage=all('dynamic_wakes',"WHERE json_extract(body,'$.kind')='task.peer.message' AND json_extract(body,'$.payload.senderTaskId')=?",[task.taskId])
        .find(wake=>peerMessageKey(task.taskId,wake.id,String(task.leaseEpoch))===permit.id)
      if(oldMessage){eventId=oldMessage.id;targetTaskId=oldMessage.taskId}
      else eventId=all('dynamic_router_inbox',"WHERE json_extract(body,'$.kind')='task.peer.request' AND json_extract(body,'$.taskId')=?",[task.taskId])
        .find(row=>peerMessageKey(task.taskId,row.taskEventId,String(task.leaseEpoch))===permit.id)?.taskEventId
    }
    const result={taskId:task.taskId,permitId:permit.id,leaseEpoch:task.leaseEpoch,at:permit.createdAt,...targetTaskId?{targetTaskId}:{},...eventId?{eventId}:{}}
    if(!eventId)return {...result,reason:'missing-handoff'}
    if(targetTaskId){
      const peer=read('tasks',targetTaskId,true),message=read('wakes',eventId,true)
      if(message?.kind!=='task.peer.message'||message.taskId!==targetTaskId||message.payload?.senderTaskId!==task.taskId)
        return {...result,reason:'missing-handoff'}
      if(!sameCollaboration(task,peer)||!peerAvailable(peer)||message.payload.targetRequirementRevision!==peer.requirementRevision)
        return {...result,reason:'peer-unavailable'}
      const peerPark=currentPeerPark(peer)
      if(peerPark?.payload.targetTaskId===task.taskId)return {...result,reason:'mutual-wait'}
      return result
    }
    const request=inboxByEvent(scope,eventId)
    if(request?.kind==='task.peer.request'&&request.taskId===task.taskId&&request.state==='pending'&&!request.sharedHold&&!request.deliveryHold)return result
    return {...result,reason:'missing-peer-decision'}
  }
  function peerWaitAudits(){
    return all('dynamic_tasks','INDEXED BY dynamic_task_peer_wait_candidates WHERE '+peerWaitTaskRows)
      .map(peerWaitAudit).filter(Boolean).sort((a,b)=>a.at.localeCompare(b.at)||a.taskId.localeCompare(b.taskId))
  }
  function peerWaitGapInFlight(){
    const pending=db.prepare("SELECT body FROM dynamic_router_inbox WHERE "+deliverableQueueRow+" AND json_type(body,'$.selfCheck.peerWaitGap')='object'")
    for(const {body} of pending.iterate()){
      const gap=JSON.parse(body).selfCheck.peerWaitGap,actual=peerWaitAudit(read('tasks',gap.taskId,true))
      if(actual?.permitId===gap.permitId&&actual.reason===gap.reason)return true
    }
    return false
  }
  function emitPeerWaitGap(now){
    for(const gap of peerWaitAudits()){
      if(!gap.reason||Date.parse(gap.at)+ROUTER_TASK_REMINDER_INTERVAL>now)continue
      const scope=selfScope(read('tasks',gap.taskId,true))
      const id='peer-wait-gap:'+hash([gap.taskId,gap.permitId,gap.reason])
      if(inboxByEvent(scope,id))continue
      enqueue(scope,id,{kind:'router.self-check',taskId:gap.taskId,selfCheck:{occurrenceAt:new Date(now).toISOString(),taskIds:[gap.taskId],peerWaitGap:gap}})
      return [scope]
    }
    return []
  }
  function outcomeGapInFlight(){
    const pending=db.prepare(`SELECT body FROM dynamic_router_inbox WHERE ${deliverableQueueRow}
      AND json_type(body,'$.outcomeGapReview')='text' LIMIT 1`).get()
    return !!pending
  }
  function observeOutcomeGaps(after,currentOnly){
    const since=currentOnly?selfCheckClock()?.outcomeGapSince:null
    if(currentOnly&&!since)return {examined:0,gaps:[],next:null}
    const at=after?.at??since??''
    const page=db.prepare(`SELECT id, ${selfCheckCreatedAt} AS at, body FROM dynamic_router_inbox INDEXED BY dynamic_router_outcome_gap_order
      WHERE ${outcomeGapRows} AND ${selfCheckCreatedAt}>=? AND (${selfCheckCreatedAt},id)>(?,?)
      ORDER BY ${selfCheckCreatedAt},id LIMIT ${outcomeGapPageSize}`).all(since??at,at,after?.id??'')
    const gaps=page.flatMap(({id,at,body})=>{
      const row=JSON.parse(body),event=row.taskEventId&&readEvent(row.taskEventId)
      if(!outcomeGap(row,event,{includeNotified:!currentOnly}))return []
      return [{id,at,taskId:row.taskId,conversationId:row.conversationId,taskEventId:event.id,
        ...row.outcomeGapReview?{notificationAttempted:true,originalInboxId:row.outcomeGapReview}:{}}]
    })
    const last=page.at(-1)
    return {examined:page.length,gaps,next:page.length===outcomeGapPageSize?{at:last.at,id:last.id}:null}
  }
  function taskMutation(kind, task, {sameGoal,previousRequirementRevision}={}) {
    const dependencies=rows('dependencies')
    const carriesPrerequisite=kind==='task.reopen'&&sameGoal===true
    if(task.requirementRevision>previousRequirementRevision){
      // A new goal must not make a live downstream task's pinned proof
      // unreachable. Plan the new work separately instead; genuine rework
      // of the prerequisite still carries its dependencies to the new revision.
      if(kind==='task.reopen'&&!carriesPrerequisite&&dependencies.some(edge=>edge.prerequisiteTaskId===task.taskId
        &&edge.prerequisiteRequirementRevision===previousRequirementRevision&&read('tasks',edge.taskId,true)?.status==='active'))
        fail('ROUTER_DEPENDENCY_PREREQUISITE_IN_USE')
      if(kind==='task.reopen'&&sameGoal===true){
        task.metadata={...task.metadata,routerReplyScopeSince:task.metadata?.routerReplyScopeSince??previousRequirementRevision}
      }else if(task.metadata?.routerReplyScopeSince!==undefined){
        delete task.metadata.routerReplyScopeSince
      }
      saveTask(task)
    }
    if(kind==='task.reopen')externalProgress.carryTiming(task,{sameGoal,previousRequirementRevision})
    for(const row of dependencies.filter(row=>row.taskId===task.taskId)) {
      row.state='pending';row.requirementRevision=task.requirementRevision;row.controlRevision=task.controlRevision;row.arrangementRevision=task.arrangementRevision??1;delete row.evaluationId;write('dependencies',row)
    }
    if(carriesPrerequisite)for(const row of dependencies.filter(row=>row.prerequisiteTaskId===task.taskId&&row.prerequisiteRequirementRevision===previousRequirementRevision)) {
      if(row.state==='satisfied'&&!read('tasks',row.taskId).drained)continue
      row.prerequisiteRequirementRevision=task.requirementRevision;row.state='pending';delete row.evaluationId;write('dependencies',row)
    }
    return endChangedReuse(task)
  }
  const operationRowId=(scope,id)=>`router-action:${hash([scope,required(id)])}`
  // Only durable source/plan/evidence identities determine this effect.
  // Neither the ingress path nor Router handoff wording names a new action.
  function continuationReceipt(a,task,{source,evidence,inspection,outcome}={}){
    const goalKey=progressGoalKey(task)
    const origin=read('sources',outcomeOriginId(task)??task.sourceRefs?.[0],true)
    const scope=selfScope(task)
    const step=externalProgress.continuationStep(task,scope)
    const distinctSource=source&&(source.sourceId!==origin?.sourceId||source.version!==origin?.version)
    const originBasis=['source',origin?.sourceId,origin?.version]
    const sourceBasis=distinctSource?['source',source.sourceId,source.version]:originBasis
    const identity=basis=>'router-continuation:'+hash([task.taskId,goalKey,basis])
    const observedBasis=id=>step?['step',step,id]:['external',id]
    const latest=distinctSource||inspection||evidence?undefined:externalProgress.continuationEvidence(task,scope)
    // An older lease's evidence can identify an existing receipt, but only
    // a current reading can identify a new action through a different path.
    const observation=evidence??(latest&&(latest.leaseEpoch===(task.leaseEpoch??0)
      ||read('router_actions',identity(observedBasis(latest.id)),true))?latest.id:undefined)
    const basis=inspection?['inspection',inspection]:distinctSource?sourceBasis
      :observation?observedBasis(observation):step?['step',step,null]:sourceBasis
    const id=identity(basis),defaultId=identity(step?['step',step,null]:originBasis)
    const marker=read('router_actions',id,true)
    let prior=marker&&read('router_actions',marker.receiptId)
    if(prior&&step&&!observation&&!distinctSource&&isAchievedWorkOutcome(outcome)
      &&prior.result.task?.runSequence===task.runSequence&&task.completion?.commandId===outcome.commandId){
      const previousOutcomeId=prior.result.task.metadata?.routerOutcomeContinuation?.eventId
      const previousRow=previousOutcomeId&&read('router_inbox',previousOutcomeId,true)
      const previous=previousRow?.taskEventId&&readEvent(previousRow.taskEventId)
      if(previousReworkResult(task,outcome,previous)&&!isAchievedWorkOutcome(previous))prior=undefined
    }
    return {
      prior:prior&&changed({...prior.result,status:'already-continued'}),
      planned:!!step,
      observed:!!observation,
      record(value){
        const receiptId=operationRowId(a.conversationId,a.operationId)
        write('router_actions',{id,receiptId})
        // If the watch is later removed, losing its observation does not
        // turn the existing source or step into a fresh action.
        if(observation&&id!==defaultId&&!read('router_actions',defaultId,true))write('router_actions',{id:defaultId,receiptId})
        const task=value.result.task
        task.lastRouterContinuation={goalKey,at:new Date().toISOString(),runSequence:task.runSequence,
          ...step&&!distinctSource?{stepId:step}:{}}
        saveTask(task)
        return value
      }
    }
  }
  function operation(a, action) {
    const id = operationRowId(a.conversationId,a.operationId)
    // generation 是执行栅栏，不是业务幂等身份。
    const {generation,sessionId,agent,hostLiveBinding,inputSource,livePrinciplesVersion, ...request} = a
    const prior = read('router_actions',id,true), requestDigest = digest(request)
    if (prior) { if (prior.requestDigest !== requestDigest) fail('ROUTER_OPERATION_CONFLICT'); return changed(prior.result) }
    const value = action()
    write('router_actions',{id,conversationId:a.conversationId,operationId:a.operationId,requestDigest,result:value.result,
      ...a.assessmentRef?{assessmentRef:a.assessmentRef}:{}})
    if(value.result?.task?.inspection?.resolvedOperationId===a.operationId)settleResolvedInspections(value.result.task)
    return value
  }
  function resume(task, action, source, a, commandId) {
    if(action.expectedContextRevision!==(task.contextRevision??0))fail('DYNAMIC_TASK_CONTEXT_STALE')
    const request=task.humanRequests?.find(item=>item.requestId===required(action.humanRequestId))
    if(!request||request.status!=='waiting-reply'||request.requirementRevision!==task.requirementRevision||request.controlRevision!==task.controlRevision)fail('DYNAMIC_HUMAN_REQUEST_STALE')
    if(task.archivedAt||task.status!=='active'||task.control!=='active'||!task.drained||task.recovering||task.archiveRestore?.reviewRequired)fail('ROUTER_TASK_RESUME_NOT_QUIESCENT')
    if(request.executionBindings?.length)fail('ROUTER_HUMAN_REQUEST_SCOPE')
    const stamp=new Date().toISOString()
    if(!['im','chat','chat-room','web'].includes(source.channel))fail('ROUTER_HUMAN_RESPONSE_SOURCE_INVALID')
    const reason=required(action.reason).trim()
    if(!reason)fail('ROUTER_ARGUMENT_INVALID')
    // 补充、原等待的结清和可靠 wake 共用当前 SQLite 事务；不另开执行角色。
    const result=reduce('task.supplement',action,commandId),current=result.result.task
    const answered=current.humanRequests.find(item=>item.requestId===request.requestId)
    Object.assign(answered,{status:'answered',reply:source.text,sourceId:source.sourceId,actorId:source.actorId,answeredAt:stamp,replyChannel:source.channel,
      resolution:{kind:'router',reason,evidence:[source.sourceId],conversationId:a.conversationId,generation:a.generation,operationId:a.operationId,recordedAt:stamp}})
    current.lastDecision=null
    saveTask(current)
    return result
  }
  function routineReviewKey(task,scope){
    const eventId=task.completion?.commandId&&'task-completed:'+task.completion.commandId
    const row=eventId&&read('router_inbox','router-event:'+hash([scope,eventId]),true)
    const noticeId=row?.outcomeDisposition?.notificationId
    const notice=noticeId&&read('notifications',noticeId,true)
    return hash([task.requirementRevision,task.controlRevision,task.contextRevision??0,
      task.status,task.runSequence,task.leaseEpoch,!!task.drained,!!task.recovering,task.lastDecision?.at,
      task.completion?.commandId,task.inspection?.key,!!task.inspection?.pending,dependenciesReady(task),task.internalReviewEvidence,
      notice?.state,notice?.deliveredAt])
  }
  // A plan can change without changing the task revision. Freeze the
  // Router's selected waiting plan separately from general evidence.
  const waitReviewVersion=follow=>follow?.nextStep?.waitKind?hash([follow.nextStep,follow.nextAt??null]):null
  function waitReviewAvailable(task,follow,at){
    const step=follow?.nextStep
    if(step?.waitKind==='reply')return task.control==='active'&&step.expectedAt<=at
    if(step?.waitKind==='external-progress')return task.control==='active'&&step.expectedAt<=at
    return true
  }
  function reviewSnapshot(task,scope){
    return [task.taskId,routineReviewKey(task,scope),waitReviewVersion(externalProgress.followUp(task,scope))]
  }
  function reminderOpen(task){
    return task?.control==='active'&&task.drained===true&&!task.recovering&&!task.archivedAt
      &&!task.archiveRestoreHold&&!task.archiveRestore?.reviewRequired
      &&!task.metadata?.internalReview&&!task.metadata?.progressReassessment
      &&!task.completion?.goalDeliveredAt&&!task.completion?.internalSettledAt
      &&(task.status==='active'||task.status==='completed')
  }
  const reminderVersion=task=>[task.requirementRevision,task.controlRevision,task.contextRevision??0]
  function taskReminderRevisionChanged(row,task){
    const prior=row.selfCheck?.taskReminder?.version
    return row.kind==='router.self-check'&&row.selfCheck?.followUpPlanId&&task?.taskId===row.taskId
      &&selfScope(task)===row.conversationId&&Array.isArray(prior)&&prior.length===3&&prior.every(Number.isSafeInteger)
      &&reminderVersion(task).some((part,i)=>part!==prior[i])
  }
  function reminderStep(task,follow){
    const step=follow?.nextStep
    if(!reminderOpen(task)||!step||typeof step.action!=='string'||!step.action.trim()
      ||typeof step.owner!=='string'||!step.owner.trim()
      ||/^(?:待定|未知|未指定|待确认|tbd|unknown|unassigned|none|[-—])$/iu.test(step.owner.trim())
      ||typeof step.expectedAt!=='string'||!Number.isFinite(Date.parse(step.expectedAt)))return
    const expectedAt=new Date(step.expectedAt).toISOString()
    if(expectedAt!==step.expectedAt)return // The canonical follow-up writer always uses UTC ISO.
    return {action:step.action,owner:step.owner,expectedAt,version:reminderVersion(task)}
  }
  function currentPlannedReview(event,task,follow){
    const reminder=event.selfCheck?.taskReminder
    if(reminder){
      const step=reminderStep(task,follow)
      if(reminder.waitBindingGap&&(!task||waitBindingGap(task,follow)!==reminder.waitBindingGap
        ||followUpStepId(follow.nextStep)!==event.selfCheck.followUpPlanId))return false
      if(reminder.assistanceGap){
        const intent=follow?.nextStep?.assistanceIntent,binding=intent&&assistanceIntentBinding(task,event.conversationId,intent)
        if(!binding||binding.notificationId!==reminder.assistanceGap.expectedNotificationId||followUpStepId(follow.nextStep)!==event.selfCheck.followUpPlanId)return false
        if(assistanceSendGapReason(task,event.conversationId,intent,binding)!==reminder.assistanceGap.reason)return false
      }
      return !!step&&step.expectedAt===reminder.expectedAt&&step.action===reminder.action&&step.owner===reminder.owner
        &&step.version.every((part,i)=>part===reminder.version[i])
    }
    return !event.selfCheck?.plannedAt
  }
  function dueFollowUpRoot(event){
    const external=event?.kind==='router.external-progress.completed'&&event.externalProgress
    const rootId=external?external.followUpEventId??event.selfCheck?.round:
      event?.kind==='router.self-check.completed'&&event.selfCheck?.taskReminderReview?event.selfCheck.round??event.selfCheck.requestEventId:null
    const root=event?.kind==='router.self-check'?event:rootId&&read('router_inbox',rootId,true)
    if(!root?.selfCheck?.followUpPlanId||!root.selfCheck.taskReminder||root.conversationId!==event.conversationId||!root.taskId)return null
    const exact=external?(external.reassessment?.taskId===root.taskId||external.observations?.some(row=>row.taskId===root.taskId)):
      event.selfCheck?.taskIds?.length===1&&event.selfCheck.taskIds[0]===root.taskId
    return exact?root:null
  }
  const followUpStepId=step=>digest([step.action,step.owner,step.waitKind??null,step.waitingFor??null,...step.assistanceIntent?[step.assistanceIntent]:[],...step.assistanceReceipt?[step.assistanceReceipt]:[]])
  const dueContinuationId=(event,taskId)=>`router-follow-up-action:${hash([event.id,taskId])}`
  function settleDueFollowUp(event,root,decision){
    const task=read('tasks',root.taskId,true),plan=externalProgress.followUp(task,event.conversationId)
    const current=reminderStep(task,plan)
    if(!current||current.version.some((part,i)=>part!==root.selfCheck.taskReminder.version[i])
      ||followUpStepId(plan.nextStep)!==root.selfCheck.followUpPlanId)
      return {decision:'plan-no-longer-current'}
    const continuation=read('router_actions',dueContinuationId(event,root.taskId),true)
    if(continuation?.taskId===root.taskId&&continuation.eventId===event.id&&continuation.wakeId)
      return {decision:'continuation-recorded',operationId:continuation.operationId}
    if(event.kind==='router.self-check'&&plan.investigation?.eventId===event.id)return {decision:'investigation-accepted'}
    if(selfCheckAcceptedTasks(event.id,[root.taskId]).length)return {decision:'review-accepted'}
    if(root.selfCheck.taskReminder.readOnlyOperatorCheck){
      if(!decision)fail('ROUTER_FOLLOW_UP_DISPOSITION_REQUIRED')
      return decision
    }
    const dependencies=heldDependencies.all(task.taskId).map(({body})=>JSON.parse(body))
    if(dependencies.length&&current.expectedAt!==root.selfCheck.taskReminder.expectedAt
      &&current.expectedAt>root.selfCheck.occurrenceAt)return {decision:'follow-up-rescheduled'}
    if(dependencies.length&&dependenciesReady(task)){
      const wake=dependencies.map(edge=>read('wakes',`wake:dependency:${edge.id}:${edge.arrangementRevision}`,true)).find(Boolean)
      if(wake)return {decision:'dependency-continuation-recorded',wakeId:wake.id??wake.wakeId}
    }
    // This is a one-shot event. An unchanged expired dependency plan cannot
    // provide the next check after consuming it. Router may replace the date
    // or hand off an authorized check before acknowledging this reminder.
    if(dependencies.some(edge=>edge.state!=='satisfied')&&current.expectedAt<=root.selfCheck.occurrenceAt)
      return {decision:'disposition-required',reason:'ROUTER_DEPENDENCY_FOLLOW_UP_REQUIRED'}
    if(!decision)fail('ROUTER_FOLLOW_UP_DISPOSITION_REQUIRED')
    return decision
  }
  const taskReminderId=(taskId,step)=>'task-reminder:'+hash([taskId,step])
  const assistanceGapInFlight=()=>db.prepare("SELECT 1 FROM dynamic_router_inbox INDEXED BY dynamic_assistance_gap_inbox WHERE json_extract(body,'$.state')='pending' AND json_type(body,'$.selfCheck.taskReminder.assistanceGap')='object' AND json_extract(body,'$.sharedHold') IS NULL AND json_extract(body,'$.deliveryHold') IS NULL LIMIT 1").get()
  function emitAssistanceGap(now){
    const at=new Date(now).toISOString()
    if(assistanceGapInFlight())return []
    const update=db.prepare('UPDATE dynamic_task_progress_followup SET body=? WHERE task_id=?')
    const candidates=db.prepare(`SELECT f.task_id,f.body FROM dynamic_task_progress_followup f INDEXED BY dynamic_assistance_send_due
      LEFT JOIN dynamic_notifications n ON n.id=json_extract(f.body,'$.assistanceExpectedNotificationId')
      LEFT JOIN dynamic_router_inbox i ON i.id=json_extract(f.body,'$.nextStep.assistanceIntent.eventId')
      WHERE json_type(f.body,'$.assistanceRegisteredAt')='text' AND json_type(f.body,'$.assistanceNoticeId') IS NULL
        AND json_extract(f.body,'$.assistanceRegisteredAt')<=?
        AND (i.id IS NULL OR json_extract(i.body,'$.state')='consumed')
        AND (n.id IS NULL OR json_extract(n.body,'$.state')='delivered'
          OR (json_extract(n.body,'$.state')='failed' AND (
            (json_type(n.body,'$.deliveryError.knownNotSent')='true' AND json_type(n.body,'$.deliveryError.retryable')='false')
            OR json_type(f.body,'$.assistanceMissingSeenAt')='text')))
      ORDER BY json_extract(f.body,'$.assistanceRegisteredAt'),f.task_id LIMIT 32`).all(at)
    for(const {task_id,body} of candidates){
      const saved=JSON.parse(body),task=read('tasks',task_id,true),scope=selfScope(task)
      if(!task||!scope)continue
      const plan=externalProgress.followUp(task,scope,body),step=reminderStep(task,plan),intent=plan?.nextStep?.assistanceIntent
      const binding=intent&&assistanceIntentBinding(task,scope,intent)
      if(binding&&!step)continue
      const reason=binding&&assistanceSendGapReason(task,scope,intent,binding)
      if(!binding||binding.row.state!=='consumed'||!reason){
        if(saved.assistanceMissingSeenAt){delete saved.assistanceMissingSeenAt;update.run(JSON.stringify(saved),task_id)}
        if(!binding||binding&&assistanceReceiptValid(task,scope,{notificationId:binding.notificationId,recipientActorId:intent.recipientActorId})){
          saved.assistanceNoticeId=binding?.notificationId??'stale';update.run(JSON.stringify(saved),task_id)
        }
        continue
      }
      if(!saved.assistanceMissingSeenAt){
        saved.assistanceMissingSeenAt=at;update.run(JSON.stringify(saved),task_id);continue
      }
      if(now-Date.parse(saved.assistanceMissingSeenAt)<ROUTER_TASK_REMINDER_INTERVAL)continue
      const gap={originalEventId:intent.eventId,recipientActorId:intent.recipientActorId,expectedNotificationId:binding.notificationId,reason}
      const id='assistance-send-gap:'+hash([task_id,step.version,intent,saved.assistanceRegisteredAt])
      const event=enqueue(scope,id,{kind:'router.self-check',taskId:task_id,selfCheck:{occurrenceAt:at,plannedAt:step.expectedAt,taskIds:[task_id],followUpPlanId:followUpStepId(plan.nextStep),
        taskReminder:{...step,title:evidenceText(task.title,160),assistanceGap:gap}}})
      saved.assistanceNoticeId=event.id;update.run(JSON.stringify(saved),task_id)
      return event.state==='pending'?[scope]:[]
    }
    return []
  }
  function waitBindingGap(task,follow,now=Date.now()){
    const step=follow?.nextStep
    if(!reminderOpen(task)||!step)return
    if(task.status==='active'&&!interruptionIsCurrent(task)&&!inspectionHoldsExecution(task))return
    if(step.waitKind==null)return 'missing-wait-kind'
    if(!followUpWaitKinds.includes(step.waitKind))return 'invalid-wait-kind'
    if(step.waitKind==='reply'){
      const scope=selfScope(task),proof=step.assistanceReceipt
      if(proof)return assistanceReceiptValid(task,scope,proof)?undefined:'missing-assistance-receipt'
      const intent=step.assistanceIntent,binding=intent&&assistanceIntentBinding(task,scope,intent)
      if(!binding)return 'missing-assistance-receipt'
      if(!assistanceSendGapReason(task,scope,intent,binding))return
      const audit=follow.assistanceNoticeId&&read('router_inbox',follow.assistanceNoticeId,true)
      if(!audit||audit.state==='pending'&&!audit.sharedHold&&!audit.deliveryHold
        ||!(now-Date.parse(audit.createdAt)>=5*ROUTER_TASK_REMINDER_INTERVAL))return
      return 'missing-assistance-receipt'
    }
    if(step.waitKind!=='prerequisite')return
    const bound=heldDependencies.all(task.taskId).some(({body})=>{
      const edge=JSON.parse(body)
      return !edge.archiveRestoreHold&&edge.prerequisiteTaskId&&edge.requirementRevision===task.requirementRevision
        &&edge.controlRevision===task.controlRevision&&edge.arrangementRevision===(task.arrangementRevision??1)
    })
    if(!bound)return 'unbound-prerequisite'
  }
  function waitBindingGapInFlight(){
    const active=db.prepare(`SELECT body FROM dynamic_router_inbox INDEXED BY dynamic_router_background_self_check_queue_v2
      WHERE ${deliverableQueueRow} AND ${selfCheckQueueRow} AND json_type(body,'$.selfCheck.taskReminder.waitBindingGap')='text'`)
    for(const {body} of active.iterate()){
      const row=JSON.parse(body),task=read('tasks',row.taskId,true)
      if(currentPlannedReview(row,task,externalProgress.followUp(task,row.conversationId)))return true
    }
    return false
  }
  function emitWaitBindingGap(now){
    const candidates=db.prepare("SELECT f.task_id,f.body FROM dynamic_task_progress_followup f JOIN dynamic_tasks t ON t.id=f.task_id WHERE json_type(f.body,'$.nextStep')='object' AND coalesce(json_extract(f.body,'$.operatorCheck'),0)<>1 AND json_extract(t.body,'$.drained')=1 AND json_extract(t.body,'$.control')='active' AND json_extract(t.body,'$.status') IN ('active','completed') ORDER BY json_extract(t.body,'$.updatedAt'),f.task_id")
    for(const {task_id,body} of candidates.iterate()){
      const task=read('tasks',task_id,true),scope=task&&selfScope(task)
      if(!scope)continue
      const follow=externalProgress.followUp(task,scope,body),step=reminderStep(task,follow)
      const reason=step&&waitBindingGap(task,follow,now)
      if(!reason)continue
      const planId=followUpStepId(follow.nextStep)
      const key=hash([task_id,step.version,planId])
      const firstId='wait-binding-gap:'+key
      const first=inboxByEvent(scope,firstId)
      const retryId='wait-binding-gap-recheck:'+key
      const retry=first&&inboxByEvent(scope,retryId)
      const sourceRepair=retry?.state==='consumed'&&retry.followUpDisposition?.decision==='unresolved'
        &&retry.selfCheck?.taskReminder?.waitBindingGap===reason
        &&taskWebReopenSources({taskId:task_id,sessionId:task.sessionId}).length>0
      const id=sourceRepair?'wait-binding-gap-source-proof:'+key:first?retryId:firstId
      if(first&&(first.state!=='consumed'||first.followUpDisposition?.decision!=='review-accepted'
        ||first.selfCheck?.taskReminder?.waitBindingGap!==reason||inboxByEvent(scope,id)
        ||db.prepare(`SELECT 1 FROM dynamic_router_actions WHERE json_extract(body,'$.result.lookup.selfCheckEventId')=?
          AND json_extract(body,'$.result.lookup.state')='pending' LIMIT 1`).get(first.id)
        ||db.prepare(`SELECT 1 FROM dynamic_router_inbox WHERE json_extract(body,'$.kind')='router.self-check.completed'
          AND json_extract(body,'$.selfCheck.round')=? AND json_extract(body,'$.state')='pending' LIMIT 1`).get(first.id)))continue
      enqueue(scope,id,{kind:'router.self-check',taskId:task_id,selfCheck:{occurrenceAt:new Date(now).toISOString(),
        plannedAt:step.expectedAt,taskIds:[task_id],followUpPlanId:planId,taskReminder:{...step,title:evidenceText(task.title,160),waitBindingGap:reason}}})
      return [scope]
    }
    return []
  }
  function pendingTaskOutcome(task,scope){
    if(!scope||!task?.taskId)return []
    return all('dynamic_router_inbox',"WHERE json_extract(body,'$.taskId')=? AND json_extract(body,'$.conversationId')=? AND json_extract(body,'$.state')='pending' AND json_extract(body,'$.kind') IN ('task.completed','task.inspection')",[task.taskId,scope])
      .filter(row=>{const event=row.taskEventId&&readEvent(row.taskEventId);return event&&outcomeBinding(task,event,scope)})
  }
  function taskStateGap(task,now){
    if(!reminderOpen(task)||task.dependenciesReady===false||task.milestoneDeliveryPending||Date.parse(task.lastDecision?.decision?.until)>now)return
    const scope=selfScope(task)
    if(!scope||!outcomeOriginId(task)||!viewExternalTask(task.taskId,scope))return
    const stopped=task.status==='completed'||interruptionIsCurrent(task)||inspectionHoldsExecution(task)
    if(!stopped&&!(task.runSequence>0&&task.drained===true))return
    if(Date.parse(task.updatedAt)+ROUTER_TASK_REMINDER_INTERVAL>now)return
    if(all('dynamic_wakes',"WHERE json_extract(body,'$.taskId')=? AND json_extract(body,'$.state')<>'acked' LIMIT 1",[task.taskId]).length)return
    if(currentPeerPark(task)||heldDependencies.all(task.taskId).some(({body})=>{
      const edge=JSON.parse(body)
      return !edge.archiveRestoreHold&&edge.prerequisiteTaskId&&edge.requirementRevision===task.requirementRevision
        &&edge.controlRevision===task.controlRevision&&edge.arrangementRevision===(task.arrangementRevision??1)
    }))return
    if(taskMilestonePending(task,id=>read('notifications',id,true)))return
    const follow=externalProgress.followUp(task,scope)
    const bindingGap=waitBindingGap(task,follow,now)
    if(reminderStep(task,follow)&&!bindingGap)return
    const openResult=pendingTaskOutcome(task,scope)
    if(openResult.some(row=>!row.sharedHold&&!row.deliveryHold))return
    const pendingReview=db.prepare(`SELECT 1 FROM dynamic_router_inbox WHERE ${deliverableQueueRow}
      AND json_extract(body,'$.conversationId')=? AND json_type(body,'$.selfCheck.taskStateGap') IS NULL
      AND json_extract(body,'$.selfCheck.taskReminderReview')=1
      AND EXISTS (SELECT 1 FROM json_each(json_extract(body,'$.selfCheck.taskIds')) WHERE value=?) LIMIT 1`)
    if(pendingReview.get(scope,task.taskId))return
    const heldResult=openResult.some(row=>row.sharedHold||row.deliveryHold)
    return {taskId:task.taskId,version:reminderVersion(task),run:task.runSequence??0,lease:task.leaseEpoch??0,
      reason:heldResult?'held-current-result':follow?.nextStep?'incomplete-follow-up':'missing-task-disposition',...bindingGap?{bindingGap}:{}}
  }
  const taskStateGapKey=gap=>'task-state-gap:'+hash([gap.taskId,gap.version,gap.run,gap.lease,gap.reason,...gap.bindingGap?[gap.bindingGap]:[]])
  function taskStateGapInFlight(now){
    const pending=db.prepare(`SELECT body FROM dynamic_router_inbox WHERE ${deliverableQueueRow}
      AND json_type(body,'$.selfCheck.taskStateGap')='object'`)
    for(const {body} of pending.iterate()){
      const row=JSON.parse(body),gap=taskStateGap(read('tasks',row.taskId,true),now)
      if(gap&&taskStateGapKey(gap)===taskStateGapKey(row.selfCheck.taskStateGap))return true
    }
    return false
  }
  function emitTaskStateGap(now){
    const candidates=db.prepare(`SELECT body FROM dynamic_tasks WHERE json_extract(body,'$.control')='active'
      AND json_extract(body,'$.drained')=1 AND json_extract(body,'$.status') IN ('active','completed')
      AND json_extract(body,'$.archivedAt') IS NULL ORDER BY json_extract(body,'$.updatedAt'),id`)
    const latestRecheck=db.prepare("SELECT body FROM dynamic_router_inbox WHERE json_extract(body,'$.selfCheck.taskStateGap.rootReminderId')=? ORDER BY rowid DESC LIMIT 1")
    for(const {body} of candidates.iterate()){
      const task=JSON.parse(body),gap=taskStateGap(task,now)
      if(!gap)continue
      const scope=selfScope(task),key=taskStateGapKey(gap),root=inboxByEvent(scope,key)
      const found=root&&latestRecheck.get(root.id)
      const prior=found?JSON.parse(found.body):root
      const attempt=prior?(prior.selfCheck.taskStateGap.attempt??0)+1:0
      const delay=Math.min(60,5*2**Math.min(attempt-1,4))*ROUTER_TASK_REMINDER_INTERVAL
      if(prior&&(prior.state!=='consumed'&&!prior.sharedHold&&!prior.deliveryHold
        ||!(now-Date.parse(prior.createdAt)>=delay)))continue
      const id=attempt?key+':recheck:'+attempt:key
      enqueue(scope,id,{kind:'router.self-check',taskId:task.taskId,selfCheck:{occurrenceAt:new Date(now).toISOString(),
        taskIds:[task.taskId],taskStateGap:{...gap,...prior?{rootReminderId:root.id,previousReminderId:prior.id,attempt}:{},title:evidenceText(task.title,160)}}})
      return [scope]
    }
    return []
  }
  function emitTaskReminders(now,ownedGap){
    const at=new Date(now).toISOString(),conversations=new Set()
    let gapInFlight=ownedGap||waitBindingGapInFlight()||assistanceGapInFlight()||outcomeGapInFlight()||peerWaitGapInFlight()
    // The due index contains only unsent plans. Persist the exact event and
    // remove the plan from this index in the same ledger transaction.
    const candidates=db.prepare(`SELECT f.task_id,f.body AS plan,t.body AS task
      FROM dynamic_task_progress_followup f INDEXED BY dynamic_task_next_step_due
      CROSS JOIN dynamic_tasks t ON t.id=f.task_id
      WHERE json_type(f.body,'$.nextStep.expectedAt')='text' AND json_extract(f.body,'$.reminderSent') IS NOT 1
      AND json_extract(f.body,'$.nextStep.expectedAt')<=?
      AND json_type(f.body,'$.nextStep.action')='text' AND trim(json_extract(f.body,'$.nextStep.action'))<>''
      AND json_type(f.body,'$.nextStep.owner')='text' AND trim(json_extract(f.body,'$.nextStep.owner'))<>''
      AND json_extract(t.body,'$.control')='active' AND json_extract(t.body,'$.drained')=1
      AND json_extract(t.body,'$.status') IN ('active','completed')
      AND json_extract(t.body,'$.recovering') IS NOT 1 AND json_extract(t.body,'$.archivedAt') IS NULL
      AND json_extract(t.body,'$.completion.goalDeliveredAt') IS NULL
      AND json_extract(t.body,'$.completion.internalSettledAt') IS NULL
      AND json_extract(f.body,'$.taskVersion[0]')=json_extract(t.body,'$.requirementRevision')
      AND json_extract(f.body,'$.taskVersion[1]')=json_extract(t.body,'$.controlRevision')
      AND json_extract(f.body,'$.taskVersion[2]')=coalesce(json_extract(t.body,'$.contextRevision'),0)
      ORDER BY json_extract(f.body,'$.nextStep.expectedAt'),f.task_id`).all(at)
    for(const {task_id,plan,task:raw} of candidates){
      const task=JSON.parse(raw),scope=selfScope(task)
      if(!scope)continue
      const follow=externalProgress.followUp(task,scope,plan),step=reminderStep(task,follow)
      if(!step||step.expectedAt>at)continue
      const intent=follow.nextStep.assistanceIntent
      if(intent){
        const binding=assistanceIntentBinding(task,scope,intent)
        if(!binding||!assistanceReceiptValid(task,scope,{notificationId:binding.notificationId,recipientActorId:intent.recipientActorId}))continue
      }
      const originId=outcomeOriginId(task),origin=originId&&read('sources',originId,true)
      const original=origin?.sourceId&&{sourceId:origin.sourceId,messageVersion:origin.version,actorId:origin.actorId}
      const readOnlyOperatorCheck=externalProgress.reminderMetadata(task_id,plan).operatorCheck===true
      const gap=!readOnlyOperatorCheck&&waitBindingGap(task,follow)
      if(gap&&gapInFlight)continue
      const checkStep=follow.nextStep.assistanceIntent||follow.nextStep.assistanceReceipt?{...step,assistancePlan:followUpStepId(follow.nextStep)}:step
      const event=enqueue(scope,taskReminderId(task_id,checkStep),{kind:'router.self-check',taskId:task_id,
        ...readOnlyOperatorCheck?{suppressChannelOutcome:true}:{},
        selfCheck:{occurrenceAt:at,plannedAt:step.expectedAt,taskIds:[task_id],followUpPlanId:followUpStepId(follow.nextStep),taskReminder:{...step,...readOnlyOperatorCheck?{readOnlyOperatorCheck:true}:{},...gap?{waitBindingGap:gap}:{},title:evidenceText(task.title,160),...original?{original}:{}}}})
      externalProgress.markReminderSent(task_id)
      if(event.state==='pending'){
        conversations.add(scope)
        if(gap)gapInFlight=true
      }
    }
    return [...conversations]
  }
  function retireOldPatrol(){
    const id='router-task-reminder-cutover-v1'
    if(read('router_upgrade_audit',id,true))return
    // Preserve ordinary messages, held receipts and explicit historical review.
    db.prepare(`UPDATE dynamic_router_inbox SET body=json_set(body,'$.state','consumed','$.retiredBy',?)
      WHERE json_extract(body,'$.state')='pending'
        AND json_extract(body,'$.sharedHold') IS NULL AND json_extract(body,'$.deliveryHold') IS NULL AND (
          json_extract(body,'$.kind') IN ('router.self-check','router.self-check.completed')
          AND json_extract(body,'$.selfCheck.historicalReview') IS NULL
          AND json_extract(body,'$.selfCheck.taskReminder') IS NULL
          AND json_extract(body,'$.selfCheck.taskReminderReview') IS NULL
      )`).run(id)
    db.prepare("DELETE FROM dynamic_router_upgrade_audit WHERE id='router-self-check-clock-v1'").run()
    write('router_upgrade_audit',{id})
  }
  function recordRoutineReview(event,snapshot,occurrenceAt=event.selfCheck.occurrenceAt){
    if(!snapshot?.length||!occurrenceAt)return
    const delegated=new Set(selfCheckAcceptedTasks(event.id,snapshot.map(([id])=>id)))
    for(const [id,key,plan] of snapshot){
      if(delegated.has(id))continue
      const task=read('tasks',id,true)
      if(!selfCheckReviewCandidate(task)||selfScope(task)!==event.conversationId)continue
      const follow=externalProgress.followUp(task,event.conversationId)
      const root=event.selfCheck.round&&read('router_inbox',event.selfCheck.round,true)||event
      if(!currentPlannedReview(root,task,follow)||routineReviewKey(task,event.conversationId)!==key||(plan??null)!==waitReviewVersion(follow)
        ||!waitReviewAvailable(task,follow,occurrenceAt))continue
      db.prepare(`INSERT INTO dynamic_task_routine_review(task_id,evidence_key,reviewed_at) VALUES (?,?,?)
        ON CONFLICT(task_id) DO UPDATE SET evidence_key=excluded.evidence_key,reviewed_at=excluded.reviewed_at
        WHERE excluded.reviewed_at>=dynamic_task_routine_review.reviewed_at`).run(id,key,occurrenceAt)
    }
  }
  const historicalReviewId=digest=>`router-historical-review:${digest}`
  const historicalVersion=(task,follow)=>[task.completion?.commandId,task.requirementRevision,task.controlRevision,task.contextRevision??0,
    task.runSequence,task.leaseEpoch,task.control,waitReviewVersion(follow)]
  const reviewRequestKey=source=>`router-historical-review-source:${hash([source.groupId,source.sourceId,source.version])}`
  function channelReviewSource(args,{pending=false}={}){
    conversationOf(args)
    const source=sourceOf(args)
    if(!activeChannelSource(source,args.conversationId))fail('ROUTER_HISTORICAL_REVIEW_SOURCE_REQUIRED')
    if(pending){
      const event=sourceMessageEvent(source)
      if(event?.kind!=='source.message'||event.state!=='pending'||event.sharedHold||event.deliveryHold)
        fail('ROUTER_HISTORICAL_REVIEW_SOURCE_REQUIRED')
    }
    return source
  }
  const inChannelReviewScope=(task,source)=>task&&selfScope(task)===source.groupId&&!task.archivedAt
  const historicalReviewDigest=(items,selected,source)=>source
    ?digest({source:reviewRequestKey(source),selected:selected?[...selected].sort():null,items})
    :digest(selected===undefined?items:{selected:true,items})
  function historicalReviewPlan(selected,source){
    if(selected!==undefined&&(!Array.isArray(selected)||!selected.length||selected.length>100
      ||selected.some(id=>typeof id!=='string'||!id||id.length>256)||new Set(selected).size!==selected.length))
      fail('ROUTER_HISTORICAL_REVIEW_ARGUMENT_INVALID')
    const now=new Date().toISOString()
    const inConversation=source&&db.prepare(`SELECT t.id FROM dynamic_tasks t
      LEFT JOIN dynamic_router_work_routes r ON r.id=t.id
      WHERE coalesce(json_extract(r.body,'$.conversationId'),json_extract(t.body,'$.conversationId'),json_extract(t.body,'$.groupId'))=?
        AND json_extract(t.body,'$.status')='completed' AND json_extract(t.body,'$.archivedAt') IS NULL ORDER BY t.id`).all(source.groupId)
    const ids=selected?[...selected].sort().map(id=>({id})):inConversation??db.prepare(`SELECT json_extract(body,'$.taskId') AS id FROM dynamic_task_events WHERE json_extract(body,'$.kind')='task.completed'
      UNION SELECT json_extract(body,'$.taskId') FROM dynamic_archived_task_events WHERE json_extract(body,'$.kind')='task.completed'
      UNION SELECT id FROM dynamic_tasks WHERE json_extract(body,'$.status')='completed' OR json_type(body,'$.completion')='object'
      UNION SELECT id FROM dynamic_archived_tasks WHERE json_extract(body,'$.status')='completed' OR json_type(body,'$.completion')='object'
      UNION SELECT coalesce(json_extract(body,'$.result.task.taskId'),json_extract(body,'$.archivedTaskId')) FROM dynamic_receipts
        WHERE id>='historical-close:' AND id<'historical-close;' ORDER BY 1`).all()
    const found=ids.filter(({id})=>typeof id==='string'&&id.length).filter(({id})=>{
      if(!source)return true
      if(inChannelReviewScope(read('tasks',id,true),source))return true
      if(selected)fail('ROUTER_HISTORICAL_REVIEW_TASK_FORBIDDEN')
      return false
    })
    return found.map(({id:taskId})=>{
      const task=read('tasks',taskId,true)
      if(!task)return {taskId,state:'unavailable'}
      if(task.status==='closed')return {taskId,state:'already-closed'}
      if(task.status!=='completed')return {taskId,state:'superseded'}
      if(taskGoalDelivered(task))return {taskId,state:'already-delivered'}
      const scope=selfScope(task)
      if(!scope||!task.completion?.commandId||!selfCheckReviewCandidate(task)||!task.drained||task.recovering
        ||internalReviewWork(task)&&!internalResultProcessed(task,scope))return {taskId,state:'held'}
      if(task.control==='paused')return {taskId,state:'paused'}
      const follow=externalProgress.followUp(task,scope)
      if(!waitReviewAvailable(task,follow,now))return {taskId,state:'waiting-until-due'}
      return {taskId,state:'pending',scope,version:historicalVersion(task,follow)}
    })
  }
  function channelReviewConflicts(items){
    const candidates=new Map(items.filter(x=>x.state==='pending').map(x=>[x.taskId,x]))
    if(!candidates.size)return items
    const rows=db.prepare(`SELECT body FROM dynamic_router_inbox WHERE json_extract(body,'$.kind')='router.self-check'
      AND json_type(body,'$.selfCheck.historicalReview.items')='array'`)
    for(const {body} of rows.iterate()){
      const root=JSON.parse(body)
      for(const item of root.selfCheck.historicalReview.items){
        if(item.state!=='pending'||!candidates.has(item.taskId))continue
        const candidate=candidates.get(item.taskId)
        const state=root.sharedHold||root.deliveryHold?'held':'already-in-review'
        if(candidate.state!=='held')candidate.state=state
      }
    }
    return items
  }
  function historicalReviewCounts(items){
    const counts={}
    for(const item of items)counts[item.state]=(counts[item.state]??0)+1
    return counts
  }
  function historicalRoot(event){
    const marker=event?.selfCheck?.historicalReview
    if(!marker)return
    const root=event.kind==='router.self-check'?event:read('router_inbox',event.selfCheck.round,true)
    if(root?.kind==='router.self-check'&&root.selfCheck.historicalReview?.digest===marker.digest)return root
  }
  function historicalDispositionCurrent(root,item,task){
    const authority=root.selfCheck?.historicalReview?.channelReview
    if(authority){
      const original=read('sources',authority.sourceId,true)
      if(original?.version!==authority.version||original.actorId!==authority.actorId
        ||!activeChannelSource(original,root.conversationId)||!inChannelReviewScope(task,original))return false
    }
    if(!task||selfScope(task)!==root.conversationId||task.status!=='completed'||task.control!=='active'
      ||!selfCheckReviewCandidate(task)||!task.drained||task.recovering)return false
    const follow=externalProgress.followUp(task,root.conversationId)
    return waitReviewAvailable(task,follow,root.selfCheck.occurrenceAt)&&digest(item.version)===digest(historicalVersion(task,follow))
  }
  function historicalReviewItem(event,task){
    const root=historicalRoot(event)
    const item=root?.selfCheck.historicalReview.items.find(item=>item.taskId===task?.taskId)
    if(!item||item.state!=='pending'||event.state!=='pending'||event.sharedHold||event.deliveryHold||event.conversationId!==root.conversationId
      ||!event.selfCheck.taskIds.includes(task.taskId)||!historicalDispositionCurrent(root,item,task))
      fail('ROUTER_HISTORICAL_REVIEW_STALE')
    return {root,item}
  }
  function settleHistoricalReview(event){
    const root=event.kind==='router.self-check'?event:historicalRoot(event)
    if(!root||root.conversationId!==event.conversationId)fail('ROUTER_HISTORICAL_REVIEW_STALE')
    const ids=new Set(event.selfCheck.taskIds),delegated=new Set(selfCheckAcceptedTasks(event.id,event.selfCheck.taskIds))
    for(const item of root.selfCheck.historicalReview.items){
      if(item.state!=='pending'||!ids.has(item.taskId)||delegated.has(item.taskId))continue
      const task=read('tasks',item.taskId,true)
      if(!historicalDispositionCurrent(root,item,task)){item.state='superseded';continue}
      if(event.kind==='router.self-check.completed'&&event.lookupResult?.state!=='completed'){
        item.state='blocked';item.reason='lookup-'+event.lookupResult?.state;continue
      }
      fail('ROUTER_HISTORICAL_REVIEW_DECISION_REQUIRED')
    }
    if(root!==event)write('router_inbox',root)
  }
  function commitHistoricalDecision({root,item},state,reason){
    item.state=state
    if(reason)item.reason=reason
    write('router_inbox',root)
  }
  function historicalReviewStatus(run,taskId){
    const counts={...run.counts},tasks=[]
    for(const eventId of run.eventIds){
      const row=read('router_inbox',eventId,true)
      if(!row)fail('ROUTER_HISTORICAL_REVIEW_MISSING')
      for(const item of row.selfCheck.historicalReview.items){
        counts[item.state]=(counts[item.state]??0)+1
        if(taskId===item.taskId)tasks.push({taskId,state:item.state})
      }
    }
    if(taskId!==undefined){
      const saved=run.retained.find(item=>item.taskId===taskId)
      if(saved)tasks.push(saved)
      if(!tasks.length)fail('ROUTER_HISTORICAL_REVIEW_TASK_INVALID')
    }
    return {digest:run.digest,startedAt:run.startedAt,total:run.total,counts,state:counts.pending?'pending':counts.blocked||counts.unavailable||counts.held||counts['already-in-review']?'needs-attention':'processed',...taskId!==undefined?{task:tasks[0]}:{}}
  }
  const operatorCloseId=digest=>`router-operator-close:${digest}`
  // A superseded internal callback is not a pending delivery of the child.
  // An explicit stop can close the child without releasing or replaying the packet.
  function obsoleteStoppedReassessment(row,taskId){
    const proof=row.externalProgress?.reassessment
    if(!row.sharedHold||row.deliveryHold||row.taskId||row.sourceId||row.trackOutcome
      ||row.externalProgress?.observations?.length!==0||proof?.investigationTaskId!==taskId
      ||proof.taskId===taskId||!Array.isArray(proof.taskVersion)||proof.taskVersion.length!==3
      ||!proof.taskVersion.every(Number.isSafeInteger))return false
    const child=internalReassessment(row),binding=child?.metadata?.progressReassessment
    if(!binding||binding.goalKey!==proof.goalKey||binding.leaseEpoch!==proof.leaseEpoch
      ||digest(binding.taskVersion)!==digest(proof.taskVersion))return false
    const parent=read('tasks',proof.taskId,true)
    return parent?.status==='closed'&&parent.control==='cancelled'&&parent.drained&&!parent.recovering
      &&selfScope(parent)===row.conversationId&&parent.requirementRevision===proof.taskVersion[0]
      &&parent.controlRevision===proof.taskVersion[1]+1&&(parent.contextRevision??0)===proof.taskVersion[2]
      &&(parent.leaseEpoch??0)===proof.leaseEpoch&&progressGoalKey(parent)===proof.goalKey
  }
  function operatorClosePlan(selection){
    const {items,reason,operatorStop}=normalizeHistoricalClose(selection)
    assertNoConversationReplySecrets(reason)
    const ids=JSON.stringify(items.map(item=>item.taskId))
    const pendingNotifications=new Set(),directHolds=new Set(),activeReview=new Set()
    // Limit projections to the named tasks. Prepared notifications can still
    // send, and an unknown one must retain its original recovery path.
    for(const {taskId} of db.prepare(`SELECT DISTINCT task.value AS taskId FROM dynamic_notifications n
      JOIN json_each(?) task ON task.value IN (json_extract(n.body,'$.taskId'),json_extract(n.body,'$.payload.completionBinding.taskId'),
        json_extract(n.body,'$.payload.blockedBinding.taskId'),json_extract(n.body,'$.payload.taskDelivery.taskId'))
      WHERE coalesce(json_extract(n.body,'$.state'),'') NOT IN ('delivered','failed','superseded')`).iterate(ids))pendingNotifications.add(taskId)
    for(const {taskId,body} of db.prepare(`SELECT DISTINCT task.value AS taskId,i.body FROM dynamic_router_inbox i
      JOIN json_each(?) task ON task.value IN (json_extract(i.body,'$.taskId'),json_extract(i.body,'$.externalProgress.reassessment.investigationTaskId'))
      WHERE json_extract(i.body,'$.state')='pending'
        AND (json_type(i.body,'$.sharedHold')='object' OR json_type(i.body,'$.deliveryHold')='object')
        AND json_extract(i.body,'$.kind') NOT IN ('router.self-check','router.self-check.completed')`).iterate(ids)){
      const event=JSON.parse(body)
      const heldInternalReceipt=event.taskId===taskId&&event.sharedHold&&!event.deliveryHold
        &&['task.completed','task.changed','task.inspection'].includes(event.kind)
      if(!operatorStop||!heldInternalReceipt&&!obsoleteStoppedReassessment(event,taskId))directHolds.add(taskId)
    }
    for(const {taskId} of db.prepare(`SELECT DISTINCT member.value AS taskId FROM dynamic_router_inbox i
      JOIN json_each(i.body,'$.selfCheck.taskIds') member JOIN json_each(?) selection ON selection.value=member.value
      WHERE json_extract(i.body,'$.state')='pending' AND json_type(i.body,'$.selfCheck.historicalReview')='object'
        AND json_type(i.body,'$.sharedHold') IS NULL AND json_type(i.body,'$.deliveryHold') IS NULL`).iterate(ids))activeReview.add(taskId)
    const proposals=items.map(item=>{
      const task=read('tasks',item.taskId,true),scope=selfScope(task)
      const {expectedRequirementRevision,expectedControlRevision,expectedContextRevision,expectedRunSequence,expectedLeaseEpoch}=item
      let state='eligible'
      if(!task||scope!==item.scope||task.status!=='completed'||task.control!=='active'||!task.drained||task.recovering
        ||task.archivedAt||task.archiveRestoreHold||task.archiveRestore?.reviewRequired||task.completion?.commandId!==item.completionCommandId
        ||task.requirementRevision!==expectedRequirementRevision||task.controlRevision!==expectedControlRevision||(task.contextRevision??0)!==expectedContextRevision
        ||(task.runSequence??0)!==expectedRunSequence||(task.leaseEpoch??0)!==expectedLeaseEpoch)state='not-current'
      else if(taskGoalDelivered(task))state='already-delivered'
      else if(!operatorStop&&(externalProgress.followUp(task,scope)?.nextStep?.owner||task.humanRequests?.some(req=>req.status==='waiting-reply')))state='owner-or-wait-present'
      else if(activeReview.has(task.taskId))state='active-review'
      else if(pendingNotifications.has(task.taskId)||directHolds.has(task.taskId)||task.effectReconciliations?.some(effect=>effect.state!=='committed')
        ||[...(task.lastDecision?.limitations??[]),...(task.completion.result?.limitations??[])].some(code=>['TASK_EFFECT_UNCERTAIN_NO_REPLAY','TASK_JOB_UNCERTAIN_NO_REPLAY'].includes(code))
        ||task.metadata?.routerReuse&&reuseAudiences(task.taskId).length)state='unresolved-effect'
      else {
        const pending=blockers(task.taskId)
        if(pending.executions.length||pending.operations.length)state='unresolved-effect'
        else {
          const knownDelivery=db.prepare(`SELECT 1 FROM dynamic_notifications WHERE json_extract(body,'$.state')='delivered'
            AND json_extract(body,'$.payload.completionBinding.taskId')=? AND json_extract(body,'$.payload.completionBinding.eventId')=? LIMIT 1`)
            .get(task.taskId,'task-completed:'+item.completionCommandId)
          if(knownDelivery&&!operatorStop)state='delivery-evidence-present'
        }
      }
      return {...item,state}
    })
    return {digest:digest({operation:'verified-historical-close',reason,items:proposals,...operatorStop?{operatorStop}:{}}),reason,...operatorStop?{operatorStop}:{},total:proposals.length,
      counts:historicalReviewCounts(proposals),items:proposals}
  }
  function operatorCloseStatus(key){
    if(typeof key!=='string'||!(/^[a-f0-9]{64}$/).test(key))fail('ROUTER_HISTORICAL_CLOSE_DIGEST_INVALID')
    const row=read('router_upgrade_audit',operatorCloseId(key),true)
    if(!row)fail('ROUTER_HISTORICAL_CLOSE_NOT_FOUND')
    const {id,...result}=row
    return result
  }
  const followUpId=key=>'router-operator-follow-up:'+key
  function operatorFollowUpItems(items){
    const text=(value,limit)=>typeof value==='string'&&value.trim()===value&&value.length>0&&value.length<=limit
    if(!Array.isArray(items)||!items.length||items.length>20)fail('ROUTER_OPERATOR_FOLLOW_UP_ARGUMENT_INVALID')
    const normalized=items.map(item=>{
      if(!item||typeof item!=='object'||Array.isArray(item)||Object.keys(item).length!==6
        ||!text(item.taskId,256)||!text(item.scope,512)||!text(item.action,700)||!text(item.owner,200)
        ||!Array.isArray(item.version)||item.version.length!==5||item.version.some(n=>!Number.isSafeInteger(n)||n<0)
        ||typeof item.expectedAt!=='string'||!Number.isFinite(Date.parse(item.expectedAt))
        ||new Date(item.expectedAt).toISOString()!==item.expectedAt)fail('ROUTER_OPERATOR_FOLLOW_UP_ARGUMENT_INVALID')
      assertNoConversationReplySecrets(item.action)
      assertNoConversationReplySecrets(item.owner)
      externalProgress.normalizeNextStep({action:item.action,owner:item.owner,expectedAt:item.expectedAt,estimated:true})
      const {taskId,scope,version,action,owner,expectedAt}=item
      return {taskId,scope,version,action,owner,expectedAt}
    }).sort((a,b)=>a.taskId<b.taskId?-1:a.taskId>b.taskId?1:0)
    if(new Set(normalized.map(item=>item.taskId)).size!==items.length)fail('ROUTER_OPERATOR_FOLLOW_UP_ARGUMENT_INVALID')
    return normalized
  }
  function operatorPlanUsable(task,scope,now){
    const step=reminderStep(task,externalProgress.followUp(task,scope))
    if(!step)return false
    if(step.expectedAt>=now||externalProgress.reminderMetadata(task.taskId).reminderSent!==1)return true
    const event=read('router_inbox','router-event:'+hash([scope,taskReminderId(task.taskId,step)]),true)
    if(event?.conversationId!==scope)return false
    if(event.state==='pending')return true
    // A consumed root may still have a live, authorized read-only review in flight.
    return !!db.prepare(`SELECT 1 FROM dynamic_router_actions a
      WHERE json_extract(a.body,'$.result.lookup.selfCheckEventId')=?
        AND json_extract(a.body,'$.result.lookup.state')='pending'
        AND EXISTS(SELECT 1 FROM json_each(a.body,'$.result.lookup.taskIds') WHERE value=?)
      LIMIT 1`).get(event.id,task.taskId)
      ||!!db.prepare(`SELECT 1 FROM dynamic_router_inbox i
        WHERE json_extract(i.body,'$.selfCheck.round')=? AND json_extract(i.body,'$.kind')='router.self-check.completed'
          AND json_extract(i.body,'$.state')='pending'
          AND json_extract(i.body,'$.sharedHold') IS NULL AND json_extract(i.body,'$.deliveryHold') IS NULL
          AND EXISTS(SELECT 1 FROM json_each(i.body,'$.selfCheck.taskIds') WHERE value=?)
        LIMIT 1`).get(event.id,task.taskId)
  }
  function operatorFollowUpPlan({items}){
    const now=new Date().toISOString()
    const proposals=operatorFollowUpItems(items).map(item=>{
      const task=read('tasks',item.taskId,true)
      let state='eligible'
      if(!reminderOpen(task)||selfScope(task)!==item.scope||!item.version.every((part,i)=>part===[...reminderVersion(task),task.runSequence??0,task.leaseEpoch??0][i]))state='not-current'
      else if(item.expectedAt<=now)state='not-future'
      else if(!reminderStep(task,{nextStep:item}))state='invalid-plan'
      else if(operatorPlanUsable(task,item.scope,now))state='plan-present'
      else {
        const pending=blockers(task.taskId)
        if(pending.executions.length||pending.operations.length)state='busy'
      }
      return {...item,state}
    })
    return {digest:digest({operation:'operator-task-follow-up',items:proposals}),total:proposals.length,
      counts:historicalReviewCounts(proposals),items:proposals}
  }
  function operatorFollowUpStatus(key){
    if(typeof key!=='string'||! /^[a-f0-9]{64}$/.test(key))fail('ROUTER_OPERATOR_FOLLOW_UP_ARGUMENT_INVALID')
    const row=read('router_upgrade_audit',followUpId(key),true)
    if(!row)fail('ROUTER_OPERATOR_FOLLOW_UP_NOT_FOUND')
    const {id,requestIdentity,...result}=row
    return result
  }
  const selfCheckClock=()=>read('router_upgrade_audit',ROUTER_SELF_CHECK_CLOCK,true)??null
  function command(kind, a, commandId) {
    if(kind.startsWith('router.external-progress.')){
      if(kind==='router.external-progress.follow-up'&&a.selfCheckEventId){
        const event=read('router_inbox',a.selfCheckEventId,true)
        if(event?.selfCheck?.historicalReview){
          const task=read('tasks',required(a.taskId),true)
          const historical=historicalReviewItem(event,task)
          if(event.kind==='router.self-check.completed'&&(event.lookupResult?.state!=='completed'
            ||!event.lookupResult.snapshots?.some(snap=>snap.taskId===task.taskId&&lookupSnapshotMatches(task,snap))))
            fail('ROUTER_HISTORICAL_REVIEW_EVIDENCE_REQUIRED')
          if(a.deliveryAt!==undefined||a.deliveryAtEstimated!==undefined||!a.nextStep)fail('ROUTER_HISTORICAL_REVIEW_SCOPE')
          // A recorded plan changes the historical wait snapshot. Save its
          // disposition in the same transaction rather than asking Router to
          // record waiting again against the now stale snapshot.
          const due=Date.parse(a.nextStep.expectedAt)
          if(Number.isFinite(due)&&due<=Date.now())fail('ROUTER_HISTORICAL_REVIEW_FUTURE_TIME_REQUIRED')
          const saved=externalProgress.command(kind,a,commandId)
          commitHistoricalDecision(historical,'waiting')
          return changed({...saved.result,historicalDisposition:'waiting'})
        }
      }
      return externalProgress.command(kind,a,commandId)
    }
    if(kind==='router.operator-follow-up.start'){
      if(typeof a.digest!=='string'||! /^[a-f0-9]{64}$/.test(a.digest))fail('ROUTER_OPERATOR_FOLLOW_UP_ARGUMENT_INVALID')
      const items=operatorFollowUpItems(a.items),id=followUpId(a.digest),requestIdentity=digest(items)
      const prior=read('router_upgrade_audit',id,true)
      if(prior){
        if(prior.requestIdentity!==requestIdentity)fail('ROUTER_OPERATOR_FOLLOW_UP_STALE')
        return changed(operatorFollowUpStatus(a.digest))
      }
      const preview=operatorFollowUpPlan({items})
      if(preview.digest!==a.digest)fail('ROUTER_OPERATOR_FOLLOW_UP_STALE')
      if(preview.counts.eligible!==preview.total)fail('ROUTER_OPERATOR_FOLLOW_UP_INELIGIBLE')
      const saved=items.map(({taskId,scope,version,action,owner,expectedAt})=>{
        const nextStep={action,owner,expectedAt,estimated:true}
        externalProgress.scheduleOperatorCheck(read('tasks',taskId),scope,nextStep)
        return {taskId,scope,version,nextStep}
      })
      write('router_upgrade_audit',{id,digest:a.digest,requestIdentity,savedAt:new Date().toISOString(),total:saved.length,items:saved})
      return changed(operatorFollowUpStatus(a.digest))
    }
    if(kind==='router.historical-close.start'){
      if(typeof a.digest!=='string'||!(/^[a-f0-9]{64}$/).test(a.digest))fail('ROUTER_HISTORICAL_CLOSE_DIGEST_INVALID')
      const {items,reason,operatorStop}=normalizeHistoricalClose(a),requestIdentity=digest({items,reason,...operatorStop?{operatorStop}:{}})
      const id=operatorCloseId(a.digest),prior=read('router_upgrade_audit',id,true)
      if(prior){
        if(prior.requestIdentity!==requestIdentity)fail('ROUTER_HISTORICAL_CLOSE_STALE')
        return changed(operatorCloseStatus(a.digest))
      }
      const preview=operatorClosePlan({items,reason,operatorStop})
      if(preview.digest!==a.digest)fail('ROUTER_HISTORICAL_CLOSE_STALE')
      if(preview.counts.eligible!==preview.total)fail('ROUTER_HISTORICAL_CLOSE_INELIGIBLE')
      const closed=preview.items.map(item=>{
        const operationId=`operator-historical-close:${hash([a.digest,item.taskId])}`
        const {result:{task}}=reduce('task.control',{taskId:item.taskId,control:'cancelled',closeKind:'not-pursuing',reason,
          expectedControlRevision:item.expectedControlRevision,operationId},operationId,{routerScheduling:true})
        // No reusable outcome audience or unfinished delivery exists; the
        // normal control wake cannot start a closed task. Preserve evidence.
        return {...item,state:'closed',closedAt:task.closedAt,controlRevision:task.controlRevision}
      })
      write('router_upgrade_audit',{id,digest:a.digest,requestIdentity,reason,...operatorStop?{operatorStop}:{},closedAt:new Date().toISOString(),total:closed.length,
        counts:{closed:closed.length},items:closed})
      return changed(operatorCloseStatus(a.digest))
    }
    if(kind==='router.historical-review.start'||kind==='router.historical-review.channel-start'){
      const source=kind==='router.historical-review.channel-start'?channelReviewSource(a,{pending:true}):undefined
      const requestId=source&&reviewRequestKey(source)
      const request=requestId&&read('router_upgrade_audit',requestId,true)
      if(request&&request.digest!==a.digest)fail('ROUTER_HISTORICAL_REVIEW_SOURCE_ALREADY_STARTED')
      if(typeof a.digest!=='string'||!(/^[a-f0-9]{64}$/).test(a.digest))fail('ROUTER_HISTORICAL_REVIEW_DIGEST_INVALID')
      const id=historicalReviewId(a.digest),prior=read('router_upgrade_audit',id,true)
      if(prior){
        if((prior.selectionDigest??null)!==(a.taskIds===undefined?null:digest([...a.taskIds].sort())))fail('ROUTER_HISTORICAL_REVIEW_STALE')
        return changed({...historicalReviewStatus(prior),scopes:[]})
      }
      const items=source?channelReviewConflicts(historicalReviewPlan(a.taskIds,source)):historicalReviewPlan(a.taskIds)
      if(historicalReviewDigest(items,a.taskIds,source)!==a.digest)fail('ROUTER_HISTORICAL_REVIEW_STALE')
      // Channel starts already excluded every task assigned to another review.
      if(!source&&a.taskIds===undefined){
        for(const {body} of db.prepare("SELECT body FROM dynamic_router_upgrade_audit WHERE id>='router-historical-review:' AND id<'router-historical-review;'").all()){
          if(historicalReviewStatus(JSON.parse(body)).state==='pending')fail('ROUTER_HISTORICAL_REVIEW_ALREADY_ACTIVE')
        }
      }else if(!source){
        const selected=new Set(items.filter(item=>item.state==='pending').map(item=>item.taskId))
        const active=db.prepare(`SELECT root.body FROM dynamic_router_inbox root
          WHERE json_extract(root.body,'$.kind')='router.self-check'
            AND json_type(root.body,'$.selfCheck.historicalReview.items')='array'
            AND EXISTS(SELECT 1 FROM json_each(root.body,'$.selfCheck.historicalReview.items') item
              WHERE json_extract(item.value,'$.state')='pending')`)
        for(const {body} of active.iterate()){
          const root=JSON.parse(body)
          if(root.selfCheck.historicalReview.items.some(item=>item.state==='pending'&&selected.has(item.taskId)))
            fail('ROUTER_HISTORICAL_REVIEW_ALREADY_ACTIVE')
        }
      }
      const scoped=new Map(),retained=[],startedAt=new Date().toISOString(),eventIds=[]
      for(const item of items){
        if(item.state!=='pending'){retained.push(item);continue}
        if(!scoped.has(item.scope))scoped.set(item.scope,[])
        scoped.get(item.scope).push(item)
      }
      // One initial Router turn must decide or delegate every item. Bound the turn, not the review.
      const batchSize=Math.min(selfCheckPageSize,15)
      for(const [scope,group] of scoped)for(let offset=0;offset<group.length;offset+=batchSize){
        const page=group.slice(offset,offset+batchSize)
        const row=enqueue(scope,`${id}:${offset}`,{kind:'router.self-check',suppressChannelOutcome:true,selfCheck:{
          occurrenceAt:startedAt,taskIds:page.map(item=>item.taskId),historicalReview:{digest:a.digest,items:page,
            ...source?{channelReview:{sourceId:source.sourceId,version:source.version,actorId:source.actorId}}:{}}}})
        eventIds.push(row.id)
      }
      const run={id,digest:a.digest,startedAt,total:items.length,retained,eventIds,counts:historicalReviewCounts(retained),
        ...a.taskIds===undefined?{}:{selectionDigest:digest([...a.taskIds].sort())}}
      if(source){
        run.channelReview={conversationId:source.groupId,actorId:source.actorId,sourceId:source.sourceId,version:source.version}
        write('router_upgrade_audit',{id:requestId,digest:a.digest})
      }
      write('router_upgrade_audit',run)
      return changed({...historicalReviewStatus(run),scopes:[...scoped.keys()]})
    }
    if(kind==='router.historical-review.record'){
      conversationOf(a)
      const event=read('router_inbox',required(a.eventId),true),task=read('tasks',required(a.taskId),true)
      if(!task||event?.conversationId!==a.conversationId||!['waiting','blocked'].includes(a.state)
        ||typeof a.reason!=='string'||!a.reason.trim()||a.reason.length>1024)fail('ROUTER_HISTORICAL_REVIEW_ARGUMENT_INVALID')
      assertNoConversationReplySecrets(a.reason)
      return operation(a,()=>{
        const item=historicalReviewItem(event,task)
        if(event.kind==='router.self-check'&&!event.selfCheckPageWork?.some(([id])=>id===task.taskId))fail('ROUTER_HISTORICAL_REVIEW_EVIDENCE_REQUIRED')
        // An accepted child review owns this evidence step. A terminal
        // disposition on the parent would discard the child's later receipt.
        if(selfCheckAcceptedTasks(event.id,[task.taskId]).length)
          return changed({state:'awaiting-evidence',taskId:task.taskId})
        commitHistoricalDecision(item,a.state,a.reason)
        return changed({state:a.state,taskId:a.taskId})
      })
    }
    if(kind==='router.task-reminder.retire-patrol'){
      retireOldPatrol()
      return changed({retired:true})
    }
    if(kind==='router.self-check.tick'){
      if(!Number.isSafeInteger(a.now)||a.now<0)fail('ROUTER_SELF_CHECK_CLOCK')
      retireOldPatrol()
      const prior=selfCheckClock()
      if(prior&&a.now<prior.nextAt)return changed({nextAt:prior.nextAt,conversations:[]})
      const nextAt=(Math.floor(a.now/ROUTER_TASK_REMINDER_INTERVAL)+1)*ROUTER_TASK_REMINDER_INTERVAL
      const ownedGap=hasOwnedAuditGap(a.processingEventIds)||taskStateGapInFlight(a.now)
      const reminders=emitTaskReminders(a.now,ownedGap)
      const waitGapInFlight=ownedGap||waitBindingGapInFlight()||outcomeGapInFlight()||peerWaitGapInFlight()
      const assistance=waitGapInFlight?[]:emitAssistanceGap(a.now)
      const waitGaps=waitGapInFlight||assistance.length||assistanceGapInFlight()?[]:emitWaitBindingGap(a.now)
      const peerGaps=waitGapInFlight||assistance.length||waitGaps.length||assistanceGapInFlight()?[]:emitPeerWaitGap(a.now)
      const stateGaps=waitGapInFlight||assistance.length||waitGaps.length||peerGaps.length||assistanceGapInFlight()?[]:emitTaskStateGap(a.now)
      const conversations=[...new Set([...reminders,...assistance,...waitGaps,...peerGaps,...stateGaps])]
      write('router_upgrade_audit',{id:ROUTER_SELF_CHECK_CLOCK,nextAt,intervalMs:ROUTER_TASK_REMINDER_INTERVAL,
        outcomeGapSince:prior?.outcomeGapSince??new Date(a.now).toISOString()})
      return changed({nextAt,conversations})
    }

    if(kind==='router.outcome-gap.notify'){
      if(hasOwnedAuditGap(a.processingEventIds)||taskStateGapInFlight(Date.now())||outcomeGapInFlight()||waitBindingGapInFlight()||assistanceGapInFlight()||peerWaitGapInFlight())return changed({conversationId:null})
      const original=read('router_inbox',required(a.eventId),true)
      const since=selfCheckClock()?.outcomeGapSince
      const event=original?.taskEventId&&readEvent(original.taskEventId)
      if(!since||!original?.createdAt||original.createdAt<since||!outcomeGap(original,event)||inboxByEvent(original.conversationId,'outcome-gap:'+original.id))return changed({conversationId:null})
      const review=enqueue(original.conversationId,'outcome-gap:'+original.id,{kind:'task.completed',taskId:original.taskId,
        taskEventId:event.id,trackOutcome:true,outcomeGapReview:original.id})
      original.outcomeGapReviewEventId=review.id
      write('router_inbox',original)
      return changed({conversationId:original.conversationId})
    }

    if(kind==='router.task-delivered'){
      conversationOf(a)
      return operation(a,()=>{
        const task=read('tasks',required(a.taskId),true),row=read('router_inbox',required(a.eventId),true)
        const event=row?.taskEventId&&readEvent(row.taskEventId)
        const completion=task?.completion
        const currentCompletion=completion&&['requirementRevision','controlRevision','contextRevision','leaseEpoch','runSequence']
          .every(key=>(completion[key]??0)===(task[key]??0))
        const snap=row?.kind==='router.self-check.completed'&&row.lookupResult?.state==='completed'
          &&row.lookupResult.snapshots?.find(item=>item.taskId===a.taskId)
        const fromReview=task&&snap&&selfScope(task)===a.conversationId
          &&['requirementRevision','controlRevision','contextRevision','leaseEpoch','runSequence'].every(key=>(task[key]??0)===snap[key])
          &&snap.status==='completed'
        const fromCheck=task&&row?.kind==='router.self-check'&&row.selfCheck?.taskIds?.includes(task.taskId)
          &&selfScope(task)===a.conversationId&&typeof a.completionCommandId==='string'
          &&task.completion?.commandId===a.completionCommandId
        const fromSource=task&&row?.kind==='source.message'
          &&taskScope(task)===a.conversationId&&typeof a.completionCommandId==='string'
          &&task.completion?.commandId===a.completionCommandId&&(()=>{
            const source=sourceOf({...a,sourceId:row.sourceId,messageVersion:row.messageVersion})
            return source.channel!=='internal'&&!source.retracted&&sourceMessageEvent(source)?.id===row.id
          })()
        if(!task||task.status!=='completed'||!currentCompletion||completion.internalSettledAt||!task.drained||task.control!=='active'||task.archivedAt
          ||task.metadata?.internalReview||task.metadata?.progressReassessment
          ||task.archiveRestoreHold||task.archiveRestore?.reviewRequired||row?.conversationId!==a.conversationId
          ||row.state!=='pending'||row.sharedHold||row.deliveryHold
          ||!(fromSource||fromReview||fromCheck||row.kind==='router.external-progress.completed'&&externalEvidence(row).reassessment?.taskId===task.taskId
            &&externalEvidence(row).reassessment.canContinue||event?.kind==='task.completed'&&outcomeBinding(task,event,a.conversationId)))
          fail('ROUTER_TASK_DELIVERY_STALE')
        const historical=row.selfCheck?.historicalReview&&historicalReviewItem(row,task)
        if(historical&&fromCheck&&!row.selfCheckPageWork?.some(([id])=>id===task.taskId))fail('ROUTER_HISTORICAL_REVIEW_EVIDENCE_REQUIRED')
        // Only Router judges whether the objective was met. This is not a channel receipt.
        if(!taskGoalDelivered(task)){
          task.completion.goalDeliveredAt=new Date().toISOString()
          saveTask(task)
        }
        if(historical)commitHistoricalDecision(historical,'marked-delivered')
        // The confirmation itself has a durable effect, even without a reply.
        if(fromSource&&!row.deliveryConfirmation){
          row.deliveryConfirmation={taskId:task.taskId,completionCommandId:a.completionCommandId,operationId:a.operationId}
          write('router_inbox',row)
        }
        return changed({task})
      })
    }

    if(kind==='router.task-close'){
      conversationOf(a)
      return operation(a,()=>{
        const task=read('tasks',required(a.taskId),true),row=read('router_inbox',required(a.eventId),true)
        const version=[task?.requirementRevision,task?.controlRevision,task?.contextRevision??0]
        const snap=row?.kind==='router.self-check.completed'&&row.lookupResult?.state==='completed'
          &&row.lookupResult.snapshots?.find(item=>item.taskId===a.taskId)
        const follow=externalProgress.followUp(task,a.conversationId),waitVersion=waitReviewVersion(follow)
        const samePlan=([id,,plan])=>id===a.taskId&&(plan??null)===waitVersion
        const lookup=snap&&row.lookupResult.lookupId&&read('router_actions',row.lookupResult.lookupId,true)?.result?.lookup
        const matchingReview=task&&snap&&lookupSnapshotMatches(task,snap)
          &&(!lookup||currentPlannedReview(read('router_inbox',lookup.selfCheckEventId,true)??row,task,follow))
          &&(!waitVersion&&!lookup?.reviewEvidence||lookup?.reviewEvidence?.some(samePlan))
          &&waitReviewAvailable(task,follow,lookup?.reviewOccurrenceAt)
        const reviewedPage=task&&row?.kind==='router.self-check'&&currentPlannedReview(row,task,follow)&&waitReviewAvailable(task,follow,row.selfCheck.occurrenceAt)
          &&row.selfCheckPageWork?.some(item=>samePlan(item)&&item[1]===routineReviewKey(task,a.conversationId))
        const originalResult=row?.taskEventId&&outcomeBinding(task,readEvent(row.taskEventId),a.conversationId)
          &&waitReviewAvailable(task,follow,new Date().toISOString())
        const internalResult=internalReassessment(row)??internalReviewTask(row)
        const isCurrentInternalResult=internalResult?.taskId===task?.taskId&&!!internalResult
        if(!selfCheckReviewCandidate(task)||selfScope(task)!==a.conversationId||!task.drained||task.recovering
          ||row?.conversationId!==a.conversationId||row.state!=='pending'||row.sharedHold||row.deliveryHold
          ||!(matchingReview||reviewedPage||originalResult||isCurrentInternalResult)||!Array.isArray(a.taskVersion)||a.taskVersion.length!==3
          ||!version.every((part,i)=>a.taskVersion[i]===part)||typeof a.reason!=='string'||!a.reason.trim()||a.reason.length>1024)
          fail('ROUTER_TASK_CLOSE_STALE')
        const pending=blockers(task.taskId)
        if(pending.operations.length||pending.executions.length)fail('ROUTER_TASK_RESUME_NOT_QUIESCENT')
        const historical=row.selfCheck?.historicalReview&&historicalReviewItem(row,task)
        if(isCurrentInternalResult)archiveInternalReview(internalResult,row)
        const result=reduce('task.control',{taskId:task.taskId,control:'cancelled',closeKind:'not-pursuing',reason:a.reason,
          expectedControlRevision:task.controlRevision,operationId:a.operationId},commandId,{routerScheduling:true})
        if(historical)commitHistoricalDecision(historical,'closed')
        if(dependentEdges(task.taskId).length)taskEvent({id:`task-changed:${commandId}`,kind:'task.changed',taskId:task.taskId,commandId})
        return result
      })
    }

    if(kind==='router.self-check.continue'){
      conversationOf(a)
      return operation(a,()=>{
        const task=read('tasks',required(a.taskId),true),event=read('router_inbox',required(a.eventId),true)
        const lookup=event?.lookupResult?.lookupId&&read('router_actions',event.lookupResult.lookupId,true)?.result?.lookup
        const snap=lookup?.result?.snapshots?.find(item=>item.taskId===a.taskId)
        const external=event?.kind==='router.external-progress.completed'
        const progress=external?externalEvidence(event):null
        const evidence=external&&(a.watchId!==undefined
          ?progress.observations.find(row=>row.watchId===a.watchId&&row.taskId===a.taskId&&row.status==='changed')
          :progress.reassessment?.taskId===a.taskId?progress.reassessment:null)
        const incident=event?.kind==='task.inspection'&&event.taskEventId?readEvent(event.taskEventId):null
        if(selfScope(task)!==a.conversationId||!task||task.archivedAt
          ||task.archiveRestoreHold||task.archiveRestore?.reviewRequired||event?.conversationId!==a.conversationId
          ||event.state!=='pending'||event.sharedHold||event.deliveryHold)fail('ROUTER_SELF_CHECK_CONTINUATION_SCOPE')
        const reminder=event.kind==='router.self-check'&&!!event.selfCheck?.taskReminder
        const stateGap=event.kind==='router.self-check'&&event.taskId===task.taskId&&event.selfCheck?.taskStateGap
        if(stateGap&&(reminderVersion(task).some((part,i)=>part!==stateGap.version?.[i])||stateGap.run!==(task.runSequence??0)
          ||stateGap.lease!==(task.leaseEpoch??0)))fail('DYNAMIC_TASK_REVISION_STALE')
        if(reminder&&(!event.selfCheck.taskIds.includes(task.taskId)||!currentPlannedReview(event,task,externalProgress.followUp(task,a.conversationId))))
          fail('ROUTER_SELF_CHECK_CONTINUATION_SCOPE')
        if(external){
          if(!evidence)fail('ROUTER_PROGRESS_CONTINUATION_SCOPE')
        }else if(incident){
          if(a.conversationId!==STANDALONE_SELF_CHECK_SCOPE||incident.taskId!==task.taskId||incident.sessionId!==task.sessionId||incident.inspectionKey!==task.inspection?.key
            ||!inspectionIsCurrent(task)||!task.inspection?.pending||a.kind!=='resume')fail('ROUTER_SELF_CHECK_CONTINUATION_SCOPE')
        }else if(!stateGap&&!reminder&&(event.kind!=='router.self-check.completed'||lookup?.state!=='completed'||lookup.conversationId!==a.conversationId
          ||lookup.selfCheckEventId!==event.selfCheck?.requestEventId||!event.selfCheck?.taskIds.includes(a.taskId)
          ||!lookup.taskIds.includes(a.taskId)||!snap))fail('ROUTER_SELF_CHECK_CONTINUATION_SCOPE')
        const sources=(task.sourceRefs??[]).map(id=>read('sources',id,true))
        const isStandalone=a.conversationId===STANDALONE_SELF_CHECK_SCOPE
        // Channel references can contain supporting material from other members.
        // Only the task's bound origin can authorize the continuation.
        const origin=sources.find(source=>source?.sourceId===outcomeOriginId(task))
        const verifiedWebInputs=sources.some(source=>source?.channel==='web'&&source.groupId!==a.conversationId)
          ?new Set([...taskWebInputHistory({taskId:task.taskId,sessionId:task.sessionId}).map(input=>input.sourceId),...taskWebReopenSources({taskId:task.taskId,sessionId:task.sessionId})]):new Set()
        if(!origin||origin.actorId!==task.ownerActorId||!isStandalone&&origin.groupId!==a.conversationId||sources.some(source=>!source
          ||(isStandalone?source.channel!=='web'||source.actorId!==task.ownerActorId
            :source.groupId!==a.conversationId&&!verifiedWebInputs.has(source.sourceId))
          ||!latest(source)||source.retracted||source.authorizationRevoked
          ||source.triageHold||source.archiveRestoreHold))fail('ROUTER_SELF_CHECK_CONTINUATION_SCOPE')
        if(!(a.kind==='resume'&&a.sameGoal===undefined||a.kind==='reopen'&&a.sameGoal===true))fail('ROUTER_TASK_RESUME_NOT_QUIESCENT')
        const receipt=continuationReceipt(a,task,{evidence:stateGap?taskStateGapKey(stateGap):external?externalProgress.observationIdentity(evidence)??event.id:undefined,
          inspection:incident?.inspectionKey})
        if(receipt.prior)return receipt.prior
        const reviewOrigin=lookup?.selfCheckEventId&&read('router_inbox',event.selfCheck?.round??lookup.selfCheckEventId,true)
        const peerGap=reviewOrigin?.selfCheck?.peerWaitGap
        const currentPeerGap=peerGap&&peerWaitAudit(task)
        const peerGapMatches=currentPeerGap?.permitId===peerGap?.permitId&&!!peerGap?.reason&&currentPeerGap?.reason===peerGap.reason
        if(peerGap&&!peerGapMatches)fail('ROUTER_SELF_CHECK_CONTINUATION_SCOPE')
        if(reviewOrigin?.selfCheck?.plannedAt&&!currentPlannedReview(reviewOrigin,task,externalProgress.followUp(task,a.conversationId)))
          fail('ROUTER_SELF_CHECK_CONTINUATION_SCOPE')
        if(external&&!evidence.canContinue)fail('ROUTER_PROGRESS_CONTINUATION_SCOPE')
        if(a.expectedRequirementRevision!==task.requirementRevision||a.expectedControlRevision!==task.controlRevision
          ||a.expectedContextRevision!==undefined&&a.expectedContextRevision!==(task.contextRevision??0)
          ||!incident&&!external&&!reminder&&!stateGap&&(snap.requirementRevision!==task.requirementRevision||snap.controlRevision!==task.controlRevision
          ||snap.contextRevision!==(task.contextRevision??0)||snap.runSequence!==(task.runSequence??0)
          ||snap.status!==task.status||snap.leaseEpoch!==(task.leaseEpoch??0)))fail('DYNAMIC_TASK_REVISION_STALE')
        const pendingWakes=db.prepare("SELECT body FROM dynamic_wakes WHERE json_extract(body,'$.taskId')=?").all(task.taskId).map(row=>JSON.parse(row.body))
        const reopening=!incident&&a.kind==='reopen'&&a.sameGoal===true&&task.status==='completed'
          &&task.control==='active'&&task.drained&&!!task.completion&&!taskGoalDelivered(task)
        if(!(reopening||a.kind==='resume'&&selfCheckIdleCandidate(task))||!dependenciesReady(task)||blockers(task.taskId).operations.length
          ||!incident&&pendingWakes.some(wake=>wake.state!=='acked'||((task.lastDecision?.at??'')<=wake.createdAt
            &&wake.kind==='task.peer.park-permit'&&wake.payload?.senderLease===task.leaseEpoch&&!peerGapMatches))
          ||taskMilestonePending(task,id=>read('notifications',id,true)))fail('ROUTER_TASK_RESUME_NOT_QUIESCENT')
        const inspected=incident||inspectionHoldsExecution(task)
        if(incident&&a.continuation!==undefined)fail('ROUTER_SELF_CHECK_CONTINUATION_SCOPE')
        const continuation=optionalContinuation(a.continuation,event.id)
        const args={taskId:task.taskId,expectedRequirementRevision:a.expectedRequirementRevision,expectedControlRevision:a.expectedControlRevision,operationId:a.operationId,
          ...continuation?{routerContinuation:continuation}:{}}
        if(external){
          // Deduplicate actions from both evidence paths until Work takes a new
          // lease. The evidence itself is still readable and can be re-evaluated.
          const key=hash([task.requirementRevision,task.controlRevision,task.contextRevision??0,task.leaseEpoch??0])
          if(task.metadata?.progressContinuation===key)fail('ROUTER_SELF_CHECK_ALREADY_RESUMED')
          externalProgress.consumeReading(evidence)
          task.metadata={...task.metadata,progressContinuation:key}
          saveTask(task)
        }
        if(reopening){
          const historical=event.selfCheck?.historicalReview&&historicalReviewItem(event,task)
          const result=reduce('task.reopen',{...args,sameGoal:true},commandId,{routerScheduling:true})
          if(historical)commitHistoricalDecision(historical,'reopened')
          return receipt.record(result)
        }
        if(incident)return receipt.record(reduce('task.control',{...args,control:'active'},commandId,{routerScheduling:true}))
        // Keep the accepted dependency evidence bound to the same control revision.
        if(inspected){
          if(task.effectReconciliations?.some(row=>row.state==='prepared'))fail('TASK_EFFECT_RECONCILIATION_PENDING')
          task.providerRecovery=null;task.technicalFailure=null
          Object.assign(task.inspection,{pending:false,resolvedAt:new Date().toISOString(),resolvedOperationId:a.operationId})
        }
        const {result:{wakeId}}=reduce('task.wake',{taskId:task.taskId,kind:'router.self-check.resume',
          ...(inspected||continuation?{payload:{...inspected?{inspectionKey:task.inspection.key}:{},
            ...continuation?{routerContinuation:continuation,requirementRevision:task.requirementRevision,controlRevision:task.controlRevision,contextRevision:task.contextRevision??0}:{}}}:{})},commandId)
        saveTask(task)
        if(wakeId&&dueFollowUpRoot(event)?.taskId===task.taskId)write('router_actions',{id:dueContinuationId(event,task.taskId),taskId:task.taskId,eventId:event.id,wakeId,operationId:a.operationId})
        return receipt.record(changed({task,wakeId}))
      })
    }
    if(kind==='router.assessment.request'){
      const conversation=conversationOf(a)
      const row=read('router_inbox',required(a.eventId),true)
      if(!row||row.outcomeReviewRequested||row.outcomeAssessment||!assessmentInput(a.conversationId,row.id)
        ||outcomeDisposition(row,readEvent(row.taskEventId)).kind==='notification-frozen')fail('ROUTER_OUTCOME_REVIEW_SCOPE')
      const requested=enqueue(row.conversationId,'outcome-review:'+row.id,{
        kind:row.kind,taskId:row.taskId,taskEventId:row.taskEventId,trackOutcome:true,outcomeReviewRequested:true,outcomeReviewOriginalId:row.id,
        ...row.assessmentReplacement?{assessmentReplacement:row.assessmentReplacement}:{},
      })
      row.state='consumed';row.processedGeneration=conversation.generation;row.processedCursor=++conversation.cursor
      row.outcomeDisposition={kind:'router-review-requested',reviewEventId:requested.id}
      write('router_inbox',row);write('conversations',conversation)
      return changed({status:'accepted',reviewEventId:requested.id})
    }
    if(kind==='router.assessment.record'){
      const current=assessmentInput(a.conversationId,a.eventId)
      if(!current||current.key!==a.key)return changed({status:'stale'})
      const row=read('router_inbox',a.eventId)
      row.outcomeAssessment={key:a.key,principlesVersion:a.principlesVersion,review:a.review,...a.decision?{decision:a.decision}:{},
        ...a.failureCode?{failureCode:a.failureCode}:{}}
      write('router_inbox',row)
      return changed({status:'recorded'})
    }
    if(kind==='router.task-reminder.retire-stale'){
      const conversation=conversationOf(a),row=read('router_inbox',required(a.eventId),true)
      if(!row||row.conversationId!==conversation.id||row.state!=='pending'||row.sharedHold||row.deliveryHold
        ||!taskReminderRevisionChanged(row,read('tasks',row.taskId,true))
        ||selfCheckAcceptedTasks(row.id,[row.taskId]).length)return changed({retired:false})
      // The scheduler has verified the actual admitted packet has no unresolved effects.
      // Do not run the normal settlement side paths, replay anything, or update the task.
      row.state='consumed';row.operationId='settle-stale-task-reminder:'+row.id
      row.processedGeneration=conversation.generation;row.processedCursor=++conversation.cursor
      row.followUpDisposition={decision:'plan-no-longer-current'}
      write('router_inbox',row);write('conversations',conversation)
      return changed({retired:true})
    }
    if(kind==='router.self-check.settle-delegated')return settleDelegatedReview(a)
    if(kind==='router.lookup.submit'){
      if(a.selfCheckEventId!==undefined){
        conversationOf(a)
        const accepted=operation(a,()=>{
          const event=read('router_inbox',a.selfCheckEventId,true)
          if(!Array.isArray(a.taskIds)||!a.taskIds.length||new Set(a.taskIds).size!==a.taskIds.length
            ||!canReviewSelfCheckGroup(event,a.taskIds,a.mode)||event.conversationId!==a.conversationId||event.state!=='pending'||event.sharedHold
            ||a.taskIds.some(id=>!event.selfCheck.taskIds.includes(id)||selfScope(read('tasks',id,true))!==a.conversationId))fail('ROUTER_SELF_CHECK_SCOPE')
          if(event.selfCheck.historicalReview)for(const id of a.taskIds)historicalReviewItem(event,read('tasks',id,true))
          // An exact, superseded minute-reminder request is a receipt of no
          // dispatch, not a lookup acceptance and not a task decision.
          if(a.taskIds.length===1&&a.taskIds[0]===event.taskId
            &&taskReminderRevisionChanged(event,read('tasks',event.taskId,true)))
            return changed({status:'stale-task-reminder',eventId:event.id,taskId:event.taskId})
          const overlappingTaskIds=db.prepare(`SELECT DISTINCT task.value AS taskId FROM dynamic_router_actions action
            JOIN json_each(action.body,'$.result.lookup.taskIds') task
            WHERE json_extract(action.body,'$.result.lookup.selfCheckEventId')=?
              AND task.value IN (SELECT value FROM json_each(?)) ORDER BY taskId`)
            .all(event.id,JSON.stringify(a.taskIds)).map(row=>row.taskId)
          // Report receipt overlap atomically; Router chooses whether and how to resubmit the remainder.
          if(overlappingTaskIds.length)return changed({status:'overlapping',acceptedTaskIds:[],overlappingTaskIds})
          const id='router-action:'+hash([a.conversationId,a.operationId])
          const cursor=a.mode==='evidence-page'
            ?(unavailableSelfCheckPage(event)?event.lookupResult.retryCursor:event.lookupResult.nextCursor)
            :undefined
          const roundId=event.selfCheck.round??event.id
          const reviewOccurrenceAt=event.selfCheck.occurrenceAt??read('router_inbox',roundId,true)?.selfCheck?.occurrenceAt
          const reviewOrigin=read('router_inbox',roundId,true)??event
          const reviewEvidence=a.taskIds.map(id=>{
            const task=read('tasks',id,true),follow=externalProgress.followUp(task,a.conversationId)
            if(!currentPlannedReview(reviewOrigin,task,follow))fail('ROUTER_SELF_CHECK_SCOPE')
            return reviewSnapshot(task,a.conversationId)
          })
          if(a.methodHints!==undefined){
            if(!Array.isArray(a.methodHints)||a.methodHints.length<1||a.methodHints.length>5
              ||a.methodHints.some(h=>!h||!['memory','skill'].includes(h.kind)||typeof h.key!=='string'||!h.key.trim()||h.key.length>140
                ||typeof h.usage!=='string'||!h.usage.trim()||h.usage.length>250||Object.keys(h).some(k=>!['kind','key','usage'].includes(k))))
              fail('ROUTER_REVIEW_METHOD_HINT_INVALID')
            assertNoConversationReplySecrets(JSON.stringify(a.methodHints))
          }
          return changed({lookup:{id,conversationId:a.conversationId,taskIds:a.taskIds,selfCheckEventId:event.id,state:'pending',
            reviewOccurrenceAt,reviewEvidence,...a.methodHints?{methodHints:a.methodHints}:{},
            ...a.mode?{mode:a.mode}:{},...cursor?{cursor}:{},
            createdAt:new Date().toISOString(),deadlineAt:new Date(Date.now()+ROUTER_SELF_CHECK_TIMEOUT_MS).toISOString()}})
        })
        if(accepted.result.lookup?.mode==='evidence-page')
          settleDelegatedReview({...a,eventId:a.selfCheckEventId})
        return accepted
      }

      conversationOf(a);const source=sourceOf(a)
      return operation(a,()=>{
        if(a.taskIds!==undefined&&(!Array.isArray(a.taskIds)||!a.taskIds.length||new Set(a.taskIds).size!==a.taskIds.length))fail('ROUTER_LOOKUP_ARGUMENT_INVALID')
        const arrangement=a.arrangement===undefined?undefined:checkArrangementRange(a.arrangement)
        if(arrangement&&(a.taskIds!==undefined||a.lookupFocus!==undefined))fail('ROUTER_LOOKUP_ARGUMENT_INVALID')
        if(a.lookupFocus!==undefined&&(typeof a.lookupFocus!=='string'||!a.lookupFocus.trim()||a.lookupFocus.length>512))fail('ROUTER_LOOKUP_ARGUMENT_INVALID')
        for(const taskId of a.taskIds??[]){const task=read('tasks',required(taskId),true);if(!task||taskScope(task)!==a.conversationId)fail('ROUTER_LOOKUP_TASK_SCOPE')}
        let historyPage
        if(a.historyEventId!==undefined){
          const event=read('router_inbox',required(a.historyEventId),true)
          const prior=event?.lookupResult?.lookupId&&read('router_actions',event.lookupResult.lookupId,true)?.result?.lookup
          const taskId=a.taskIds?.length===1?a.taskIds[0]:undefined
          const next=prior?.result?.history?.find(item=>item.taskId===taskId)
          const snap=prior?.result?.snapshots?.find(item=>item.taskId===taskId)
          const task=taskId&&read('tasks',taskId,true)
          if(a.lookupFocus!==undefined||arrangement||!taskId||event?.kind!=='router.lookup.completed'||event.conversationId!==a.conversationId
            ||event.state!=='pending'||event.sharedHold||event.deliveryHold||prior?.state!=='completed'||!prior.lookupFocus
            ||prior.diagnostics?.some(row=>row.code==='POLICY_REFUSAL')
            ||prior.sourceId!==a.sourceId||prior.messageVersion!==a.messageVersion||!next||!snap
            ||!canProjectLookupTask(task,a.conversationId)||!lookupSnapshotMatches(task,snap))
            fail('ROUTER_LOOKUP_HISTORY_SCOPE')
          historyPage={lookupFocus:prior.lookupFocus,historyCursor:next.nextCursor}
        }
        const duplicate=!historyPage&&db.prepare(`SELECT 1 FROM dynamic_router_actions WHERE json_extract(body,'$.conversationId')=?
          AND json_extract(body,'$.result.lookup.sourceId')=? AND json_extract(body,'$.result.lookup.messageVersion')=? LIMIT 1`)
          .get(a.conversationId,a.sourceId,a.messageVersion)
        if(duplicate)fail('ROUTER_LOOKUP_SOURCE_ALREADY_SUBMITTED')
        const id=`router-action:${hash([a.conversationId,a.operationId])}`,acceptedAt=Date.now()
        return changed({lookup:{id,conversationId:a.conversationId,sourceId:a.sourceId,messageVersion:a.messageVersion,taskIds:a.taskIds??[],...a.lookupFocus?{lookupFocus:a.lookupFocus.trim()}:{},...historyPage,...arrangement?{arrangement}:{},state:'pending',createdAt:new Date(acceptedAt).toISOString(),deadlineAt:new Date(acceptedAt+LOOKUP_TIMEOUT_MS).toISOString()}})
      })
    }
    if(kind==='router.materials.submit'){
      const conversation=conversationOf(a)
      const request=sourceOf({conversationId:a.conversationId,sourceId:a.requestSourceId,messageVersion:a.requestMessageVersion})
      const source=sourceOf(a),task=read('tasks',required(a.taskId),true)
      const event=sourceMessageEvent(request)
      if(!task||taskScope(task)!==conversation.id||!task.sourceRefs.includes(source.sourceId)||!source.resources?.length
        ||a.saveOriginal!==undefined&&typeof a.saveOriginal!=='boolean'||a.saveOriginal===true&&request.actorId!==task.ownerActorId
        ||source.retracted||source.channel==='internal'||request.retracted||request.channel==='internal'
        ||event?.state!=='pending'||event.sharedHold||event.deliveryHold)fail('ROUTER_MATERIAL_SOURCE_SCOPE')
      return operation(a,()=>changed({materials:{
        id:'router-action:'+hash([a.conversationId,a.operationId]),state:'pending',
        taskId:a.taskId,conversationId:a.conversationId,sourceId:a.sourceId,messageVersion:a.messageVersion,
        requestSourceId:a.requestSourceId,requestMessageVersion:a.requestMessageVersion,retryUnavailable:a.retryUnavailable===true,...a.saveOriginal===true?{saveOriginal:true}:{}
      }}))
    }
    if(kind==='router.materials.complete'){
      const row=read('router_actions',required(a.id)),job=row.result?.materials
      if(!job||job.conversationId!==a.conversationId)fail('ROUTER_MATERIAL_JOB_SCOPE')
      if(job.state!=='pending')return changed({materials:job})
      if(!['completed','failed','timed-out','interrupted'].includes(a.status))fail('ROUTER_MATERIAL_JOB_STATUS')
      const requestCurrent=currentMaterialSource(a.conversationId,job.requestSourceId,job.requestMessageVersion)
      const materialCurrent=currentMaterialTask(a.conversationId,job)
      job.state=!requestCurrent?'discarded':!materialCurrent?'stale':a.status
      if(job.state==='completed')job.resources=a.resources
      if(a.reason&&job.state==='failed')job.reason=a.reason
      write('router_actions',row)
      const event=requestCurrent?enqueue(a.conversationId,'materials:'+job.id,{kind:'router.materials.completed',taskId:job.taskId,
        materialsResult:{fetchId:job.id,taskId:job.taskId,sourceId:job.sourceId,messageVersion:job.messageVersion,
          requestSourceId:job.requestSourceId,requestMessageVersion:job.requestMessageVersion,state:job.state,
          ...job.resources?{resources:job.resources}:{},...job.reason?{reason:job.reason}:{}}}):undefined
      return changed({materials:job,...event?{eventId:event.id}:{}})
    }
    if(kind==='router.lookup.complete'){
      const row=read('router_actions',required(a.lookupId)),lookup=row.result?.lookup
      if(!lookup||row.conversationId!==a.conversationId)fail('ROUTER_LOOKUP_SCOPE')
      if(lookup.state!=='pending')return changed({lookup})
      if(!['completed','failed','timed-out','interrupted'].includes(a.status))fail('ROUTER_LOOKUP_RESULT_INVALID')
      const source=lookup.selfCheckEventId?null:read('sources',lookup.sourceId,true)
      const fresh=lookup.selfCheckEventId?true:source&&source.groupId===a.conversationId&&source.version===lookup.messageVersion&&latest(source)&&!source.retracted&&!source.authorizationRevoked&&!source.triageHold&&!source.archiveRestoreHold
      lookup.state=fresh?a.status:'discarded';lookup.completedAt=new Date().toISOString()
      if(lookup.selfCheckEventId){
        if(a.selfCheckDiagnostics)lookup.selfCheckDiagnostics=a.selfCheckDiagnostics
        else if(a.status==='interrupted')lookup.selfCheckDiagnostics={timings:{},code:'ROUTER_SELF_CHECK_INTERRUPTED'}
      }
      if(fresh&&a.diagnostics){
        if(!Array.isArray(a.diagnostics)||a.diagnostics.length>2||a.diagnostics.some(d=>!d||!['history','summary'].includes(d.stage)||typeof d.code!=='string'||!(/^[A-Z][A-Z0-9_]{1,63}$/).test(d.code)))fail('ROUTER_LOOKUP_RESULT_INVALID')
        lookup.diagnostics=a.diagnostics.map(({stage,code})=>({stage,code}))
      }
      if(a.status==='completed'&&fresh){
        if(typeof a.summary!=='string'||!a.summary.trim()||a.summary.length>4000||!Array.isArray(a.limitations)||a.limitations.length>4||a.limitations.some(text=>typeof text!=='string'||text.length>300)||!Array.isArray(a.snapshots)||a.snapshots.length!==lookup.taskIds.length||new Set(a.snapshots.map(row=>row.taskId)).size!==a.snapshots.length)fail('ROUTER_LOOKUP_RESULT_INVALID')
        const acceptedIds=new Set(lookup.taskIds)
        for(const snap of a.snapshots){const task=read('tasks',snap.taskId,true);if(!acceptedIds.has(snap.taskId)||!task||(lookup.selfCheckEventId?selfScope(task):taskScope(task))!==a.conversationId)fail('ROUTER_LOOKUP_SCOPE');if(!lookupSnapshotMatches(task,snap)||!lookup.selfCheckEventId&&!canProjectLookupTask(task,a.conversationId))lookup.state='stale'}
        if(lookup.mode==='evidence-page'&&a.nextCursor!==null&&(typeof a.nextCursor!=='string'||!a.nextCursor||a.nextCursor.length>300||a.nextCursor===lookup.cursor))fail('ROUTER_LOOKUP_RESULT_INVALID')
        if(a.linkEvidenceTruncated!==undefined&&(a.linkEvidenceTruncated!==true||lookup.selfCheckEventId||lookup.arrangement))fail('ROUTER_LOOKUP_RESULT_INVALID')
        if(a.linkEvidence!==undefined&&(lookup.selfCheckEventId||lookup.arrangement||!Array.isArray(a.linkEvidence)
          ||Buffer.byteLength(JSON.stringify(a.linkEvidence))>LOOKUP_LINK_EVIDENCE_BYTES
          ||a.linkEvidence.some(item=>!item||!acceptedIds.has(item.taskId)||typeof item.entryId!=='string'||!item.entryId
            ||typeof item.toolName!=='string'||!item.toolName||typeof item.url!=='string'||!item.url.startsWith('https://'))))fail('ROUTER_LOOKUP_RESULT_INVALID')
        if(a.history!==undefined&&(!lookup.lookupFocus||!Array.isArray(a.history)||new Set(a.history.map(item=>item?.taskId)).size!==a.history.length
          ||a.history.some(item=>!item||!acceptedIds.has(item.taskId)||typeof item.nextCursor!=='string'||!item.nextCursor||item.nextCursor.length>300||item.nextCursor===lookup.historyCursor)))
          fail('ROUTER_LOOKUP_RESULT_INVALID')
        if(a.includeRecordedWork!==undefined&&(a.includeRecordedWork!==true||lookup.selfCheckEventId||lookup.arrangement))fail('ROUTER_LOOKUP_RESULT_INVALID')
        const refused=!lookup.selfCheckEventId&&lookup.diagnostics?.some(row=>row.code==='POLICY_REFUSAL')
        const recordedWork=lookup.state==='completed'&&a.includeRecordedWork===true&&!refused
          ?lookup.taskIds.slice(0,6).map(taskId=>recentLookupWork(lookup,taskId)).filter(Boolean):[]
        if(lookup.state==='completed')lookup.result=refused
          ?{summary:'本次未能核实执行详情。',limitations:[],snapshots:a.snapshots}
          :{summary:a.summary,limitations:a.limitations,snapshots:a.snapshots,
          ...recordedWork.length?{recordedWork}:{},
          ...a.history?.length?{history:a.history.map(({taskId,nextCursor})=>({taskId,nextCursor}))}:{},
          ...a.linkEvidenceTruncated?{linkEvidenceTruncated:true}:{},
          ...a.linkEvidence?.length?{linkEvidence:a.linkEvidence.map(({taskId,entryId,toolName,url})=>({taskId,entryId,toolName,url}))}:{},
          ...lookup.mode==='evidence-page'?{nextCursor:a.nextCursor}:{}}
      }
      write('router_actions',row)
      const request=lookup.selfCheckEventId&&read('router_inbox',lookup.selfCheckEventId,true)?.selfCheck
      const reviewDigest=request?.historicalReview?.digest
      const taskReminderReview=request?.taskReminder??request?.taskReminderReview
      const historicalReview=reviewDigest?{digest:reviewDigest}:undefined
      const selfCheck=lookup.selfCheckEventId?{taskIds:lookup.taskIds,requestEventId:lookup.selfCheckEventId,
        ...selfCheckDeliveryWindow(lookup,Date.now(),Number.isSafeInteger(a.selfCheckBatchMs)&&a.selfCheckBatchMs>=0&&a.selfCheckBatchMs<=ROUTER_SELF_CHECK_BATCH_MS?a.selfCheckBatchMs:ROUTER_SELF_CHECK_BATCH_MS),...lookup.mode?{mode:lookup.mode}:{},...historicalReview?{historicalReview}:{},...taskReminderReview?{taskReminderReview}:{},...request?.followUpPlanId?{followUpPlanId:request.followUpPlanId}:{}}:undefined
      const pageUnavailable=lookup.mode==='evidence-page'&&lookup.state==='failed'&&lookup.selfCheckDiagnostics?.code==='ROUTER_SELF_CHECK_EVIDENCE_UNAVAILABLE'
      const event=fresh?enqueue(a.conversationId,'lookup:'+lookup.id,{kind:selfCheck?'router.self-check.completed':'router.lookup.completed',...(historicalReview||taskReminderReview?.readOnlyOperatorCheck)?{suppressChannelOutcome:true}:{},...selfCheck?{selfCheck}:{},lookupResult:{lookupId:lookup.id,...selfCheck?{}:{sourceId:lookup.sourceId,messageVersion:lookup.messageVersion},state:lookup.state,completedAt:lookup.completedAt,...lookup.selfCheckDiagnostics?{selfCheckDiagnostics:lookup.selfCheckDiagnostics}:{},...pageUnavailable?{retryCursor:lookup.cursor??null}:{},...lookup.result??{}}}):undefined
      return changed({lookup,...event?{event}:{}})
    }
    if(kind==='router.schedule.bind'||kind==='router.schedule.revoke'){
      conversationOf(a)
      return operation(a,()=>{
        const id=required(a.scheduleId),prior=scheduleGrant(id)
        if(kind==='router.schedule.revoke'&&a.eventId){
          const event=read('router_inbox',a.eventId,true)
          boundScheduleTask(event,a.conversationId)
          if(event.schedule.scheduleId!==id)fail('ROUTER_SCHEDULE_AUTHORITY_REQUIRED')
          write('router_actions',{...prior,revoked:true})
          return changed({status:'revoked'})
        }
        const source=sourceOf(a)
        const requestEvent=sourceMessageEvent(source)
        if(!scheduleAuthority(source,a.conversationId,a.actorId,a.messageVersion)
          ||requestEvent?.state!=='pending'||requestEvent.sharedHold||requestEvent.deliveryHold)fail('ROUTER_SCHEDULE_AUTHORITY_REQUIRED')
        if(prior&&(prior.conversationId!==a.conversationId||prior.actorId!==source.actorId||prior.revoked&&kind==='router.schedule.bind'))fail('ROUTER_SCHEDULE_AUTHORITY_REQUIRED')
        if(kind==='router.schedule.revoke'){
          if(!prior)fail('ROUTER_SCHEDULE_AUTHORITY_REQUIRED')
          write('router_actions',{...prior,revoked:true})
          return changed({status:'revoked'})
        }
        if(a.legacyOrigins&&!a.legacyOrigins.some(proof=>
          scheduleAuthority(read('sources',proof.sourceId,true),a.conversationId,source.actorId,proof.messageVersion)))
          fail('ROUTER_SCHEDULE_AUTHORITY_REQUIRED')
        const taskId=required(a.taskId),task=read('tasks',taskId,true)
        if(!task)fail('ROUTER_SCHEDULE_AUTHORITY_REQUIRED')
        const grant={id:scheduleGrantId(id),conversationId:a.conversationId,actorId:source.actorId,sourceId:source.sourceId,
          messageVersion:source.version,taskId,revision:(prior?.revision??0)+1,boundAt:new Date().toISOString()}
        if(!scheduleGrantTask(grant))fail('ROUTER_SCHEDULE_AUTHORITY_REQUIRED')
        write('router_actions',grant)
        return changed({status:'bound'})
      })
    }
    if(kind==='router.schedule.origin.start'){
      conversationOf(a)
      const event=read('router_inbox',required(a.eventId),true)
      if(a.conversationId!==GLOBAL_ROUTER_SCOPE||event?.kind!=='router.schedule'||event.conversationId!==a.conversationId
        ||event.state!=='pending'||event.sharedHold||event.deliveryHold||event.schedule?.targetTaskId
        ||event.scheduleOriginResult||scheduleGrant(event.schedule?.scheduleId))fail('ROUTER_SCHEDULE_EVENT_REQUIRED')
      if(!event.scheduleOriginLookup)write('router_inbox',{...event,scheduleOriginLookup:'pending'})
      return changed({status:event.scheduleOriginLookup??'pending'})
    }
    if(kind==='router.schedule.origin.finish'){
      const event=read('router_inbox',required(a.eventId),true)
      if(event?.scheduleOriginLookup!=='pending')fail('ROUTER_SCHEDULE_EVENT_REQUIRED')
      write('router_inbox',{...event,scheduleOriginLookup:'processed'})
      if(a.status==='stale'||scheduleGrant(event.schedule.scheduleId))return changed({status:'stale'})
      const receipt=enqueue(event.conversationId,'schedule-origin:'+hash(event.id),{kind:'router.schedule',
        sourceId:event.sourceId,messageVersion:event.messageVersion,schedule:event.schedule,
        scheduleOriginEventId:event.id,scheduleOriginResult:a.status,scheduleOriginProofs:a.proofs})
      return changed({status:a.status,eventId:receipt.id})
    }
    if(kind==='router.schedule.follow-existing'){
      conversationOf(a)
      const parent=read('router_inbox',required(a.eventId),true),origins=legacyReminderOrigins(parent)
      if(a.conversationId!==parent.conversationId)fail('ROUTER_SCHEDULE_EVENT_REQUIRED')
      const known=read('tasks',required(a.taskId),true),origin=origins.get(known?.ownerActorId)
      const task=origin&&scheduleGrantTask(legacyGrant(known.taskId,origin))
      if(!task)fail('ROUTER_SCHEDULE_AUTHORITY_REQUIRED')
      if(!selfCheckReviewCandidate(task))return changed({status:'no-follow-up-needed'})
      if(task.requirementRevision!==a.expectedRequirementRevision||task.controlRevision!==a.expectedControlRevision)
        fail('DYNAMIC_TASK_REVISION_STALE')
      const key='legacy-schedule:'+hash(parent.id)
      const event=enqueue(origin.groupId,key,{kind:'router.schedule',schedule:{...parent.schedule,targetTaskId:task.taskId},
        legacyReminderOrigin:{sourceId:origin.sourceId,messageVersion:origin.version}})
      if(event.schedule?.targetTaskId!==task.taskId)fail('ROUTER_SCHEDULE_FOLLOW_UP_ALREADY_SELECTED')
      return changed({status:'queued',eventId:event.id,conversationId:origin.groupId})
    }
    if(kind==='router.schedule.continue'){
      conversationOf(a)
      const event=read('router_inbox',required(a.eventId),true)
      const task=boundScheduleTask(event,a.conversationId,true)
      if(task.taskId!==a.taskId)fail('ROUTER_SCHEDULE_AUTHORITY_REQUIRED')
      // One operation identity refers to one submission, not all decisions made for this reminder.
      const operationId='schedule-continue:'+hash([event.id,required(a.operationId)])
      return operation({...a,operationId},()=>{
        if(!(a.kind==='resume'&&a.sameGoal===undefined||a.kind==='reopen'&&a.sameGoal===true))fail('ROUTER_SCHEDULE_ACTION_FORBIDDEN')
        const receipt=continuationReceipt({...a,operationId},task)
        if(receipt.prior)return receipt.prior
        // An occurrence processed on an older version already has a receipt
        // count. With no recorded step or newer observation, don't replay it.
        if(!receipt.planned&&!receipt.observed&&event.continuations?.count>0)return changed({task,status:'already-continued'})
        if(a.outcomeEventId!==undefined){
          if(boundOutcomeSchedule(a.outcomeEventId,a.conversationId,a.taskId)!==event.id)fail('ROUTER_SCHEDULE_EVENT_REQUIRED')
          const outcome=readEvent(read('router_inbox',a.outcomeEventId).taskEventId)
          if(!outcomeBinding(task,outcome,a.conversationId)||taskGoalDelivered(task))fail('ROUTER_SCHEDULE_EVENT_REQUIRED')
        }
        if(a.expectedRequirementRevision!==task.requirementRevision||a.expectedControlRevision!==task.controlRevision)fail('DYNAMIC_TASK_REVISION_STALE')
        if(!task.drained||task.control!=='active'||task.recovering||!dependenciesReady(task)||blockers(task.taskId).operations.length
          ||task.effectReconciliations?.some(row=>row.state==='prepared'))fail('ROUTER_TASK_RESUME_NOT_QUIESCENT')
        const args={taskId:task.taskId,expectedRequirementRevision:a.expectedRequirementRevision,expectedControlRevision:a.expectedControlRevision,operationId}
        const continuation=optionalContinuation(a.continuation,a.outcomeEventId??event.id)
        if(continuation)args.routerContinuation=continuation
        let result
        if(a.kind==='reopen'&&a.sameGoal===true&&task.status==='completed')result=reduce('task.reopen',{...args,sameGoal:true,routerScheduleEventId:event.id},commandId,{routerScheduling:true})
        else{
          if(a.kind!=='resume'||a.sameGoal!==undefined||task.status!=='active'||task.humanRequests?.some(row=>row.status==='waiting-reply'))fail('ROUTER_SCHEDULE_ACTION_FORBIDDEN')
          if(inspectionHoldsExecution(task)){
            task.providerRecovery=null;task.technicalFailure=null
            Object.assign(task.inspection,{pending:false,resolvedAt:new Date().toISOString(),resolvedOperationId:operationId})
            saveTask(task)
          }
          const {result:{wakeId}}=reduce('task.wake',{taskId:task.taskId,kind:'router.schedule.resume',key:'wake:'+operationId,
            payload:{routerScheduleEventId:event.id,requirementRevision:task.requirementRevision,controlRevision:task.controlRevision,...continuation?{routerContinuation:continuation,contextRevision:task.contextRevision??0}:{}}},commandId)
          result=changed({task,wakeId})
        }
        event.continuations={count:(event.continuations?.count??0)+1,lastAccepted:{kind:a.kind,at:new Date().toISOString(),
          runSequence:result.result.task.runSequence,requirementRevision:result.result.task.requirementRevision}}
        write('router_inbox',event)
        return receipt.record(result)
      })
    }
    if(kind==='router.schedule.enqueue'){
      const scheduleId=required(a.scheduleId),occurrenceAt=required(a.occurrenceAt),instruction=required(a.instruction)
      if(!Number.isFinite(Date.parse(occurrenceAt))||instruction.length>8000)fail('ROUTER_SCHEDULE_INVALID')
      const schedule={scheduleId,occurrenceAt,instruction}
      const key=hash([scheduleId,occurrenceAt]),sourceId='router-schedule:'+key
      const source=read('sources',sourceId,true),grant=scheduleGrant(scheduleId)
      if(grant){
        if(source||!scheduleGrantTask(grant)||Date.parse(occurrenceAt)<Date.parse(grant.boundAt))return changed({status:'not-authorized'})
        const event=enqueue(grant.conversationId,'schedule:'+key,{kind:'router.schedule',schedule:{...schedule,targetTaskId:grant.taskId,grantRevision:grant.revision}})
        return changed({eventId:event.id,conversationId:grant.conversationId})
      }
      if(source){
        if(digest(source.requestIdentity?.routerSchedule)!==digest(schedule))fail('ROUTER_SCHEDULE_CONFLICT')
      }else{
        const {result}=reduce('source.record',{sourceId,groupId:GLOBAL_ROUTER_SCOPE,messageId:sourceId,actorId:required(a.actorId),
          channel:'web',timestamp:occurrenceAt,text:instruction,requestIdentity:{routerSchedule:schedule}},commandId+':source')
        write('sources',{...result.source,routed:true,routedAt:new Date().toISOString()})
      }
      const event=enqueue(GLOBAL_ROUTER_SCOPE,'schedule:'+key,{kind:'router.schedule',sourceId,messageVersion:1,schedule})
      return changed({eventId:event.id})
    }
    if(kind==='router.follow-up.enqueue'){
      const {conversationId,wake}=a
      if(!validFollowUp(wake,required(conversationId)))return changed({status:'revoked'})
      const {scheduleId,occurrenceAt}=wake
      if(!Number.isFinite(Date.parse(occurrenceAt))||typeof wake.instruction!=='string'||wake.instruction.length>8000)fail('ROUTER_FOLLOW_UP_INVALID')
      const event=enqueue(conversationId,'follow-up:'+hash([required(scheduleId),occurrenceAt]),{kind:'router.follow-up',wake})
      if(digest(event.wake)!==digest(wake))fail('ROUTER_FOLLOW_UP_CONFLICT')
      return changed({status:'queued',eventId:event.id})
    }
    if(kind==='router.intake-evidence.enqueue'){
      const conversationId=required(a.conversationId),nativeId=required(a.nativeId),at=required(a.occurredAt)
      if(nativeId.length>256||!Number.isFinite(Date.parse(at))||!(/^[a-f0-9]{64}$/).test(a.eventKey)||!(/^[a-f0-9]{64}$/).test(a.scope))fail('ROUTER_INTAKE_EVIDENCE_INVALID')
      const intakeEvidence={nativeId,occurredAt:at,reason:'origin-unconfirmed',authorization:false,receiptScope:a.scope,eventKey:a.eventKey}
      const event=enqueue(conversationId,'intake-evidence:'+hash([nativeId,a.eventKey]),{kind:'router.intake-evidence',intakeEvidence})
      if(digest(event.intakeEvidence)!==digest(intakeEvidence))fail('ROUTER_INTAKE_EVIDENCE_CONFLICT')
      return changed({status:event.state,eventId:event.id})
    }
    if(kind==='router.operator.enqueue'){
      const requestId=required(a.requestId),actorId=required(a.actorId)
      if(typeof a.text!=='string'||!a.text.trim()||a.text.length>8000)fail('ROUTER_OPERATOR_TEXT_INVALID')
      const event=enqueue(required(a.conversationId),'operator:'+hash([actorId,requestId]),{kind:'operator.message',operator:{requestId,actorId,text:a.text,destination:'web'}})
      if(digest(event.operator)!==digest({requestId,actorId,text:a.text,destination:'web'}))fail('ROUTER_OPERATOR_REQUEST_CONFLICT')
      return changed({requestId,eventId:event.id,status:'accepted',webOnly:true})
    }
    if(kind==='router.operator.reply'){
      conversationOf(a)
      const event=read('router_inbox',required(a.eventId))
      if(event.conversationId!==a.conversationId||event.kind!=='operator.message'||event.operator?.destination!=='web'||event.state!=='pending')fail('ROUTER_OPERATOR_EVENT_FORBIDDEN')
      if(typeof a.text!=='string'||!a.text.trim()||a.text.length>8000)fail('ROUTER_OPERATOR_TEXT_INVALID')
      const reused=!!event.operatorReply
      event.operatorReply??={text:a.text,actorId:event.operator.actorId,createdAt:new Date().toISOString()};write('router_inbox',event)
      return changed({accepted:true,webOnly:true,reused,text:event.operatorReply.text})
    }
    if(kind==='router.timeout.defer'){
      const row=conversationOf(a)
      if(a.sessionId!==row.activeSessionId)fail('ROUTER_GENERATION_STALE')
      const {eventIds}=a
      if(!Array.isArray(eventIds)||!eventIds.length||eventIds.length>30||new Set(eventIds).size!==eventIds.length)fail('ROUTER_EVENTS_REQUIRED')
      for(const id of eventIds){
        const event=read('router_inbox',id)
        if(event.conversationId!==row.id||event.state!=='pending'||event.deliveryHold)fail('ROUTER_RESUME_BATCH_STALE')
      }
      const checkpoint={packetId:required(a.packetId),failedEntryId:required(a.failedEntryId),eventIds}
      if(row.timeoutContinuation&&digest(row.timeoutContinuation)!==digest(checkpoint))fail('ROUTER_RESUME_BATCH_STALE')
      row.timeoutContinuation=checkpoint;write('conversations',row);return changed({conversation:row})
    }
    if(kind==='router.recovery-attempt'){
      const row=read('conversations',a.conversationId)
      if(row.generation!==a.generation)fail('ROUTER_GENERATION_STALE')
      const prior=row.recoveryRetry
      const attempts=prior?.key===a.key&&!prior.exhausted?prior.attempts+1:1
      row.recoveryRetry={key:required(a.key),attempts,nextAttemptAt:new Date(Date.now()+(attempts>=3?300000:5000*6**(attempts-1))).toISOString(),exhausted:attempts>=3}
      write('conversations',row);return changed({conversation:row})
    }
    if (kind === 'source.record-direct') {
      const input={...(a.source ?? a)},prior=read('sources',input.sourceId,true)
      const type=a.conversation?.type
      if(prior&&a.conversation?.conversationId===input.groupId&&['chat','chat-room'].includes(type)&&((prior.channel==='im'&&input.channel===type)||(input.channel==='im'&&prior.channel===type)))input.channel=prior.channel
      const result = reduce('source.record',input,commandId)
      const source = result.result.source
      if (!source) return result
      if(!source.inboxAccountKey&&a.inboxAccountKey){source.inboxAccountKey=a.inboxAccountKey;write('sources',source)}
      // 新消息版本要求 Router 重新判断既有安排，不把原作者变成 Router 的调度许可人。
      if(!prior)for(const row of rows('dependencies')){
        const original=read('sources',row.authorizationSourceId)
        if(original.groupId===source.groupId&&original.messageId===source.messageId&&original.version<source.version){row.state='pending';delete row.evaluationId;write('dependencies',row)}
      }
      if(source.retracted){
        const versions=all('dynamic_sources',"WHERE json_extract(body,'$.groupId')=? AND json_extract(body,'$.messageId')=?",[source.groupId,source.messageId])
        const original=versions.filter(row=>row.version<source.version&&!row.retracted).sort((x,y)=>y.version-x.version)[0]
        for(const previous of versions){
          if(previous.actorId!==source.actorId)fail('DYNAMIC_SOURCE_CONFLICT')
          previous.authorizationRevoked=true
          if(previous.sourceId===source.sourceId){previous.routed=true;previous.routedAt??=new Date().toISOString();previous.routeReceipt={kind:'message-retracted'}}
          write('sources',previous)
        }
        // A recall is a change to known evidence, never a new instruction or reply target.
        const routerEvents=[]
        if(!prior&&original){
          const {retractedBy,retractedAt}=a.retraction??{}
          routerEvents.push(enqueue(source.groupId,`retraction:${source.messageId}`,{kind:'source.retracted',suppressChannelOutcome:true,retraction:{
            messageId:source.messageId,originalSourceId:original.sourceId,originalVersion:original.version,originalActorId:original.actorId,
            ...typeof retractedBy==='string'&&retractedBy?{retractedBy}:{},
            ...typeof retractedAt==='string'&&Number.isFinite(Date.parse(retractedAt))?{retractedAt}:{}
          }}))
        }
        return changed({source:read('sources',source.sourceId),routerEvents})
      }
      if (source.routed) return result
      if(a.routeDirect===true)return routeSource(source)
      const conversationId = a.conversation?.conversationId ?? source.groupId
      if (conversationId !== source.groupId) fail('ROUTER_CONVERSATION_SCOPE')
      const id = `triage:${source.sourceId}`
      if (!read('triage',id,true)) write('triage',{id,conversationId,sourceId:source.sourceId,messageVersion:source.version,state:'pending'})
      return result
    }
    if (kind === 'triage.commit') {
      if (!Array.isArray(a.dispositions) || !a.dispositions.length || a.dispositions.length > 15 || new Set(a.dispositions.map(row=>row.sourceId)).size !== a.dispositions.length) fail('ROUTER_TRIAGE_INVALID')
      const dispositions=[],notifications=[],routerEvents=[]
      for (const item of a.dispositions) {
        const source = sourceOf({...item,...a.conversationId===undefined?{}:{conversationId:a.conversationId}}), id = `triage:${source.sourceId}`, prior = read('triage',id,true)
        if (typeof item.needsHandling !== 'boolean' || typeof item.reason !== 'string' || item.reply !== undefined && item.reply !== null && typeof item.reply !== 'string') fail('ROUTER_TRIAGE_INVALID')
        const decision = {sourceId:source.sourceId,messageVersion:source.version,needsHandling:item.needsHandling,reply:item.reply?.trim() || null,reason:item.reason,...item.handoff===undefined?{}:{handoff:triageHandoff(item.handoff)}}
        if (prior?.state === 'committed') { if (digest(prior.decision) !== digest(decision)) fail('ROUTER_TRIAGE_CONFLICT'); dispositions.push(prior); continue }
        let notification
        if (decision.reply) {
          const notificationId = `triage-reply:${source.sourceId}`
          notification = {id:notificationId,notificationId,kind:'triage-reply',taskId:null,requirementRevision:source.version,state:'prepared',payload:{outboundId:notificationId,conversationId:source.groupId,sourceId:source.sourceId,sourceMessageId:source.messageId,actorId:source.actorId,text:decision.reply,replyKind:'confirmation',replyToMessageId:source.messageId,replyToActorId:source.actorId,sourceRef:{messageId:source.messageId,messageVersion:source.version,actorId:source.actorId}},createdAt:new Date().toISOString()}
          notification.payloadDigest = digest(notification.payload)
          write('notifications',notification); notifications.push(notification)
        }
        if (decision.needsHandling) routerEvents.push(enqueue(source.groupId,`source:${source.sourceId}`,{kind:'source.message',sourceId:source.sourceId,messageVersion:source.version,triageReplyId:notification?.id ?? null,...decision.handoff?{triageDecisionId:id}:{}}))
        const row = {id,conversationId:source.groupId,sourceId:source.sourceId,messageVersion:source.version,state:'committed',decision,notificationId:notification?.id ?? null,commandId}
        write('triage',row); dispositions.push(row)
        source.routed=true;source.routedAt=new Date().toISOString();source.routeReceipt={kind:'triage',decisionId:id};write('sources',source)
      }
      return changed({dispositions,notifications,routerEvents})
    }
    if(kind==='router.shared.adopt'){
      const id=required(a.conversationId),existing=read('conversations',id,true)
      if(a.sessionId!==GLOBAL_ROUTER_SESSION||(existing?.activeSessionId??null)!==a.expectedId||(existing?.generation??null)!==a.expectedGeneration||!Array.isArray(a.eventIds))fail('ROUTER_GENERATION_STALE')
      const row=existing??{id,conversationId:id,activeSessionId:a.sessionId,generation:1,phase:'active',cursor:0,lastHandoffCursor:0,holderVersion:1}
      if(row.sharedSessionId&&row.sharedSessionId!==a.sessionId)fail('ROUTER_GENERATION_STALE')
      row.sharedSessionId=a.sessionId
      if(row.phase!=='active'){
        row.legacyRotationId=row.rotationId
        delete row.rotationId
        row.phase='active'
      }
      for(const id of new Set(a.eventIds)){
        const event=read('router_inbox',id,true)
        if(event?.conversationId===row.id&&event.state==='pending'&&!event.deliveryHold&&!event.sharedHold)write('router_inbox',{...event,sharedHold:{code:'ROUTER_LEGACY_BATCH_REVIEW_REQUIRED',sessionId:row.activeSessionId,generation:row.generation}})
      }
      write('conversations',row);return changed({conversation:row})
    }
    if(kind==='router.assessment.reconcile'){
      const conversation=conversationOf(a),row=read('router_inbox',required(a.eventId),true)
      if(conversation.sharedSessionId!==a.sessionId||row?.conversationId!==conversation.id||row.state!=='pending'
        ||row.sourceId||!row.trackOutcome||row.sharedHold||row.deliveryHold)return changed({settled:false})
      const effect=assessmentNotice(row)?.id??assessedOperation(row)
      if(!effect||effect!==a.effectId)return changed({settled:false})
      const settled=command('router.settle',{conversationId:row.conversationId,generation:conversation.generation,eventIds:[row.id],
        operationId:'reconcile-assessment:'+hash([row.id,effect])},commandId)
      return changed({...settled.result,settled:true})
    }
    if(kind==='router.assessment.retry'){
      const conversation=conversationOf(a),row=read('router_inbox',required(a.eventId),true)
      const current=row?.outcomeAssessment
      if(!current||conversation.sharedSessionId!==a.sessionId||row.conversationId!==conversation.id
        ||row.state!=='pending'||row.deliveryHold||row.sharedHold||current.key!==a.key||current.principlesVersion!==a.principlesVersion
        ||a.livePrinciplesVersion===current.principlesVersion&&assessmentInput(conversation.id,row.id)?.key===current.key
        ||assessedOperation(row)||row.assessmentNotificationId||outcomeDisposition(row,readEvent(row.taskEventId)).kind==='notification-frozen')return changed({released:false})
      row.reviewedPacketIds=[...new Set([...(row.reviewedPacketIds??[]),required(a.packetId)])]
      delete row.outcomeAssessment
      write('router_inbox',row);return changed({released:true})
    }
    if(kind==='router.self-check.page'){
      const conversation=conversationOf(a),event=read('router_inbox',required(a.eventId),true)
      if(event?.kind!=='router.self-check'||event.state!=='pending'||event.conversationId!==conversation.id||event.sharedHold||event.deliveryHold)fail('ROUTER_SELF_CHECK_SCOPE')
      const previous=event.selfCheckScanOffset??0,requested=a.offset??0
      if(!Number.isSafeInteger(requested)||requested<0||requested>previous&&(requested!==previous+selfCheckPageSize||requested>=event.selfCheck.taskIds.length))fail('ROUTER_SELF_CHECK_PAGE_STALE')
      const offset=Math.max(previous,requested)
      const ids=event.selfCheck.taskIds.slice(offset,offset+selfCheckPageSize),currentIds=new Set(ids)
      const page=ids.flatMap(id=>{
        const task=read('tasks',id,true)
        const follow=externalProgress.followUp(task,event.conversationId)
        return selfCheckReviewCandidate(task)&&selfScope(task)===event.conversationId
          &&currentPlannedReview(event,task,follow)&&waitReviewAvailable(task,follow,event.selfCheck.occurrenceAt)
          ?[reviewSnapshot(task,event.conversationId)]:[]
      })
      const retained=(event.selfCheckPageWork??[]).filter(([id])=>!currentIds.has(id)),snapshots=[...retained,...page]
      if(offset!==previous||digest(snapshots)!==digest(event.selfCheckPageWork??null)){
        event.selfCheckScanOffset=offset
        event.selfCheckPageWork=snapshots
        write('router_inbox',event)
      }
      return changed({offset})
    }
    if(kind==='router.shared.defer-steered'){
      const conversation=conversationOf(a),event=read('router_inbox',required(a.eventId),true)
      if(conversation.sharedSessionId!==a.sessionId||event?.conversationId!==conversation.id||event.state!=='pending'
        ||event.deliveryHold||event.sharedHold)fail('ROUTER_EVENT_SCOPE')
      event.reviewedPacketIds=[...new Set([...(event.reviewedPacketIds??[]),required(a.packetId)])]
      write('router_inbox',event)
      return changed({deferred:true})
    }
    if(kind==='router.self-check.defer'){
      const conversation=conversationOf(a),event=read('router_inbox',required(a.eventId),true)
      if(conversation.sharedSessionId!==a.sessionId||event?.conversationId!==conversation.id||event.state!=='pending'
        ||event.deliveryHold||event.sharedHold||!['router.self-check','router.self-check.completed','router.external-progress.completed'].includes(event.kind))fail('ROUTER_SELF_CHECK_DEFER_STALE')
      event.reviewedPacketIds=[...new Set([...(event.reviewedPacketIds??[]),required(a.packetId)])]
      write('router_inbox',event)
      return changed({deferred:true})
    }
    if(kind==='router.shared.release'){
      const row=conversationOf(a)
      if(row.sharedSessionId!==a.sessionId||!Array.isArray(a.eventIds)||!a.eventIds.length)fail('ROUTER_GENERATION_STALE')
      for(const id of new Set(a.eventIds)){
        const event=read('router_inbox',id)
        if(event.conversationId!==row.id||event.state!=='pending'||event.deliveryHold
          ||event.sharedHold&&event.sharedHold.sessionId!==a.sessionId)fail('ROUTER_EVENT_SCOPE')
        if(event.sharedHold){delete event.sharedHold;event.sharedReleaseId=commandId;write('router_inbox',event)}
      }
      return changed({conversation:row})
    }
    if(kind==='router.shared.hold'){
      const row=conversationOf(a)
      if(row.sharedSessionId!==a.sessionId||!Array.isArray(a.eventIds)||!a.eventIds.length)fail('ROUTER_GENERATION_STALE')
      const heldEventIds=[]
      for(const eventId of new Set(a.eventIds)){
        const event=read('router_inbox',eventId)
        if(event.conversationId!==row.id)fail('ROUTER_EVENT_SCOPE')
        if(a.releaseIds&&((event.sharedReleaseId??null)!==a.releaseIds[eventId]))continue
        if(event.state==='pending'&&!event.sharedHold){
          write('router_inbox',{...event,sharedHold:{code:'ROUTER_ADMITTED_BATCH_REVIEW_REQUIRED',sessionId:a.sessionId,generation:row.generation,...a.packetId?{packetId:a.packetId}:{}}})
          heldEventIds.push(eventId)
        }
      }
      return changed({conversation:row,heldEventIds})
    }
    if (kind === 'router.ensure') {
      const id = required(a.conversationId), prior = read('conversations',id,true)
      if (prior) return changed({conversation:prior})
      const row = {id,conversationId:id,activeSessionId:required(a.sessionId),generation:1,phase:'active',cursor:0,lastHandoffCursor:0,holderVersion:1}
      write('conversations',row); return changed({conversation:row})
    }
    if (kind === 'router.plan') return operation(a,()=>{
      if(a.assessmentRef)assertAssessmentEffect(a.assessmentRef,a.conversationId,'delegate')
      const conversation=conversationOf(a)
      const check=a.selfCheck,standalone=!!check&&a.conversationId===STANDALONE_SELF_CHECK_SCOPE
      if(check&&(a.reusableObjective!==undefined||a.relatedSubject!==undefined))fail('ROUTER_SELF_CHECK_PLAN_SCOPE')
      const source=sourceOf(standalone?{...a,conversationId:undefined}:a,!check)
      if(source.routeReceipt?.kind==='router')sourceOf(a)
      if (!Array.isArray(a.tasks) || !a.tasks.length || !Array.isArray(a.dependencies ?? [])) fail('ROUTER_PLAN_INVALID')
      let selfCheckParent,reassessmentDeadline
      if(check){
        const event=read('router_inbox',required(check.eventId),true)
        const task=read('tasks',required(check.taskId),true),member=a.tasks[0]
        if(!selfCheckEvent(event)||event.conversationId!==a.conversationId||event.state!=='pending'||event.sharedHold||event.deliveryHold
          ||!event.selfCheck.taskIds.includes(check.taskId)||selfScope(task)!==a.conversationId||task.archivedAt||task.archiveRestoreHold||task.archiveRestore?.reviewRequired
          ||task.control!=='active'||!selfCheckReviewCandidate(task)
          ||task.requirementRevision!==check.expectedRequirementRevision||task.controlRevision!==check.expectedControlRevision
          ||outcomeOriginId(task)!==source.sourceId||!task.sourceRefs.includes(source.sourceId)||task.ownerActorId!==source.actorId
          ||source.retracted||source.channel==='internal'||standalone&&source.channel!=='web'
          ||a.peerRequestEventId!==undefined||a.tasks.length!==1||a.dependencies?.length||member.sourceRefs?.some(id=>id!==source.sourceId)||member.quote!==undefined||member.milestone!==undefined
          ||!peerRoles.includes(member.workRole)||typeof member.reportsFinal!=='boolean')fail('ROUTER_SELF_CHECK_PLAN_SCOPE')
        if(check.progressReassessment){
          const planned=externalProgress.followUp(task,a.conversationId)
          if(event.kind!=='router.self-check'||!currentPlannedReview(event,task,planned)||member.workRole!=='investigation'||member.reportsFinal!==false||member.deliveryAt!==undefined||member.followUpAt!==undefined
            ||planned?.nextStep?.waitKind==='reply'
            ||planned?.investigation&&reassessmentInFlight(planned.investigation.taskId))fail('ROUTER_PROGRESS_REASSESSMENT_STALE')
          reassessmentDeadline=externalProgress.bindInvestigation(task,a.conversationId,{taskId:member.taskId,eventId:event.id,occurrenceAt:event.selfCheck.occurrenceAt,plannedAt:event.selfCheck.plannedAt})
        }
        const snap=event.lookupResult?.snapshots?.find(row=>row.taskId===task.taskId)
        if(event.kind==='router.self-check.completed'&&(event.lookupResult?.state!=='completed'||!snap
          ||snap.requirementRevision!==task.requirementRevision||snap.controlRevision!==task.controlRevision
          ||snap.contextRevision!==(task.contextRevision??0)||snap.runSequence!==(task.runSequence??0)
          ||snap.status!==task.status||snap.leaseEpoch!==(task.leaseEpoch??0)))fail('DYNAMIC_TASK_REVISION_STALE')
        const goal=value=>typeof value==='string'?value.trim().replace(/\s+/gu,' '):''
        const duplicate=!check.progressReassessment&&rows('tasks').some(candidate=>{
          const prior=candidate.metadata?.selfCheckParent
          return prior?.taskId===task.taskId&&prior.requirementRevision===task.requirementRevision&&prior.controlRevision===task.controlRevision
            &&goal(candidate.objective)===goal(member.objective)&&(prior.eventId===event.id||peerAvailable(candidate))
        })
        if(duplicate)fail('ROUTER_SELF_CHECK_PEER_EXISTS')
        selfCheckParent=task
      }
      const reuse=reusePlan(a,conversation,source)
      if(reuse?.reused)return changed(reuse.reused)
      const related=relatedPlan(a,conversation,source)
      const created=[]
      const internalReview=a.tasks.some(task=>task.internalReview===true)
      if(internalReview&&(a.tasks.length!==1||a.tasks[0].workRole!=='investigation'||a.tasks[0].reportsFinal!==false
        ||a.peerRequestEventId!==undefined||a.dependencies?.length||a.reusableObjective!==undefined||check?.progressReassessment))
        fail('ROUTER_WORK_PLAN_INVALID')
      const reviewOf=a.tasks[0].internalReviewOf
      let internalReviewParent=selfCheckParent
      if(a.tasks.some(task=>task.internalReviewOf!==undefined)){
        if(!internalReview||check||!reviewOf?.taskId||!Array.isArray(reviewOf.taskVersion)||reviewOf.taskVersion.length!==3)fail('ROUTER_WORK_PLAN_INVALID')
        internalReviewParent=read('tasks',reviewOf.taskId,true)
        if(!selfCheckReviewCandidate(internalReviewParent)||selfScope(internalReviewParent)!==a.conversationId
          ||![internalReviewParent.requirementRevision,internalReviewParent.controlRevision,internalReviewParent.contextRevision??0]
            .every((part,i)=>part===reviewOf.taskVersion[i]))fail('DYNAMIC_TASK_REVISION_STALE')
      }
      const collaborative=a.tasks.some(task=>task.workRole!==undefined||task.reportsFinal!==undefined)
      const peer=a.peerRequestEventId===undefined?null:read('router_inbox',a.peerRequestEventId,true)
      let parent
      if(a.peerRequestEventId!==undefined){
        sourceOf(a);if(source.retracted)fail('ROUTER_SOURCE_STALE')
        parent=peer?.taskId&&read('tasks',peer.taskId,true)
        const request=peer?.taskEventId&&readEvent(peer.taskEventId)
        if(peer?.kind!=='task.peer.request'||peer.state!=='pending'||peer.peerAssignedTaskId||peer.conversationId!==a.conversationId
          ||!peerAvailable(parent)||!parent.metadata?.work||parent.metadata.work.sourceId!==source.sourceId
          ||parent.ownerActorId!==source.actorId||request?.request?.role!==a.tasks[0]?.workRole||a.tasks.length!==1
          ||a.tasks[0].reportsFinal!==undefined&&typeof a.tasks[0].reportsFinal!=='boolean'||a.dependencies?.length)fail('ROUTER_WORK_PEER_REQUEST_STALE')
      }else if(!selfCheckParent&&collaborative&&!internalReview&&(a.tasks.some(task=>!peerRoles.includes(task.workRole)||typeof task.reportsFinal!=='boolean')||a.tasks.filter(task=>task.reportsFinal).length!==1))fail('ROUTER_WORK_PLAN_INVALID')
      const workId=parent?.metadata.work.id??selfCheckParent?.metadata?.work?.id??collaborationKey(a.conversationId,source.sourceId,check?.taskId??a.operationId)
      if(selfCheckParent&&!selfCheckParent.metadata?.work?.id){
        selfCheckParent.metadata={...selfCheckParent.metadata,work:{id:workId,sourceId:source.sourceId,role:'general',reportsFinal:true,cooperative:true}}
        saveTask(selfCheckParent)
      }
      let previousReporter
      for (const input of a.tasks) {
        for(const id of input.sourceRefs??[]){if(id!==source.sourceId){const context=read('sources',id);if(context.channel==='internal')fail('ROUTER_SOURCE_FORBIDDEN');sourceOf({sourceId:id,messageVersion:context.version,conversationId:source.groupId})}}
        const handoff=input.handoff===undefined?undefined:normalizeRouterHandoff(input.handoff)
        if(handoff!==undefined){if(!standalone)sourceOf(a);if(source.retracted)fail('ROUTER_SOURCE_STALE')}
        const {workRole,reportsFinal,deliveryAt,deliveryAtEstimated,followUpAt,nextStep,internalReview,internalReviewOf,...taskInput}=input
        const work={id:workId,sourceId:source.sourceId,role:workRole??'general',reportsFinal:reportsFinal??!parent,cooperative:collaborative||!!parent||!!selfCheckParent}
        if((parent||selfCheckParent)&&work.reportsFinal){
          for(const previous of rows('tasks').filter(item=>item.metadata?.work?.id===workId&&item.metadata.work.reportsFinal===true)){
            if(taskScope(previous)!==taskScope(parent??selfCheckParent)||previous.ownerActorId!==(parent??selfCheckParent).ownerActorId)fail('ROUTER_WORK_PLAN_INVALID')
            if(previous.metadata.routerReuse)previousReporter=previous
            previous.metadata.work.reportsFinal=false
            saveTask(previous)
          }
        }
        const routerOwned=!standalone&&conversation.sharedSessionId===GLOBAL_ROUTER_SESSION
        const metadata={...taskInput.metadata,authorizationSourceId:source.sourceId}
        if(internalReview===true){
          metadata.internalReview=true
          if(internalReviewParent)metadata.internalReviewParent={taskId:internalReviewParent.taskId,goalKey:progressGoalKey(internalReviewParent),
            taskVersion:[internalReviewParent.requirementRevision,internalReviewParent.controlRevision,internalReviewParent.contextRevision??0]}
        }
        if(check?.progressReassessment)metadata.progressReassessment={taskId:selfCheckParent.taskId,investigationTaskId:input.taskId,
          taskVersion:[selfCheckParent.requirementRevision,selfCheckParent.controlRevision,selfCheckParent.contextRevision??0],
          leaseEpoch:selfCheckParent.leaseEpoch??0,goalKey:progressGoalKey(selfCheckParent),deadline:reassessmentDeadline}
        if(routerOwned){
          delete metadata.channelType;delete metadata.memoryGroupId
          metadata.routerOwned=true
        }
        const result=reduce('task.create',{...taskInput,metadata:{...metadata,work,...check?{selfCheckParent:{eventId:check.eventId,taskId:check.taskId,requirementRevision:check.expectedRequirementRevision,controlRevision:check.expectedControlRevision}}:{}},...handoff===undefined?{}:{request:handoff},groupId:standalone||routerOwned?undefined:source.groupId,ownerActorId:source.actorId,sourceRefs:[...new Set([...(input.sourceRefs ?? []),source.sourceId])],operationId:a.operationId},`${commandId}:${input.taskId}`)
        const task=result.result.task
        if(deliveryAt!==undefined||followUpAt!==undefined||nextStep!==undefined)externalProgress.setDelivery(task,a.conversationId,{deliveryAt,deliveryAtEstimated,followUpAt,nextStep})
        if(routerOwned)write('router_work_routes',{id:task.taskId,conversationId:conversation.id})
        task.arrangementRevision=1
        if(previousReporter&&work.reportsFinal)transferReuse(previousReporter,task)
        if(reuse?.record)task.metadata.routerReuse={...reuse.record,requirementRevision:task.requirementRevision,contextRevision:task.contextRevision??0}
        if(related)task.metadata.routerRelated={...related.record,requirementRevision:task.requirementRevision,contextRevision:task.contextRevision??0}
        if(input.milestone!==undefined)task.milestoneNotification=bindTaskMilestone(input.milestone,source,task.requirementRevision)
        if(handoff!==undefined)recordRouterHandoff(task,source,a.operationId,handoff)
        else sourceOnlyTask(task,source,input.quote,true)
        saveTask(task);if(!standalone)link(task,source,'create',input.quote);created.push(task)
      }
      let peerWake
      if(peer){
        peer.peerAssignedTaskId=created[0].taskId;write('router_inbox',peer)
        peerWake=reduce('task.peer.assigned',{taskId:parent.taskId,targetTaskId:created[0].taskId,requestId:peer.taskEventId},commandId).result.peerWake
      }
      const dependencies=[]
      for (const input of a.dependencies ?? []) {
        if(!created.some(task=>task.taskId===input.taskId))fail('ROUTER_PLAN_EXISTING_TARGET')
        const row=dependency(read('tasks',input.taskId),input,source,rows('dependencies'))
        write('dependencies',row);dependencies.push(row)
        if(row.lateCompletionEventId)enqueueInitialDependency(row)
      }
      return changed({tasks:created,dependencies,...related?{relatedWork:related.relatedWork}:{},...peerWake?{peerWake}:{}})
    })
    // Router selects the original work and whether the new source is a reference
    // or a handoff. Cross-conversation references never transfer reply authority.
    if(kind==='router.inbox-link')return operation(a,()=>{
      const conversation=conversationOf(a),source=sourceOf(a)
      const task=read('tasks',required(a.taskId),true),scope=taskScope(task),origin=read('sources',required(a.originalSourceId),true)
      const event=sourceMessageEvent(source)
      const closedByRouter=task?.status==='closed'&&task.closeKind==='not-pursuing'
      if(conversation.sharedSessionId!==GLOBAL_ROUTER_SESSION||scope===a.conversationId
        ||!task||!origin||!activeChannelSource(source,a.conversationId)||event?.state!=='pending'||event.sharedHold||event.deliveryHold
        ||!activeChannelSource(origin,scope)||origin.version!==a.originalMessageVersion||!task.sourceRefs?.includes(origin.sourceId)
        ||!sourceLinks.all(scope,origin.sourceId,origin.version).some(row=>JSON.parse(row.body).taskId===task.taskId)||origin.actorId!==a.verifiedOriginActorId||task.ownerActorId!==origin.actorId
        ||task.archivedAt||task.archiveRestoreHold||task.archiveRestore?.reviewRequired||task.control==='cancelled'&&!closedByRouter
        ||!['reference','supplement','reopen'].includes(a.relation))fail('ROUTER_INBOX_LINK_SCOPE')
      const existing=sourceLinks.all(a.conversationId,source.sourceId,source.version).map(row=>JSON.parse(row.body))
      const relation='inbox-'+a.relation
      if(existing.some(row=>row.taskId===task.taskId&&row.relation===relation))return changed({status:'already-linked',taskId:task.taskId})
      if(a.relation==='reference'){
        link(task,source,relation)
        return changed({status:'linked',taskId:task.taskId,taskStatus:task.status,requirementRevision:task.requirementRevision,controlRevision:task.controlRevision,contextRevision:task.contextRevision??0,drained:task.drained===true,
          ...task.drained&&task.completion?.result?.summary?{summary:evidenceText(task.completion.result.summary,1200)}:{}})
      }
      const reopening=a.relation==='reopen'
      const validState=reopening?closedByRouter||task.status==='completed'&&task.control==='active':task.status==='active'&&task.control==='active'
      if(!a.handoff||!validState||source.resources?.length
        ||reopening&&(!task.drained||task.recovering||blockers(task.taskId).operations.length)
        ||a.expectedRequirementRevision!==task.requirementRevision||a.expectedControlRevision!==task.controlRevision
        ||a.expectedContextRevision!==(task.contextRevision??0))fail('ROUTER_INBOX_SUPPLEMENT_STALE')
      const text=normalizeRouterHandoff(a.handoff)
      const result=reduce(reopening?'task.reopen':'task.supplement',{taskId:task.taskId,messageId:a.operationId,operationId:a.operationId,text,
        ...reopening?{sameGoal:true}:{},...a.hostLiveBinding?{liveBinding:a.hostLiveBinding}:{},expectedRequirementRevision:task.requirementRevision,expectedControlRevision:task.controlRevision,routerInputPolicy:ROUTER_HANDOFF_POLICY,
        currentInput:{id:a.operationId,text,sourceId:source.sourceId,messageVersion:source.version}},commandId,{routerScheduling:true})
      recordRouterHandoff(result.result.task,source,a.operationId,text)
      link(result.result.task,source,relation)
      saveTask(result.result.task)
      taskEvent({id:'task-changed:'+commandId,kind:'task.changed',taskId:task.taskId,operationId:a.operationId,sourceId:source.sourceId,messageVersion:source.version})
      return changed({status:reopening?'reopened':'supplemented',taskId:task.taskId})
    })
    if (kind === 'router.task-action') return operation(a,()=>{
      if(a.assessmentRef)assertAssessmentEffect(a.assessmentRef,a.conversationId,'continue',a.action.taskId)
      conversationOf(a);const task=read('tasks',a.action?.taskId)
      const source=sourceOf({...a,sourceId:a.sourceId??task.sourceRefs[0],messageVersion:a.messageVersion??read('sources',a.sourceId??task.sourceRefs[0]).version},true)
      if(taskScope(task)!==source.groupId)fail('ROUTER_CONVERSATION_SCOPE')
      if(!['task.supplement','task.resume','task.revise','task.reopen','task.control','task.arrange'].includes(a.kind))fail('ROUTER_TASK_ACTION_INVALID')
      let outcomeContinuation,continuationOutcome
      // The Router tool verifies admission before forwarding a structured note.
      if(a.continuation&&typeof a.continuation==='object'){
        const row=read('router_inbox',required(a.continuation.eventId),true)
        const event=row?.taskEventId&&readEvent(row.taskEventId)
        if(a.kind!=='task.reopen'||a.sameGoal!==true||a.inputSource!==false||a.handoff!==undefined||a.action.request!==undefined
          ||a.action.milestone!==undefined||!task.drained||task.recovering||task.control!=='active'||taskGoalDelivered(task)
          ||task.effectReconciliations?.some(effect=>effect.state==='prepared')
          ||row?.state!=='pending'||row.conversationId!==a.conversationId||row.taskId!==task.taskId||row.sharedHold||row.deliveryHold
          ||!['task.completed','task.blocked'].includes(event?.kind)||!outcomeBinding(task,event,a.conversationId))
          fail('ROUTER_OUTCOME_CONTINUATION_STALE')
        const origin=read('sources',outcomeOriginId(task),true)
        if(!origin||source.sourceId!==origin.sourceId||source.retracted||source.actorId!==task.ownerActorId)
          fail('ROUTER_OUTCOME_CONTINUATION_SCOPE')
        sourceOf(a)
        if(a.continuation.expectedContextRevision!==undefined&&a.continuation.expectedContextRevision!==(task.contextRevision??0))
          fail('DYNAMIC_TASK_REVISION_STALE')
        continuationOutcome=event
        outcomeContinuation=optionalContinuation(a.continuation.text,row.id)
        if(!outcomeContinuation)fail('ROUTER_OUTCOME_CONTINUATION_REQUIRED')
        if(event.kind==='task.completed'&&!isAchievedWorkOutcome(event))
          outcomeContinuation.reviewReturnStreak=reviewReturnStreak(task,event)+1
      }
      const sameWork=(a.action.milestone===undefined&&a.kind==='task.reopen'
        &&(a.sameGoal===true||a.handoff===undefined||a.handoff===task.request)
        &&['objective','title','requirements','request'].every(key=>a.action[key]===undefined||digest(a.action[key])===digest(task[key])))
        ||a.kind==='task.resume'&&a.action.humanRequestId===undefined||a.kind==='task.control'&&a.action.control==='active'
      const receipt=sameWork?continuationReceipt(a,task,{source,outcome:continuationOutcome}):null
      if(receipt?.prior)return receipt.prior
      if(a.action.expectedRequirementRevision!==task.requirementRevision || a.action.expectedControlRevision!==task.controlRevision)fail('DYNAMIC_TASK_REVISION_STALE')
      const milestoneOnly=a.action.milestone!==undefined&&!['objective','title','request','requirements'].some(key=>a.action[key]!==undefined&&digest(a.action[key])!==digest(task[key]))
      if(['task.revise','task.reopen'].includes(a.kind)&&task.status==='active'&&task.control==='active'&&!task.drained){
        if(!milestoneOnly){
          const quote=a.action.replaceActiveGoalQuote
          if(a.inputSource===false||typeof quote!=='string'||!quote.trim()||quote.length>1000||!source.text.includes(quote)||source.retracted||source.channel==='internal')fail('ROUTER_ACTIVE_GOAL_REPLACEMENT_REQUIRED')
          sourceOf(a)
        }
      }
      if(a.action.request!==undefined&&!['task.revise','task.reopen'].includes(a.kind))fail('TASK_CONTEXT_CLASSIFICATION_CONFLICT')
      if(a.sameGoal===true&&(a.kind!=='task.reopen'||['objective','title','requirements','request'].some(key=>a.action[key]!==undefined&&digest(a.action[key])!==digest(task[key]))))fail('ROUTER_SAME_GOAL_CONFLICT')
      if(a.action.milestone!==undefined&&(!['task.revise','task.reopen'].includes(a.kind)||!a.handoff||a.inputSource===false))fail('TASK_MILESTONE_INVALID')
      if(a.kind==='task.arrange'){
        if(a.inputSource===true){
          sourceOf(a)
          if(source.retracted)fail('ROUTER_SOURCE_STALE')
        }
        const result=arrange(task,a.action,source,a.operationId,commandId);sourceOnlyTask(result.result.task,source);saveTask(result.result.task);return result
      }
      // Host 派生值只在未命中业务回执后计算，避免跨代重试受当前任务或 actor 变化影响。
      const action={...a.action,sourceRefs:[...new Set([...(task.sourceRefs??[]),source.sourceId])],operationId:a.operationId,sameGoal:a.sameGoal}
      if(outcomeContinuation)action.routerContinuation=outcomeContinuation
      const handoff=a.handoff===undefined?undefined:normalizeRouterHandoff(a.handoff)
      if(handoff!==undefined){
        if(a.inputSource===false||!['task.supplement','task.resume','task.revise','task.reopen'].includes(a.kind))fail('ROUTER_HANDOFF_INVALID')
        sourceOf(a)
        if(source.retracted)fail('ROUTER_SOURCE_STALE')
      }
      if(handoff!==undefined&&a.kind==='task.supplement')action.routerInputPolicy=ROUTER_HANDOFF_POLICY
      if(['task.supplement','task.resume','task.revise','task.reopen'].includes(a.kind)) {
        const message=handoff??required(source.channel==='internal'?a.action.text??source.text:source.text)
        if(a.inputSource!==false||source.channel==='internal')action.currentInput={id:a.operationId,text:message,sourceId:source.sourceId,messageVersion:source.version}
        if(a.action.request!==undefined)action.request=required(a.action.request)
        if(handoff!==undefined&&!milestoneOnly&&a.sameGoal!==true&&['task.revise','task.reopen'].includes(a.kind))action.request=handoff
        if(['task.supplement','task.resume'].includes(a.kind)) {action.text=message;if(a.hostLiveBinding!==undefined)action.liveBinding=a.hostLiveBinding}
      }
      const result=a.kind==='task.resume'
        ?a.action.humanRequestId!==undefined?resume(task,action,source,a,commandId):reduce('task.control',{...action,control:'active'},commandId,{routerScheduling:true})
        :reduce(a.kind,action,commandId,{routerScheduling:true})
      if(a.action.milestone===null)delete result.result.task.milestoneNotification
      else if(a.action.milestone!==undefined)result.result.task.milestoneNotification=bindTaskMilestone(a.action.milestone,source,result.result.task.requirementRevision)
      if(milestoneOnly){
        const next=result.result.task
        next.metadata={...next.metadata,routerReplyScopeSince:task.metadata?.routerReplyScopeSince??task.requirementRevision}
      }
      if(outcomeContinuation){
        const task=result.result.task
        task.metadata={...task.metadata,routerOutcomeContinuation:{...outcomeContinuation,
          requirementRevision:task.requirementRevision,controlRevision:task.controlRevision,contextRevision:task.contextRevision??0}}
      }
      if(handoff!==undefined)recordRouterHandoff(result.result.task,source,a.operationId,handoff)
      else sourceOnlyTask(result.result.task,source,undefined,['task.revise','task.reopen'].includes(a.kind)&&a.sameGoal!==true)
      saveTask(result.result.task)
      if(a.kind==='task.supplement'&&task.inspection?.pending){Object.assign(result.result.task.inspection,{pending:false,resolvedAt:new Date().toISOString(),resolvedOperationId:a.operationId});saveTask(result.result.task)}
      link(result.result.task,source,a.kind,a.quote)
      if(a.kind==='task.supplement'){
        const reuseConversations=endChangedReuse(result.result.task)
        if(reuseConversations.length)result.result.reuseConversations=reuseConversations
      }
      taskEvent({id:`task-changed:${commandId}`,kind:'task.changed',taskId:task.taskId,operationId:a.operationId,sourceId:source.sourceId,messageVersion:source.version})
      return receipt?receipt.record(result):result
    })
    if(kind==='router.dependency-recheck.enqueue'){
      const proposal=dependencyRecheckProposal(a)
      if(a.digest!==hash(proposal))fail('ROUTER_DEPENDENCY_RECHECK_STALE')
      const {conversationId,taskId,edges}=proposal,source=read('sources',proposal.sourceId)
      const events=edges.map(({key,initialAssessment,...edge})=>enqueueDependencyReview(conversationId,source,taskId,edge,initialAssessment))
      return changed({eventIds:events.map(event=>event.id)})
    }
    if (kind === 'router.evaluate') return operation(a,()=>{
      conversationOf(a)
      const row=read('dependencies',a.dependencyId),task=read('tasks',row.taskId),prior=read('tasks',row.prerequisiteTaskId),source=sourceOf({sourceId:row.authorizationSourceId,messageVersion:row.authorizationSourceVersion,conversationId:a.conversationId},true)
      const event=readEvent(a.completionEventId)
      let historical=false,materialReview
      if(a.recheckEventId!==undefined){
        const review=read('router_inbox',a.recheckEventId,true),scope=review?.dependencyRecheck
        if(review?.kind!=='router.dependency-recheck'||review.state!=='pending'||review.sharedHold||review.deliveryHold||review.taskId!==task.taskId
          ||review.conversationId!==a.conversationId||scope?.dependencyId!==row.id||scope?.completionEventId!==event?.id)fail('ROUTER_DEPENDENCY_RECHECK_SCOPE')
        if(review.initialAssessment){
          if(initialReview(review).state!=='ready')fail('ROUTER_DEPENDENCY_RECHECK_STALE')
          historical=scope.historical===true
          materialReview=scope.materialReview
        }else{
          const {sourceId,messageVersion,...expected}=scope
          const current=dependencyRecheckEdge(row,dependencyRecheckTarget({conversationId:a.conversationId,taskId:review.taskId,sourceId,messageVersion}))
          if(!current||digest(current)!==digest(expected))fail('ROUTER_DEPENDENCY_RECHECK_STALE')
        }
      }else if(row.lateCompletionEventId===event?.id&&!row.evaluationId){
        const first=initialDependencyEdge(row)
        if(first&&inboxByEvent(a.conversationId,recheckKey(first.source,first.proof))?.state==='pending')fail('ROUTER_DEPENDENCY_RECHECK_SCOPE')
      }
      if(row.conversationId!==a.conversationId || !event || event.taskId!==prior.taskId || event.kind!=='task.completed' || event.requirementRevision!==row.prerequisiteRequirementRevision || row.prerequisiteRequirementRevision!==a.prerequisiteRequirementRevision || !historical&&prior.requirementRevision!==row.prerequisiteRequirementRevision
        || task.requirementRevision!==a.requirementRevision || row.requirementRevision!==task.requirementRevision || task.controlRevision!==a.controlRevision || row.controlRevision!==task.controlRevision || row.arrangementRevision!==a.arrangementRevision || (task.arrangementRevision ?? 1)!==a.arrangementRevision)fail('ROUTER_EVALUATION_STALE')
      if(prior.status!=='completed' || prior.control!=='active' || !prior.drained || task.status!=='active' || task.control!=='active' || taskHumanWait(prior) || taskHumanWait(task) || blockers(prior.taskId).operations.length || blockers(task.taskId).operations.length)fail('ROUTER_DEPENDENCY_BLOCKED')
      if(!['satisfied','continue','wait'].includes(a.decision) || !Array.isArray(a.evidence) || a.decision==='satisfied'&&!a.evidence.length)fail('ROUTER_EVIDENCE_REQUIRED')
      if(!historical&&(event.id!=='task-completed:'+prior.completion?.commandId
        ||event.controlRevision!==prior.completion?.controlRevision
        ||(event.contextRevision??0)!==(prior.completion?.contextRevision??0)
        ||digest(event.result)!==digest(prior.completion?.result)))
        fail('ROUTER_EVALUATION_STALE')
      if(a.decision==='satisfied'&&unfinishedDependencyResult(historical?event.result:prior.completion?.result))fail('ROUTER_DEPENDENCY_RESULT_INCOMPLETE')
      if(a.decision==='satisfied'){
        const refs=dependencyEvidenceRefs(historical?event.result:prior.completion?.result)
        if(materialReview)refs.push(materialReview.path)
        if(materialReview&&!a.evidence.includes(materialReview.path)||a.evidence.some(ref=>typeof ref!=='string'||!refs.includes(ref)))fail('ROUTER_EVIDENCE_REFERENCE_INVALID')
      }
      if(row.state==='satisfied')return changed({dependency:row,evaluation:read('completion_evaluations',row.evaluationId)})
      const id=`completion-evaluation:${hash([row.id,a.completionEventId,a.operationId])}`
      const evaluation={id,taskId:task.taskId,conversationId:a.conversationId,dependencyId:row.id,completionEventId:event.id,prerequisiteTaskId:prior.taskId,prerequisiteRequirementRevision:row.prerequisiteRequirementRevision,...historical?{historicalPrerequisite:{requirementRevision:prior.requirementRevision,controlRevision:prior.controlRevision}}:{},requirementRevision:task.requirementRevision,controlRevision:task.controlRevision,arrangementRevision:row.arrangementRevision,condition:row.condition,decision:a.decision,evidence:a.evidence,...materialReview?{materialReview}:{}}
      write('completion_evaluations',evaluation);row.evaluationId=id;row.state=a.decision==='satisfied'?'satisfied':'pending';write('dependencies',row)
      const inbox=a.recheckEventId===undefined?rows('router_inbox').find(item=>item.conversationId===a.conversationId&&item.taskEventId===event.id)
        :read('router_inbox',a.recheckEventId)
      if(inbox){inbox.evaluations=[...new Set([...(inbox.evaluations ?? []),id])];write('router_inbox',inbox)}
      if(a.decision==='satisfied'&&dependenciesReady(task))wake(task.taskId,'dependency.satisfied',{dependencyId:row.id,evaluationId:id},`wake:dependency:${row.id}:${row.arrangementRevision}`)
      return changed({dependency:row,evaluation,task})
    })
    if(kind==='router.held-review.record'){
      const conversation=conversationOf(a),row=read('router_inbox',required(a.eventId),true)
      if(!row||row.conversationId!==conversation.id||row.sourceId!==a.sourceId||row.messageVersion!==a.messageVersion
        ||reviewHoldId(row)!==a.handoffId||!heldSource(row))fail('ROUTER_HELD_REVIEW_STALE')
      if(a.reviewCount!==(row.heldReviews?.length??0))fail('ROUTER_HELD_REVIEW_STALE')
      const evidence=heldEvidence(row)
      if(a.decision==='processed'){
        if(typeof a.coverage!=='string'||!a.coverage.trim()||a.coverage.length>1000)fail('ROUTER_HELD_REVIEW_COVERAGE_REQUIRED')
        if(a.evidenceHash!==hash(evidence))fail('ROUTER_HELD_REVIEW_STALE')
        const task=evidence.tasks.find(task=>task.taskId===a.evidenceId&&task.eligible)
        const reply=evidence.replies.find(reply=>reply.notificationId===a.evidenceId&&reply.eligible)
        if(!task&&!reply)fail('ROUTER_HELD_REVIEW_EVIDENCE_REQUIRED')
        row.state='consumed';row.processedGeneration=conversation.generation;row.processedCursor=++conversation.cursor
        write('conversations',conversation)
      }else if(a.decision==='continue'){
        if(a.noEffect!==true||!mayReleaseHold(row)||evidence.tasks.length||evidence.replies.length)fail('ROUTER_HELD_REVIEW_EFFECT_UNKNOWN')
        if(row.deliveryHold)delete row.deliveryHold
        else if(row.sharedHold){
          if(typeof a.noEffectPacketId!=='string'||!a.noEffectPacketId||row.sharedHold.packetId&&row.sharedHold.packetId!==a.noEffectPacketId)fail('ROUTER_HELD_REVIEW_EFFECT_UNKNOWN')
          row.reviewedPacketIds=[...new Set([...(row.reviewedPacketIds??[]),a.noEffectPacketId])]
          delete row.sharedHold
        }
      }else if(!['defer','no-decision'].includes(a.decision))fail('ROUTER_ARGUMENT_INVALID')
      const review={handoffId:a.handoffId,generation:a.generation,decision:a.decision,...a.decision==='processed'?{evidenceId:a.evidenceId,coverage:a.coverage.trim()}:{},recordedAt:new Date().toISOString()}
      ;(row.heldReviews??=[]).push(review)
      write('router_inbox',row);return changed({review})
    }
    if(kind==='router.settle')return operation(a,()=>{
      const conversation=conversationOf(a)
      if(!Array.isArray(a.eventIds)||!a.eventIds.length)fail('ROUTER_EVENTS_REQUIRED')
      if(a.followUpEventId!==undefined){
        const admitted=read('router_inbox',a.followUpEventId,true)
        if(a.eventIds.length!==1||a.eventIds[0]!==a.followUpEventId||admitted?.kind!=='router.follow-up'
          ||admitted.conversationId!==conversation.id||a.inspectionReviews?.length||a.noTaskDispositions?.length)fail('ROUTER_FOLLOW_UP_BATCH_SCOPE')
      }
      if(a.recheckEventId!==undefined&&(a.eventIds.length!==1||a.eventIds[0]!==a.recheckEventId
        ||a.inspectionReviews?.length||a.noTaskDispositions?.length))fail('ROUTER_DEPENDENCY_RECHECK_SCOPE')
      const sharedOutcomes=new Map()
      if(a.sharedOutcomes!==undefined){
        if(!Array.isArray(a.sharedOutcomes)||a.sharedOutcomes.length>30)fail('ROUTER_REUSE_PROJECTION_INVALID')
        for(const item of a.sharedOutcomes){
          if(typeof item?.eventId!=='string'||sharedOutcomes.has(item.eventId)||!a.eventIds.includes(item.eventId)
            ||!Array.isArray(item.replies)||item.replies.length>30
            ||item.skipAudienceIds!==undefined&&(!Array.isArray(item.skipAudienceIds)||item.skipAudienceIds.length>30
              ||item.skipAudienceIds.some(id=>typeof id!=='string')||new Set(item.skipAudienceIds).size!==item.skipAudienceIds.length)
            ||item.replyOriginal!==undefined&&typeof item.replyOriginal!=='boolean'
            ||item.replies.some(reply=>typeof reply?.audienceId!=='string'||typeof reply.text!=='string'||!reply.text.trim()||reply.text.length>1200)
            ||new Set(item.replies.map(reply=>reply.audienceId)).size!==item.replies.length
            ||item.replies.some(reply=>item.skipAudienceIds?.includes(reply.audienceId)))fail('ROUTER_ARGUMENT_INVALID')
          sharedOutcomes.set(item.eventId,item)
        }
      }
      if(a.noReplyOutcomeEventIds!==undefined&&(!Array.isArray(a.noReplyOutcomeEventIds)||a.noReplyOutcomeEventIds.some(id=>!a.eventIds.includes(id)||!read('router_inbox',id,true)?.trackOutcome)))fail('ROUTER_EVENT_SCOPE')
      const followUpDecisions=new Map()
      if(a.followUpDecisions!==undefined){
        if(!Array.isArray(a.followUpDecisions)||a.followUpDecisions.length>30)fail('ROUTER_FOLLOW_UP_DISPOSITION_INVALID')
        for(const item of a.followUpDecisions){
          const row=typeof item?.eventId==='string'&&read('router_inbox',item.eventId,true)
          if(!row||row.conversationId!==conversation.id||!a.eventIds.includes(row.id)||!dueFollowUpRoot(row)
            ||followUpDecisions.has(row.id)||!['waiting','unresolved'].includes(item.decision)
            ||typeof item.reason!=='string'||!item.reason.trim()||item.reason.length>1000)fail('ROUTER_FOLLOW_UP_DISPOSITION_INVALID')
          followUpDecisions.set(row.id,{decision:item.decision,reason:item.reason.trim()})
        }
      }
      const peerDecisions=new Map(),peerDecisionTaskIds=new Set()
      if(a.peerRequestDecisions!==undefined){
        if(!Array.isArray(a.peerRequestDecisions)||a.peerRequestDecisions.length>30)fail('ROUTER_PEER_DECISION_INVALID')
        for(const decision of a.peerRequestDecisions){
          const row=decision?.eventId&&read('router_inbox',decision.eventId,true)
          const valid=decision?.kind==='reuse'?typeof decision.peerTaskId==='string'&&!!decision.peerTaskId
            :decision?.kind==='decline'&&decision.peerTaskId===undefined
          if(!valid||row?.kind!=='task.peer.request'||row.conversationId!==a.conversationId||!a.eventIds.includes(row.id)
            ||peerDecisions.has(row.id)||typeof decision.reason!=='string'||!decision.reason.trim()||decision.reason.length>2000)
            fail('ROUTER_PEER_DECISION_INVALID')
          peerDecisions.set(row.id,{kind:decision.kind,reason:decision.reason.trim(),...decision.peerTaskId?{peerTaskId:decision.peerTaskId}:{}})
        }
      }
      const reuseConversations=new Set(),pendingTaskOutcomes=[]
      for(const eventId of new Set(a.eventIds)){
        const row=rows('router_inbox').find(item=>item.conversationId===a.conversationId&&(item.id===eventId||item.eventId===eventId))
        if(!row)fail('ROUTER_EVENT_SCOPE')
        if((row.kind==='router.dependency-recheck'||a.recheckEventId!==undefined)&&!(row.kind==='router.dependency-recheck'&&a.recheckEventId===row.id))fail('ROUTER_DEPENDENCY_RECHECK_SCOPE')
        if(row.kind==='router.dependency-recheck'&&row.state==='pending'&&!row.evaluations?.length){
          if(row.initialAssessment){
            if(initialReview(row).state!=='stale')fail('ROUTER_DEPENDENCY_RECHECK_DECISION_REQUIRED')
            row.dependencyDisposition='superseded'
          }else if(read('dependencies',row.dependencyRecheck.dependencyId,true)?.state==='pending')fail('ROUTER_DEPENDENCY_RECHECK_DECISION_REQUIRED')
        }
        if((row.kind==='router.intake-evidence'||a.intakeEvidenceOnly===true)
          &&!(row.kind==='router.intake-evidence'&&a.intakeEvidenceOnly===true&&a.eventIds.length===1))fail('ROUTER_INTAKE_EVIDENCE_SCOPE')
        if(row.kind==='operator.message'){if(a.webOnly!==true||row.operator?.destination!=='web'||!row.operatorReply)fail('ROUTER_OPERATOR_REPLY_REQUIRED')}else if(a.webOnly===true)fail('ROUTER_OPERATOR_BATCH_MIXED')
        const peerDecision=peerDecisions.get(row.id)
        if(row.state==='consumed'){
          const submittedFollowUp=followUpDecisions.get(row.id)
          if(submittedFollowUp&&digest(row.followUpDisposition??null)!==digest(submittedFollowUp))fail('ROUTER_FOLLOW_UP_DISPOSITION_STALE')
          if(peerDecision&&digest(row.peerRequestDecision??null)!==digest(peerDecision))fail('ROUTER_PEER_DECISION_CONFLICT')
          continue
        }
        if(row.deliveryHold||row.sharedHold)fail('ROUTER_EVENT_DELIVERY_HELD')
        const dueRoot=dueFollowUpRoot(row)
        if(dueRoot){
          const disposition=settleDueFollowUp(row,dueRoot,followUpDecisions.get(row.id))
          if(disposition.decision==='disposition-required'){
            pendingTaskOutcomes.push({eventId:row.id,taskId:dueRoot.taskId,reason:disposition.reason})
            continue
          }
          row.followUpDisposition=disposition
        }
        const event=row.taskEventId?readEvent(row.taskEventId):null
        const workDisposition=workRoundDisposition(row,event)
        if(workDisposition?.kind==='required'){
          pendingTaskOutcomes.push({eventId:row.id,taskId:row.taskId,reason:'ROUTER_TASK_LIFECYCLE_DISPOSITION_REQUIRED'})
          continue
        }
        if(workDisposition)row.workDisposition=workDisposition
        if(row.kind==='task.peer.request'){
          if(row.peerAssignedTaskId){
            if(peerDecision)fail('ROUTER_PEER_DECISION_CONFLICT')
          }else{
            const requester=read('tasks',row.taskId,true)
            const source=event?.request?.sourceId&&read('sources',event.request.sourceId,true)
            const current=peerAvailable(requester)&&taskScope(requester)===a.conversationId
              &&requester.requirementRevision===event?.requirementRevision&&requester.controlRevision===event?.controlRevision
              &&source?.actorId===requester.ownerActorId&&requester.metadata?.work?.sourceId===source?.sourceId
              &&source?.version===event?.request?.messageVersion&&source&&!source.retracted&&!source.authorizationRevoked
            if(current){
              if(!peerDecision)fail('ROUTER_PEER_DECISION_REQUIRED')
              if(peerDecision.kind==='reuse'){
                const target=read('tasks',peerDecision.peerTaskId,true)
                if(!sameCollaboration(requester,target)||!peerAvailable(target))fail('ROUTER_PEER_DECISION_TARGET_STALE')
              }
              row.peerRequestDecision=peerDecision
              wake(requester.taskId,'task.peer.decision',{...peerDecision,requestId:event.request.requestId,
                eventId:row.id,targetRequirementRevision:requester.requirementRevision,targetControlRevision:requester.controlRevision},
              'peer-decision:'+row.taskEventId)
              peerDecisionTaskIds.add(requester.taskId)
            }else if(peerDecision)fail('ROUTER_PEER_DECISION_STALE')
          }
        }
        if(row.selfCheck?.historicalReview)settleHistoricalReview(row)
        if(row.kind==='router.self-check'&&row.selfCheckPageWork){
          // Fetching or paging past a delegated item does not prove the
          // background review finished. Only record the successful receipt.
          if(!row.selfCheck.historicalReview)recordRoutineReview(row,row.selfCheckPageWork)
          delete row.selfCheckPageWork
        }
        if(row.kind==='router.self-check.completed'&&!row.selfCheck.historicalReview&&row.lookupResult?.state==='completed'){
          const lookup=read('router_actions',row.lookupResult.lookupId,true)?.result?.lookup
          if(lookup?.reviewOccurrenceAt)recordRoutineReview(row,lookup.reviewEvidence,lookup.reviewOccurrenceAt)
        }
        archiveInternalReview(internalReassessment(row)??internalReviewTask(row),row)
        if(row.trackOutcome===true){
          const choice=sharedOutcomes.get(eventId)??sharedOutcomes.get(row.id)
          row.outcomeDisposition=outcomeDisposition(row,event)
          const applied=assessedOperation(row)
          if(applied)row.outcomeDisposition={kind:'router-continued',operationId:applied}
          if(a.noReplyOutcomeEventIds?.includes(row.id)&&row.outcomeDisposition.kind==='not-reported')row.outcomeDisposition={kind:'router-chose-no-reply'}
          const queued=queueReuseOutcomes(row,event,choice)
          if(choice?.replyOriginal===false&&row.outcomeDisposition.kind==='not-reported'&&currentReuseAudiences(read('tasks',row.taskId,true)).length)
            row.outcomeDisposition={kind:'router-chose-no-reply'}
          for(const id of queued)reuseConversations.add(id)
        }else if(sharedOutcomes.has(eventId))fail('ROUTER_REUSE_PROJECTION_INVALID')
        if(event?.kind==='task.inspection'&&event.reason==='wait-overdue'){
          const task=read('tasks',row.taskId),inspection=task.inspection
          const reviews=(a.inspectionReviews??[]).filter(review=>review.taskId===task.taskId&&review.inspectionKey===event.inspectionKey)
          const current=inspection?.key===event.inspectionKey&&inspection.pending&&inspectionIsCurrent(task)
            &&task.status==='active'&&task.control==='active'&&task.drained&&inspection.waitIdentity===taskWaitIdentity(task)
          if(reviews.length>1)fail('ROUTER_INSPECTION_REVIEW_INVALID')
          if(!current){if(reviews.length)fail('ROUTER_INSPECTION_REVIEW_STALE');row.inspectionDisposition='state-changed'}
          else{
            const review=reviews[0],at=new Date().toISOString()
            if(!review)fail('ROUTER_INSPECTION_REVIEW_REQUIRED')
            if(review.expectedRequirementRevision!==task.requirementRevision||review.expectedControlRevision!==task.controlRevision||review.expectedContextRevision!==(task.contextRevision??0))fail('ROUTER_INSPECTION_REVIEW_STALE')
            if(!['wait','investigate','continue','notify'].includes(review.decision)||typeof review.reason!=='string'||!review.reason.trim()||review.reason.length>2000||!Number.isFinite(Date.parse(review.nextCheckAt))||Date.parse(review.nextCheckAt)<Date.parse(at)+MIN_WAIT_RECHECK_MS)fail('ROUTER_INSPECTION_REVIEW_INVALID')
            inspection.pending=false;inspection.nextCheckAt=new Date(review.nextCheckAt).toISOString()
            inspection.review={decision:review.decision,reason:review.reason.trim(),at,nextCheckAt:inspection.nextCheckAt,operationId:a.operationId,generation:a.generation}
            saveTask(task);row.inspectionDisposition=inspection.review
          }
        }
        // A frozen first reply is feedback, not proof of task arrangement or
        // authority. Require an explicit source-grounded no-task decision when
        // an acknowledged source has no durable task action. Never infer intent
        // by matching reply text, or automatically create work from triage.
        if(row.sourceId && (row.triageReplyId || row.directRouter) && !read('reuse_audiences',audienceId(read('sources',row.sourceId)),true) && !rows('source_links').some(link=>link.conversationId===a.conversationId&&link.sourceId===row.sourceId&&link.messageVersion===row.messageVersion)) {
          const decisions=a.noTaskDispositions
          const matches=Array.isArray(decisions)?decisions.filter(item=>item.eventId===row.id):[]
          if(matches.length!==1)fail('ROUTER_SOURCE_DISPOSITION_REQUIRED')
          const decision=matches[0], original=read('sources',row.sourceId)
          if(decision.sourceQuote!==original.text || !['handled-inline','clarification','not-assigned',...(row.directRouter?['context-only','async-query','async-materials']:[])].includes(decision.outcome) || typeof decision.reason!=='string' || !decision.reason.trim())fail('ROUTER_SOURCE_DISPOSITION_INVALID')
          if(decision.outcome==='clarification' && (!Array.isArray(decision.missingInformation)||!decision.missingInformation.length||decision.missingInformation.some(value=>typeof value!=='string'||!value.trim())))fail('ROUTER_CLARIFICATION_INFORMATION_REQUIRED')
          if(row.directRouter&&decision.outcome==='handled-inline'&&!row.deliveryConfirmation&&!rows('notifications').some(notice=>(notice.kind==='router-reply'||notice.kind==='status'&&notice.payload?.taskDelivery?.reportedFiles&&!notice.payload?.artifact)&&notice.payload?.replyPurpose!=='acknowledgement'&&notice.payload?.conversationId===a.conversationId&&notice.payload.sourceId===row.sourceId&&notice.payload.sourceVersion===row.messageVersion&&notice.state!=='failed'
            ||notice.kind==='cross-channel-reply'&&notice.payload.crossChannelRequest?.eventId===row.id&&notice.state!=='failed'))fail('ROUTER_DIRECT_REPLY_REQUIRED')
          if(decision.outcome==='async-materials'){
            const job=typeof decision.fetchId==='string'?read('router_actions',decision.fetchId,true)?.result?.materials:null
            if(!job||job.conversationId!==a.conversationId||job.requestSourceId!==row.sourceId||job.requestMessageVersion!==row.messageVersion)fail('ROUTER_MATERIAL_RECEIPT_REQUIRED')
          }
          if(decision.outcome==='async-query'){
            const lookup=typeof decision.lookupId==='string'?read('router_actions',decision.lookupId,true)?.result?.lookup:null
            if(!lookup||lookup.conversationId!==a.conversationId||lookup.sourceId!==row.sourceId||lookup.messageVersion!==row.messageVersion)fail('ROUTER_LOOKUP_RECEIPT_REQUIRED')
          }
          if(decision.outcome==='clarification') {
            const notification=typeof decision.notificationId==='string'?read('notifications',decision.notificationId,true):null
            if(notification?.kind!=='router-reply'||notification.payload?.conversationId!==a.conversationId||notification.payload.sourceId!==row.sourceId||notification.payload.sourceVersion!==row.messageVersion||notification.state==='failed')fail('ROUTER_CLARIFICATION_RECEIPT_REQUIRED')
          }
          row.noTaskDisposition=decision
        }
        if(row.kind==='router.intake-evidence')row.intakeDisposition=availableIntakeEvidence(row)?'seen-as-evidence':'unavailable'
        row.state='consumed';row.operationId=a.operationId;row.processedGeneration=conversation.generation;row.processedCursor=++conversation.cursor;write('router_inbox',row)
        if(event?.kind==='task.completed'&&!unfinishedDependencyResult(event.result))
          for(const edge of dependentEdges(event.taskId))
            if(isAchievedWorkOutcome(event)||edge.lateCompletionEventId===event.id)enqueueInitialDependency(edge,row.id)
      }
      if(conversation.timeoutContinuation?.eventIds.every(id=>read('router_inbox',id,true)?.state==='consumed'))delete conversation.timeoutContinuation
      write('conversations',conversation);return changed({conversation,...pendingTaskOutcomes.length?{pendingTaskOutcomes}:{},
        ...reuseConversations.size?{reuseConversations:[...reuseConversations]}:{},...peerDecisionTaskIds.size?{peerDecisionTaskIds:[...peerDecisionTaskIds]}:{}})
    })
    if(kind==='router.handoff.recover'){
      const row=conversationOf(a)
      if(a.sessionId!==row.activeSessionId||a.generation!==row.generation)fail('ROUTER_GENERATION_STALE')
      const pending=pendingInbox(row.id,true)
      if(!pending.length)fail('ROUTER_EVENTS_REQUIRED')
      const isolatedReply=a.reason==='ROUTER_CONTINUATION_REPLY_UNRESOLVED'
      const blocking=a.reason==='ROUTER_BATCH_NO_PROGRESS'||isolatedReply
      const prior=rows('router_rotations').find(rotation=>rotation.candidateSessionId===row.activeSessionId&&rotation.recovery&&rotation.cutoff===row.cursor)
      if(prior&&!blocking)fail('ROUTER_RECOVERY_OWNER_UNAVAILABLE')
      const scope=a.unknownEventIds===undefined?pending:(()=>{
        if(!Array.isArray(a.unknownEventIds)||a.unknownEventIds.length>30||new Set(a.unknownEventIds).size!==a.unknownEventIds.length)fail('ROUTER_ARGUMENT_INVALID')
        return a.unknownEventIds.map(id=>{const event=read('router_inbox',required(id),true);if(!event||event.conversationId!==row.id)fail('ROUTER_EVENT_SCOPE');return event})
      })()
      if(blocking){
        const ids=new Set(scope.map(event=>event.id))
        if(isolatedReply){
          if(!Array.isArray(a.knownEventIds)||a.knownEventIds.length>30||new Set(a.knownEventIds).size!==a.knownEventIds.length
            ||a.knownEventIds.some(id=>read('router_inbox',required(id),true)?.conversationId!==row.id)
            ||scope.some(event=>event.kind!=='source.message'||!a.knownEventIds.includes(event.id)))fail('ROUTER_RESUME_BATCH_STALE')
          for(const id of a.knownEventIds)ids.add(id)
        }
        if(!a.unknownEventIds?.length||scope.some(event=>event.state!=='pending'||event.deliveryHold)||independentSource(pending,ids)?.id!==a.freshEventId||!a.freshEventId)fail('ROUTER_RESUME_BATCH_STALE')
        for(const event of scope)write('router_inbox',{...event,deliveryHold:{handoffId:a.handoffId,reason:a.reason}})
      }
      // Earlier recovery rows retain their original restrictions. A new message
      // outside the frozen checkpoint is not evidence of an old unknown effect.
      if(a.unknownTaskIds!==undefined&&!Array.isArray(a.unknownTaskIds)||a.unknownSourceIds!==undefined&&!Array.isArray(a.unknownSourceIds))fail('ROUTER_ARGUMENT_INVALID')
      const taskIds=[...new Set([...scope.map(event=>event.taskId??event.taskEvent?.taskId).filter(Boolean),...(a.unknownTaskIds??[])])]
      if(taskIds.length>100||taskIds.some(id=>typeof id!=='string'))fail('ROUTER_ARGUMENT_INVALID')
      const tasks=taskIds.map(id=>read('tasks',id,true)).filter(task=>taskScope(task)===row.id)
      const sources=[...scope.map(event=>event.sourceId).filter(Boolean),...tasks.flatMap(task=>task.sourceRefs??[]),...(a.unknownSourceIds??[])]
      if(sources.length>500||sources.some(id=>typeof id!=='string'))fail('ROUTER_ARGUMENT_INVALID')
      const recovery={oldSessionId:row.activeSessionId,reason:required(a.reason),unknownSourceIds:[...new Set(sources)],unknownTaskIds:tasks.map(task=>task.taskId)}
      const rotation={id:required(a.handoffId),conversationId:row.id,oldGeneration:row.generation,oldSessionId:row.activeSessionId,cutoff:row.cursor,requiredSourceIds:recovery.unknownSourceIds,state:'summarized',recovery,handoff:{recovery}}
      row.phase='handoff';row.rotationId=rotation.id;write('router_rotations',rotation);write('conversations',row);return changed({conversation:row,rotation})
    }
    if(kind==='router.handoff.begin'){
      const row=conversationOf(a)
      if(row.cursor<=row.lastHandoffCursor || rows('router_inbox').some(item=>item.conversationId===row.id&&item.state==='pending'))fail('ROUTER_NOT_IDLE')
      const rotation={id:required(a.handoffId),conversationId:row.id,oldGeneration:row.generation,oldSessionId:row.activeSessionId,cutoff:row.cursor,requiredSourceIds:[...new Set(rows('router_inbox').filter(item=>item.conversationId===row.id&&item.state==='consumed'&&item.processedCursor>row.lastHandoffCursor&&item.processedCursor<=row.cursor&&item.sourceId).map(item=>item.sourceId))],state:'handoff'}
      row.phase='handoff';row.rotationId=rotation.id;write('router_rotations',rotation);write('conversations',row);return changed({conversation:row,rotation})
    }
    if(kind==='router.handoff.ready'||kind==='router.candidate.commit'||kind==='router.publish'||kind==='router.handoff.abort'){
      const row=conversationOf(a,false),rotation=read('router_rotations',required(a.handoffId))
      if(row.rotationId!==rotation.id||rotation.oldGeneration!==row.generation||rotation.oldSessionId!==row.activeSessionId||rotation.cutoff!==row.cursor)fail('ROUTER_ROTATION_STALE')
      if(kind==='router.handoff.ready'){
        if(rotation.state!=='handoff')fail('ROUTER_ROTATION_STALE')
        rotation.handoff=a.handoff;rotation.oldCommit=a.commitProof;rotation.state='summarized'
      }else if(kind==='router.candidate.commit'){
        if(rotation.state!=='summarized'||!a.commitProof?.sessionId||!a.commitProof?.commitId)fail('ROUTER_CANDIDATE_PROOF_REQUIRED')
        rotation.candidateSessionId=required(a.sessionId);if(a.commitProof.sessionId!==a.sessionId)fail('ROUTER_CANDIDATE_PROOF_REQUIRED');rotation.candidateCommit=a.commitProof;rotation.state='candidate-committed'
      }else if(kind==='router.publish'){
        if(rotation.state!=='candidate-committed')fail('ROUTER_CANDIDATE_PROOF_REQUIRED')
        row.activeSessionId=rotation.candidateSessionId;row.generation++;row.phase='active';row.holderVersion++;row.lastHandoffCursor=rotation.cutoff;delete row.rotationId;delete row.timeoutContinuation;rotation.state='published'
      }else{if(rotation.state!=='handoff')fail('ROUTER_ROTATION_STALE');if(a.safeToResume!==true)fail('ROUTER_RECOVERY_PROOF_REQUIRED');row.phase='active';delete row.rotationId;rotation.state='aborted';rotation.error=a.error}
      write('router_rotations',rotation);write('conversations',row);return changed({conversation:row,rotation})
    }
  }
  function availableIntakeEvidence(event){
    if(event?.kind!=='router.intake-evidence'||event.state!=='pending'||event.deliveryHold||event.sharedHold)return null
    const ref=event.intakeEvidence
    const accepted=db.prepare("SELECT 1 FROM dynamic_sources WHERE json_extract(body,'$.groupId')=? AND json_extract(body,'$.messageId')=? LIMIT 1")
      .get(event.conversationId,ref.nativeId)
    if(accepted)return null
    const receipt=db.prepare(`SELECT body FROM dynamic_channel_ingress AS r
      WHERE r.scope=? AND r.event_key=? AND r.native_id=? AND r.occurred_at=? AND r.state='deferred'
      AND NOT EXISTS (SELECT 1 FROM dynamic_channel_ingress AS sibling WHERE sibling.scope=r.scope AND sibling.native_id=r.native_id
       AND (json_type(sibling.body,'$.quote') IS NOT NULL OR json_type(sibling.body,'$.recall') IS NOT NULL))`)
      .get(ref.receiptScope,ref.eventKey,ref.nativeId,ref.occurredAt)
    const payload=receipt&&JSON.parse(receipt.body)
    if(!payload?.actorVerified||typeof payload.text!=='string'||!payload.text.trim())return null
    return {untrustedText:payload.text.replace(/[\p{Cc}\p{Cf}]/gu,' ').slice(0,2000),truncated:payload.text.length>2000}
  }
  function query(q) {
    if(q.kind==='router.intake-evidence.read'){
      const event=read('router_inbox',required(q.eventId),true)
      return event?.conversationId===q.conversationId?availableIntakeEvidence(event):null
    }
    if(q.kind.startsWith('router.external-progress.'))return externalProgress.query(q)
    if(q.kind==='router.follow-up.wake'){
      const key='follow-up:'+hash([q.scheduleId,q.occurrenceAt])
      return read('router_inbox','router-event:'+hash([q.conversationId,key]),true)??null
    }
    if(q.kind==='router.follow-up.valid'){
      const event=read('router_inbox',q.eventId,true)
      return event?.kind==='router.follow-up'&&event.conversationId===q.conversationId&&event.state==='pending'&&!!validFollowUp(event.wake,event.conversationId)
    }
    if(q.kind==='router.follow-up.anchor'){
      const candidates=db.prepare("SELECT body FROM dynamic_sources WHERE json_extract(body,'$.groupId')=? AND json_extract(body,'$.actorId')=? AND json_extract(body,'$.channel')='im' ORDER BY json_extract(body,'$.timestamp') DESC,id DESC").iterate(q.conversationId,q.actorId)
      for(const candidate of candidates){
        const row=JSON.parse(candidate.body)
        if(followUpSource(row.sourceId,row.version,q.conversationId,q.actorId))return {sourceId:row.sourceId,version:row.version}
      }
      return null
    }
    if(q.kind==='router.compacted-work'){
      const scope=required(q.conversationId),ids=new Set(),items=[]
      let bytes=2
      // Resolve only trusted associations of the already admitted input. No list
      // scan, search, or raw event, message, evidence or receipt body.
      if(!Array.isArray(q.eventIds)||q.eventIds.length>30)fail('ROUTER_ARGUMENT_INVALID')
      for(const id of q.eventIds){
        const row=read('router_inbox',id,true)
        if(row?.conversationId!==scope||row.state!=='pending')continue
        if(row.taskId)ids.add(row.taskId)
        if(row.schedule?.targetTaskId)ids.add(row.schedule.targetTaskId)
        // Include only a preview of the task IDs in this already-admitted check.
        if(row.kind==='router.self-check')for(const taskId of row.selfCheck.taskIds.slice(0,5))ids.add(taskId)
        if(!row.sourceId)continue
        const source=read('sources',row.sourceId,true)
        if(!activeChannelSource(source,scope)||source.version!==row.messageVersion)continue
        for(const {taskId} of compactedSourceLinks.iterate(scope,source.sourceId,source.version))ids.add(taskId)
      }
      for(const id of [...ids].slice(0,24)){
        const task=read('tasks',id,true)
        if(!task||taskScope(task)!==scope||taskIsClosed(task)||task.status==='delivered'||task.completion?.goalDeliveredAt||task.completion?.internalSettledAt
          ||task.archivedAt||task.archiveRestoreHold||task.archiveRestore?.reviewRequired)continue
        const follow=externalProgress.followUp(task,scope),step=follow?.nextStep
        const item={taskId:task.taskId,objective:evidenceText(task.objective||task.title||task.request,120),status:task.status,control:task.control,
          ...step?{nextStep:evidenceText(step.action,120),owner:evidenceText(step.owner,60),expectedAt:step.expectedAt}:{},
          nextCheckAt:task.inspection?.nextCheckAt??follow?.nextAt??null,
          ...(task.completion?.commandId&&task.completion.requirementRevision===task.requirementRevision?{completionRef:task.completion.commandId}:{})}
        const size=Buffer.byteLength(JSON.stringify(item))+1
        if(bytes+size>2048)break
        items.push(item);bytes+=size
        if(items.length===5)break
      }
      return items
    }
    if(q.kind==='router.arrangement-history')return queryArrangementHistory(db,q)
    if(q.kind==='router.task-index')return queryTaskIndex(db,q,{dependenciesReady,...q.includeNextStep===true?{
      nextStepFor:taskId=>externalProgress.query({kind:'router.external-progress.timing',conversationId:q.conversationId,taskId}).nextStep,
    }:{}})
    if(q.kind==='router.lookup.history'){
      const conversationId=required(q.conversationId),limit=bounded(q.limit,20),offset=q.offset??0
      if(!Number.isSafeInteger(offset)||offset<0)fail('ROUTER_CONTEXT_PAGE_INVALID')
      const args=[conversationId]
      const exact=q.sourceId===undefined?'':"AND s.id=?"
      if(exact)args.push(required(q.sourceId))
      const rows=db.prepare(`SELECT action.body FROM dynamic_router_actions action
        JOIN dynamic_sources s ON s.id=json_extract(action.body,'$.result.lookup.sourceId')
        WHERE json_extract(action.body,'$.conversationId')=?
          AND json_extract(action.body,'$.result.lookup.state')='completed' AND json_type(action.body,'$.result.lookup.sourceId')='text'
          AND json_extract(s.body,'$.groupId')=json_extract(action.body,'$.conversationId')
          AND json_extract(s.body,'$.version')=json_extract(action.body,'$.result.lookup.messageVersion')
          AND coalesce(json_extract(s.body,'$.channel'),'')!='internal'
          AND coalesce(json_extract(s.body,'$.retracted'),0)=0 AND coalesce(json_extract(s.body,'$.authorizationRevoked'),0)=0
          AND coalesce(json_extract(s.body,'$.triageHold'),0)=0 AND coalesce(json_extract(s.body,'$.archiveRestoreHold'),0)=0
          AND NOT EXISTS(SELECT 1 FROM dynamic_sources newer WHERE json_extract(newer.body,'$.groupId')=json_extract(s.body,'$.groupId')
            AND json_extract(newer.body,'$.messageId')=json_extract(s.body,'$.messageId') AND json_extract(newer.body,'$.version')>json_extract(s.body,'$.version'))
          AND json_array_length(action.body,'$.result.lookup.result.snapshots')>0 ${exact}
        ORDER BY json_extract(action.body,'$.result.lookup.completedAt') DESC,action.id LIMIT ? OFFSET ?`).all(...args,limit+1,offset)
      const receipts=rows.slice(0,limit).flatMap(({body})=>{
        const {result:{lookup}}=JSON.parse(body)
        const source=read('sources',lookup.sourceId,true)
        const tasks=lookup.result.snapshots.flatMap(({taskId})=>{
          const task=read('tasks',taskId,true)
          return task&&taskScope(task)===conversationId?[{taskId,title:task.title?.slice(0,160)}]:[]
        })
        return tasks.length?[{sourceId:lookup.sourceId,messageVersion:lookup.messageVersion,question:source.text?.slice(0,400),completedAt:lookup.completedAt,tasks}]:[]
      })
      return {receipts,hasMore:rows.length>limit,nextOffset:offset+Math.min(rows.length,limit)}
    }
    if(q.kind==='router.assessment-input')return assessmentInput(q.conversationId,q.eventId)
    if(q.kind==='router.reply-history')return queryReplyHistory(db,q)
    if(q.kind==='router.inbox-history')return queryRouterInboxHistory(db,q)
    if(q.kind==='router.source-history')return querySourceHistory(db,q)
    if(q.kind==='work.source-history')return queryWorkSourceHistory(db,q)
    if(q.kind==='work.source-current')return queryWorkCurrentSource(db,q)
    if(q.kind==='router.cross-channel-source-current')return crossChannelSourceCurrent(q.request,q.fileSelection)
    if(q.kind==='router.cross-channel-request')return crossChannelRequest(q.conversationId,q.eventId,q.destinationSourceId)
    if(q.kind==='router.source-latest'){const source=read('sources',q.sourceId,true);return !!source&&source.groupId===q.conversationId&&source.version===q.messageVersion&&latest(source)}
    if(q.kind==='router.source-current')return queryCurrentSource(db,{...q,includeTaskQuote:true})
    if(q.kind==='triage.pending')return rows('triage').filter(row=>row.state==='pending'&&(!q.conversationId||row.conversationId===q.conversationId)).map(row=>read('sources',row.sourceId)).filter(row=>!row.routed&&!row.authorizationRevoked&&!row.triageHold&&!row.archiveRestoreHold&&latest(row)).slice(0,bounded(q.limit))
    if(q.kind==='router.upgrade-held')return {sources:rows('sources').filter(row=>row.triageHold&&(!q.conversationId||row.groupId===q.conversationId)),audit:rows('router_upgrade_audit').filter(row=>!q.conversationId||row.conversationId===q.conversationId)}
    if(q.kind==='router.source-status'){
      const sourceId=required(q.sourceId)
      // Keep the earliest persisted event (the original row order), including
      // consumed and held events. This only changes the read path, not routing.
      const event=db.prepare(`SELECT body FROM dynamic_router_inbox
        WHERE json_type(body,'$.sourceId')='text' AND json_extract(body,'$.sourceId')=?
        ORDER BY rowid LIMIT 1`).get(sourceId)
      return {triage:read('triage',`triage:${sourceId}`,true),event:event?JSON.parse(event.body):null}
    }
    if(q.kind==='router.historical-review.channel-check'){
      const source=channelReviewSource(q,{pending:true})
      const prior=read('router_upgrade_audit',reviewRequestKey(source),true)
      if(prior)return historicalReviewStatus(read('router_upgrade_audit',historicalReviewId(prior.digest)))
      const items=channelReviewConflicts(historicalReviewPlan(q.taskIds,source))
      return {digest:historicalReviewDigest(items,q.taskIds,source),total:items.length,counts:historicalReviewCounts(items)}
    }
    if(q.kind==='router.historical-review.channel-status'){
      const source=channelReviewSource(q,{pending:true})
      const run=read('router_upgrade_audit',historicalReviewId(required(q.digest)),true)
      if(!run?.channelReview||run.channelReview.conversationId!==source.groupId||run.channelReview.actorId!==source.actorId)
        fail('ROUTER_HISTORICAL_REVIEW_NOT_FOUND')
      return historicalReviewStatus(run)
    }
    if(q.kind==='router.operator-follow-up.check')return operatorFollowUpPlan(q)
    if(q.kind==='router.operator-follow-up.status')return operatorFollowUpStatus(q.digest)
    if(q.kind==='router.historical-close.check')return operatorClosePlan(q)
    if(q.kind==='router.historical-close.status')return operatorCloseStatus(q.digest)
    if(q.kind==='router.historical-review.check'){
      const items=historicalReviewPlan(q.taskIds)
      return {digest:historicalReviewDigest(items,q.taskIds),total:items.length,counts:historicalReviewCounts(items)}
    }
    if(q.kind==='router.historical-review.status'){
      const run=read('router_upgrade_audit',historicalReviewId(q.digest),true)
      if(!run)fail('ROUTER_HISTORICAL_REVIEW_NOT_FOUND')
      return historicalReviewStatus(run,q.taskId)
    }
    if(q.kind==='router.self-check.clock')return selfCheckClock()
    if(q.kind==='router.self-check.wakes'){
      return db.prepare(`SELECT json_extract(body,'$.conversationId') AS conversationId,
        json_extract(body,'$.selfCheck.readyAt') AS readyAt FROM dynamic_router_inbox
        WHERE ${deliverableQueueRow} AND ${selfCheckQueueRow} AND json_extract(body,'$.selfCheck.readyAt')>?
        GROUP BY 1,2 ORDER BY readyAt`).all(q.after??0)
    }
    if(q.kind==='router.self-check.accepted'){
      if(!Array.isArray(q.eventIds)||q.eventIds.length>30)fail('ROUTER_SELF_CHECK_SCOPE')
      const result=[]
      for(const id of new Set(q.eventIds)){
        const check=read('router_inbox',required(id),true)
        if(check?.kind!=='router.self-check.completed'||check.conversationId!==q.conversationId||check.state!=='pending'||check.sharedHold||check.deliveryHold)fail('ROUTER_SELF_CHECK_SCOPE')
        const acceptedTaskIds=selfCheckAcceptedTasks(id,check.selfCheck.taskIds)
        if(acceptedTaskIds.length)result.push({eventId:id,acceptedTaskIds})
      }
      return result
    }
    if(q.kind==='router.internal-work.receipt'){
      const task=read('tasks',required(q.taskId),true)
      const row=internalReassessmentReceipt(task,q.conversationId)
      return row?{eventId:row.id,status:row.state==='consumed'?'processed':'pending'}:null
    }
    if(q.kind==='router.self-check.tasks'){
      const check=read('router_inbox',required(q.eventId),true),offset=q.offset??check?.selfCheckScanOffset??0
      if(check?.kind!=='router.self-check'||check.conversationId!==q.conversationId||check.state!=='pending'||!Number.isSafeInteger(offset)||offset<0)fail('ROUTER_SELF_CHECK_SCOPE')
      const ids=check.selfCheck.taskIds,nextOffset=offset+selfCheckPageSize
      const tasks=ids.slice(offset,nextOffset).flatMap(id=>{
        const task=read('tasks',id,true)
        if(!selfCheckReviewCandidate(task)||selfScope(task)!==q.conversationId)return []
        if(check.selfCheck.historicalReview){
          const item=check.selfCheck.historicalReview.items.find(item=>item.taskId===id)
          if(item?.state!=='pending'||!historicalDispositionCurrent(check,item,task))return []
        }
        const follow=externalProgress.followUp(task,q.conversationId)
        if(!currentPlannedReview(check,task,follow)||!waitReviewAvailable(task,follow,check.selfCheck.occurrenceAt))return []
        return [{taskId:id,title:task.title?.slice(0,160),...internalReviewWork(task)&&internalResultProcessed(task,q.conversationId)?{internalResultProcessed:true}:{},...task.internalReviewEvidence?.length?{internalReviewEvidence:task.internalReviewEvidence.slice(-5)}:{},
          ...follow?.nextStep?{nextStep:follow.nextStep}:{},...task.drained&&task.completion?.commandId?{completionCommandId:task.completion.commandId}:{},deliveryAt:follow?.deliveryAt??null,reassessAt:['scheduled','external-progress'].includes(follow?.nextStep?.waitKind)?check.selfCheck.plannedAt??check.selfCheck.occurrenceAt:follow?.nextAt??null,
          ...follow?.deliveryAt&&follow.deliveryAtEstimated===true?{deliveryAtEstimated:true}:{},
          reassessmentTaskId:follow?.investigation?.taskId??null,reassessmentFor:follow?.investigation?.deadline??null,
          reassessmentRunning:follow?.investigation?reassessmentInFlight(follow.investigation.taskId):false,status:task.status,control:task.control,running:task.drained===false,
          recovering:task.recovering===true,updatedAt:task.updatedAt,changedSinceLastRound:!task.updatedAt||task.updatedAt>=check.selfCheck.activitySince,
          requirementRevision:task.requirementRevision,controlRevision:task.controlRevision,contextRevision:task.contextRevision??0,
          dependenciesReady:task.dependenciesReady,waitingReply:task.humanRequests?.some(row=>row.status==='waiting-reply')===true,
          milestoneDeliveryPending:task.milestoneDeliveryPending===true,nextCheckAt:task.inspection?.nextCheckAt??task.lastDecision?.decision?.until??null,
          inspectionPending:task.inspection?.pending===true,lastAction:task.completion?.result?.action??task.lastDecision?.action??null}]
      })
      const acceptedTaskIds=selfCheckAcceptedTasks(check.id,ids.slice(offset,nextOffset))
      return {tasks,offset,acceptedTaskIds,nextOffset:nextOffset<ids.length?nextOffset:null,total:ids.length}
    }
    if(q.kind==='router.self-check.activity'){
      const check=read('router_inbox',required(q.eventId),true)
      if(check?.kind!=='router.self-check'||check.conversationId!==q.conversationId||check.state!=='pending'
        ||!check.selfCheck.activitySince)return []
      return all('dynamic_router_inbox',`WHERE json_extract(body,'$.conversationId')=?
        AND json_extract(body,'$.createdAt')>=? AND json_extract(body,'$.createdAt')<=? AND id<>?
        AND ${selfCheckRecentCandidate}
        ORDER BY ${selfCheckCreatedAt} DESC,id LIMIT 16`,
      [q.conversationId,check.selfCheck.activitySince,check.selfCheck.occurrenceAt,check.id]).map(row=>{
        const source=row.sourceId&&read('sources',row.sourceId,true)
        if(source&&(source.retracted||source.authorizationRevoked||source.archiveRestoreHold||source.triageHold||!latest(source)))return null
        const links=source?sourceLinks.all(q.conversationId,source.sourceId,row.messageVersion).map(item=>JSON.parse(item.body).taskId):[]
        const event=row.taskEventId&&readEvent(row.taskEventId),result=event&&row.trackOutcome?outcomeDisposition(row,event):null
        return {kind:row.kind,state:row.state,at:row.createdAt,...source?{sourceId:source.sourceId,
          messageVersion:row.messageVersion,disposition:row.noTaskDisposition?.outcome??null,taskIds:[...new Set(links)]}: {},
          ...row.taskId?{taskId:row.taskId}:{},...result?{outcome:result.kind,
            ...result.notificationId?{deliveryState:read('notifications',result.notificationId,true)?.state??null}:{}}:{}}
      }).filter(Boolean)
    }

    if(q.kind==='router.daily-review.completion'){
      const commandId=required(q.commandId),event=readEvent('task-completed:'+commandId)
      const task=read('receipts',commandId,true)?.result?.task,current=read('tasks',q.taskId,true)
      if(event?.kind!=='task.completed'||event.taskId!==q.taskId||event.commandId!==commandId
        ||task?.taskId!==q.taskId||task.completion?.commandId!==commandId||!current
        ||current.archiveRestoreHold||current.archiveRestore?.reviewRequired||current.archiveRestore?.completionEventIds?.includes(event.id))return null
      const scope=selfScope(task)
      if(!scope)return null
      const sources=(task.sourceRefs??[]).map(id=>read('sources',id,true))
      const sourceInScope=source=>scope===STANDALONE_SELF_CHECK_SCOPE
        ?source.channel==='web'&&source.actorId===task.ownerActorId:source.groupId===scope
      if(!sources.length||sources.some(source=>!source||!sourceInScope(source)||!latest(source)||source.retracted
        ||source.authorizationRevoked||source.triageHold||source.archiveRestoreHold))return null
      const drain=read('receipts',`task-drained:${task.taskId}:${task.completion.leaseEpoch}`,true)?.result?.task
      const currentSource=q.includeLearningSource===true?sources.find(source=>source.sourceId===task.currentInput?.sourceId&&source.version===task.currentInput?.messageVersion):undefined
      const learningSource=currentSource?{sourceId:currentSource.sourceId,version:currentSource.version,receivedAt:currentSource.receivedAt??currentSource.timestamp,text:currentSource.text}:undefined
      return {event,task,...learningSource?{learningSource}:{},drained:drain?.taskId===task.taskId&&drain.drained===true
        ||current.completion?.commandId===commandId&&current.drained===true}
    }
    if(q.kind==='router.reuse-delivery')return reuseDelivery(q)
    if(q.kind==='router.reuse-audiences'){
      const task=read('tasks',required(q.taskId),true)
      if(taskScope(task)!==q.conversationId)return []
      return currentReuseAudiences(task).map(a=>{
        const source=read('sources',a.sourceId)
        return {id:a.id,conversationId:a.conversationId,actorId:a.actorId,...source.senderName?{senderName:source.senderName}:{}}
      })
    }
    if(q.kind==='router.work-scope')return taskScope(read('tasks',q.taskId,true))??null
    if(q.kind==='router.work-list'){
      const scope = `WHERE json_extract(body,'$.groupId')=? OR id IN
        (SELECT id FROM dynamic_router_work_routes WHERE json_extract(body,'$.conversationId')=?)`
      const values=[q.conversationId,q.conversationId]
      return [...all('dynamic_tasks',scope,values),...all('dynamic_archived_tasks',scope,values)]
    }
    if(q.kind==='router.get')return read('conversations',q.conversationId,true)
    if(q.kind==='router.dependency-recheck.task'){
      const review=read('router_inbox',required(q.eventId),true)
      if(!review?.initialAssessment||review.conversationId!==q.conversationId||review.state!=='pending'||review.sharedHold||review.deliveryHold)fail('ROUTER_DEPENDENCY_RECHECK_SCOPE')
      const {state,found}=initialReview(review)
      if(state!=='ready')fail('ROUTER_DEPENDENCY_RECHECK_STALE')
      if(q.taskId===found.prior.taskId){
        const {taskId,requirementRevision,controlRevision,completion}=found.prior
        if(found.proof.historical){
          const event=found.event
          return {task:{taskId,requirementRevision:event.requirementRevision,controlRevision:event.controlRevision,completion:{result:event.result,summary:event.result.summary}},
            dependencyCompletion:{completionEventId:event.id,prerequisiteRequirementRevision:event.requirementRevision,evidenceRefs:[...dependencyEvidenceRefs(event.result),...found.proof.materialReview?[found.proof.materialReview.path]:[]]}}
        }
        return {task:{taskId,requirementRevision,controlRevision,completion:{result:completion.result,summary:completion.summary}},
          dependencyCompletion:dependencyCompletionEvidence(found.prior,found.proof.completionEventId)}
      }
      if(q.taskId===found.task.taskId)return {task:{taskId:found.task.taskId,title:found.task.title,objective:found.task.objective},dependency:found.proof}
      fail('ROUTER_DEPENDENCY_RECHECK_SCOPE')
    }
    if(q.kind==='router.dependency-historical-completion'){
      const edge=read('dependencies',required(q.dependencyId),true),task=read('tasks',required(q.taskId),true)
      if(!task||edge?.taskId!==task.taskId||edge.state!=='satisfied'||!dependenciesReady(task))return null
      return historicalDependencyDispatch(edge,read('tasks',edge.prerequisiteTaskId,true),
        read('sources',edge.authorizationSourceId,true),read('completion_evaluations',edge.evaluationId??'',true))??null
    }
    if(q.kind==='router.dependency-recheck.inspect'){
      const proposal=dependencyRecheckProposal(q)
      return {digest:hash(proposal),count:proposal.edges.length}
    }
    if(q.kind==='router.materials.source'){
      const job=read('router_actions',required(q.id),true)?.result?.materials
      return job?.state==='pending'&&job.conversationId===q.conversationId&&currentMaterialTask(q.conversationId,job)
        &&currentMaterialSource(q.conversationId,job.requestSourceId,job.requestMessageVersion)?read('sources',job.sourceId):null
    }
    if(q.kind==='router.materials.pending')return rows('router_actions').map(row=>row.result?.materials).filter(row=>row?.state==='pending')
    if(q.kind==='router.lookup.pending')return rows('router_actions').map(row=>row.result?.lookup).filter(row=>row?.state==='pending')
    if(q.kind==='router.action')return read('router_actions',`router-action:${hash([required(q.conversationId),required(q.operationId)])}`,true)
    if(q.kind==='router.list')return rows('conversations')
    if(q.kind==='router.operator.request'){const event=rows('router_inbox').find(row=>row.conversationId===q.conversationId&&row.kind==='operator.message'&&row.operator?.requestId===q.requestId&&row.operator.actorId===q.actorId);return event?{requestId:q.requestId,eventId:event.id,status:'accepted',webOnly:true}:null}
    if(q.kind==='router.pending-conversations')return [...new Set([...rows('router_inbox').filter(row=>row.state==='pending'&&(row.selfCheck?.readyAt??0)<=Date.now()&&(!row.sharedHold&&!row.deliveryHold||heldSource(row)&&!row.heldReviews?.some(review=>review.handoffId===reviewHoldId(row)))).map(row=>row.conversationId),...rows('conversations').filter(row=>row.phase!=='active').map(row=>row.id)])]
    if(q.kind==='router.schedule-visible')return q.scheduleIds.flatMap(scheduleId=>{
      const grant=scheduleGrant(scheduleId)
      return !grant||grant.conversationId===q.conversationId?[{scheduleId,targetTaskId:grant?.taskId??null}]:[]
    })
    if(q.kind==='router.schedule-binding'){
      const grant=scheduleGrant(required(q.scheduleId))
      if(grant&&q.authorizeUpdate){
        const a=q.authority
        if(!a||grant.revoked||a.conversationId!==grant.conversationId||a.actorId!==grant.actorId)fail('ROUTER_SCHEDULE_AUTHORITY_REQUIRED')
        conversationOf(a)
        const source=sourceOf(a),event=sourceMessageEvent(source)
        if(!scheduleAuthority(source,a.conversationId,a.actorId,a.messageVersion)||event?.state!=='pending'
          ||event.sharedHold||event.deliveryHold)fail('ROUTER_SCHEDULE_AUTHORITY_REQUIRED')
      }
      return grant?{conversationId:grant.conversationId,actorId:grant.actorId,revoked:grant.revoked===true}:null
    }
    if(q.kind==='router.schedule-reply-history'){
      const row=read('router_inbox',required(q.eventId),true)
      const task=row?.taskId&&read('tasks',row.taskId,true)
      const schedule=row?.kind==='router.schedule'?row.schedule
        :row?.taskEventId&&outcomeBinding(task,readEvent(row.taskEventId),GLOBAL_ROUTER_SCOPE)&&scheduledSource(task)
      if(q.conversationId!==GLOBAL_ROUTER_SCOPE||row?.conversationId!==q.conversationId||row.state!=='pending'
        ||row.sharedHold||row.deliveryHold||row.suppressChannelOutcome||!schedule?.scheduleId||schedule.targetTaskId)
        fail('ROUTER_SCHEDULE_EVENT_REQUIRED')
      if(q.cursor!==undefined&&(!Number.isSafeInteger(q.cursor)||q.cursor<1))fail('ROUTER_SCHEDULE_CURSOR_INVALID')
      // Scope by durable scheduling provenance, never by destination or by a
      // task ID copied from the schedule's natural-language instruction.
      const hits=db.prepare(`WITH scheduledEvents(id) AS (
        SELECT id FROM dynamic_router_inbox
        WHERE json_extract(body,'$.kind')='router.schedule' AND json_extract(body,'$.schedule.scheduleId')=?
          AND json_extract(body,'$.conversationId')=?
        UNION
        SELECT e.id FROM dynamic_sources s
        JOIN (SELECT body,id FROM dynamic_tasks UNION ALL SELECT body,id FROM dynamic_archived_tasks) t ON ${scheduleTaskOrigin('t.body')}=s.id
        JOIN dynamic_router_inbox e ON json_extract(e.body,'$.taskId')=t.id
        WHERE ${scheduleSourceId('s.body')}=? AND json_extract(s.body,'$.groupId')=?
          AND json_extract(e.body,'$.conversationId')=? AND json_extract(e.body,'$.kind') IN ('task.completed','task.blocked')
      )
      SELECT n.rowid AS sequence,n.body FROM scheduledEvents e
      JOIN dynamic_notifications n ON json_extract(n.body,'$.payload.scheduleEventId')=e.id
      WHERE json_extract(n.body,'$.kind')='schedule-reply' ${q.cursor===undefined?'':'AND n.rowid<?'}
      ORDER BY n.rowid DESC LIMIT 21`).all(schedule.scheduleId,q.conversationId,schedule.scheduleId,q.conversationId,q.conversationId,...q.cursor===undefined?[]:[q.cursor])
      const replies=hits.slice(0,20).map(({body})=>{
        const {id,state,payload,createdAt,deliveredAt}=JSON.parse(body)
        const textPreview=evidenceText(payload.text,800)
        return {notificationId:id,eventId:payload.scheduleEventId,scopeId:payload.conversationId,state,createdAt,deliveredAt,
          textPreview,truncated:payload.text.length>textPreview.length}
      })
      return {replies,nextCursor:hits.length>20?hits[19].sequence:null}
    }
    if(q.kind==='router.schedule.outcome-anchor')return boundOutcomeSchedule(q.eventId,q.conversationId,q.taskId)
    if(q.kind==='router.schedule.origin.pending')
      return all('dynamic_router_inbox',"WHERE json_extract(body,'$.scheduleOriginLookup')='pending'")
    if(q.kind==='router.schedule-legacy-candidates'){
      const event=read('router_inbox',required(q.eventId),true),origins=legacyReminderOrigins(event)
      if(q.conversationId!==event.conversationId||!Array.isArray(q.keywords)||!q.keywords.length)
        fail('ROUTER_SCHEDULE_EVENT_REQUIRED')
      const result=queryTaskIndex(db,{conversationId:origins.values().next().value.groupId,ownerActorIds:[...origins.keys()],
        keywords:q.keywords,offset:q.offset??0,limit:bounded(q.limit??10,20),includeRecentTerminal:true},{dependenciesReady})
      return {...result,tasks:result.tasks.flatMap(({taskId,title,status,control,requirementRevision,controlRevision,drained})=>{
        const origin=origins.get(read('tasks',taskId,true)?.ownerActorId),task=origin&&scheduleGrantTask(legacyGrant(taskId,origin))
        if(!task)return []
        return [{taskId,title,status,control,requirementRevision,controlRevision,drained,delivered:taskGoalDelivered(task),
          objective:evidenceText(task.objective,240)}]
      })}
    }
    if(q.kind==='router.schedule-tasks'){
      const event=read('router_inbox',required(q.eventId),true)
      if(event?.schedule?.targetTaskId){
        if(q.cursor!==undefined)fail('ROUTER_SCHEDULE_CURSOR_INVALID')
        const task=boundScheduleTask(event,q.conversationId,true)
        const {taskId,title,status,control,drained,updatedAt,requirementRevision,controlRevision,completion,lastDecision}=task
        const result=completion?.result??lastDecision
        return {tasks:[{taskId,title:evidenceText(title,256),status,control,drained,updatedAt,requirementRevision,controlRevision,
          delivered:taskGoalDelivered(task),...result?{result:completionResultView(result)}:{}}],nextCursor:null,
          continuations:event.continuations??{count:0,lastAccepted:null}}
      }
      if(q.conversationId!==GLOBAL_ROUTER_SCOPE||event?.conversationId!==q.conversationId
        ||event.kind!=='router.schedule'||event.state!=='pending'||!event.schedule)fail('ROUTER_SCHEDULE_EVENT_REQUIRED')
      const limit=q.limit??20,cursor=q.cursor
      bounded(limit,50)
      if(cursor!==undefined&&(!cursor||cursor.eventId!==event.id||!Number.isFinite(cursor.occurrence)
        ||typeof cursor.sourceId!=='string'||!cursor.sourceId||typeof cursor.taskId!=='string'||!cursor.taskId))fail('ROUTER_SCHEDULE_CURSOR_INVALID')
      const {scheduleId,occurrenceAt}=event.schedule,occurrence=scheduleOccurrence('s.body')
      // Seek after the immutable sort key, even if the anchor was archived.
      const seek=cursor?`AND ${occurrence}<=? AND
        (${occurrence}<? OR (${occurrence}=? AND (s.id,t.id)>(?,?)))`:''
      const found=db.prepare(`SELECT t.body,t.id AS taskKey,s.id AS sourceKey,${occurrence} AS occurrence
        FROM dynamic_sources s
        CROSS JOIN dynamic_tasks t ON ${scheduleTaskOrigin('t.body')}=s.id
        LEFT JOIN dynamic_router_work_routes r ON r.id=t.id
        WHERE ${scheduleSourceId('s.body')}=?
        AND ${occurrence}<julianday(?) ${seek}
        AND CASE WHEN json_extract(t.body,'$.metadata.routerOwned')=1 THEN json_extract(r.body,'$.conversationId')
          ELSE coalesce(json_extract(t.body,'$.conversationId'),json_extract(t.body,'$.groupId')) END=?
        ORDER BY ${occurrence} DESC,s.id,t.id LIMIT ?`)
        .all(scheduleId,occurrenceAt,...cursor?[cursor.occurrence,cursor.occurrence,cursor.occurrence,cursor.sourceId,cursor.taskId]:[],q.conversationId,limit+1)
      const tasks=found.slice(0,limit).map(({body})=>{
        const task=JSON.parse(body),{taskId,title,status,control,drained,updatedAt,requirementRevision,controlRevision,completion,lastDecision}=task
        const result=completion?.result??lastDecision
        return {taskId,title:evidenceText(title,256),status,control,drained,updatedAt,requirementRevision,controlRevision,
          delivered:taskGoalDelivered(task),...result?{result:completionResultView(result)}:{}}
      })
      const last=found[limit-1]
      return {tasks,nextCursor:found.length>limit?{eventId:event.id,occurrence:last.occurrence,sourceId:last.sourceKey,taskId:last.taskKey}:null}
    }
    if(q.kind==='router.lookup.recorded-work'){
      const row=read('router_actions',required(q.lookupId),true),lookup=row?.result?.lookup
      if(row?.conversationId!==q.conversationId||lookup?.state!=='pending')fail('ROUTER_LOOKUP_SCOPE')
      return recentLookupWork(lookup,required(q.taskId))
    }
    if(q.kind==='router.batch-events'){
      required(q.conversationId)
      if(!Array.isArray(q.eventIds)||!q.eventIds.length||q.eventIds.length>30||new Set(q.eventIds).size!==q.eventIds.length)fail('ROUTER_ARGUMENT_INVALID')
      return q.eventIds.map(id=>{const row=read('router_inbox',required(id),true);if(!row||row.conversationId!==q.conversationId)fail('ROUTER_EVENT_SCOPE');return inboxEvent(row)})
    }
    if(q.kind==='router.queue-heads'){
      return db.prepare(`WITH eligible AS (
        SELECT json_extract(body,'$.conversationId') AS id, json_extract(body,'$.createdAt') AS at,
          json_extract(body,'$.kind') IN ('source.message','operator.message') AS userMessage,
          ${lookupReplyQueueRow} AS lookupReply, ${selfCheckQueueRow} AS selfCheck
        FROM dynamic_router_inbox
        WHERE ${deliverableQueueRow} AND ${readySelfCheck} AND json_extract(body,'$.conversationId') IN (SELECT value FROM json_each(?))
      ) SELECT id, min(CASE WHEN userMessage THEN at END) AS userAt,
        min(CASE WHEN lookupReply THEN at END) AS lookupAt,
        min(CASE WHEN NOT userMessage AND NOT lookupReply AND NOT selfCheck THEN at END) AS internalAt,
          min(CASE WHEN selfCheck THEN at END) AS selfCheckAt FROM eligible GROUP BY id`).all(Date.now(),JSON.stringify(q.conversationIds))
    }
    if(q.kind==='router.task-review-status'){
      return q.taskIds.filter(id=>{
        const task=read('tasks',id,true)
        if(!task||taskGoalDelivered(task)||taskIsClosed(task)||task.completion?.internalSettledAt)return false
        if(task.metadata?.progressReassessment){
          const row=internalReassessmentReceipt(task,selfScope(task))
          return row?.state==='pending'&&!row.sharedHold&&!row.deliveryHold
        }
        return pendingTaskOutcome(task,selfScope(task)).some(row=>!row.sharedHold&&!row.deliveryHold)
      })
    }
    if(q.kind==='router.inbox-summary'){
      const pending = `WITH processingEvents AS (SELECT value FROM json_each(?)), pending AS (
        SELECT id, rowid AS seq, body, json_extract(body,'$.createdAt') AS createdAt,
          CASE WHEN id IN (SELECT value FROM processingEvents) THEN 'processing'
            WHEN json_extract(body,'$.deliveryHold') IS NOT NULL OR json_extract(body,'$.sharedHold') IS NOT NULL THEN 'held'
            ELSE 'waiting' END AS status
        FROM dynamic_router_inbox WHERE json_extract(body,'$.state')='pending'
          AND (id IN (SELECT value FROM processingEvents) OR json_extract(body,'$.deliveryHold') IS NOT NULL
            OR json_extract(body,'$.sharedHold') IS NOT NULL OR ${readySelfCheck})
      )`
      const processingIds=JSON.stringify(q.processingEventIds??[]),now=Date.now()
      const counts={processing:0,waiting:0,held:0}
      for(const {status,count} of db.prepare(pending+' SELECT status,count(*) AS count FROM pending GROUP BY status').all(processingIds,now))counts[status]=count
      const total=Object.values(counts).reduce((sum,count)=>sum+count,0)
      const {offset,limit,status}=q
      const items=db.prepare(pending+` SELECT id,body,createdAt,status FROM pending WHERE (? IS NULL OR status=? OR (?='queue' AND status<>'held'))
        ORDER BY CASE status WHEN 'processing' THEN 0 WHEN 'waiting' THEN 1 ELSE 2 END,createdAt,seq LIMIT ? OFFSET ?`)
        .all(processingIds,now,status??null,status??null,status??null,limit,offset).map(({id,body,createdAt,status})=>{
          const event=JSON.parse(body)
          const review=event.kind==='router.self-check.completed'
          const reviewTaskId=review&&event.selfCheck?.taskIds?.length===1?event.selfCheck.taskIds[0]:null
          const reviewTask=reviewTaskId?read('tasks',reviewTaskId,true):undefined
          const task=event.taskId?read('tasks',event.taskId,true):selfScope(reviewTask)===event.conversationId?reviewTask:undefined
          const source=event.kind==='source.message'&&event.sourceId?read('sources',event.sourceId,true):undefined
          const value=task?.title??(!source?.retracted?source?.text:null)??event.operator?.text
          const title=typeof value==='string'&&!containsSecret(value)?value:''
          const kind=event.outcomeGapReview||event.selfCheck?.taskStateGap||event.selfCheck?.peerWaitGap||event.selfCheck?.taskReminder?.waitBindingGap
            ||event.selfCheck?.taskReminder?.assistanceGap?'ledger-gap'
            :event.selfCheck?.taskReminder?'reminder'
            :['source.message','operator.message'].includes(event.kind)?'message'
            :['task.completed','task.blocked'].includes(event.kind)?'task-result'
            :event.kind==='router.lookup.completed'?'lookup-result':review?'review-result':event.selfCheck?'audit':'other'
          return {id,createdAt,status,kind,...title?{title}:{},...task?{taskId:task.taskId}:{}}
        })
      const matching=status==='queue'?counts.processing+counts.waiting:status?counts[status]:total
      return {counts,total,items,offset,nextOffset:offset+items.length<matching?offset+items.length:null}
    }
    if(q.kind==='router.inbox-page'){
      const lane=q.lane==='foreground'?` AND NOT ${selfCheckQueueRow}`:q.lane==='self-check'?` AND ${selfCheckQueueRow}`:''
      const page=db.prepare(`WITH eligible AS (
        SELECT rowid AS cursor,body,
          CASE WHEN json_extract(body,'$.kind') IN ('source.message','operator.message') OR ${lookupReplyQueueRow} THEN 1
            WHEN json_extract(body,'$.createdAt')<=? THEN 0 ELSE 2 END AS priority
        FROM dynamic_router_inbox
        WHERE ${deliverableQueueRow}${lane} AND ${readySelfCheck} AND json_extract(body,'$.conversationId')=?
      ) SELECT cursor,body,priority FROM eligible WHERE (priority,cursor)>(?,?) ORDER BY priority,cursor LIMIT 30`)
        .all(q.priorityBefore??null,Date.now(),q.conversationId,q.afterPriority??-1,q.after??0)
      const last=page.at(-1)
      return {events:page.map(item=>inboxEvent(JSON.parse(item.body))),next:page.length===30?{afterPriority:last.priority,after:last.cursor}:null}
    }
    if(q.kind==='router.inbox'){
      const inbox=pendingInbox(q.conversationId,q.deliverable)
      return (q.eventIds?inbox.filter(event=>q.eventIds.includes(event.id)||q.eventIds.includes(event.eventId))
        :inbox.slice(0,bounded(q.limit,30))).map(inboxEvent)
    }
    if(q.kind==='router.independent-source'){
      if(!Array.isArray(q.eventIds)||!q.eventIds.length||q.eventIds.length>30)fail('ROUTER_ARGUMENT_INVALID')
      return independentSource(pendingInbox(q.conversationId,true),new Set(q.eventIds))?.id??null
    }
    if(q.kind==='router.team-outcome'){
      const task=read('tasks',required(q.taskId),true)
      if(!task?.completion||taskScope(task)!==q.conversationId)return null
      return teamOutcome(task,readEvent(q.eventId??`task-completed:${task.completion.commandId}`))
    }
    if(q.kind==='router.outcome-inspection')return inspectOutcomes(q.overdueBefore)
    if(q.kind==='router.peer-waits.observe')return peerWaitAudits()
    if(q.kind==='router.outcome-gaps.observe')return observeOutcomeGaps(q.after,q.currentOnly===true)
    if(q.kind==='router.held-review.next'){
      const conversation=conversationOf(q)
      const candidates=q.eventId===undefined?pendingInbox(conversation.id,false):[read('router_inbox',q.eventId,true)]
      for(const row of candidates){
        if(row?.conversationId!==conversation.id||q.excludeEventIds?.includes(row.id))continue
        const source=heldSource(row)
        if(!source||!q.includeReviewed&&row.heldReviews?.some(review=>review.generation===conversation.generation&&review.handoffId===reviewHoldId(row)))continue
        return {row,source,handoffId:reviewHoldId(row),reviewCount:row.heldReviews?.length??0,evidence:heldEvidence(row),mayRelease:mayReleaseHold(row)}
      }
      return null
    }
    if(q.kind==='router.held-review.released')return rows('router_inbox').filter(row=>row.conversationId===q.conversationId
      &&row.heldReviews?.some(review=>review.decision==='continue')).flatMap(row=>row.heldReviews.filter(review=>review.decision==='continue')
        .map(review=>({sourceId:row.sourceId,handoffId:review.handoffId})))
    if(q.kind==='router.delivery-holds')return [...new Set(rows('router_inbox').filter(row=>row.state==='pending'&&(row.deliveryHold||row.sharedHold)).map(row=>row.conversationId))]
    if(q.kind==='router.pending-completion')return rows('router_inbox').some(row=>row.conversationId===q.conversationId&&row.state==='pending'&&row.taskEventId&&readEvent(row.taskEventId)?.kind==='task.completed')
    if(q.kind==='router.inbox-count')return pendingInbox(q.conversationId,q.deliverable).length
    if(q.kind==='router.dependencies'){
      const dependencies=rows('dependencies').filter(row=>(!q.conversationId||row.conversationId===q.conversationId)&&(!q.taskId||row.taskId===q.taskId||row.prerequisiteTaskId===q.taskId))
      if(q.includeCompletionEvidence!==true)return dependencies
      const prior=q.taskId&&q.conversationId&&read('tasks',q.taskId,true)
      if(!prior||taskScope(prior)!==q.conversationId)return {dependencies:[]}
      const pendingCurrent=dependencies.some(edge=>{
        if(edge.prerequisiteTaskId!==prior.taskId||edge.state!=='pending'||edge.prerequisiteRequirementRevision!==prior.requirementRevision)return false
        const task=read('tasks',edge.taskId,true)
        return taskScope(task)===q.conversationId&&task.status==='active'&&edge.requirementRevision===task.requirementRevision
          &&edge.controlRevision===task.controlRevision&&edge.arrangementRevision===(task.arrangementRevision??1)
      })
      if(!pendingCurrent)return {dependencies}
      const event=prior.completion?.commandId&&readEvent('task-completed:'+prior.completion.commandId)
      if(event?.kind!=='task.completed'||!outcomeBinding(prior,event,q.conversationId))return {dependencies}
      return {dependencies,dependencyCompletion:dependencyCompletionEvidence(prior,event.id)}
    }
    if(q.kind==='router.rotations')return rows('router_rotations').filter(row=>!q.conversationId||row.conversationId===q.conversationId)
    if(q.kind==='router.source-links')return rows('source_links').filter(row=>(!q.taskId||row.taskId===q.taskId)&&(!q.sourceId||row.sourceId===q.sourceId))
    if(q.kind==='router.evaluations')return rows('completion_evaluations').filter(row=>!q.taskId||row.taskId===q.taskId)
  }
  function assertScheduleReply(id,p,generation){
    conversationOf({conversationId:GLOBAL_ROUTER_SCOPE,generation})
    const row=read('router_inbox',required(p.scheduleEventId),true), destination=p.scheduleDestination
    const task=row?.taskId&&read('tasks',row.taskId,true)
    const event=row?.taskEventId&&readEvent(row.taskEventId)
    const scheduled=row?.kind==='router.schedule'?row.schedule:outcomeBinding(task,event,GLOBAL_ROUTER_SCOPE)&&scheduledSource(task)
    if(!row||row.conversationId!==GLOBAL_ROUTER_SCOPE||row.state!=='pending'||row.sharedHold||row.deliveryHold
      ||row.suppressChannelOutcome||!scheduled||!destination||typeof destination.channelId!=='string'||typeof destination.conversationId!=='string'
      ||!['chat','chat-room'].includes(destination.type)||destination.type==='chat'&&typeof p.actorId!=='string'
      ||destination.type==='chat-room'&&p.actorId!==undefined||typeof p.conversationId!=='string'||typeof p.text!=='string'||!p.text.trim()
      ||p.sourceId||p.sourceRef||p.sourceMessageId||p.replyToMessageId||p.replyToActorId||p.atAll||p.artifactFiles||p.taskDelivery
      ||p.recipientActorIds?.length||p.completionBinding||p.blockedBinding
      ||id!=='router-operation:'+hash([GLOBAL_ROUTER_SCOPE,JSON.stringify(['schedule-reply',row.taskEventId??row.scheduleOriginEventId??row.id,p.conversationId])]))
      fail('ROUTER_SCHEDULE_REPLY_INVALID')
  }
  function assertAssessmentEffect(ref,conversationId,action,taskId,notificationId,delivery){
    const row=read('router_inbox',required(ref.eventId),true)
    const current=row?.outcomeAssessment,snapshot=assessmentInput(conversationId,ref.eventId)
    if(ref.conversationId!==conversationId||(!ref.advisory&&!ref.replacementId&&(!current||current.key!==ref.key||current.principlesVersion!==ref.principlesVersion))||ref.replacementId&&(!row?.assessmentReplacement||ref.replacementId!==row.id)
      ||snapshot?.key!==ref.key)fail('ROUTER_OUTCOME_ASSESSMENT_STALE')
    if(notificationId){
      const replacement=row.assessmentReplacement
      if(replacement&&((delivery.kind==='cross-channel-reply')!==(replacement.kind==='cross-channel-reply')
        ||delivery.conversationId!==replacement.conversationId
        ||delivery.sourceId!==replacement.sourceId||delivery.sourceVersion!==replacement.sourceVersion
        ||normalizeDeliveryDestination(delivery.destinationName)!==normalizeDeliveryDestination(replacement.destinationName)||delivery.crossChannelRequest?.destinationSourceId!==replacement.destinationSourceId))fail('ROUTER_OUTCOME_ASSESSMENT_DESTINATION')
      // The effect marker and the actual freeze commit or roll back together.
      row.assessmentNotificationId??=notificationId
      write('router_inbox',row)
      return {eventId:row.id,taskId:row.taskId,taskEventId:row.taskEventId,conversationId,
        revisions:snapshot.evidence.revisions,teamSnapshotId:snapshot.evidence.team?.snapshotId??null,
        ...replacement?{replacementId:row.id}:{}}
    }
  }
  function assessmentNotice(row){
    if(!row.assessmentNotificationId)return
    const notification=read('notifications',row.assessmentNotificationId,true),binding=notification?.assessmentDelivery
    if(binding?.eventId===row.id&&binding.taskId===row.taskId&&binding.taskEventId===row.taskEventId&&binding.conversationId===row.conversationId)
      return notification
    // Transitional frozen cross-channel records already contain exact event binding.
    const request=notification?.payload?.crossChannelRequest
    if(notification?.kind==='cross-channel-reply'&&request?.eventId===row.id&&request.effectId===row.taskEventId&&request.conversationId===row.conversationId)
      return notification
  }
  function assessmentNoticeDisposition(notification){
    if(notification.state==='superseded')return {kind:'superseded'}
    return {kind:'notification-frozen',notificationId:notification.id}
  }
  function assessmentDeliveryStatus(binding){
    const task=read('tasks',binding.taskId,true),event=readEvent(binding.taskEventId)
    if(!outcomeBinding(task,event,binding.conversationId)||suppressChannelOutcome(task)
      ||digest(binding.revisions)!==digest(assessmentTaskRevisions(task)))return 'stale-task'
    if(binding.teamSnapshotId!==undefined&&binding.teamSnapshotId!==(teamOutcome(task,event)?.snapshotId??null))return 'stale-team'
    return 'current'
  }
  function requeueAssessmentDelivery(notification){
    const binding=notification.assessmentDelivery,row=read('router_inbox',binding.eventId,true)
    const event=readEvent(binding.taskEventId),task=read('tasks',binding.taskId,true)
    const source=read('sources',outcomeOriginId(task),true)
    if(row?.taskEventId!==event?.id||row?.taskId!==binding.taskId||row?.conversationId!==binding.conversationId||row.sharedHold||row.deliveryHold
      ||!activeChannelSource(source,binding.conversationId)||notification.payload.crossChannelRequest&&!crossChannelSourceCurrent(notification.payload.crossChannelRequest))return
    const p=notification.payload
    // Never silently re-send a cross-channel lead message after a late file
    // review. A fresh request can deliver a replacement without replay.
    if(notification.kind==='cross-channel-reply'&&notification.state==='delivered')return
    const replacementRecipient=p.directRecipient&&{type:p.channelDestination.type,
      id:p.channelDestination.type==='chat'?p.directRecipient.peerId:p.channelDestination.conversationId}
    // A new inbox item keeps the old notice and its audit intact. It may replace
    // only this unsent target; other recipients must not receive it twice.
    return enqueue(binding.conversationId,'assessment-replacement:'+notification.id,{
      kind:event.kind,taskId:binding.taskId,taskEventId:event.id,trackOutcome:true,
      assessmentReplacement:{kind:notification.kind,conversationId:p.conversationId,...p.sourceId?{sourceId:p.sourceId,sourceVersion:p.sourceVersion}:{},
        ...p.destinationName?{destinationName:p.destinationName}:{},...replacementRecipient?{replacementRecipient}:{},
        attachmentCount:p.artifactFiles?.length??0,...notification.state==='delivered'?{textAlreadyDelivered:true}:{},
        ...p.crossChannelRequest?.destinationSourceId?{destinationSourceId:p.crossChannelRequest.destinationSourceId}:{}}
    }).conversationId
  }
  const assessmentTaskRevisions=task=>({requirement:task.requirementRevision,control:task.controlRevision,context:task.contextRevision??0,
    run:task.runSequence??0,lease:task.leaseEpoch??0})
  function assessedOperation(row){
    const assessment=row.outcomeAssessment,decision=assessment?.decision
    if(!['continue','delegate'].includes(decision?.action))return null
    const operationId='router-operation:'+hash([row.conversationId,assessmentOperationId(row)])
    const receipt=read('router_actions','router-action:'+hash([row.conversationId,operationId]),true),ref=receipt?.assessmentRef
    if(ref?.eventId!==row.id||ref.conversationId!==row.conversationId||ref.key!==assessment.key||ref.principlesVersion!==assessment.principlesVersion)return null
    const applied=decision.action==='continue'?receipt.result?.task?.taskId===decision.taskId:(receipt.result?.tasks?.length??0)>0
    return applied?operationId:null
  }
  function assessmentInput(conversationId,eventId){
    const row=read('router_inbox',required(eventId),true)
    if(!row||row.conversationId!==conversationId||row.state!=='pending'||!row.trackOutcome
      ||row.suppressChannelOutcome||row.sharedHold||row.deliveryHold)return null
    const task=read('tasks',row.taskId,true),event=readEvent(row.taskEventId)
    if(!outcomeBinding(task,event,conversationId)||scheduledSource(task))return null
    const original=read('sources',outcomeOriginId(task),true)
    if(!activeChannelSource(original,conversationId))return null
    const refs=outcomeHandoffSources(task,event,original.sourceId),sample=outcomeOverviewRefs(refs)
    const validSource=ref=>{
      const source=read('sources',ref.sourceId,true)
      return activeChannelSource(source,conversationId)&&source.version===ref.messageVersion?source:null
    }
    const updates=sample.flatMap(ref=>{
      const source=validSource(ref)
      return source?[{sourceId:source.sourceId,version:source.version,...outcomeSourceExcerpt(source.text)}]:[]
    })
    const team=teamOutcome(task,event)
    const allowedTaskIds=[task.taskId,...(team?.members??[]).map(member=>member.taskId).filter(id=>id!==task.taskId)]
    const revisions=assessmentTaskRevisions(task)
    const previousHandoff=outcomeOverviewRefs(outcomeHandoffSources(task,event)
      .filter(ref=>ref.requirementRevision===event.requirementRevision)).findLast(validSource)
    const rework=outcomeContinuationText(task,event)
    const workHandoff=rework??previousHandoff?.text
    const handoff=workHandoff?outcomeSourceExcerpt(workHandoff,4096):null
    const prior=rework?read('router_inbox',task.metadata.routerOutcomeContinuation.eventId,true):null
    const beforeRework=prior?.conversationId===conversationId&&prior.taskEventId?previousReworkResult(task,event,readEvent(prior.taskEventId)):undefined
    const returns=reviewReturnStreak(task,event)
    const evidence={...returns?{reviewReturnStreak:returns}:{},...beforeRework?{beforeRework}:{},...handoff?{workHandoff:handoff.text,...handoff.textTruncated?{workHandoffTruncated:true}:{}}:{},eventId:event.id,kind:event.kind,taskId:task.taskId,title:task.title,objective:task.objective,
      requirements:task.requirements??[],original:{sourceId:original.sourceId,version:original.version,...outcomeSourceExcerpt(original.text)},updates,
      ...sample.length<refs.length?{sourceHistory:{totalRefs:refs.length,nextOffset:0}}:{},
      ...event.scheduleOccurrences?.length?{scheduleOccurrences:event.scheduleOccurrences}:{},
      result:completionResultView(event.result??task.completion?.result??task.lastDecision),technicalFailure:event.brief?.technicalFailure??null,
      team,...row.assessmentReplacement?{unsentReply:{destinationName:row.assessmentReplacement.destinationName??null,
        attachmentCount:row.assessmentReplacement.attachmentCount??0,...row.assessmentReplacement.textAlreadyDelivered?{textAlreadyDelivered:true}:{}}}:{},
      allowedTaskIds,revisions,taskState:{status:task.status,drained:task.status==='completed'||task.drained,
        requirementRevision:task.requirementRevision,controlRevision:task.controlRevision}}
    return {key:hash(sample.length<refs.length?{evidence,sourceRefs:refs.map(({sourceId,messageVersion})=>[sourceId,messageVersion])}:evidence),evidence}
  }
  function crossChannelSourceCurrent(request,fileSelection){
    if(!request?.sourceId)return false
    const source=read('sources',request.sourceId,true)
    if(source?.version!==request.sourceVersion||!activeChannelSource(source,request.conversationId))return false
    if(fileSelection&&!crossChannelFiles(request,source,fileSelection))return false
    if(request.destinationSourceId===undefined)return true
    const context=read('sources',request.destinationSourceId,true)
    return context?.version===request.destinationSourceVersion&&isCrossChannelDestinationContext(context,source,request.conversationId)
  }
  function crossChannelFiles(request,source,selection){
    if(!selection||typeof selection.taskId!=='string'||!Array.isArray(selection.artifactIds)||!selection.artifactIds.length||selection.artifactIds.length>20
      ||new Set(selection.artifactIds).size!==selection.artifactIds.length)return null
    const task=read('tasks',selection.taskId,true)
    if(!task||taskScope(task)!==request.conversationId||task.ownerActorId!==source.actorId||task.status!=='completed'
      ||task.archivedAt||task.archiveRestoreHold||task.archiveRestore?.reviewRequired
      ||task.requirementRevision!==selection.requirementRevision||task.completion?.requirementRevision!==task.requirementRevision)return null
    const files=selection.artifactIds.map(id=>task.completion.result?.artifactFiles?.find(file=>file.artifact?.artifactId===id))
    return files.every(Boolean)?files:null
  }
  function isCrossChannelDestinationContext(context,source,conversationId){
    return !!activeChannelSource(context,conversationId)&&context.actorId===source.actorId&&context.sourceId!==source.sourceId
      &&Date.parse(context.receivedAt??context.timestamp)<=Date.parse(source.receivedAt??source.timestamp)
  }
  function crossChannelRequest(conversationId,eventId,destinationSourceId){
    const row=read('router_inbox',required(eventId),true)
    if(!row||row.conversationId!==conversationId||row.state!=='pending'||row.sharedHold||row.deliveryHold||row.suppressChannelOutcome)return null
    let sourceId,sourceVersion,effectId=row.id
    if(row.kind==='source.message'&&row.directRouter)({sourceId,messageVersion:sourceVersion}=row)
    else if(row.kind==='router.lookup.completed'){
      const lookup=projectedLookup(row)
      if(lookup?.state!=='completed')return null
      sourceId=lookup.sourceId;sourceVersion=lookup.messageVersion
    }else if(row.trackOutcome&&row.taskEventId){
      const task=read('tasks',row.taskId,true), event=readEvent(row.taskEventId)
      if(!outcomeBinding(task,event,conversationId)||event.suppressChannelOutcome)return null
      sourceId=outcomeOriginId(task)
      const source=sourceId&&read('sources',sourceId,true)
      if(!source||source.actorId!==task.ownerActorId||!task.sourceRefs.includes(sourceId))return null
      sourceVersion=source.version
      effectId=event.id
    }else return null
    const request={conversationId,eventId,sourceId,sourceVersion,effectId}
    if(!crossChannelSourceCurrent(request))return null
    const source=read('sources',sourceId),replacementScopeId=row.assessmentReplacement?.conversationId
    const replacementRecipient=row.assessmentReplacement?.replacementRecipient
    const target=replacementScopeId?{replacementScopeId,...replacementRecipient?{replacementRecipient}:{}}:{}
    if(destinationSourceId===undefined)return {request,source,...target}
    const context=read('sources',destinationSourceId,true)
    if(!isCrossChannelDestinationContext(context,source,conversationId))return null
    return {request:{...request,destinationSourceId,destinationSourceVersion:context.version},source,destinationSource:context,...target}
  }
  function assistanceIntentBinding(task,scope,intent){
    if(!task||intent.destinationScopeId===scope||!read('conversations',intent.destinationScopeId,true)||!viewExternalTask(task.taskId,scope))return
    const row=read('router_inbox',intent.eventId,true),event=row?.taskEventId&&readEvent(row.taskEventId)
    if(!row?.trackOutcome||row.taskId!==task.taskId||row.conversationId!==scope||row.sharedHold||row.deliveryHold
      ||!event||event.suppressChannelOutcome||(event.contextRevision??0)!==(task.contextRevision??0)
      ||!outcomeBinding(task,event,scope))return
    return {notificationId:crossChannelReplyId(event.id,intent.destinationScopeId),row}
  }
  function assistanceSendGapReason(task,scope,intent,binding){
    const notice=read('notifications',binding.notificationId,true)
    if(!notice)return 'not-recorded'
    if(notice.state==='delivered'&&!assistanceReceiptValid(task,scope,{notificationId:binding.notificationId,recipientActorId:intent.recipientActorId}))return 'recipient-or-request-mismatch'
    if(notice.state==='failed'&&notice.deliveryError?.knownNotSent===true&&notice.deliveryError.retryable===false)return 'known-not-sent'
  }
  function assistanceIntentValid(task,scope,intent){
    return crossChannelRequest(scope,intent.eventId)&&assistanceIntentBinding(task,scope,intent)?.notificationId
  }
  function assistanceReceiptValid(task,scope,{notificationId,recipientActorId}){
    const notice=read('notifications',notificationId,true),p=notice?.payload,request=p?.crossChannelRequest
    if(notice?.kind==='router-reply'){
      const binding=p?.completionBinding,event=binding?.eventId&&readEvent(binding.eventId)
      return notice.state==='delivered'&&!!notice.deliveredAt&&p.conversationId===scope&&!p.atAll
        &&binding?.taskId===task.taskId&&binding.commandId===task.completion?.commandId
        &&!!event&&(event.contextRevision??0)===(task.contextRevision??0)&&outcomeBinding(task,event,scope)
        &&(p.recipientActorIds?.includes(recipientActorId)||p.replyToActorId===recipientActorId)
    }
    if(notice?.kind!=='cross-channel-reply'||notice.state!=='delivered'||!notice.deliveredAt
      ||request?.conversationId!==scope||!request.eventId||!crossChannelSourceCurrent(request)
      ||p.artifact||p.crossChannelFileSelection||p.atAll)return false
    const row=read('router_inbox',request.eventId,true),event=row?.taskEventId&&readEvent(row.taskEventId)
    return !!(row?.trackOutcome&&row.taskId===task.taskId&&row.conversationId===scope
      &&event&&event.id===request.effectId&&(event.contextRevision??0)===(task.contextRevision??0)
      &&outcomeBinding(task,event,scope)
      &&(p.channelDestination?.type==='chat'?p.actorId===recipientActorId
        :p.channelDestination?.type==='chat-room'&&p.recipientActorIds?.includes(recipientActorId)))
  }
  function assertCrossChannelReply(id,p,generation,assessmentDelivery){
    const request=p.crossChannelRequest,d=p.channelDestination
    if(!request||!d)fail('ROUTER_CROSS_CHANNEL_REPLY_INVALID')
    conversationOf({conversationId:request.conversationId,generation})
    const current=crossChannelRequest(request.conversationId,request.eventId,request.destinationSourceId)
    const group=d.type==='chat-room',recipients=p.recipientActorIds
    const files=p.crossChannelFileSelection&&current?crossChannelFiles(request,current.source,p.crossChannelFileSelection):undefined
    if(!current||digest(request)!==digest(current.request)||typeof p.destinationName!=='string'||!p.destinationName.trim()
      ||p.conversationId===request.conversationId||typeof p.conversationId!=='string'||typeof p.text!=='string'||!p.text.trim()
      ||typeof d.channelId!=='string'||typeof d.conversationId!=='string'||!['chat','chat-room'].includes(d.type)
      ||p.crossChannelTargetKey!==undefined&&(typeof p.crossChannelTargetKey!=='string'||!/^[a-f0-9]{64}$/.test(p.crossChannelTargetKey))
      ||(group?p.actorId!==undefined:typeof p.actorId!=='string'||recipients?.length||p.atAll)
      ||!Array.isArray(recipients)||recipients.some(actor=>typeof actor!=='string'||!actor)||new Set(recipients).size!==recipients.length
      ||p.atAll!==undefined&&p.atAll!==true||p.atAll&&(recipients.length||p.replyToMessageId)
      ||(p.replyToMessageId!==undefined?(typeof p.replyToMessageId!=='string'||typeof p.replyToActorId!=='string'||!Number.isSafeInteger(p.crossChannelQuoteVersion)||p.crossChannelQuoteVersion<1)
        :p.replyToActorId!==undefined||p.crossChannelQuoteVersion!==undefined)
      ||p.sourceId||p.sourceRef||p.sourceMessageId||p.taskDelivery||p.completionBinding||p.blockedBinding
      ||(p.crossChannelFileSelection?(!files||digest(files)!==digest(p.artifactFiles??null)):p.artifactFiles!==undefined)
      ||id!==reassessedReplyId(crossChannelReplyId(request.effectId,p.conversationId),assessmentDelivery?.replacementId))
      fail('ROUTER_CROSS_CHANNEL_REPLY_INVALID')
  }
  function assertReplySource({conversationId,generation,sourceId,messageVersion}) {
    conversationOf({conversationId,generation})
    sourceOf({conversationId,sourceId,messageVersion})
  }
  return {scheduledRunSources,command,query,dependenciesReady,taskEvent,taskMutation,assertReplySource,assertScheduleReply,assertCrossChannelReply,assertAssessmentEffect,assessmentDeliveryStatus,requeueAssessmentDelivery,crossChannelSourceCurrent,routeSource,checkTeamOutcome,endChangedReuse,taskScope,outcomeBinding}
}
