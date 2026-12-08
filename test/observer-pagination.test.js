import {createHash} from 'node:crypto'
import {responseTiming} from '../packages/web-console/server/response-times.js'
import {readFile} from 'node:fs/promises'
import {runInNewContext} from 'node:vm'
import {taskWorkspaceReady} from '../packages/dingtalk-core/session-workspaces.js'
import {observerWorkMetadata} from '../packages/dingtalk-core/observer-work-index.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync, constants } from 'node:sqlite'
import { dirname, join } from 'node:path'
import { installObserverPagination, installObserverArchivePagination, observerPage, observerGroupQuery } from '../packages/dingtalk-core/observer-pagination.js'

function fixture(t,{archives=false}={}) {
 const db = new DatabaseSync(':memory:');t.after(()=>db.close())
 for(const name of ['tasks','executions','wakes','coordination_sources','sources','notifications','coordination']) db.exec(`CREATE TABLE dynamic_${name}(id TEXT PRIMARY KEY,body TEXT)`)
 const put=(table,id,value)=>db.prepare(`INSERT INTO dynamic_${table}(id,body) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body`).run(id,JSON.stringify({id,...value}))
 if(archives)for(const name of ['tasks','executions','wakes','notifications','receipts'])db.exec(`CREATE TABLE dynamic_archived_${name}(id TEXT PRIMARY KEY,sequence INTEGER NOT NULL,body TEXT)` )
 installObserverPagination(db,{migrate:true})
 return {db,put,page:q=>observerPage(db,q,'test')}
}

test('task cards use creation-to-final wall time without reading reopen receipts or execution time', t => {
 t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,10,3,2)})
 const {db,put,page}=fixture(t,{archives:true})
 db.exec('CREATE TABLE dynamic_receipts(id TEXT PRIMARY KEY,body TEXT)')
 const iso=n=>new Date(Date.UTC(2026,10,3,0,n)).toISOString()
 const task={taskId:'t',title:'reopened',status:'completed',control:'active',drained:true,runSequence:2,requirementRevision:2,createdAt:iso(0),updatedAt:iso(99),completion:{at:iso(50),requirementRevision:2},groupId:'g'}
 put('tasks','t',task)
 put('tasks','off-page',{...task,taskId:'off-page',updatedAt:iso(1)})
 for(const executionId of ['parallel-a','parallel-b'])put('executions',executionId,{executionId,taskId:'t',status:'succeeded',drained:true,runTiming:{elapsedMs:10*3600000}})
 put('wakes','wake:reopen-t',{taskId:'t',kind:'task.reopen',wakeId:'wake:reopen-t',createdAt:iso(40),payload:{requirementRevision:2,controlRevision:1}})
 put('receipts','reopen-t',{result:{task:{taskId:'t',status:'active',controlRevision:1,requirementRevision:2,runSequence:2,completion:null}}})
 put('receipts','complete:t:1',{result:{task:{taskId:'t',status:'completed',requirementRevision:1,runSequence:1,completion:{at:iso(10),requirementRevision:1,result:{summary:'PRIVATE_COMPLETION'}}}}})
 // A large off-page payload must never be fetched or JSON-decoded by card timing.
 for(let n=0;n<100;n++)put('receipts',`unused-${n}`,{privateBody:'PRIVATE_OFF_PAGE'.repeat(100)})
 const queries=[],proxy=new Proxy(db,{get(target,key){if(key==='prepare')return sql=>{queries.push(sql);return target.prepare(sql)};const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value}})
 const result=observerPage(proxy,{collection:'tasks',offset:0,limit:1},'test')
 assert.equal(result.items[0].taskId,'t')
 assert.equal(result.items[0].executionCount,2)
 assert.deepEqual(result.items[0].elapsedTiming,{complete:true,closedMs:50*60000,activeSince:null})
 assert.equal(JSON.stringify(result.items[0].elapsedTiming).includes('PRIVATE'),false)
 assert.equal(queries.filter(sql=>sql.includes('FROM dynamic_wakes')).length,0)
 assert.equal(queries.filter(sql=>sql.includes('FROM dynamic_receipts r')).length,0)
 db.prepare('DELETE FROM dynamic_receipts WHERE id=?').run('complete:t:1')
 assert.deepEqual(page({collection:'tasks',limit:1}).items[0].elapsedTiming,{complete:true,closedMs:50*60000,activeSince:null})
 // Missing or archived historical receipts do not change the current task endpoints.
 put('receipts','complete:t:1',{archivedTaskId:'t'})
 db.prepare('INSERT INTO dynamic_archived_receipts VALUES(?,?,?)').run('complete:t:1',1,JSON.stringify({result:{task:{taskId:'t',status:'completed',requirementRevision:1,runSequence:1,completion:{at:iso(10),requirementRevision:1}}}}))
 assert.equal(page({collection:'tasks',limit:1}).items[0].elapsedTiming.closedMs,50*60000)
})
test('task page joins only selected topic names once per group/id without reading topic history', async t => {
 const {put,page}=fixture(t)
 const refs=[{topicId:'shared',revision:2},{groupId:'other',topicId:'shared',revision:4},{topicId:'missing',revision:1}]
 for(let i=0;i<3;i++)put('tasks',`t${i}`,{taskId:`t${i}`,groupId:'web:g',sourceGroupId:'g',status:'active',control:'active',drained:true,updatedAt:'same',topicRefs:i<2?refs:[{topicId:'off-page',revision:1}]})
 const source=await readFile(new URL('../packages/dingtalk-core/task-session-service.js',import.meta.url),'utf8')
 const projection=source.slice(source.indexOf('  const taskTopicRefs ='),source.indexOf('  const taskDTO ='))
 const method=source.slice(source.indexOf('    async boardTasks(options)'),source.indexOf('    async taskDecisions('))
 const lookups=[],queries=[]
 const board=runInNewContext(`(()=>{${projection};return ({${method}}).boardTasks})()`,{Map,dirname,taskWorkspaceReady,ctx:{sessionPersistence:{path:id=>'/log/'+id}},root:'/fixture',taskFilePath:(...args)=>join(...args),taskSessionLogRoot:()=>'/log',
  residentStore:{getTopic(groupId,topicId){lookups.push([groupId,topicId]);return topicId==='missing'?undefined:{title:groupId==='g'?'事项甲':'事项乙',get messages(){throw new Error('topic history must not be projected')}}}},
  query:async(kind,args)=>{queries.push(kind);assert.equal(kind,'observer.page');return page(args)}})
 const result=await board({offset:0,limit:2,state:'inactive'})
 assert.equal(result.total,3);assert.equal(result.items.length,2)
 assert.deepEqual(lookups,[['g','shared'],['other','shared'],['g','missing']])
 assert.deepEqual(queries,['observer.page'])
 for(const task of result.items){assert.deepEqual(Array.from(task.topicRefs,ref=>ref.title),['事项甲','事项乙',null]);assert.equal(task.topicRefs[1].revision,4);assert.equal(task.topicRefs[1].groupId,'other');assert.equal(task.topicRefs[0].messages,undefined)}
 assert.equal(page({collection:'tasks',offset:0,limit:1}).items[0].topicRefs[0].title,undefined,'名称仅做读取投影，不回写任务引用')
})
test('history task pages skip execution counts and session navigation while details stay paged', async t => {
 const {db,put,page}=fixture(t,{archives:true})
 for(let i=0;i<3;i++) {
  put('tasks',`history-${i}`,{taskId:`history-${i}`,status:'completed',drained:true,archivedAt:'time',updatedAt:'same',title:'历史事项'})
  put('executions',`execution-${i}`,{executionId:`execution-${i}`,taskId:`history-${i}`,status:'succeeded',drained:true,input:{title:'既有执行'}})
 }
 db.exec('INSERT INTO dynamic_archived_tasks SELECT id,rowid,body FROM dynamic_tasks; DELETE FROM dynamic_tasks;')
 let executionReads=0
 db.setAuthorizer((action,table)=>{if(action===constants.SQLITE_READ&&['observer_execution_index','dynamic_executions','dynamic_archived_executions'].includes(table)){executionReads++;return constants.SQLITE_DENY}return constants.SQLITE_OK})
 try {
  const source=await readFile(new URL('../packages/dingtalk-core/task-session-service.js',import.meta.url),'utf8')
  const projection=source.slice(source.indexOf('  const taskTopicRefs ='),source.indexOf('  const taskDTO ='))
  const method=source.slice(source.indexOf('    async boardTasks(options)'),source.indexOf('    async taskDecisions('))
  const board=runInNewContext(`(()=>{${projection};return ({${method}}).boardTasks})()`,{Map,query:async(kind,args)=>{assert.equal(kind,'observer.page');return page(args)},
   dirname,root:'/fixture',taskFilePath(){throw new Error('history list must not build execution navigation')},taskSessionLogRoot(){throw new Error('history list must not build log paths')}})
  const first=await board({archived:true,limit:2}),last=await board({archived:true,offset:first.nextOffset,limit:2,revision:first.revision})
  assert.equal(first.total,3);assert.equal(first.items.length,2);assert.equal(last.items.length,1);assert.equal(last.nextOffset,null)
  for(const task of [...first.items,...last.items])for(const field of ['executionCount','completedExecutionCount','session'])assert.equal(Object.hasOwn(task,field),false,field)
  assert.equal(executionReads,0)
 } finally {db.setAuthorizer(null)}
 put('tasks','current',{taskId:'current',status:'active',control:'active',drained:true,updatedAt:'same'})
 put('executions','current-execution',{executionId:'current-execution',taskId:'current',status:'succeeded',drained:true})
 const mixed=page({collection:'tasks',archived:'all'})
 assert.equal(mixed.items.find(task=>task.taskId==='current').completedExecutionCount,1)
 assert(mixed.items.filter(task=>task.archivedAt).every(task=>!Object.hasOwn(task,'executionCount')))
 const detail=page({collection:'executions',taskId:'history-0',summary:true,limit:1})
 assert.equal(detail.total,1);assert.equal(detail.items[0].executionId,'execution-0')
})
test('page materialization is bounded, ordered and count uses metadata, not historical bodies',t=>{
 const {db,put}=fixture(t)
 db.exec('BEGIN')
 for(let n=0;n<1000;n++) put('tasks',`t${String(n).padStart(4,'0')}`,{taskId:`t${n}`,groupId:'g',status:'active',control:'active',drained:true,updatedAt:'same',dialogue:[{text:'large omitted dialogue'}]})
 db.exec('COMMIT')
 let materialized=0;const sql=[]
 const observed={prepare(query){sql.push(query);const statement=db.prepare(query);return {get:(...a)=>statement.get(...a),all:(...a)=>{const rows=statement.all(...a);if(query.includes(' AS body'))materialized+=rows.length;return rows}}}}
 const result=observerPage(observed,{collection:'tasks',state:'inactive',offset:510,limit:10},'test')
 assert.equal(result.total,1000);assert.equal(result.items.length,10);assert.equal(materialized,10)
 assert.equal(result.items[0].id,'t0510');assert.equal(result.items[0].dialogue,undefined)
 assert(sql.some(q=>q.includes('count(*) AS n FROM observer_task_index i')))
 assert(sql.some(q=>q.includes('WITH page_ids AS MATERIALIZED (SELECT i.* FROM observer_task_index i')))
 // A terminal-state OR may require sorting, but only the materialized IDs are sorted.
 put('tasks','done',{taskId:'done',status:'completed',updatedAt:'same'})
 put('tasks','cancelled',{taskId:'cancelled',control:'cancelled',updatedAt:'same'})
 assert.equal(observerPage(observed,{collection:'tasks',state:'completed',limit:1},'test').items.length,1)
 const plan=db.prepare('EXPLAIN QUERY PLAN SELECT count(*) FROM observer_task_index WHERE archived=0 AND state=?').all('inactive')
 assert(plan.some(row=>row.detail.includes('COVERING INDEX')))
})
test('follow-up pages only current plans and leaves exceptions visible in all tasks', t => {
 const {db,put,page}=fixture(t,{archives:true})
 db.exec("CREATE TABLE dynamic_task_progress_followup(task_id TEXT PRIMARY KEY,body TEXT); CREATE TABLE dynamic_task_routine_review(task_id TEXT PRIMARY KEY,reviewed_at TEXT); CREATE TABLE dynamic_router_work_routes(id TEXT PRIMARY KEY,body TEXT); CREATE TABLE dynamic_external_progress(id TEXT PRIMARY KEY,scope TEXT,body TEXT)")
 const saved=db.prepare('INSERT INTO dynamic_task_progress_followup VALUES (?,?)')
 const now='2026-12-04T12:00:00.000Z',old='2026-12-03T12:00:00.000Z',future='2026-12-05T12:00:00.000Z'
 const task={groupId:'scope',conversationId:'scope',status:'completed',control:'active',drained:true,requirementRevision:1,controlRevision:2,updatedAt:now}
 const nextStep={action:'核实测试结果',owner:'Router',expectedAt:future,estimated:false,waitKind:'scheduled'}
 const add=(id,patch={},follow={})=>{
  put('tasks',id,{...task,...patch,taskId:id})
  if(follow!==null)saved.run(id,JSON.stringify({conversationId:'scope',taskVersion:[1,2,0],nextStep,...follow}))
 }
 put('notifications','sent-receipt',{kind:'router-reply',state:'delivered',deliveredAt:old,payload:{conversationId:'scope',completionBinding:{taskId:'a-past',commandId:'done-a'},replyToActorId:'supplier'}})
 add('a-past',{completion:{commandId:'done-a'}}, {nextStep:{...nextStep,expectedAt:old,waitKind:'reply',assistanceReceipt:{notificationId:'sent-receipt',recipientActorId:'supplier'},waitingFor:'等对方回复'}})
 add('b-current',{ownerActorId:'original-requester'}, {nextStep:{...nextStep,owner:'验收跟进人',estimated:true},deliveryAt:'2027-03-01T00:00:00.000Z',nextAt:'2027-02-01T00:00:00.000Z'})
 add('c-routed',{groupId:'work-group',metadata:{routerOwned:true}}, {})
 put('router_work_routes','c-routed',{conversationId:'scope'})
 add('d-future',{status:'active'}, {})
 add('e-standalone',{groupId:null,conversationId:null},{conversationId:'night-bot-self-check-standalone'})
 add('f-watch',{ownerActorId:'owner'}, {nextStep:{...nextStep,expectedAt:old,waitKind:'external-progress'}})
 add('x-stale-watch',{ownerActorId:'owner'}, {nextStep:{...nextStep,expectedAt:old,waitKind:'external-progress'}})
 for(const id of ['f-watch','x-stale-watch']){
  db.prepare('INSERT INTO dynamic_task_routine_review VALUES (?,?)').run(id,now)
  db.prepare('INSERT INTO dynamic_external_progress VALUES (?,?,?)').run(id,'scope',JSON.stringify({taskId:id,conversationId:'scope',actorId:'owner',taskVersion:id==='f-watch'?[1,2,0]:[1,2,1]}))
 }
 add('x-unsent-assistance',{completion:{commandId:'done-a'}}, {nextStep:{...nextStep,waitKind:'reply',assistanceReceipt:{notificationId:'sent-receipt',recipientActorId:'wrong-recipient'}}})
 add('x-unbound-prerequisite',{}, {nextStep:{...nextStep,waitKind:'prerequisite'}})
 put('notifications','intent-receipt',{kind:'cross-channel-reply',state:'delivered',deliveredAt:old,payload:{crossChannelRequest:{conversationId:'scope',effectId:'task-completed:done-f'},channelDestination:{type:'chat'},actorId:'supplier'}})
 add('g-sent-intent',{completion:{commandId:'done-f'}}, {assistanceExpectedNotificationId:'intent-receipt',nextStep:{...nextStep,waitKind:'reply',assistanceIntent:{recipientActorId:'supplier'}}})
 put('notifications','file-delivery',{kind:'cross-channel-reply',state:'delivered',deliveredAt:old,payload:{crossChannelRequest:{conversationId:'scope',effectId:'task-completed:done-file'},channelDestination:{type:'chat-room'},recipientActorIds:['supplier'],crossChannelFileSelection:{taskId:'x-file-not-assistance'}}})
 add('x-file-not-assistance',{completion:{commandId:'done-file'}}, {assistanceExpectedNotificationId:'file-delivery',nextStep:{...nextStep,waitKind:'reply',assistanceIntent:{recipientActorId:'supplier'}}})
 add('x-no-plan',{},null)
 add('x-time-only',{}, {nextStep:undefined,nextAt:future})
 add('x-stale',{}, {taskVersion:[1,2,3]})
 add('x-malformed-version',{}, {taskVersion:'not a version'})
 add('x-unrelated',{}, {conversationId:'elsewhere'})
 add('x-paused',{control:'paused'}, {})
 add('x-paused-active',{status:'active',control:'paused'}, {})
 add('x-delivered',{completion:{goalDeliveredAt:now}}, {})
 add('x-closed',{status:'closed'}, {})
 add('x-running',{status:'active',drained:false}, {})
 add('x-settled',{completion:{internalSettledAt:now}}, {})
 add('x-archived',{archivedAt:now}, {})
 add('x-restore',{archiveRestoreHold:true}, {})
 add('x-internal',{metadata:{internalReview:true}}, {})
 add('x-invalid',{}, {nextStep:{...nextStep,expectedAt:'not a date'}})
 add('x-blank',{}, {nextStep:{...nextStep,owner:' '}})
 add('x-reviewed',{}, {nextStep:{...nextStep,expectedAt:old},nextAt:old})
 db.prepare('INSERT INTO dynamic_task_routine_review VALUES (?,?)').run('x-reviewed',now)
 const args={collection:'tasks',state:'follow-up',limit:2}
 const first=page(args), second=page({...args,offset:2,revision:first.revision}), last=page({...args,offset:4})
 const all=page({...args,limit:100});const attention=page({...args,state:'attention',limit:100})
 assert.equal(first.total,6)
 assert.equal(all.items.length,6)
 assert.ok(attention.total>0)
 const allTasks=page({collection:'tasks',limit:100}).items
 assert.ok(attention.items.every(item=>allTasks.some(task=>task.taskId===item.taskId)&&!all.items.some(task=>task.taskId===item.taskId)))
 assert.deepEqual(first.items.map(x=>x.taskId),['a-past','b-current'])
 assert.equal(first.nextOffset,2)
 assert.deepEqual(second.items.map(x=>x.taskId),['c-routed','d-future'])
 assert.deepEqual(last.items.map(x=>x.taskId),['e-standalone','g-sent-intent'])
 assert.equal(last.nextOffset,null)
 for(const item of [...first.items,...second.items,...last.items])assert.equal(item.pendingFollowUp,true)
 assert.equal(first.items[0].state,'completed')
 assert.deepEqual(first.items[0].followUpPlan,{action:nextStep.action,owner:nextStep.owner,expectedAt:old,estimated:false,waitingFor:'等对方回复'})
 assert.deepEqual(first.items[1].followUpPlan,{action:nextStep.action,owner:'验收跟进人',expectedAt:future,estimated:true})
 assert.equal(allTasks.find(task=>task.taskId==='f-watch').pendingFollowUp,undefined)
 assert.deepEqual(page({collection:'tasks',taskId:'b-current',archived:'all',limit:1}).items[0].followUpPlan,first.items[1].followUpPlan)
 assert.equal(page({collection:'tasks',taskId:'a-past',archived:'all',limit:1}).items[0].pendingFollowUp,true)
 for(const taskId of ['x-stale','x-unrelated','x-blank','x-time-only','x-delivered','x-unsent-assistance','x-unbound-prerequisite','x-file-not-assistance']){
  const item=page({collection:'tasks',taskId,archived:'all',limit:1}).items[0]
  assert.ok(item)
  assert.equal(item.followUpPlan,undefined,taskId)
 }
 const plain=page({collection:'tasks',state:'completed',taskId:'x-no-plan'}).items[0]
 assert.equal(plain.state,'completed')
 assert.equal(plain.pendingFollowUp,undefined)
 assert.equal(page({...args,archived:true}).total,0)
 assert.equal(page({...args,groupId:'scope',limit:100}).items.filter(x=>x.pendingFollowUp).length,4)
 db.prepare('INSERT INTO dynamic_task_routine_review VALUES (?,?)').run('a-past',now)
 assert.throws(()=>page({...args,revision:first.revision}),{code:'OBSERVER_PAGE_STALE'})
 assert.equal(page({...args,limit:100}).items.filter(x=>x.pendingFollowUp).length,5)
})
test('lifecycle categories page real progress, current plans and exceptions without hiding old dependencies',t=>{
 const {db,put,page}=fixture(t,{archives:true})
 db.exec('CREATE TABLE dynamic_task_progress_followup(task_id TEXT PRIMARY KEY,body TEXT); CREATE TABLE dynamic_dependencies(id TEXT PRIMARY KEY,body TEXT)')
 const base={groupId:'g',status:'active',control:'active',drained:true,requirementRevision:1,controlRevision:1,contextRevision:0}
 const tasks={'executing':{drained:false},'queue-ready':{},'queued-dependency':{},'with-plan':{},
  'recovery':{drained:false,recovering:true},'failed-recovery':{drained:false,recovering:true,sessionFailure:{code:'TASK_SESSION_DRAIN_FAILED'}},
  'paused':{control:'paused'},'completed-pencil':{status:'completed'},'closed':{status:'closed'},'delivered':{status:'completed',completion:{goalDeliveredAt:'2026-12-01T00:00:00.000Z'}}}
 for(const [taskId,extra] of Object.entries(tasks))put('tasks',taskId,{...base,taskId,updatedAt:'same',...extra})
 for(const taskId of ['queue-ready','queued-dependency','with-plan'])put('wakes','wake:'+taskId,{taskId,state:'pending'})
 put('dependencies','dep:moved',{taskId:'queue-ready',state:'satisfied',prerequisiteTaskId:'paused',prerequisiteRequirementRevision:1})
 assert.equal(page({collection:'tasks',state:'progressing',taskId:'queue-ready'}).total,0,'a formerly accepted but now paused prerequisite cannot make its dependent runnable')
 db.prepare('DELETE FROM dynamic_dependencies WHERE id=?').run('dep:moved')
 for(const taskId of ['queued-dependency','with-plan'])put('dependencies','dep:'+taskId,{taskId,state:'pending'})
 const expectedAt='2026-12-01T00:00:00.000Z'
 db.prepare('INSERT INTO dynamic_task_progress_followup VALUES (?,?)').run('with-plan',JSON.stringify({conversationId:'g',taskVersion:[1,1,0],
  nextStep:{action:'Check original dependency',owner:'Router',expectedAt,estimated:false,waitKind:'scheduled'}}))
 const progressing=page({collection:'tasks',state:'progressing',limit:2})
 assert.equal(progressing.total,3)
 assert.deepEqual([...progressing.items,...page({collection:'tasks',state:'progressing',limit:2,offset:2,revision:progressing.revision}).items]
  .map(v=>[v.taskId,v.lifecycleStage]),[['executing','executing'],['queue-ready','queued'],['recovery','recovering']])
 const attention=page({collection:'tasks',state:'attention'})
 assert.deepEqual(attention.items.map(v=>[v.taskId,v.lifecycleStage]),[['completed-pencil','attention'],['failed-recovery','attention'],['paused','attention'],['queued-dependency','attention']])
 assert.deepEqual(page({collection:'tasks',state:'follow-up'}).items.map(v=>[v.taskId,v.followUpPlan?.expectedAt]),[['with-plan',expectedAt]])
 assert.equal(page({collection:'tasks',state:'not-running'}).items.find(v=>v.taskId==='queued-dependency').state,'queued','legacy filter remains compatible')
})

test('updates between pages are rejected rather than silently duplicating or skipping rows',t=>{
 const {put,page}=fixture(t)
 for(const id of ['a','b','c'])put('tasks',id,{taskId:id,status:'active',drained:true,updatedAt:'same'})
 const first=page({collection:'tasks',limit:2})
 assert.deepEqual(first.items.map(v=>v.id),['a','b'])
 assert.deepEqual(page({collection:'tasks',offset:2,limit:2,revision:first.revision}).items.map(v=>v.id),['c'])
 put('tasks','a',{taskId:'a',status:'active',drained:true,updatedAt:'new'})
 assert.throws(()=>page({collection:'tasks',offset:2,limit:2,revision:first.revision}),{code:'OBSERVER_PAGE_STALE'})
})
test('board membership follows execution, wake, human, cancel and archive changes transactionally',t=>{
 const {put,page}=fixture(t)
 const task={taskId:'t',groupId:'g',status:'active',control:'active',drained:true}
 put('tasks','t',task)
 assert.equal(page({collection:'tasks',state:'inactive'}).total,1)
 put('executions','e',{taskId:'t',status:'queued',drained:true})
 assert.equal(page({collection:'tasks',state:'queued'}).total,1)
 put('tasks','t',{...task,humanRequests:[{status:'waiting-reply'}]})
 assert.equal(page({collection:'tasks',state:'inactive'}).total,1)
 put('tasks','t',{...task,control:'cancelled'})
 assert.equal(page({collection:'tasks',state:'completed'}).total,0)
 assert.equal(page({collection:'tasks',state:'cancelled'}).total,1)
 put('tasks','t',{...task,archivedAt:'2026-10-28'})
 assert.equal(page({collection:'tasks'}).total,0)
 assert.equal(page({collection:'tasks',archived:true}).total,1)
})
test('execution/source bodies only deserialize requested page and preserve stable order',t=>{
 const {put,page}=fixture(t)
 for(let n=0;n<22;n++){put('executions',`e${n}`,{taskId:'t',prompt:'body'});put('coordination_sources',`s${String(n).padStart(2,'0')}`,{groupId:'g',createdAt:'same'})}
 const executions=page({collection:'executions',taskId:'t',offset:20,limit:2})
 assert.equal(executions.total,22);assert.deepEqual(executions.items.map(i=>i.id),['e20','e21']);assert.equal(executions.nextOffset,null)
 const sources=page({collection:'coordination-sources',groupId:'g',offset:10,limit:2})
 assert.equal(sources.total,22);assert.deepEqual(sources.items.map(i=>i.id),['s10','s11'])
})
test('GET pagination never initializes or migrates an existing ledger',t=>{
 const db=new DatabaseSync(':memory:');t.after(()=>db.close())
 assert.equal(installObserverPagination(db),false)
 assert.throws(()=>observerPage(db,{collection:'tasks'},'test'),{code:'OBSERVER_PAGINATION_MIGRATION_REQUIRED'})
 assert.equal(db.prepare("SELECT count(*) n FROM sqlite_master WHERE name LIKE 'observer_%'").get().n,0)
})

test('authorization paging reads individual request JSON and its exact operator notice',t=>{
 const {put,page}=fixture(t)
 const requests=Array.from({length:53},(_,i)=>({requestId:`r${String(i).padStart(2,'0')}`,status:i%2?'answered':'waiting-reply',createdAt:'same',question:`Question ${i}`}))
 put('tasks','t',{taskId:'t',groupId:'g',status:'active',drained:true,humanRequests:requests,objective:'Synthetic objective',dialogue:Array(1000).fill({text:'never return task dialogue'})})
 put('notifications','notice',{taskId:'t',payload:{humanRequestId:'r20',audience:'operator'},state:'delivered'})
 const selected=page({collection:'authorizations',filter:'pending',offset:10,limit:1})
 assert.equal(selected.total,27);assert.equal(selected.items.length,1)
 assert.equal(selected.items[0].humanRequests.length,1);assert.equal(selected.items[0].humanRequests[0].requestId,'r20')
 assert.equal(selected.items[0].observerNotice.id,'notice');assert.equal(selected.items[0].dialogue,undefined)
 assert.equal(page({collection:'authorizations',taskId:'t',requestId:'r52',limit:1}).items[0].humanRequests[0].question,'Question 52')
})

test('topic-task association paging covers archived tasks and source-group overrides',t=>{
 const {put,page}=fixture(t)
 for(let i=0;i<31;i++)put('tasks',`t${String(i).padStart(2,'0')}`,{taskId:`t${i}`,groupId:'web:g',sourceGroupId:'g',status:'active',drained:true,topicRefs:[{topicId:'topic',revision:1}],updatedAt:'same',...(i%2?{archivedAt:'at'}:{})})
 const result=page({collection:'tasks',groupId:'g',topicId:'topic',archived:'all',offset:20,limit:10})
 assert.equal(result.total,31);assert.equal(result.items.length,10);assert.equal(result.items[0].id,'t20')
 put('tasks','t20',{taskId:'t20',groupId:'other',status:'active',drained:true,topicRefs:[]})
 assert.equal(page({collection:'tasks',groupId:'g',topicId:'topic',archived:'all'}).total,30)
})

test('topic task summaries select only the visible SQL fields without execution or historical body reads',t=>{
 const {db,put}=fixture(t,{archives:true}), hidden='hidden-history-'.repeat(20000)
 for(let n=0;n<35;n++)put('tasks',`topic-task-${String(n).padStart(2,'0')}`,{taskId:'t'+n,groupId:'g',title:'关联任务'+n,
  status:'active',control:'active',drained:true,updatedAt:'same',topicRefs:[{topicId:'topic'}],
  request:hidden,objective:hidden,completion:{result:{summary:hidden}},decisions:[{body:hidden}],dialogue:[{text:hidden}],
  ...(n%2?{archivedAt:'2026-10-30'}:{})})
 db.exec("INSERT INTO dynamic_archived_tasks SELECT id,rowid,body FROM dynamic_tasks WHERE json_extract(body,'$.archivedAt') IS NOT NULL; DELETE FROM dynamic_tasks WHERE json_extract(body,'$.archivedAt') IS NOT NULL;")
 const sql=[],materialized=[]
 const observed={prepare(query){sql.push(query);const st=db.prepare(query);return {get:(...args)=>st.get(...args),all:(...args)=>{const rows=st.all(...args);if(query.includes(' AS body'))materialized.push(...rows);return rows}}}}
 const result=observerPage(observed,{collection:'tasks',groupId:'g',topicId:'topic',archived:'all',summary:true,offset:10,limit:10},'test')
 assert.equal(result.total,35);assert.equal(result.items.length,10);assert.equal(materialized.length,10)
 assert.deepEqual(result.items.map(item=>item.taskId),Array.from({length:10},(_,i)=>'topic-task-'+(i+10)))
 assert(result.items.every(item=>Object.keys(item).sort().join(',')==='archivedAt,state,taskId,title,updatedAt'))
 assert(result.items.every(item=>item.state==='inactive'))
 assert(!JSON.stringify(materialized).includes(hidden));assert(JSON.stringify(materialized).length<2200)
 const bodySql=sql.find(query=>query.includes(' AS body'))
 assert(bodySql.includes('WITH page_ids AS MATERIALIZED'))
 assert(!bodySql.includes('observer_execution_index'));assert(!bodySql.includes('json_remove'))
 assert(!bodySql.includes("'$.dialogue'"));assert(!bodySql.includes("'$.completion'"))
 const final=observerPage(db,{collection:'tasks',topicId:'topic',groupId:'g',archived:'all',summary:true,offset:30,limit:10,revision:result.revision},'test')
 assert.equal(final.items.length,5);assert.equal(final.nextOffset,null)
 put('tasks','another',{taskId:'another',title:'新任务',status:'active',drained:true,topicRefs:[{topicId:'topic'}],groupId:'g'})
 assert.throws(()=>observerPage(db,{collection:'tasks',summary:true,offset:20,limit:10,revision:result.revision},'test'),{code:'OBSERVER_PAGE_STALE'})
})

test('topic task service passes the summary page through without detail DTO or additional queries',async()=>{
 const source=await readFile(new URL('../packages/dingtalk-core/task-session-service.js',import.meta.url),'utf8')
 const method=source.slice(source.indexOf('    async boardTasks(options)'),source.indexOf('    async taskDecisions('))
 const page={items:[{taskId:'task',title:'任务',state:'running',archivedAt:null,updatedAt:'now'}],total:1,offset:0,limit:10,nextOffset:null}
 const queries=[]
 const board=runInNewContext(`({${method}}).boardTasks`,{query:async(kind,args)=>{queries.push({kind,...args});return page}})
 assert.equal(await board({summary:true,groupId:'g',topicId:'topic',archived:'all',offset:0,limit:10}),page)
 assert.deepEqual(queries,[{kind:'observer.page',collection:'tasks',summary:true,groupId:'g',topicId:'topic',archived:'all',offset:0,limit:10}])
})


test('work SQL read model excludes historical bodies while retaining the exact retry proof',t=>{
 const {db,put}=fixture(t)
 for(const name of ['coordination_members','coordination_schedules','coordination_occurrences','coordination_jobs','receipts'])db.exec(`CREATE TABLE dynamic_${name}(id TEXT PRIMARY KEY,body TEXT)`)
 const large='body-that-must-not-be-projected'.repeat(5000)
 put('coordination','c',{groupId:'g',title:'Work',proposal:{text:large}})
 put('coordination_members','m',{coordinationId:'c',taskId:'t',requirement:large,completionProof:{eventId:'event',hidden:large},waitingReason:{code:'synthetic',detail:large},command:{id:'cmd',kind:'task.supplement',args:{text:'Instruction',hidden:large}}})
 put('tasks','t',{taskId:'t',request:'short',dialogue:[{text:large}]})
 put('executions','e',{taskId:'t',prompt:large,result:{reply:large}})
 put('receipts','cmd',{result:{task:{taskId:'t'},sensitive:large}})
 put('coordination_occurrences','o',{coordinationId:'c',notificationId:'n'})
 const proof={category:'api',code:1,origin:'mcp_gateway',operation:'chat/get_conversation_info',reason:'topic_quote_guard_unavailable',retryable:true,message:'Synthetic refusal'}
 put('notifications','n',{state:'failed',payload:{conversationId:'g',sourceMessageId:'message',text:large},deliveryError:{phase:'send',knownNotSent:true,retryable:true,exitCode:1,stdout:'',stderr:JSON.stringify({error:proof,ignored:large})}})
 const sql=[];const observed={prepare(query){sql.push(query);return db.prepare(query)}}
 const model=observerWorkMetadata(observed,{groupId:'g'}),json=JSON.stringify(model)
 assert(!json.includes(large));assert.equal(model.executions[0].prompt,undefined);assert.equal(model.receipts[0].id,'cmd')
 const error=model.notifications[0].deliveryError
 assert.equal(error.knownNotSent,true);assert.equal(error.retryable,true);assert.equal(error.stdout,'');assert.deepEqual(JSON.parse(error.stderr),{error:proof})
 assert(sql.filter(query=>query.includes(' AS body')||query.includes('}) body')).every(query=>!/^SELECT body FROM/.test(query)))
})



test('archive move retains task/topic/human indexes and materializes only selected primary keys',t=>{
 const {db,put,page}=fixture(t,{archives:true})
 for(let n=0;n<1000;n++)put('tasks',`t${String(n).padStart(4,'0')}`,{taskId:`t${n}`,groupId:'g',status:'completed',drained:true,updatedAt:'same',archivedAt:'archive',topicRefs:[{topicId:'topic'}],humanRequests:[{requestId:`r${n}`,status:'answered',createdAt:'same',question:'full question'}],request:'full request '.repeat(300)})
 db.exec('INSERT INTO dynamic_archived_tasks SELECT id,rowid,body FROM dynamic_tasks; DELETE FROM dynamic_tasks;')
 assert.equal(db.prepare('SELECT count(*) n FROM observer_task_index').get().n,1000)
 const seen=[];const observed={prepare(sql){const st=db.prepare(sql);return {get:(...a)=>st.get(...a),all:(...a)=>{const rows=st.all(...a);if(sql.includes(' AS body'))seen.push({sql,args:a,rows:rows.length});return rows}}}}
 const result=observerPage(observed,{collection:'tasks',archived:true,topicId:'topic',groupId:'g',offset:510,limit:10},'test')
 assert.equal(result.total,1000);assert.equal(result.items.length,10)
 assert(result.items.every(item=>item.request.length>400&&item.archivedAt==='archive'))
 assert.equal(seen.reduce((n,x)=>n+x.rows,0),10)
 const plan=db.prepare('EXPLAIN QUERY PLAN '+seen[0].sql).all(...seen[0].args)
 assert(plan.some(row=>/SEARCH a USING INDEX/.test(row.detail)));assert(!plan.some(row=>/SCAN [ad]$/.test(row.detail)))
 assert.equal(page({collection:'tasks',limit:10}).total,0)
 assert.equal(page({collection:'authorizations',taskId:'t0000',requestId:'r0',limit:1}).items[0].humanRequests[0].question,'full question')
 const revision=result.revision;put('tasks','live',{taskId:'live',status:'active',drained:true,updatedAt:'later'})
 assert.throws(()=>page({collection:'tasks',archived:true,offset:520,limit:10,revision}),{code:'OBSERVER_PAGE_STALE'})
})

test('archived execution summaries and exact authorization notice remain readable',t=>{
 const {db,put,page}=fixture(t,{archives:true})
 put('tasks','task',{taskId:'task',status:'completed',drained:true,archivedAt:'archive',humanRequests:[{requestId:'request',status:'answered',createdAt:'time',question:'full question '.repeat(100)}]})
 for(let n=0;n<23;n++)put('executions',`e${n}`,{executionId:`e${n}`,taskId:'task',status:'succeeded',drained:true,input:{title:'title',prompt:'large prompt'},createdAt:'same'})
 put('notifications','notice',{id:'notice',taskId:'task',payload:{humanRequestId:'request',audience:'operator',text:'full notice',conversationId:'g',sourceMessageId:'message'}})
 db.exec('INSERT INTO dynamic_archived_executions SELECT id,rowid,body FROM dynamic_executions; DELETE FROM dynamic_executions; INSERT INTO dynamic_archived_notifications SELECT id,rowid,body FROM dynamic_notifications; DELETE FROM dynamic_notifications; INSERT INTO dynamic_archived_tasks SELECT id,rowid,body FROM dynamic_tasks; DELETE FROM dynamic_tasks;')
 const first=page({collection:'executions',taskId:'task',summary:true,limit:10}), second=page({collection:'executions',taskId:'task',summary:true,offset:10,limit:10,revision:first.revision}),last=page({collection:'executions',taskId:'task',summary:true,offset:20,limit:10,revision:first.revision})
 assert.equal(first.total,23);assert.equal(last.items.length,3);assert.equal(new Set([...first.items,...second.items,...last.items].map(x=>x.executionId)).size,23)
 assert.equal(first.items[0].input.prompt,undefined)
 const authorization=page({collection:'authorizations',taskId:'task',requestId:'request',limit:1}).items[0]
 assert.equal(authorization.observerNotice.payload.text,'full notice')
 assert.equal(authorization.humanRequests[0].question,'full question '.repeat(100))
 assert.equal(Object.hasOwn(page({collection:'tasks',archived:true,limit:1}).items[0],'executionCount'),false)
 assert.equal(observerGroupQuery(db,{kind:'observer.message-contexts',groupId:'g',messageIds:['message']}).notifications[0].payload.text,'full notice')
 db.exec("DELETE FROM dynamic_archived_tasks WHERE id='task'");assert.equal(page({collection:'tasks',archived:true,limit:1}).total,0)
 db.exec("INSERT INTO observer_task_index VALUES('missing',NULL,'completed',1,'same')")
 assert.throws(()=>page({collection:'tasks',archived:true,limit:1}),{code:'OBSERVER_PAGE_DATA_MISSING'})
})


test('work metadata retains archived completion and command proof without materializing archived payloads',t=>{
 const {db,put}=fixture(t,{archives:true}),large='historical payload '.repeat(10000)
 for(const table of ['coordination_members','coordination_schedules','coordination_occurrences','coordination_jobs','coordination_sources','receipts'])if(!db.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get('dynamic_'+table))db.exec(`CREATE TABLE dynamic_${table}(id TEXT PRIMARY KEY,body TEXT)`)
 put('coordination','c',{id:'c',groupId:'g',state:'active'})
 put('coordination_members','m',{id:'m',coordinationId:'c',taskId:'task',state:'fulfilled',command:{id:'cmd'},completionProof:{commandId:'done',eventId:'event',requirementRevision:1,contextRevision:0,controlRevision:1,runSequence:1}})
 put('tasks','task',{taskId:'task',status:'completed',control:'active',title:'title',request:large,completion:{commandId:'done',instructionIds:['m'],result:large},requirementRevision:1,contextRevision:0,controlRevision:1,runSequence:1,archivedAt:'archive'})
 put('executions','e',{executionId:'e',taskId:'task',status:'succeeded',drained:true,input:large,result:large})
 put('receipts','cmd',{id:'cmd',result:{task:{taskId:'task',requirementRevision:1,contextRevision:0,controlRevision:1,runSequence:1,dialogue:large}}})
 db.exec("INSERT INTO dynamic_archived_tasks SELECT id,rowid,body FROM dynamic_tasks; DELETE FROM dynamic_tasks; INSERT INTO dynamic_archived_executions SELECT id,rowid,body FROM dynamic_executions; DELETE FROM dynamic_executions; INSERT INTO dynamic_archived_receipts SELECT id,rowid,body FROM dynamic_receipts; UPDATE dynamic_receipts SET body=json_object('archivedTaskId','task') WHERE id='cmd';")
 const captured=[];const observed={prepare(sql){const st=db.prepare(sql);return {get:(...a)=>st.get(...a),all:(...a)=>{const rows=st.all(...a);captured.push({sql,args:a,rows});return rows}}}}
 const model=observerWorkMetadata(observed,{groupId:'g'})
 assert.equal(model.tasks[0].status,'completed');assert.equal(model.tasks[0].completion.commandId,'done')
 assert.equal(model.executions[0].executionId,'e');assert.equal(model.receipts[0].result.task.taskId,'task')
 assert(!JSON.stringify(model).includes(large))
 assert(captured.every(entry=>entry.rows.every(row=>!String(row.body).includes(large))))
 const receiptQuery=captured.find(entry=>entry.sql.includes('LEFT JOIN dynamic_archived_receipts'))
 const plan=db.prepare('EXPLAIN QUERY PLAN '+receiptQuery.sql).all(...receiptQuery.args)
 assert(plan.some(row=>/SEARCH a USING INDEX/.test(row.detail)));assert(!plan.some(row=>/SCAN a/.test(row.detail)))
 db.exec("DELETE FROM dynamic_archived_receipts WHERE id='cmd'")
 assert.throws(()=>observerWorkMetadata(db,{groupId:'g'}),{code:'DYNAMIC_ARCHIVE_RECEIPT_MISSING'})
})


test('late archive schema installs hooks explicitly once while GET remains free of DDL',t=>{
 const {db,put,page}=fixture(t)
 for(const name of ['tasks','executions','wakes','notifications'])db.exec(`CREATE TABLE dynamic_archived_${name}(id TEXT PRIMARY KEY,sequence INTEGER NOT NULL,body TEXT)`)
 put('tasks','task',{taskId:'task',status:'completed',drained:true,archivedAt:'archive',request:'original'})
 const before=db.prepare('PRAGMA schema_version').get().schema_version
 assert.equal(page({collection:'tasks',archived:true,limit:1}).items[0].request,'original')
 assert.equal(db.prepare('PRAGMA schema_version').get().schema_version,before)
 assert.equal(installObserverArchivePagination(db),true)
 const installed=db.prepare('PRAGMA schema_version').get().schema_version
 assert.equal(installObserverArchivePagination(db),true)
 assert.equal(db.prepare('PRAGMA schema_version').get().schema_version,installed)
 db.exec('INSERT INTO dynamic_archived_tasks SELECT id,rowid,body FROM dynamic_tasks; DELETE FROM dynamic_tasks;')
 assert.equal(page({collection:'tasks',archived:true,limit:1}).items[0].request,'original')
})


test('task state refresh and counts never read historical execution bodies after control indexing',t=>{
 const {db,put,page}=fixture(t,{archives:true})
 put('tasks','task',{taskId:'task',status:'active',control:'active',drained:true,lastDecision:{action:'wait'}})
 for(let n=0;n<100;n++)put('executions',`done-${n}`,{executionId:`done-${n}`,taskId:'task',status:'succeeded',drained:true,inputHistory:['large history '.repeat(1000)]})
 put('executions','pending',{executionId:'pending',taskId:'task',status:'succeeded',drained:false})
 assert.equal(db.prepare("SELECT state FROM observer_task_index WHERE id='task'").get().state,'running')
 put('executions','pending',{executionId:'pending',taskId:'task',status:'succeeded',drained:true})
 assert.equal(db.prepare("SELECT state FROM observer_task_index WHERE id='task'").get().state,'inactive')
 const plan=db.prepare("EXPLAIN QUERY PLAN SELECT 1 FROM observer_execution_index e WHERE e.task_id=? AND (e.state IN ('queued','running') OR e.drained=0)").all('task')
 assert(plan.some(row=>/COVERING INDEX observer_execution_state/.test(row.detail)))
 let forbiddenReads=0
 db.setAuthorizer((action,table,column)=>{if(action===constants.SQLITE_READ&&table==='dynamic_executions'&&column==='body'){forbiddenReads++;return constants.SQLITE_DENY}return constants.SQLITE_OK})
 try {
  db.exec("UPDATE dynamic_tasks SET body=json_set(body,'$.updatedAt','now') WHERE id='task'")
  put('wakes','wake',{taskId:'task',state:'acked'})
  const result=page({collection:'tasks',limit:1})
  assert.equal(result.items[0].executionCount,101);assert.equal(result.items[0].completedExecutionCount,101)
  assert.equal(forbiddenReads,0)
 } finally {db.setAuthorizer(null)}
 db.exec("INSERT INTO dynamic_archived_executions SELECT id,rowid,body FROM dynamic_executions; DELETE FROM dynamic_executions;")
 assert.equal(db.prepare('SELECT count(*) n FROM observer_execution_index WHERE drained=1').get().n,101)
 assert.equal(db.prepare("SELECT state FROM observer_task_index WHERE id='task'").get().state,'inactive')
 // Repeating an explicit migration must retain archive-aware delete hooks.
 installObserverPagination(db,{migrate:true})
 put('tasks','task',{taskId:'task',status:'completed',drained:true,archivedAt:'archive'})
 db.exec('INSERT INTO dynamic_archived_tasks SELECT id,rowid,body FROM dynamic_tasks; DELETE FROM dynamic_tasks;')
 assert.equal(Object.hasOwn(page({collection:'tasks',archived:true,limit:1}).items[0],'executionCount'),false)
 assert.equal(page({collection:'executions',taskId:'task',summary:true,limit:1}).total,101)
})

test('legacy execution index stays readable without DDL and explicit migration adds control metadata',t=>{
 const {db,put,page}=fixture(t)
 put('tasks','task',{taskId:'task',status:'active',control:'active',drained:true,lastDecision:{action:'wait'}})
 put('executions','execution',{executionId:'execution',taskId:'task',status:'succeeded',drained:false})
 for(const trigger of db.prepare("SELECT name,sql FROM sqlite_master WHERE type='trigger'").all())if(trigger.sql.includes('drained')||trigger.sql.includes('observer_execution_index'))db.exec(`DROP TRIGGER ${trigger.name}`)
 db.exec('DROP INDEX observer_execution_state; ALTER TABLE observer_execution_index DROP COLUMN drained;')
 const version=db.prepare('PRAGMA schema_version').get().schema_version
 assert.equal(page({collection:'executions',taskId:'task',limit:1}).items[0].executionId,'execution')
 assert.equal(db.prepare('PRAGMA schema_version').get().schema_version,version)
 assert(!db.prepare('PRAGMA table_info(observer_execution_index)').all().some(column=>column.name==='drained'))
 installObserverPagination(db,{migrate:true})
 assert.equal(db.prepare("SELECT drained FROM observer_execution_index WHERE id='execution'").get().drained,0)
 let forbiddenReads=0
 db.setAuthorizer((action,table,column)=>{if(action===constants.SQLITE_READ&&table==='dynamic_executions'&&column==='body'){forbiddenReads++;return constants.SQLITE_DENY}return constants.SQLITE_OK})
 try {db.exec("UPDATE dynamic_tasks SET body=json_set(body,'$.updatedAt','after-migration') WHERE id='task'");assert.equal(forbiddenReads,0)} finally {db.setAuthorizer(null)}
 assert.equal(db.prepare("SELECT state FROM observer_task_index WHERE id='task'").get().state,'running')
})


test('execution card page selects only its task/page and omits unrelated definition and old timing history',t=>{
 const {db,put}=fixture(t)
 const old=Array.from({length:300},(_,i)=>({leaseEpoch:1,state:'closed',startedAt:'2026-01-01T00:00:00Z',endedAt:'2026-01-01T00:01:00Z',unused:'x'.repeat(200)}))
 db.exec('BEGIN')
 for(let n=0;n<140;n++)put('executions',`e${n}`,{executionId:`e${n}`,sessionId:`s${n}`,taskId:n<40?'selected':'other',title:`执行${n}`,status:'running',drained:false,leaseEpoch:2,
  definition:{executionBackend:'claude-code',secretUnused:'large-definition'.repeat(1000)},result:{payload:{output:'large-result'.repeat(1000)}},timeline:{segments:[...old,{leaseEpoch:2,state:'running',startedAt:'2026-01-02T00:00:00Z'}]}})
 db.exec('COMMIT')
 let rows=0;const queries=[]
 const bounded={prepare(sql){queries.push(sql);const stmt=db.prepare(sql);return {get:(...args)=>stmt.get(...args),all:(...args)=>{const value=stmt.all(...args);if(sql.includes(' AS body'))rows+=value.length;return value}}}}
 const page=observerPage(bounded,{collection:'executions',taskId:'selected',summary:true,offset:10,limit:2},'fixture')
 assert.equal(page.total,40);assert.equal(rows,2);assert.deepEqual(page.items.map(row=>row.executionId),['e10','e11'])
 for(const row of page.items){assert.equal(row.definition.executionBackend,'claude-code');assert.equal(row.definition.secretUnused,undefined);assert.equal(row.result,undefined);assert.equal(row.timeline.segments.length,1);assert.equal(row.timeline.segments[0].leaseEpoch,2)}
 assert(Buffer.byteLength(JSON.stringify(page.items))<2000)
 assert(queries.some(sql=>sql.includes('observer_execution_index i WHERE i.task_id=?')&&sql.includes('LIMIT ? OFFSET ?')))
 // Full execution details retain the original result/definition/history contract.
 const detail=observerPage(bounded,{collection:'executions',taskId:'selected',offset:10,limit:1},'fixture').items[0]
 assert.equal(detail.timeline.segments.length,301);assert(detail.result.payload.output);assert(detail.definition.secretUnused)
})


test('single-session execution pages reject retired split records and keep the empty page bounded',async()=>{
 const source=await readFile(new URL('../packages/dingtalk-core/task-session-service.js',import.meta.url),'utf8')
 const fragment=source.slice(source.indexOf('  async function taskExecutions('),source.indexOf('  async function materializeSource('))
 const calls=[];let items=[]
 const method=runInNewContext(`${fragment};taskExecutions`,{query:async(kind,args)=>{calls.push({kind,args});return {items,total:items.length,nextOffset:null}},fail(code){throw Object.assign(new Error(code),{code})}})
 const page=await method('only-this-task',{summary:true,offset:0,limit:10})
 assert.equal(calls.length,1);assert.equal(calls[0].kind,'observer.page');assert.equal(calls[0].args.taskId,'only-this-task');assert.equal(calls[0].args.limit,10)
 assert.equal(page.executions.length,0);assert.equal(page.items,undefined)
 items=[{executionId:'retired-member'}]
 await assert.rejects(method('only-this-task',{summary:true}),{code:'TASK_SPLIT_EXECUTION_DATA_UNSUPPORTED'})
})

test('首答共同任务关联使用回复前提交的精确版本快照，附件单页及归档均可只读核验',t=>{
 const {db,put}=fixture(t,{archives:true})
 for(const table of ['source_links','task_events','receipts'])db.exec(`CREATE TABLE dynamic_${table}(id TEXT PRIMARY KEY,body TEXT)`)
 db.exec('CREATE TABLE dynamic_archived_task_events(id TEXT PRIMARY KEY,sequence INTEGER,body TEXT)')
 const at=seconds=>`2026-11-09T00:00:${String(seconds).padStart(2,'0')}Z`
 const file={sourceId:'file-source',messageId:'file-message',version:1,groupId:'g',receivedAt:at(0)}
 const link={taskId:'task',conversationId:'g',sourceId:file.sourceId,messageVersion:1}
 const snapshot={taskId:'task',groupId:'g',requirementRevision:1,sourceRefs:['main-source',file.sourceId],updatedAt:at(1),request:'PRIVATE_SNAPSHOT_BODY'}
 const event={taskId:'task',commandId:'completion',requirementRevision:1,recordedAt:at(1)}
 const notification={id:'result',taskId:'task',kind:'status',requirementRevision:1,state:'delivered',createdAt:at(2),deliveredAt:at(4),payload:{conversationId:'g',sourceId:'main-source',sourceRef:{messageId:'main-message',messageVersion:1},taskDelivery:{taskId:'task',requirementRevision:1},text:'共同任务结果'}}
 put('sources',file.sourceId,file);put('source_links','file-link',link);put('task_events','completed',event);put('receipts','completion',{result:{task:snapshot}});put('notifications','result',notification)
 const query={kind:'observer.message-contexts',groupId:'g',messageIds:[file.messageId],messages:[{messageId:file.messageId,version:1}]}
 const timing=context=>responseTiming({messageId:file.messageId,messageVersion:1},context.sources,context.notifications,{triage:{state:'committed',decision:{needsHandling:true}},event:{state:'consumed'}},{taskReplySources:context.taskReplySources})
 let context=observerGroupQuery(db,query)
 assert.equal(context.sources.length,1);assert.equal(context.notifications.length,1);assert.equal(context.taskReplySources.length,1);assert.equal(timing(context).durationMs,4000)
 assert.equal(timing(context).replyAssociation,'task');assert.doesNotMatch(JSON.stringify(context),/PRIVATE_SNAPSHOT_BODY/)
 // 仅有当前绑定不足以把此前结果归给后来补入的来源。
 put('receipts','completion',{result:{task:{...snapshot,sourceRefs:['main-source']}}})
 assert.equal(timing(observerGroupQuery(db,query)).status,'awaiting-reply')
 put('receipts','completion',{result:{task:{...snapshot,updatedAt:at(5)}}})
 assert.equal(observerGroupQuery(db,query).taskReplySources.length,0)
 put('receipts','completion',{result:{task:snapshot}});put('task_events','completed',{...event,recordedAt:at(5)})
 assert.equal(observerGroupQuery(db,query).taskReplySources.length,0)
 put('task_events','completed',event);put('source_links','file-link',{...link,messageVersion:2})
 assert.equal(observerGroupQuery(db,query).taskReplySources.length,0)
 put('source_links','file-link',link);put('notifications','result',{...notification,requirementRevision:2})
 assert.equal(observerGroupQuery(db,query).taskReplySources.length,0)
 put('notifications','result',{...notification,payload:{...notification.payload,conversationId:'foreign'}})
 assert.equal(observerGroupQuery(db,query).notifications.length,0)
 put('notifications','result',notification)
 db.exec('INSERT INTO dynamic_archived_receipts SELECT id,rowid,body FROM dynamic_receipts; DELETE FROM dynamic_receipts; INSERT INTO dynamic_archived_notifications SELECT id,rowid,body FROM dynamic_notifications; DELETE FROM dynamic_notifications; INSERT INTO dynamic_archived_task_events SELECT id,rowid,body FROM dynamic_task_events; DELETE FROM dynamic_task_events;')
 put('receipts','completion',{archivedTaskId:'task'})
 db.exec('PRAGMA query_only=ON')
 context=observerGroupQuery(db,query)
 assert.equal(timing(context).durationMs,4000);assert.equal(context.taskReplySources.length,1)
})


test('selected notification resolves direct and historical shared sources exactly, with a bounded candidate set',t=>{
 const {db,put}=fixture(t,{archives:true})
 for(const name of ['source_links','task_events','receipts'])db.exec(`CREATE TABLE dynamic_${name}(id TEXT PRIMARY KEY,body TEXT)`)
 const a={sourceId:'a',groupId:'g',messageId:'message-a',version:1,receivedAt:'2026-11-09T00:00:00Z'}
 const b={...a,sourceId:'b',messageId:'message-b',version:2}
 for(const source of [a,b]){put('sources',source.sourceId,source);put('source_links',source.sourceId,{taskId:'task',conversationId:'g',sourceId:source.sourceId,messageVersion:source.version})}
 const notice={taskId:'task',requirementRevision:1,state:'delivered',createdAt:'2026-11-09T00:00:02Z',deliveredAt:'2026-11-09T00:00:03Z',payload:{conversationId:'g',sourceId:'a',sourceRef:{messageId:'message-a',messageVersion:1}}}
 put('notifications','selected',notice)
 put('task_events','event',{taskId:'task',commandId:'receipt',requirementRevision:1,recordedAt:'2026-11-09T00:00:01Z'})
 put('receipts','receipt',{result:{task:{taskId:'task',groupId:'g',requirementRevision:1,sourceRefs:['a','b'],updatedAt:'2026-11-09T00:00:01Z'}}})
 const q={kind:'observer.notification-sources',groupId:'g',notificationId:'selected'}
 assert.deepEqual(observerGroupQuery(db,q).sources.map(s=>s.sourceId),['a','b'])
 assert.deepEqual(observerGroupQuery(db,{...q,groupId:'foreign'}).sources,[])
 assert.deepEqual(observerGroupQuery(db,{...q,notificationId:'missing'}).sources,[])
 // No task-snapshot evidence means only the direct, versioned source remains.
 put('receipts','receipt',{result:{task:{taskId:'task',groupId:'g',requirementRevision:1,sourceRefs:['a'],updatedAt:'2026-11-09T00:00:01Z'}}})
 assert.deepEqual(observerGroupQuery(db,q).sources.map(s=>s.sourceId),['a'])
 // Distinct source identities for the same message/version are ambiguous.
 put('sources','duplicate',{...a,sourceId:'duplicate'})
 assert.deepEqual(observerGroupQuery(db,q).sources,[])
 db.prepare('DELETE FROM dynamic_sources WHERE id=?').run('duplicate')
 // Historical notification identity remains exact after archival.
 db.exec('INSERT INTO dynamic_archived_notifications SELECT id,rowid,body FROM dynamic_notifications; DELETE FROM dynamic_notifications')
 assert.deepEqual(observerGroupQuery(db,q).sources.map(s=>s.sourceId),['a'])
 for(let i=0;i<101;i++)put('source_links','extra-'+i,{taskId:'task',conversationId:'g',sourceId:'extra-'+i,messageVersion:1})
 assert.deepEqual(observerGroupQuery(db,q).sources,[])
})

test('drain failure agrees with board state and upgrades existing active/archive triggers without GET DDL',async t=>{
 const {taskBoardState}=await import('../packages/dingtalk-core/task-message-projections.js')
 const {db,put,page}=fixture(t,{archives:true})
 installObserverArchivePagination(db)
 const failed={taskId:'failed',groupId:'g',status:'active',control:'active',drained:false,updatedAt:'now',sessionFailure:{code:'TASK_SESSION_DRAIN_FAILED'}}
 put('tasks','failed',failed);put('tasks','live',{...failed,taskId:'live',sessionFailure:null})
 put('wakes','failed-wake',{taskId:'failed',state:'claimed'})
 assert.equal(taskBoardState(failed), 'interrupted');assert.equal(taskBoardState({...failed,sessionFailure:null}),'running')
 assert.deepEqual(page({collection:'tasks',state:'interrupted',summary:true}).items.map(t=>t.taskId),['failed'])
 assert.deepEqual(page({collection:'tasks',state:'running',summary:true}).items.map(t=>t.taskId),['live'])
 for(const [overrides,expected] of [[{status:'completed'},'completed'],[{control:'cancelled'},'closed']]){
  const value={...failed,...overrides};put('tasks','failed',value);assert.equal(taskBoardState(value),expected);assert.equal(page({collection:'tasks'}).items.find(t=>t.taskId==='failed').state,expected)
 }
 put('tasks','failed',failed)
 db.prepare('INSERT INTO dynamic_archived_tasks VALUES(?,?,?)').run('archived',1,JSON.stringify({...failed,taskId:'archived',archivedAt:'now'}))
 // Recreate the actual pre-fix trigger definitions, leaving the derived index stale.
 for(const {name,sql} of db.prepare("SELECT name,sql FROM sqlite_master WHERE type='trigger'").all()){
  const old=sql.replace(/^ WHEN .*'\$\.interruption'.*\n/gm,'').replaceAll("THEN 'interrupted'", "THEN 'waiting'")
  if(old!==sql){db.exec('DROP TRIGGER '+name);db.exec(old)}
 }
 db.exec("UPDATE observer_task_index SET state='running'")
 assert.equal(installObserverArchivePagination(db),true)
 assert.equal(page({collection:'tasks',state:'interrupted'}).total,1)
 assert.equal(page({collection:'tasks',state:'interrupted',archived:true}).total,1)
 put('wakes','failed-wake',{taskId:'failed',state:'pending'})
 assert.equal(page({collection:'tasks',state:'interrupted'}).total,1)
 db.exec("DELETE FROM dynamic_wakes WHERE id='failed-wake'")
 assert.equal(page({collection:'tasks',state:'interrupted'}).total,1)
 const queries=[],readOnly=new Proxy(db,{get(target,key){if(key==='exec')return()=>{throw Error('GET must not execute DDL')};if(key==='prepare')return sql=>{queries.push(sql);return target.prepare(sql)};const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value}})
 assert.equal(observerPage(readOnly,{collection:'tasks',state:'interrupted'},'test').total,1)
 assert.equal(queries.some(sql=>/CREATE|ALTER|DROP/.test(sql)),false)
})

test('current interruption or inspection overrides a claimed wake, but stale and historical records do not', async t => {
 const {taskBoardState}=await import('../packages/dingtalk-core/task-message-projections.js')
 const {db,put,page}=fixture(t,{archives:true})
 installObserverArchivePagination(db)
 const revision={requirementRevision:1,controlRevision:2,contextRevision:3,leaseEpoch:4}
 const base={taskId:'held',status:'active',control:'active',drained:true,...revision}
 const inspection={...revision,pending:true,reason:'host-restart'}
 put('wakes','wake',{taskId:'held',state:'claimed'})
 for(const [change,expected] of [[{inspection},'interrupted'],[{interruption:revision},'interrupted'],[{interruption:{...revision,leaseEpoch:3}},'inactive'],[{inspection:{...inspection,controlRevision:1}},'inactive'],[{inspection:{...inspection,reason:'wait-overdue'}},'inactive'],[{inspection:{...inspection,pending:false}},'inactive']]){
  const task={...base,...change}
  put('tasks','held',task)
  assert.equal(taskBoardState(task,[],false),expected)
  assert.equal(page({collection:'tasks',state:expected}).items[0].taskId,'held')
 }
})

test('未在执行先合并状态再计数分页，详情状态及会话范围保持不变', t => {
 const {put,page}=fixture(t)
 const base={groupId:'g',status:'active',control:'active',drained:true}
 const states={running:{drained:false},queued:{},completed:{status:'completed'},paused:{control:'paused'},
  cancelled:{status:'cancelled'},interrupted:{sessionFailure:{code:'TASK_SESSION_DRAIN_FAILED'}},inactive:{}}
 for(const [index,[taskId,overrides]] of Object.entries(states).entries()){
  put('tasks',taskId,{...base,...overrides,taskId,updatedAt:`2026-01-0${8-index}`})
 }
 put('wakes','next-round',{taskId:'queued',state:'pending'})
 put('tasks','other-group',{...base,taskId:'other-group',groupId:'other',updatedAt:'2026-01-09'})
 put('tasks','archived',{...base,taskId:'archived',archivedAt:'2026-01-10',updatedAt:'2026-01-09'})
 const query={collection:'tasks',groupId:'g',state:'not-running',limit:2}
 const summary=result=>({states:result.items.map(row=>row.state),total:result.total,nextOffset:result.nextOffset})
 const first=page(query)
 assert.deepEqual(summary(first),{states:['queued','paused'],total:4,nextOffset:2})
 assert.deepEqual(summary(page({...query,offset:first.nextOffset,revision:first.revision})),{states:['interrupted','inactive'],total:4,nextOffset:null})
 assert.equal(page({...query,groupId:undefined}).total,5)
 assert.equal(page({...query,archived:'all'}).total,5)
 for(const state of ['interrupted','running','completed','cancelled']){
  assert.deepEqual(page({...query,state}).items.map(row=>row.taskId),[state])
 }
})

test('exact task timing page never includes another task or excludes archived identity', t => {
 const {put,page}=fixture(t,{archives:true});
 put('tasks','new',{taskId:'new',status:'active',control:'active',drained:true,updatedAt:'2026-01-02T00:00:00Z'});
 put('tasks','old',{taskId:'old',status:'completed',control:'active',drained:true,updatedAt:'2026-01-01T00:00:00Z',archivedAt:'2026-01-03T00:00:00Z'});
 const result=page({collection:'tasks',taskId:'old',archived:'all',limit:1});
 assert.equal(result.total,1);assert.deepEqual(result.items.map(row=>row.taskId),['old']);
 assert.equal(page({collection:'tasks',taskId:'absent',archived:'all',limit:1}).total,0);
});

test('channel activity task scope precedes SQL totals, status filters and pagination',t=>{
 const f=fixture(t),base={status:'active',control:'active',drained:false,requirementRevision:1,createdAt:'2026-01-01',updatedAt:'2026-01-01'}
 for(let i=0;i<20;i++)f.put('tasks','new-b-'+i,{...base,groupId:'plugin:room-b',updatedAt:'2026-02-01'})
 for(let i=0;i<7;i++)f.put('tasks','old-a-'+i,{...base,groupId:'plugin:room-a'})
 f.put('tasks','a-interrupted',{...base,groupId:'plugin:room-a',sessionFailure:{code:'TASK_SESSION_DRAIN_FAILED'}})
 f.put('tasks','standalone',base)
 const a=f.page({collection:'tasks',groupId:'plugin:room-a',state:'running',archived:false,offset:0,limit:5})
 assert.equal(a.total,7);assert.equal(a.items.length,5);assert.ok(a.items.every(row=>row.groupId==='plugin:room-a'))
 assert.equal(f.page({collection:'tasks',groupId:'plugin:room-a',state:'interrupted',archived:false,offset:0,limit:5}).total,1)
 assert.equal(f.page({collection:'tasks',groupId:'plugin:room-empty',archived:false,offset:0,limit:5}).total,0)
 assert.equal(f.page({collection:'tasks',state:'running',archived:false,offset:0,limit:5}).total,28)
})

test('a current accepted peer park is visible without becoming follow-up', t=>{
 const {db,put,page}=fixture(t)
 db.exec('CREATE TABLE dynamic_receipts(id TEXT PRIMARY KEY,body TEXT)')
 const base={status:'active',control:'active',drained:true,createdAt:'2026-01-01T00:00:00.000Z',
  updatedAt:'2026-01-01T00:00:05.000Z',metadata:{work:{cooperative:true}}}
 const hash=(value)=>createHash('sha256').update(JSON.stringify(value)).digest('hex')
 for (const [id,current,accepted] of [['parked',true,true],['permit-only',true,false],['old-lease',false,true]]) {
  put('tasks',id,{...base,taskId:id,leaseEpoch:2})
  put('wakes','permit:'+id,{taskId:id,kind:'task.peer.park-permit',state:'acked',payload:{senderLease:current?2:1}})
  if(accepted)put('receipts','task-peer-tool:'+hash(['wait',id,current?2:1,{receiptId:'permit:'+id}]),{result:{parked:true}})
 }
 const states=Object.fromEntries(page({collection:'tasks'}).items.map(row=>[row.taskId,[row.state,row.lifecycleStage]]))
 assert.deepEqual(states,{ 'old-lease':['inactive','attention'],parked:['inactive','peer-wait'],'permit-only':['inactive','attention']})
 assert.equal(page({collection:'tasks',taskId:'parked',archived:'all'}).items[0].lifecycleStage,'peer-wait')
 assert.equal(page({collection:'tasks',state:'follow-up'}).total,0)
 put('wakes','return',{taskId:'parked',kind:'task.peer.message',state:'pending'})
 assert.equal(page({collection:'tasks',taskId:'parked',archived:'all'}).items[0].lifecycleStage,'queued')
})
