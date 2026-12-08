import assert from 'node:assert/strict'
import test from 'node:test'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {openDynamicTaskStore} from '../packages/dingtalk-core/dynamic-task-store.js'
import {taskSummaryView,taskView} from '../packages/web-console/server/views.js'
import {routerTaskSummary} from '../src/channels/router-task-view.js'

async function fixture(t){
 const root=await mkdtemp(join(tmpdir(),'night-task-lifecycle-')),dbPath=join(root,'tasks.sqlite')
 const open=initialize=>openDynamicTaskStore({dbPath,initialize,instanceId:'fixture-436',ownerActorId:'owner'})
 let store=await open(true)
 const reopen=async()=>{await store.close();store=await open(false)}
 t.after(async()=>{await store.close();await rm(root,{recursive:true,force:true})})
 let seq=0
 const command=(kind,args)=>store.command({id:'fixture-436-'+(++seq),kind,args})
 const query=(kind,args={})=>store.query({kind,...args})
 const conversationId='room',generation=1
 const scope={conversationId,generation}
 await command('source.record-direct',{source:{sourceId:'source',groupId:conversationId,messageId:'message',actorId:'alice',version:1,text:'Current task request',channel:'im'},conversation:{conversationId}})
 await command('router.ensure',{conversationId,sessionId:'router'})
 const task=async taskId=>command('task.create',{taskId,ownerActorId:'alice',request:'Synthetic task',groupId:conversationId,conversationId,sourceRefs:['source']})
 const tick=async now=>{
  await command('router.self-check.tick',{now})
  return (await query('router.inbox',{conversationId})).findLast(row=>row.kind==='router.self-check')
 }
 const page=async event=>{
  await command('router.self-check.page',{...scope,eventId:event.id,offset:0})
  return query('router.self-check.tasks',{conversationId,eventId:event.id})
 }
 const settle=event=>command('router.settle',{...scope,operationId:'settle-'+event.id,eventIds:[event.id],
  ...event.selfCheck?.followUpPlanId?{followUpDecisions:[{eventId:event.id,decision:'waiting',
   reason:'This lifecycle fixture leaves the underlying acceptance condition unchanged.'}]}:{}})
 return {command,query,scope,task,tick,page,settle,reopen,dbPath}
}

test('missing concrete next step, owner or time cannot wake Router',async t=>{
 const f=await fixture(t),hour=3600000,now=Math.floor(Date.now()/60000)*60000
 const at=new Date(now).toISOString()
 for(const id of ['never','only-date','unknown-owner','paused','closed','delivered'])await f.task(id)
 const follow=(id,extra)=>f.command('router.external-progress.follow-up',{...f.scope,taskId:id,taskVersion:[1,1,0],...extra})
 await follow('only-date',{nextAt:at,deliveryAt:at})
 await follow('unknown-owner',{nextStep:{action:'Check evidence',owner:'待定',expectedAt:at,estimated:true,waitKind:'scheduled'}})
 for(const id of ['paused','closed','delivered'])await follow(id,{nextStep:{action:'Review acceptance',owner:'Router',expectedAt:at,estimated:false,waitKind:'scheduled'}})
 await f.command('task.control',{taskId:'paused',control:'paused',expectedControlRevision:1})
 await f.command('task.control',{taskId:'closed',control:'cancelled',reason:'Closed fixture',expectedControlRevision:1})
 const db=new DatabaseSync(f.dbPath)
 try{
  db.prepare("UPDATE dynamic_tasks SET body=json_set(body,'$.status','completed','$.completion.goalDeliveredAt',?) WHERE id='delivered'").run(at)
 }finally{db.close()}
 assert.equal(await f.tick(now),undefined)
 assert.equal(await f.tick(now+hour),undefined)
 assert.equal((await f.query('task.get',{taskId:'never'})).status,'active')
})

test('a planned next step waits for its date and can be rescheduled or brought forward by new information',async t=>{
 const f=await fixture(t),now=Date.now(),hour=3600000,due=new Date(now+2*hour).toISOString()
 await f.task('waiting')
 await f.command('router.external-progress.follow-up',{...f.scope,taskId:'waiting',taskVersion:[1,1,0],
  nextStep:{action:'Check whether the reviewer supplied the required acceptance record',owner:'Router',expectedAt:due,estimated:true,waitingFor:'Acceptance record'}})
 await f.tick(now)
 assert.equal(await f.tick(now+hour),undefined)
 const dueEvent=await f.tick(now+2*hour)
 assert.deepEqual((await f.page(dueEvent)).tasks.map(task=>task.nextStep.expectedAt),[due])
 await f.settle(dueEvent)
 assert.equal(await f.tick(now+3*hour),undefined)
 await f.command('task.control',{taskId:'waiting',control:'paused',expectedControlRevision:1})
 assert.equal(await f.tick(now+4*hour),undefined,'an invalidated plan is not a new routine to-do')
})

test('minute tick does not wake early; durable per-plan receipt suppresses overlap/restart, and changing owner and action gives a new reminder',async t=>{
 const f=await fixture(t),slot=(Math.floor(Date.now()/60000)+2)*60000,due=new Date(slot).toISOString()
 await f.task('reply')
 const plan=(action,owner,expectedAt)=>f.command('router.external-progress.follow-up',{...f.scope,
   taskId:'reply',taskVersion:[1,1,0],nextStep:{action,owner,expectedAt,estimated:false,waitKind:'reply'}})
 await plan('Check acceptance','Li',due)
 assert.equal(await f.tick(slot-1),undefined)
 const ticks=await Promise.all([f.command('router.self-check.tick',{now:slot}),f.command('router.self-check.tick',{now:slot})])
 assert.equal(ticks.filter(turn=>turn.result.conversations.length===1).length,1)
 const [event]=(await f.query('router.inbox',f.scope)).filter(row=>row.selfCheck?.taskReminder)
 assert.deepEqual(event.selfCheck.taskReminder,{title:'Synthetic task',action:'Check acceptance',owner:'Li',
  expectedAt:due,version:[1,1,0],original:{sourceId:'source',messageVersion:1,actorId:'alice'}})
 await f.reopen()
 assert.deepEqual((await f.command('router.self-check.tick',{now:slot+60000})).result.conversations,[])
 assert.equal((await f.query('task.get',{taskId:'reply'})).status,'active')
 await plan('Check acceptance','Zhang',due)
 const second=await f.tick(slot+120000)
 assert.equal(second.selfCheck.taskReminder.owner,'Zhang')
 const [obsolete]=await f.query('router.batch-events',{...f.scope,eventIds:[event.id]})
 assert.equal(obsolete.selfCheck.taskReminderStale,true)
 await f.settle(event);await f.settle(second)
 await plan('Check correction','Zhang',due)
 const third=await f.tick(slot+180000)
 assert.equal(third.selfCheck.taskReminder.action,'Check correction')
 await f.settle(third)
 await plan('Check acceptance','Li',due)
 assert.equal(await f.tick(slot+240000),undefined,'returning to identical already delivered reminder does not wake again')
 assert.equal(await f.tick(slot+3600000),undefined)
})

test('external progress receipt and calendar deadlines do not start an early patrol',async t=>{
 const f=await fixture(t),now=Math.floor(Date.now()/60000)*60000,taskId='independent-watch'
 const probeAt=now+60_000,reviewAt=now+120_000,stepAt=now+180_000,iso=time=>new Date(time).toISOString()
 await f.task(taskId)
 await f.command('router.external-progress.follow-up',{...f.scope,taskId,taskVersion:[1,1,0],deliveryAt:iso(probeAt),nextAt:iso(reviewAt),
  nextStep:{action:'Check the release report',owner:'Router',expectedAt:iso(stepAt),estimated:true,waitKind:'scheduled'}})
 await f.command('router.external-progress.put',{...f.scope,taskId,key:'report',reader:'fixture',target:'release report',
  waitingFor:'Published report',nextAt:iso(probeAt),taskVersion:[1,1,0],expectedRevision:0})
 assert.equal(await f.tick(probeAt),undefined)
 assert.equal((await f.query('router.external-progress.due',{...f.scope,now:iso(probeAt)})).watches[0].current,true,'Router can still query the external watch independently')
 assert.equal(await f.tick(reviewAt),undefined)
 assert.equal((await f.tick(stepAt)).selfCheck.taskReminder.expectedAt,iso(stepAt))
})

test('a held planned deadline stays on its original review event until explicitly released',async t=>{
 const f=await fixture(t),now=Date.now(),hour=3600000,taskId='held-review',slot=now+60_000
 const {GLOBAL_ROUTER_SESSION:sessionId}=await import('../src/channels/router-identity.js')
 await f.task(taskId)
 await f.command('router.external-progress.follow-up',{...f.scope,taskId,taskVersion:[1,1,0],
  nextStep:{action:'Review the given result',owner:'Router',expectedAt:new Date(slot).toISOString(),estimated:true,waitKind:'scheduled'}})
 await f.tick(now)
 const event=await f.tick(slot)
 await f.command('router.shared.adopt',{...f.scope,sessionId,expectedId:'router',expectedGeneration:f.scope.generation,eventIds:[]})
 const attempt={...f.scope,sessionId,eventIds:[event.id]}
 await f.command('router.shared.hold',{...attempt,packetId:'admitted-before-crash'})
 const later=await f.command('router.self-check.tick',{now:now+hour})
 assert.deepEqual(later.result.conversations,[])
 const [held]=await f.query('router.batch-events',{...f.scope,eventIds:[event.id]})
 assert.equal(held.state,'pending');assert.equal(held.sharedHold.code,'ROUTER_ADMITTED_BATCH_REVIEW_REQUIRED')
 await f.command('router.shared.release',attempt)
 assert.deepEqual((await f.page(event)).tasks.map(row=>row.taskId),[taskId])
 await f.settle(event)
 assert.equal(await f.tick(now+2*hour),undefined)
})

test('changing a reply plan invalidates an older expiry review, even if the task version is unchanged',async t=>{
 const f=await fixture(t),now=Date.now(),hour=3600000,taskId='rescheduled-reply'
 await f.task(taskId)
 const plan=expectedAt=>f.command('router.external-progress.follow-up',{...f.scope,taskId,taskVersion:[1,1,0],
  nextStep:{action:'Wait for acceptance',owner:'Reviewer',expectedAt:new Date(expectedAt).toISOString(),estimated:true,waitKind:'reply',waitingFor:'Acceptance record'}})
 await plan(now+hour)
 await f.tick(now)
 const old=await f.tick(now+hour)
 assert.deepEqual((await f.page(old)).tasks.map(row=>row.taskId),[taskId])
 const {result:{lookup}}=await f.command('router.lookup.submit',{...f.scope,selfCheckEventId:old.id,taskIds:[taskId],operationId:'review-old-expiry'})
 await plan(now+3*hour)
 const args={...f.scope,taskId,taskVersion:[1,1,0],reason:'No reply at the deadline.'}
 await assert.rejects(f.command('router.task-close',{...args,eventId:old.id,operationId:'close-old'}),{code:'ROUTER_TASK_CLOSE_STALE'})
 assert.deepEqual((await f.page(old)).tasks,[])
 const current=await f.query('task.get',{taskId})
 const snapshot=Object.fromEntries(['taskId','requirementRevision','controlRevision','status','runSequence','leaseEpoch','contextRevision']
  .map(field=>[field,current[field]??0]))
 const {result:{event:receipt}}=await f.command('router.lookup.complete',{...f.scope,lookupId:lookup.id,status:'completed',
  summary:'Reviewed the original deadline.',limitations:[],snapshots:[snapshot],selfCheckBatchMs:0})
 assert.equal(receipt.lookupResult.state,'completed')
 await assert.rejects(f.command('router.task-close',{...args,eventId:receipt.id,operationId:'close-old-async'}),{code:'ROUTER_TASK_CLOSE_STALE'})
 await f.settle(receipt)
 await f.settle(old)
 assert.equal(await f.tick(now+2*hour),undefined)
 const due=await f.tick(now+3*hour)
 assert.deepEqual((await f.page(due)).tasks.map(row=>row.taskId),[taskId])
 const closed=await f.command('router.task-close',{...args,eventId:due.id,operationId:'close-current'})
 assert.equal(closed.result.task.status,'closed')
})

test('migration consumes the previous clock and old automatic inbox events only',async t=>{
 const f=await fixture(t),minute=60000,now=Math.floor(Date.now()/minute)*minute
 const db=new DatabaseSync(f.dbPath)
 const rows=[
  {kind:'router.self-check',eventId:'old-hourly',selfCheck:{taskIds:[],activitySince:new Date(now-minute).toISOString()},sharedHold:{code:'legacy'}},
  {kind:'router.self-check',eventId:'old-probe',selfCheck:{taskIds:[],watchOnly:true}},
  {kind:'router.self-check.completed',eventId:'old-receipt',selfCheck:{taskIds:[]}},
  {kind:'task.completed',eventId:'self-check-outcome:retry',taskId:'old-task',trackOutcome:true},
  {kind:'router.self-check',eventId:'operator-manual',selfCheck:{taskIds:[],historicalReview:{digest:'manual'}}},
  {kind:'router.external-progress.completed',eventId:'explicit-external-receipt'},
  {kind:'router.schedule',eventId:'scheduled-by-user',schedule:{scheduleId:'daily'}},
  {kind:'source.message',eventId:'ordinary-message',sourceId:'source',messageVersion:1}
 ]
 try{
  const put=db.prepare('INSERT INTO dynamic_router_inbox(id,body) VALUES (?,?)')
  for(const row of rows)put.run(row.eventId,JSON.stringify({id:row.eventId,conversationId:f.scope.conversationId,state:'pending',createdAt:new Date(now).toISOString(),...row}))
  db.prepare('INSERT INTO dynamic_router_upgrade_audit(id,body) VALUES (?,?)').run('router-self-check-clock-v1',JSON.stringify({id:'router-self-check-clock-v1',nextAt:now+3600000,intervalMs:3600000}))
 }finally{db.close()}
 await f.reopen()
 const {result}=await f.command('router.self-check.tick',{now})
 assert.deepEqual(result,{nextAt:now+minute,conversations:[]})
 const pending=await f.query('router.inbox',f.scope)
 assert.deepEqual(pending.map(row=>row.eventId).sort(),[rows[0],...rows.slice(3)].map(row=>row.eventId).sort())
 const held=pending.find(row=>row.eventId==='old-hourly')
 assert.deepEqual(held.sharedHold,rows[0].sharedHold)
 assert.equal(held.state,'pending')
 assert.equal(held.retiredBy,undefined)
 const retired=await f.query('router.batch-events',{...f.scope,eventIds:rows.slice(1,3).map(row=>row.eventId)})
 for(const event of retired){assert.equal(event.state,'consumed');assert.equal(event.retiredBy,'router-task-reminder-cutover-v1')}
})

test('Router closure is explicit, scoped and versioned; legacy cancellation stays readable without rewriting the record',async t=>{
 const f=await fixture(t),now=Date.now(),hour=3600000
 await f.task('close')
 await f.command('router.external-progress.follow-up',{...f.scope,taskId:'close',taskVersion:[1,1,0],nextStep:{action:'Verify no open work',owner:'Router',expectedAt:new Date(now+hour).toISOString(),estimated:true,waitKind:'scheduled'}})
 await f.task('old')
 await f.command('task.control',{taskId:'old',control:'cancelled',reason:'User cancelled',expectedControlRevision:1})
 const db=new DatabaseSync(f.dbPath)
 try{
  db.prepare(`UPDATE dynamic_tasks SET body=json_set(json_remove(body,'$.closedAt','$.closeKind','$.closeReason'),'$.status','cancelled') WHERE id='old'`).run()
  db.prepare(`UPDATE observer_task_index SET state='cancelled' WHERE id='old'`).run()
 }finally{db.close()}
 await f.tick(now)
 const event=await f.tick(now+hour)
 assert.deepEqual((await f.page(event)).tasks.map(row=>row.taskId),['close'])
 const args={...f.scope,taskId:'close',eventId:event.id,taskVersion:[1,1,0],reason:'Task record supplies no viable next step or executor; no remaining option in scope.'}
 await assert.rejects(f.command('router.task-close',{...args,operationId:'bad-close',taskVersion:[2,1,0]}),{code:'ROUTER_TASK_CLOSE_STALE'})
 const closed=await f.command('router.task-close',{...args,operationId:'confirmed-close'})
 assert.equal(closed.result.task.status,'closed')
 assert.equal(closed.result.task.closeKind,'not-pursuing')
 assert.equal(closed.result.task.closeReason,args.reason)
 assert.equal(closed.result.task.completion?.goalDeliveredAt,undefined)
 await f.settle(event)
 assert.equal(await f.tick(now+2*hour),undefined)
 const list=await f.query('observer.page',{collection:'tasks',state:'closed'})
 assert.equal(list.total,2)
 assert.deepEqual(list.items.map(task=>taskSummaryView(task).state),['closed','closed'])
 const legacy=await f.query('task.get',{taskId:'old'})
 assert.equal(taskView(legacy).closeReason,'User cancelled')
 assert.equal(routerTaskSummary(legacy).status,'closed')
 assert.equal(routerTaskSummary(legacy).closeReason,'User cancelled')
 const verify=new DatabaseSync(f.dbPath,{readOnly:true})
 try{assert.equal(verify.prepare(`SELECT json_extract(body,'$.status') AS status FROM dynamic_tasks WHERE id='old'`).get().status,'cancelled')}
 finally{verify.close()}
})

test('due-task reminders skip running tasks and leaves unclassified completions to historical review',async t=>{
 const f=await fixture(t),now=Date.now(),hour=3600000
 for(const id of ['running','idle','unresolved'])await f.task(id)
 const db=new DatabaseSync(f.dbPath)
 try{
  db.prepare("UPDATE dynamic_tasks SET body=json_set(body,'$.drained',json('false')) WHERE id='running'").run()
  db.prepare("UPDATE dynamic_tasks SET body=json_set(body,'$.status','completed','$.completion',json_object('commandId','result')) WHERE id='unresolved'").run()
 }finally{db.close()}
 for(const id of ['running','idle'])await f.command('router.external-progress.follow-up',{...f.scope,taskId:id,
  taskVersion:[1,1,0],nextStep:{action:'Check acceptance',owner:'Router',expectedAt:new Date(now+hour).toISOString(),estimated:true,waitKind:'scheduled'}})
 await f.tick(now)
 const first=await f.tick(now+hour)
 assert.deepEqual((await f.page(first)).tasks.map(row=>row.taskId),['idle'])
 await f.settle(first)
 assert.equal(await f.tick(now+2*hour),undefined,'an unplanned historical completion does not re-enter routine follow-up')
 assert.deepEqual((await f.query('router.historical-review.check',{taskIds:['unresolved']})).counts,{pending:1})
 const due=new Date(now+4*hour).toISOString()
 await f.command('router.external-progress.follow-up',{...f.scope,taskId:'unresolved',taskVersion:[1,1,0],
  nextStep:{action:'Review recorded acceptance',owner:'Router',expectedAt:due,estimated:true,waitKind:'scheduled'}})
 assert.equal(await f.tick(now+3*hour),undefined)
 assert.deepEqual((await f.page(await f.tick(now+4*hour))).tasks.map(row=>row.taskId),['unresolved'])
})

test('Router closes an internal investigation with its actual result without closing or delivering the parent',{timeout:40000},async t=>{
 const {residentRouterHost,channelMessage,requestEnvelope,requestTools}=await import('./fixtures/resident-router-host.js')
 let internalReceipt=false, explicitSource, finalCompletionId
 const planned=new Set()
 const h=await residentRouterHost(t,body=>{
  const last=body.messages.at(-1)?.role==='tool'?body.messages.findLast(message=>message.role==='assistant')?.tool_calls?.at(-1)?.function?.name:null
  if(requestTools(body).includes('task_result'))return last?{text:'Done'}:{tool:'task_result',args:{decision:{action:'complete',summary:'Verified fixture fact',evidence:['fixture evidence'],limitations:[]}}}
  const packet=requestEnvelope(body,'Router 请求：')
  if(!packet)return {text:'Done'}
  const event=packet.events.find(row=>row.source)||packet.events[0]
  if(event.source&&event.source.messageId!=='accept-final'&&!planned.has(event.source.messageId)){
   planned.add(event.source.messageId)
   const internal=event.source.messageId==='internal'||event.source.messageId==='linked-internal'
   if(!internal)explicitSource=event
   return {tool:'resident_task_plan',args:{operationId:'plan-'+event.source.messageId,sourceId:event.sourceId,messageVersion:event.messageVersion,dependencies:[],tasks:[{
    taskId:event.source.messageId,title:'Investigate',objective:'Check a fixture fact',requirements:[],handoff:'Report the verified fact.',
    workRole:'investigation',reportsFinal:!internal,...internal?{internalReview:true}:{},
    ...event.source.messageId==='linked-internal'?{internalReviewOf:{taskId:'explicit',taskVersion:[1,1,0]}}:{}
   }]}}
  }
  if(last==='resident_router_settle')return {text:'Done'}
  if(event.kind==='task.completed'&&['internal','linked-internal'].includes(event.taskId)){
   assert.equal(event.suppressChannelOutcome,true)
   internalReceipt=true
   if(event.taskId==='linked-internal'&&!last)return {tool:'resident_task_close',args:{
    eventId:event.id,taskId:event.taskId,taskVersion:[1,1,0],reason:'Internal review result received; no work remains in this subtask.'}}
  }
  if(event.kind==='task.completed'&&event.taskId==='explicit'&&!last)return {tool:'resident_router_reply',args:{
   operationId:'explicit-stage',sourceId:explicitSource.sourceId,messageVersion:explicitSource.messageVersion,
   text:'已核对第一项，最终验收仍待确认。',outcomeEventId:event.taskEventId,replyPurpose:'task-update'}}
  if(event.source?.messageId==='accept-final'&&!last){
   const schema=name=>body.tools.find(entry=>entry.function.name===name).function
   const delivery=schema('resident_task_delivered'),close=schema('resident_task_close')
   assert.doesNotMatch(delivery.description,/小时轻量扫账/)
   assert.deepEqual(delivery.parameters.required,['eventId','taskId'])
   assert.match(delivery.parameters.properties.eventId.description,/当前入箱行的 id.*不是 taskEventId.*不要借用另一任务/)
   assert.match(delivery.parameters.properties.completionCommandId.description,/task\.completed.*不需要.*router\.self-check.*必填/)
   assert.match(close.description,/只有到期提醒.*不能据此关闭/)
   assert.match(close.parameters.properties.taskVersion.description,/同一任务的当前详情.*requirementRevision, controlRevision, contextRevision/)
  }
  if(event.source?.messageId==='accept-final'&&!last)return {tool:'resident_task_delivered',args:{
   taskId:'explicit',eventId:event.id,completionCommandId:finalCompletionId}}
  if(event.source?.messageId==='accept-final'&&last==='resident_task_delivered')return {tool:'resident_router_settle',args:{
   operationId:'accept-final',eventIds:[event.id],noTaskDispositions:[{
    eventId:event.id,sourceQuote:event.source.text,outcome:'handled-inline',reason:'Confirmed the current result.'}]}}
  return {tool:'resident_router_settle',args:{operationId:'settle-'+event.id,eventIds:packet.events.map(row=>row.id)}}
 },{config:{globalRouter:true},strictModelDecisions:true})
 await h.receive(channelMessage('internal',{text:'Fixture information for a Router-initiated internal review.'}));await h.service.whenIdle()
 await h.receive(channelMessage('explicit',{text:'Please investigate this fact and give me the result.'}));await h.service.whenIdle()
 const helper=await h.query('task.get',{taskId:'internal'}),explicit=await h.query('task.get',{taskId:'explicit'})
 assert.equal(internalReceipt,true)
 assert.equal(helper.completion.result.summary,'Verified fixture fact')
 assert.ok(helper.completion.internalSettledAt)
 assert.equal(helper.completion.goalDeliveredAt,undefined)
 assert.equal(explicit.completion.internalSettledAt,undefined)
 assert.equal(explicit.completion.goalDeliveredAt,undefined)
 assert.equal(h.sent.length,1,'only the stage update was delivered and the goal is still open')
 assert.equal(h.sent[0].text,'已核对第一项，最终验收仍待确认。')
 const conversationId=h.host.ctx.channels.identity(channelMessage('internal')).sessionId
 const command=(id,kind,args)=>h.store.command({id,kind,args})
 const seed=Date.now()
 await command('tick-seed','router.self-check.tick',{now:seed})
 await command('tick-review','router.self-check.tick',{now:seed+3600000})
 const audits=(await h.query('router.inbox',{conversationId})).filter(row=>row.kind==='router.self-check')
 assert.deepEqual(audits.map(row=>[row.taskId,row.selfCheck.taskStateGap?.reason]),[['explicit','missing-task-disposition']],
  'a stage reply is not a task disposition; the settled internal check stays out of the audit')
 await command('settle-parent-audit','router.settle',{conversationId,generation:1,operationId:'settle-parent-audit',eventIds:[audits[0].id]})
 const {digest}=await h.query('router.historical-review.check',{taskIds:['internal']})
 await command('historical-internal','router.historical-review.start',{taskIds:['internal'],digest})
 const round=(await h.query('router.inbox',{conversationId})).find(row=>row.selfCheck?.historicalReview?.digest===digest)
 assert.deepEqual(round.selfCheck.taskIds,['internal'],'processed receipt is not actual closure, but not a routine to-do')
 await command('probe-page','router.self-check.page',{conversationId,generation:1,eventId:round.id,offset:0})
 const [old]=(await h.query('router.self-check.tasks',{conversationId,eventId:round.id})).tasks.filter(row=>row.taskId==='internal')
 assert.equal(old.internalResultProcessed,true)
 await command('close-old','router.task-close',{conversationId,generation:1,eventId:round.id,taskId:old.taskId,
  taskVersion:[old.requirementRevision,old.controlRevision,old.contextRevision],operationId:'close-old',reason:'Internal result already received.'})
 assert.equal((await h.query('task.get',{taskId:'internal'})).status,'closed')
 await command('settle-probe','router.settle',{conversationId,generation:1,operationId:'settle-probe',eventIds:[round.id]})
 await h.receive(channelMessage('linked-internal',{text:'Check one already-known fact relevant to the explicit investigation.'}))
 await h.service.whenIdle()
 const linked=await h.query('task.get',{taskId:'linked-internal'})
 assert.equal(linked?.status,'closed')
 assert.ok(linked?.completion?.internalSettledAt,JSON.stringify(h.results.filter(row=>row.result.isError).slice(-5)))
 assert.deepEqual((await h.query('task.get',{taskId:'explicit'})).internalReviewEvidence.map(row=>row.completionCommandId),[linked.completion.commandId])
 finalCompletionId=explicit.completion.commandId
 await h.receive(channelMessage('accept-final',{text:'我已验收当前调查结果，确认交付。'}))
 await h.service.whenIdle()
 assert.ok((await h.query('task.get',{taskId:'explicit'})).completion.goalDeliveredAt)
 assert.equal(h.sent.length,1,'confirmation does not resend the stage update or invent a delivery')
})

test('Router fills the person from existing task information and closes a case with no such basis',{timeout:40000},async t=>{
 const {residentRouterHost,channelMessage,requestEnvelope,requestTools,eventually}=await import('./fixtures/resident-router-host.js')
 let stage=new Map(),identified,unidentified
 const h=await residentRouterHost(t,body=>{
  const packet=requestEnvelope(body,'Router 请求：')
  if(!requestTools(body).includes('resident_router_settle')||!packet)return {text:'Done'}
  const row=packet.events[0],step=stage.get(row.id)??0
  stage.set(row.id,step+1)
  const settle=extra=>({tool:'resident_router_settle',args:{operationId:'settle-'+row.id,eventIds:packet.events.map(e=>e.id),...extra}})
  if(row.source)return step===0?settle({noTaskDispositions:[{eventId:row.id,sourceQuote:row.source.text,outcome:'context-only',reason:'Only record fixture context'}]}):{text:'Done'}
  if(row.kind!=='router.self-check')return step===0?settle():{text:'Done'}
  if(step===0)return {tool:'resident_self_check_tasks',args:{eventId:row.id}}
  if(step===1){
   const {tasks}=JSON.parse(body.messages.at(-1).content)
   if(!tasks.length)return settle()
   const current=tasks[0]
   if(current.taskId==='unidentified'){
    unidentified=current
    return {tool:'resident_task_close',args:{eventId:row.id,taskId:unidentified.taskId,
     taskVersion:[unidentified.requirementRevision,unidentified.controlRevision,unidentified.contextRevision],
     reason:'当前任务记录没有可以确认的执行人，也没有能由现有角色继续的动作。'}}
   }
   identified=current
   assert.match(identified.title,/Li Chen/)
   return {tool:'resident_progress_follow_up',args:{operationId:'plan-identified',taskId:identified.taskId,
    taskVersion:[identified.requirementRevision,identified.controlRevision,identified.contextRevision],
    nextStep:{action:'Check the existing acceptance evidence',owner:'Li Chen',expectedAt:reviewAt,estimated:true,waitKind:'scheduled'}}}
  }
  return step<=3?settle():{text:'Done'}
 },{config:{globalRouter:true},strictModelDecisions:true})
 const message=channelMessage('seed',{text:'已登记的验收人 Li Chen，可据原任务信息安排后续。'})
 await h.receive(message);await h.service.whenIdle()
 const conversationId=h.host.ctx.channels.identity(message).sessionId
 const source=(await h.query('source.list')).find(row=>row.messageId==='seed')
 const cmd=(id,kind,args)=>h.store.command({id,kind,args})
 const seed=Date.now(),interval=3600000
 await h.service.routerSelfCheck(seed)
 const {nextAt}=await h.query('router.self-check.clock')
 const reviewAt=new Date(nextAt+interval).toISOString()
 for(const [taskId,title] of [['identified','Acceptance by Li Chen'],['unidentified','Undocumented legacy target']]){
  await cmd(taskId,'task.create',{taskId,title,request:title,groupId:conversationId,conversationId,sourceRefs:[source.sourceId],ownerActorId:source.actorId})
  const task=await h.query('task.get',{taskId})
  assert.equal(task.drained,true)
  await cmd('due-'+taskId,'router.external-progress.follow-up',{
   conversationId,taskId,taskVersion:[task.requirementRevision,task.controlRevision,task.contextRevision??0],
   nextStep:{action:'Review whether an acceptance owner exists',owner:'Router',expectedAt:new Date(nextAt+(taskId==='identified'?0:60000)).toISOString(),estimated:false,waitKind:'scheduled'}})
 }
 // These are existing idle tasks, not new Work for the scheduler to claim.
 const db=new DatabaseSync(join(h.host.ctx.runtimePaths.state,'tasks.sqlite'))
 try{db.prepare("DELETE FROM dynamic_wakes WHERE json_extract(body,'$.taskId') IN ('identified','unidentified')").run()}
 finally{db.close()}
 await h.service.routerSelfCheck(nextAt)
 await eventually(()=>identified,'first task reminder is handled')
 await h.service.whenIdle()
 await h.service.routerSelfCheck(nextAt+60_000)
 await eventually(()=>unidentified,'second task reminder is handled')
 await h.service.whenIdle()
 assert.ok(identified&&unidentified)
 const next=await h.query('router.external-progress.timing',{conversationId,taskId:'identified'})
 assert.equal(next.nextStep.owner,'Li Chen')
 assert.equal(next.nextStep.estimated,true)
 const closed=await h.query('task.get',{taskId:'unidentified'})
 assert.equal(closed.status,'closed',JSON.stringify(h.results.filter(row=>row.result.isError)))
 assert.match(closed.closeReason,/没有可以确认的执行人/)
 assert.equal(h.sent.length,0)
})

test('a late reply quoting a delivered question locates and reopens the same closed task only by Router decision',{timeout:45000},async t=>{
 const {residentRouterHost,channelMessage,requestEnvelope,requestTools,requestText}=await import('./fixtures/resident-router-host.js')
 let origin,runs=0,sessionId,lateSource
 const question='请补验收记录。'
 const h=await residentRouterHost(t,async body=>{
  const last=body.messages.at(-1)?.role==='tool'?body.messages.findLast(row=>row.role==='assistant')?.tool_calls?.at(-1)?.function?.name:null
  if(requestTools(body).includes('task_result')){
   if(last==='task_result')return {text:'已登记'}
   const input=requestText(body).map(row=>{try{return JSON.parse(row)}catch{return null}}).findLast(row=>row?.task?.taskId)
   assert.equal(input.task.taskId,'late-work')
   sessionId??=input.task.sessionId
   assert.equal(input.task.sessionId,sessionId)
   if(++runs===2)assert.ok(requestText(body).some(text=>text.includes('验收记录 R-7')))
   return {tool:'task_result',args:{decision:{action:'complete',summary:runs===1?'缺验收记录':'已核对验收记录 R-7',evidence:[],limitations:[]}}}
  }
  const batch=requestEnvelope(body,'Router 请求：')
  if(!batch||last==='resident_router_settle')return {text:'已处理'}
  const event=batch.events.find(row=>row.source)??batch.events[0]
  const s=event.source
  const settle=extra=>({tool:'resident_router_settle',args:{operationId:'settle-late-'+event.id,eventIds:batch.events.map(row=>row.id),...extra}})
  if(s?.messageId==='start-late'){
   origin=s
   return last==='resident_task_plan'?settle():{tool:'resident_task_plan',args:{operationId:'plan-late',sourceId:s.sourceId,messageVersion:s.version,dependencies:[],
    tasks:[{taskId:'late-work',title:'核对记录',objective:'核对验收记录',requirements:[],handoff:'按原目标核对验收记录。'}]}}
  }
  if(event.kind==='task.completed'&&runs===1&&!last)return {tool:'resident_router_reply',args:{operationId:'late-question',sourceId:origin.sourceId,messageVersion:origin.version,
   outcomeEventId:event.taskEventId,replyPurpose:'task-update',text:question}}
  if(s&&['on-time','late-status','late-evidence'].includes(s.messageId)){
   if(last==='resident_task_action')return settle()
   const context=JSON.parse(requestText(body).flatMap(text=>text.split('\n')).find(line=>line.startsWith('{"asOf":')&&line.includes('"taskMatches"')))
   assert.ok(context.taskMatches.some(match=>match.sourceId===s.sourceId&&match.status==='matched'&&match.taskIds.includes('late-work')))
   const {task}=context.taskHandoffs.find(item=>item.task?.taskId==='late-work')
   if(s.messageId==='on-time'){
    assert.equal(task.status,'completed','the exact quote match works before closure too')
    return settle({noTaskDispositions:[{eventId:event.id,sourceQuote:s.text,outcome:'context-only',reason:'收到阶段回复，仍缺验收记录。'}]})
   }
   assert.equal(task.status,'closed')
   if(s.messageId==='late-status')return settle({noTaskDispositions:[{eventId:event.id,sourceQuote:s.text,outcome:'context-only',reason:'仅为进度追问。'}]})
   lateSource=s
   return {tool:'resident_task_action',args:{kind:'reopen',sameGoal:true,operationId:'reopen-late',taskId:task.taskId,
    expectedRequirementRevision:task.requirementRevision,expectedControlRevision:task.controlRevision,
    sourceId:s.sourceId,messageVersion:s.version,handoff:'根据这次补上的验收记录 R-7 复核原目标。'}}
  }
  return settle({noReplyOutcomeEventIds:batch.events.filter(row=>row.trackOutcome).map(row=>row.id)})
 },{config:{globalRouter:true},strictModelDecisions:true})
 const original=channelMessage('start-late',{text:'核对验收记录。'})
 await h.receive(original);await h.service.whenIdle()
 assert.equal(runs,1)
 assert.equal(h.sent[0]?.text,question,JSON.stringify(h.results.filter(row=>row.result.isError).slice(-8)))
 const notice=(await h.query('notification.by-message-id',{messageId:'visible-1'}))[0]
 assert.equal(notice?.state,'delivered')
 // Close via the actual current self-check tool command, not by mutating the task row.
 const conversationId=h.host.ctx.channels.identity(original).sessionId, cmd=(id,kind,args)=>h.store.command({id,kind,args})
 const scope={conversationId,generation:1}, now=Date.now()
 const waiting=await h.query('task.get',{taskId:'late-work'})
 await cmd('plan-late-reply','router.external-progress.follow-up',{...scope,taskId:waiting.taskId,
  taskVersion:[waiting.requirementRevision,waiting.controlRevision,waiting.contextRevision??0],
  collaborators:[{name:'原提出人',actorId:origin.actorId,responsibility:'补充验收记录'}],
  nextStep:{assistanceReceipt:{notificationId:notice.notificationId??notice.id,recipientActorId:origin.actorId},action:'核对验收记录',owner:'原提出人',waitKind:'reply',waitingFor:'申请人的验收记录',
   expectedAt:new Date(now+3600000).toISOString(),estimated:true}})
 const quotedMessage={messageId:'visible-1',text:question}
 await h.receive(channelMessage('on-time',{text:'验收记录正在整理。',quotedMessage}));await h.service.whenIdle()
 const onTime=(await h.query('source.list')).find(row=>row.messageId==='on-time')
 assert.deepEqual((await h.query('router.source-current',{conversationId,sourceId:onTime.sourceId})).quote.taskIds,['late-work'])
 assert.equal(runs,1)
 await cmd('late-clock-init','router.self-check.tick',{now})
 await cmd('late-clock-review','router.self-check.tick',{now:now+3600000})
 const round=(await h.query('router.inbox',{conversationId})).find(row=>row.kind==='router.self-check')
 await cmd('late-page','router.self-check.page',{...scope,eventId:round.id,offset:0})
 const old=await h.query('task.get',{taskId:'late-work'})
 await cmd('late-close','router.task-close',{...scope,eventId:round.id,taskId:old.taskId,operationId:'late-close',
  taskVersion:[old.requirementRevision,old.controlRevision,old.contextRevision??0],reason:'目前缺验收记录，没有可行的下一步。'})
 await cmd('late-close-settle','router.settle',{...scope,eventIds:[round.id],operationId:'late-close-settle'})
 await h.receive(channelMessage('late-status',{text:'这单进度？',quotedMessage}));await h.service.whenIdle()
 assert.equal((await h.query('task.get',{taskId:old.taskId})).status,'closed')
 assert.equal(runs,1)
 await h.receive(channelMessage('late-evidence',{text:'验收记录是 R-7。',quotedMessage}));await h.service.whenIdle()
 const current=await h.query('task.get',{taskId:old.taskId})
 assert.equal(runs,2)
 assert.equal(current.sessionId,old.sessionId)
 assert.equal(current.status,'completed')
 assert.equal(current.closeReason,undefined)
 assert.ok(current.sourceRefs.includes(lateSource.sourceId))
 assert.equal((await h.query('source.get',{sourceId:lateSource.sourceId})).text,'验收记录是 R-7。')
 assert.equal(h.sent.length,1)
})

test('operator attaches precise read-only check without waking Work or replacing live timing; normal clock wakes once after restart',async t=>{
 const f=await fixture(t),slot=(Math.floor(Date.now()/60000)+2)*60000,at=new Date(slot).toISOString()
 const versions=new Map()
 for(const id of ['checks','existing','unrelated']){
  await f.task(id)
  const task=await f.query('task.get',{taskId:id})
  versions.set(id,[task.requirementRevision,task.controlRevision,task.contextRevision??0,task.runSequence??0,task.leaseEpoch??0])
 }
 const item=id=>({taskId:id,scope:f.scope.conversationId,version:versions.get(id),expectedAt:at,owner:'Router',action:'Read existing acceptance records'})
 await f.command('router.external-progress.follow-up',{...f.scope,taskId:'checks',taskVersion:[1,1,0],
  deliveryAt:new Date(slot+3600000).toISOString(),deliveryAtEstimated:false})
 await f.command('router.external-progress.follow-up',{...f.scope,taskId:'existing',taskVersion:[1,1,0],
  nextStep:{action:'Read original plan',owner:'Router',expectedAt:new Date(slot+60000).toISOString(),estimated:true,waitKind:'scheduled'}})
 const inspect=items=>f.query('router.operator-follow-up.check',{items})
 const apply=({digest},items)=>f.command('router.operator-follow-up.start',{digest,items})
 const mixed=[item('checks'),item('existing')]
 const ineligible=await inspect(mixed)
 assert.deepEqual(ineligible.counts,{eligible:1,'plan-present':1})
 await assert.rejects(apply(ineligible,mixed),{code:'ROUTER_OPERATOR_FOLLOW_UP_INELIGIBLE'})
 assert.equal((await f.query('router.external-progress.timing',{...f.scope,taskId:'checks'})).nextStep,undefined)
 assert.deepEqual((await inspect([{...item('checks'),scope:'other'}])).counts,{'not-current':1})
 assert.deepEqual((await inspect([{...item('checks'),version:[...item('checks').version.slice(0,4),item('checks').version[4]+1]}])).counts,{'not-current':1})
 await assert.rejects(inspect([item('checks'),item('checks')]),{code:'ROUTER_OPERATOR_FOLLOW_UP_ARGUMENT_INVALID'})
 const items=[item('checks')],preview=await inspect(items)
 assert.deepEqual(preview.counts,{eligible:1})
 const taskBefore=await f.query('task.get',{taskId:'checks'})
 const {result:receipt}=await apply(preview,items)
 assert.equal(receipt.total,1)
 assert.deepEqual((await apply(preview,items)).result,receipt)
 assert.deepEqual(await f.query('task.get',{taskId:'checks'}),taskBefore)
 assert.equal((await f.query('router.external-progress.timing',{...f.scope,taskId:'checks'})).deliveryAt,new Date(slot+3600000).toISOString())
 await assert.rejects(apply(preview,[{...items[0],owner:'Another owner'}]),{code:'ROUTER_OPERATOR_FOLLOW_UP_STALE'})
 assert.equal(await f.tick(slot-1),undefined)
 await f.reopen()
 const event=await f.tick(slot)
 assert.equal(event.taskId,'checks')
 assert.equal(event.suppressChannelOutcome,true)
 assert.equal(event.selfCheck.taskReminder.readOnlyOperatorCheck,true)
 assert.equal(event.selfCheck.taskReminder.expectedAt,at)
 assert.equal((await f.query('router.operator-follow-up.status',{digest:preview.digest})).total,1)
 await f.settle(event)
 await f.tick(slot+120000)
 assert.equal((await f.query('router.inbox',f.scope)).filter(event=>event.taskId==='checks'&&event.kind==='router.self-check').length,0)
})

test('operator rejects a newly paused task and preserves a Router plan made between preview and commit',async t=>{
 const f=await fixture(t),expectedAt=new Date(Date.now()+3600000).toISOString()
 for(const taskId of ['paused-later','planned-later']){
  await f.task(taskId)
  const task=await f.query('task.get',{taskId})
  const version=[task.requirementRevision,task.controlRevision,task.contextRevision??0,task.runSequence??0,task.leaseEpoch??0]
  const item={taskId,scope:f.scope.conversationId,version,expectedAt,owner:'Router',action:'Read existing evidence'}
  const {digest,counts}=await f.query('router.operator-follow-up.check',{items:[item]})
  assert.deepEqual(counts,{eligible:1})
  if(item.taskId==='paused-later')await f.command('task.control',{taskId:item.taskId,control:'paused',expectedControlRevision:1})
  else await f.command('router.external-progress.follow-up',{...f.scope,taskId:item.taskId,taskVersion:[1,1,0],
   nextStep:{owner:'Reviewer',action:'Check existing owner plan',expectedAt,estimated:false}})
  await assert.rejects(f.command('router.operator-follow-up.start',{digest,items:[item]}),{code:'ROUTER_OPERATOR_FOLLOW_UP_STALE'})
 }
 assert.equal((await f.query('router.external-progress.timing',{...f.scope,taskId:'planned-later'})).nextStep.owner,'Reviewer')
})

test('operator may replace an exhausted overdue plan but cannot overtake its pending reminder',async t=>{
 const f=await fixture(t),now=Math.floor(Date.now()/60000)*60000,taskId='overdue-plan'
 await f.task(taskId)
 const task=await f.query('task.get',{taskId})
 const version=[task.requirementRevision,task.controlRevision,task.contextRevision??0,task.runSequence??0,task.leaseEpoch??0]
 const old={action:'Read old receipt',owner:'Router',expectedAt:new Date(now-60000).toISOString(),estimated:true}
 const item={...old,action:'Read updated acceptance records',expectedAt:new Date(now+3600000).toISOString(),taskId,scope:f.scope.conversationId,version}
 delete item.estimated
 await f.command('router.external-progress.follow-up',{...f.scope,taskId,taskVersion:version.slice(0,3),nextStep:old})
 const inspect=()=>f.query('router.operator-follow-up.check',{items:[item]})
 assert.deepEqual((await inspect()).counts,{'plan-present':1},'overdue but still unissued')
 const event=await f.tick(now)
 assert.deepEqual((await inspect()).counts,{'plan-present':1},'genuine pending reminder')
 await f.settle(event)
 const {digest,counts}=await inspect()
 assert.deepEqual(counts,{eligible:1},'already handled with no pending successor')
 await f.command('router.operator-follow-up.start',{digest,items:[item]})
 assert.equal((await f.query('router.external-progress.timing',{...f.scope,taskId})).nextStep.expectedAt,item.expectedAt)
})

test('a held lookup callback does not block a new read-only operator check or release the old callback',async t=>{
 const f=await fixture(t),now=Math.floor(Date.now()/60000)*60000,taskId='held-check'
 await f.task(taskId)
 const task=await f.query('task.get',{taskId})
 const version=[task.requirementRevision,task.controlRevision,task.contextRevision??0,task.runSequence??0,task.leaseEpoch??0]
 const original={action:'Read original acceptance receipt',owner:'Router',expectedAt:new Date(now-60000).toISOString(),estimated:true}
 await f.command('router.external-progress.follow-up',{...f.scope,taskId,taskVersion:version.slice(0,3),nextStep:original})
 const root=await f.tick(now)
 await f.settle(root)
 const db=new DatabaseSync(f.dbPath)
 const row={id:'fixture-held-callback',eventId:'fixture-held-callback',kind:'router.self-check.completed',
  conversationId:f.scope.conversationId,createdAt:new Date(now).toISOString(),state:'pending',selfCheck:{round:root.id,taskIds:[taskId]}}
 try{
  const put=db.prepare('INSERT OR REPLACE INTO dynamic_router_inbox(id,body) VALUES (?,?)')
  put.run(row.id,JSON.stringify(row))
  const item={taskId,scope:f.scope.conversationId,version,action:'Review updated acceptance evidence',owner:'Router',expectedAt:new Date(now+600000).toISOString()}
  const inspect=()=>f.query('router.operator-follow-up.check',{items:[item]})
  assert.deepEqual((await inspect()).counts,{'plan-present':1},'normal callback remains protected')
  row.sharedHold={code:'ROUTER_ADMITTED_BATCH_REVIEW_REQUIRED'}
  put.run(row.id,JSON.stringify(row))
  const {digest,counts}=await inspect()
  assert.deepEqual(counts,{eligible:1})
  await f.command('router.operator-follow-up.start',{digest,items:[item]})
  assert.deepEqual(JSON.parse(db.prepare('select body from dynamic_router_inbox where id=?').get(row.id).body),row)
  const next=await f.tick(Date.parse(item.expectedAt))
  assert.equal(next.selfCheck.taskReminder.readOnlyOperatorCheck,true)
  assert.equal(next.taskId,taskId)
 }finally{db.close()}
})

test('operator follow-up is a read-only native turn and a concurrent normal input stays writable in its own turn',{timeout:90000},async t=>{
 const {residentRouterHost,channelMessage,eventually,requestEnvelope}=await import('./fixtures/resident-router-host.js')
 const {GLOBAL_ROUTER_SESSION}=await import('../src/channels/router-identity.js')
 const entered=Promise.withResolvers(),release=Promise.withResolvers()
 t.after(()=>release.resolve())
 let checkStarted=false,normalSeen=false
 const denied=new Set()
 const h=await residentRouterHost(t,async body=>{
  const packet=requestEnvelope(body,'Router \u8bf7\u6c42\uff1a')
  if(!packet)return {text:'Done'}
  const event=packet.events[0],last=body.messages.at(-1)
  if(event.source?.messageId==='operator-check-concurrent'){
   assert.equal(packet.events.length,1)
   if(last?.role==='tool')return {text:'Done'}
   normalSeen=true
   return {tool:'resident_router_reply',args:{operationId:'fixture-concurrent-reply',sourceId:event.sourceId,messageVersion:event.messageVersion,
    replyPurpose:'direct-answer',text:'Ordinary input stayed writable.'}}
  }
  if(!event.selfCheck?.taskReminder?.readOnlyOperatorCheck)return last?.role==='tool'?{text:'Done'}:
   {tool:'resident_router_settle',args:{operationId:'seed:'+event.id,eventIds:[event.id],
    ...event.source?{noTaskDispositions:[{eventId:event.id,outcome:'not-assigned',reason:'Fixture startup, not assigned.',sourceQuote:event.source.text}]}:{}}}
  if(last?.role==='tool'&&JSON.stringify(last).includes('ROUTER_OPERATOR_FOLLOW_UP_READ_ONLY')){
   const called=body.messages.findLast(message=>message.role==='assistant')?.tool_calls?.at(-1)?.function?.name
   denied.add(called)
  }
  if(last?.role==='tool'&&body.messages.findLast(message=>message.role==='assistant')?.tool_calls?.at(-1)?.function?.name==='resident_router_settle')
   return {text:'Read-only check recorded'}
  if(!checkStarted){checkStarted=true;entered.resolve();await release.promise}
  if(!denied.has('resident_task_action'))return {tool:'resident_task_action',args:{operationId:'forbidden-resume',taskId:event.taskId,kind:'resume',expectedRequirementRevision:1,expectedControlRevision:1,selfCheckEventId:event.id}}
  if(!denied.has('resident_router_reply'))return {tool:'resident_router_reply',args:{operationId:'forbidden-reply',sourceId:'irrelevant',messageVersion:1,text:'Do not send this fixture.'}}
  if(!denied.has('resident_task_close'))return {tool:'resident_task_close',args:{eventId:event.id,taskId:event.taskId,taskVersion:[1,1,0],reason:'Do not close this fixture.'}}
  return {tool:'resident_router_settle',args:{operationId:'checked-only',eventIds:[event.id],followUpDecisions:[{eventId:event.id,decision:'unresolved',reason:'No terminal receipt in the bound task.'}]}}
 },{config:{globalRouter:true}})
 const input=channelMessage('operator-read-only-fixture')
 await h.receive(input);await h.service.whenIdle()
 const conversationId=h.host.ctx.channels.identity(input).sessionId,taskId='operator-check-only'
 const command=(kind,args,id)=>h.store.command({id,kind,args})
 await command('task.create',{taskId,ownerActorId:'owner',request:'Check fixture evidence',groupId:conversationId,conversationId},'fixture-check-task')
 // Model an already idle task, not a new assignment. Remove only its synthetic creation wake.
 const db=new DatabaseSync(join(h.host.ctx.runtimePaths.state,'tasks.sqlite'))
 try{db.prepare('DELETE FROM dynamic_wakes WHERE id=?').run('wake:fixture-check-task')}finally{db.close()}
 const task=await h.query('task.get',{taskId}),slot=(Math.floor(Date.now()/60000)+2)*60000
 const items=[{taskId,scope:conversationId,version:[task.requirementRevision,task.controlRevision,task.contextRevision??0,task.runSequence??0,task.leaseEpoch??0],
  action:'Read existing receipts',owner:'Router',expectedAt:new Date(slot).toISOString()}]
 const {digest}=await h.service.operatorTaskFollowUp({action:'check',items})
 await h.service.operatorTaskFollowUp({action:'start',digest,items})
 await h.service.routerSelfCheck(slot)
 await entered.promise
 await h.receive(channelMessage('operator-check-concurrent'))
 await eventually(async()=> normalSeen||(await h.query('router.inbox',{conversationId})).some(row=>row.kind==='source.message'),'concurrent input was admitted durably')
 const router=h.host.ctx.agents.get(GLOBAL_ROUTER_SESSION)?.piSession?.agent
 assert.equal(router?.hasQueuedMessages(),false,'ordinary input must not enter the read-only native turn as steer')
 release.resolve()
 await h.service.whenIdle()
 assert.deepEqual([...denied].sort(),['resident_router_reply','resident_task_action','resident_task_close'])
 assert.deepEqual(await h.query('task.get',{taskId}),task)
 assert.equal(normalSeen,true)
 assert.deepEqual(h.sent.map(row=>row.text),['Ordinary input stayed writable.'])
})
