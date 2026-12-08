import {createHash,randomUUID} from 'node:crypto'
import {availableParallelism} from 'node:os'
import {containsSecret} from '../memory/format.js'
import {readInProgressProcess} from './external-progress-reader-process.js'

const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex')
const fail=code=>{throw Object.assign(Error(code),{code})}
const name=value=>typeof value==='string'&&/^[a-z][a-z0-9-]{0,63}$/.test(value)
const text=(value,max)=>typeof value==='string'&&value.trim().length>0&&value.length<=max&&!containsSecret(value)
const stamp=value=>{
  if(typeof value!=='string'||!Number.isFinite(Date.parse(value)))fail('ROUTER_PROGRESS_TIME_INVALID')
  return new Date(value).toISOString()
}
export const followUpWaitKinds=['reply','prerequisite','scheduled']
export const progressGoalKey=task=>hash([task.objective,task.title,task.requirements,task.request])
const zonedStamp=value=>{
 if(typeof value!=='string'||!/(?:Z|[+-]\d{2}:\d{2})$/u.test(value))fail('ROUTER_PROGRESS_TIME_INVALID')
 return stamp(value)
}
const version=task=>[task.requirementRevision,task.controlRevision,task.contextRevision??0]
const drainSize=100
const readerConcurrency=Math.min(8,Math.max(1,availableParallelism()))
const group=watch=>hash([watch.conversationId,watch.actorId,watch.reader,watch.target])
const openTask=task=>!!task&&task.control==='active'&&!task.archivedAt
  &&!task.archiveRestoreHold&&!task.archiveRestore?.reviewRequired&&
  (task.status==='active'||task.status==='completed'&&!task.completion?.goalDeliveredAt&&!task.completion?.internalSettledAt)
const nextStepRecord=value=>{
 if(value===null)return null
 if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(key=>!['action','owner','expectedAt','estimated','waitingFor','waitKind','assistanceReceipt','assistanceIntent'].includes(key))
   ||!text(value.action,700)||!text(value.owner,200)||typeof value.estimated!=='boolean'
   ||value.waitingFor!==undefined&&!text(value.waitingFor,700)
   ||value.waitKind!==undefined&&!text(value.waitKind,80))fail('ROUTER_PROGRESS_INVALID')
 const intent=value.assistanceIntent
 if(intent!==undefined&&(value.waitKind!=='reply'||value.assistanceReceipt!==undefined||!intent||typeof intent!=='object'||Array.isArray(intent)
   ||Object.keys(intent).some(key=>!['eventId','destinationScopeId','recipientActorId'].includes(key))
   ||!text(intent.eventId,300)||!text(intent.destinationScopeId,300)||!text(intent.recipientActorId,250)))fail('ROUTER_PROGRESS_INVALID')
 const proof=value.assistanceReceipt
 if(proof!==undefined&&(value.waitKind!=='reply'||!proof||typeof proof!=='object'||Array.isArray(proof)
   ||Object.keys(proof).some(key=>!['notificationId','recipientActorId'].includes(key))
   ||!text(proof.notificationId,300)||!text(proof.recipientActorId,250)))fail('ROUTER_PROGRESS_INVALID')
 return {...value,action:value.action.trim(),owner:value.owner.trim(),expectedAt:zonedStamp(value.expectedAt)}
}
// A planned step survives wake/reopen and excludes scheduling metadata.
const stepIdentity=step=>{
 const canonical=value=>value?.normalize('NFKC').trim().replace(/\s+/gu,' ')
 return step?hash([canonical(step.action),canonical(step.owner),canonical(step.waitingFor),step.waitKind,...step.assistanceReceipt?[step.assistanceReceipt.notificationId,step.assistanceReceipt.recipientActorId]:[]]):null
}
const collaborationRecord=value=>{
 if(!Array.isArray(value)||value.length>20)fail('ROUTER_PROGRESS_INVALID')
 return value.map(entry=>{
   if(!entry||typeof entry!=='object'||Array.isArray(entry)
     ||Object.keys(entry).some(key=>!['name','responsibility','actorId'].includes(key))
     ||!text(entry.name,200)||!text(entry.responsibility,500)
     ||entry.actorId!==undefined&&!text(entry.actorId,250))fail('ROUTER_PROGRESS_INVALID')
   return {name:entry.name.trim(),responsibility:entry.responsibility.trim(),
     ...(entry.actorId!==undefined?{actorId:entry.actorId.trim()}:{})}
 })
}
const sameVersion=(a,b)=>Array.isArray(a)&&a.length===3&&a.every((part,i)=>part===b?.[i])
const newState=(task,watch)=>openTask(task)&&task.ownerActorId===watch.actorId&&sameVersion(version(task),watch.taskVersion)
const stillRelevant=(task,watch)=>openTask(task)&&task.ownerActorId===watch.actorId
 &&(sameVersion(version(task),watch.taskVersion)||watch.goalKey===progressGoalKey(task)&&watch.taskVersion[2]===(task.contextRevision??0))

export const externalProgressSchema=`
CREATE TABLE IF NOT EXISTS dynamic_external_progress(
 id TEXT PRIMARY KEY, scope TEXT NOT NULL, due TEXT NOT NULL, flight TEXT, read_key TEXT NOT NULL, body TEXT NOT NULL CHECK(json_valid(body))
);
CREATE INDEX IF NOT EXISTS dynamic_external_progress_due ON dynamic_external_progress(scope,due,id) WHERE flight IS NULL;
CREATE INDEX IF NOT EXISTS dynamic_external_progress_clock ON dynamic_external_progress(due,id) WHERE flight IS NULL;
CREATE INDEX IF NOT EXISTS dynamic_external_progress_task ON dynamic_external_progress(scope,json_extract(body,'$.taskId'),due,id);
CREATE INDEX IF NOT EXISTS dynamic_external_progress_flight_page ON dynamic_external_progress(flight,id) WHERE flight IS NOT NULL;
CREATE INDEX IF NOT EXISTS dynamic_external_progress_key ON dynamic_external_progress(read_key,flight) WHERE flight IS NOT NULL;
CREATE TABLE IF NOT EXISTS dynamic_external_progress_read(
 id TEXT PRIMARY KEY, read_key TEXT NOT NULL, result TEXT, completed_at TEXT
);
CREATE INDEX IF NOT EXISTS dynamic_external_read_active ON dynamic_external_progress_read(read_key) WHERE completed_at IS NULL;
CREATE INDEX IF NOT EXISTS dynamic_external_read_completed ON dynamic_external_progress_read(completed_at);
CREATE TABLE IF NOT EXISTS dynamic_external_progress_round(
 id TEXT PRIMARY KEY, read_id TEXT NOT NULL REFERENCES dynamic_external_progress_read(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS dynamic_external_round_read ON dynamic_external_progress_round(read_id);
CREATE TABLE IF NOT EXISTS dynamic_external_progress_consumed(
 read_id TEXT NOT NULL, task_id TEXT NOT NULL, PRIMARY KEY(read_id,task_id)
);
CREATE TABLE IF NOT EXISTS dynamic_task_progress_followup(
 task_id TEXT PRIMARY KEY, body TEXT NOT NULL CHECK(json_valid(body))
);
`

// Persist addresses and evidence, not business decisions. All timing and
// disposition inputs originate with the Router; no provider runs on a clock.
export function createExternalProgressLedger({db,changed,conversationOf,taskFor,viewTask,enqueue,reviewEvidenceKey,assistanceReceiptValid,assistanceIntentValid,deliveryWindow=()=>({}),dueTaskForRound}){
 const read=id=>{const row=db.prepare('SELECT body FROM dynamic_external_progress WHERE id=?').get(id);return row&&JSON.parse(row.body)}
 const save=w=>db.prepare(`INSERT INTO dynamic_external_progress(id,scope,due,flight,read_key,body) VALUES (?,?,?,?,?,?)
 ON CONFLICT(id) DO UPDATE SET due=excluded.due,flight=excluded.flight,read_key=excluded.read_key,body=excluded.body`).run(w.id,w.conversationId,w.nextAt,w.flight?.id??null,group(w),JSON.stringify(w))
 const valid=w=>newState(viewTask(w.taskId,w.conversationId),w)
 const scoped=(id,scope)=>{const w=read(id);if(!w||w.conversationId!==scope)fail('ROUTER_PROGRESS_SCOPE');return w}
 const exposed=({actorId,flight,incarnation,goalKey,evidenceFlight,failureFlight,lastReadId,continuationEvidenceId,continuationEvidenceAt,continuationEvidenceLease,...w})=>({...w,checking:!!flight,current:valid({actorId,...w})})
 const namespace='router.external-progress.'
 const followUp=(task,scope,savedBody)=>{
   if(!task)return
   const body=savedBody??db.prepare('SELECT body FROM dynamic_task_progress_followup WHERE task_id=?').get(task.taskId)?.body
   if(!body)return
   const {reminderSent,operatorCheck,...follow}=JSON.parse(body)
   if(follow.conversationId!==scope)return
   return {...follow,
     nextAt:follow.taskVersion[0]===task.requirementRevision?follow.nextAt:undefined,
     nextStep:(openTask(task)||task.control==='paused'&&openTask({...task,control:'active'}))&&!task.completion?.internalSettledAt&&sameVersion(follow.taskVersion,version(task))?follow.nextStep:undefined,
     collaborators:follow.taskGoal===progressGoalKey(task)?follow.collaborators:undefined,
     investigation:sameVersion(follow.taskVersion,version(task))?follow.investigation:undefined,
     deliveryAt:follow.deliveryRequirement===task.requirementRevision?follow.deliveryAt:undefined}
 }
 const setFollowUp=(taskId,record)=>db.prepare(`INSERT INTO dynamic_task_progress_followup(task_id,body) VALUES (?,?)
   ON CONFLICT(task_id) DO UPDATE SET body=CASE
     WHEN json_extract(body,'$.reminderSent')=1
       AND json_extract(body,'$.taskVersion')=json_extract(excluded.body,'$.taskVersion')
       AND json_extract(body,'$.nextStep.expectedAt')=json_extract(excluded.body,'$.nextStep.expectedAt')
       AND json_extract(body,'$.nextStep.action')=json_extract(excluded.body,'$.nextStep.action')
       AND json_extract(body,'$.nextStep.owner')=json_extract(excluded.body,'$.nextStep.owner')
       AND json_extract(body,'$.nextStep.assistanceReceipt') IS json_extract(excluded.body,'$.nextStep.assistanceReceipt')
       AND json_extract(body,'$.nextStep.assistanceIntent') IS json_extract(excluded.body,'$.nextStep.assistanceIntent')
     THEN json_set(excluded.body,'$.reminderSent',1) ELSE json_remove(excluded.body,'$.reminderSent') END`)
   .run(taskId,JSON.stringify(record))
 const consumed=(readId,taskId)=>!!readId&&!!db.prepare('SELECT 1 FROM dynamic_external_progress_consumed WHERE read_id=? AND task_id=?').get(readId,taskId)
 const readJob=id=>db.prepare('SELECT id,read_key,result,completed_at FROM dynamic_external_progress_read WHERE id=?').get(id)
 const roundRead=db.prepare('SELECT read_id AS id FROM dynamic_external_progress_round WHERE id=?')
 const bindRound=db.prepare('INSERT INTO dynamic_external_progress_round(id,read_id) VALUES (?,?)')
 function applyReading(w,result,now){
   const {flight,...rest}=w,task=viewTask(w.taskId,w.conversationId)
   if(!stillRelevant(task,w)){save({...rest,lastCheck:{status:'stale',at:now}});return}
   const ok=result.status==='complete',updated=ok&&w.cursor!==result.cursor,failures=ok?0:w.failures+1
   const next={...rest,lastReadId:flight.id,nextAt:ok?flight.nextAt:flight.retryAt,failures,lastCheck:{at:now,status:ok?(updated?'changed':'unchanged'):result.status}}
   const failureDue=!ok&&failures===flight.notifyFailureAfter
   if(ok)next.cursor=result.cursor
   const continuationEvidenceId=updated?hash([group(w),result.cursor]):undefined
   if(continuationEvidenceId&&!flight.readPredatesLease&&(flight.leaseEpoch??0)===(task.leaseEpoch??0))
     Object.assign(next,{continuationEvidenceId,continuationEvidenceAt:now,continuationEvidenceLease:flight.leaseEpoch??0})
   save(next)
   if(updated||failureDue)return {watchId:w.id,taskId:w.taskId,revision:w.revision,incarnation:w.incarnation,readId:flight.id,
     leaseEpoch:flight.leaseEpoch??task.leaseEpoch??0,...flight.readPredatesLease?{readPredatesLease:true}:{},taskVersion:flight.taskVersion??w.taskVersion,status:next.lastCheck.status}
 }
 function notify(scope,id,round,deliveries,result,now){
   if(!deliveries.length)return
   const window=deliveryWindow(scope,round,Date.parse(now))
   const event=enqueue(scope,id,{kind:'router.external-progress.completed',selfCheck:window,
     externalProgress:{observations:deliveries,...result.evidence?{evidence:result.evidence}:{}}})
   return {eventId:event.id,conversationId:scope,...window.readyAt!==undefined?{readyAt:window.readyAt}:{}}
 }
 return {
  followUp,
  normalizeNextStep:nextStepRecord,
  reminderMetadata(taskId,savedBody){
   const body=savedBody??db.prepare('SELECT body FROM dynamic_task_progress_followup WHERE task_id=?').get(taskId)?.body
   if(body){const {reminderSent,operatorCheck}=JSON.parse(body);return {reminderSent,operatorCheck}}
   return {}
  },
  scheduleOperatorCheck(task,scope,nextStep){
   const prior=followUp(task,scope)
   setFollowUp(task.taskId,{...prior,conversationId:scope,taskVersion:version(task),taskGoal:progressGoalKey(task),
    ...reviewEvidenceKey?{plannedEvidenceKey:reviewEvidenceKey(task,scope)}:{},
    nextStep:nextStepRecord(nextStep),continuationStep:stepIdentity(nextStep),operatorCheck:true})
  },
  markReminderSent(taskId){
   db.prepare("UPDATE dynamic_task_progress_followup SET body=json_set(body,'$.reminderSent',1) WHERE task_id=?").run(taskId)
  },
  continuationStep(task,scope){
   const follow=followUp(task,scope)
   return follow?.taskGoal===progressGoalKey(task)?follow.continuationStep??stepIdentity(follow.nextStep):null
  },
  observationIdentity(observation){
   if(!observation.readId)return
   const row=readJob(observation.readId)
   const result=row?.result&&JSON.parse(row.result)
   return result?.status==='complete'?hash([row.read_key,result.cursor]):observation.readId
  },
  continuationEvidence(task,scope){
   const row=db.prepare(`SELECT json_extract(body,'$.continuationEvidenceId') AS id,
      json_extract(body,'$.continuationEvidenceLease') AS leaseEpoch FROM dynamic_external_progress
     WHERE scope=? AND json_extract(body,'$.taskId')=? AND json_extract(body,'$.goalKey')=?
       AND json_extract(body,'$.taskVersion[2]')=? AND json_extract(body,'$.continuationEvidenceId') IS NOT NULL
     ORDER BY json_extract(body,'$.continuationEvidenceAt') DESC,id LIMIT 1`).get(scope,task.taskId,progressGoalKey(task),task.contextRevision??0)
   return row
  },
  consumeReading(evidence){
   if(!evidence.readId)return
   if(!db.prepare('INSERT OR IGNORE INTO dynamic_external_progress_consumed(read_id,task_id) VALUES (?,?)')
     .run(evidence.readId,evidence.taskId).changes)fail('ROUTER_SELF_CHECK_ALREADY_RESUMED')
  },
  setDelivery(task,scope,{deliveryAt,deliveryAtEstimated,followUpAt,nextStep}){
   if(typeof deliveryAtEstimated!=='undefined'&&typeof deliveryAtEstimated!=='boolean')fail('ROUTER_PROGRESS_INVALID')
   const goal=progressGoalKey(task),collaborators=followUp(task,scope)?.collaborators
   setFollowUp(task.taskId,{conversationId:scope,taskVersion:version(task),taskGoal:goal,
     ...collaborators!==undefined?{collaborators}:{},
     ...(nextStep||followUpAt)&&reviewEvidenceKey?{plannedEvidenceKey:reviewEvidenceKey(task,scope)}:{},
     ...nextStep!==undefined?{nextStep:nextStepRecord(nextStep),continuationStep:stepIdentity(nextStep)}:{},
     ...followUpAt!==undefined?{nextAt:zonedStamp(followUpAt)}:{},
     ...deliveryAt!==undefined?{deliveryAt:zonedStamp(deliveryAt),deliveryGoal:goal,deliveryRequirement:task.requirementRevision,
       ...deliveryAtEstimated===true?{deliveryAtEstimated:true}:{}}:{}})
  },
  carryTiming(task,{sameGoal,previousRequirementRevision}){
   if(!sameGoal)return
   // This transition is already authorized and scoped by the task mutation.
   const row=db.prepare('SELECT body FROM dynamic_task_progress_followup WHERE task_id=?').get(task.taskId)
   if(!row)return
   const saved=JSON.parse(row.body)
   const goal=progressGoalKey(task)
   if(saved.taskVersion[0]!==previousRequirementRevision||saved.taskGoal!==goal)return
   setFollowUp(task.taskId,{...saved,taskVersion:version(task),investigation:undefined,nextStep:undefined,
     continuationStep:saved.continuationStep??stepIdentity(saved.nextStep),
     deliveryRequirement:saved.deliveryRequirement===previousRequirementRevision&&saved.deliveryGoal===goal?task.requirementRevision:saved.deliveryRequirement})
  },
  bindInvestigation(task,scope,{taskId,eventId,occurrenceAt,plannedAt}){
   const prior=followUp(task,scope)
   const deadline=['scheduled','external-progress'].includes(prior?.nextStep?.waitKind)?plannedAt??occurrenceAt:prior?.nextAt
   if(!openTask(task)||!deadline||deadline>occurrenceAt||prior.investigation?.deadline===deadline)fail('ROUTER_PROGRESS_REASSESSMENT_STALE')
   setFollowUp(task.taskId,{...prior,investigation:{taskId,eventId,deadline}})
   return deadline
  },
  reassessmentView(parent,scope,proof){
   if(!openTask(parent)||!viewTask(parent.taskId,scope)
     ||!(sameVersion(version(parent),proof.taskVersion)||proof.goalKey===progressGoalKey(parent)&&proof.taskVersion[2]===(parent.contextRevision??0)))return
   return {taskId:parent.taskId,investigationTaskId:proof.investigationTaskId,taskVersion:proof.taskVersion,
     canContinue:sameVersion(version(parent),proof.taskVersion)&&(parent.leaseEpoch??0)===proof.leaseEpoch,leaseEpoch:proof.leaseEpoch,deadline:proof.deadline}
  },
  command(kind,a,commandId){
   if(!kind.startsWith(namespace))return
   const action=kind.slice(namespace.length)
   if(!['finish','drain'].includes(action))conversationOf(a)
   if(action==='follow-up'){
    const task=taskFor(a.taskId,a.conversationId)
    if(!(openTask(task)||task?.control==='paused'&&openTask({...task,control:'active'}))||task.completion?.internalSettledAt||!sameVersion(a.taskVersion,version(task)))fail('ROUTER_PROGRESS_TASK_STALE')
    if(a.nextAt===undefined&&a.deliveryAt===undefined&&a.nextStep===undefined&&a.collaborators===undefined||a.deliveryAtEstimated!==undefined&&(typeof a.deliveryAtEstimated!=='boolean'||typeof a.deliveryAt!=='string'))fail('ROUTER_PROGRESS_INVALID')
    const prior=followUp(task,a.conversationId)
    const record={...prior,conversationId:a.conversationId,taskVersion:a.taskVersion,taskGoal:progressGoalKey(task),
      ...a.collaborators!==undefined?{collaborators:collaborationRecord(a.collaborators)}:{},
      ...(a.nextAt!==undefined||a.nextStep!==undefined)&&reviewEvidenceKey?{plannedEvidenceKey:reviewEvidenceKey(task,a.conversationId)}:{},
      ...a.nextStep!==undefined?{nextStep:nextStepRecord(a.nextStep),continuationStep:a.nextStep?stepIdentity(a.nextStep):prior?.continuationStep}:{},
      ...(a.nextAt===undefined?{}:{nextAt:zonedStamp(a.nextAt)}),
      ...(a.deliveryAt===undefined?{}:{deliveryAt:a.deliveryAt===null?null:zonedStamp(a.deliveryAt),deliveryGoal:progressGoalKey(task),deliveryRequirement:task.requirementRevision,deliveryAtEstimated:a.deliveryAtEstimated===true})}
    const intent=record.nextStep?.assistanceIntent
    if(intent&&(a.nextStep!==undefined||a.collaborators!==undefined)){
      if(!record.collaborators?.some(person=>person.actorId===intent.recipientActorId&&person.name===record.nextStep.owner)
        ||!(record.assistanceExpectedNotificationId=assistanceIntentValid?.(task,a.conversationId,intent)))fail('ROUTER_ASSISTANCE_INTENT_UNVERIFIED')
      if(hash(intent)!==hash(prior?.nextStep?.assistanceIntent??null)){
        record.assistanceRegisteredAt=new Date().toISOString()
        delete record.assistanceMissingSeenAt
        delete record.assistanceNoticeId
      }
    }else if(!intent){
      delete record.assistanceRegisteredAt
      delete record.assistanceExpectedNotificationId
      delete record.assistanceMissingSeenAt
      delete record.assistanceNoticeId
    }
    if(record.nextStep?.assistanceReceipt&&(a.nextStep!==undefined||a.collaborators!==undefined)){
      const proof=record.nextStep.assistanceReceipt
      if(!record.collaborators?.some(person=>person.actorId===proof.recipientActorId&&person.name===record.nextStep.owner)
        ||prior?.nextStep?.assistanceIntent&&(prior.assistanceExpectedNotificationId!==proof.notificationId
          ||prior.nextStep.assistanceIntent.recipientActorId!==proof.recipientActorId)
        ||!assistanceReceiptValid?.(task,a.conversationId,proof))fail('ROUTER_ASSISTANCE_RECEIPT_UNVERIFIED')
    }
    setFollowUp(task.taskId,record)
    return changed({taskId:task.taskId,reassessAt:record.nextAt??null,deliveryAt:record.deliveryAt??null,...record.nextStep?{nextStep:record.nextStep}:{},...record.collaborators!==undefined?{collaborators:record.collaborators}:{},...record.deliveryAtEstimated===true&&record.deliveryAt?{deliveryAtEstimated:true}:{}})
   }
   if(action==='put'){
    const task=taskFor(a.taskId,a.conversationId),id='external-progress:'+hash([a.conversationId,a.taskId,a.key]),prior=read(id)
    if(!task||!name(a.reader)||!text(a.key,100)||!text(a.target,500)||!text(a.waitingFor,700)
      ||a.cursor!==undefined&&!text(a.cursor,400)||hash(a.taskVersion)!==hash(version(task)))fail('ROUTER_PROGRESS_INVALID')
    if((prior?.revision??0)!==a.expectedRevision)fail('ROUTER_PROGRESS_REVISION_STALE')
    const same=prior&&prior.reader===a.reader&&prior.target===a.target&&prior.actorId===task.ownerActorId
      &&prior.waitingFor===a.waitingFor&&(sameVersion(prior.taskVersion,a.taskVersion)
        ||prior.goalKey===progressGoalKey(task)&&prior.taskVersion[2]===a.taskVersion[2])
    const cursor=a.cursor??(same?prior.cursor:undefined)
    const watch={id,conversationId:a.conversationId,taskId:a.taskId,actorId:task.ownerActorId,key:a.key,reader:a.reader,
      target:a.target,waitingFor:a.waitingFor,goalKey:progressGoalKey(task),nextAt:stamp(a.nextAt),taskVersion:a.taskVersion,revision:(prior?.revision??0)+1,incarnation:same?prior.incarnation:commandId,
      ...(cursor===undefined?{}:{cursor}),failures:same?prior.failures:0,
      ...(same&&prior.flight?{flight:{...prior.flight,nextAt:stamp(a.nextAt)}}:{}),...(same&&prior.lastCheck?{lastCheck:prior.lastCheck,lastReadId:prior.lastReadId,continuationEvidenceId:prior.continuationEvidenceId,continuationEvidenceAt:prior.continuationEvidenceAt,continuationEvidenceLease:prior.continuationEvidenceLease}:{})}
    if(!valid(watch))fail('ROUTER_PROGRESS_TASK_STALE')
    save(watch);return changed({watch:exposed(watch)})
   }
   if(action==='remove'){
    const w=scoped(a.watchId,a.conversationId)
    if(w.revision!==a.expectedRevision)fail('ROUTER_PROGRESS_REVISION_STALE')
    db.prepare('DELETE FROM dynamic_external_progress WHERE id=?').run(w.id)
    return changed({removed:true})
   }
   if(action==='claim'){
    const now=stamp(a.now),nextAt=stamp(a.nextAt),retryAt=stamp(a.retryAt)
    if(nextAt<=now||retryAt<=now||!Array.isArray(a.watchIds)||!a.watchIds.length||a.watchIds.length>200||
      new Set(a.watchIds).size!==a.watchIds.length||!Number.isSafeInteger(a.notifyFailureAfter)||a.notifyFailureAfter<1||a.notifyFailureAfter>100)
      fail('ROUTER_PROGRESS_INVALID')
    const flights=new Map(),cached=new Map(),skipped=[],notifications=[]
    const round=a.roundId??commandId
    const dueTaskId=a.roundId&&dueTaskForRound?.(a.conversationId,round)
    // Completed reads are reused only within their round. Drop old payloads on admission.
    const expired=db.prepare(`SELECT id FROM dynamic_external_progress_read WHERE completed_at<?
      AND NOT EXISTS(SELECT 1 FROM dynamic_external_progress w WHERE w.flight=dynamic_external_progress_read.id)
      ORDER BY completed_at LIMIT ?`).all(new Date(Date.parse(now)-86400000).toISOString(),drainSize)
    for(const {id} of expired){
      db.prepare('DELETE FROM dynamic_external_progress_round WHERE read_id=?').run(id)
      db.prepare('DELETE FROM dynamic_external_progress_read WHERE id=?').run(id)
    }
    for(const id of a.watchIds){
      const w=scoped(id,a.conversationId)
      if(w.flight||w.nextAt>now||!valid(w)){skipped.push(id);continue}
      // A common physical read may serve multiple watches, but only the
      // same-task watch is a callback for this versioned task reminder.
      const watchRound=dueTaskId&&w.taskId!==dueTaskId?'external-sibling-round:'+hash([a.conversationId,round]):round
      const readKey=group(w),roundKey=hash([round,readKey]),joined=roundRead.get(roundKey)
      const running=!joined&&db.prepare('SELECT id FROM dynamic_external_progress_read WHERE read_key=? AND completed_at IS NULL').get(readKey)
      const task=viewTask(w.taskId,w.conversationId),prior=(joined??running)?.id
      const job=prior?readJob(prior):undefined,saved=job?.result?JSON.parse(job.result):undefined
      const leaseEpoch=task?.leaseEpoch??0
      // A later subscriber can see cached evidence without binding it to a Work
      // lease started after the original read was admitted.
      const readPredatesLease=!!prior&&leaseEpoch>0&&!(task.leaseClaimedAt&&saved?.requestedAt&&task.leaseClaimedAt<saved.requestedAt)
      const flight={id:prior??'external-read:'+hash([commandId,readKey]),round:watchRound,nextAt,retryAt,notifyFailureAfter:a.notifyFailureAfter,
        taskVersion:w.taskVersion,leaseEpoch,...readPredatesLease?{readPredatesLease:true}:{}}
      if(!joined){
        if(!running){
          db.prepare('INSERT INTO dynamic_external_progress_read(id,read_key,result) VALUES (?,?,?)').run(flight.id,readKey,JSON.stringify({requestedAt:now}))
          flights.set(flight.id,{id:flight.id,conversationId:w.conversationId,actorId:w.actorId,reader:w.reader,target:w.target})
        }
        bindRound.run(roundKey,flight.id)
      }
      if(w.lastReadId===flight.id){skipped.push(id);continue}
      const existing=job?.completed_at&&saved
      if(existing){
        const cacheKey=hash([flight.id,watchRound]),batch=cached.get(cacheKey)??{round:watchRound,id:flight.id,result:existing,deliveries:[]}
        const delivery=applyReading({...w,flight},batch.result,now)
        if(delivery)batch.deliveries.push(delivery)
        cached.set(cacheKey,batch)
      }else save({...w,flight})
    }
    for(const {id,round:watchRound,result,deliveries} of cached.values()){
      const event=notify(a.conversationId,'external-cached:'+hash([id,commandId,...watchRound===round?[]:[watchRound]]),watchRound,deliveries,result,now)
      if(event)notifications.push(event)
    }
    return changed({flights:[...flights.values()],skipped,notifications,...a.requestHash?{requestHash:a.requestHash}:{}})
   }
   if(action==='finish'){
    const job=readJob(a.flightId)
    if(job?.completed_at)return changed({stored:true})
    const now=stamp(a.now),ok=a.status==='complete'&&text(a.cursor,400)&&text(a.evidence,1800)
    const requestedAt=job?.result?JSON.parse(job.result).requestedAt:undefined
    const result={...ok?{status:'complete',cursor:a.cursor,evidence:a.evidence}:{status:a.status==='incomplete'?'incomplete':'unavailable'},
      ...requestedAt?{requestedAt}:{}}
    // Persist the provider result first. Chunk transactions can resume from it
    // after interruption, without reading the remote object again.
    db.prepare('UPDATE dynamic_external_progress_read SET result=?,completed_at=? WHERE id=?')
      .run(JSON.stringify(result),now,a.flightId)
    return changed({stored:true})
   }
   if(action==='drain'){
    const job=readJob(a.flightId)
    // The only pending watches without a job row come from the previous ledger.
    const result=job?.result?JSON.parse(job.result):{status:'unavailable'}
    if(job&&!job.completed_at)fail('ROUTER_PROGRESS_READ_PENDING')
    const now=job?.completed_at??stamp(a.now),groups=new Map()
    const pending=db.prepare('SELECT body FROM dynamic_external_progress WHERE flight=? ORDER BY id LIMIT ?').all(a.flightId,drainSize+1)
    for(const {body} of pending.slice(0,drainSize)){
      const w=JSON.parse(body),round=w.flight.round??a.flightId,row=applyReading(w,result,now)
      if(!row)continue
      const batch=groups.get(round)??{scope:w.conversationId,deliveries:[]}
      batch.deliveries.push(row);groups.set(round,batch)
    }
    return changed({more:pending.length>drainSize,notifications:[...groups].flatMap(([round,{scope,deliveries}])=>
      notify(scope,'external-chunk:'+hash([a.flightId,round,deliveries[0].watchId]),round,deliveries,result,new Date().toISOString())??[])})
   }
   fail('ROUTER_PROGRESS_INVALID')
  },
  query(q){
   if(!q.kind.startsWith(namespace))return
   if(q.kind===namespace+'timing'){
    const task=viewTask(q.taskId,q.conversationId)
    const follow=followUp(task,q.conversationId)
    return {deliveryAt:follow?.deliveryAt??null,reassessAt:follow?.nextAt??null,...follow?.nextStep?{nextStep:follow.nextStep}:{},...follow?.deliveryAt&&follow.deliveryAtEstimated===true?{deliveryAtEstimated:true}:{}}
   }
   if(q.kind===namespace+'pending'){
    return db.prepare('SELECT id FROM dynamic_external_progress_read WHERE completed_at IS NULL UNION SELECT flight AS id FROM dynamic_external_progress WHERE flight IS NOT NULL').all().map(row=>row.id)
   }
   if(q.kind===namespace+'flight-current'){
    for(const {body} of db.prepare('SELECT body FROM dynamic_external_progress WHERE flight=?').iterate(q.flightId))
      if(valid(JSON.parse(body)))return true
    return false
   }
   if(q.kind===namespace+'get')return exposed(scoped(q.watchId,q.conversationId))
   if(q.kind===namespace+'due'||q.kind===namespace+'task'){
    const byTask=q.kind===namespace+'task'
    const args=[q.conversationId,byTask?q.taskId:stamp(q.now)]
    if(q.cursor){
      if(typeof q.cursor.id!=='string')fail('ROUTER_PROGRESS_CURSOR_INVALID')
      args.push(stamp(q.cursor.nextAt),q.cursor.id)
    }
    const rows=db.prepare(`SELECT body FROM dynamic_external_progress WHERE scope=? AND ${byTask?"json_extract(body,'$.taskId')=?":'flight IS NULL AND due<=?'}
      ${q.cursor?'AND (due,id)>(?,?)':''} ORDER BY due,id LIMIT 201`).all(...args)
    const page=rows.slice(0,200).map(({body})=>exposed(JSON.parse(body))),last=page.at(-1)
    return {watches:page,nextCursor:rows.length>200?{nextAt:last.nextAt,id:last.id}:null}
   }
  },
  project(event){
   if(!event.externalProgress)return
   const observations=event.externalProgress.observations.flatMap(({incarnation,readPredatesLease,...row})=>{
    const w=read(row.watchId)
    if(!w||w.conversationId!==event.conversationId||w.incarnation!==incarnation||!stillRelevant(viewTask(w.taskId,w.conversationId),w))return []
    return [{...row,canContinue:!readPredatesLease&&!consumed(row.readId,row.taskId)&&sameVersion(row.taskVersion,w.taskVersion)&&valid(w)&&(viewTask(w.taskId,w.conversationId)?.leaseEpoch??0)===row.leaseEpoch}]
   })
   return {observations,...observations.length&&event.externalProgress.evidence?{evidence:event.externalProgress.evidence}:{}}
  },
 }
}

export function createExternalProgressJobs({ctx,command,query,wake}){
 const queues=new Map(),jobs=ctx.get('jobs'),channels=ctx.get('channels')
 const active=new Set(),submissions=new Set(),admitting=new Set(),physicalReads=new Map()
 const report=error=>jobs.warn?.(error?.code??'ROUTER_PROGRESS_ADMISSION_FAILED')
 const notify=rows=>{if(!closed)for(const row of rows??[])wake(row.conversationId,row.readyAt)}
 let closed=false,recovering,closing
 const assertOpen=()=>{if(closed)fail('ROUTER_PROGRESS_CLOSED')}
 const turn=()=>new Promise(resolve=>setImmediate(resolve))
 const finish=async(id,status,value)=>{
  const complete=status==='complete'&&text(value?.cursor,400)&&text(value?.evidence,1800)
  const now=new Date().toISOString()
  await command('router.external-progress.finish',{flightId:id,now,
    status:complete?'complete':status==='complete'?'incomplete':status,...complete?{cursor:value.cursor,evidence:value.evidence}:{}},
  'external-progress-finish:'+id+':'+randomUUID())
  let more
  do{
    await turn()
    const {result}=await command('router.external-progress.drain',{flightId:id,now},'external-progress-drain:'+id+':'+randomUUID())
    notify(result.notifications)
    more=result.more
  }while(more&&!closed)
 }
 return {
  readers:scope=>channels.externalProgressReaders(scope),
  async submit(args){
   assertOpen()
   // Register before the first await, not only after the durable claim.
   const submission=Promise.resolve().then(async()=>{
   assertOpen()
   const id='external-progress-submit:'+hash([args.conversationId,args.operationId])
   const existing=await query('receipt.get',{id})
   assertOpen()
   const requestHash=hash(Object.keys(args).sort().filter(key=>key!=='now'&&key!=='generation').map(key=>[key,args[key]]))
   if(existing&&existing.result.requestHash!==requestHash)fail('ROUTER_PROGRESS_OPERATION_CONFLICT')
   const {result,replayed}=existing?{result:existing.result,replayed:true}:await command('router.external-progress.claim',{...args,requestHash},id)
   if(!replayed&&!closed){
    const start=async()=>{
    notify(result.notifications)
    for(const flight of result.flights){
      // A committed claim is durable. Leave unstarted work for recovery
      // instead of launching or settling a fresh read during shutdown.
      if(closed)return
      const reader=channels.externalProgressReader(flight.reader,flight.conversationId)
      if(!reader){await finish(flight.id,'unavailable');continue}
      let queue=queues.get(reader)
      if(!queue){
        queue=jobs.createDeadlineQueue({kind:'router-external-progress',label:'External progress reader',outputLimitBytes:8192,
          concurrency:reader.concurrency??readerConcurrency,timeoutMs:600000})
        queues.set(reader,queue)
      }
      active.add(flight.id)
      queue.enqueue(flight.id,{deadlineAt:Date.now()+3600000,run:async signal=>{
        if(!await query('router.external-progress.flight-current',{flightId:flight.id}))return {complete:false}
        if(channels.externalProgressReader(flight.reader,flight.conversationId)!==reader)fail('ROUTER_PROGRESS_READER_UNAVAILABLE')
        // Let the foreground poll between process launches, even when a full
        // page is accepted or a provider opts into higher read concurrency.
        await new Promise(resolve=>setImmediate(resolve))
        const key=group(flight)
        while(physicalReads.has(key)){
          await physicalReads.get(key).catch(()=>{})
          signal.throwIfAborted()
        }
        const invoke=channel=>readInProgressProcess(reader,{...flight,...channel?{channel}:{}},signal)
        const read=flight.reader==='channel-message'?channels.readChannelProgress(flight.conversationId,reader,invoke):invoke()
        physicalReads.set(key,read)
        try{
          const value=await read
          if(channels.externalProgressReader(flight.reader,flight.conversationId)!==reader)fail('ROUTER_PROGRESS_READER_UNAVAILABLE')
          return value
        }finally{physicalReads.delete(key)}
      },settle:async({status,value})=>{
        try{await finish(flight.id,status==='completed'?(value?.complete===true?'complete':'incomplete'):'unavailable',value)}
        finally{active.delete(flight.id)}
      }})
    }
    }
    const background=new Promise(resolve=>setImmediate(resolve)).then(start)
    admitting.add(background)
    void background.catch(report).finally(()=>admitting.delete(background))
   }
   return {accepted:args.watchIds.length-result.skipped.length,replayed,skipped:result.skipped}
   })
   submissions.add(submission)
   try{return await submission}finally{submissions.delete(submission)}
  },
  recover(){
   if(closed)return Promise.resolve()
   return recovering??=turn().then(async()=>{
    if(closed)return
    for(const id of await query('router.external-progress.pending')){
      if(closed)return
      if(!submissions.size&&!admitting.size&&!active.has(id))await finish(id,'unavailable')
    }
   }).finally(()=>{recovering=undefined})
  },
  close(){return closing??=(async()=>{
   closed=true
   // Wait in handoff order: any submission already inside its ledger claim
   // must finish before the set of dispatches and queues is stable.
   await Promise.allSettled([recovering,...submissions])
   await Promise.allSettled([...admitting])
   await Promise.all([...queues.values()].map(queue=>queue.close()))
  })()},

 }
}

const short=(maxLength)=>({type:'string',minLength:1,maxLength}),integer={type:'integer',minimum:0}
const schema=(required,properties)=>({type:'object',additionalProperties:false,required,properties})
export const nextStepParameters={anyOf:[schema(['action','owner','expectedAt','estimated','waitKind'],{action:short(700),owner:short(200),expectedAt:short(40),estimated:{type:'boolean'},waitingFor:short(700),waitKind:{type:'string',enum:followUpWaitKinds},assistanceIntent:schema(['eventId','destinationScopeId','recipientActorId'],{eventId:short(300),destinationScopeId:short(300),recipientActorId:short(250)}),assistanceReceipt:schema(['notificationId','recipientActorId'],{notificationId:short(300),recipientActorId:short(250)})}),{type:'null'}]}
const collaboratorsParameters={type:'array',maxItems:20,items:schema(['name','responsibility'],
 {name:short(200),responsibility:short(500),actorId:short(250)})}
export function externalProgressTools({service,conversationId,generation,query,command,current,currentEvents}){
 const scope={conversationId,generation}
 const mutator=(action,spec)=>({...spec,execute:async(args,exec)=>{await current(exec);return action(args,exec)}})
 return [
  {name:'resident_external_progress_readers',description:'列出已配置的只读外部核查入口。没有合适入口时记录缺项，不猜对象、不调用写工具。',
    isConcurrencySafe:()=>true,parameters:schema([],{}),execute:async(_,exec)=>{await current(exec);return {readers:service.readers(conversationId)}}},
  mutator(async args=>(await command('router.external-progress.follow-up',{...scope,...args},'progress-follow-up:'+hash([conversationId,args.operationId]))).result,
   {name:'resident_progress_follow_up',description:'为未交付任务登记或更新待推进计划。只有 nextStep 中具体动作、责任人、时间均明确且到期，才会提醒 Router；旧的 nextAt 单独传入不唤醒。只有实际推进交付、已经派出本次摸底，或明确调整原计划才改时间，不因旧对象有更新、检查失败或返回无变化而推迟。deliveryAt 单独记录用户明确要求的交付时间（ISO 含时区，从原消息的日期和渠道时区解读；用户取消时传 null），不等于下次重新摸底时间。补记 Router 自己预估的时间才传 deliveryAtEstimated=true，用户给定的时间不标为预估。三者可独立修改。nextStep 记实际下一步、时间（ISO 含时区）及是否预估。只有真正依赖外部时才设等待；waitingFor 写缺少的具体对象、证据以及满足标准，与 action 分开。能核查、补齐或验收的动作现在做，不登记成等待；owner 填实际执行下一步的人，不猜人。等人回复或补材料时，owner 填实际回复者或提供者，action 写对方要做的事；Router 负责协调但不是 owner。人未确定先安排定位，请求未送达先发或查送达；两种情况都不能登记成等待，也不能改用定时跟进挂起。请人跨会话协助时，在发信前用 assistanceIntent 登记当前 Work 结果事件、已核实目标会话及协助人，此时立即继续发信，不是等回复；确认送达后，改为 assistanceReceipt。waitKind=reply 的其余用法只等已核对送达的指定请求；通过当前任务结果跨会话发给协助人时，将已送达的精确 notificationId 和已核实的 recipientActorId 作为 assistanceReceipt 并记录同一协助人，不能用向交办人查询的回执替代。waitingFor 写具体缺项和收到什么才算满足，expectedAt 到期后先核对是否已回复，再由 Router 决定后续。查账只认 reply（等人协助）、prerequisite（等已绑定的前置任务）和 scheduled（等约定时间再执行或核查）；缺失或其他类型会提示 Router 处理，不当作有效等待。到期提醒本身不查外部。不替外部人员承诺完成时间。传 null 清除。taskVersion 依次为需求、控制、上下文版本。 collaborators 是已确认需要协作的人及各自负责的事项，和发起人、下一步责任人分开。actorId 仅在已核实时填写；登记不等于通知。不传则保留，传空数组清空。',
    parameters:schema(['operationId','taskId','taskVersion'],{operationId:short(250),taskId:short(300),selfCheckEventId:short(300),nextAt:short(40),nextStep:nextStepParameters,collaborators:collaboratorsParameters,deliveryAt:{anyOf:[short(40),{type:'null'}]},deliveryAtEstimated:{type:'boolean'},taskVersion:{type:'array',items:integer,minItems:3,maxItems:3}})}),
  mutator(async args=>{
    if(!service.readers(conversationId).some(reader=>reader.id===args.reader))fail('ROUTER_PROGRESS_READER_UNAVAILABLE')
    return (await command('router.external-progress.put',{...scope,...args},'external-progress-put:'+hash([conversationId,args.operationId]))).result
  },{name:'resident_external_progress_put',description:'登记或更新原任务正在等待的外部条件。key 是该条件的稳定名称；reader 选已配置的只读入口，target 是准确对象标识，不是链接猜测或凭据。taskVersion 依次为需求、控制、上下文版本，新登记 expectedRevision=0。由 Router 选 nextAt；只是登记，不会自动请求外部。',
    parameters:schema(['operationId','taskId','key','reader','target','waitingFor','nextAt','taskVersion','expectedRevision'],{
     operationId:short(250),taskId:short(300),key:short(100),reader:short(64),target:short(500),waitingFor:short(700),nextAt:short(40),cursor:short(400),
     taskVersion:{type:'array',items:integer,minItems:3,maxItems:3},expectedRevision:integer})}),
  mutator(async args=>(await command('router.external-progress.remove',{...scope,...args},'external-progress-remove:'+hash([conversationId,args.operationId]))).result,
   {name:'resident_external_progress_remove',description:'原条件已满足、不再等待或已改目标时，移除对应核查。不结束或更改任务。',
    parameters:schema(['operationId','watchId','expectedRevision'],{operationId:short(250),watchId:short(300),expectedRevision:integer})}),
  {name:'resident_external_progress_query',description:'按 watchId 读单条，或按 taskId 查原任务已登记的条件（包括尚未到期）；两者都省略就查本会话已到期的核查条件，每页 200 条，nextCursor 续页；current=false 不派，重新核对并更新或移除。不读外部平台。',
   isConcurrencySafe:()=>true,parameters:schema([],{watchId:short(300),taskId:short(300),cursor:schema(['nextAt','id'],{nextAt:short(40),id:short(300)})}),
   execute:async({watchId,taskId,cursor},exec)=>{
     if(watchId&&(taskId||cursor))fail('ROUTER_PROGRESS_INVALID')
     await current(exec)
     if(watchId)return query('router.external-progress.get',{...scope,watchId})
     return taskId?query('router.external-progress.task',{...scope,taskId,...cursor?{cursor}:{}})
       :query('router.external-progress.due',{...scope,...cursor?{cursor}:{},now:new Date().toISOString()})
    }},
  mutator(async (args,exec)=>{
    const events=await currentEvents?.(exec.agent)
    const round=(events?.find(event=>event.selfCheck?.followUpPlanId||event.externalProgress?.followUpDispositionRequired)
      ??events?.find(event=>event.kind==='router.self-check'))?.id
    return service.submit({...scope,...args,now:new Date().toISOString(),...round?{roundId:round}:{}})
  },
   {name:'resident_external_progress_check',description:'Router 选中到期项后提交异步只读核查，不等结果。一个调用带一页，继续翻页没有整轮上限。相同对象与同一访问范围共用本次读取。nextAt 是完整核查后的再查时间，retryAt 是失败或不完整的再试时间；notifyFailureAfter 是连续多少次失败才要回报。先保存完整证据才推进标记；没变化只记账。',
    parameters:schema(['operationId','watchIds','nextAt','retryAt','notifyFailureAfter'],{operationId:short(250),
      watchIds:{type:'array',items:short(300),minItems:1,maxItems:200,uniqueItems:true},nextAt:short(40),retryAt:short(40),
      notifyFailureAfter:{type:'integer',minimum:1,maximum:100}})}),
 ]
}
