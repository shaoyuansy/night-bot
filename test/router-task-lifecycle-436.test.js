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
 const settle=event=>command('router.settle',{...scope,operationId:'settle-'+event.id,eventIds:[event.id]})
 return {command,query,scope,task,tick,page,settle,reopen,dbPath}
}

test('unplanned tasks stay unchanged until Router registers a real follow-up',async t=>{
 const f=await fixture(t),now=Date.now(),hour=3600000
 await f.task('missing')
 await f.tick(now)
 assert.equal(await f.tick(now+hour),undefined)
 assert.equal((await f.query('task.get',{taskId:'missing'})).status,'active')
 await f.command('router.external-progress.follow-up',{...f.scope,taskId:'missing',taskVersion:[1,1,0],
  nextAt:new Date(now+2*hour).toISOString()})
 const planned=await f.tick(now+2*hour)
 assert.deepEqual((await f.page(planned)).tasks.map(row=>row.taskId),['missing'])
 await f.settle(planned)
 assert.equal(await f.tick(now+3*hour),undefined)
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

test('follow-up wakes at its recorded time across restart; unchanged external waits do not recur without a new plan',async t=>{
 const f=await fixture(t),now=Date.now(),hour=3600000,due=new Date(now+2*hour).toISOString()
 for(const [id,kind] of [['reply','reply'],['external','external-progress']]){
  await f.task(id)
  await f.command('router.external-progress.follow-up',{...f.scope,taskId:id,taskVersion:[1,1,0],
   nextStep:{action:'Check the acceptance record',owner:'Router',expectedAt:due,estimated:true,waitKind:kind,waitingFor:'Acceptance record'}})
 }
 await f.tick(now)
 const slot=Date.parse(due)
 assert.equal(await f.query('router.self-check.next-due',{now}),slot)
 assert.equal(await f.tick(now+hour),undefined)
 await f.reopen()
 assert.equal(await f.query('router.self-check.next-due',{now:slot-1}),slot)
 assert.deepEqual((await f.command('router.self-check.due',{now:slot-1})).result.conversations,[])
 assert.deepEqual((await f.command('router.self-check.due',{now:slot})).result.conversations,[f.scope.conversationId])
 const round=await f.tick(slot)
 const tasks=(await f.page(round)).tasks
 assert.deepEqual(tasks.map(row=>row.taskId).sort(),['external','reply'])
 assert.equal(tasks.find(row=>row.taskId==='external').reassessAt,due)
 assert.deepEqual((await f.command('router.self-check.due',{now:slot+1})).result.conversations,[])
 assert.equal((await f.query('task.get',{taskId:'reply'})).status,'active','Host supplies the trigger, Router decides closure')
 await f.command('router.task-close',{...f.scope,taskId:'reply',eventId:round.id,operationId:'expired-reply',
  taskVersion:[1,1,0],reason:'到约定复核时间仍没有收到验收记录。'})
 await f.settle(round)
 assert.equal(await f.tick(now+3*hour),undefined)
 assert.equal(await f.query('router.self-check.next-due',{now:now+3*hour}),null)
 assert.equal((await f.query('task.get',{taskId:'reply'})).status,'closed')
 assert.equal((await f.query('task.get',{taskId:'external'})).status,'active')
})

test('an external probe has its own wake before task reassessment without authorizing early continuation',async t=>{
 const f=await fixture(t),now=Date.now(),hour=3600000,taskId='independent-watch'
 const probeAt=now+60_000,reviewAt=now+2*hour,stepAt=now+3*hour,iso=time=>new Date(time).toISOString()
 await f.task(taskId)
 await f.command('router.external-progress.follow-up',{...f.scope,taskId,taskVersion:[1,1,0],nextAt:iso(reviewAt),
  nextStep:{action:'Check the release report',owner:'Router',expectedAt:iso(stepAt),estimated:true,waitKind:'external-progress'}})
 await f.command('router.external-progress.put',{...f.scope,taskId,key:'report',reader:'fixture',target:'release report',
  waitingFor:'Published report',nextAt:iso(probeAt),taskVersion:[1,1,0],expectedRevision:0})
 assert.equal(await f.query('router.self-check.next-due',{now}),probeAt)
 await f.reopen()
 assert.deepEqual((await f.command('router.self-check.due',{now:probeAt-1})).result.conversations,[])
 assert.deepEqual((await f.command('router.self-check.due',{now:probeAt})).result.conversations,[f.scope.conversationId])
 const probe=(await f.query('router.inbox',f.scope)).find(row=>row.selfCheck?.watchOnly)
 assert.deepEqual((await f.page(probe)).tasks,[])
 assert.equal((await f.query('router.external-progress.due',{...f.scope,now:iso(probeAt)})).watches[0].current,true)
 assert.equal(await f.query('router.self-check.next-due',{now:probeAt+1}),reviewAt)
 await f.settle(probe)
 assert.deepEqual((await f.command('router.self-check.due',{now:probeAt+1})).result.conversations,[])
 assert.deepEqual((await f.command('router.self-check.due',{now:reviewAt})).result.conversations,[f.scope.conversationId])
 const review=(await f.query('router.inbox',f.scope)).find(row=>row.selfCheck?.plannedAt===iso(reviewAt))
 assert.deepEqual((await f.page(review)).tasks.map(row=>[row.taskId,row.reassessAt,row.nextStep.expectedAt]),[[taskId,iso(reviewAt),iso(stepAt)]])
 await f.settle(review)
 assert.equal(await f.query('router.self-check.next-due',{now:reviewAt+1}),stepAt)
})

test('a consumed deadline with no verified review can fall back once it needs attention',async t=>{
 const f=await fixture(t),now=Date.now(),hour=3600000,taskId='missed-review',slot=now+30_000
 await f.task(taskId)
 await f.command('router.external-progress.follow-up',{...f.scope,taskId,taskVersion:[1,1,0],
  nextStep:{action:'Verify the audit output',owner:'Router',expectedAt:new Date(slot).toISOString(),estimated:true}})
 await f.tick(now)
 await f.command('router.self-check.due',{now:slot})
 const event=(await f.query('router.inbox',f.scope)).find(row=>row.selfCheck?.plannedAt)
 await f.settle(event)
 assert.equal(await f.query('router.self-check.next-due',{now:slot+1}),null,'the precise timer cannot spin on a dispatched key')
 const fallback=await f.tick(now+hour)
 assert.deepEqual((await f.page(fallback)).tasks.map(row=>row.taskId),[taskId])
 await f.settle(fallback)
 assert.equal(await f.tick(now+2*hour),undefined)
})

test('a held planned deadline stays on its original review event until explicitly released',async t=>{
 const f=await fixture(t),now=Date.now(),hour=3600000,taskId='held-review',slot=now+30_000
 const {GLOBAL_ROUTER_SESSION:sessionId}=await import('../src/channels/router-identity.js')
 await f.task(taskId)
 await f.command('router.external-progress.follow-up',{...f.scope,taskId,taskVersion:[1,1,0],
  nextStep:{action:'Review the given result',owner:'Router',expectedAt:new Date(slot).toISOString(),estimated:true}})
 await f.tick(now)
 await f.command('router.self-check.due',{now:slot})
 const event=(await f.query('router.inbox',f.scope)).find(row=>row.selfCheck?.plannedAt)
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

test('a delivery deadline brings a task into review before a later next step',async t=>{
 const f=await fixture(t),now=Date.now(),hour=3600000,deliveryAt=new Date(now+2*hour).toISOString()
 await f.task('urgent')
 await f.command('router.external-progress.follow-up',{...f.scope,taskId:'urgent',taskVersion:[1,1,0],deliveryAt,
  nextStep:{action:'Check acceptance',owner:'Router',expectedAt:new Date(now+4*hour).toISOString(),estimated:true}})
 await f.tick(now)
 for(const at of [now+hour,now+2*hour]){
  const round=await f.tick(at)
  assert.deepEqual((await f.page(round)).tasks.map(row=>[row.taskId,row.deliveryAt]),[['urgent',deliveryAt]])
  await f.settle(round)
 }
 assert.equal(await f.tick(now+3*hour),undefined,'unchanged overdue work is not presented each hour')
 const next=await f.tick(now+4*hour)
 assert.deepEqual(next.selfCheck.taskIds,['urgent'],'the next step has an independent deadline')
})

test('a timed-out delegated review remains eligible, unlike a successful or inline review',async t=>{
 const f=await fixture(t),now=Date.now(),hour=3600000
 for(const id of ['inline','success','timeout']){
  await f.task(id)
  await f.command('router.external-progress.follow-up',{...f.scope,taskId:id,taskVersion:[1,1,0],nextAt:new Date(now+hour).toISOString()})
 }
 await f.tick(now)
 const round=await f.tick(now+hour)
 await f.page(round)
 const submit=async id=>(await f.command('router.lookup.submit',{...f.scope,selfCheckEventId:round.id,taskIds:[id],operationId:'review-'+id})).result.lookup.id
 const timeout=await submit('timeout'),success=await submit('success')
 await f.settle(round)
 const receipt=async (lookupId,status,rest={})=>(await f.command('router.lookup.complete',{conversationId:f.scope.conversationId,
  lookupId,status,selfCheckBatchMs:0,...rest})).result.event
 await f.settle(await receipt(timeout,'timed-out'))
 const current=await f.query('task.get',{taskId:'success'})
 const snapshot=Object.fromEntries(['taskId','requirementRevision','controlRevision','status','runSequence','leaseEpoch','contextRevision']
  .map(field=>[field,current[field]??0]))
 const done=await receipt(success,'completed',{summary:'Checked the current record.',limitations:[],snapshots:[snapshot]})
 assert.equal(done.lookupResult.state,'completed')
 await f.settle(done)
 const next=await f.tick(now+2*hour)
 assert.deepEqual((await f.page(next)).tasks.map(row=>row.taskId),['timeout'])
})

test('Router closure is explicit, scoped and versioned; legacy cancellation stays readable without rewriting the record',async t=>{
 const f=await fixture(t),now=Date.now(),hour=3600000
 await f.task('close')
 await f.command('router.external-progress.follow-up',{...f.scope,taskId:'close',taskVersion:[1,1,0],nextAt:new Date(now+hour).toISOString()})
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

test('hourly follow-up skips running tasks and leaves unclassified completions to historical review',async t=>{
 const f=await fixture(t),now=Date.now(),hour=3600000
 for(const id of ['running','idle','unresolved'])await f.task(id)
 const db=new DatabaseSync(f.dbPath)
 try{
  db.prepare("UPDATE dynamic_tasks SET body=json_set(body,'$.drained',json('false')) WHERE id='running'").run()
  db.prepare("UPDATE dynamic_tasks SET body=json_set(body,'$.status','completed','$.completion',json_object('commandId','result')) WHERE id='unresolved'").run()
 }finally{db.close()}
 for(const id of ['running','idle'])await f.command('router.external-progress.follow-up',{...f.scope,taskId:id,
  taskVersion:[1,1,0],nextAt:new Date(now+hour).toISOString()})
 await f.tick(now)
 const first=await f.tick(now+hour)
 assert.deepEqual((await f.page(first)).tasks.map(row=>row.taskId),['idle'])
 await f.settle(first)
 assert.equal(await f.tick(now+2*hour),undefined,'an unplanned historical completion does not re-enter routine follow-up')
 assert.deepEqual((await f.query('router.historical-review.check',{taskIds:['unresolved']})).counts,{pending:1})
 const due=new Date(now+4*hour).toISOString()
 await f.command('router.external-progress.follow-up',{...f.scope,taskId:'unresolved',taskVersion:[1,1,0],
  nextStep:{action:'Review recorded acceptance',owner:'Router',expectedAt:due,estimated:true}})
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
 assert.ok(!(await h.query('router.inbox',{conversationId})).some(row=>row.kind==='router.self-check'))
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
 const {residentRouterHost,channelMessage,requestEnvelope,requestTools}=await import('./fixtures/resident-router-host.js')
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
   ;[identified,unidentified]=['identified','unidentified'].map(id=>tasks.find(item=>item.taskId===id))
   assert.match(identified.title,/Li Chen/)
   return {tool:'resident_progress_follow_up',args:{operationId:'plan-identified',taskId:identified.taskId,
    taskVersion:[identified.requirementRevision,identified.controlRevision,identified.contextRevision],
    nextStep:{action:'Check the existing acceptance evidence',owner:'Li Chen',expectedAt:reviewAt,estimated:true}}}
  }
  if(step===2&&unidentified)return {tool:'resident_task_close',args:{eventId:row.id,taskId:unidentified.taskId,
   taskVersion:[unidentified.requirementRevision,unidentified.controlRevision,unidentified.contextRevision],
   reason:'当前任务记录没有可以确认的执行人，也没有能由现有角色继续的动作。'}}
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
  // Hold the synthetic worker so platform-specific workspace setup cannot race this review.
  await cmd('pause-'+taskId,'task.control',{taskId,control:'paused',expectedControlRevision:1})
  const task=await h.query('task.get',{taskId})
  assert.equal(task.drained,true)
  await cmd('due-'+taskId,'router.external-progress.follow-up',{
   conversationId,taskId,taskVersion:[task.requirementRevision,task.controlRevision,task.contextRevision??0],nextAt:new Date(nextAt).toISOString()})
 }
 await h.service.routerSelfCheck(nextAt)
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
  nextStep:{action:'核对验收记录',owner:'Router',waitKind:'reply',waitingFor:'申请人的验收记录',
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
