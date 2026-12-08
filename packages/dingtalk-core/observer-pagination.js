import {projectTaskClosure} from '../../src/tasks/lifecycle-status.js'
import {peerWaitReceiptId} from '../../src/tasks/peer-work.js'
import {STANDALONE_SELF_CHECK_SCOPE} from '../../src/channels/router-self-check.js'
// Observer-only indexes. Historical payloads are fetched only after selecting a page.
// Existing installations must opt into the offline index migration; GET never runs DDL.
import { pageTaskDurations } from '../../src/tasks/observer-durations.js'
import { projectTaskElapsed } from './task-execution-timeline.js'

function pageTaskElapsed(tasks) {
 return tasks.map(task => ({ ...task, elapsedTiming: projectTaskElapsed(task) }))
}
const error = code => Object.assign(new Error(code), { code })
const executionState = (indexed, filter) => `EXISTS(SELECT 1 FROM ${indexed?'observer_execution_index e':'dynamic_executions e'} WHERE ${indexed?'e.task_id':"json_extract(e.body,'$.taskId')"}=t.id AND (${filter(indexed?'e.state':"json_extract(e.body,'$.status')",indexed?'e.drained':"json_extract(e.body,'$.drained')")}))`
const currentExecution = field => ['requirementRevision','controlRevision','contextRevision','leaseEpoch'].map(key=>`coalesce(json_extract(t.body,'$.${field}.${key}'),0)=coalesce(json_extract(t.body,'$.${key}'),0)`).join(' AND ')
const taskState = indexed => `CASE
 WHEN json_extract(t.body,'$.status') IN ('closed','cancelled') OR json_extract(t.body,'$.control')='cancelled' THEN 'closed'
 WHEN json_extract(t.body,'$.status')='completed' THEN CASE WHEN json_type(t.body,'$.completion.goalDeliveredAt')='text' THEN 'delivered' ELSE 'completed' END
 WHEN json_extract(t.body,'$.control')='paused' THEN 'paused'
 WHEN json_extract(t.body,'$.sessionFailure.code')='TASK_SESSION_DRAIN_FAILED' OR json_extract(t.body,'$.recovering')=1 THEN 'interrupted'
 WHEN json_type(t.body,'$.interruption')='object' AND ${currentExecution('interruption')} THEN 'interrupted'
 WHEN json_extract(t.body,'$.inspection.pending')=1 AND json_extract(t.body,'$.inspection.reason')<>'wait-overdue' AND ${currentExecution('inspection')} THEN 'interrupted'
 WHEN json_extract(t.body,'$.drained')=0 OR ${executionState(indexed,(state,drained)=>`${state}='running' OR ${drained}=0`)} THEN 'running'
 WHEN EXISTS(SELECT 1 FROM json_each(t.body,'$.humanRequests') h WHERE json_extract(h.value,'$.status')='waiting-reply') THEN 'inactive'
 WHEN EXISTS(SELECT 1 FROM dynamic_wakes w WHERE json_extract(w.body,'$.taskId')=t.id AND json_extract(w.body,'$.state')='pending') OR ${executionState(indexed,state=>`${state}='queued'`)} THEN 'queued'
 ELSE 'inactive' END`
const refreshTask = (where, table = 'dynamic_tasks', indexed = false) => `INSERT INTO observer_task_index(id,group_id,state,archived,sort_key)
 SELECT t.id,json_extract(t.body,'$.groupId'),${taskState(indexed)},coalesce(json_type(t.body,'$.archivedAt'),'null')!='null',coalesce(json_extract(t.body,'$.updatedAt'),'') FROM ${table} t ${where}
 ON CONFLICT(id) DO UPDATE SET group_id=excluded.group_id,state=excluded.state,archived=excluded.archived,sort_key=excluded.sort_key;`

const tableExists = (db, name) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name)

const hasExecutionControl = db => db.prepare('PRAGMA table_info(observer_execution_index)').all().some(column=>column.name==='drained')
function installExecutionControlTriggers(db) {
 for(const event of ['INSERT','UPDATE','DELETE']) {
  const row=event==='DELETE'?'OLD':'NEW', suffix=event.toLowerCase()
  const execution=event==='DELETE'?`DELETE FROM observer_execution_index WHERE id=OLD.id;`:`INSERT INTO observer_execution_index(id,task_id,sequence,state,drained) VALUES(NEW.id,json_extract(NEW.body,'$.taskId'),NEW.rowid,json_extract(NEW.body,'$.status'),json_extract(NEW.body,'$.drained')) ON CONFLICT(id) DO UPDATE SET task_id=excluded.task_id,state=excluded.state,drained=excluded.drained;`
  db.exec(`DROP TRIGGER IF EXISTS observer_execution_${suffix}; DROP TRIGGER IF EXISTS observer_executions_${suffix}; CREATE TRIGGER observer_execution_${suffix} AFTER ${event} ON dynamic_executions BEGIN ${execution}${refreshTask(`WHERE t.id=json_extract(${row}.body,'$.taskId')`,'dynamic_tasks',true)} END;`)
  db.exec(`DROP TRIGGER IF EXISTS observer_wakes_${suffix}; CREATE TRIGGER observer_wakes_${suffix} AFTER ${event} ON dynamic_wakes BEGIN ${refreshTask(`WHERE t.id=json_extract(${row}.body,'$.taskId')`,'dynamic_tasks',true)} END;`)
  db.exec(`DROP TRIGGER IF EXISTS observer_task_${suffix}; CREATE TRIGGER observer_task_${suffix} AFTER ${event} ON dynamic_tasks BEGIN ${event==='DELETE'?`DELETE FROM observer_task_index WHERE id=OLD.id;`:refreshTask('WHERE t.id=NEW.id','dynamic_tasks',true)} END;`)
 }
}
function migrateExecutionControl(db) {
 db.exec('SAVEPOINT observer_execution_control_migration')
 try {
  if(!hasExecutionControl(db))db.exec('ALTER TABLE observer_execution_index ADD COLUMN drained INTEGER')
  const archived=tableExists(db,'dynamic_archived_executions')?",(SELECT json_extract(body,'$.drained') FROM dynamic_archived_executions source WHERE source.id=observer_execution_index.id)":''
  db.exec(`UPDATE observer_execution_index SET drained=coalesce((SELECT json_extract(body,'$.drained') FROM dynamic_executions source WHERE source.id=observer_execution_index.id)${archived},NULL);
   CREATE INDEX IF NOT EXISTS observer_execution_state ON observer_execution_index(task_id,state,drained);`)
  installExecutionControlTriggers(db)
  if(!installObserverArchivePagination(db))db.exec(refreshTask('WHERE true','dynamic_tasks',true))
  db.exec('RELEASE observer_execution_control_migration')
 } catch(cause) {db.exec('ROLLBACK TO observer_execution_control_migration; RELEASE observer_execution_control_migration');throw cause}
}

export function installObserverArchivePagination(db) {
 if (!tableExists(db,'observer_task_index') || !tableExists(db,'dynamic_archived_tasks') || !tableExists(db,'dynamic_archived_executions')) return false
 const indexed=hasExecutionControl(db), installed=db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='observer_archived_execution_delete'").get(), active=db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='observer_task_delete'").get()
 if(installed&&installed.sql.includes('e.drained')===indexed&&installed.sql.includes('$.interruption')&&installed.sql.includes('$.completion.goalDeliveredAt')&&active?.sql.includes('dynamic_archived_tasks'))return true
 const taskRows = id => [ ['dynamic_tasks',`WHERE t.id=${id}`], ['dynamic_archived_tasks',`WHERE t.id=${id} AND NOT EXISTS(SELECT 1 FROM dynamic_tasks live WHERE live.id=t.id)`] ]
 const reconcileTask = id => `DELETE FROM observer_task_index WHERE id=${id} AND NOT EXISTS(SELECT 1 FROM dynamic_tasks WHERE id=${id}) AND NOT EXISTS(SELECT 1 FROM dynamic_archived_tasks WHERE id=${id});`+taskRows(id).map(([table,where])=>refreshTask(where,table,indexed)).join('')
 const reconcileRefs = id => `DELETE FROM observer_task_topics WHERE task_id=${id}; DELETE FROM observer_human_index WHERE task_id=${id};`+taskRows(id).map(([table,where])=>`
 INSERT OR REPLACE INTO observer_task_topics SELECT t.id,json_extract(ref.value,'$.topicId'),coalesce(json_extract(ref.value,'$.groupId'),json_extract(t.body,'$.sourceGroupId'),json_extract(t.body,'$.groupId')) FROM ${table} t,json_each(t.body,'$.topicRefs') ref ${where};
 INSERT OR REPLACE INTO observer_human_index SELECT json_array(t.id,json_extract(h.value,'$.requestId')),t.id,json_extract(t.body,'$.groupId'),h.key,json_extract(h.value,'$.status'),json_extract(h.value,'$.status') IN ('pending-send','sending-unknown','waiting-reply'),coalesce(json_extract(h.value,'$.createdAt'),'') FROM ${table} t,json_each(t.body,'$.humanRequests') h ${where};`).join('')
 for (const table of ['dynamic_tasks','dynamic_archived_tasks']) for(const event of ['INSERT','UPDATE','DELETE']) {
  const old=event==='DELETE'?'OLD':'NEW', name=table==='dynamic_tasks'?'task':'archived_task', suffix=event.toLowerCase()
  db.exec(`DROP TRIGGER IF EXISTS observer_${name}_${suffix}; DROP TRIGGER IF EXISTS observer_${name}_topics_${suffix}; DROP TRIGGER IF EXISTS observer_${name}_human_${suffix};
   CREATE TRIGGER observer_${name}_${suffix} AFTER ${event} ON ${table} BEGIN ${reconcileTask(old+'.id')}${reconcileRefs(old+'.id')} END;`)
 }
 // These two original trigger families are now folded into the task trigger.
 for (const event of ['insert','update','delete']) db.exec(`DROP TRIGGER IF EXISTS observer_task_topics_${event}; DROP TRIGGER IF EXISTS observer_human_${event};`)
 const drained=indexed?",json_extract(body,'$.drained')":'', updateDrained=indexed?',drained=excluded.drained':''
 const reconcileExecution = id => `DELETE FROM observer_execution_index WHERE id=${id} AND NOT EXISTS(SELECT 1 FROM dynamic_executions WHERE id=${id}) AND NOT EXISTS(SELECT 1 FROM dynamic_archived_executions WHERE id=${id});
 INSERT INTO observer_execution_index SELECT id,json_extract(body,'$.taskId'),rowid,json_extract(body,'$.status')${drained} FROM dynamic_executions WHERE id=${id} ON CONFLICT(id) DO UPDATE SET task_id=excluded.task_id,sequence=excluded.sequence,state=excluded.state${updateDrained};
 INSERT INTO observer_execution_index SELECT id,json_extract(body,'$.taskId'),sequence,json_extract(body,'$.status')${drained} FROM dynamic_archived_executions WHERE id=${id} AND NOT EXISTS(SELECT 1 FROM dynamic_executions live WHERE live.id=dynamic_archived_executions.id) ON CONFLICT(id) DO UPDATE SET task_id=excluded.task_id,sequence=excluded.sequence,state=excluded.state${updateDrained};`
 for (const table of ['dynamic_executions','dynamic_archived_executions']) for(const event of ['INSERT','UPDATE','DELETE']) {
  const row=event==='DELETE'?'OLD':'NEW',name=table==='dynamic_executions'?'execution':'archived_execution',suffix=event.toLowerCase()
  db.exec(`DROP TRIGGER IF EXISTS observer_${name}_${suffix}; CREATE TRIGGER observer_${name}_${suffix} AFTER ${event} ON ${table} BEGIN ${reconcileExecution(row+'.id')}${reconcileTask(`json_extract(${row}.body,'$.taskId')`)} END;`)
 }
 for(const table of ['dynamic_wakes','dynamic_archived_wakes'])if(tableExists(db,table))for(const event of ['INSERT','UPDATE','DELETE']){
  const row=event==='DELETE'?'OLD':'NEW',name=(table==='dynamic_wakes'?'observer_wakes_':'observer_archived_wakes_')+event.toLowerCase()
  db.exec(`DROP TRIGGER IF EXISTS ${name}; CREATE TRIGGER ${name} AFTER ${event} ON ${table} BEGIN ${reconcileTask(`json_extract(${row}.body,'$.taskId')`)} END;`)
 }
 db.exec(`CREATE INDEX IF NOT EXISTS observer_archived_execution_task ON dynamic_archived_executions(json_extract(body,'$.taskId'),json_extract(body,'$.status'));`)
 if(tableExists(db,'dynamic_archived_notifications'))db.exec(`CREATE INDEX IF NOT EXISTS observer_archived_human_notice ON dynamic_archived_notifications(json_extract(body,'$.taskId'),json_extract(body,'$.payload.humanRequestId'),json_extract(body,'$.payload.audience')); CREATE INDEX IF NOT EXISTS observer_archived_message_notification ON dynamic_archived_notifications(json_extract(body,'$.payload.conversationId'),json_extract(body,'$.payload.sourceMessageId'));`)
 db.exec(refreshTask('WHERE true','dynamic_tasks',indexed))
 db.exec(refreshTask('WHERE NOT EXISTS(SELECT 1 FROM dynamic_tasks live WHERE live.id=t.id)','dynamic_archived_tasks',indexed))
 return true
}

export function installObserverPagination(db, { migrate = false } = {}) {
 const ready = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='observer_task_index'").get()
 if(ready){if(migrate)migrateExecutionControl(db);return true}
 if(!migrate)return false
 db.exec('SAVEPOINT observer_pagination_migration')
 try {
 db.exec(`CREATE INDEX IF NOT EXISTS observer_wake_task ON dynamic_wakes(json_extract(body,'$.taskId'));
 CREATE INDEX IF NOT EXISTS observer_execution_task ON dynamic_executions(json_extract(body,'$.taskId'),json_extract(body,'$.status'));
 CREATE TABLE observer_execution_index(id TEXT PRIMARY KEY,task_id TEXT,sequence INTEGER NOT NULL,state TEXT,drained INTEGER);
 CREATE INDEX observer_execution_page ON observer_execution_index(task_id,sequence,id);
 CREATE INDEX observer_execution_state ON observer_execution_index(task_id,state,drained);
 INSERT INTO observer_execution_index SELECT id,json_extract(body,'$.taskId'),rowid,json_extract(body,'$.status'),json_extract(body,'$.drained') FROM dynamic_executions;
 CREATE TRIGGER observer_execution_insert AFTER INSERT ON dynamic_executions BEGIN INSERT INTO observer_execution_index VALUES(NEW.id,json_extract(NEW.body,'$.taskId'),NEW.rowid,json_extract(NEW.body,'$.status'),json_extract(NEW.body,'$.drained')); END;
 CREATE TRIGGER observer_execution_update AFTER UPDATE ON dynamic_executions BEGIN UPDATE observer_execution_index SET task_id=json_extract(NEW.body,'$.taskId'),state=json_extract(NEW.body,'$.status'),drained=json_extract(NEW.body,'$.drained') WHERE id=NEW.id; END;
 CREATE TRIGGER observer_execution_delete AFTER DELETE ON dynamic_executions BEGIN DELETE FROM observer_execution_index WHERE id=OLD.id; END;
 CREATE INDEX IF NOT EXISTS observer_source_global ON dynamic_coordination_sources(json_extract(body,'$.createdAt') DESC,id);
 CREATE INDEX IF NOT EXISTS observer_source_group ON dynamic_coordination_sources(json_extract(body,'$.groupId'),json_extract(body,'$.createdAt') DESC,id);
 CREATE TABLE observer_task_index(id TEXT PRIMARY KEY,group_id TEXT,state TEXT,archived INTEGER NOT NULL,sort_key TEXT NOT NULL);
 CREATE INDEX observer_task_page ON observer_task_index(archived,state,sort_key DESC,id);
 CREATE INDEX observer_task_group_page ON observer_task_index(group_id,archived,state,sort_key DESC,id);
 ${refreshTask('WHERE true')}
 CREATE TRIGGER observer_task_insert AFTER INSERT ON dynamic_tasks BEGIN ${refreshTask('WHERE t.id=NEW.id')} END;
 CREATE TRIGGER observer_task_update AFTER UPDATE ON dynamic_tasks BEGIN ${refreshTask('WHERE t.id=NEW.id')} END;
 CREATE TRIGGER observer_task_delete AFTER DELETE ON dynamic_tasks BEGIN DELETE FROM observer_task_index WHERE id=OLD.id; END;`)
 for (const table of ['executions','wakes']) for (const event of ['INSERT','UPDATE','DELETE']) {
  const row = event === 'DELETE' ? 'OLD' : 'NEW'
  db.exec(`CREATE TRIGGER observer_${table}_${event.toLowerCase()} AFTER ${event} ON dynamic_${table} BEGIN ${refreshTask(`WHERE t.id=json_extract(${row}.body,'$.taskId')`)} END;`)
 }
 db.exec(`CREATE TABLE observer_task_topics(task_id TEXT,topic_id TEXT,group_id TEXT,PRIMARY KEY(task_id,topic_id));
 CREATE INDEX observer_task_topic_scope ON observer_task_topics(group_id,topic_id,task_id);
 CREATE INDEX observer_task_all ON observer_task_index(sort_key DESC,id);`)
 const refreshTopicRefs=where=>`INSERT OR REPLACE INTO observer_task_topics SELECT t.id,json_extract(ref.value,'$.topicId'),coalesce(json_extract(ref.value,'$.groupId'),json_extract(t.body,'$.sourceGroupId'),json_extract(t.body,'$.groupId')) FROM dynamic_tasks t,json_each(t.body,'$.topicRefs') ref ${where};`
 db.exec(refreshTopicRefs(''))
 for(const event of ['INSERT','UPDATE','DELETE']){const row=event==='DELETE'?'OLD':'NEW';db.exec(`CREATE TRIGGER observer_task_topics_${event.toLowerCase()} AFTER ${event} ON dynamic_tasks BEGIN DELETE FROM observer_task_topics WHERE task_id=${row}.id;${event==='DELETE'?'':refreshTopicRefs('WHERE t.id=NEW.id')} END;`)}
 db.exec(`CREATE TABLE observer_human_index(id TEXT PRIMARY KEY,task_id TEXT,group_id TEXT,position INTEGER,status TEXT,pending INTEGER,sort_key TEXT);
 CREATE INDEX observer_human_page ON observer_human_index(pending DESC,sort_key DESC,id);
 CREATE INDEX observer_human_status ON observer_human_index(status,pending DESC,sort_key DESC,id);
 CREATE INDEX observer_human_task ON observer_human_index(task_id);
 CREATE INDEX observer_human_notice ON dynamic_notifications(json_extract(body,'$.taskId'),json_extract(body,'$.payload.humanRequestId'),json_extract(body,'$.payload.audience'));`)
 const refreshHumans=where=>`INSERT INTO observer_human_index SELECT json_array(t.id,json_extract(h.value,'$.requestId')),t.id,json_extract(t.body,'$.groupId'),h.key,json_extract(h.value,'$.status'),json_extract(h.value,'$.status') IN ('pending-send','sending-unknown','waiting-reply'),coalesce(json_extract(h.value,'$.createdAt'),'') FROM dynamic_tasks t,json_each(t.body,'$.humanRequests') h ${where};`
 db.exec(refreshHumans(''))
 for(const event of ['INSERT','UPDATE','DELETE']){
  const row=event==='DELETE'?'OLD':'NEW'
  db.exec(`CREATE TRIGGER observer_human_${event.toLowerCase()} AFTER ${event} ON dynamic_tasks BEGIN DELETE FROM observer_human_index WHERE task_id=${row}.id; ${event==='DELETE'?'':refreshHumans('WHERE t.id=NEW.id')} END;`)
 }
 db.exec(`CREATE TABLE observer_group_versions(group_id TEXT PRIMARY KEY,revision INTEGER NOT NULL);
 CREATE INDEX observer_message_source ON dynamic_sources(json_extract(body,'$.groupId'),json_extract(body,'$.messageId'),json_extract(body,'$.version'));
 CREATE INDEX observer_message_notification ON dynamic_notifications(json_extract(body,'$.payload.conversationId'),json_extract(body,'$.payload.sourceMessageId'));
 CREATE INDEX observer_message_coordination ON dynamic_coordination_sources(json_extract(body,'$.groupId'),json_extract(body,'$.sourceMessageId'));
 CREATE INDEX observer_coordination_group ON dynamic_coordination(json_extract(body,'$.groupId'));`)
 for(const [table,path] of [['sources','groupId'],['coordination_sources','groupId'],['coordination','groupId']])for(const event of ['INSERT','UPDATE','DELETE']){
  const row=event==='DELETE'?'OLD':'NEW'
  db.exec(`CREATE TRIGGER observer_group_${table}_${event.toLowerCase()} AFTER ${event} ON dynamic_${table} BEGIN INSERT INTO observer_group_versions VALUES(coalesce(json_extract(${row}.body,'$.${path}'),''),1) ON CONFLICT(group_id) DO UPDATE SET revision=revision+1; END;`)
 }
 for(const table of ['coordination_members','coordination_schedules','coordination_occurrences','coordination_sources']){
  if(db.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(`dynamic_${table}`))db.exec(`CREATE INDEX IF NOT EXISTS observer_${table}_parent ON dynamic_${table}(json_extract(body,'$.coordinationId'));`)
 }
 if(db.prepare("SELECT 1 FROM sqlite_master WHERE name='dynamic_coordination_jobs'").get())db.exec("CREATE INDEX IF NOT EXISTS observer_coordination_job_parent ON dynamic_coordination_jobs(json_extract(body,'$.occurrenceId'))")
 installExecutionControlTriggers(db)
 if(installObserverArchivePagination(db)) {
  db.exec(refreshTask('WHERE NOT EXISTS(SELECT 1 FROM dynamic_tasks live WHERE live.id=t.id)','dynamic_archived_tasks'))
  db.exec(`INSERT OR REPLACE INTO observer_execution_index SELECT id,json_extract(body,'$.taskId'),sequence,json_extract(body,'$.status'),json_extract(body,'$.drained') FROM dynamic_archived_executions WHERE id NOT IN (SELECT id FROM dynamic_executions);
   INSERT OR REPLACE INTO observer_task_topics SELECT t.id,json_extract(ref.value,'$.topicId'),coalesce(json_extract(ref.value,'$.groupId'),json_extract(t.body,'$.sourceGroupId'),json_extract(t.body,'$.groupId')) FROM dynamic_archived_tasks t,json_each(t.body,'$.topicRefs') ref WHERE t.id NOT IN(SELECT id FROM dynamic_tasks);
   INSERT OR REPLACE INTO observer_human_index SELECT json_array(t.id,json_extract(h.value,'$.requestId')),t.id,json_extract(t.body,'$.groupId'),h.key,json_extract(h.value,'$.status'),json_extract(h.value,'$.status') IN ('pending-send','sending-unknown','waiting-reply'),coalesce(json_extract(h.value,'$.createdAt'),'') FROM dynamic_archived_tasks t,json_each(t.body,'$.humanRequests') h WHERE t.id NOT IN(SELECT id FROM dynamic_tasks);`)
 }
 db.exec('RELEASE observer_pagination_migration')
 return true
 } catch (cause) {db.exec('ROLLBACK TO observer_pagination_migration; RELEASE observer_pagination_migration');throw cause}
}

// Use the Router's current plan without writing a second lifecycle state. The
// count and page use the same predicate; ordinary pages only project selected IDs.
function pendingTaskFollowUp(db) {
 if(!tableExists(db,'dynamic_task_progress_followup'))return {matches:'0', plan:'NULL'}
 const field=name=>"json_extract(t.body,'$."+name+"')"
 const plan=name=>"json_extract(f.body,'$."+name+"')"
 const scope=tableExists(db,'dynamic_router_work_routes')
  ? "CASE WHEN "+field('metadata.routerOwned')+"=1 THEN (SELECT json_extract(route.body,'$.conversationId') FROM dynamic_router_work_routes route WHERE route.id=t.id) ELSE coalesce("+field('conversationId')+","+field('groupId')+") END"
  : 'coalesce('+field('conversationId')+','+field('groupId')+')'
 const standalone="CASE WHEN "+field('conversationId')+" IS NULL AND "+field('groupId')+" IS NULL THEN '"+STANDALONE_SELF_CHECK_SCOPE+"' WHEN "+field('conversationId')+" IS NOT NULL AND "+field('groupId')+" IS NOT NULL THEN "+field('groupId')+" END"
 const reviewed=tableExists(db,'dynamic_task_routine_review')?"coalesce((SELECT reviewed_at FROM dynamic_task_routine_review review WHERE review.task_id=i.id),'')":"''"
 const taskState=`i.archived=0 AND i.state IN ('inactive','queued','interrupted','completed')`
 const dep=name=>"json_extract(dep.body,'$."+name+"')"
 const boundPrerequisite=tableExists(db,'dynamic_dependencies')?`EXISTS(SELECT 1 FROM dynamic_dependencies dep
    WHERE ${dep('taskId')}=t.id AND json_type(dep.body,'$.prerequisiteTaskId')='text'
      AND ${dep('archiveRestoreHold')} IS NOT 1 AND ${dep('requirementRevision')}=${field('requirementRevision')}
      AND ${dep('controlRevision')}=${field('controlRevision')} AND ${dep('arrangementRevision')}=coalesce(${field('arrangementRevision')},1))`:'0'
 const notice=name=>"json_extract(n.body,'$."+name+"')"
 const proof=name=>`CASE WHEN json_type(f.body,'$.nextStep.assistanceReceipt')='object' THEN ${plan('nextStep.assistanceReceipt.'+name)} ELSE ${plan(name==='notificationId'?'assistanceExpectedNotificationId':'nextStep.assistanceIntent.recipientActorId')} END`
 const listedRecipient=`EXISTS(SELECT 1 FROM json_each(n.body,'$.payload.recipientActorIds') WHERE value=${proof('recipientActorId')})`
 const recipient=`(${notice('payload.replyToActorId')}=${proof('recipientActorId')} OR ${listedRecipient})`
 const assisted=`EXISTS(SELECT 1 FROM dynamic_notifications n WHERE n.id=${proof('notificationId')}
    AND ${notice('state')}='delivered' AND json_type(n.body,'$.deliveredAt')='text' AND ${notice('payload.atAll')} IS NOT 1
    AND ((${notice('kind')}='router-reply' AND ${notice('payload.conversationId')}=${plan('conversationId')}
      AND ${notice('payload.completionBinding.taskId')}=t.id
      AND ${notice('payload.completionBinding.commandId')}=${field('completion.commandId')} AND ${recipient})
      OR (${notice('kind')}='cross-channel-reply' AND ${notice('payload.crossChannelRequest.conversationId')}=${plan('conversationId')}
      AND ${notice('payload.crossChannelRequest.effectId')}=('task-completed:'||${field('completion.commandId')})
      AND coalesce(${notice('payload.artifact')},0)=0 AND coalesce(${notice('payload.crossChannelFileSelection')},0)=0
      AND (${notice('payload.channelDestination.type')}='chat' AND ${notice('payload.actorId')}=${proof('recipientActorId')}
        OR ${notice('payload.channelDestination.type')}='chat-room' AND ${listedRecipient}))))`
 const currentPlan=`FROM dynamic_task_progress_followup f JOIN dynamic_tasks t ON t.id=f.task_id
   WHERE f.task_id=i.id AND ${field('control')}='active' AND ${field('drained')}=1 AND ${field('recovering')} IS NOT 1
    AND ${field('archiveRestoreHold')} IS NOT 1 AND ${field('archiveRestore.reviewRequired')} IS NOT 1
    AND ${field('metadata.internalReview')} IS NOT 1 AND ${field('metadata.progressReassessment')} IS NULL
    AND ${field('completion.goalDeliveredAt')} IS NULL AND ${field('completion.internalSettledAt')} IS NULL
    AND ${plan('conversationId')}=coalesce(${scope},${standalone})
    AND json_array_length(f.body,'$.taskVersion')=3
    AND ${plan('taskVersion[0]')}=${field('requirementRevision')}
    AND ${plan('taskVersion[1]')}=${field('controlRevision')}
    AND ${plan('taskVersion[2]')}=coalesce(${field('contextRevision')},0)
    AND json_type(f.body,'$.nextStep.action')='text' AND length(trim(${plan('nextStep.action')})) BETWEEN 1 AND 700
    AND json_type(f.body,'$.nextStep.owner')='text' AND length(trim(${plan('nextStep.owner')})) BETWEEN 1 AND 200
    AND json_type(f.body,'$.nextStep.estimated') IN ('true','false')
    AND ${plan('nextStep.waitKind')} IN ('reply','prerequisite','scheduled')
    AND (${plan('nextStep.waitKind')}<>'reply' OR ${assisted})
    AND (${plan('nextStep.waitKind')}<>'prerequisite' OR ${boundPrerequisite})
    AND json_type(f.body,'$.nextStep.expectedAt')='text' AND julianday(${plan('nextStep.expectedAt')}) IS NOT NULL
    AND (${plan('nextStep.expectedAt')} > ${reviewed} OR
      (${plan('nextStep.waitKind')} IS NOT 'reply' AND json_type(f.body,'$.nextAt')='text' AND julianday(${plan('nextAt')}) IS NOT NULL AND ${plan('nextAt')} > ${reviewed}))`
 return {
  matches:`(${taskState} AND EXISTS(SELECT 1 ${currentPlan}))`,
  plan:`(SELECT json_patch(json_object('action',trim(${plan('nextStep.action')}),'owner',trim(${plan('nextStep.owner')}),
    'expectedAt',${plan('nextStep.expectedAt')},'estimated',json(CASE WHEN ${plan('nextStep.estimated')}=1 THEN 'true' ELSE 'false' END)),
    json_object('waitingFor',CASE WHEN json_type(f.body,'$.nextStep.waitingFor')='text' THEN nullif(trim(${plan('nextStep.waitingFor')}),'') END))
    ${currentPlan} AND ${taskState})`,
 }
}

function markPeerWaits(db, tasks) {
 const candidates=tasks.filter(task=>task.state==='inactive'&&task.status==='active'&&task.drained===true
   &&task.control==='active'&&!task.archivedAt&&!task.pendingFollowUp&&!task.completion&&task.metadata?.work?.cooperative===true)
 if (!candidates.length||!tableExists(db,'dynamic_receipts')) return
 const permits=db.prepare(`SELECT id FROM dynamic_wakes WHERE json_extract(body,'$.taskId')=?
   AND json_extract(body,'$.kind')='task.peer.park-permit' AND json_extract(body,'$.state')='acked'
   AND json_extract(body,'$.payload.senderLease')=?`)
 const parked=db.prepare("SELECT 1 FROM dynamic_receipts WHERE id=? AND json_extract(body,'$.result.parked')=1")
 for (const task of candidates) {
  if (permits.all(task.taskId,task.leaseEpoch).some(({id})=>parked.get(peerWaitReceiptId(task.taskId,task.leaseEpoch,id))))
    task.lifecycleStage='peer-wait'
 }
}

export function observerPage(db, q, instance) {
 const { offset = 0, limit = 20, revision } = q
 if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw error('OBSERVER_PAGE_INVALID')
 if (!installObserverPagination(db)) throw error('OBSERVER_PAGINATION_MIGRATION_REQUIRED')
 const currentRevision = `${instance}:${db.prepare('SELECT total_changes() AS n').get().n}`
 if (revision && revision !== currentRevision) throw error('OBSERVER_PAGE_STALE')
 const args = [], conditions = []
 let from, order, body, pendingFollowUp, lifecycleStage
 const taskArchive=tableExists(db,'dynamic_archived_tasks'), executionArchive=tableExists(db,'dynamic_archived_executions')
 const taskBody=taskArchive?'coalesce(d.body,a.body)':'d.body', executionBody=executionArchive?'coalesce(d.body,a.body)':'d.body'
 if (q.collection === 'tasks') {
  from = taskArchive?'observer_task_index i LEFT JOIN dynamic_tasks d ON d.id=i.id LEFT JOIN dynamic_archived_tasks a ON a.id=i.id':'observer_task_index i JOIN dynamic_tasks d ON d.id=i.id'; order = 'i.sort_key DESC,i.id'; body = `json_remove(${taskBody},'$.dialogue','$.pendingFollowUp','$.followUpPlan')`
  if (q.summary) body = `json_object('taskId',i.id,'title',json_extract(${taskBody},'$.title'),'state',i.state,'archivedAt',json_extract(${taskBody},'$.archivedAt'),'updatedAt',i.sort_key)`
  if(q.archived!=='all'){conditions.push('i.archived=?');args.push(q.archived?1:0)}
  if(q.taskId){conditions.push('i.id=?');args.push(q.taskId)}
  if (!q.summary || ['follow-up','progressing','attention'].includes(q.state)) pendingFollowUp = pendingTaskFollowUp(db)
  // Match these categories before LIMIT/OFFSET. An initial dispatch token
  // does not mean queued work is runnable when its dependency is still open.
  const dependencyField=field=>`json_extract(dep.body,'$.${field}')`
  const priorField=field=>`json_extract(prior.body,'$.${field}')`
  const historical=tableExists(db,'dynamic_completion_evaluations') ? `EXISTS(
    SELECT 1 FROM dynamic_completion_evaluations assessment WHERE assessment.id=${dependencyField('evaluationId')}
    AND json_extract(assessment.body,'$.historicalPrerequisite.requirementRevision')=${priorField('requirementRevision')}
    AND json_extract(assessment.body,'$.historicalPrerequisite.controlRevision')=${priorField('controlRevision')})` : '0'
  const prerequisiteAvailable=table=>`EXISTS(SELECT 1 FROM ${table} prior
    WHERE prior.id=${dependencyField('prerequisiteTaskId')}
    AND ${priorField('status')}='completed' AND ${priorField('control')}='active' AND ${priorField('drained')}=1
    AND (${priorField('requirementRevision')}=${dependencyField('prerequisiteRequirementRevision')} OR ${historical}))`
  const availability=taskArchive
    ? `(${prerequisiteAvailable('dynamic_tasks')} OR ${prerequisiteAvailable('dynamic_archived_tasks')})`
    : prerequisiteAvailable('dynamic_tasks')
  const waitingDependency=tableExists(db,'dynamic_dependencies') ? `EXISTS(SELECT 1 FROM dynamic_dependencies dep
    WHERE ${dependencyField('taskId')}=i.id
      AND (${dependencyField('state')} IS NOT 'satisfied'
        OR coalesce(${dependencyField('archiveRestoreHold')},0)<>0 OR NOT ${availability}))` : '0'
  const recovering=`(i.archived=0 AND i.state='interrupted' AND EXISTS(SELECT 1 FROM dynamic_tasks live WHERE live.id=i.id
    AND json_extract(live.body,'$.recovering')=1 AND json_extract(live.body,'$.control')='active'
    AND json_extract(live.body,'$.drained')=0 AND json_extract(live.body,'$.sessionFailure') IS NULL))`
  const queued=`(i.archived=0 AND i.state='queued' AND NOT ${waitingDependency})`
  const progressing=`(i.archived=0 AND (i.state='running' OR ${queued} OR ${recovering}))`
  lifecycleStage=`CASE WHEN i.state='running' AND i.archived=0 THEN 'executing'
    WHEN ${recovering} THEN 'recovering' WHEN ${queued} THEN 'queued'
    WHEN i.state NOT IN ('closed','cancelled','delivered') THEN 'attention' ELSE NULL END`
  const nonterminal="i.state NOT IN ('closed','cancelled','delivered')"
  const attention=`(${nonterminal} AND NOT ${progressing} AND NOT ${pendingFollowUp?.matches??'0'})`
  if (q.state === 'follow-up') conditions.push('i.archived=0',nonterminal,pendingFollowUp.matches)
  else if (q.state === 'progressing') conditions.push(progressing,`NOT ${pendingFollowUp.matches}`)
  else if (q.state === 'attention') conditions.push(attention)
  else if (q.state === 'not-running') conditions.push("i.state IN ('inactive','queued','paused','interrupted')")
  else if (q.state==='closed'||q.state==='cancelled') conditions.push("i.state IN ('closed','cancelled')")
  else if (q.state) { conditions.push('i.state=?'); args.push(q.state) }
  if(q.topicId){conditions.push('EXISTS(SELECT 1 FROM observer_task_topics ref WHERE ref.task_id=i.id AND ref.topic_id=?'+(q.groupId?' AND ref.group_id=?':'')+')');args.push(q.topicId);if(q.groupId)args.push(q.groupId)}else if(q.groupId) { conditions.push('i.group_id=?'); args.push(q.groupId) }
 } else if (q.collection === 'executions') {
  if (!q.taskId) throw error('OBSERVER_PAGE_INVALID')
  from = executionArchive?'observer_execution_index i LEFT JOIN dynamic_executions d ON d.id=i.id LEFT JOIN dynamic_archived_executions a ON a.id=i.id':'observer_execution_index i JOIN dynamic_executions d ON d.id=i.id'; order = 'i.sequence,i.id'; body = q.summary ? "json_object('executionId',json_extract(d.body,'$.executionId'),'sessionId',json_extract(d.body,'$.sessionId'),'title',json_extract(d.body,'$.title'),'key',json_extract(d.body,'$.key'),'input',json_object('title',json_extract(d.body,'$.input.title')),'status',json_extract(d.body,'$.status'),'drained',json_extract(d.body,'$.drained'),'recovering',json_extract(d.body,'$.recovering'),'definition',json_object('executionBackend',json_extract(d.body,'$.definition.executionBackend')),'createdAt',json_extract(d.body,'$.createdAt'),'runTiming',json_extract(d.body,'$.runTiming'),'timeline',json_object('segments',json((SELECT coalesce(json_group_array(json(segment.value)),'[]') FROM json_each(d.body,'$.timeline.segments') segment WHERE json_extract(segment.value,'$.leaseEpoch')=json_extract(d.body,'$.leaseEpoch')))),'leaseEpoch',json_extract(d.body,'$.leaseEpoch'))" : 'd.body'; body=body.replaceAll('d.body',executionBody); conditions.push('i.task_id=?'); args.push(q.taskId)
 } else if(q.collection==='authorizations'){
  from=taskArchive?'observer_human_index i LEFT JOIN dynamic_tasks d ON d.id=i.task_id LEFT JOIN dynamic_archived_tasks a ON a.id=i.task_id':'observer_human_index i JOIN dynamic_tasks d ON d.id=i.task_id';order='i.pending DESC,i.sort_key DESC,i.id'
  const noticeWhere=table=>`json_extract(${table}.body,'$.taskId')=i.task_id AND json_extract(${table}.body,'$.payload.humanRequestId')=json_extract(${taskBody},'$.humanRequests['||i.position||'].requestId') AND json_extract(${table}.body,'$.payload.audience')='operator'`
  const notice=tableExists(db,'dynamic_archived_notifications')?`SELECT body FROM (SELECT rowid AS sequence,body FROM dynamic_notifications n WHERE ${noticeWhere('n')} UNION ALL SELECT sequence,body FROM dynamic_archived_notifications n WHERE ${noticeWhere('n')}) ORDER BY sequence LIMIT 1`:`SELECT n.body FROM dynamic_notifications n WHERE ${noticeWhere('n')} ORDER BY rowid LIMIT 1`
  body=`json_object('taskId',i.task_id,'groupId',i.group_id,'objective',json_extract(${taskBody},'$.objective'),'humanRequests',json_array(json_extract(${taskBody},'$.humanRequests['||i.position||']')),'observerNotice',json((${notice})))`
  if(q.requestId){if(!q.taskId)throw error('OBSERVER_PAGE_INVALID');conditions.push('i.id=json_array(?,?)');args.push(q.taskId,q.requestId)}
  if(q.filter==='pending')conditions.push('i.pending=1')
  else if(q.filter&&q.filter!=='all'){conditions.push('i.status=?');args.push(q.filter)}
 } else if (q.collection === 'coordination-sources') {
  from = 'dynamic_coordination_sources d'; order = "json_extract(d.body,'$.createdAt') DESC,d.id"; body = 'd.body'
  if (q.groupId) {conditions.push("json_extract(d.body,'$.groupId')=?");args.push(q.groupId)}
 } else throw error('OBSERVER_PAGE_INVALID')
 const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
 // COUNT reads the narrow covering index, never deserializes a historical body.
 const countFrom = q.collection === 'tasks' ? 'observer_task_index i' : q.collection === 'executions' ? 'observer_execution_index i' : q.collection==='authorizations'?'observer_human_index i':from
 const total = db.prepare(`SELECT count(*) AS n FROM ${countFrom} ${where}`).get(...args).n
 const indexed = ['tasks','executions','authorizations'].includes(q.collection)
 const prefix = indexed ? `WITH page_ids AS MATERIALIZED (SELECT i.* FROM ${countFrom} ${where} ORDER BY ${order} LIMIT ? OFFSET ?) ` : ''
 const pageFrom = indexed ? from.replace(countFrom,'page_ids i') : from
 const suffix = indexed ? `ORDER BY ${order}` : `${where} ORDER BY ${order} LIMIT ? OFFSET ?`
 // Historical cards have no execution panel. Mixed task pages only count sessions for unarchived rows.
 const executionCounts = q.collection === 'tasks' && !q.summary && q.archived !== true
  ? ",CASE WHEN i.archived=0 THEN (SELECT count(*) FROM observer_execution_index e WHERE e.task_id=i.id) END AS execution_count,CASE WHEN i.archived=0 THEN (SELECT count(*) FROM observer_execution_index e WHERE e.task_id=i.id AND e.state IN ('succeeded','completed')) END AS completed_count" : ''
 const rows = db.prepare(`${prefix}SELECT ${body} AS body${q.collection === 'tasks' && !q.summary ? ',i.state AS board_state,' + pendingFollowUp.plan + ' AS follow_up_plan,' + lifecycleStage + ' AS lifecycle_stage' : ''}${executionCounts} FROM ${pageFrom} ${suffix}`).all(...args,limit,offset)
 if(rows.some(row=>row.body==null))throw error('OBSERVER_PAGE_DATA_MISSING')
 const items = rows.map(row => ({...JSON.parse(row.body), ...(q.summary && q.collection === 'executions' ? {drained:!!JSON.parse(row.body).drained,recovering:!!JSON.parse(row.body).recovering} : row.board_state ? {state:row.board_state,...(row.lifecycle_stage ? {lifecycleStage:row.lifecycle_stage} : {}),...(row.follow_up_plan ? {pendingFollowUp:true,followUpPlan:JSON.parse(row.follow_up_plan)} : {}),...(row.execution_count == null ? {} : {executionCount:row.execution_count,completedExecutionCount:row.completed_count})} : {})}))
 const taskItems=q.collection==='tasks'?items.map(task=>{
  const value=projectTaskClosure(task)
  return value.state==='cancelled'||value.status==='closed'?{...value,state:'closed'}:value
 }):items
 if(q.collection==='tasks'&&!q.summary) markPeerWaits(db,taskItems)
 return { items: q.collection === 'tasks' && !q.summary ? pageTaskDurations(db, pageTaskElapsed(taskItems)) : taskItems, total,offset,limit,revision:currentRevision,nextOffset:offset+rows.length<total?offset+rows.length:null }
}

export function observerGroupQuery(db,q) {
 if(!installObserverPagination(db))throw error('OBSERVER_PAGINATION_MIGRATION_REQUIRED')
 if(typeof q.groupId!=='string'||!q.groupId)throw error('OBSERVER_PAGE_INVALID')
 if(q.kind==='observer.group-version')return String(db.prepare('SELECT revision FROM observer_group_versions WHERE group_id=?').get(q.groupId)?.revision??0)
 const fields=(names)=>`json_object(${names.map(name=>`'${name}',json_extract(body,'$.${name}')`).join(',')}) AS body`
 const read=(table,select,where,args)=>{
  const archived=table.replace('dynamic_','dynamic_archived_')
  if(['dynamic_notifications','dynamic_task_events','dynamic_receipts'].includes(table)&&tableExists(db,archived))return db.prepare(`SELECT body FROM (SELECT rowid AS sequence,${select} FROM ${table} WHERE ${where} UNION ALL SELECT sequence,${select} FROM ${archived} WHERE ${where}) ORDER BY sequence`).all(...args,...args).map(row=>JSON.parse(row.body))
  return db.prepare(`SELECT ${select} FROM ${table} WHERE ${where}`).all(...args).map(row=>JSON.parse(row.body))
 }
 if(q.kind==='observer.notification-sources'){
  if(typeof q.notificationId!=='string'||!q.notificationId)throw error('OBSERVER_PAGE_INVALID')
  const notices=read('dynamic_notifications','body',"id=? AND json_extract(body,'$.payload.conversationId')=?",[q.notificationId,q.groupId])
  if(notices.length!==1)return {sources:[],notifications:[],taskReplySources:[]}
  const notice=notices[0],candidateIds=new Set()
  if(typeof notice.payload?.sourceId==='string')candidateIds.add(notice.payload.sourceId)
  if(notice.taskId&&tableExists(db,'dynamic_source_links')){
   const links=db.prepare("SELECT body FROM dynamic_source_links WHERE json_extract(body,'$.taskId')=? AND json_extract(body,'$.conversationId')=? LIMIT 101").all(notice.taskId,q.groupId)
   if(links.length>100)return {sources:[],notifications:[],taskReplySources:[]}
   for(const row of links)candidateIds.add(JSON.parse(row.body).sourceId)
  }
  if(candidateIds.size>100)return {sources:[],notifications:[],taskReplySources:[]}
  const candidates=read('dynamic_sources','body',"id IN (SELECT value FROM json_each(?)) AND json_extract(body,'$.groupId')=?",[JSON.stringify([...candidateIds]),q.groupId])
  const context=observerGroupQuery(db,{kind:'observer.message-contexts',groupId:q.groupId,messageIds:[...new Set(candidates.map(row=>row.messageId))],messages:candidates.map(row=>({messageId:row.messageId,version:row.version}))})
  const sources=context.sources.filter(source=>
   notice.payload?.sourceId===source.sourceId
    &&(notice.payload.sourceVersion??notice.payload.sourceRef?.messageVersion)===source.version
    &&(notice.payload.sourceRef?.messageId??notice.payload.sourceMessageId)===source.messageId
   ||context.taskReplySources.some(ref=>ref.notificationId===notice.id&&ref.taskId===notice.taskId&&ref.sourceId===source.sourceId&&ref.messageVersion===source.version))
  if(sources.some(source=>context.sources.filter(other=>other.messageId===source.messageId&&other.version===source.version).length!==1))return {sources:[],notifications:[],taskReplySources:[]}
  return {...context,sources}
 }
 if(q.kind==='observer.group-metadata')return {
  sources:read('dynamic_sources',fields(['sourceId','groupId','messageId','version','routed','processingCompleted','coordinationRetirement']),"json_extract(body,'$.groupId')=?",[q.groupId]).map(source=>({...source,routed:source.routed===1||source.routed===true})),
 }
 if(!['observer.message-contexts','observer.message-list-contexts'].includes(q.kind)||!Array.isArray(q.messageIds)||q.messageIds.length>100||q.messageIds.some(id=>typeof id!=='string'))throw error('OBSERVER_PAGE_INVALID')
 const ids=JSON.stringify(q.messageIds), args=[q.groupId,ids]
 if(q.kind==='observer.message-list-contexts')return {
  sources:read('dynamic_sources',fields(['sourceId','groupId','messageId','version','routed','processingCompleted','coordinationRetirement']),"json_extract(body,'$.groupId')=? AND json_extract(body,'$.messageId') IN (SELECT value FROM json_each(?)) AND EXISTS(SELECT 1 FROM json_each(?) requested WHERE json_extract(requested.value,'$.messageId')=json_extract(dynamic_sources.body,'$.messageId') AND json_extract(requested.value,'$.version')=json_extract(dynamic_sources.body,'$.version'))",[...args,JSON.stringify(q.messages??[])]).map(source=>({...source,routed:source.routed===1||source.routed===true})),
 }
 const sources=read('dynamic_sources','body',"json_extract(body,'$.groupId')=? AND json_extract(body,'$.messageId') IN (SELECT value FROM json_each(?))"+(q.messages?" AND EXISTS(SELECT 1 FROM json_each(?) requested WHERE json_extract(requested.value,'$.messageId')=json_extract(dynamic_sources.body,'$.messageId') AND json_extract(requested.value,'$.version')=json_extract(dynamic_sources.body,'$.version'))":''),q.messages?[...args,JSON.stringify(q.messages)]:args)
 const sourceIds=JSON.stringify(sources.map(source=>source.sourceId))
 const links=tableExists(db,'dynamic_source_links')?read('dynamic_source_links',fields(['taskId','conversationId','sourceId','messageVersion']),"json_extract(body,'$.conversationId')=? AND json_extract(body,'$.sourceId') IN (SELECT value FROM json_each(?))",[q.groupId,sourceIds]).filter(link=>sources.some(source=>source.sourceId===link.sourceId&&source.version===link.messageVersion)):[]
 const taskIds=JSON.stringify([...new Set(links.map(link=>link.taskId))])
 const notifications=read('dynamic_notifications','body',"json_extract(body,'$.payload.conversationId')=? AND (coalesce(json_extract(body,'$.payload.sourceRef.messageId'),json_extract(body,'$.payload.sourceMessageId')) IN (SELECT value FROM json_each(?)) OR json_extract(body,'$.taskId') IN (SELECT value FROM json_each(?)))",[...args,taskIds])
 const taskReplySources=[]
 if(links.length&&tableExists(db,'dynamic_task_events')&&tableExists(db,'dynamic_receipts')){
  // 当前任务来源会继续增长；只用回复准备前已提交的任务快照证明共同回复覆盖范围。
  const events=read('dynamic_task_events',fields(['taskId','commandId','recordedAt','requirementRevision']),"json_extract(body,'$.taskId') IN (SELECT value FROM json_each(?)) AND json_type(body,'$.commandId')='text'",[taskIds])
  const receiptIds=JSON.stringify([...new Set(events.map(event=>event.commandId))])
  const snapshots=read('dynamic_receipts',"json_object('receiptId',id,'taskId',json_extract(body,'$.result.task.taskId'),'groupId',json_extract(body,'$.result.task.groupId'),'requirementRevision',json_extract(body,'$.result.task.requirementRevision'),'sourceRefs',json_extract(body,'$.result.task.sourceRefs'),'updatedAt',json_extract(body,'$.result.task.updatedAt')) AS body",'id IN (SELECT value FROM json_each(?))',[receiptIds])
  for(const notification of notifications){
   const preparedAt=Date.parse(notification.createdAt)
   if(!notification.taskId||!Number.isFinite(preparedAt))continue
   const scopes=snapshots.filter(snapshot=>snapshot.taskId===notification.taskId&&snapshot.groupId===q.groupId&&snapshot.requirementRevision===notification.requirementRevision
    &&Array.isArray(snapshot.sourceRefs)&&Date.parse(snapshot.updatedAt)<=preparedAt
    &&(!notification.payload.sourceId||snapshot.sourceRefs.includes(notification.payload.sourceId))
    &&events.some(event=>event.commandId===snapshot.receiptId&&event.taskId===snapshot.taskId&&event.requirementRevision===snapshot.requirementRevision&&Date.parse(event.recordedAt)<=preparedAt))
   for(const source of sources){
    if(!links.some(link=>link.taskId===notification.taskId&&link.sourceId===source.sourceId&&link.messageVersion===source.version)||!scopes.some(snapshot=>snapshot.sourceRefs.includes(source.sourceId)))continue
    taskReplySources.push({notificationId:notification.id,sourceId:source.sourceId,messageVersion:source.version,taskId:notification.taskId})
   }
  }
 }
 const coordinationSources=read('dynamic_coordination_sources','body',"json_extract(body,'$.groupId')=? AND json_extract(body,'$.sourceMessageId') IN (SELECT value FROM json_each(?))",args)
 const arrangements=read('dynamic_coordination','body','id IN (SELECT value FROM json_each(?))',[JSON.stringify([...new Set(coordinationSources.map(source=>source.coordinationId).filter(Boolean))])])
 return {sources,notifications,taskReplySources,coordinationSources,arrangements}
}
