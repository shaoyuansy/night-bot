import {createHash} from 'node:crypto'
import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {nextStepParameters} from '../src/channels/router-external-progress.js'
import {verifyDependencyArtifact} from '../src/tasks/dependency-artifact.js'
import {openDynamicTaskStore} from '../packages/dingtalk-core/dynamic-task-store.js'
import {observeContinuationClaim,routerTaskReceipt} from '../src/channels/router-task-view.js'
import {validateTaskLedger,ledgerDigest} from '../src/tasks/ledger-archive.js'
import {initializeMemoryTaskWorkspace} from './fixtures/memory-host.js'

// Explicitly seed a selected review packet for tests of the review tools.
// The runtime task clock no longer manufactures multi-task review packets.
async function registerRoutineDue(f,taskIds,now){
 const id='test-explicit-review:'+now+':'+taskIds.join(',')
 const occurrenceAt=new Date(now).toISOString()
 const db=new DatabaseSync(f.dbPath)
 try{
  db.prepare('INSERT INTO dynamic_router_inbox(id,body) VALUES (?,?)').run(id,JSON.stringify({id,eventId:id,
   kind:'router.self-check',state:'pending',createdAt:occurrenceAt,conversationId:f.conversationId,
   selfCheck:{taskIds,occurrenceAt,taskReminderReview:true}}))
 }finally{db.close()}
}

test('Router chooses only a ledger follow-up type and sees a current result in review',async t=>{
  assert.deepEqual(nextStepParameters.anyOf[0].properties.waitKind.enum,['reply','prerequisite','scheduled'])
  assert.ok(nextStepParameters.anyOf[0].required.includes('waitKind'))
  const f=await fixture(t)
  await f.plan()
  const {event}=await f.complete()
  assert.deepEqual(await f.query('router.task-review-status',{taskIds:['a','b']}),['a'])
  const db=new DatabaseSync(f.dbPath)
  try{
    db.prepare("UPDATE dynamic_router_inbox SET body=json_set(body,'$.sharedHold',json_object('reason','test')) WHERE json_extract(body,'$.taskEventId')=?").run(event.id)
  }finally{db.close()}
  assert.deepEqual(await f.query('router.task-review-status',{taskIds:['a','b']}),[])
})

test('Router inbox projects global unfinished entries without payloads',async t=>{
  const f=await fixture(t)
  const db=new DatabaseSync(f.dbPath)
  try{
    const insert=db.prepare('INSERT INTO dynamic_router_inbox(id,body) VALUES (?,?)')
    for(const entry of [
      {id:'held',conversationId:'held-room',sharedHold:{reason:'hidden'},operator:{text:'password: do-not-return'}},
      {id:'waiting',conversationId:'room-a',operator:{text:'Follow up on candidate'}},
      {id:'active',conversationId:'room-b',operator:{text:'Current request'}},
      {id:'consumed',conversationId:'room-c',state:'consumed',operator:{text:'Finished request'}},
      {id:'not-ready',conversationId:'room-c',kind:'router.self-check.completed',selfCheck:{readyAt:Date.now()+60000}},
    ])insert.run(entry.id,JSON.stringify({eventId:entry.id,state:'pending',kind:'operator.message',createdAt:'2026-12-08T07:00:00.000Z',...entry}))
  }finally{db.close()}
  const page=await f.query('router.inbox-summary',{offset:0,limit:2,processingEventIds:['active','consumed']})
  assert.deepEqual(page.counts,{processing:1,waiting:1,held:1})
  assert.equal(page.total,3)
  assert.equal(page.nextOffset,2)
  assert.deepEqual(page.items.map(x=>[x.id,x.status,x.title]),[
    ['active','processing','Current request'],['waiting','waiting','Follow up on candidate'],
  ])
  const held=await f.query('router.inbox-summary',{offset:0,limit:2,status:'held'})
  assert.deepEqual(held.items,[{id:'held',createdAt:'2026-12-08T07:00:00.000Z',status:'held',kind:'message'}])
  assert.equal(held.nextOffset,null)
  const queue=await f.query('router.inbox-summary',{offset:0,limit:4,status:'queue',processingEventIds:['active']})
  assert.deepEqual(queue.items.map(x=>x.id),['active','waiting'])
  assert.equal(queue.counts.held,1)
  assert.equal(queue.nextOffset,null)
})

async function fixture(t,{channel}={}) {
  const root=await mkdtemp(join(tmpdir(),'night-router-ledger-'))
  const config={dbPath:join(root,'tasks.sqlite'),initialize:true,instanceId:'router-ledger',ownerActorId:'operator',webActorId:'operator',verifyDependencyArtifact:(taskId,path)=>verifyDependencyArtifact(root,taskId,path)}
  let store=await openDynamicTaskStore(config),sequence=0
  t.after(async()=>{await store.close();await rm(root,{recursive:true,force:true})})
  const command=(kind,args,id='test-'+(++sequence))=>store.command({id,kind,args})
  const query=(kind,args={})=>store.query({kind,...args})
  const conversationId='conversation-a',sourceId='source-a'
  await command('source.record-direct',{...channel?{routeDirect:true}:{},source:{sourceId,groupId:conversationId,messageId:'user-order',actorId:'alice',version:1,...channel?{channel}:{},
    text:'First verify A; only after the evidence is accepted, produce B'},conversation:{conversationId}})
  await command('router.ensure',{conversationId,sessionId:'router-generation-one'})
  const state=await query('router.get',{conversationId}),generation=state.generation
  const plan=async(extra={})=>{
    const result=await command('router.plan',{conversationId,generation,sourceId,messageVersion:1,operationId:'original-plan',
      tasks:[{taskId:'a',request:'Verify A',ownerActorId:'alice',groupId:conversationId},
        {taskId:'b',request:'Produce B after verification',ownerActorId:'alice',groupId:conversationId}],
      dependencies:[{taskId:'b',prerequisiteTaskId:'a',condition:'Verification evidence is complete and accepted'}],...extra})
    for(const task of await query('task.list')){
      if(task.workspaceInitialization?.state==='pending')await initializeMemoryTaskWorkspace(store,join(root,'workspaces'),task.taskId)
    }
    return result
  }
  async function complete(taskId='a',extra={},drain=true) {
    const claimed=(await command('task.claim',{taskId})).result
    await command('task.complete',{binding:claimed.binding,summary:'Verification finished',
      result:{evidence:['proof:a'],limitations:[]},...extra})
    const event=(await query('task.events')).events.findLast(row=>row.taskId===taskId)
    if(drain){await command('wake.ack',{binding:claimed.binding,wakeIds:claimed.wakeIds});await command('task.drained',{binding:claimed.binding})}
    return {binding:claimed.binding,event,wakeIds:claimed.wakeIds}
  }
  async function evaluation(extra={}) {
    const dependency=(await query('router.dependencies',{conversationId,taskId:'b'}))[0]
    const a=await query('task.get',{taskId:'a'}),b=await query('task.get',{taskId:'b'})
    const event=(await query('task.events')).events.findLast(row=>row.taskId==='a')
    return {conversationId,generation,operationId:'accept-a',dependencyId:dependency.id,
      completionEventId:event.id,prerequisiteRequirementRevision:a.requirementRevision,
      requirementRevision:b.requirementRevision,controlRevision:b.controlRevision,
      arrangementRevision:dependency.arrangementRevision,decision:'satisfied',evidence:['proof:a'],...extra}
  }
  return {get store(){return store},root,dbPath:config.dbPath,command,query,plan,complete,evaluation,conversationId,sourceId,generation,
    async reopen(){await store.close();store=await openDynamicTaskStore({...config,initialize:false})}}
}


test('Host 查账为无去向的已结束执行保留单条断点，不覆盖正在审核或真实等待',async t=>{
 const f=await fixture(t,{channel:'chat-room'})
 const scope={conversationId:f.conversationId,generation:f.generation}
 await f.plan()
 const {event}=await f.complete()
 const inbox=()=>f.query('router.inbox',{conversationId:f.conversationId})
 const gaps=async()=>(await inbox()).filter(row=>row.selfCheck?.taskStateGap)
 const [outcome]=(await inbox()).filter(row=>row.taskEventId===event.id)
 const now=Date.now()+120000
 const tick=offset=>f.command('router.self-check.tick',{now:now+offset})
 await tick(0)
 assert.deepEqual(await gaps(),[])
 await f.command('router.settle',{...scope,eventIds:[outcome.id],operationId:'finish-with-no-task-disposition'})
 await tick(60000)
 const [gap]=await gaps()
 assert.equal(gap.taskId,'a')
 assert.equal(gap.selfCheck.taskStateGap.reason,'missing-task-disposition')
 const before=await f.query('task.get',{taskId:'a'})
 assert.equal(before.status,'completed')
 await f.reopen()
 await tick(120000)
 assert.deepEqual((await gaps()).map(row=>row.id),[gap.id])
 await f.command('router.external-progress.follow-up',{...scope,taskId:'a',
  taskVersion:[before.requirementRevision,before.controlRevision,before.contextRevision??0],
  nextStep:{action:'Perform the agreed verification',owner:'Router',waitKind:'scheduled',expectedAt:'2099-01-01T00:00:00.000Z',estimated:false}})
 await f.command('router.settle',{...scope,eventIds:[gap.id],operationId:'finish-real-disposition'})
 await tick(180000)
 assert.deepEqual(await gaps(),[])
 assert.deepEqual(await f.query('notification.list'),[])
 assert.equal((await f.query('task.get',{taskId:'a'})).sessionId,before.sessionId)
})

test('Host 查账为已中断且没有跟进的原任务发断点，不重放旧结果',async t=>{
 const f=await fixture(t,{channel:'chat-room'})
 await f.plan()
 const {binding,wakeIds}=(await f.command('task.claim',{taskId:'a'})).result
 await f.command('task.interrupted',{binding,summary:'Provider disconnected',technicalFailure:{code:'TASK_PI_PROVIDER_ERROR',phase:'decision'}})
 await f.command('wake.ack',{binding,wakeIds})
 await f.command('task.drained',{binding})
 const route={conversationId:f.conversationId,generation:f.generation}
 const inbox=()=>f.query('router.inbox',{conversationId:f.conversationId})
 for(const row of (await inbox()).filter(row=>row.kind==='task.inspection'&&row.state==='pending')){
  await f.command('router.settle',{...route,eventIds:[row.id],operationId:'inspection-ended-without-disposition'})
 }
 await f.command('router.self-check.tick',{now:Date.now()+120000})
 const gaps=(await inbox()).filter(row=>row.selfCheck?.taskStateGap)
 assert.equal(gaps.length,1)
 assert.equal(gaps[0].taskId,'a')
 assert.equal(gaps[0].selfCheck.taskStateGap.reason,'missing-task-disposition')
 const t0=await f.query('task.get',{taskId:'a'})
 await f.command('router.external-progress.follow-up',{conversationId:f.conversationId,taskId:'a',
  taskVersion:[t0.requirementRevision,t0.controlRevision,t0.contextRevision??0],
  nextStep:{action:'Verify the real UAT evidence',owner:'Router',expectedAt:'2099-01-01T00:00:00.000Z',estimated:false}})
 await f.command('router.self-check.tick',{now:Date.now()+240000})
 const planGap=(await inbox()).find(row=>row.selfCheck?.taskReminder?.waitBindingGap)
 assert.equal(planGap?.taskId,'a')
 assert.equal(planGap?.selfCheck.taskReminder.waitBindingGap,'missing-wait-kind')
 assert.deepEqual(await f.query('notification.list'),[])
})


test('Host 提醒当前结果挂起，保留原挂起记录和通知',async t=>{
 const f=await fixture(t,{channel:'chat-room'})
 await f.plan()
 const {event}=await f.complete()
 const scope={conversationId:f.conversationId}
 const [result]=(await f.query('router.inbox',scope)).filter(row=>row.taskEventId===event.id)
 const db=new DatabaseSync(f.dbPath)
 try{
  const row=JSON.parse(db.prepare('SELECT body FROM dynamic_router_inbox WHERE id=?').get(result.id).body)
  db.prepare('UPDATE dynamic_router_inbox SET body=? WHERE id=?').run(JSON.stringify({...row,sharedHold:{code:'ROUTER_SHARED_EFFECT_UNKNOWN'}}),row.id)
 }finally{db.close()}
 await f.command('router.self-check.tick',{now:Date.now()+120000})
 const inbox=await f.query('router.inbox',scope)
 const first=inbox.find(row=>row.selfCheck?.taskStateGap)
 assert.equal(first?.selfCheck.taskStateGap.reason,'held-current-result')
 const consumed=new DatabaseSync(f.dbPath)
 try{consumed.prepare("UPDATE dynamic_router_inbox SET body=json_set(body,'$.state','consumed') WHERE id=?").run(first.id)}
 finally{consumed.close()}
 const ts=Date.parse(first.createdAt)
 await f.reopen()
 await f.command('router.self-check.tick',{now:ts+180000})
 assert.equal((await f.query('router.inbox',scope)).filter(x=>x.selfCheck?.taskStateGap).length,0)
 await f.command('router.self-check.tick',{now:ts+360000})
 const retry=(await f.query('router.inbox',scope)).filter(x=>x.selfCheck?.taskStateGap)
 assert.equal(retry.length,1)
 assert.equal(retry[0].selfCheck.taskStateGap.previousReminderId,first.id)
 await f.command('router.self-check.tick',{now:ts+720000})
 assert.equal((await f.query('router.inbox',scope)).filter(x=>x.selfCheck?.taskStateGap).length,1)
 const reviewed=new DatabaseSync(f.dbPath)
 try{reviewed.prepare("UPDATE dynamic_router_inbox SET body=json_set(body,'$.state','consumed') WHERE id=?").run(retry[0].id)}
 finally{reviewed.close()}
 await f.command('router.self-check.tick',{now:ts+780000})
 const second=(await f.query('router.inbox',scope)).filter(x=>x.selfCheck?.taskStateGap)
 assert.equal(second.length,1)
 assert.equal(second[0].selfCheck.taskStateGap.previousReminderId,retry[0].id)
 assert.equal(second[0].selfCheck.taskStateGap.attempt,2)
 const before=await f.query('task.get',{taskId:'a'})
 const resume=await f.command('router.self-check.continue',{...scope,generation:f.generation,taskId:'a',
  eventId:second[0].id,operationId:'reopen-original-after-audit',kind:'reopen',sameGoal:true,
  expectedRequirementRevision:before.requirementRevision,expectedControlRevision:before.controlRevision,
  expectedContextRevision:before.contextRevision??0,continuation:'Read the existing result and finish the pending verification without replaying external calls.'})
 assert.equal(resume.result.task.sessionId,before.sessionId)
 await f.command('task.claim',{taskId:'a'})
 assert.equal((await f.query('task.get',{taskId:'a'})).runSequence,before.runSequence+1)
 const check=new DatabaseSync(f.dbPath,{readOnly:true})
 try{
  const row=JSON.parse(check.prepare('SELECT body FROM dynamic_router_inbox WHERE id=?').get(result.id).body)
  assert.equal(row.state,'pending')
  assert.equal(row.sharedHold.code,'ROUTER_SHARED_EFFECT_UNKNOWN')
 }finally{check.close()}
 assert.deepEqual(await f.query('notification.list'),[])
})

test('Host can resume two stopped execution leases without reusing an old resume receipt',async t=>{
 const f=await fixture(t,{channel:'chat-room'})
 await f.plan()
 const route={conversationId:f.conversationId,generation:f.generation}
 const now=Date.now()
 let previousLease=0
 for(let i=0;i<2;i++){
  const claim=(await f.command('task.claim',{taskId:'a'})).result
  assert.ok(claim.binding.leaseEpoch>previousLease)
  previousLease=claim.binding.leaseEpoch
  await f.command('task.wait',{binding:claim.binding,action:'wait',summary:'No current task disposition',evidence:[],limitations:[]})
  await f.command('wake.ack',{binding:claim.binding,wakeIds:claim.wakeIds})
  await f.command('task.drained',{binding:claim.binding})
  const before=await f.query('task.get',{taskId:'a'})
  if(i===0){
   const legacy=new DatabaseSync(f.dbPath)
   const key=createHash('sha256').update(JSON.stringify([before.requirementRevision,before.contextRevision??0])).digest('hex')
   try{legacy.prepare("UPDATE dynamic_tasks SET body=json_set(body,'$.selfCheckResumeKey',?) WHERE id='a'").run(key)}
   finally{legacy.close()}
  }
  await f.command('router.self-check.tick',{now:now+(i+1)*120000})
  const gap=(await f.query('router.inbox',route)).find(row=>row.selfCheck?.taskStateGap?.lease===previousLease)
  assert.ok(gap)
  const args={...route,eventId:gap.id,taskId:'a',kind:'resume',operationId:'restore-lease-'+previousLease,
   expectedRequirementRevision:before.requirementRevision,expectedControlRevision:before.controlRevision,
   expectedContextRevision:before.contextRevision??0,continuation:'Continue the original verification.'}
  const response=await f.command('router.self-check.continue',args)
  assert.ok(response.result.wakeId)
  const replay=await f.command('router.self-check.continue',args)
  assert.equal(replay.result.wakeId,response.result.wakeId)
  assert.equal(response.result.task.sessionId,before.sessionId)
  await f.command('router.settle',{...route,eventIds:[gap.id],operationId:'settle-lease-'+previousLease})
 }
 assert.deepEqual(await f.query('notification.list'),[])
})

test('outcome gap observation sees one consumed current result, never pending work or a valid follow-up',async t=>{
  const f=await fixture(t,{channel:'chat-room'})
  await f.plan()
  const {event}=await f.complete()
  const [outcome]=(await f.query('router.inbox',{conversationId:f.conversationId})).filter(row=>row.taskEventId===event.id)
  const observe=after=>f.query('router.outcome-gaps.observe',{...after&&{after}})
  assert.deepEqual(await observe(),{examined:0,gaps:[],next:null})
  await f.command('router.settle',{conversationId:f.conversationId,generation:f.generation,operationId:'settle-gap',eventIds:[outcome.id]})
  const before=await f.query('task.get',{taskId:'a'})
  const expected={id:outcome.id,at:outcome.createdAt,taskId:'a',conversationId:f.conversationId,taskEventId:event.id}
  assert.deepEqual(await observe(),{examined:1,gaps:[expected],next:null})
  assert.deepEqual(await observe(expected),{examined:0,gaps:[],next:null})
  await f.reopen()
  assert.deepEqual((await observe()).gaps,[expected])
  assert.deepEqual(await f.query('task.get',{taskId:'a'}),before)
  assert.deepEqual(await f.query('notification.list'),[])
  await f.command('router.external-progress.follow-up',{conversationId:f.conversationId,
    taskId:'a',taskVersion:[before.requirementRevision,before.controlRevision,before.contextRevision??0],
    nextStep:{action:'Read the existing report at the agreed time',owner:'Router',expectedAt:new Date(Date.now()+60000).toISOString(),estimated:false}})
  assert.deepEqual((await observe()).gaps,[])
  await f.command('source.record-direct',{source:{sourceId:'retracted-outcome-gap',groupId:f.conversationId,messageId:'user-order',
    actorId:'alice',version:2,text:'Withdrawn',retracted:true}})
  assert.deepEqual((await observe()).gaps,[])
})

test('automatic result review excludes historical rows while read-only audit still sees them',async t=>{
  const f=await fixture(t,{channel:'chat-room'})
  await f.plan()
  const {event}=await f.complete()
  const [outcome]=(await f.query('router.inbox',{conversationId:f.conversationId})).filter(row=>row.taskEventId===event.id)
  await f.command('router.settle',{conversationId:f.conversationId,generation:f.generation,operationId:'old-outcome-fixture',eventIds:[outcome.id]})
  const now=Date.parse(outcome.createdAt)+1
  await f.command('router.self-check.tick',{now})
  assert.deepEqual((await f.query('router.outcome-gaps.observe')).gaps.map(row=>row.id),[outcome.id])
  assert.deepEqual((await f.query('router.outcome-gaps.observe',{currentOnly:true})).gaps,[])
  assert.equal((await f.command('router.outcome-gap.notify',{eventId:outcome.id})).result.conversationId,null)
  await f.reopen()
  assert.equal((await f.query('router.self-check.clock')).outcomeGapSince,new Date(now).toISOString())
})

test('confirmed unreviewed results use one scoped native handoff without replay',async t=>{
  const f=await fixture(t,{channel:'chat-room'})
  await f.plan({tasks:['a','b','c'].map(taskId=>({taskId,request:'Work '+taskId,ownerActorId:'alice',groupId:f.conversationId}))})
  await f.command('router.self-check.tick',{now:Date.now()-1000})
  const originals=[]
  const scope={conversationId:f.conversationId,generation:f.generation}
  const inbox=()=>f.query('router.inbox',{conversationId:f.conversationId})
  const notify=(eventId,processingEventIds=[])=>f.command('router.outcome-gap.notify',{eventId,processingEventIds})
  const reviews=async()=>(await inbox()).filter(row=>row.outcomeGapReview)
  for(const taskId of ['a','c']){
    const {event}=await f.complete(taskId)
    const original=(await inbox()).find(row=>row.taskEventId===event.id)
    assert.equal((await notify(original.id)).result.conversationId,null)
    await f.command('router.settle',{...scope,operationId:'settle-review-'+taskId,eventIds:[original.id]})
    originals.push(original)
  }
  const [a,b]=originals
  assert.deepEqual((await f.query('router.outcome-gaps.observe')).gaps.map(row=>row.id),[a.id,b.id])
  assert.equal((await notify(a.id)).result.conversationId,f.conversationId)
  assert.equal((await notify(b.id)).result.conversationId,null)
  const [review]=await reviews()
  assert.equal(review.taskEventId,a.taskEventId)
  assert.equal(review.outcomeGapReview,a.id)
  const db=new DatabaseSync(f.dbPath)
  try{
    const saved=JSON.parse(db.prepare('select body from dynamic_router_inbox where id=?').get(a.id).body)
    assert.equal(saved.state,'consumed')
    assert.equal(saved.outcomeGapReviewEventId,review.id)
  }finally{db.close()}
  assert.deepEqual(await f.query('notification.list'),[])
  await f.reopen()
  assert.equal((await notify(b.id)).result.conversationId,null)
  assert.equal((await reviews()).length,1)
  await f.command('router.settle',{...scope,operationId:'consume-review',eventIds:[review.id]})
  assert.equal((await notify(b.id,[review.id])).result.conversationId,null)
  assert.equal((await notify(a.id)).result.conversationId,null)
  const observed=(await f.query('router.outcome-gaps.observe')).gaps
  assert.equal(observed.find(row=>row.id===review.id)?.notificationAttempted,true)
  assert.deepEqual((await f.query('router.outcome-gaps.observe',{currentOnly:true})).gaps.map(row=>row.id),[b.id])
  assert.deepEqual((await f.query('router.outcome-inspection',{overdueBefore:new Date().toISOString()})).map(row=>row.taskId).sort(),['a','c'])
  assert.equal((await notify(b.id)).result.conversationId,f.conversationId)
  assert.deepEqual((await reviews()).map(row=>row.outcomeGapReview),[b.id])
  assert.deepEqual(await f.query('notification.list'),[])
})

test('Host sends one internal wait-binding gap to Router before the check time, without a channel message',async t=>{
  const f=await fixture(t,{channel:'chat-room'})
  await f.plan({tasks:['a','b','c'].map(taskId=>({taskId,request:'Work '+taskId,ownerActorId:'alice',groupId:f.conversationId}))})
  await f.complete()
  await f.complete('c')
  const now=Math.ceil(Date.now()/60000)*60000
  async function plan(taskId,nextStep){
    const task=await f.query('task.get',{taskId})
    await f.command('router.external-progress.follow-up',{conversationId:f.conversationId,taskId,
      taskVersion:[task.requirementRevision,task.controlRevision,task.contextRevision??0],nextStep})
  }
  const expectedAt=new Date(now+3600000).toISOString()
  await plan('a',{action:'Hand off the candidate',owner:'Integration work',expectedAt,estimated:true,waitingFor:'Source isolation ready',waitKind:'prerequisite'})
  await plan('c',{action:'Use the final build',owner:'Build work',expectedAt,estimated:true})
  const tick=now=>f.command('router.self-check.tick',{now})
  const gaps=async()=>(await f.query('router.inbox',{conversationId:f.conversationId})).filter(event=>event.selfCheck?.taskReminder?.waitBindingGap)
  const first=await tick(now)
  assert.deepEqual(first.result.conversations,[f.conversationId])
  const [gap]=await gaps()
  assert.equal(gap.taskId,'a')
  assert.equal(gap.kind,'router.self-check')
  assert.equal(gap.selfCheck.taskReminder.expectedAt,expectedAt)
  assert.equal(gap.selfCheck.taskReminder.waitBindingGap,'unbound-prerequisite')
  assert.deepEqual(await f.query('notification.list'),[])
  await f.reopen()
  await tick(now+60000)
  assert.deepEqual((await gaps()).map(row=>row.id),[gap.id])
  assert.deepEqual(await f.query('notification.list'),[])
  await plan('a',{action:'Read the report at the agreed time',owner:'Router',expectedAt,estimated:false,waitKind:'scheduled'})
  await tick(now+120000)
  assert.deepEqual((await gaps()).map(row=>row.taskId).sort(),['a','c'])
  assert.equal((await gaps()).find(row=>row.taskId==='c').selfCheck.taskReminder.waitBindingGap,'missing-wait-kind')
  await tick(now+180000)
  assert.equal((await gaps()).length,2)
  assert.deepEqual(await f.query('notification.list'),[])
  const cGap=(await gaps()).find(row=>row.taskId==='c')
  await f.command('router.settle',{conversationId:f.conversationId,generation:f.generation,operationId:'observe-gap-unresolved',eventIds:[cGap.id],
    followUpDecisions:[{eventId:cGap.id,decision:'unresolved',reason:'No actual prerequisite is bound'}]})
  await f.command('router.self-check.tick',{now:Date.parse(expectedAt),processingEventIds:[cGap.id]})
  assert.equal((await gaps()).filter(row=>row.taskId==='c'&&row.state==='pending').length,0)
  await tick(Date.parse(expectedAt)+60000)
  const due=(await gaps()).filter(row=>row.taskId==='c'&&row.state==='pending')
  assert.equal(due.length,1)
  assert.notEqual(due[0].id,cGap.id)
  await tick(Date.parse(expectedAt)+120000)
  assert.deepEqual((await gaps()).filter(row=>row.taskId==='c'&&row.state==='pending').map(row=>row.id),[due[0].id])
})

test('legacy unrecognized wait kind is reported, not inferred as a scheduled action',async t=>{
  const f=await fixture(t,{channel:'chat-room'})
  await f.plan()
  await f.complete()
  const task=await f.query('task.get',{taskId:'a'})
  const now=Date.now()
  const nextStep={action:'Apply the result later',owner:'Work',estimated:true,expectedAt:new Date(now+3600000).toISOString()}
  const save=step=>f.command('router.external-progress.follow-up',{conversationId:f.conversationId,taskId:'a',
    taskVersion:[task.requirementRevision,task.controlRevision,task.contextRevision??0],nextStep:step})
  await save({...nextStep,waitKind:'new-arbitrary-kind'})
  await f.command('router.self-check.tick',{now})
  const gap=(await f.query('router.inbox',{conversationId:f.conversationId})).find(row=>row.selfCheck?.taskReminder?.waitBindingGap)
  assert.equal(gap.selfCheck.taskReminder.waitBindingGap,'invalid-wait-kind')
  assert.equal((await f.query('task.get',{taskId:'a'})).status,'completed')
  assert.ok(Date.parse(gap.selfCheck.plannedAt)>now)
  await f.command('router.external-progress.follow-up',{conversationId:f.conversationId,taskId:'a',selfCheckEventId:gap.id,
    taskVersion:[task.requirementRevision,task.controlRevision,task.contextRevision??0],nextStep:{...nextStep,waitKind:'scheduled'}})
  await f.command('router.settle',{conversationId:f.conversationId,generation:f.generation,operationId:'fix-before-due',eventIds:[gap.id]})
  await f.command('router.self-check.tick',{now:now+60000})
  const inbox=await f.query('router.inbox',{conversationId:f.conversationId})
  assert.equal((await f.query('router.external-progress.timing',{conversationId:f.conversationId,taskId:'a'})).nextStep.waitKind,'scheduled')
  assert.equal(inbox.filter(row=>row.state==='pending'&&row.selfCheck?.taskReminder?.waitBindingGap).length,0)
  assert.deepEqual(await f.query('notification.list'),[])
})

test('Host sends a fresh audit once after a consumed read-only review did not resolve the same wait gap',async t=>{
  const f=await fixture(t,{channel:'chat-room'})
  await f.plan()
  await f.complete()
  const task=await f.query('task.get',{taskId:'a'})
  const identity={conversationId:f.conversationId,generation:f.generation}
  const now=Date.now(),expectedAt=new Date(now+3600000).toISOString()
  const tick=now=>f.command('router.self-check.tick',{now})
  const inbox=()=>f.query('router.inbox',identity)
  const gaps=async()=>(await inbox()).filter(row=>row.state==='pending'&&row.selfCheck?.taskReminder?.waitBindingGap)
  const settle=(event,operationId,disposition={})=>f.command('router.settle',{...identity,operationId,eventIds:[event.id],...disposition})
  await f.command('router.external-progress.follow-up',{...identity,taskId:'a',taskVersion:[task.requirementRevision,task.controlRevision,task.contextRevision??0],
    nextStep:{action:'Check evidence',owner:'Work',expectedAt,estimated:true,waitKind:'external-progress'}})
  await tick(now)
  const [first]=await gaps()
  const {lookup}=(await f.command('router.lookup.submit',{...identity,selfCheckEventId:first.id,taskIds:['a'],operationId:'read-without-fix',mode:'summary'})).result
  await settle(first,'settle-while-reviewing')
  await tick(now+60000)
  assert.deepEqual(await gaps(),[])
  const {event:review}=(await f.command('router.lookup.complete',{...identity,lookupId:lookup.id,status:'failed',
    selfCheckDiagnostics:{timings:{collect:1},stage:'collect',code:'ROUTER_SELF_CHECK_EVIDENCE_UNAVAILABLE'}})).result
  await tick(now+120000)
  assert.deepEqual(await gaps(),[])
  await settle(review,'settle-failed-review',{followUpDecisions:[{eventId:review.id,decision:'unresolved',reason:'No current result'}]})
  await tick(now+180000)
  const [retry]=await gaps()
  assert.notEqual(retry.id,first.id)
  assert.equal(retry.selfCheck.taskReminder.waitBindingGap,'invalid-wait-kind')
  assert.equal(retry.selfCheck.taskReminder.expectedAt,expectedAt)
  await settle(retry,'settle-retry',{followUpDecisions:[{eventId:retry.id,decision:'unresolved',reason:'No current result'}]})
  await tick(now+240000)
  assert.deepEqual(await gaps(),[])
  assert.deepEqual(await f.query('notification.list'),[])
})

test('same-task continuation accepts a committed historical Web reopen but rejects a source without its receipt',async t=>{
  const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex')
  for(const proven of [true,false]){
    const f=await fixture(t,{channel:'chat-room'})
    await f.plan({tasks:[{taskId:'a',request:'Verify A',ownerActorId:'alice',groupId:f.conversationId}],dependencies:[]})
    await f.complete()
    const task=await f.query('task.get',{taskId:'a'})
    const groupId='task:a',requestId='operator-reopen'
    const sourceId='web:'+hash(['operator',groupId,requestId])
    const operationId='router-operation:'+hash([groupId,requestId])
    const text='Continue the unfinished original task'
    const action={kind:'task.reopen',taskId:'a',text,expectedRequirementRevision:task.requirementRevision,expectedControlRevision:task.controlRevision}
    await f.command('source.record',{sourceId,groupId,messageId:'web:'+requestId,actorId:'operator',text,timestamp:'',channel:'web',
      requestIdentity:{kind:'task-reopen',request:{requestId},action}})
    const {kind,text:input,...fields}=action
    await f.command(kind,{...fields,operationId,sourceRefs:[...task.sourceRefs,sourceId],
      currentInput:{id:operationId,text:input,sourceId,messageVersion:1}},proven?operationId:'unrelated-operation')
    await f.complete()
    const db=new DatabaseSync(f.dbPath)
    try{
      const row=JSON.parse(db.prepare('SELECT body FROM dynamic_tasks WHERE id=?').get('a').body)
      delete row.groupId
      db.prepare('UPDATE dynamic_tasks SET body=? WHERE id=?').run(JSON.stringify(row),'a')
    }finally{db.close()}
    const latest=await f.query('task.get',{taskId:'a'})
    const now=Date.now(),identity={conversationId:f.conversationId,generation:f.generation}
    await f.command('router.external-progress.follow-up',{...identity,taskId:'a',taskVersion:[latest.requirementRevision,latest.controlRevision,latest.contextRevision??0],
      nextStep:{action:'Check evidence',owner:'Work',expectedAt:new Date(now+3600000).toISOString(),estimated:true}})
    await f.command('router.self-check.tick',{now})
    let event=(await f.query('router.inbox',identity)).find(row=>row.selfCheck?.taskReminder?.waitBindingGap==='missing-wait-kind')
    assert.ok(event)
    if(proven){
      const pending=async()=> (await f.query('router.inbox',identity)).find(item=>item.state==='pending'&&item.selfCheck?.taskReminder?.waitBindingGap)
      const settle=(row,operationId,unresolved=false)=>f.command('router.settle',{...identity,eventIds:[row.id],operationId,
        ...unresolved?{followUpDecisions:[{eventId:row.id,decision:'unresolved',reason:'Still needs a valid continuation'}]}:{}})
      const {lookup}=(await f.command('router.lookup.submit',{...identity,selfCheckEventId:event.id,taskIds:['a'],operationId:'read-only-first',mode:'summary'})).result
      await settle(event,'consume-with-review')
      const {event:review}=(await f.command('router.lookup.complete',{...identity,lookupId:lookup.id,status:'failed',
        selfCheckDiagnostics:{timings:{collect:1},stage:'collect',code:'ROUTER_SELF_CHECK_EVIDENCE_UNAVAILABLE'}})).result
      await settle(review,'consume-review',true)
      await f.command('router.self-check.tick',{now:now+60000})
      const retry=await pending()
      assert.ok(retry.eventId.startsWith('wait-binding-gap-recheck:'))
      await settle(retry,'consume-first-retry',true)
      await f.command('router.self-check.tick',{now:now+120000})
      event=await pending()
      assert.ok(event.eventId.startsWith('wait-binding-gap-source-proof:'))
    }
    const reopen=f.command('router.self-check.continue',{...identity,eventId:event.id,taskId:'a',kind:'reopen',sameGoal:true,
      expectedRequirementRevision:latest.requirementRevision,expectedControlRevision:latest.controlRevision,operationId:'resume-from-audit'})
    if(!proven){await assert.rejects(reopen,/ROUTER_SELF_CHECK_CONTINUATION_SCOPE/);continue}
    const result=(await reopen).result.task
    assert.equal(result.status,'active')
    assert.equal(result.sessionId,latest.sessionId)
  }
})

test('outcome gap observation pages past old and held rows without losing the next valid result',async t=>{
  const f=await fixture(t,{channel:'chat-room'})
  await f.plan()
  const {event}=await f.complete()
  const [outcome]=(await f.query('router.inbox',{conversationId:f.conversationId})).filter(row=>row.taskEventId===event.id)
  await f.command('router.settle',{conversationId:f.conversationId,generation:f.generation,operationId:'settle-paged-gap',eventIds:[outcome.id]})
  const db=new DatabaseSync(f.dbPath)
  try{
    const insert=db.prepare('INSERT INTO dynamic_router_inbox(id,body) VALUES(?,?)')
    for(let n=0;n<33;n++){
      const id='old-result-'+String(n).padStart(2,'0')
      insert.run(id,JSON.stringify({id,eventId:id,kind:'task.completed',taskEventId:'obsolete-event',state:'consumed',
        trackOutcome:true,createdAt:'2000-01-01T00:00:00.000Z',outcomeDisposition:{kind:'not-reported'},
        conversationId:f.conversationId,...n===0&&{sharedHold:{packetId:'older-hold'}}}))
    }
  }finally{db.close()}
  const first=await f.query('router.outcome-gaps.observe')
  assert.deepEqual(first,{examined:32,gaps:[],next:{at:'2000-01-01T00:00:00.000Z',id:'old-result-32'}})
  const second=await f.query('router.outcome-gaps.observe',{after:first.next})
  assert.equal(second.examined,1)
  assert.deepEqual(second.gaps.map(x=>x.id),[outcome.id])
  assert.equal(second.next,null)
})

test('a silent partial Work round stays pending until its real follow-up is saved',async t=>{
 const f=await fixture(t,{channel:'im'}),{command,query,conversationId,generation}=f
 const scope={conversationId,generation},inbox=()=>query('router.inbox',{conversationId})
 await f.plan()
 const a=await query('task.get',{taskId:'a'})
 await command('task.supplement',{taskId:'a',expectedRequirementRevision:a.requirementRevision,expectedControlRevision:a.controlRevision,
   messageId:'silent-lifecycle-change',text:'Check only the authorized current scope.',progressImpact:'preserve',suppressChannelOutcome:true})
 const result={action:'blocked',workConclusion:'not-achieved',summary:'Only part is verified',evidence:['proof:a'],limitations:['Actual second input missing']}
 const {event}=await f.complete('a',{result})
 const rows=await inbox(),outcome=rows.find(row=>row.taskEventId===event.id),other=rows.find(row=>row.kind==='task.changed')
 assert.equal(outcome.suppressChannelOutcome,true)
 assert.equal(outcome.dependencyChange.reason,'blocked')
 assert.equal(outcome.dependencyChange.affected[0].taskId,'b')
 await assert.rejects(command('router.evaluate',await f.evaluation()),{code:'ROUTER_DEPENDENCY_RESULT_INCOMPLETE'})
 await assert.rejects(command('task.claim',{taskId:'b'}),{code:'ROUTER_DEPENDENCY_PENDING'})
 const first=(await command('router.settle',{...scope,operationId:'partial-unhandled',eventIds:[outcome.id,other.id]})).result
 assert.deepEqual(first.pendingTaskOutcomes,[{eventId:outcome.id,taskId:'a',reason:'ROUTER_TASK_LIFECYCLE_DISPOSITION_REQUIRED'}])
 assert.deepEqual((await query('router.batch-events',{conversationId,eventIds:[outcome.id,other.id]})).map(row=>row.state),['pending','consumed'])
 await f.reopen()
 const current=await query('task.get',{taskId:'a'})
 const nextStep={action:'Read the second input when its owner shares it',owner:'Router',expectedAt:new Date(Date.now()+60000).toISOString(),estimated:true,waitKind:'reply',waitingFor:'Second input with matching reference'}
 await command('router.external-progress.follow-up',{...scope,taskId:'a',taskVersion:[current.requirementRevision,current.controlRevision,current.contextRevision??0],nextStep})
 await command('router.settle',{...scope,operationId:'partial-tracked',eventIds:[outcome.id]})
 const [settled]=await query('router.batch-events',{conversationId,eventIds:[outcome.id]})
 assert.equal(settled.state,'consumed')
 assert.equal(settled.workDisposition.kind,'following-up')
 assert.equal(settled.workDisposition.expectedAt,nextStep.expectedAt)
 assert.equal((await query('task.get',{taskId:'a'})).completion.goalDeliveredAt,undefined)
 assert.deepEqual(await query('notification.list'),[])
})

test('a delegated assessment cannot settle an unchanged incomplete goal without a plan',async t=>{
 const f=await fixture(t,{channel:'im'}),{command,query,conversationId,generation}=f,scope={conversationId,generation}
 await f.plan({dependencies:[]})
 const {event}=await f.complete('a',{result:{action:'blocked',workConclusion:'not-achieved',summary:'Only the first half is verified',evidence:['proof:a'],limitations:[]}})
 const original=(await query('router.inbox',{conversationId})).find(row=>row.taskEventId===event.id)
 const {result:{reviewEventId}}=await command('router.assessment.request',{...scope,eventId:original.id})
 const first=(await command('router.settle',{...scope,operationId:'assessment-unhandled',eventIds:[reviewEventId]})).result
 assert.equal(first.pendingTaskOutcomes?.[0]?.eventId,reviewEventId)
 const [before,review]=await query('router.batch-events',{conversationId,eventIds:[original.id,reviewEventId]})
 assert.equal(before.state,'consumed')
 assert.equal(review.state,'pending')
 const current=await query('task.get',{taskId:'a'})
 await command('router.external-progress.follow-up',{...scope,taskId:'a',taskVersion:[current.requirementRevision,current.controlRevision,current.contextRevision??0],nextStep:{
   action:'Check whether the missing sample is now available',owner:'Router',expectedAt:new Date(Date.now()+60000).toISOString(),estimated:true}})
 await command('router.settle',{...scope,operationId:'assessment-now-tracked',eventIds:[reviewEventId]})
 assert.equal((await query('router.batch-events',{conversationId,eventIds:[reviewEventId]}))[0].workDisposition.kind,'following-up')
})

test('B cancellation notifies Router without unlocking or closing A; independent A can be rearranged',async t=>{
 const f=await fixture(t,{channel:'im'}),{command,query,conversationId,generation,sourceId}=f,scope={conversationId,generation}
 await f.plan()
 const first=await query('task.get',{taskId:'a'})
 await command('task.control',{taskId:'a',expectedControlRevision:first.controlRevision,control:'cancelled',reason:'Requester stopped prerequisite'})
 const change=(await query('router.inbox',{conversationId})).find(row=>row.dependencyChange)
 assert.equal(change.dependencyChange.reason,'cancelled')
 assert.equal(change.dependencyChange.affected[0].taskId,'b')
 assert.equal((await query('task.get',{taskId:'b'})).status,'active')
 await assert.rejects(command('task.claim',{taskId:'b'}),{code:'ROUTER_DEPENDENCY_PENDING'})
 await command('router.task-action',{...scope,sourceId,messageVersion:1,operationId:'continue-independent-part',kind:'task.arrange',
   action:{taskId:'b',expectedRequirementRevision:1,expectedControlRevision:1,expectedArrangementRevision:1,dependencies:[]}})
 const {result:{binding}}=await command('task.claim',{taskId:'b'})
 assert.equal(binding.taskId,'b')
})

test('dependency reminder survives restart and precise prerequisite review dispatches only once',async t=>{
 const f=await fixture(t,{channel:'im'}),{command,query,conversationId,generation}=f,scope={conversationId,generation}
 const now=Date.now(),expectedAt=new Date(now).toISOString(),deliveryAt=new Date(now+7200000).toISOString()
 const nextStep={action:'Verify the exact prerequisite result before continuing',owner:'Router',expectedAt,estimated:false,waitKind:'external-progress',waitingFor:'Verification evidence is complete and accepted'}
 await f.plan({tasks:[{taskId:'a',request:'Verify A'},{taskId:'b',request:'Produce B after verification',deliveryAt,nextStep}]})
 await command('router.self-check.tick',{now})
 const reminder=(await query('router.inbox',{conversationId})).find(row=>row.selfCheck?.taskReminder?.expectedAt===expectedAt)
 assert.ok(reminder)
 const sibling=(await query('router.inbox',{conversationId})).find(row=>row.kind==='source.message')
 assert.ok(sibling)
 const due={...scope,operationId:'premature-reminder',eventIds:[reminder.id,sibling.id],followUpDecisions:[{eventId:reminder.id,decision:'waiting',reason:'The prerequisite is not ready'}]}
 const partial=(await command('router.settle',due)).result
 assert.deepEqual(partial.pendingTaskOutcomes,[{eventId:reminder.id,taskId:'b',reason:'ROUTER_DEPENDENCY_FOLLOW_UP_REQUIRED'}])
 assert.deepEqual((await query('router.batch-events',{conversationId,eventIds:[reminder.id,sibling.id]})).map(x=>x.state),['pending','consumed'])
 await f.reopen()
 const nextAt=new Date(now+60000).toISOString()
 await command('router.external-progress.follow-up',{...scope,taskId:'b',taskVersion:[1,1,0],nextStep:{...nextStep,expectedAt:nextAt}})
 await command('router.settle',{...scope,operationId:'next-check-recorded',eventIds:[reminder.id]})
 const timing=await query('router.external-progress.timing',{conversationId,taskId:'b'})
 assert.equal(timing.deliveryAt,deliveryAt)
 assert.equal(timing.nextStep.expectedAt,nextAt)
 const {event}=await f.complete('a',{result:{action:'complete',workConclusion:'achieved',summary:'Exact accepted verification',evidence:['proof:a'],limitations:[]}})
 const completed=(await query('router.inbox',{conversationId})).find(row=>row.taskEventId===event.id)
 await command('router.settle',{...scope,operationId:'prerequisite-finished',eventIds:[completed.id]})
 await command('router.self-check.tick',{now:now+60000})
 const review=(await query('router.inbox',{conversationId})).find(row=>row.kind==='router.dependency-recheck'&&row.taskId==='b')
 assert.ok(review,'an exact completion left unassessed by its original round produces a dedicated Router receipt')
 await f.reopen()
 const decision=await f.evaluation({recheckEventId:review.id})
 await command('router.evaluate',decision)
 await assert.rejects(command('router.evaluate',{...decision,operationId:'repeat-evaluation'}),{code:'ROUTER_DEPENDENCY_RECHECK_STALE'})
 const {result:{wakeIds,binding}}=await command('task.claim',{taskId:'b'})
 assert.equal(wakeIds.filter(id=>id.startsWith('wake:dependency:')).length,1)
 await assert.rejects(command('task.claim',{taskId:'b'}))
 assert.equal(binding.taskId,'b')
})

test('intake evidence is deduplicated, scope-bound and cannot authorize a source or a task',async t=>{
 const f=await fixture(t,{channel:'chat-room'})
 const args={conversationId:f.conversationId,scope:'1'.repeat(64),eventKey:'2'.repeat(64),nativeId:'fixture-evidence',
   occurredAt:'2026-12-07T02:38:10.000Z'}
 const text='uncertain'+String.fromCharCode(0)+' text'
 f.store.channelIngress.record({...args,payload:{actorVerified:true,text}})
 f.store.channelIngress.dispose(args.scope,args.eventKey,args.nativeId,'deferred')
 const inserted=(await f.command('router.intake-evidence.enqueue',args)).result
 const target={conversationId:f.conversationId,eventId:inserted.eventId}
 assert.deepEqual(await f.query('router.intake-evidence.read',target),{untrustedText:'uncertain  text',truncated:false})
 assert.equal(await f.query('router.intake-evidence.read',{...target,conversationId:'another'}),null)
 const settle={conversationId:f.conversationId,generation:f.generation,eventIds:[inserted.eventId],operationId:'evidence-only'}
 await assert.rejects(f.command('router.settle',settle),{code:'ROUTER_INTAKE_EVIDENCE_SCOPE'})
 await f.command('router.settle',{...settle,intakeEvidenceOnly:true})
 await f.reopen()
 assert.equal(await f.query('router.intake-evidence.read',target),null)
 const events=await f.query('router.batch-events',{conversationId:f.conversationId,eventIds:[inserted.eventId]})
 assert.equal(events[0].intakeDisposition,'seen-as-evidence')
 assert.equal(events[0].source,undefined)
 assert.equal((await f.command('router.intake-evidence.enqueue',args)).result.status,'consumed')
 assert.deepEqual(await f.query('task.list'),[])
 assert.deepEqual(await f.query('notification.list'),[])
})

test('intake evidence settlement is unavailable after a stale receipt or stronger quote projection',async t=>{
 const f=await fixture(t,{channel:'chat-room'})
 const base={conversationId:f.conversationId,scope:'5'.repeat(64),occurredAt:'2026-12-07T02:38:10.000Z'}
 for(const [position,kind] of ['stale','quote'].entries()){
  const args={...base,eventKey:String(position+6).repeat(64),nativeId:'fixture-'+kind}
  f.store.channelIngress.record({...args,payload:{actorVerified:true,text:'Typed read-only candidate'}})
  f.store.channelIngress.dispose(args.scope,args.eventKey,args.nativeId,'deferred')
  const {eventId}=(await f.command('router.intake-evidence.enqueue',args)).result
  const target={conversationId:f.conversationId,eventId}
  assert.ok(await f.query('router.intake-evidence.read',target))
  if(kind==='stale')f.store.channelIngress.dispose(args.scope,args.eventKey,args.nativeId,'settled')
  else f.store.channelIngress.record({...args,eventKey:'f'.repeat(64),payload:{actorVerified:true,text:'Exact provider source',
    quote:{messageId:'parent-original',text:'must not be admitted'}}})
  assert.equal(f.store.channelIngress.readDeferred(args.scope,args.eventKey,args.nativeId),undefined)
  assert.equal(await f.query('router.intake-evidence.read',target),null)
  await f.command('router.settle',{conversationId:f.conversationId,generation:f.generation,eventIds:[eventId],
    intakeEvidenceOnly:true,operationId:'evidence-'+kind})
  const [event]=await f.query('router.batch-events',{conversationId:f.conversationId,eventIds:[eventId]})
  assert.equal(event.intakeDisposition,'unavailable')
  assert.equal(event.state,'consumed')
 }
})

test('exact due plan dispositions do not get inferred from bare settlement or another task',async t=>{
 const f=await fixture(t,{channel:'chat-room'})
 await f.plan({dependencies:[]})
 await f.complete('a');await f.complete('b')
 const now=Date.now(),due=now+120000
 for(const taskId of ['a','b']){
  const task=await f.query('task.get',{taskId})
  await f.command('router.external-progress.follow-up',{conversationId:f.conversationId,taskId,
   taskVersion:[task.requirementRevision,task.controlRevision,task.contextRevision??0],
   nextStep:{action:'Check the versioned artifact',owner:'Reviewer',expectedAt:new Date(due).toISOString(),estimated:false,waitKind:'scheduled'}})
 }
 await f.command('router.self-check.tick',{now})
 await f.command('router.self-check.tick',{now:due})
 const inbox=await f.query('router.inbox',{conversationId:f.conversationId})
 const a=inbox.find(row=>row.selfCheck?.taskReminder&&row.taskId==='a'),b=inbox.find(row=>row.selfCheck?.taskReminder&&row.taskId==='b')
 assert.ok(a?.selfCheck.followUpPlanId&&b?.selfCheck.followUpPlanId)
 const settle=(operationId,eventIds,followUpDecisions)=>f.command('router.settle',{conversationId:f.conversationId,
  generation:f.generation,operationId,eventIds,...followUpDecisions?{followUpDecisions}:{}})
 const waiting=eventId=>({eventId,decision:'waiting',reason:'The required artifact is not yet present after the exact read.'})
 await assert.rejects(settle('bare',[a.id]),/ROUTER_FOLLOW_UP_DISPOSITION_REQUIRED/)
 const currentPlan=await f.query('router.external-progress.timing',{conversationId:f.conversationId,taskId:'a'})
 const currentTask=await f.query('task.get',{taskId:'a'})
 const timingChange={conversationId:f.conversationId,taskId:'a',taskVersion:[currentTask.requirementRevision,currentTask.controlRevision,currentTask.contextRevision??0]}
 await f.command('router.external-progress.follow-up',{...timingChange,nextStep:currentPlan.nextStep,deliveryAt:new Date(due+3600000).toISOString()})
 await assert.rejects(settle('delivery-only',[a.id]),/ROUTER_FOLLOW_UP_DISPOSITION_REQUIRED/)
 await f.command('router.external-progress.follow-up',{...timingChange,nextStep:{...currentPlan.nextStep,expectedAt:new Date(due+3600000).toISOString()}})
 await assert.rejects(settle('delay-only',[a.id]),/ROUTER_FOLLOW_UP_DISPOSITION_REQUIRED/)

 await assert.rejects(settle('foreign',[a.id],[waiting(b.id)]),/ROUTER_FOLLOW_UP_DISPOSITION_INVALID/)
 await assert.rejects(settle('duplicate',[a.id],[waiting(a.id),waiting(a.id)]),/ROUTER_FOLLOW_UP_DISPOSITION_INVALID/)
 await assert.rejects(settle('mixed',[a.id,b.id],[waiting(b.id)]),/ROUTER_FOLLOW_UP_DISPOSITION_REQUIRED/)
 await settle('separate',[b.id],[waiting(b.id)])
 const [stillOpen,done]=await f.query('router.batch-events',{conversationId:f.conversationId,eventIds:[a.id,b.id]})
 assert.equal(stillOpen.state,'pending')
 assert.deepEqual(done.followUpDisposition,{decision:'waiting',reason:waiting(b.id).reason})
 await assert.rejects(settle('old-decision',[b.id],[{...waiting(b.id),decision:'unresolved'}]),/ROUTER_FOLLOW_UP_DISPOSITION_STALE/)
 const watches=[]
 for(const taskId of ['a','b']){
  const task=await f.query('task.get',{taskId})
  const {result:{watch}}=await f.command('router.external-progress.put',{conversationId:f.conversationId,taskId,
   taskVersion:[task.requirementRevision,task.controlRevision,task.contextRevision??0],reader:'fixture-reader',
   key:'acceptance-sample',target:'shared-fixture-target',waitingFor:'The actual acceptance result',nextAt:new Date(due).toISOString(),
   expectedRevision:0})
  watches.push(watch.id)
 }
 const claim={conversationId:f.conversationId,roundId:a.id,now:new Date(due).toISOString(),
  nextAt:new Date(due+3600000).toISOString(),retryAt:new Date(due+120000).toISOString(),notifyFailureAfter:1}
 const {result:{flights}}=await f.command('router.external-progress.claim',{...claim,watchIds:[watches[0]]})
 assert.equal(flights.length,1)
 const [flight]=flights
 await f.command('router.external-progress.finish',{flightId:flight.id,now:claim.now,status:'complete',
  cursor:'release-v2',evidence:'The exact fixture upstream advanced to release v2.'})
 const {result:{notifications:[observation]}}=await f.command('router.external-progress.drain',{flightId:flight.id,now:claim.now})
 assert.ok(observation)
 const {result:shared}=await f.command('router.external-progress.claim',{...claim,watchIds:[watches[1]]})
 assert.equal(shared.flights.length,0,'the next page reuses the now completed physical read')
 const [generic]=shared.notifications
 const [unbound,bound]=await f.query('router.batch-events',{conversationId:f.conversationId,eventIds:[generic.eventId,observation.eventId]})
 assert.notEqual(unbound.selfCheck.round,a.id)
 assert.equal(unbound.externalProgress.followUpDispositionRequired,undefined)
 await settle('generic-other-watch',[unbound.id])
 assert.equal(bound.selfCheck.round,a.id)
 assert.equal(bound.externalProgress.followUpDispositionRequired,true)
 await assert.rejects(settle('real-watch-bare',[bound.id]),/ROUTER_FOLLOW_UP_DISPOSITION_REQUIRED/)
 const externalId='synthetic-ordinary-external-result'
 const db=new DatabaseSync(f.dbPath)
 try{
  db.prepare('INSERT INTO dynamic_router_inbox(id,body) VALUES (?,?)').run(externalId,JSON.stringify({
   id:externalId,eventId:externalId,conversationId:f.conversationId,state:'pending',kind:'router.external-progress.completed',
   createdAt:new Date(due).toISOString(),selfCheck:{round:a.id},externalProgress:{observations:['a','b'].map(taskId=>({taskId,watchId:'unavailable-fixture-watch-'+taskId,status:'changed'}))}}))
  // A real continuation receipt for the companion observation is not evidence for the due parent.
  const foreignReceipt='router-follow-up-action:'+createHash('sha256').update(JSON.stringify([externalId,'b'])).digest('hex')
  db.prepare('INSERT INTO dynamic_router_actions(id,body) VALUES (?,?)').run(foreignReceipt,JSON.stringify({
   id:foreignReceipt,taskId:'b',eventId:externalId,wakeId:'companion-wake',operationId:'companion-continued'}))
 }finally{db.close()}
 await assert.rejects(settle('external-bare',[externalId]),/ROUTER_FOLLOW_UP_DISPOSITION_REQUIRED/)
 await settle('external-reconciled',[externalId],[{eventId:externalId,decision:'unresolved',reason:'External update is not the expected delivery.'}])
 const [external]=await f.query('router.batch-events',{conversationId:f.conversationId,eventIds:[externalId]})
 assert.equal(external.followUpDisposition.decision,'unresolved')
 assert.equal((await f.query('router.external-progress.timing',{conversationId:f.conversationId,taskId:'a'})).nextStep.owner,'Reviewer')
 await f.command('router.self-check.tick',{now:due+60000})
 assert.equal((await f.query('router.inbox',{conversationId:f.conversationId})).filter(row=>row.selfCheck?.taskReminder&&row.taskId==='a').length,1)
 assert.equal((await f.query('router.inbox',{conversationId:f.conversationId})).filter(row=>row.selfCheck?.taskReminder&&row.taskId==='b').length,0)
 // The exact provider callback is admitted to the existing continuation tool.
 const continuation={conversationId:f.conversationId,generation:f.generation,taskId:'a',eventId:bound.id,watchId:watches[0],
  operationId:'continue-exact-a-before-router-restart',kind:'reopen',sameGoal:true,
  expectedRequirementRevision:currentTask.requirementRevision,expectedControlRevision:currentTask.controlRevision,
  expectedContextRevision:currentTask.contextRevision??0,continuation:'Verify release v2 in the original Work.'}
 const accepted=await f.command('router.self-check.continue',continuation)
 assert.equal(accepted.result.task.taskId,'a')
 const versionAfter=(await f.query('task.get',{taskId:'a'})).requirementRevision
 assert.ok(versionAfter>currentTask.requirementRevision)
 await f.reopen()
 await settle('consume-exact-reopened',[bound.id])
 await f.command('router.self-check.continue',continuation)
 await settle('repeat-settle-exact',[bound.id])
 const [observed]=await f.query('router.batch-events',{conversationId:f.conversationId,eventIds:[bound.id]})
 assert.equal(observed.state,'consumed')
 assert.equal(observed.followUpDisposition.decision,'plan-no-longer-current')
 const currentAfterReplay=await f.query('task.get',{taskId:'a'})
 assert.equal(currentAfterReplay.requirementRevision,versionAfter)
 assert.equal(currentAfterReplay.runSequence,accepted.result.task.runSequence)
})

test('continuation evidence separates existing receipts, a queued wake, a current claim and a paused stale result',async t=>{
 const f=await fixture(t,{channel:'chat-room'})
 await f.plan({dependencies:[]})
 const taskId='a'
 await f.complete(taskId)
 const action=async operationId=>{
  const task=await f.query('task.get',{taskId})
  const receipt=await f.command('router.task-action',{
   conversationId:f.conversationId,generation:f.generation,
   kind:'task.reopen',sameGoal:true,operationId,
   action:{taskId,expectedRequirementRevision:task.requirementRevision,expectedControlRevision:task.controlRevision},
  })
  return routerTaskReceipt(observeContinuationClaim(receipt,task),{continuation:true})
 }
 const first=await action('accept-real-continuation')
 assert.equal(first.dispatchEligible,false,'this internal flag is not the start or acceptance signal')
 assert.equal(first.result.continuationEvidence.receipt,'recorded')
 assert.equal(first.result.continuationEvidence.recordedWakeId,undefined,'the reopen receipt does not carry a wake ID; do not invent it')
 assert.equal(first.result.continuationEvidence.taskClaimBeforeAction,undefined)
 const queued=await f.query('wake.list',{taskId})
 const pending=queued.filter(wake=>wake.state==='pending'&&wake.kind==='task.reopen')
 assert.equal(pending.length,1,'the accepted reopen is durably queued but not claimed')
 const claim=(await f.command('task.claim',{taskId})).result
 assert.equal(claim.wakeIds.includes(pending[0].id),true)
 const retry=await action('reconsider-same-continuation')
 assert.equal(retry.result.continuationEvidence.receipt,'existing')
 assert.equal(retry.result.task.leaseEpoch,first.result.task.leaseEpoch,'the old receipt snapshot remains historical')
 assert.equal(retry.result.continuationEvidence.taskClaimBeforeAction.leaseEpoch,claim.binding.leaseEpoch)
 assert.equal(retry.result.continuationEvidence.taskClaimBeforeAction.controlRevision,claim.binding.controlRevision)
 assert.deepEqual((await f.query('wake.list',{taskId})).map(w=>w.id),queued.map(w=>w.id),'old receipt did not enqueue another wake')
 await f.command('task.control',{taskId,control:'paused',expectedControlRevision:claim.binding.controlRevision,reason:'Pause original verification'})
 await assert.rejects(f.command('task.complete',{binding:claim.binding,summary:'late stale result',result:{evidence:['old'],limitations:[]}}),{code:'DYNAMIC_TASK_REVISION_STALE'})
 const paused=await f.query('task.get',{taskId})
 assert.equal(paused.control,'paused')
 assert.equal(paused.runSequence,claim.task.runSequence)
 assert.equal(paused.completion?.goalDeliveredAt,undefined)
 assert.ok(!(await f.query('task.events')).events.some(event=>event.summary==='late stale result'))
})
test('dependency completion readback preserves canonical references without accepting lookalikes or artifacts',async t=>{
  const f=await fixture(t);await f.plan()
  const refs=['Full original sentence: two available source rows were checked.', 'proof:exact', 'work/note.md', 'proof:id']
  const artifacts=['work/delivery.md']
  const {event}=await f.complete('a',{result:{evidence:[refs[0],{ref:refs[1],path:'work/noncanonical.md',id:'shadow-id'},
    {path:refs[2],id:'shadow-path-id'},{id:refs[3]}],artifacts}})
  const dependencies=taskId=>f.query('router.dependencies',{conversationId:f.conversationId,taskId,includeCompletionEvidence:true})
  const prior=await dependencies('a')
  assert.deepEqual(prior.dependencyCompletion,{completionEventId:event.id,prerequisiteRequirementRevision:1,evidenceRefs:refs})
  assert.equal((await dependencies('b')).dependencyCompletion,undefined)
  assert.deepEqual(await f.query('router.dependencies',{conversationId:'other-room',taskId:'a',includeCompletionEvidence:true}),{dependencies:[]})
  const evaluation=await f.evaluation()
  for(const [i,evidence] of [[refs[0],artifacts[0]],['Two rows checked.'],['work/noncanonical.md'],['shadow-path-id'],[event.id]].entries()){
    await assert.rejects(f.command('router.evaluate',{...evaluation,operationId:'invalid-ref-'+i,evidence}),/ROUTER_EVIDENCE_REFERENCE_INVALID/)
  }
  await assert.rejects(f.command('router.evaluate',{...evaluation,operationId:'wrong-event',completionEventId:'router-event:not-a-completion',evidence:refs}),/ROUTER_EVALUATION_STALE/)
  assert.deepEqual(await f.query('router.evaluations',{taskId:'b'}),[])
  await assert.rejects(f.command('task.claim',{taskId:'b'}),/DEPENDENC/)
  const {completionEventId,prerequisiteRequirementRevision,evidenceRefs}=prior.dependencyCompletion
  await f.command('router.evaluate',{...evaluation,completionEventId,prerequisiteRequirementRevision,evidence:evidenceRefs})
  assert.equal((await f.command('task.claim',{taskId:'b'})).result.task.taskId,'b')
  assert.equal((await dependencies('a')).dependencyCompletion,undefined)
})

test('A completion is not dependency acceptance; evidence and the current Router decision release B once even when notification is unknown',async t=>{
  const f=await fixture(t);await f.plan()
  await assert.rejects(f.command('task.claim',{taskId:'b'}),/DEPENDENC/)
  const {event}=await f.complete('a',{notification:{destination:f.conversationId,text:'A verified'}})
  assert.equal(event.kind,'task.completed')
  await assert.rejects(f.command('task.claim',{taskId:'b'}),/DEPENDENC/)
  const notice=(await f.query('notification.list'))[0]
  await f.command('notification.start',{notificationId:notice.id})
  await f.reopen()
  assert.equal((await f.query('notification.get',{notificationId:notice.id})).state,'unknown')
  assert.ok((await f.query('router.inbox',{conversationId:f.conversationId})).some(row=>row.eventId===event.id),'completion reference survives restart independently of notification')
  const args=await f.evaluation()
  await f.command('router.evaluate',args)
  const wakes=await f.query('wake.list',{taskId:'b'})
  await f.command('router.evaluate',args)
  assert.deepEqual(await f.query('wake.list',{taskId:'b'}),wakes,'stable business operation survives different command IDs')
  const claim=(await f.command('task.claim',{taskId:'b'})).result
  assert.equal(claim.task.taskId,'b');assert.ok(claim.wakeIds.length>0)
})

test('a schedule action retry after restart returns the same receipt and keeps the task source and revision',async t=>{
  const f=await fixture(t,{channel:'chat-room'})
  await f.plan()
  const taskId='a',scheduleId='resume-fixture',scope={conversationId:f.conversationId,generation:f.generation}
  await f.command('router.schedule.bind',{...scope,scheduleId,taskId,sourceId:f.sourceId,messageVersion:1,actorId:'alice',operationId:'bind'})
  const claim=(await f.command('task.claim',{taskId})).result
  await f.command('task.wait',{binding:claim.binding,action:'wait',summary:'Wait for the next observation',evidence:[],limitations:[]})
  await f.command('wake.ack',{binding:claim.binding,wakeIds:claim.wakeIds})
  await f.command('task.drained',{binding:claim.binding})
  const prior=await f.query('task.get',{taskId})
  const {result:{eventId}}=await f.command('router.schedule.enqueue',{scheduleId,occurrenceAt:new Date(Date.now()+1000).toISOString(),instruction:'Check again'})
  const args={...scope,eventId,taskId,kind:'resume',operationId:'resume',expectedRequirementRevision:prior.requirementRevision,expectedControlRevision:prior.controlRevision}
  await assert.rejects(f.command('router.schedule.continue',{...args,expectedControlRevision:prior.controlRevision+1}),/DYNAMIC_TASK_REVISION_STALE/)
  const first=await f.command('router.schedule.continue',args,'first-schedule-continuation-command')
  assert.deepEqual(routerTaskReceipt(first,{continuation:true}).result.continuationEvidence,
    {receipt:'recorded',recordedWakeId:first.result.wakeId})
  const wakesBeforeRestart=await f.query('wake.list',{taskId})
  await f.reopen()
  const retry=await f.command('router.schedule.continue',args)
  assert.equal(retry.result.wakeId,first.result.wakeId)
  assert.equal(retry.replayed,false,'outer command identity changed independently of the Router operation')
  assert.deepEqual(routerTaskReceipt(retry,{continuation:true}).result.continuationEvidence,
    {receipt:'recorded',recordedWakeId:first.result.wakeId},'without an explicit replay marker, do not claim another start')
  assert.deepEqual(await f.query('wake.list',{taskId}),wakesBeforeRestart)
  const exact=await f.command('router.schedule.continue',args,'first-schedule-continuation-command')
  assert.equal(exact.replayed,true)
  assert.deepEqual(routerTaskReceipt(exact,{continuation:true}).result.continuationEvidence,
    {receipt:'existing',recordedWakeId:first.result.wakeId})
  const newIdRetry=await f.command('router.schedule.continue',{...args,operationId:'different-operation-id'})
  assert.equal(newIdRetry.result.status,'already-continued')
  assert.equal(newIdRetry.result.wakeId,first.result.wakeId)
  await assert.rejects(f.command('router.schedule.continue',{...args,expectedControlRevision:prior.controlRevision+1}),/ROUTER_OPERATION_CONFLICT/)
  const observed=await f.query('router.schedule-tasks',{...scope,eventId})
  assert.equal(observed.continuations.count,1,'a retry does not count as a new Router decision')
  assert.equal(observed.continuations.lastAccepted.kind,'resume')
  const next=(await f.command('task.claim',{taskId})).result
  assert.deepEqual(next.wakeIds,[first.result.wakeId])
  assert.equal(next.task.sessionId,prior.sessionId)
  assert.deepEqual(next.task.sourceRefs,prior.sourceRefs)
  assert.equal(next.task.controlRevision,prior.controlRevision)
  assert.equal(next.task.requirementRevision,prior.requirementRevision)
  assert.equal(next.task.leaseEpoch,prior.leaseEpoch+1)
})

for(const ordinaryNext of [false,true])test('a same-goal continuation has one durable wake per evidence and step, across schedule and normal Router actions: '+(ordinaryNext?'ordinary next step':'scheduled next step'),async t=>{
  const f=await fixture(t,{channel:'chat-room'})
  await f.plan({dependencies:[]})
  const taskId='a',scheduleId='review-fixture',scope={conversationId:f.conversationId,generation:f.generation}
  await f.command('router.schedule.bind',{...scope,scheduleId,taskId,sourceId:f.sourceId,messageVersion:1,actorId:'alice',operationId:'bind'})
  const {result:{eventId}}=await f.command('router.schedule.enqueue',{scheduleId,occurrenceAt:new Date(Date.now()+1000).toISOString(),instruction:'Check verified material'})
  await f.complete(taskId)
  const version=async()=>{
    const task=await f.query('task.get',{taskId})
    return {expectedRequirementRevision:task.requirementRevision,expectedControlRevision:task.controlRevision}
  }
  const timed=async (operationId,fields={})=>f.command('router.schedule.continue',{...scope,eventId,taskId,kind:'reopen',sameGoal:true,operationId,...await version(),...fields})
  const ordinary=async (operationId,fields={})=>f.command('router.task-action',{...scope,kind:'task.reopen',sameGoal:true,operationId,
    action:{taskId,...await version()},...fields})
  const wakes=()=>f.query('wake.list',{taskId})

  const first=await timed('first',{continuation:'Use material v2'})
  await f.complete(taskId)
  const before=await wakes()
  await f.reopen()
  for(const call of [timed,ordinary]){
    const {result,dispatchEligible}=await call(call.name+'-retry',{continuation:'Paraphrased handoff'})
    assert.equal(dispatchEligible,false,'a returned earlier run does not make current dispatch eligible')
    assert.equal(result.status,'already-continued')
    assert.equal(result.task.runSequence,first.result.task.runSequence)
    assert.deepEqual(await wakes(),before)
  }
  // Legacy call metadata is not a way to mint another dispatch.
  assert.equal((await timed('changed-label',{continuation:'Use material v2',continuationKey:'changed-by-model'})).result.status,'already-continued')
  const register=async (action,expectedAt)=>{
    const task=await f.query('task.get',{taskId})
    return f.command('router.external-progress.follow-up',{...scope,taskId,taskVersion:[task.requirementRevision,task.controlRevision,task.contextRevision??0],
      nextStep:{action,owner:'Router',expectedAt,estimated:true}})
  }
  await register('Run the independent acceptance test','2027-01-01T12:00:00Z')
  const advance=ordinaryNext?ordinary:timed
  const next=await advance('new-step',{continuation:'Run the independent acceptance test'})
  assert.notEqual(next.result.status,'already-continued','the verified distinct step does not reuse the old receipt')
  assert.notEqual(next.result.task.lastRouterContinuation.stepId,first.result.task.lastRouterContinuation.stepId)
  assert.equal(next.result.task.sessionId,first.result.task.sessionId)
  assert.equal(next.result.task.runSequence,first.result.task.runSequence+1)
  assert.equal((await f.query('router.schedule-tasks',{...scope,eventId})).continuations.count,ordinaryNext?1:2,'only the scheduled next action adds a schedule continuation')
  await f.complete(taskId)
  const follow=(await f.query('task.get',{taskId})).runSequence
  await register('Run  the independent acceptance test','2027-01-01T14:00:00Z')
  const replay=await ordinary('reopen-same-original-again')
  assert.equal(replay.result.status,'already-continued')
  assert.equal(replay.result.task.runSequence,follow)
  assert.equal((await f.query('task.get',{taskId})).runSequence,follow)
  await f.command('source.record-direct',{source:{sourceId:'new',groupId:scope.conversationId,messageId:'new-message',actorId:'alice',version:1,text:'New request to verify the replacement',channel:'chat-room'},conversation:{conversationId:scope.conversationId}})
  const fresh=await ordinary('reopen-new-user-request',{sourceId:'new',messageVersion:1})
  assert.equal(fresh.result.task.runSequence,follow+1)
})


for(const achieved of [true,false])test('a carried follow-up step distinguishes verified review progress from an unchanged result: '+achieved,async t=>{
 const f=await fixture(t,{channel:'im'}),{command,query,conversationId,generation,sourceId}=f
 const taskId='a',scope={conversationId,generation}
 await f.plan({dependencies:[]})
 const check=()=>query('task.get',{taskId})
 const outcome=async result=>{
  const {event}=await f.complete(taskId,{result})
  return (await query('router.inbox',{conversationId})).find(row=>row.taskEventId===event.id)
 }
 const incomplete={action:'blocked',workConclusion:'not-achieved',summary:'Historical compatibility is not confirmed',evidence:['preview before correction'],limitations:['Required validation absent']}
 const original=await outcome(incomplete)
 const c=await check()
 await command('router.external-progress.follow-up',{...scope,taskId,taskVersion:[c.requirementRevision,c.controlRevision,c.contextRevision??0],nextStep:{action:'Validate historical compatibility',owner:'Router',expectedAt:'2099-01-01T00:00:00Z',estimated:true}})
 const apply=async (row,operationId,text)=>{
  const v=await check()
  return command('router.task-action',{...scope,sourceId,messageVersion:1,inputSource:false,
   operationId,kind:'task.reopen',sameGoal:true,
   action:{taskId,expectedRequirementRevision:v.requirementRevision,expectedControlRevision:v.controlRevision},
   continuation:{eventId:row.id,text,expectedContextRevision:v.contextRevision??0}})
 }
 const first=(await apply(original,'first-review-return','Validate historical compatibility')).result.task
 const latest=await outcome(achieved?{action:'complete',workConclusion:'achieved',summary:'Historical compatibility is preserved',evidence:['Read back old references after saving'],limitations:['New-source isolation not yet implemented']}:incomplete)
 const wakes=()=>query('wake.list',{taskId})
 const before=await wakes()
 const next=await apply(latest,'finish-remaining-work','Finish the separate new-source isolation')
 if(achieved){
  assert.equal(next.result.task.runSequence,first.runSequence+1)
  assert.equal(next.result.task.sessionId,first.sessionId)
  assert.equal(next.result.task.metadata.routerOutcomeContinuation.eventId,latest.id)
  await f.reopen()
  await assert.rejects(apply(latest,'different-replay-id','Same request differently worded'),/ROUTER_OUTCOME_CONTINUATION_STALE/)
  assert.equal((await wakes()).length,before.length+1)
 }else{
  assert.equal(next.result.status,'already-continued')
  assert.deepEqual(await wakes(),before)
 }
})

for(const validated of [true,false])test('current task review accepts only receipt-bound standalone Web task inputs: '+validated,async t=>{
 const f=await fixture(t,{channel:'im'}),{command,query,conversationId,generation}=f
 const taskId='a',scope={conversationId,generation},groupId='task:'+taskId
 const router=await query('router.get',{conversationId})
 await command('router.shared.adopt',{conversationId,sessionId:'router-global-v1',expectedId:router.activeSessionId,expectedGeneration:generation,eventIds:[]})
 scope.generation=(await query('router.get',{conversationId})).generation
 await command('router.plan',{...scope,sourceId:f.sourceId,messageVersion:1,operationId:'make-work',tasks:[{taskId,request:'Verify A'}]})
 await initializeMemoryTaskWorkspace(f.store,join(f.root,'workspaces'),taskId)
 await f.complete(taskId)
 const before=await query('task.get',{taskId})
 assert.equal(before.groupId,null)
 const requestId='operator-input-fixture',actorId='operator',sessionId=before.sessionId,text='Verify the current result on the original assignment.'
 const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex')
 const sourceId='web-task-input:'+hash([actorId,taskId,requestId])
 const operationId='router-operation:'+hash([groupId,'task-input:'+hash([taskId,requestId])])
 const action={kind:'task.reopen',taskId,expectedRequirementRevision:before.requirementRevision,expectedControlRevision:before.controlRevision,text,webTaskInput:{sourceId,actorId,sessionId}}
 await command('source.record',{sourceId,groupId,messageId:sourceId,actorId,channel:'web',timestamp:'',text,
  requestIdentity:{kind:'task-input',request:{requestId,sessionId,text},action}})
 const {kind,webTaskInput,...fields}=action
 await command(kind,{...fields,operationId,sourceRefs:[...before.sourceRefs,sourceId],
  currentInput:{id:operationId,text,sourceId,messageVersion:1},...validated?{webTaskInput}:{}},operationId)
 await f.complete(taskId)
 const task=await query('task.get',{taskId})
 assert.ok(task.sourceRefs.includes(sourceId))
 const now=Date.now()
 await registerRoutineDue(f,[taskId],now)
 const check=(await query('router.inbox',{conversationId})).find(row=>row.id.startsWith('test-explicit-review:'))
 const {result:{lookup}}=await command('router.lookup.submit',{...scope,selfCheckEventId:check.id,taskIds:[taskId],operationId:'review'})
 const snap={taskId,status:task.status,requirementRevision:task.requirementRevision,controlRevision:task.controlRevision,
  leaseEpoch:task.leaseEpoch,runSequence:task.runSequence,contextRevision:task.contextRevision??0}
 const {result:{event}}=await command('router.lookup.complete',{conversationId,lookupId:lookup.id,status:'completed',summary:'Retained prior findings',limitations:[],snapshots:[snap]})
 const continuation={...scope,eventId:event.id,taskId,kind:'reopen',sameGoal:true,operationId:'continue-after-input',
  expectedRequirementRevision:snap.requirementRevision,expectedControlRevision:snap.controlRevision,expectedContextRevision:snap.contextRevision,
  continuation:'Proceed on the independently verifiable remaining step.'}
 if(validated){
  const {result}=await command('router.self-check.continue',continuation)
  assert.equal(result.task.sessionId,sessionId)
  assert.equal(result.task.runSequence,task.runSequence+1)
 }else{
  const wakes=await query('wake.list',{taskId})
  await assert.rejects(command('router.self-check.continue',continuation),/ROUTER_SELF_CHECK_CONTINUATION_SCOPE/)
  assert.deepEqual(await query('wake.list',{taskId}),wakes)
 }
})
for (const scheduleFirst of [true,false]) test('schedule and a changed external observation share one wake: '+(scheduleFirst?'schedule first':'external first'),async t=>{
  const f=await fixture(t,{channel:'chat-room'})
  await f.plan({dependencies:[]})
  const taskId='a',scheduleId='shared-evidence',scope={conversationId:f.conversationId,generation:f.generation}
  await f.command('router.schedule.bind',{...scope,scheduleId,taskId,sourceId:f.sourceId,messageVersion:1,actorId:'alice',operationId:'bind'})
  await f.complete(taskId)
  const now=Date.now(),at=offset=>new Date(now+offset).toISOString()
  const external=(action,args)=>f.command('router.external-progress.'+action,{...scope,...args})
  await external('follow-up',{taskId,taskVersion:[1,1,0],nextStep:{action:'Validate signed material',owner:'Router',expectedAt:at(0),estimated:true}})
  const {result:{watch}}=await external('put',{taskId,key:'review',taskVersion:[1,1,0],reader:'fixture-reader',target:'same-artifact',
    waitingFor:'Verified acceptance record',nextAt:at(0),expectedRevision:0})
  const [flight]=(await external('claim',{watchIds:[watch.id],now:at(0),nextAt:at(3600000),retryAt:at(10),notifyFailureAfter:2})).result.flights
  await external('finish',{flightId:flight.id,now:at(1),status:'complete',cursor:'record-v2',evidence:'The signed acceptance document was added'})
  await external('drain',{flightId:flight.id,now:at(2)})
  const observation=(await f.query('router.inbox',scope)).find(row=>row.externalProgress?.observations?.some(o=>o.watchId===watch.id))
  assert.ok(observation.externalProgress.observations[0].canContinue)
  const {result:{eventId}}=await f.command('router.schedule.enqueue',{scheduleId,occurrenceAt:at(1000),instruction:'Read current acceptance material'})
  const run=async (schedule,operationId,observationId=observation.id)=>{
    const task=await f.query('task.get',{taskId})
    return f.command(schedule?'router.schedule.continue':'router.self-check.continue',{...scope,taskId,kind:'reopen',sameGoal:true,
      expectedRequirementRevision:task.requirementRevision,expectedControlRevision:task.controlRevision,operationId,
      ...(schedule?{eventId}:{eventId:observationId,watchId:watch.id}),continuation:'Validate the signed material'})
  }
  const {result:first}=await run(scheduleFirst,'first')
  assert.equal(first.task.status,'active')
  await f.complete(taskId)
  await f.reopen()
  const before=await f.query('wake.list',{taskId})
  const {result:replay}=await run(!scheduleFirst,'other-path')
  assert.equal(replay.status,'already-continued')
  assert.equal(replay.task.runSequence,first.task.runSequence)
  assert.deepEqual(await f.query('wake.list',{taskId}),before)
  const current=await f.query('task.get',{taskId})
  await external('put',{taskId,key:'review',taskVersion:[current.requirementRevision,current.controlRevision,current.contextRevision??0],
    reader:'fixture-reader',target:'same-artifact',waitingFor:'Verified acceptance record',nextAt:at(5000),expectedRevision:watch.revision})
  const [newFlight]=(await external('claim',{watchIds:[watch.id],now:at(5000),nextAt:at(7200000),retryAt:at(5010),notifyFailureAfter:2})).result.flights
  await external('finish',{flightId:newFlight.id,now:at(5001),status:'complete',cursor:'record-v3',evidence:'The acceptance document has newly verified sign-off'})
  await external('drain',{flightId:newFlight.id,now:at(5002)})
  const newer=(await f.query('router.inbox',scope)).find(row=>row.externalProgress?.observations?.some(o=>o.readId===newFlight.id))
  const {result:advanced}=await run(false,'new-evidence',newer.id)
  assert.equal(advanced.task.runSequence,first.task.runSequence+1)
  await f.complete(taskId)
  assert.equal((await run(true,'new-evidence-other-path')).result.status,'already-continued')
  await external('remove',{watchId:watch.id,expectedRevision:watch.revision+1})
  const unchanged=await f.query('wake.list',{taskId})
  assert.equal((await run(true,'no-watch')).result.status,'already-continued')
  assert.deepEqual(await f.query('wake.list',{taskId}),unchanged)
  assert.equal((await f.query('notification.list')).length,0)
})

test('explicit stop rejects both already queued and later bound reminders without stopping an unrelated task',async t=>{
  const f=await fixture(t,{channel:'chat-room'})
  await f.plan()
  const scope={conversationId:f.conversationId,generation:f.generation}
  const at=n=>new Date(Date.now()+n).toISOString()
  const cancelId='a',otherId='b',scheduleId='after-stop-a',otherSchedule='independent-b'
  for(const [taskId,id] of [[cancelId,scheduleId],[otherId,otherSchedule]])
    await f.command('router.schedule.bind',{...scope,scheduleId:id,taskId,sourceId:f.sourceId,messageVersion:1,actorId:'alice',operationId:'bind:'+id})
  const {result:{eventId}}=await f.command('router.schedule.enqueue',{scheduleId,occurrenceAt:at(1000),instruction:'Check again'})
  const old=await f.query('task.get',{taskId:cancelId})
  await f.command('task.control',{taskId:cancelId,control:'cancelled',reason:'The user stopped this work',expectedControlRevision:old.controlRevision})
  const late=await f.command('router.schedule.enqueue',{scheduleId,occurrenceAt:at(2000),instruction:'Check again'})
  assert.deepEqual(late.result,{status:'not-authorized'})
  await assert.rejects(f.query('router.schedule-tasks',{...scope,eventId}),/ROUTER_SCHEDULE_GRANT_STALE/)
  const other=await f.command('router.schedule.enqueue',{scheduleId:otherSchedule,occurrenceAt:at(2000),instruction:'Check independent work'})
  assert.ok(other.result.eventId)
})

test('a bound reminder carries the latest task after Router revises its goal',async t=>{
  const f=await fixture(t,{channel:'chat-room'})
  await f.plan()
  const taskId='a',scheduleId='revised-reminder',scope={conversationId:f.conversationId,generation:f.generation}
  await f.command('router.schedule.bind',{...scope,scheduleId,taskId,sourceId:f.sourceId,messageVersion:1,actorId:'alice',operationId:'bind'})
  const task=await f.query('task.get',{taskId})
  const title='Check the current export'
  await f.command('task.revise',{taskId,title,objective:'Use the revised current requirements',expectedRequirementRevision:task.requirementRevision,expectedControlRevision:task.controlRevision})
  const occurrence=await f.command('router.schedule.enqueue',{scheduleId,occurrenceAt:new Date(Date.now()+1000).toISOString(),instruction:'Look at the work again'})
  assert.equal(occurrence.result.conversationId,f.conversationId)
  const result=await f.query('router.schedule-tasks',{...scope,eventId:occurrence.result.eventId})
  assert.deepEqual(result.tasks.map(({taskId,title,requirementRevision})=>[taskId,title,requirementRevision]),[[taskId,title,task.requirementRevision+1]])
})

test('schedule review follows the claimed execution, including a blocked result across restart',async t=>{
  const f=await fixture(t,{channel:'chat-room'})
  await f.plan()
  const taskId='a',scheduleId='blocked-reminder',scope={conversationId:f.conversationId,generation:f.generation}
  await f.command('router.schedule.bind',{...scope,scheduleId,taskId,sourceId:f.sourceId,messageVersion:1,actorId:'alice',operationId:'bind'})
  async function wait(claim,action,summary){
    await f.command('task.wait',{binding:claim.binding,action,summary,evidence:[],limitations:[],resultSource:'pi-task-result'})
    await f.command('wake.ack',{binding:claim.binding,wakeIds:claim.wakeIds})
    await f.command('task.drained',{binding:claim.binding})
  }
  await wait((await f.command('task.claim',{taskId})).result,'wait','Original attempt.')
  const prior=await f.query('task.get',{taskId})
  const instruction='Check external evidence before reporting.'
  const occurrenceAt=new Date(Date.now()+1000).toISOString()
  const {result:{eventId}}=await f.command('router.schedule.enqueue',{scheduleId,occurrenceAt,instruction})
  await f.command('router.schedule.continue',{...scope,eventId,taskId,kind:'resume',operationId:'resume',expectedRequirementRevision:prior.requirementRevision,expectedControlRevision:prior.controlRevision})
  const scheduled=(await f.command('task.claim',{taskId})).result
  await wait(scheduled,'blocked','Scheduled attempt cannot continue yet.')
  await f.reopen()
  const ordered=async()=>(await f.query('router.inbox',{conversationId:f.conversationId})).filter(row=>row.kind==='task.blocked'&&row.taskId===taskId)
  const [result]=await ordered()
  assert.deepEqual(result.schedule,{scheduleId,occurrenceAt,instruction,targetTaskId:taskId})
  const current=await f.query('task.get',{taskId})
  await f.command('task.control',{taskId,control:'active',expectedControlRevision:current.controlRevision})
  await wait((await f.command('task.claim',{taskId})).result,'blocked','An independent later attempt.')
  const ordinary=(await ordered()).find(row=>row.id!==result.id)
  assert.ok(ordinary);assert.equal(ordinary.schedule,undefined)
  assert.deepEqual((await ordered()).find(row=>row.id===result.id).schedule,result.schedule)
})

test('a late dependency receives the original silent completion exactly once',async t=>{
  const f=await fixture(t,{channel:'chat-room'}),scope={conversationId:f.conversationId,generation:f.generation,sourceId:f.sourceId,messageVersion:1,taskId:'b'}
  const work=(taskId,reportsFinal)=>({taskId,request:`Check ${taskId}`,workRole:'general',reportsFinal})
  await f.plan({tasks:[work('a',false),work('reporter',true)],dependencies:[]})
  const {event}=await f.complete()
  const originalReceipt=(await f.query('router.inbox',{conversationId:f.conversationId})).find(row=>row.taskEventId===event.id)
  assert.equal(originalReceipt.suppressChannelOutcome,true)
  await f.command('router.settle',{conversationId:f.conversationId,generation:f.generation,operationId:'review-prerequisite-result',eventIds:[originalReceipt.id]})
  const inbox=()=>f.query('router.inbox',{conversationId:f.conversationId})
  assert.ok(!(await inbox()).some(row=>row.taskEventId===event.id))
  const plan={operationId:'later',tasks:[{taskId:'b',request:'Use the checked evidence'}],dependencies:[{taskId:'b',prerequisiteTaskId:'a',condition:'Use the recorded proof'}]}
  await f.plan(plan)
  const [review]= (await inbox()).filter(row=>row.kind==='router.dependency-recheck')
  assert.ok(review,'a silent completion already reviewed before the dependency existed still needs an evaluation')
  assert.equal(review.dependencyRecheck.completionEventId,event.id)
  assert.equal(review.dependencyRecheck.condition,'Use the recorded proof')
  assert.equal((await f.query('router.evaluations',{taskId:'b'})).length,0)
  await assert.rejects(f.command('task.claim',{taskId:'b'}),/DEPENDENC/)
  await f.reopen();await f.plan(plan)
  assert.deepEqual((await inbox()).filter(row=>row.kind==='router.dependency-recheck').map(row=>row.id),[review.id])
  const settle={...scope,operationId:'settle:'+review.id,recheckEventId:review.id,eventIds:[review.id]}
  await assert.rejects(f.command('router.settle',settle),/DECISION_REQUIRED/)
  await f.command('router.evaluate',await f.evaluation({recheckEventId:review.id,decision:'wait',evidence:[]}))
  await f.command('router.settle',settle)
  assert.equal((await f.query('router.evaluations',{taskId:'b'}))[0].decision,'wait')
  await assert.rejects(f.command('task.claim',{taskId:'b'}),/DEPENDENC/)
  assert.equal((await f.query('notification.list')).length,0)
})

test('late dependency pairs two independently authorized owners without widening Router scope',async t=>{
  const f=await fixture(t,{channel:'chat-room'})
  const work=(taskId,reportsFinal)=>({taskId,request:'Work '+taskId,workRole:'general',reportsFinal})
  await f.plan({tasks:[work('a',false),work('reporter',true)],dependencies:[]})
  const {event}=await f.complete()
  const originalReceipt=(await f.query('router.inbox',{conversationId:f.conversationId})).find(row=>row.taskEventId===event.id)
  assert.equal(originalReceipt.suppressChannelOutcome,true)
  await f.command('router.settle',{conversationId:f.conversationId,generation:f.generation,operationId:'review-prerequisite-result',eventIds:[originalReceipt.id]})
  const sourceId='source-b'
  await f.command('source.record-direct',{routeDirect:true,source:{sourceId,groupId:f.conversationId,messageId:'new-order',actorId:'bob',version:1,
    channel:'chat-room',text:'Use A when ready'},conversation:{conversationId:f.conversationId}})
  const scope={conversationId:f.conversationId,generation:f.generation,sourceId,messageVersion:1}
  const inbox=()=>f.query('router.inbox',{conversationId:f.conversationId})
  const dependencies=[{taskId:'b',prerequisiteTaskId:'a',condition:'Use specific evidence'}]
  await f.plan({sourceId,operationId:'late-bob',tasks:[{taskId:'b',request:'Use the verified result'}],dependencies})
  const [review]= (await inbox()).filter(row=>row.kind==='router.dependency-recheck')
  assert.equal(review.dependencyReviewState,'ready')
  assert.equal(review.dependencyRecheck.sourceId,sourceId)
  assert.equal(review.dependencyRecheck.completionEventId,event.id)
  assert.equal((await f.query('task.get',{taskId:'a'})).ownerActorId,'alice')
  assert.equal((await f.query('task.get',{taskId:'b'})).ownerActorId,'bob')
  const read=taskId=>f.query('router.dependency-recheck.task',{...scope,eventId:review.id,taskId})
  const prior=await read('a')
  assert.deepEqual(prior.task.completion.result.evidence,['proof:a'])
  assert.deepEqual(prior.dependencyCompletion,{completionEventId:event.id,prerequisiteRequirementRevision:1,evidenceRefs:['proof:a']})
  assert.equal((await read('b')).dependencyCompletion,undefined)
  await assert.rejects(read('reporter'),/ROUTER_DEPENDENCY_RECHECK_SCOPE/)
  await assert.rejects(f.query('router.dependency-recheck.task',{conversationId:'other-room',eventId:review.id,taskId:'a'}),/ROUTER_DEPENDENCY_RECHECK_SCOPE/)
  const evaluation=await f.evaluation({recheckEventId:review.id})
  await assert.rejects(f.command('router.evaluate',{...evaluation,operationId:'forged-proof',evidence:['proof:unrelated']}),/ROUTER_EVIDENCE_REFERENCE_INVALID/)
  await f.command('router.evaluate',evaluation)
  await f.command('router.settle',{...scope,operationId:'settle:'+review.id,recheckEventId:review.id,eventIds:[review.id]})
  assert.equal((await f.command('task.claim',{taskId:'b'})).result.task.taskId,'b')
  assert.equal((await f.query('notification.list')).length,0)

  // Reuse the same prerequisite for another downstream under Bob, then revoke Alice’s original authority.
  await f.plan({sourceId,operationId:'late-second',tasks:[{taskId:'c',request:'Recheck the original proof'}],dependencies:[{...dependencies[0],taskId:'c'}]})
  const [second]= (await inbox()).filter(row=>row.kind==='router.dependency-recheck')
  assert.equal(second.dependencyReviewState,'ready')
  await f.command('source.record-direct',{source:{sourceId:'alice-retracted',groupId:f.conversationId,messageId:'user-order',actorId:'alice',version:2,
    channel:'chat-room',text:'[Withdrawn]',retracted:true}})
  assert.equal((await inbox()).find(row=>row.id===second.id).dependencyReviewState,'stale')
  await assert.rejects(f.query('router.dependency-recheck.task',{...scope,eventId:second.id,taskId:'a'}),/ROUTER_DEPENDENCY_RECHECK_STALE/)
  await assert.rejects(f.command('task.claim',{taskId:'c'}),/DEPENDENC/)
})

test('late dependency settlement lookup uses its completion index after reopening existing storage',async t=>{
  const f=await fixture(t)
  const legacy=new DatabaseSync(f.dbPath)
  try{legacy.exec('DROP INDEX dynamic_dependency_late_completion')}finally{legacy.close()}
  await f.reopen()
  const db=new DatabaseSync(f.dbPath,{readOnly:true})
  try{
    const [plan]=db.prepare("EXPLAIN QUERY PLAN SELECT body FROM dynamic_dependencies WHERE json_extract(body,'$.lateCompletionEventId')=?").all('completion-event')
    assert.match(plan.detail,/SEARCH dynamic_dependencies USING INDEX dynamic_dependency_late_completion/)
  }finally{db.close()}
})

test('an in-flight ordinary completion owns the first evaluation until it settles',async t=>{
  const f=await fixture(t),scope={conversationId:f.conversationId,generation:f.generation,sourceId:f.sourceId,messageVersion:1}
  const inbox=()=>f.query('router.inbox',{conversationId:f.conversationId})
  await f.plan({tasks:[{taskId:'a',request:'Verify A'}],dependencies:[]})
  const {event}=await f.complete()
  const ordinary=(await inbox()).find(row=>row.taskEventId===event.id)
  assert.ok(ordinary)
  await f.plan({operationId:'late-plan',tasks:[{taskId:'b',request:'Use A'},{taskId:'c',request:'Use A independently'}],
    dependencies:['b','c'].map(taskId=>({taskId,prerequisiteTaskId:'a',condition:'Use proof'}))})
  assert.ok(!(await inbox()).some(row=>row.kind==='router.dependency-recheck'))
  await f.command('router.evaluate',await f.evaluation({decision:'wait',evidence:[]}))
  await f.command('router.settle',{...scope,operationId:'ordinary-settle',eventIds:[ordinary.id]})
  const reviews=(await inbox()).filter(row=>row.kind==='router.dependency-recheck')
  assert.deepEqual(reviews.map(row=>row.taskId),['c'],'only the late edge still missing a decision is queued')
  await f.command('router.task-action',{...scope,operationId:'arrange-c',kind:'task.arrange',action:{taskId:'c',expectedRequirementRevision:1,
    expectedControlRevision:1,expectedArrangementRevision:1,dependencies:[{prerequisiteTaskId:'a',condition:'Use the updated requirement'}]}})
  const current=(await inbox()).filter(row=>row.kind==='router.dependency-recheck')
  assert.deepEqual(current.map(row=>row.dependencyReviewState),['stale','ready'])
  assert.equal(current[0].dependencyRecheck.dependencyId,current[1].dependencyRecheck.dependencyId)
  const settle={...scope,operationId:'settle-stale',recheckEventId:reviews[0].id,eventIds:[reviews[0].id]}
  await assert.rejects(f.query('router.dependency-recheck.task',{...scope,eventId:reviews[0].id,taskId:'a'}),/STALE/)
  await f.command('router.settle',settle)
  assert.deepEqual((await inbox()).filter(row=>row.kind==='router.dependency-recheck').map(row=>row.id),[current[1].id])
  assert.equal((await f.query('router.evaluations',{taskId:'c'})).length,0)
  await assert.rejects(f.command('task.claim',{taskId:'c'}),/DEPENDENC/)
})

test('operator preview recovers a formerly missed evaluation without replaying a completion',async t=>{
  const f=await fixture(t,{channel:'chat-room'}),scope={conversationId:f.conversationId,generation:f.generation,sourceId:f.sourceId,messageVersion:1,taskId:'b'}
  const state=await f.query('router.get',scope)
  await f.command('router.shared.adopt',{conversationId:f.conversationId,sessionId:'router-global-v1',expectedId:state.activeSessionId,expectedGeneration:f.generation,eventIds:[]})
  const work=(taskId,reportsFinal)=>({taskId,request:`Check ${taskId}`,workRole:'general',reportsFinal})
  await f.plan({tasks:[work('a',false),work('reporter',true)],dependencies:[]})
  const {event}=await f.complete()
  const originalReceipt=(await f.query('router.inbox',{conversationId:f.conversationId})).find(row=>row.taskEventId===event.id)
  assert.equal(originalReceipt.suppressChannelOutcome,true)
  // Legacy silent completion had no Router receipt at all.
  const originalDb=new DatabaseSync(f.dbPath)
  try{originalDb.prepare('DELETE FROM dynamic_router_inbox WHERE id=?').run(originalReceipt.id)}finally{originalDb.close()}
  await f.plan({operationId:'late-plan',tasks:[{taskId:'b',request:'Use A'}],dependencies:[{taskId:'b',prerequisiteTaskId:'a',condition:'Use proof'}]})
  const inbox=()=>f.query('router.inbox',{conversationId:f.conversationId})
  const initial=await inbox(),arrival=initial.find(row=>row.sourceId===f.sourceId),review=initial.find(row=>row.kind==='router.dependency-recheck')
  await f.command('router.settle',{...scope,operationId:'arrival-settle',eventIds:[arrival.id]})
  // Emulate the pre-fix installation: the edge and original completed Work are durable, but the review was never created.
  const db=new DatabaseSync(f.dbPath)
  try{db.prepare('DELETE FROM dynamic_router_inbox WHERE id=?').run(review.id)}finally{db.close()}
  await f.reopen()
  const before=await inbox(),preview=await f.query('router.dependency-recheck.inspect',scope)
  assert.equal(preview.count,1)
  assert.deepEqual(await inbox(),before)
  await assert.rejects(f.command('router.dependency-recheck.enqueue',{...scope,digest:'0'.repeat(64)}),/STALE/)
  const queued=await f.command('router.dependency-recheck.enqueue',{...scope,digest:preview.digest})
  assert.deepEqual(queued.result.eventIds,[review.id])
  await assert.rejects(f.command('router.dependency-recheck.enqueue',{...scope,digest:preview.digest}),/EMPTY/)
  assert.ok(!(await inbox()).some(row=>row.taskEventId===event.id))
})


test('operator reviews the exact pinned pre-reopen receipt without accepting the replacement result',async t=>{
 const f=await fixture(t,{channel:'chat-room'})
 const scope={conversationId:f.conversationId,generation:f.generation,sourceId:f.sourceId,messageVersion:1,taskId:'b'}
 const router=await f.query('router.get',scope)
 await f.command('router.shared.adopt',{conversationId:f.conversationId,sessionId:'router-global-v1',expectedId:router.activeSessionId,expectedGeneration:f.generation,eventIds:[]})
 await f.plan({tasks:[{taskId:'a',request:'Prepare A',workRole:'general',reportsFinal:false},{taskId:'b',request:'Check A',workRole:'verification',reportsFinal:true}]})
 const materialPath=join(f.root,'tasks','a','work','sample.txt')
 const {event:original}=await f.complete('a',{result:{action:'complete',summary:'A ready',evidence:['proof:a'],artifacts:[materialPath],limitations:[]}})
 const pending=await f.query('router.inbox',{conversationId:f.conversationId})
 await f.command('router.settle',{...scope,operationId:'fixture-settle-initial',eventIds:pending.map(e=>e.id)})
 // Model the state left by a pre-#545 unrelated Web reopen. The current
 // reducer intentionally prevents causing this orphan again.
 const db=new DatabaseSync(f.dbPath)
 const frozen=db.prepare("SELECT id,body FROM dynamic_dependencies WHERE json_extract(body,'$.taskId')='b'").get()
 db.prepare('DELETE FROM dynamic_dependencies WHERE id=?').run(frozen.id)
 await f.command('task.reopen',{taskId:'a',expectedRequirementRevision:1,objective:'Prepare different C'})
 const {event:replacement}=await f.complete('a',{result:{action:'complete',summary:'C ready',evidence:['proof:c'],limitations:[]}})
 const prior=await f.query('task.get',{taskId:'a'})
 db.prepare('UPDATE dynamic_tasks SET body=? WHERE id=?').run(JSON.stringify({...prior,webTaskOutcome:{requirementRevision:2,controlRevision:prior.controlRevision},
   supplements:[{id:'legacy-web-input',requirementRevision:2,webTaskInput:{controlRevision:prior.controlRevision}}]}),'a')
 db.prepare('INSERT INTO dynamic_dependencies(id,body) VALUES (?,?)').run(frozen.id,frozen.body)
 db.close()
 await f.reopen()
 const preview=await f.query('router.dependency-recheck.inspect',scope)
 assert.equal(preview.count,1)
 const [reviewId]=(await f.command('router.dependency-recheck.enqueue',{...scope,digest:preview.digest})).result.eventIds
 const projected=await f.query('router.dependency-recheck.task',{conversationId:f.conversationId,eventId:reviewId,taskId:'a'})
 assert.equal(projected.dependencyCompletion.completionEventId,original.id)
 assert.deepEqual(projected.dependencyCompletion.evidenceRefs,['proof:a'])
 assert.doesNotMatch(JSON.stringify(projected),/proof:c|C ready/)
 const args=await f.evaluation({operationId:'plain-stale',completionEventId:original.id,prerequisiteRequirementRevision:1})
 await assert.rejects(f.command('router.evaluate',args),{code:'ROUTER_EVALUATION_STALE'})
 await assert.rejects(f.command('router.evaluate',{...args,operationId:'wrong-event',recheckEventId:reviewId,completionEventId:replacement.id}),{code:'ROUTER_DEPENDENCY_RECHECK_SCOPE'})
 await assert.rejects(f.command('router.evaluate',{...args,operationId:'wrong-proof',recheckEventId:reviewId,evidence:['proof:c']}),{code:'ROUTER_EVIDENCE_REFERENCE_INVALID'})
 const waited=await f.command('router.evaluate',{...args,decision:'wait',operationId:'initial-wait',recheckEventId:reviewId})
 await f.command('router.settle',{...scope,operationId:'settle-first',eventIds:[reviewId],recheckEventId:reviewId})
 await assert.rejects(f.query('router.dependency-recheck.inspect',scope),{code:'ROUTER_DEPENDENCY_RECHECK_EMPTY'})
 const materialScope={...scope,materialPath}
 await assert.rejects(f.query('router.dependency-recheck.inspect',materialScope),{code:'ROUTER_DEPENDENCY_RECHECK_EMPTY'})
 await mkdir(join(f.root,'tasks','a','work'),{recursive:true})
 await writeFile(materialPath,'original sample')
 const second=await f.query('router.dependency-recheck.inspect',materialScope)
 await writeFile(materialPath,'changed sample')
 await assert.rejects(f.command('router.dependency-recheck.enqueue',{...materialScope,digest:second.digest}),{code:'ROUTER_DEPENDENCY_RECHECK_STALE'})
 await writeFile(materialPath,'original sample')
 const [secondId]=(await f.command('router.dependency-recheck.enqueue',{...materialScope,digest:second.digest})).result.eventIds
 const materialResult=await f.query('router.dependency-recheck.task',{conversationId:f.conversationId,eventId:secondId,taskId:'a'})
 assert.deepEqual(materialResult.dependencyCompletion.evidenceRefs,['proof:a',materialPath])
 await assert.rejects(f.command('router.evaluate',{...args,operationId:'missing-new-proof',recheckEventId:secondId}),{code:'ROUTER_EVIDENCE_REFERENCE_INVALID'})
 await f.command('router.evaluate',{...args,operationId:'exact-pinned-recovery',recheckEventId:secondId,evidence:[materialPath]})
 assert.equal((await f.query('router.evaluations',{taskId:'b'})).some(row=>row.id===waited.result.evaluation.id),true)
 await assert.rejects(f.query('router.dependency-recheck.inspect',materialScope),{code:'ROUTER_DEPENDENCY_RECHECK_EMPTY'})
 const recovered=await f.query('router.dependency-historical-completion',{dependencyId:args.dependencyId,taskId:'b'})
 assert.equal(recovered.id,original.id)
 assert.deepEqual(recovered.result.evidence,['proof:a'])
 assert.equal(await f.query('router.dependency-historical-completion',{dependencyId:args.dependencyId,taskId:'not-b'}),null)
 await assert.rejects(f.query('router.dependency-recheck.inspect',scope),{code:'ROUTER_DEPENDENCY_RECHECK_EMPTY'})
 await writeFile(materialPath,'changed after decision')
 await assert.rejects(f.command('task.claim',{taskId:'b'}),/DEPENDENC/)
 await writeFile(materialPath,'original sample')
 assert.equal((await f.command('task.claim',{taskId:'b'})).result.task.taskId,'b')
 {
  const b=await f.query('router.dependencies',{taskId:'b'})
  assert.equal(b[0].prerequisiteRequirementRevision,1)
  assert.equal((await f.query('task.get',{taskId:'a'})).requirementRevision,2)
 }
})

test('a dependency evaluation remains retrievable by operation after restart',async t=>{
 const f=await fixture(t)
 await f.plan();await f.complete()
 const args=await f.evaluation()
 await f.command('router.evaluate',args)
 await f.reopen()
 const action=await f.query('router.action',{conversationId:f.conversationId,operationId:args.operationId})
 assert.equal(action.result.evaluation.dependencyId,args.dependencyId)
 assert.equal(action.result.evaluation.completionEventId,args.completionEventId)
 assert.equal(action.result.evaluation.taskId,'b')
 await f.command('router.evaluate',args)
 assert.equal((await f.query('wake.list',{taskId:'b'})).filter(row=>row.kind==='dependency.satisfied').length,1)
})

test('insufficient evidence and explicit wait or continue never release B',async t=>{
  const f=await fixture(t);await f.plan();await f.complete()
  await assert.rejects(f.command('router.evaluate',await f.evaluation({evidence:[]})),/EVIDENCE|DEPENDENC|ARGUMENT/)
  await f.command('router.evaluate',await f.evaluation({operationId:'wait-for-proof',decision:'wait',evidence:[]}))
  await assert.rejects(f.command('task.claim',{taskId:'b'}),/DEPENDENC/)
  await f.command('router.evaluate',await f.evaluation({operationId:'needs-more-work',decision:'continue',evidence:['proof:a']}))
  await assert.rejects(f.command('task.claim',{taskId:'b'}),/DEPENDENC/)
})

test('a new goal cannot overwrite a completion still pinned by an active dependent',async t=>{
  const f=await fixture(t);await f.plan();const {binding,wakeIds}=await f.complete('a',{},false),old=await f.evaluation()
  const reopen={taskId:'a',expectedRequirementRevision:1,objective:'Prepare independent C'}
  await assert.rejects(f.command('task.reopen',reopen),/QUIESCENT/)
  await f.command('wake.ack',{binding,wakeIds});await f.command('task.drained',{binding})
  const before=await f.query('task.get',{taskId:'a'})
  await assert.rejects(f.command('task.reopen',reopen),{code:'ROUTER_DEPENDENCY_PREREQUISITE_IN_USE'})
  assert.deepEqual(await f.query('task.get',{taskId:'a'}),before)
  await f.plan({operationId:'independent-c',tasks:[{taskId:'c',request:'Prepare independent C'}],dependencies:[]})
  await f.command('router.evaluate',old)
  assert.equal((await f.command('task.claim',{taskId:'b'})).result.task.taskId,'b')
  assert.equal((await f.command('task.claim',{taskId:'c'})).result.task.taskId,'c')
})

test('a new prerequisite goal may replace an old one when no live task depends on it',async t=>{
  const f=await fixture(t);await f.plan();await f.complete()
  await f.command('task.control',{taskId:'b',control:'cancelled',expectedControlRevision:1})
  await f.command('task.reopen',{taskId:'a',expectedRequirementRevision:1,objective:'Prepare independent C'})
  assert.equal((await f.query('task.get',{taskId:'a'})).requirementRevision,2)
})

test('B cancellation defeats a previously prepared successful dependency evaluation',async t=>{
  const f=await fixture(t);await f.plan();await f.complete();const old=await f.evaluation()
  await f.command('task.control',{taskId:'b',control:'cancelled',expectedControlRevision:1})
  await assert.rejects(f.command('router.evaluate',old),/STALE|REVISION|CANCEL|ACTIVE|DEPENDENC|VERSION/)
  const task=await f.query('task.get',{taskId:'b'})
  assert.equal(task.control,'cancelled');assert.equal(task.status,'closed');assert.equal(task.closeKind,'cancelled')
})

test('self-dependencies and cycles reject the complete plan atomically',async t=>{
  const f=await fixture(t)
  for(const dependencies of [[{taskId:'a',prerequisiteTaskId:'a',condition:'self'}],
    [{taskId:'b',prerequisiteTaskId:'a',condition:'after a'},{taskId:'a',prerequisiteTaskId:'b',condition:'after b'}]]) {
    await assert.rejects(f.plan({operationId:'bad-plan-'+dependencies.length,dependencies}),/CYCLE|SELF|DEPENDENC/)
    assert.deepEqual(await f.query('task.list'),[],'a rejected dependency graph must not leak runnable tasks')
  }
})

test('Router plan uses current source versions and cannot borrow another conversation authorization',async t=>{
  const f=await fixture(t)
  await assert.rejects(f.plan({messageVersion:2}),/SOURCE|VERSION|STALE/)
  await f.command('router.ensure',{conversationId:'foreign-room',sessionId:'foreign-router'})
  const foreign=await f.query('router.get',{conversationId:'foreign-room'})
  await assert.rejects(f.plan({conversationId:'foreign-room',generation:foreign.generation}),/SOURCE|CONVERSATION|SCOPE/)
  assert.deepEqual(await f.query('task.list'),[])
})

async function restoreStore(t) {
  const root=await mkdtemp(join(tmpdir(),'night-router-restored-'))
  const store=await openDynamicTaskStore({dbPath:join(root,'tasks.sqlite'),initialize:true,instanceId:'restored',ownerActorId:'operator',webActorId:'operator'})
  t.after(async()=>{await store.close();await rm(root,{recursive:true,force:true})})
  return store
}
const reseal = snapshot => ({...snapshot,digest:ledgerDigest({version:snapshot.version,taskId:snapshot.taskId,tables:snapshot.tables})})

test('single-task B archive excludes A content and Router history; isolated restore holds its prerequisite and all delivery',async t=>{
  const f=await fixture(t);await f.plan();await f.complete()
  await f.command('router.evaluate',await f.evaluation())
  const snapshot=await f.store.exportTaskArchive('b')
  assert.equal(snapshot.version,2)
  assert.deepEqual(snapshot.tables.tasks.map(row=>row.body.taskId),['b'])
  assert.equal(snapshot.tables.dependencies.length,1)
  assert.equal(snapshot.tables.dependencies[0].body.prerequisiteTaskId,'a')
  assert.doesNotMatch(JSON.stringify(snapshot),/router-generation-one|Verification finished/,'shared journal and A result body are not B archive material')
  const target=await restoreStore(t)
  const imported=await target.importTaskArchive(snapshot)
  assert.equal(imported.paused,true)
  const task=await target.query({kind:'task.get',taskId:'b'})
  assert.equal(task.control,'paused');assert.equal(task.archiveRestore.reviewRequired,true)
  assert.equal(await target.query({kind:'task.get',taskId:'a'}),null)
  const dependencies=await target.query({kind:'router.dependencies',taskId:'b'})
  assert.equal(dependencies[0].state,'pending');assert.equal(dependencies[0].archiveRestoreHold,true)
  assert.equal(dependencies[0].evaluationId,undefined)
  await assert.rejects(target.command({id:'not-reviewed',kind:'task.claim',args:{taskId:'b'}}),{code:'ROUTER_DEPENDENCY_PENDING'})
  assert.ok((await target.query({kind:'notification.list'})).every(row=>row.archiveRestoreHold===true),'restore cannot create unheld deliveries')
})

test('old v1 task ledger validates but Topic facts restore only as held historical audit',async t=>{
  const source=await restoreStore(t)
  await source.command({id:'historical-task',kind:'task.create',args:{taskId:'legacy',request:'Retain a historical task without replay'}})
  const current=await source.exportTaskArchive('legacy')
  const tables=structuredClone(current.tables)
  delete tables.source_links;delete tables.dependencies;delete tables.completion_evaluations
  delete tables.historical_topic_facts
  tables.topic_facts=[{id:'old-fact',body:{id:'old-fact',taskId:'legacy',kind:'completed',summary:'Historical evidence only'}}]
  const old=reseal({version:1,taskId:'legacy',tables})
  validateTaskLedger(old)
  const target=await restoreStore(t)
  await target.importTaskArchive(old)
  const reexported=await target.exportTaskArchive('legacy')
  assert.equal(reexported.version,2)
  assert.equal(reexported.tables.historical_topic_facts.length,1)
  assert.equal(reexported.tables.historical_topic_facts[0].body.archiveRestoreHold,true)
  assert.equal((await target.query({kind:'task.get',taskId:'legacy'})).control,'paused')
  await assert.rejects(target.command({id:'legacy-review-required',kind:'task.claim',args:{taskId:'legacy'}}),{code:'TASK_ARCHIVE_RESTORE_REVIEW_REQUIRED'})
  assert.deepEqual(await target.query({kind:'source.list',unrouted:true}),[],'historical facts do not become new source commands')
})

test('archive validation rejects foreign rows, uncovered sources and added shared Router tables even after digest recomputation',async t=>{
  const source=await restoreStore(t)
  await source.command({id:'owned-source',kind:'source.record',args:{sourceId:'b-source',groupId:'conversation-a',messageId:'request',actorId:'alice',text:'Create only B'}})
  await source.command({id:'owned-task',kind:'task.create',args:{taskId:'b',request:'Produce B',sourceRefs:['b-source']}})
  const snapshot=await source.exportTaskArchive('b')
  const foreign=structuredClone(snapshot)
  foreign.tables.task_events.push({id:'foreign-event',body:{id:'foreign-event',taskId:'a',kind:'task.completed'}})
  assert.throws(()=>validateTaskLedger(reseal(foreign)),/ROW_SCOPE_INVALID/)
  const uncovered=structuredClone(snapshot);uncovered.tables.sources=[]
  assert.throws(()=>validateTaskLedger(reseal(uncovered)),/SOURCE_MISSING/)
  const shared=structuredClone(snapshot);shared.tables.router_conversations=[]
  assert.throws(()=>validateTaskLedger(reseal(shared)),/LEDGER_INVALID/)
})

test('triage commits handling and reply independently with durable per-source-version deduplication',async t=>{
  const f=await fixture(t),sources=[]
  for(let index=0;index<4;index++){
    const source={sourceId:'four-'+index,groupId:f.conversationId,messageId:'four-'+index,actorId:'alice',version:1,text:'Original '+index}
    await f.command('source.record-direct',{source,conversation:{conversationId:f.conversationId}});sources.push(source)
  }
  const dispositions=sources.map((source,index)=>({sourceId:source.sourceId,messageVersion:1,
    needsHandling:index>=2,...index%2?{reply:'Concise reply '+index}:{},reason:'Independent handling/reply choice'}))
  await f.command('triage.commit',{dispositions})
  const pending=(await f.query('router.inbox',{conversationId:f.conversationId})).filter(row=>sources.some(source=>source.sourceId===row.sourceId))
  assert.deepEqual(pending.map(row=>row.sourceId).sort(),['four-2','four-3'])
  const notices=(await f.query('notification.list')).filter(row=>row.kind==='triage-reply')
  assert.equal(notices.length,2)
  await f.command('triage.commit',{dispositions})
  assert.equal((await f.query('router.inbox',{conversationId:f.conversationId})).filter(row=>sources.some(source=>source.sourceId===row.sourceId)).length,2)
  assert.equal((await f.query('notification.list')).filter(row=>row.kind==='triage-reply').length,2)
  await f.reopen()
  assert.equal((await f.query('router.inbox',{conversationId:f.conversationId})).filter(row=>sources.some(source=>source.sourceId===row.sourceId)).length,2)
})

test('same-goal rework follows the drained original task version and releases B only after accepting the new completion',async t=>{
  const f=await fixture(t);await f.plan();await f.complete()
  const old=await f.evaluation()
  await f.command('router.evaluate',{...old,operationId:'request-rework',decision:'continue'})
  await f.command('router.task-action',{conversationId:f.conversationId,generation:f.generation,sourceId:f.sourceId,messageVersion:1,
    operationId:'reopen-same-goal',kind:'task.reopen',sameGoal:true,
    action:{taskId:'a',expectedRequirementRevision:1,expectedControlRevision:1,objective:'Verify A'}})
  const waiting=(await f.query('router.dependencies',{taskId:'b'}))[0]
  assert.equal(waiting.prerequisiteRequirementRevision,2);assert.equal(waiting.state,'pending');assert.equal(waiting.evaluationId,undefined)
  await assert.rejects(f.command('router.evaluate',old),/STALE/)
  await assert.rejects(f.command('task.claim',{taskId:'b'}),/DEPENDENC/)
  await f.complete()
  await f.command('router.evaluate',await f.evaluation({operationId:'accept-reworked-a'}))
  const a=await f.query('task.get',{taskId:'a'}),b=(await f.command('task.claim',{taskId:'b'})).result.task
  assert.equal(a.requirementRevision,2);assert.equal(b.requirementRevision,1)
  assert.equal((await f.query('wake.list',{taskId:'b'})).filter(wake=>wake.kind==='dependency.satisfied').length,1)
})

test('the authenticated Router can cancel a task using another sender as provenance',async t=>{
  const f=await fixture(t);await f.plan()
  await f.command('source.record-direct',{source:{sourceId:'bob-cancel',groupId:f.conversationId,messageId:'cancel',actorId:'bob',version:1,text:'Cancel the work'},conversation:{conversationId:f.conversationId}})
  await f.command('router.task-action',{conversationId:f.conversationId,generation:f.generation,
    sourceId:'bob-cancel',messageVersion:1,operationId:'router-cancel',kind:'task.control',
    action:{taskId:'a',expectedRequirementRevision:1,expectedControlRevision:1,control:'cancelled'}})
  assert.equal((await f.query('task.get',{taskId:'a'})).control,'cancelled')
})

test('a changed source requests reassessment but cannot veto the current Router decision',async t=>{
  const f=await fixture(t);await f.plan();await f.complete()
  const accepted=await f.evaluation();await f.command('router.evaluate',accepted)
  await f.command('source.record-direct',{source:{sourceId:'source-a-v2',groupId:f.conversationId,messageId:'user-order',actorId:'alice',version:2,
    text:'Do not produce B until I review it'},conversation:{conversationId:f.conversationId}})
  await assert.rejects(f.command('task.claim',{taskId:'b'}),/DEPENDENC/)
  await f.command('router.evaluate',{...accepted,operationId:'router-reassessed'})
  assert.equal((await f.command('task.claim',{taskId:'b'})).result.task.taskId,'b')
})

test('all prerequisite assessments are required; accepting A cannot bypass an independent prerequisite C',async t=>{
  const f=await fixture(t)
  await f.plan({tasks:[{taskId:'a',request:'Verify A'},{taskId:'c',request:'Verify C'},{taskId:'b',request:'Use verified A and C'}],
    dependencies:[{taskId:'b',prerequisiteTaskId:'a',condition:'A verified'},{taskId:'b',prerequisiteTaskId:'c',condition:'C verified'}]})
  await f.complete();await f.command('router.evaluate',await f.evaluation())
  await assert.rejects(f.command('task.claim',{taskId:'b'}),/DEPENDENC/)
  const {event}=await f.complete('c'),dependency=(await f.query('router.dependencies',{taskId:'b'})).find(row=>row.prerequisiteTaskId==='c')
  await f.command('router.evaluate',await f.evaluation({operationId:'accept-c',dependencyId:dependency.id,completionEventId:event.id}))
  assert.equal((await f.command('task.claim',{taskId:'b'})).result.task.taskId,'b')
})

test('a fabricated evidence reference cannot release a dependency even when it is nonempty',async t=>{
  const f=await fixture(t);await f.plan();await f.complete()
  await assert.rejects(f.command('router.evaluate',await f.evaluation({evidence:['proof:not-in-current-result']})),/EVIDENCE/)
  await assert.rejects(f.command('task.claim',{taskId:'b'}),/DEPENDENC/)
})

test('stable plan operation IDs survive physical-session changes without duplicating tasks or effects',async t=>{
  const f=await fixture(t),first=await f.plan(),before=await f.query('task.list')
  const replay=await f.plan({sessionId:'replacement-physical-session',generation:f.generation+1})
  assert.deepEqual(replay.result.tasks,first.result.tasks)
  assert.deepEqual(await f.query('task.list'),before)
  assert.equal((await f.query('wake.list',{taskId:'a'})).length,1)
  await assert.rejects(f.plan({sessionId:'replacement-physical-session',generation:f.generation+1,
    tasks:[{taskId:'a',request:'Different unauthorized plan'}]}),/OPERATION_CONFLICT/)
})

test('a consumed Router event cannot advance its business cursor twice under a new operation ID',async t=>{
  const f=await fixture(t)
  await f.command('triage.commit',{dispositions:[{sourceId:f.sourceId,messageVersion:1,needsHandling:true,reason:'Needs Router'}]})
  const event=(await f.query('router.inbox',{conversationId:f.conversationId}))[0]
  await f.command('router.settle',{conversationId:f.conversationId,generation:f.generation,eventIds:[event.id],operationId:'settle-first'})
  const first=await f.query('router.get',{conversationId:f.conversationId})
  await f.command('router.settle',{conversationId:f.conversationId,generation:f.generation,eventIds:[event.id],operationId:'settle-duplicate'})
    .catch(error=>assert.equal(error.code,'ROUTER_EVENT_ALREADY_CONSUMED'))
  assert.equal((await f.query('router.get',{conversationId:f.conversationId})).cursor,first.cursor)
})

test('archiving A retains its original completion event and evidence for B acceptance without copying A into B',async t=>{
  const f=await fixture(t);await f.plan();const {event}=await f.complete()
  const args=await f.evaluation()
  await f.command('task.archive',{taskId:'a',actorId:'operator'})
  await f.reopen()
  const inbox=await f.query('router.inbox',{conversationId:f.conversationId})
  assert.equal(inbox.find(row=>row.eventId===event.id).taskEvent.id,event.id)
  await f.command('router.evaluate',args)
  assert.equal((await f.command('task.claim',{taskId:'b'})).result.task.taskId,'b')
})

test('historical review counts archived completions, rejects stale and foreign actions, and preserves failed lookups across reopen',async t=>{
 const f=await fixture(t,{channel:'chat-room'}),scope={conversationId:f.conversationId,generation:f.generation}
 await f.plan({tasks:['archived','stale','lookup'].map(taskId=>({taskId,request:'Verify '+taskId,ownerActorId:'alice',groupId:f.conversationId})),dependencies:[]})
 for(const id of ['archived','stale','lookup'])await f.complete(id)
 const previous=await f.query('router.historical-review.check')
 assert.deepEqual(previous.counts,{pending:3})
 await f.command('task.archive',{taskId:'archived',actorId:'operator'})
 await assert.rejects(f.command('router.historical-review.start',{digest:previous.digest}),{code:'ROUTER_HISTORICAL_REVIEW_STALE'})
 const preview=await f.query('router.historical-review.check'),{digest}=preview
 assert.equal(preview.total,3,'completion event, archived record and current record are deduplicated')
 assert.deepEqual(preview.counts,{held:1,pending:2})
 await f.command('router.historical-review.start',{digest})
 const event=(await f.query('router.inbox',{conversationId:f.conversationId})).find(row=>row.selfCheck?.historicalReview)
 const settle=row=>f.command('router.settle',{...scope,operationId:'settle-'+row.id,eventIds:[row.id]})
 await assert.rejects(settle(event),{code:'ROUTER_HISTORICAL_REVIEW_DECISION_REQUIRED'})
 const other='conversation-b'
 await f.command('router.ensure',{conversationId:other,sessionId:'other-router'})
 await assert.rejects(f.command('router.historical-review.record',{conversationId:other,generation:1,eventId:event.id,taskId:'lookup',
  operationId:'foreign',state:'waiting',reason:'No new acceptance.'}),{code:'ROUTER_HISTORICAL_REVIEW_ARGUMENT_INVALID'})
 await f.command('router.self-check.page',{...scope,eventId:event.id})
 const {result:{lookup}}=await f.command('router.lookup.submit',{...scope,selfCheckEventId:event.id,taskIds:['lookup'],operationId:'review-one'})
 const stale=await f.query('task.get',{taskId:'stale'})
 await f.command('task.reopen',{taskId:'stale',sameGoal:true,expectedRequirementRevision:stale.requirementRevision,expectedControlRevision:stale.controlRevision})
 await assert.rejects(f.command('router.historical-review.record',{...scope,eventId:event.id,taskId:'stale',operationId:'old-version',
  state:'waiting',reason:'Old evidence only.'}),{code:'ROUTER_HISTORICAL_REVIEW_STALE'})
 await settle(event)
 await f.reopen()
 const inFlight=await f.query('router.historical-review.status',{digest})
 assert.deepEqual(inFlight.counts,{held:1,pending:1,superseded:1})
 const {result:{event:receipt}}=await f.command('router.lookup.complete',{...scope,lookupId:lookup.id,status:'timed-out',selfCheckBatchMs:0})
 assert.equal(receipt.selfCheck.round,event.id)
 const unchanged=await f.query('task.get',{taskId:'lookup'})
 const version=[unchanged.requirementRevision,unchanged.controlRevision,unchanged.contextRevision??0]
 await assert.rejects(f.command('router.external-progress.follow-up',{...scope,selfCheckEventId:receipt.id,
  operationId:'failed-lookup-cannot-store-plan',taskId:'lookup',taskVersion:version,
  nextStep:{action:'Check current evidence',owner:'Router',expectedAt:'2099-01-01T00:00:00Z',estimated:true,waitKind:'external-progress'}}),
 {code:'ROUTER_HISTORICAL_REVIEW_EVIDENCE_REQUIRED'})
 assert.equal((await f.query('router.external-progress.timing',{...scope,taskId:'lookup'})).nextStep,undefined)
 await settle(receipt)
 const result=await f.query('router.historical-review.status',{digest,taskId:'lookup'})
 assert.deepEqual(result.counts,{held:1,blocked:1,superseded:1})
 assert.equal(result.state,'needs-attention')
 assert.deepEqual(result.task,{taskId:'lookup',state:'blocked'})
 assert.equal((await f.query('task.get',{taskId:'lookup'})).completion.goalDeliveredAt,undefined)
 assert.deepEqual((await f.command('router.historical-review.start',{digest})).result.scopes,[])
})

test('a failed historical evidence group cannot block a task already admitted to a child review',async t=>{
 const f=await fixture(t,{channel:'chat-room'}),scope={conversationId:f.conversationId,generation:f.generation}
 const taskIds=['a','b']
 await f.plan({dependencies:[]})
 for(const taskId of taskIds)await f.complete(taskId)
 const {digest}=await f.query('router.historical-review.check',{taskIds})
 await f.command('router.historical-review.start',{digest,taskIds})
 const root=(await f.query('router.inbox',scope)).find(row=>row.selfCheck?.historicalReview?.digest===digest)
 const submit=async(event,ids,operationId)=>(await f.command('router.lookup.submit',{...scope,selfCheckEventId:event.id,taskIds:ids,operationId})).result.lookup
 const settle=event=>f.command('router.settle',{...scope,eventIds:[event.id],operationId:'settle-'+event.id})
 const original=await submit(root,taskIds,'split-original')
 await settle(root)
 const {event:failed}=(await f.command('router.lookup.complete',{...scope,lookupId:original.id,status:'failed',selfCheckBatchMs:0,
  selfCheckDiagnostics:{stage:'collect',code:'ROUTER_SELF_CHECK_INPUT_TOO_LARGE',timings:{collect:1}}})).result
 const child=await submit(failed,['a'],'retry-a')
 const record=taskId=>f.command('router.historical-review.record',{...scope,eventId:failed.id,taskId,state:'blocked',
  reason:'This evidence packet was oversized.',operationId:'blocked-'+taskId})
 assert.deepEqual((await record('a')).result,{state:'awaiting-evidence',taskId:'a'})
 assert.deepEqual((await record('b')).result,{state:'blocked',taskId:'b'})
 await settle(failed)
 await f.reopen()
 assert.deepEqual((await f.query('router.historical-review.status',{digest})).counts,{pending:1,blocked:1})
 const task=await f.query('task.get',{taskId:'a'})
 const {event:accepted}=(await f.command('router.lookup.complete',{...scope,lookupId:child.id,status:'completed',selfCheckBatchMs:0,
  summary:'Verification and delivery evidence match the current task.',limitations:[],snapshots:[{taskId:'a',status:'completed',
   requirementRevision:task.requirementRevision,controlRevision:task.controlRevision,contextRevision:task.contextRevision??0,
   leaseEpoch:task.leaseEpoch??0,runSequence:task.runSequence??0}]})).result
 await f.command('router.task-delivered',{...scope,eventId:accepted.id,taskId:'a',operationId:'deliver-retry-a'})
 await settle(accepted)
 assert.deepEqual((await f.query('router.historical-review.status',{digest})).counts,{'marked-delivered':1,blocked:1})
 assert.ok((await f.query('task.get',{taskId:'a'})).completion.goalDeliveredAt)
 assert.equal((await f.query('task.get',{taskId:'b'})).completion.goalDeliveredAt,undefined)
 assert.equal((await f.query('notification.list')).length,0)
})

test('an exact historical selection can start alongside a disjoint held run and only closes the selected task',async t=>{
 const f=await fixture(t,{channel:'chat-room'}),scope={conversationId:f.conversationId,generation:f.generation}
 await f.plan({tasks:['old','other','requested'].map(taskId=>({taskId,request:'Check '+taskId,ownerActorId:'alice',groupId:f.conversationId})),dependencies:[]})
 for(const id of ['old','other','requested'])await f.complete(id)
 const check=taskIds=>f.query('router.historical-review.check',{taskIds})
 const all=await check(),old=await check(['old']),wanted=await check(['requested'])
 assert.equal(all.total,3)
 assert.deepEqual(wanted.counts,{pending:1})
 await f.command('router.historical-review.start',{digest:old.digest,taskIds:['old']})
 const duplicated=await check(['old','requested'])
 await assert.rejects(f.command('router.historical-review.start',{digest:duplicated.digest,taskIds:['old','requested']}),{code:'ROUTER_HISTORICAL_REVIEW_ALREADY_ACTIVE'})
 await assert.rejects(f.command('router.historical-review.start',{digest:wanted.digest,taskIds:['other']}),{code:'ROUTER_HISTORICAL_REVIEW_STALE'})
 await assert.rejects(check(['old','old']),{code:'ROUTER_HISTORICAL_REVIEW_ARGUMENT_INVALID'})
 const start={digest:wanted.digest,taskIds:['requested']}
 await f.command('router.historical-review.start',start)
 const inbox=await f.query('router.inbox',{conversationId:f.conversationId})
 const event=inbox.find(row=>row.selfCheck?.historicalReview?.digest===wanted.digest)
 assert.deepEqual(event.selfCheck.taskIds,['requested'])
 assert.equal(event.suppressChannelOutcome,true)
 await f.command('router.self-check.page',{...scope,eventId:event.id})
 const current=await f.query('task.get',{taskId:'requested'})
 await f.command('router.task-close',{...scope,eventId:event.id,taskId:'requested',operationId:'scoped-close',
  taskVersion:[current.requirementRevision,current.controlRevision,current.contextRevision??0],reason:'No further work remains.'})
 assert.equal((await f.query('task.get',{taskId:'requested'})).status,'closed')
 assert.equal((await f.query('task.get',{taskId:'other'})).status,'completed')
 assert.equal((await f.query('router.historical-review.status',{digest:old.digest})).state,'pending')
 assert.deepEqual((await f.query('router.historical-review.status',{digest:wanted.digest})).counts,{closed:1})
 assert.deepEqual((await f.command('router.historical-review.start',start)).result.scopes,[])
})

test('new authenticated control sources remain complete in a portable task archive and restore held',async t=>{
  const f=await fixture(t)
  await f.plan({tasks:[{taskId:'a',request:'Verify A',ownerActorId:'alice',groupId:f.conversationId}],dependencies:[]})
  for(const [index,control] of ['paused','active','cancelled'].entries()){
    const sourceId='control-source-'+index,task=await f.query('task.get',{taskId:'a'})
    await f.command('source.record-direct',{source:{sourceId,groupId:f.conversationId,messageId:sourceId,actorId:'alice',version:1,text:control+' the original verification task'},conversation:{conversationId:f.conversationId}})
    await f.command('router.task-action',{conversationId:f.conversationId,generation:f.generation,sourceId,messageVersion:1,operationId:'control-'+index,kind:'task.control',action:{taskId:'a',control,expectedRequirementRevision:task.requirementRevision,expectedControlRevision:task.controlRevision}})
    const snapshot=await f.store.exportTaskArchive('a')
    validateTaskLedger(snapshot)
    assert.ok(snapshot.tables.sources.some(row=>row.body.sourceId===sourceId),'control authorization source must accompany its task-only link')
    assert.ok(snapshot.tables.source_links.some(row=>row.body.sourceId===sourceId),'the actual control receipt remains attributable')
    const target=await restoreStore(t)
    await target.importTaskArchive(snapshot)
    const restored=await target.query({kind:'task.get',taskId:'a'})
    assert.equal(restored.archiveRestore.reviewRequired,true)
    assert.equal((await target.query({kind:'source.get',sourceId})).text,control+' the original verification task')
    await assert.rejects(target.command({id:'no-automatic-control-'+index,kind:'task.claim',args:{taskId:'a'}}),/RESTORE|REVIEW|CANCEL|CONTROL/)
    assert.deepEqual(await target.query({kind:'notification.list'}),[])
  }
})

test('ordinary Web task revisions and control changes rebind B dependencies before current evidence evaluation',async t=>{
  const f=await fixture(t);await f.plan();await f.complete()
  await f.command('task.revise',{taskId:'b',expectedRequirementRevision:1,objective:'Produce the corrected B after current verification'})
  await f.command('task.control',{taskId:'b',control:'paused',expectedControlRevision:1})
  await f.command('task.control',{taskId:'b',control:'active',expectedControlRevision:2})
  const task=await f.query('task.get',{taskId:'b'}),dependency=(await f.query('router.dependencies',{taskId:'b'}))[0]
  assert.equal(task.requirementRevision,2);assert.equal(task.controlRevision,3)
  assert.equal(dependency.requirementRevision,task.requirementRevision);assert.equal(dependency.controlRevision,task.controlRevision)
  await f.command('router.evaluate',await f.evaluation())
  assert.equal((await f.command('task.claim',{taskId:'b'})).result.task.taskId,'b')
})

test('stable task action retries ignore physical generation and live binding without duplicating source context',async t=>{
  const f=await fixture(t);await f.plan()
  const claimed=(await f.command('task.claim',{taskId:'a'})).result
  const args={conversationId:f.conversationId,generation:f.generation,sourceId:f.sourceId,messageVersion:1,operationId:'stable-supplement',kind:'task.supplement',hostLiveBinding:claimed.binding,
    action:{taskId:'a',expectedRequirementRevision:1,expectedControlRevision:1,messageId:'stable-supplement',text:'Retain one exact source supplement'}}
  const first=await f.command('router.task-action',args),snapshot=await f.query('task.get',{taskId:'a'})
  const replay=await f.command('router.task-action',{...args,generation:args.generation+1,hostLiveBinding:{sessionId:'new-actor',leaseEpoch:2},inputSource:false})
  assert.deepEqual(replay.result,first.result);assert.deepEqual(await f.query('task.get',{taskId:'a'}),snapshot)
  assert.equal(snapshot.request,'Verify A');assert.equal(snapshot.currentInput.text,(await f.query('source.get',{sourceId:f.sourceId})).text);assert.equal(snapshot.supplements.length,1)
  assert.equal((await f.query('router.source-links',{taskId:'a'})).filter(row=>row.relation==='task.supplement').length,1)
  await assert.rejects(f.command('router.task-action',{...args,action:{...args.action,text:'Changed action under the same stable ID'}}),/OPERATION_CONFLICT/)
})

test('Router can atomically replace dependencies even during a live lease, preserving version and cycle guards',async t=>{
  const f=await fixture(t);await f.plan({tasks:[{taskId:'a',request:'Verify A'},{taskId:'b',request:'Produce B'},{taskId:'c',request:'Verify C'}]})
  const args={conversationId:f.conversationId,generation:f.generation,sourceId:f.sourceId,messageVersion:1,operationId:'arrange-b',kind:'task.arrange',action:{taskId:'b',expectedRequirementRevision:1,expectedControlRevision:1,expectedArrangementRevision:1,dependencies:[{prerequisiteTaskId:'c',condition:'Use C instead of A'}]}}
  await f.command('router.task-action',args)
  const task=await f.query('task.get',{taskId:'b'}),rows=await f.query('router.dependencies',{taskId:'b'})
  assert.equal(task.arrangementRevision,2);assert.deepEqual(rows.map(row=>row.prerequisiteTaskId),['c'])
  await assert.rejects(f.command('router.task-action',{...args,operationId:'stale-arrangement'}),/ARRANGEMENT_STALE/)
  await assert.rejects(f.command('router.task-action',{...args,operationId:'self-arrangement',action:{...args.action,expectedArrangementRevision:2,dependencies:[{prerequisiteTaskId:'b',condition:'Illegal self dependency'}]}}),/DEPENDENC/)
  assert.equal((await f.query('task.get',{taskId:'b'})).arrangementRevision,2);assert.deepEqual(await f.query('router.dependencies',{taskId:'b'}),rows)
  await f.command('router.task-action',{...args,operationId:'clear-arrangement',action:{...args.action,expectedArrangementRevision:2,dependencies:[]}})
  assert.deepEqual(await f.query('router.dependencies',{taskId:'b'}),[])
  const snapshot=await f.store.exportTaskArchive('b')
  assert.ok(snapshot.tables.task_events.some(row=>row.body.kind==='task.arranged'),'removed arrangements remain a task-only audit trail')
  await f.command('task.claim',{taskId:'b'})
  await f.command('router.task-action',{...args,operationId:'active-arrangement',action:{...args.action,expectedArrangementRevision:3,dependencies:[]}})
  assert.equal((await f.query('task.get',{taskId:'b'})).arrangementRevision,4)
})

test('撤回墓碑保留全部来源版本且不复活分诊，真实 Router 仍能自主调度',async t=>{
 const f=await fixture(t)
 const tombstone={sourceId:'retracted-v2',groupId:f.conversationId,messageId:'user-order',actorId:'alice',version:2,text:'[消息已撤回]',retracted:true}
 await f.command('source.record-direct',{source:tombstone})
 const sources=await f.query('source.list')
 assert.equal(sources.length,2);assert.ok(sources.every(source=>source.authorizationRevoked))
 assert.equal(sources.find(source=>source.sourceId===f.sourceId).text,'First verify A; only after the evidence is accepted, produce B')
 assert.equal(sources.find(source=>source.retracted).routed,true)
 assert.deepEqual(await f.query('triage.pending',{conversationId:f.conversationId}),[])
 await assert.rejects(f.command('triage.commit',{dispositions:[{sourceId:f.sourceId,messageVersion:1,needsHandling:true,reply:'Too late',reason:'Old decision'}]}),/ROUTER_SOURCE_STALE/)
 await f.reopen();await f.command('source.record-direct',{source:tombstone})
 assert.deepEqual(await f.query('source.list'),sources)
 assert.deepEqual(await f.query('task.list'),[]);assert.deepEqual(await f.query('notification.list'),[])
 await f.plan()
 assert.equal((await f.query('task.list')).length,2,'原来源只作审计，创建权限来自真实 Router')
 const task=await f.query('task.get',{taskId:'a'})
 await f.command('router.task-action',{conversationId:f.conversationId,generation:f.generation,sourceId:tombstone.sourceId,messageVersion:2,operationId:'router-stop',kind:'task.control',action:{taskId:'a',expectedRequirementRevision:task.requirementRevision,expectedControlRevision:task.controlRevision,control:'cancelled'}})
 assert.equal((await f.query('task.get',{taskId:'a'})).control,'cancelled')
})

test('同ID跨作者的撤回整笔回滚，不能撤销原作者来源',async t=>{
 const f=await fixture(t),before=await f.query('source.list')
 await assert.rejects(f.command('source.record-direct',{source:{sourceId:'forged-retraction',groupId:f.conversationId,messageId:'user-order',actorId:'mallory',version:2,text:'[消息已撤回]',retracted:true}}),/DYNAMIC_SOURCE_CONFLICT/)
 assert.deepEqual(await f.query('source.list'),before)
 assert.equal((await f.query('triage.pending',{conversationId:f.conversationId})).length,1)
})

test('Router activation of completed A requires a fresh current completion assessment before B can run',async t=>{
 const f=await fixture(t);await f.plan();await f.complete();const old=await f.evaluation();await f.command('router.evaluate',old)
 const before=await f.query('task.get',{taskId:'a'})
 await f.command('router.task-action',{conversationId:f.conversationId,generation:f.generation,operationId:'restart-completed',kind:'task.control',action:{taskId:'a',expectedRequirementRevision:before.requirementRevision,expectedControlRevision:before.controlRevision,control:'active'}})
 const task=await f.query('task.get',{taskId:'a'}),dependency=(await f.query('router.dependencies',{taskId:'b'}))[0]
 assert.equal(task.requirementRevision,before.requirementRevision+1);assert.equal(dependency.prerequisiteRequirementRevision,task.requirementRevision);assert.equal(dependency.state,'pending')
 await f.complete()
 await assert.rejects(f.command('task.claim',{taskId:'b'}),/DEPENDENC/)
 await assert.rejects(f.command('router.evaluate',{...old,operationId:'old-assessment'}),/STALE/)
 await f.command('router.evaluate',await f.evaluation({operationId:'current-assessment'}))
 assert.equal((await f.command('task.claim',{taskId:'b'})).result.task.taskId,'b')
})

test('Router stop of an archived task retains new source audit and subsequent activation preserves original receipts',async t=>{
 const f=await fixture(t);await f.plan({tasks:[{taskId:'a',request:'Keep original proof'}],dependencies:[]});await f.complete()
 const before=await f.query('task.get',{taskId:'a'}),original=(await f.store.exportTaskArchive('a')).tables.receipts
 await f.command('task.archive',{taskId:'a',actorId:'operator'})
 await f.command('source.record-direct',{source:{sourceId:'archived-stop',groupId:f.conversationId,messageId:'stop',actorId:'bob',version:1,text:'Router decides to stop'},conversation:{conversationId:f.conversationId}})
 const base={conversationId:f.conversationId,generation:f.generation,kind:'task.control',action:{taskId:'a',expectedRequirementRevision:before.requirementRevision,expectedControlRevision:before.controlRevision}}
 await f.command('router.task-action',{...base,operationId:'stop-archived',sourceId:'archived-stop',messageVersion:1,action:{...base.action,control:'paused'}})
 const stopped=await f.query('task.get',{taskId:'a'});assert.ok(stopped.archivedAt);assert.ok(stopped.sourceRefs.includes('archived-stop'))
 validateTaskLedger(await f.store.exportTaskArchive('a'))
 await f.command('router.task-action',{...base,operationId:'start-archived',action:{...base.action,control:'active'}})
 const current=await f.query('task.get',{taskId:'a'}),snapshot=await f.store.exportTaskArchive('a')
 assert.equal(current.archivedAt,undefined);assert.equal(current.status,'active');assert.equal(current.sessionId,before.sessionId)
 assert.ok(original.every(row=>snapshot.tables.receipts.some(next=>next.id===row.id&&next.digest===row.digest&&JSON.stringify(next.body)===JSON.stringify(row.body))))
 await f.complete();await f.command('task.archive',{taskId:'a',actorId:'operator'});validateTaskLedger(await f.store.exportTaskArchive('a'))
})

test('completion probe is conversation-scoped and summarized handoff cannot abort',async t=>{
  const f=await fixture(t);await f.plan();await f.complete()
  assert.equal(await f.query('router.pending-completion',{conversationId:f.conversationId}),true)
  assert.equal(await f.query('router.pending-completion',{conversationId:'other'}),false)
  const pending=await f.query('router.inbox',{conversationId:f.conversationId})
  await f.command('router.settle',{conversationId:f.conversationId,generation:f.generation,eventIds:pending.map(row=>row.id),operationId:'settled'})
  assert.equal(await f.query('router.pending-completion',{conversationId:f.conversationId}),false)
  const args={conversationId:f.conversationId,generation:f.generation,handoffId:'guard-summary'}
  await f.command('router.handoff.begin',args)
  await f.command('router.handoff.ready',{...args,handoff:{currentIntent:'Test'},commitProof:{sessionId:'router-generation-one',commitId:'proof'}})
  await assert.rejects(f.command('router.handoff.abort',{...args,safeToResume:true}),/ROUTER_ROTATION_STALE/)
  assert.equal((await f.query('router.rotations',{conversationId:f.conversationId}))[0].state,'summarized')
})

for(const delivered of [false,true])test(`acknowledged source needs task action or source-grounded disposition (${delivered?'delivered':'prepared'})`,async t=>{
  const f=await fixture(t),{conversationId,generation,sourceId}=f
  await f.command('triage.commit',{dispositions:[{sourceId,messageVersion:1,needsHandling:true,reason:'Explicit investigation',reply:'I will investigate.'}]})
  const [event]=await f.query('router.inbox',{conversationId})
  if(delivered){
    const started=await f.command('notification.start',{notificationId:event.triageReplyId})
    await f.command('notification.delivered',{notificationId:event.triageReplyId,dispatchToken:started.result.notification.dispatchToken,receipt:{messageId:'visible-ack'}})
  }
  const args={conversationId,generation,operationId:'settle-ack',eventIds:[event.id]}
  await assert.rejects(f.command('router.settle',args),/ROUTER_SOURCE_DISPOSITION_REQUIRED/)
  assert.equal((await f.query('router.inbox',{conversationId})).length,1)
  const disposition={eventId:event.id,outcome:'clarification',sourceQuote:'First verify A; only after the evidence is accepted, produce B',reason:'Need concrete evidence location'}
  await assert.rejects(f.command('router.settle',{...args,noTaskDispositions:[disposition]}),/ROUTER_CLARIFICATION_INFORMATION_REQUIRED/)
  await assert.rejects(f.command('router.settle',{...args,noTaskDispositions:[{...disposition,sourceQuote:'I will investigate.',missingInformation:['evidence location']}]}),/ROUTER_SOURCE_DISPOSITION_INVALID/)
  await f.plan()
  await f.command('router.settle',args)
  await f.reopen()
  assert.deepEqual(await f.query('router.inbox',{conversationId}),[])
  const cursor=(await f.query('router.get',{conversationId})).cursor
  await f.command('router.settle',args)
  assert.equal((await f.query('router.get',{conversationId})).cursor,cursor)
  assert.equal((await f.query('task.list')).length,2)
})

test('mistaken triage acknowledgement permits explicit correction without task or expanded authority',async t=>{
  const f=await fixture(t),{conversationId,generation}=f,sourceId='source-for-other'
  const text='Bob will investigate this; assistant, do not act.'
  await f.command('source.record-direct',{source:{sourceId,groupId:conversationId,messageId:'for-other',actorId:'alice',version:1,text},conversation:{conversationId}})
  await f.command('triage.commit',{dispositions:[{sourceId,messageVersion:1,needsHandling:true,reason:'Mistaken triage',reply:'I will investigate.'}]})
  const [event]=await f.query('router.inbox',{conversationId})
  const args={conversationId,generation,operationId:'correct-triage',eventIds:[event.id],noTaskDispositions:[{eventId:event.id,outcome:'not-assigned',sourceQuote:text,reason:'Original explicitly assigns Bob and excludes assistant; acknowledgement grants no authority.'}]}
  await f.command('router.settle',args)
  assert.deepEqual(await f.query('task.list'),[])
  await f.reopen()
  assert.deepEqual(await f.query('router.inbox',{conversationId}),[])
})

test('specific clarification requires its own same-source reply receipt; inline work needs no empty task',async t=>{
  const f=await fixture(t),{conversationId,generation,sourceId}=f
  await f.command('triage.commit',{dispositions:[{sourceId,messageVersion:1,needsHandling:true,reason:'Investigate after necessary input',reply:'I will investigate.'}]})
  const [event]=await f.query('router.inbox',{conversationId}),source=await f.query('source.get',{sourceId})
  const decision={eventId:event.id,outcome:'clarification',sourceQuote:source.text,reason:'Need the target evidence location',missingInformation:['Which evidence folder should be inspected?']}
  const settle=noTaskDispositions=>f.command('router.settle',{conversationId,generation,operationId:'clarify-target',eventIds:[event.id],noTaskDispositions})
  for(const notificationId of [undefined,event.triageReplyId,'missing'])await assert.rejects(settle([{...decision,...notificationId?{notificationId}:{}}]),/ROUTER_CLARIFICATION_RECEIPT_REQUIRED/)
  const prepare=async(id,original=source)=>f.command('notification.prepare',{notificationId:id,taskId:null,requirementRevision:1,kind:'router-reply',payload:{text:'Which evidence folder should I inspect?',conversationId:original.groupId,sourceId:original.sourceId,sourceVersion:original.version,sourceRef:{messageId:original.messageId,messageVersion:original.version,actorId:original.actorId}}})
  for(const [id,groupId,messageId,version] of [['wrong-source',conversationId,'another',1],['wrong-version',conversationId,source.messageId,2],['wrong-conversation','foreign','foreign-message',1]]){
    await f.command('source.record-direct',{source:{sourceId:id,groupId,messageId,actorId:'alice',version,text:'Other current source'},conversation:{conversationId:groupId}})
    await prepare(id,await f.query('source.get',{sourceId:id}))
    await assert.rejects(settle([{...decision,notificationId:id}]),/ROUTER_CLARIFICATION_RECEIPT_REQUIRED/)
  }
  assert.equal((await f.query('router.inbox',{conversationId})).length,1)
  await prepare('actual-question');await settle([{...decision,notificationId:'actual-question'}])
  assert.deepEqual(await f.query('task.list'),[])
  assert.equal((await f.query('notification.get',{notificationId:'actual-question'})).state,'prepared','settlement does not pretend delivery')
  await f.reopen();assert.deepEqual(await f.query('router.inbox',{conversationId}),[])
})

test('an ignored historical source can supplement the existing task with versioned links, without creating a new task',async t=>{
 const h=await fixture(t)
 await h.command('source.record-direct',{source:{sourceId:'historical',groupId:h.conversationId??'conversation-a',messageId:'background',actorId:'alice',version:1,text:'Use attachment version B'},conversation:{conversationId:'conversation-a'}})
 await h.command('triage.commit',{dispositions:[{sourceId:'historical',messageVersion:1,needsHandling:false,reason:'Background only'}]})
 await h.plan()
 const before=await h.query('task.get',{taskId:'a'})
 await h.command('router.task-action',{conversationId:'conversation-a',generation:1,sourceId:'historical',messageVersion:1,operationId:'attach-background',kind:'task.supplement',action:{taskId:'a',messageId:'history-supplement',expectedRequirementRevision:before.requirementRevision,expectedControlRevision:before.controlRevision,text:'Use attachment version B'},quote:'attachment version B'})
 const after=await h.query('task.get',{taskId:'a'}),links=await h.query('router.source-links',{taskId:'a'})
 assert.equal(after.sessionId,before.sessionId);assert.ok(after.sourceRefs.includes('historical'));assert.equal(after.request,before.request);assert.match(after.currentInput.text,/Use attachment version B/)
 assert.ok(links.some(link=>link.sourceId==='historical'&&link.messageVersion===1&&link.relation==='task.supplement'))
 assert.equal((await h.query('task.list')).length,2)
 assert.equal((await h.query('router.source-status',{sourceId:'historical'})).event,null)
})

test('Router updates keep a current brief and exact delta instead of appending old instructions',async t=>{
 const h=await fixture(t);await h.plan()
 const task=await h.query('task.get',{taskId:'a'})
 const action=async(kind,operationId,extra={})=>{
  const current=await h.query('task.get',{taskId:'a'})
  return h.command('router.task-action',{conversationId:h.conversationId,generation:h.generation,sourceId:h.sourceId,messageVersion:1,taskId:'a',kind:'task.'+kind,operationId,action:{taskId:'a',messageId:operationId,expectedRequirementRevision:current.requirementRevision,expectedControlRevision:current.controlRevision,text:'Progress only',...extra}})
 }
 await action('supplement','delta-one')
 const supplemented=await h.query('task.get',{taskId:'a'})
 assert.equal(supplemented.request,task.request);assert.equal(supplemented.currentInput.text,(await h.query('source.get',{sourceId:h.sourceId})).text)
 await action('revise','delta-two',{text:'Old scope replaced',request:'Only two targeted checks',requirements:['Retain old-call noReplay']})
 const revised=await h.query('task.get',{taskId:'a'})
 assert.equal(revised.request,'Only two targeted checks');assert.deepEqual(revised.requirements,['Retain old-call noReplay']);assert.equal(revised.currentInput.text,(await h.query('source.get',{sourceId:h.sourceId})).text)
 assert.equal((await h.query('source.get',{sourceId:h.sourceId})).text,'First verify A; only after the evidence is accepted, produce B')
})

test('待分诊只认同会话同消息的最新版本，跨会话高版本不屏蔽且批量上限保留',async t=>{
 const f=await fixture(t)
 await f.command('source.record-direct',{source:{sourceId:'same-v2',groupId:f.conversationId,messageId:'user-order',actorId:'alice',version:2,text:'Current version'}})
 await f.command('source.record-direct',{source:{sourceId:'foreign-v3',groupId:'conversation-other',messageId:'user-order',actorId:'alice',version:3,text:'Other conversation'}})
 for(let i=0;i<18;i++)await f.command('source.record-direct',{source:{sourceId:'queued-'+i,groupId:f.conversationId,messageId:'queued-'+i,actorId:'alice',version:1,text:'Queued input'}})
 const pending=await f.query('triage.pending',{conversationId:f.conversationId,limit:15})
 assert.equal(pending.length,15);assert.equal(pending[0].sourceId,'same-v2')
 assert.ok(pending.every(row=>row.groupId===f.conversationId&&row.sourceId!==f.sourceId))
 assert.equal((await f.query('triage.pending',{conversationId:'conversation-other'}))[0].sourceId,'foreign-v3')
 await assert.rejects(f.command('triage.commit',{dispositions:[{sourceId:f.sourceId,messageVersion:1,needsHandling:true,reason:'Stale version'}]}),/ROUTER_SOURCE_STALE/)
 await f.reopen();assert.deepEqual(await f.query('triage.pending',{conversationId:f.conversationId,limit:15}),pending)
})

test('inspection survives restart, deduplicates drain changes, fences execution and respects Router revisions',async t=>{
  const {inspectionVersion}=await import('../src/tasks/inspection.js')
  const f=await fixture(t);await f.plan()
  const claimed=(await f.command('task.claim',{taskId:'a'})).result
  await f.reopen()
  let task=await f.query('task.get',{taskId:'a'})
  assert.equal(task.recovering,true)
  await f.command('task.inspect',{taskId:'a',expected:inspectionVersion(task)})
  await f.command('task.drained',{binding:await f.query('task.binding',{taskId:'a'})})
  task=await f.query('task.get',{taskId:'a'})
  await f.command('task.inspect',{taskId:'a',expected:inspectionVersion(task)})
  await assert.rejects(f.command('task.claim',{taskId:'a'}),/TASK_INSPECTION_ROUTER_REQUIRED/)
  assert.equal((await f.query('router.inbox',{conversationId:f.conversationId})).filter(e=>e.kind==='task.inspection').length,1)
  await f.reopen()
  assert.equal((await f.query('task.get',{taskId:'a'})).inspection.pending,true)
  await f.command('router.task-action',{conversationId:f.conversationId,generation:f.generation,operationId:'recover-a',kind:'task.resume',
    action:{taskId:'a',expectedRequirementRevision:task.requirementRevision,expectedControlRevision:task.controlRevision}})
  const next=await f.command('task.claim',{taskId:'a'})
  assert.ok(next.result.binding.leaseEpoch>claimed.binding.leaseEpoch)
  await assert.rejects(f.command('task.inspect',{taskId:'a',expected:inspectionVersion(task)}),/TASK_INSPECTION_STALE/)
})

test('inspection never wakes paused or cancelled tasks, or ordinary waits and long running tools',async t=>{
  const {taskInspectionReason,inspectionVersion}=await import('../src/tasks/inspection.js')
  const f=await fixture(t);await f.plan()
  const task=await f.query('task.get',{taskId:'a'})
  assert.equal(taskInspectionReason({...task,drained:false}),'execution-absent')
  assert.equal(taskInspectionReason({...task,drained:false},{inflight:true}),undefined)
  assert.equal(taskInspectionReason({...task,drained:false,sessionFailure:{code:'TASK_SESSION_DRAIN_FAILED'}},{inflight:true}),'drain-failed')
  assert.equal(taskInspectionReason({...task,lastDecision:{action:'wait',summary:'wait for external event'}}),undefined)
  for(const control of ['paused','cancelled']){
    await f.command('task.control',{taskId:'a',control})
    const current=await f.query('task.get',{taskId:'a'})
    const result=await f.command('task.inspect',{taskId:'a',expected:inspectionVersion(current)})
    assert.equal(result.result.inspected,false)
  }
  assert.equal((await f.query('router.inbox',{conversationId:f.conversationId})).filter(e=>e.kind==='task.inspection').length,0)
})

test('Router recovery retry budgets and exponential backoff persist across restart',async t=>{
  const f=await fixture(t)
  for(let i=1;i<=3;i++){
    const before=Date.now()
    await f.command('router.recovery-attempt',{conversationId:f.conversationId,generation:f.generation,key:'pending-batch'})
    await f.reopen()
    const retry=(await f.query('router.get',{conversationId:f.conversationId})).recoveryRetry
    assert.equal(retry.attempts,i)
    assert.equal(retry.exhausted,i===3)
    assert.ok(Date.parse(retry.nextAttemptAt)>=before+(i===3?300000:5000*6**(i-1)))
  }
  await f.command('router.recovery-attempt',{conversationId:f.conversationId,generation:f.generation,key:'new-input'})
  assert.equal((await f.query('router.get',{conversationId:f.conversationId})).recoveryRetry.attempts,1)
})

test('new authenticated task revisions invalidate an older inspection execution and reply binding',async t=>{
  const {inspectionVersion}=await import('../src/tasks/inspection.js')
  const {blockedReplyId,currentOutcomeBinding}=await import('../src/channels/router-task-context.js')
  const f=await fixture(t);await f.plan()
  const claim=(await f.command('task.claim',{taskId:'a'})).result
  await f.command('task.interrupted',{binding:claim.binding,summary:'Provider failed',technicalFailure:{code:'TASK_PI_PROVIDER_ERROR',phase:'decision'}})
  await f.command('wake.ack',{binding:claim.binding,wakeIds:claim.wakeIds});await f.command('task.drained',{binding:claim.binding})
  let task=await f.query('task.get',{taskId:'a'})
  await f.command('task.inspect',{taskId:'a',expected:inspectionVersion(task)})
  const event=(await f.query('router.inbox',{conversationId:f.conversationId})).find(row=>row.kind==='task.inspection')
  task=await f.query('task.get',{taskId:'a'})
  const blockedBinding=currentOutcomeBinding(task,event.taskEvent,f.conversationId)
  assert.ok(blockedBinding);assert.equal(event.trackOutcome,true)
  await assert.rejects(f.command('task.claim',{taskId:'a'}),/TASK_INSPECTION_ROUTER_REQUIRED/)
  await f.command('task.revise',{taskId:'a',request:'Actual new instructions with retained original receipts',expectedRequirementRevision:task.requirementRevision,expectedControlRevision:task.controlRevision})
  task=await f.query('task.get',{taskId:'a'})
  assert.equal(task.inspection.pending,false);assert.equal(task.inspection.resolution,'state-changed')
  const original=await f.query('source.get',{sourceId:f.sourceId})
  await assert.rejects(f.command('notification.prepare',{notificationId:blockedReplyId(f.conversationId,event.taskEventId),kind:'router-reply',requirementRevision:blockedBinding.requirementRevision,routerGeneration:f.generation,
    payload:{conversationId:f.conversationId,sourceId:original.sourceId,sourceVersion:original.version,sourceRef:{messageId:original.messageId,messageVersion:original.version,actorId:original.actorId},text:'The old turn stopped.',blockedBinding}}),/ROUTER_TASK_OUTCOME_REPLY_STALE/)
  await f.command('router.settle',{conversationId:f.conversationId,generation:f.generation,operationId:'settle-stale-inspection',eventIds:[event.id]})
  const [settled]=await f.query('router.batch-events',{conversationId:f.conversationId,eventIds:[event.id]})
  assert.equal(settled.outcomeDisposition.kind,'superseded')
  assert.ok((await f.command('task.claim',{taskId:'a'})).result.binding.leaseEpoch>claim.binding.leaseEpoch)
})

test('historical waits do not schedule new inspection after the old interval or across restart',async t=>{
  const {inspectionVersion,taskInspectionReason}=await import('../src/tasks/inspection.js')
  const day=24*60*60*1000
  t.mock.timers.enable({apis:['Date'],now:Date.now()-2*day})
  const f=await fixture(t);await f.plan()
  const claim=(await f.command('task.claim',{taskId:'a'})).result
  await f.command('task.wait',{binding:claim.binding,action:'wait',summary:'Historical wait for input',decision:{action:'wait',summary:'Historical wait for input',until:new Date(Date.now()+day).toISOString()}})
  await f.command('wake.ack',{binding:claim.binding,wakeIds:claim.wakeIds})
  await f.command('task.drained',{binding:claim.binding})
  t.mock.timers.tick(2*day)
  await f.reopen()
  const task=await f.query('task.get',{taskId:'a'})
  assert.equal(task.lastDecision.action,'wait')
  assert.equal(task.leaseEpoch,claim.binding.leaseEpoch)
  assert.equal(taskInspectionReason(task),undefined)
  assert.equal((await f.command('task.inspect',{taskId:'a',expected:inspectionVersion(task)})).result.inspected,false)
  assert.ok((await f.query('wake.list',{taskId:'a'})).every(w=>w.state==='acked'))
  assert.equal((await f.query('router.inbox',{conversationId:f.conversationId})).filter(e=>e.kind==='task.inspection').length,0)
})


test('new triage conclusions are frozen, bound, reply-independent and idempotent across restart; legacy rows stay unchanged',async t=>{
 const f=await fixture(t)
 const sources=[]
 for(const [index,assignment,reply,needsHandling] of [[0,'explicit',true,true],[1,'uncertain',false,true],[2,'explicit',true,false],[3,null,false,true]]){
  const source={sourceId:'handoff-'+index,groupId:f.conversationId,messageId:'handoff-message-'+index,version:1,actorId:'alice',text:'Synthetic original '+index,quote:{messageId:'quote',actorId:'bob',text:'Original quote'},resources:[{id:'synthetic-attachment',name:'reference.txt'}]}
  await f.command('source.record-direct',{source,conversation:{conversationId:f.conversationId}})
  sources.push({sourceId:source.sourceId,messageVersion:1,needsHandling,reason:'Independent triage assessment',...reply?{reply:'我先核对一下。'}:{},...assignment?{handoff:{assignment,summary:'分诊参考：核对已有事项，保留受话对象的不确定性。'}}:{}})
 }
 await f.command('triage.commit',{conversationId:f.conversationId,dispositions:sources})
 const before=await f.query('router.inbox',{conversationId:f.conversationId})
 assert.equal(before.length,3);assert.equal(before[0].triageConclusion.assignment,'explicit');assert.equal(before[1].triageConclusion.assignment,'uncertain')
 assert.equal(before[0].triageReply.payload.text,'我先核对一下。');assert.equal(before[1].triageReply,undefined)
 assert.equal(before[2].triageConclusion,undefined);assert.equal(Object.hasOwn(before[2],'triageDecisionId'),false)
 assert.equal(before[0].source.quote.text,'Original quote');assert.equal(before[0].source.resources[0].name,'reference.txt')
 await f.command('triage.commit',{conversationId:f.conversationId,dispositions:sources});await f.reopen()
 assert.deepEqual(await f.query('router.inbox',{conversationId:f.conversationId}),before)
 assert.equal((await f.query('notification.list')).filter(n=>n.kind==='triage-reply').length,2)
 await assert.rejects(f.command('triage.commit',{conversationId:'foreign',dispositions:[sources[0]]}),/ROUTER_CONVERSATION_SCOPE/)
 await assert.rejects(f.command('triage.commit',{dispositions:[{...sources[0],messageVersion:2}]}),/ROUTER_SOURCE_STALE/)
 await assert.rejects(f.command('triage.commit',{dispositions:[{...sources[0],handoff:{...sources[0].handoff,summary:'Changed'}}]}),/ROUTER_TRIAGE_CONFLICT/)
 const {DatabaseSync}=await import('node:sqlite')
 using db=new DatabaseSync(f.dbPath)
 const legacyId='triage:handoff-3',legacy=db.prepare('SELECT body FROM dynamic_triage WHERE id=?').get(legacyId).body,changedLegacy=JSON.parse(legacy)
 changedLegacy.decision.handoff={assignment:'explicit',summary:'Must not enrich an already queued legacy packet'}
 db.prepare('UPDATE dynamic_triage SET body=? WHERE id=?').run(JSON.stringify(changedLegacy),legacyId)
 assert.deepEqual((await f.query('router.inbox',{conversationId:f.conversationId}))[2],before[2])
 db.prepare('UPDATE dynamic_triage SET body=? WHERE id=?').run(legacy,legacyId)
 const id=before[0].triageDecisionId,original=JSON.parse(db.prepare('SELECT body FROM dynamic_triage WHERE id=?').get(id).body)
 for(const edit of [r=>r.conversationId='foreign',r=>r.messageVersion=2,r=>r.decision.sourceId='foreign',r=>r.decision.needsHandling=false]){
  const altered=structuredClone(original);edit(altered);db.prepare('UPDATE dynamic_triage SET body=? WHERE id=?').run(JSON.stringify(altered),id)
  await assert.rejects(f.query('router.inbox',{conversationId:f.conversationId}),/ROUTER_TRIAGE_BINDING_INVALID/)
 }
 db.prepare('UPDATE dynamic_triage SET body=? WHERE id=?').run(JSON.stringify(original),id)
 assert.deepEqual(await f.query('router.inbox',{conversationId:f.conversationId}),before)
})

test('Router persists faithful handoffs against verified sources and task revisions',async t=>{
 const f=await fixture(t),{conversationId,generation,sourceId}=f
 const first='Verify A using the available evidence.'
 await f.plan({tasks:[{taskId:'a',request:'A Router guess not sent to execution.',handoff:first}],dependencies:[]})
 const original=await f.query('source.get',{sourceId})
 const task=await f.query('task.get',{taskId:'a'})
 assert.equal(task.request,first)
 assert.deepEqual(task.metadata.routerHandoffs,[{id:'original-plan',sourceId,messageVersion:1,requirementRevision:1,contextRevision:0,text:first}])
 const delta='new-scope', second='Keep the original scope and do not write to the service.'
 await f.command('source.record-direct',{source:{sourceId:delta,groupId:conversationId,messageId:'new-user-message',actorId:'alice',version:1,text:'Raw correction goes only in the sender ledger.'},conversation:{conversationId}})
 const action={conversationId,generation,sourceId:delta,messageVersion:1,operationId:'append-scope',kind:'task.supplement',inputSource:true,handoff:second,action:{taskId:'a',messageId:'append-scope',text:'Router guesses extra work.',expectedRequirementRevision:1,expectedControlRevision:1}}
 await assert.rejects(f.command('router.task-action',{...action,messageVersion:2}),{code:'ROUTER_SOURCE_STALE'})
 await f.command('router.task-action',action)
 await f.command('router.task-action',action)
 const revised=await f.query('task.get',{taskId:'a'})
 assert.equal(revised.metadata.routerInputPolicy,'faithful-handoff-v1')
 assert.deepEqual(revised.metadata.routerHandoffs,[...task.metadata.routerHandoffs,{id:'append-scope',sourceId:delta,messageVersion:1,requirementRevision:1,contextRevision:1,text:second}])
 assert.equal(revised.currentInput.text,second)
 assert.deepEqual(await f.query('source.get',{sourceId}),original)
})

for(const retracted of [false,true])test('outcome review excludes '+(retracted?'retracted':'superseded')+' handoffs',async t=>{
 const f=await fixture(t,{channel:'im'}),{conversationId,generation}=f
 await f.plan({tasks:[{taskId:'a',handoff:'Verify A using the available evidence.'}],dependencies:[]})
 const source=(sourceId,version,text,extra={})=>({sourceId,groupId:conversationId,messageId:'extra-material',actorId:'alice',version,channel:'im',text,...extra})
 await f.command('source.record-direct',{routeDirect:true,source:source('extra-v1',1,'Check a provisional sample.')})
 await f.command('router.task-action',{conversationId,generation,sourceId:'extra-v1',messageVersion:1,
  operationId:'supplement-for-review',kind:'task.supplement',handoff:'Verify the provisional sample as well.',
  action:{taskId:'a',messageId:'supplement-for-review',expectedRequirementRevision:1,expectedControlRevision:1}})
 const {event}=await f.complete()
 const routed=(await f.query('router.inbox',{conversationId})).find(row=>row.taskEventId===event.id)
 const snapshot=()=>f.query('router.assessment-input',{conversationId,eventId:routed.id})
 const current=await snapshot()
 assert.equal(current.evidence.workHandoff,'Verify the provisional sample as well.')
 await f.command('source.record-direct',{routeDirect:true,source:source('extra-v2',2,retracted?'[消息已撤回]':'The sample is no longer in scope.',retracted?{retracted:true}:{})})
 const next=await snapshot()
 assert.equal(next.evidence.workHandoff,'Verify A using the available evidence.')
 assert.deepEqual(next.evidence.updates,[])
 assert.notEqual(next.key,current.key)
})

test('legacy Router task handoff binds original sources and strips subjective supplemental text at the Host sink',async t=>{
 const f=await fixture(t);await f.plan({dependencies:[],tasks:[{taskId:'a',title:'ROUTER_GUESS',request:'ROUTER_GUESS',requirements:['ROUTER_GUESS']}]})
 let task=await f.query('task.get',{taskId:'a'});assert.equal(task.metadata.routerInputPolicy,'source-only-v1')
 await f.command('source.record-direct',{source:{sourceId:'real-supplement',groupId:f.conversationId,messageId:'next',actorId:'alice',version:1,text:'继续原任务，只读查看原来五分钟日志，输出范围并脱敏'},conversation:{conversationId:f.conversationId}})
 await f.command('router.task-action',{conversationId:f.conversationId,generation:f.generation,sourceId:'real-supplement',messageVersion:1,operationId:'faithful-delta',kind:'task.supplement',action:{taskId:'a',messageId:'faithful-delta',text:'ROUTER_GUESS: try a new host and enlarge the investigation',expectedRequirementRevision:task.requirementRevision,expectedControlRevision:task.controlRevision}})
 task=await f.query('task.get',{taskId:'a'});assert.equal(task.currentInput.text,'继续原任务，只读查看原来五分钟日志，输出范围并脱敏');assert.equal(task.supplements.at(-1).text,task.currentInput.text)
 assert.ok(task.sourceRefs.includes('real-supplement'))
 await f.command('source.record-direct',{source:{sourceId:'other-room',groupId:'other',messageId:'foreign',actorId:'bob',version:1,text:'Foreign context'},conversation:{conversationId:'other'}})
 await assert.rejects(f.command('router.plan',{conversationId:f.conversationId,generation:f.generation,sourceId:f.sourceId,messageVersion:1,operationId:'foreign-context',tasks:[{taskId:'foreign-task',request:'No',sourceRefs:['other-room']}],dependencies:[]}),/CONVERSATION_SCOPE/)
})

test('held review shows both the original arrangement and changed live dependencies',async t=>{
  const f=await fixture(t,{channel:'chat-room'}),{command,query,conversationId,generation,sourceId}=f
  await f.plan({tasks:['a','b','c'].map(taskId=>({taskId,request:'Check '+taskId,ownerActorId:'alice',groupId:conversationId})),dependencies:[]})
  const seed=await query('source.get',{sourceId})
  await command('router.settle',{conversationId,generation,operationId:'settle-seed',eventIds:[seed.routeReceipt.eventId]})
  const addSource=async(id,text)=>(await command('source.record-direct',{routeDirect:true,source:{sourceId:id,groupId:conversationId,messageId:id,actorId:'alice',version:1,channel:'chat-room',text}})).result.source
  const original=await addSource('original-order','B waits for A'),eventId=original.routeReceipt.eventId,handoffId='hold-arrangement'
  const arrange=(source,generation,expectedArrangementRevision,prerequisiteTaskId)=>command('router.task-action',{
    conversationId,generation,sourceId:source.sourceId,messageVersion:1,operationId:'arrange-'+source.sourceId,kind:'task.arrange',
    action:{taskId:'b',expectedArrangementRevision,expectedRequirementRevision:1,expectedControlRevision:1,dependencies:[{prerequisiteTaskId,condition:'Verification accepted'}]}
  })
  await arrange(original,generation,1,'a')
  const fresh=await addSource('revised-order','B now waits for C')
  const {activeSessionId}=await query('router.get',{conversationId})
  await command('router.handoff.recover',{conversationId,generation,sessionId:activeSessionId,handoffId,reason:'ROUTER_BATCH_NO_PROGRESS',unknownEventIds:[eventId],freshEventId:fresh.routeReceipt.eventId})
  const nextSessionId='router-generation-two'
  await command('router.candidate.commit',{conversationId,generation,handoffId,sessionId:nextSessionId,commitProof:{sessionId:nextSessionId,commitId:'fixture-commit'}})
  await command('router.publish',{conversationId,generation,handoffId})
  const candidate=()=>query('router.held-review.next',{conversationId,eventId,includeReviewed:true})
  const before=await candidate(),task=before.evidence.tasks[0]
  assert.equal(task.eligible,true)
  assert.equal(task.arrangementRevision,2)
  assert.equal(task.dependencies[0].prerequisiteTaskId,'a')
  assert.equal(task.sourceArrangement.arrangementRevision,2)
  assert.deepEqual(task.sourceArrangement.dependencies,task.dependencies)
  const review={conversationId,generation:generation+1,eventId,handoffId,sourceId:original.sourceId,messageVersion:1,reviewCount:before.reviewCount}
  await command('router.held-review.record',{...review,decision:'defer'})
  await assert.rejects(command('router.held-review.record',{...review,decision:'defer'}),/ROUTER_HELD_REVIEW_STALE/)
  await arrange(fresh,generation+1,2,'c')
  const after=await candidate(),updated=after.evidence.tasks[0]
  assert.equal(updated.arrangementRevision,3)
  assert.equal(updated.dependencies[0].prerequisiteTaskId,'c')
  assert.equal(updated.dependencies[0].authorizationSourceId,fresh.sourceId)
  assert.deepEqual(updated.sourceArrangement,task.sourceArrangement)
  const processed={...review,reviewCount:after.reviewCount,decision:'processed',evidenceId:'b',coverage:'The original arrangement matched A; C is a later authorized change.'}
  const {createHash}=await import('node:crypto')
  const evidenceHash=evidence=>createHash('sha256').update(JSON.stringify(evidence)).digest('hex')
  await assert.rejects(command('router.held-review.record',{...processed,evidenceHash:evidenceHash(before.evidence)}),/ROUTER_HELD_REVIEW_STALE/)
  await command('router.held-review.record',{...processed,evidenceHash:evidenceHash(after.evidence)})
  const [event]=await query('router.batch-events',{conversationId,eventIds:[eventId]})
  assert.equal(event.state,'consumed')
  assert.deepEqual(event.heldReviews.map(item=>item.decision),['defer','processed'])
  assert.equal((await query('task.get',{taskId:'b'})).status,'active')
})

for(const kind of ['task.resume','task.revise','task.reopen','task.control','task.arrange'])test('source-only execution projection covers Router '+kind,async t=>{
 const {executionContext}=await import('../src/tasks/execution-context.js')
 const f=await fixture(t);await f.plan({tasks:[{taskId:'a',request:'ROUTER_GUESS',objective:'ROUTER_GUESS',requirements:['ROUTER_GUESS']}],dependencies:[]})
 const before=await f.query('task.get',{taskId:'a'})
 const action={taskId:'a',expectedRequirementRevision:before.requirementRevision,expectedControlRevision:before.controlRevision,text:'ROUTER_GUESS',reason:'ROUTER_GUESS',...(kind==='task.control'?{control:'active'}:{}),...(['task.revise','task.reopen'].includes(kind)?{request:'ROUTER_GUESS',objective:'ROUTER_GUESS',requirements:['ROUTER_GUESS']}:{}),...(kind==='task.arrange'?{dependencies:[],expectedArrangementRevision:1}:{})}
 await f.command('router.task-action',{conversationId:f.conversationId,generation:f.generation,operationId:'variant-'+kind,sourceId:f.sourceId,messageVersion:1,kind,action,inputSource:false})
 const task=await f.query('task.get',{taskId:'a'}),source=await f.query('source.get',{sourceId:f.sourceId})
 const body=executionContext({task,sources:[source]})
 assert.doesNotMatch(JSON.stringify(body),/ROUTER_GUESS/);assert.equal(body.sources[0].text,source.text);assert.equal(task.currentInput,undefined,'source-less scheduling does not invent a new user utterance')
})

test('creation context references and exact source selection cannot be replaced by model metadata',async t=>{
 const {executionContext}=await import('../src/tasks/execution-context.js'),f=await fixture(t)
 await f.command('source.record-direct',{source:{sourceId:'extra-context',groupId:f.conversationId,messageId:'context',actorId:'alice',version:1,text:'Still use the original read-only limit',quote:{text:'Original quoted evidence'},resources:[{id:'synthetic-attachment',name:'evidence.txt'}]},conversation:{conversationId:f.conversationId}})
 await f.plan({tasks:[{taskId:'a',request:'ROUTER_GUESS',quote:'First verify A',sourceRefs:['extra-context'],metadata:{routerSourceSelection:{quote:'ROUTER_GUESS'}}}],dependencies:[]})
 const task=await f.query('task.get',{taskId:'a'}),sources=await Promise.all(task.sourceRefs.map(sourceId=>f.query('source.get',{sourceId})))
 const body=executionContext({task,sources})
 assert.equal(body.task.sourceSelection.quote,'First verify A');assert.equal(body.task.sourceSelection.sourceId,f.sourceId);assert.doesNotMatch(JSON.stringify(body),/ROUTER_GUESS/)
 assert.ok(body.sources.some(row=>row.text==='Still use the original read-only limit'&&row.resources[0].name==='evidence.txt'))
})

test('Host internal system dispatch keeps its own text and is not reclassified as human input',async t=>{
 const {executionContext}=await import('../src/tasks/execution-context.js'),f=await fixture(t)
 await f.command('source.record-direct',{source:{sourceId:'system-dispatch',groupId:f.conversationId,messageId:'system-tick',actorId:'system',channel:'internal',version:1,text:'Recorded scheduled event'},conversation:{conversationId:f.conversationId}})
 await f.command('router.plan',{conversationId:f.conversationId,generation:f.generation,sourceId:'system-dispatch',messageVersion:1,operationId:'system-plan',tasks:[{taskId:'scheduled',request:'System-owned scheduled query'}],dependencies:[]})
 await f.command('router.task-action',{conversationId:f.conversationId,generation:f.generation,sourceId:'system-dispatch',messageVersion:1,operationId:'system-resume',inputSource:false,kind:'task.resume',action:{taskId:'scheduled',expectedRequirementRevision:1,expectedControlRevision:1,text:'System-owned continuation'}})
 const task=await f.query('task.get',{taskId:'scheduled'}),body=executionContext({task,sources:[await f.query('source.get',{sourceId:'system-dispatch'})]})
 assert.equal(task.metadata.routerInputPolicy,undefined);assert.equal(body.task.request,'System-owned scheduled query');assert.equal(body.updates[0].text,'System-owned continuation');assert.equal(body.sources[0].channel,'internal')
})

test('new notification cannot mix task A completion and task B attachments with a shared source and distinct owners',async t=>{
 const {completionReplyId}=await import('../src/channels/router-task-context.js'),f=await fixture(t)
 await f.plan({tasks:[{taskId:'a',request:'Synthetic A'}],dependencies:[]})
 await f.command('source.record-direct',{source:{sourceId:'bob-source',groupId:f.conversationId,messageId:'bob-request',actorId:'bob',version:1,text:'Synthetic B'},conversation:{conversationId:f.conversationId}})
 await f.plan({sourceId:'bob-source',operationId:'bob-plan',tasks:[{taskId:'b',request:'Synthetic B',sourceRefs:[f.sourceId]}],dependencies:[]})
 const completed=await f.complete('a');await f.complete('b')
 const a=await f.query('task.get',{taskId:'a'}),b=await f.query('task.get',{taskId:'b'})
 assert.equal(a.ownerActorId,'alice');assert.equal(b.ownerActorId,'bob');assert.ok(b.sourceRefs.includes(f.sourceId))
 const binding={eventId:completed.event.id,taskId:'a',commandId:a.completion.commandId,requirementRevision:a.requirementRevision,controlRevision:a.controlRevision}
 const args={notificationId:completionReplyId(f.conversationId,completed.event.id,f.sourceId,1),routerGeneration:f.generation,taskId:'b',requirementRevision:b.requirementRevision,kind:'status',payload:{conversationId:f.conversationId,sourceId:f.sourceId,sourceVersion:1,text:'Synthetic attachment result',completionBinding:binding,taskDelivery:{taskId:'b',requirementRevision:b.requirementRevision,artifactIds:['b-file']}}}
 const before=await f.query('notification.list')
 await assert.rejects(f.command('notification.prepare',args),{code:'TASK_DELIVERY_COMPLETION_MISMATCH'})
 assert.deepEqual(await f.query('notification.list'),before,'no frozen notice or outbox effect exists for the mismatch')
})

test('execution waits stay internal; final blocked and completion each enter Router once across restart',async t=>{
 const f=await fixture(t);await f.plan()
 const before=await f.query('router.inbox',{conversationId:f.conversationId})
 const claim=(await f.command('task.claim',{taskId:'a'})).result
 const args={binding:claim.binding,action:'wait',summary:'Internal checkpoint',evidence:['Local state'],limitations:[]}
 await assert.rejects(f.command('task.wait',{...args,question:'Which target?',humanRequest:{requestId:'forbidden-question',audience:'requester'}}),{code:'TASK_QUESTION_DISABLED'})
 assert.equal((await f.query('task.get',{taskId:'a'})).humanRequests?.length??0,0)
 await f.command('task.wait',args,'internal-wait')
 assert.deepEqual(await f.query('router.inbox',{conversationId:f.conversationId}),before)
 assert.ok((await f.query('task.events')).events.some(event=>event.commandId==='internal-wait'),'internal lifecycle audit is retained')
 await f.command('task.wait',{...args,action:'blocked',summary:'Stopped: required target missing',limitations:['No safe authorized path']},'final-blocked')
 await f.command('task.wait',{...args,action:'blocked',summary:'Stopped: required target missing',limitations:['No safe authorized path']},'final-blocked')
 const blocked=(await f.query('router.inbox',{conversationId:f.conversationId})).filter(event=>event.kind==='task.blocked')
 assert.equal(blocked.length,1);assert.equal(blocked[0].taskEvent.result.summary,'Stopped: required target missing')
 await f.command('task.complete',{binding:claim.binding,summary:'Verified result',result:{evidence:['Proof'],limitations:[]}},'final-complete')
 await f.command('task.complete',{binding:claim.binding,summary:'Verified result',result:{evidence:['Proof'],limitations:[]}},'final-complete')
 await f.reopen()
 assert.equal((await f.query('router.inbox',{conversationId:f.conversationId})).filter(event=>event.kind==='task.completed').length,1)
})


test('an unresolved stopped execution keeps one inspection event rather than duplicate final notices',async t=>{
 const f=await fixture(t);await f.plan()
 const claim=(await f.command('task.claim',{taskId:'a'})).result
 await f.command('task.wait',{binding:claim.binding,action:'blocked',summary:'Effect unresolved',evidence:[],limitations:['TASK_EFFECT_UNCERTAIN_NO_REPLAY']},'held-final')
 assert.equal((await f.query('router.inbox',{conversationId:f.conversationId})).filter(event=>event.kind==='task.blocked').length,0)
 const task=await f.query('task.get',{taskId:'a'})
 const expected=Object.fromEntries(['requirementRevision','controlRevision','contextRevision','leaseEpoch','drained','recovering'].map(key=>[key,task[key]??(key==='contextRevision'?0:null)]))
 await f.command('task.inspect',{taskId:'a',expected},'inspect-held-final')
 await f.command('task.inspect',{taskId:'a',expected},'inspect-held-final-again')
 assert.equal((await f.query('router.inbox',{conversationId:f.conversationId})).filter(event=>event.kind==='task.inspection').length,1)
})

test('结果巡检按事件区分排队、未回报和已经失效的结果',async t=>{
  const f=await fixture(t,{channel:'chat-room'});await f.plan()
  const {event}=await f.complete()
  const inspect=overdueBefore=>f.query('router.outcome-inspection',{overdueBefore})
  const old='2000-01-01T00:00:00.000Z',future='2100-01-01T00:00:00.000Z'
  assert.deepEqual(await inspect(old),[])
  assert.deepEqual((await inspect(future)).map(({taskEventId,code})=>({taskEventId,code})),[{taskEventId:event.id,code:'ROUTER_OUTCOME_OVERDUE'}])
  const inbox=(await f.query('router.inbox',{conversationId:f.conversationId})).find(row=>row.taskEventId===event.id)
  const beforeTask=await f.query('task.get',{taskId:'a'})
  await f.command('router.settle',{conversationId:f.conversationId,generation:f.generation,operationId:'settle-without-report',eventIds:[inbox.id]})
  assert.deepEqual((await inspect(old)).map(row=>row.code),['ROUTER_OUTCOME_NOT_REPORTED'])
  assert.deepEqual(await f.query('task.get',{taskId:'a'}),beforeTask)
  assert.deepEqual(await f.query('notification.list'),[])
  await f.reopen()
  assert.equal((await inspect(old))[0].taskEventId,event.id)
  await f.command('source.record-direct',{source:{sourceId:'retracted-result-source',groupId:f.conversationId,messageId:'user-order',actorId:'alice',version:2,text:'撤回',retracted:true}})
  assert.deepEqual(await inspect(future),[])
})

test('上轮已冻结但未确认送达的通知，不能抵本轮已隔离的结果',async t=>{
  const {completionReplyId}=await import('../src/channels/router-task-context.js')
  const f=await fixture(t,{channel:'chat-room'});await f.plan({tasks:[{taskId:'a',request:'Verify A'}],dependencies:[]})
  const cutoff='2000-01-01T00:00:00.000Z'
  const inspect=()=>f.query('router.outcome-inspection',{overdueBefore:cutoff})
  const {event:first}=await f.complete()
  const notificationId=completionReplyId(f.conversationId,first.id,f.sourceId,1)
  const binding={eventId:first.id,taskId:'a',commandId:first.commandId,requirementRevision:first.requirementRevision,controlRevision:first.controlRevision}
  await f.command('notification.prepare',{notificationId,kind:'router-reply',routerGeneration:f.generation,requirementRevision:first.requirementRevision,
    payload:{conversationId:f.conversationId,sourceId:f.sourceId,sourceVersion:1,sourceRef:{messageId:'user-order',messageVersion:1,actorId:'alice'},text:'First result',completionBinding:binding}})
  await f.command('notification.start',{notificationId});await f.reopen()
  const unknown=await f.query('notification.get',{notificationId});assert.equal(unknown.state,'unknown')
  assert.deepEqual(await f.query('router.outcome-inspection',{overdueBefore:'2100-01-01T00:00:00.000Z'}),[])
  await f.command('task.reopen',{taskId:'a',expectedRequirementRevision:1,objective:'Verify the updated sample'})
  const {event:latest}=await f.complete()
  const fresh=(await f.command('source.record-direct',{routeDirect:true,source:{sourceId:'new-independent',groupId:f.conversationId,messageId:'another-message',actorId:'alice',version:1,channel:'chat-room',text:'Independent question'}})).result.source
  const rows=await f.query('router.inbox',{conversationId:f.conversationId})
  const event=rows.find(row=>row.taskEventId===latest.id),unrelated=rows.find(row=>row.sourceId===f.sourceId)
  await f.command('router.handoff.recover',{conversationId:f.conversationId,sessionId:'router-generation-one',generation:f.generation,handoffId:'result-hold',
    reason:'ROUTER_BATCH_NO_PROGRESS',unknownEventIds:[event.id,unrelated.id],freshEventId:rows.find(row=>row.sourceId===fresh.sourceId).id})
  assert.deepEqual((await inspect()).map(({taskEventId,code})=>({taskEventId,code})),[{taskEventId:latest.id,code:'ROUTER_OUTCOME_HELD'}])
  assert.deepEqual(await f.query('notification.get',{notificationId}),unknown)
  assert.equal((await f.query('router.batch-events',{conversationId:f.conversationId,eventIds:[event.id]}))[0].state,'pending')
})

test('peer wait audit uses accepted current parks and reminds Router just once for a lost peer',async t=>{
 const f=await fixture(t,{channel:'im'}),{command,query,conversationId,generation}=f
 const role=(taskId,workRole,reportsFinal)=>({taskId,request:'Fixture '+taskId,workRole,reportsFinal})
 await f.plan({tasks:[role('a','development',true),role('b','verification',false)],dependencies:[]})
 const claim=(await command('task.claim',{taskId:'a'})).result
 const send=(await command('task.peer.send',{binding:claim.binding,taskId:'b',messageId:'wait-a',text:'Check the candidate'})).result
 assert.deepEqual(await query('router.peer-waits.observe',{}),[])
 const {peerWaitReceiptId}=await import('../src/tasks/peer-work.js')
 await command('task.peer.wait',{binding:claim.binding,receiptId:send.receiptId},peerWaitReceiptId('a',claim.binding.leaseEpoch,send.receiptId))
 await command('wake.ack',{binding:claim.binding,wakeIds:claim.wakeIds})
 await command('task.drained',{binding:claim.binding})
 await f.reopen()
 const [waiting]=await query('router.peer-waits.observe',{})
 assert.equal(waiting.taskId,'a')
 assert.equal(waiting.targetTaskId,'b')
 assert.equal(waiting.eventId,send.messageId)
 assert.equal(waiting.reason,undefined)
 const now=Date.now()+120000
 const gaps=async()=>(await query('router.inbox',{conversationId})).filter(x=>x.selfCheck?.peerWaitGap)
 await command('router.self-check.tick',{now})
 assert.deepEqual(await gaps(),[])
 await command('task.control',{taskId:'b',control:'cancelled',expectedControlRevision:1})
 await command('router.self-check.tick',{now:now+60000})
 const [gap]=await gaps()
 assert.equal(gap.selfCheck.peerWaitGap.reason,'peer-unavailable')
 assert.deepEqual(gap.selfCheck.taskIds,['a'])
 const task=await query('task.get',{taskId:'a'})
 const lookup=(await command('router.lookup.submit',{conversationId,generation,selfCheckEventId:gap.id,
   taskIds:['a'],operationId:'peer-wait-lookup'})).result.lookup
 const {taskId,status,requirementRevision,controlRevision,leaseEpoch,contextRevision=0,runSequence=0}=task
 const done=(await command('router.lookup.complete',{conversationId,lookupId:lookup.id,status:'completed',
   summary:'No peer can continue this check',limitations:[],snapshots:[{taskId,status,requirementRevision,controlRevision,leaseEpoch,contextRevision,runSequence}]})).result.event
 await command('router.settle',{conversationId,generation,eventIds:[gap.id],operationId:'settle-peer-wait-reminder'})
 await command('router.self-check.tick',{now:now+120000})
 assert.equal((await gaps()).length,0)
 assert.equal((await query('router.peer-waits.observe',{}))[0].reason,'peer-unavailable')
 assert.equal((await query('task.get',{taskId:'a'})).status,'active')
 const resumed=(await command('router.self-check.continue',{conversationId,generation,eventId:done.id,taskId:'a',
   kind:'resume',operationId:'resume-peer-gap',expectedRequirementRevision:requirementRevision,expectedControlRevision:controlRevision})).result
 assert.equal(resumed.task.sessionId,task.sessionId)
 assert.ok(resumed.wakeId)
 assert.deepEqual(await query('router.peer-waits.observe',{}),[])
})

test('peer queue is durable, idempotent and refuses other work groups',async t=>{
 const f=await fixture(t,{channel:'im'}),{command,query,conversationId,sourceId,generation}=f
 const roleTask=(taskId,workRole,reportsFinal)=>({taskId,request:'Fixture '+taskId,workRole,reportsFinal})
 await f.plan({tasks:[roleTask('a','development',false),roleTask('b','verification',true)],dependencies:[]})
 await f.plan({operationId:'independent-plan',tasks:[roleTask('other','verification',true)],dependencies:[]})
 const claimed=(await command('task.claim',{taskId:'a'})).result
 const message={binding:claimed.binding,taskId:'b',messageId:'handoff-1',text:'candidate rev 1'}
 await assert.rejects(command('task.peer.send',{...message,taskId:'other'}),{code:'TASK_PEER_UNAVAILABLE'})
 const {result}=await command('task.peer.send',message)
 const duplicate=await command('task.peer.send',message)
 assert.equal(result.messageId,duplicate.result.messageId)
 await assert.rejects(command('task.peer.send',{...message,text:'changed'}),{code:'TASK_PEER_MESSAGE_CONFLICT'})
 assert.equal((await command('task.peer.wait',{binding:claimed.binding,receiptId:result.receiptId})).result.parked,true)
 await command('wake.ack',{binding:claimed.binding,wakeIds:claimed.wakeIds})
 await command('task.drained',{binding:claimed.binding})
 await f.reopen()
 const inbox=await query('wake.list',{taskId:'b'}), peer=inbox.filter(row=>row.kind==='task.peer.message')
 assert.equal(peer.length,1);assert.equal(peer[0].payload.text,'candidate rev 1')
 assert.equal(peer[0].payload.senderTaskId,'a')
 const view=await query('task.peer.list',{taskId:'a',role:'verification'})
 assert.deepEqual(view.map(x=>x.taskId),['b'])
 assert.equal((await query('router.inbox',{conversationId})).filter(x=>x.kind.startsWith('task.peer')).length,0)
})

test('peer request is idempotent and rejects changed payload even with a same-role member',async t=>{
 const f=await fixture(t,{channel:'im'}),{command,query,conversationId}=f
 await f.plan({tasks:[
   {taskId:'a',request:'Prepare',workRole:'development',reportsFinal:true},
   {taskId:'b',request:'Check existing coverage',workRole:'verification',reportsFinal:false},
 ],dependencies:[]})
 const {binding}=(await command('task.claim',{taskId:'a'})).result
 assert.deepEqual((await query('task.peer.list',{taskId:'a',role:'verification'})).map(row=>row.taskId),['b'])
 const args={binding,requestId:'parallel-check',role:'verification',text:'Verify an independent surface'}
 const {result}=await command('task.peer.request',args)
 const duplicate=(await command('task.peer.request',args)).result
 assert.equal(result.status,'queued')
 assert.equal(duplicate.messageId,result.messageId)
 assert.equal(duplicate.receiptId,result.receiptId)
 await assert.rejects(command('task.peer.request',{...args,text:'Different scope'}),{code:'TASK_PEER_MESSAGE_CONFLICT'})
 const events=(await query('router.inbox',{conversationId})).filter(event=>event.kind==='task.peer.request')
 assert.equal(events.length,1)
 assert.equal(events[0].taskEvent.request.text,args.text)
})

test('Router peer decision settles and wakes atomically, without replaying or accepting another group',async t=>{
 const f=await fixture(t,{channel:'im'}),{command,query,conversationId}=f
 await f.plan({tasks:[
   {taskId:'requester',request:'Implement',workRole:'development',reportsFinal:true},
   {taskId:'member',request:'Verify',workRole:'verification',reportsFinal:false},
 ],dependencies:[]})
 await f.plan({operationId:'separate-team',tasks:[{taskId:'outsider',request:'Separate work'}],dependencies:[]})
 const {binding}=(await command('task.claim',{taskId:'requester'})).result
 await command('task.peer.request',{binding,requestId:'assist',role:'verification',text:'Need another check'})
 const event=(await query('router.inbox',{conversationId})).find(row=>row.kind==='task.peer.request')
 const {generation}=await query('router.get',{conversationId})
 const base={conversationId,generation,eventIds:[event.id]}
 await assert.rejects(command('router.settle',{...base,operationId:'no-decision'}),{code:'ROUTER_PEER_DECISION_REQUIRED'})
 await assert.rejects(command('router.settle',{...base,operationId:'wrong-member',
   peerRequestDecisions:[{eventId:event.id,kind:'reuse',peerTaskId:'outsider',reason:'Wrong group'}]}),{code:'ROUTER_PEER_DECISION_TARGET_STALE'})
 assert.equal((await query('router.batch-events',{conversationId,eventIds:[event.id]}))[0].state,'pending')
 const args={...base,operationId:'settle-peer',peerRequestDecisions:[{eventId:event.id,kind:'reuse',peerTaskId:'member',reason:'Independent check remains available'}]}
 await command('router.settle',args)
 await f.reopen()
 await command('router.settle',args)
 await assert.rejects(command('router.settle',{...args,operationId:'different-decision',
   peerRequestDecisions:[{eventId:event.id,kind:'decline',reason:'Changed after settling'}]}),{code:'ROUTER_PEER_DECISION_CONFLICT'})
 const wakes=(await query('wake.list',{taskId:'requester'})).filter(wake=>wake.kind==='task.peer.decision')
 assert.equal(wakes.length,1)
 assert.equal(wakes[0].payload.peerTaskId,'member')
 assert.equal(wakes[0].payload.requestId,'assist')
})

test('scheduled self-check must settle the matching pending standalone inspection',async t=>{
 const f=await fixture(t)
 const {STANDALONE_SELF_CHECK_SCOPE:conversationId}=await import('../src/channels/router-self-check.js')
 const {inspectionVersion}=await import('../src/tasks/inspection.js')
 const sourceId='web-origin'
 await f.command('source.record-direct',{source:{sourceId,groupId:'web-origin-group',messageId:'web-msg',actorId:'operator',version:1,channel:'web',text:'Check the available data'}})
 await f.command('router.ensure',{conversationId,sessionId:'standalone-router'})
 const {generation}=await f.query('router.get',{conversationId})
 const taskId='standalone-work'
 await f.command('task.create',{taskId,request:'Check the available data',ownerActorId:'operator',sourceRefs:[sourceId],metadata:{authorizationSourceId:sourceId}})
 await initializeMemoryTaskWorkspace(f.store,join(f.dbPath,'..','workspaces'),taskId)
 const claim=(await f.command('task.claim',{taskId})).result
 await f.command('task.interrupted',{binding:claim.binding,summary:'Fixture data unavailable',evidence:[],limitations:[]})
 await f.command('wake.ack',{binding:claim.binding,wakeIds:claim.wakeIds})
 await f.command('task.drained',{binding:claim.binding})
 let task=await f.query('task.get',{taskId})
 task=(await f.command('task.inspect',{taskId,expected:inspectionVersion(task),standalone:true})).result.task
 const old=(await f.query('router.inbox',{conversationId})).find(row=>row.kind==='task.inspection')
 assert.equal(old.state,'pending')
 const now=Date.now()
 await registerRoutineDue({...f,conversationId},[taskId],now+3600000)
 await f.command('router.self-check.tick',{now})
 await f.command('router.self-check.tick',{now:now+3600000})
 const review=(await f.query('router.inbox',{conversationId})).findLast(row=>row.kind==='router.self-check')
 const lookup=(await f.command('router.lookup.submit',{conversationId,generation,selfCheckEventId:review.id,taskIds:[taskId],operationId:'lookup'})).result.lookup
 const snapshots=[{taskId,status:task.status,requirementRevision:task.requirementRevision,controlRevision:task.controlRevision,leaseEpoch:task.leaseEpoch??0,runSequence:task.runSequence??0,contextRevision:task.contextRevision??0}]
 const done=(await f.command('router.lookup.complete',{conversationId,lookupId:lookup.id,status:'completed',summary:'A concrete next step',limitations:[],snapshots})).result.event
 const resume=(await f.command('router.self-check.continue',{conversationId,generation,eventId:done.id,taskId,kind:'resume',operationId:'resume',expectedRequirementRevision:task.requirementRevision,expectedControlRevision:task.controlRevision})).result
 assert.equal(resume.task.inspection.pending,false)
 assert.ok(resume.wakeId)
 assert.equal(resume.task.sessionId,task.sessionId)
 assert.equal(resume.task.controlRevision,task.controlRevision)
 const [row]=await f.query('router.batch-events',{conversationId,eventIds:[old.id]})
 assert.equal(row.state,'consumed')
 assert.deepEqual(row.inspectionDisposition,{kind:'resolved-by-task-action',operationId:'resume',inspectionKey:task.inspection.key})
 await f.command('router.self-check.tick',{now:now+7200000})
 assert.ok(!(await f.query('router.inbox',{conversationId})).some(event=>event.id===old.id))
})

for(const variant of ['valid','inspection','origin','support'])test('self-check resumes multi-author tasks only with valid sources: '+variant,async t=>{
 const revoked=variant==='origin'||variant==='support'?variant:null
 const f=await fixture(t,{channel:'im'})
 const support={sourceId:'source-bob',groupId:f.conversationId,messageId:'supporting-note',actorId:'bob',version:1,channel:'im',text:'Here is the current input for verification'}
 await f.command('source.record-direct',{source:support,conversation:{conversationId:f.conversationId}})
 await f.plan({tasks:[
   {taskId:'a',request:'Verify A',ownerActorId:'alice',groupId:f.conversationId,sourceRefs:[support.sourceId],metadata:{authorizationSourceId:f.sourceId}},
   {taskId:'b',request:'Produce B after verification',ownerActorId:'alice',groupId:f.conversationId},
 ]})
 async function idleA(interrupted=false){
  const claim=(await f.command('task.claim',{taskId:'a'})).result
  await f.command(interrupted?'task.interrupted':'task.wait',{binding:claim.binding,action:'blocked',summary:'Fixture data unavailable',evidence:[],limitations:[]})
  await f.command('wake.ack',{binding:claim.binding,wakeIds:claim.wakeIds})
  await f.command('task.drained',{binding:claim.binding})
  return f.query('task.get',{taskId:'a'})
 }
 let task=await idleA(variant==='inspection'),inspectionEvent
 if(variant==='inspection'){
  const {inspectionVersion}=await import('../src/tasks/inspection.js')
  task=(await f.command('task.inspect',{taskId:'a',expected:inspectionVersion(task)})).result.task
  inspectionEvent=(await f.query('router.inbox',{conversationId:f.conversationId})).find(row=>row.kind==='task.inspection')
  assert.equal(inspectionEvent.state,'pending')
 }
 const now=Date.now()
 await f.command('router.self-check.tick',{now})
 async function review(at){
  await registerRoutineDue(f,['a','b'],at)
  await f.command('router.self-check.tick',{now:at})
  const review=(await f.query('router.inbox',{conversationId:f.conversationId})).findLast(row=>row.kind==='router.self-check')
  assert.deepEqual(new Set(review.selfCheck.taskIds),new Set(['a','b']))
  const submitted=(await f.command('router.lookup.submit',{conversationId:f.conversationId,generation:f.generation,
    selfCheckEventId:review.id,taskIds:['a'],operationId:'review:'+at})).result.lookup
  const snapshots=[{taskId:'a',status:task.status,requirementRevision:task.requirementRevision,controlRevision:task.controlRevision,
    leaseEpoch:task.leaseEpoch??0,runSequence:task.runSequence??0,contextRevision:task.contextRevision??0}]
  const done=(await f.command('router.lookup.complete',{conversationId:f.conversationId,lookupId:submitted.id,status:'completed',
    summary:'A concrete next step is available',limitations:[],snapshots})).result.event
  return {conversationId:f.conversationId,generation:f.generation,eventId:done.id,taskId:'a',kind:'resume',
    operationId:'resume:'+at,expectedRequirementRevision:task.requirementRevision,expectedControlRevision:task.controlRevision}
 }
 const args=await review(now+3600000)
 if(revoked){
  const source=revoked==='support'?support:{groupId:f.conversationId,messageId:'user-order',actorId:'alice',channel:'im'}
  await f.command('source.record-direct',{source:{...source,sourceId:'retracted-v2',version:2,text:'[消息已撤回]',retracted:true}})
  const before=await f.query('wake.list',{taskId:'a'})
  await assert.rejects(f.command('router.self-check.continue',args),/CONTINUATION_SCOPE/)
  assert.deepEqual(await f.query('wake.list',{taskId:'a'}),before)
  return
 }
 await assert.rejects(f.command('router.self-check.continue',{...args,kind:'cancel'}),/NOT_QUIESCENT/)
 const result=(await f.command('router.self-check.continue',args)).result.task
 assert.equal(result.objective,task.objective)
 assert.equal(result.sessionId,task.sessionId)
 assert.equal(result.controlRevision,task.controlRevision)
 if(inspectionEvent){
  assert.equal(result.inspection.pending,false)
  const [settled]=await f.query('router.batch-events',{conversationId:f.conversationId,eventIds:[inspectionEvent.id]})
  assert.equal(settled.state,'consumed')
  assert.deepEqual(settled.inspectionDisposition,{kind:'resolved-by-task-action',operationId:args.operationId,inspectionKey:task.inspection.key})
 }
 const duplicate=async input=>(await f.command('router.self-check.continue',input)).result.status
 const existing=await f.query('wake.list',{taskId:'a'})
 assert.equal(await duplicate({...args,operationId:'already-enqueued'}),'already-continued')
 assert.deepEqual(await f.query('wake.list',{taskId:'a'}),existing)
 task=await idleA()
 const again=await review(now+7200000)
 assert.equal(await duplicate(again),'already-continued')
 await f.command('router.external-progress.follow-up',{conversationId:f.conversationId,generation:f.generation,taskId:'a',
   taskVersion:[task.requirementRevision,task.controlRevision,task.contextRevision??0],
   nextStep:{action:'A different actual next step',owner:'Router',expectedAt:new Date(now).toISOString(),estimated:true}})
 await assert.rejects(f.command('router.self-check.continue',{...args,operationId:'old-audit'}),/DYNAMIC_TASK_REVISION_STALE/)
 assert.equal((await f.query('task.get',{taskId:'a'})).status,'active')
 assert.equal((await f.query('task.get',{taskId:'b'})).dependenciesReady,false)
})

test('minute reminder does not replay ordinary inbox activity without task follow-up',async t=>{
 const f=await fixture(t,{channel:'im'}),now=Date.now()+1000
 await f.command('router.self-check.tick',{now:now-3600000})
 const db=new DatabaseSync(f.dbPath)
 const put=db.prepare('INSERT INTO dynamic_router_inbox(id,body) VALUES (?,?)')
 try{
  for(let i=0;i<401;i++){
   const id='recent-'+i
   put.run(id,JSON.stringify({id,eventId:id,conversationId:f.conversationId,state:i%2?'consumed':'pending',
    kind:'source.message',createdAt:new Date(now-2000).toISOString()}))
  }
 }finally{db.close()}
 assert.deepEqual((await f.command('router.self-check.tick',{now})).result.conversations,[])
 assert.equal((await f.query('router.inbox',{conversationId:f.conversationId})).some(row=>row.kind==='router.self-check'),false)
})

test('minute clock aligns to minute boundary and ignores old hourly clock after restart',async t=>{
 const f=await fixture(t),start=Math.floor(Date.now()/60000)*60000+250
 const db=new DatabaseSync(f.dbPath)
 try{
  db.prepare('INSERT INTO dynamic_router_upgrade_audit(id,body) VALUES (?,?)').run('router-self-check-clock-v1',
    JSON.stringify({id:'router-self-check-clock-v1',nextAt:start+7200000}))
 }finally{db.close()}
 await f.reopen()
 const due=start-250+60000
 assert.deepEqual((await f.command('router.self-check.tick',{now:start})).result,{nextAt:due,conversations:[]})
 assert.deepEqual((await f.command('router.self-check.tick',{now:due-1})).result,{nextAt:due,conversations:[]})
 assert.deepEqual((await f.command('router.self-check.tick',{now:due})).result,{nextAt:due+60000,conversations:[]})
})

test('Router can record delivery from a later authenticated message bound to the reviewed completion',async t=>{
 const f=await fixture(t,{channel:'im'});await f.plan();const {event:completed}=await f.complete()
 const outcome=(await f.query('router.inbox',{conversationId:f.conversationId})).find(row=>row.taskEventId===completed.id)
 await f.command('router.settle',{conversationId:f.conversationId,generation:f.generation,eventIds:[outcome.id],operationId:'settle-original'})
 const task=await f.query('task.get',{taskId:'a'})
 const {conversationId,generation}=f
 await f.command('source.record-direct',{routeDirect:true,source:{sourceId:'acceptance',groupId:conversationId,messageId:'acceptance',actorId:'alice',version:1,channel:'im',text:'Accept the existing result',conversation:{conversationId}}})
 const event=(await f.query('router.inbox',{conversationId})).find(row=>row.sourceId==='acceptance')
 const args={conversationId,generation,taskId:'a',eventId:event.id,operationId:'accept-existing',completionCommandId:task.completion.commandId}
 const settlement={conversationId,generation,operationId:'confirm-processed',eventIds:[event.id],
  noTaskDispositions:[{eventId:event.id,sourceQuote:'Accept the existing result',outcome:'handled-inline',reason:'Delivery was recorded.'}]}
 await assert.rejects(f.command('router.task-delivered',{...args,completionCommandId:'old-completion'}),/DELIVERY_STALE/)
 await assert.rejects(f.command('router.settle',settlement),/ROUTER_DIRECT_REPLY_REQUIRED/)
 const marked=(await f.command('router.task-delivered',args)).result.task.completion.goalDeliveredAt
 assert.ok(marked)
 await f.reopen()
 assert.equal((await f.query('task.get',{taskId:'a'})).completion.goalDeliveredAt,marked)
 assert.equal((await f.command('router.task-delivered',args)).result.task.completion.goalDeliveredAt,marked)
 await f.command('router.settle',settlement)
 const [settled]=await f.query('router.batch-events',{conversationId,eventIds:[event.id]})
 assert.equal(settled.state,'consumed')
 assert.deepEqual(await f.query('notification.list'),[])
})

test('one self-check admits more than 24 candidates without reviewing work before its wait expires',async t=>{
 const f=await fixture(t,{channel:'im'})
 const ids=['a','b',...Array.from({length:26},(_,i)=>'extra-'+i)]
 await f.plan({tasks:ids.map(taskId=>({taskId,request:'Verify '+taskId,ownerActorId:'alice',groupId:f.conversationId}))})
 const claimed=(await f.command('task.claim',{taskId:'a'})).result
 await f.command('task.wait',{binding:claimed.binding,action:'blocked',summary:'Blocked on fresh evidence',evidence:[],limitations:[]})
 await f.command('wake.ack',{binding:claimed.binding,wakeIds:claimed.wakeIds})
 await f.command('task.drained',{binding:claimed.binding})
 const {event:delivered}=await f.complete('extra-0')
 await f.complete('extra-2',{result:{action:'blocked',summary:'Missing the fixture input'}})
 await f.complete('extra-3')
 const mark=async(taskId,eventId,op)=>f.command('router.task-delivered',{conversationId:f.conversationId,generation:f.generation,taskId,eventId,operationId:op})
 const outcome=(await f.query('router.inbox',{conversationId:f.conversationId})).find(row=>row.taskEventId===delivered.id)
 await assert.rejects(mark('extra-3',outcome.id,'wrong-completion'),/DELIVERY_STALE/)
 assert.equal((await f.query('observer.page',{collection:'tasks',state:'delivered'})).total,0)
 const delivery=(await mark('extra-0',outcome.id,'goal-reached')).result.task.completion.goalDeliveredAt
 await f.reopen()
 assert.ok(delivery)
 assert.equal((await f.query('task.get',{taskId:'extra-0'})).completion.goalDeliveredAt,delivery)
 assert.deepEqual((await f.query('observer.page',{collection:'tasks',state:'delivered'})).items.map(t=>t.taskId),['extra-0'])
 assert.deepEqual(new Set((await f.query('observer.page',{collection:'tasks',state:'completed'})).items.map(t=>t.taskId)),new Set(['extra-2','extra-3']))
 const waiting=(await f.command('task.claim',{taskId:'extra-1'})).result
 const summary='Waiting for the fixture reply'
 await f.command('task.wait',{binding:waiting.binding,action:'wait',summary,decision:{action:'wait',summary,until:new Date(Date.now()+86400000).toISOString()}})
 await f.command('wake.ack',{binding:waiting.binding,wakeIds:waiting.wakeIds})
 await f.command('task.drained',{binding:waiting.binding})
 const pausedId='extra-4',interruptedId='extra-5'
 await f.command('task.control',{taskId:pausedId,control:'paused',expectedControlRevision:1})
 const interrupted=(await f.command('task.claim',{taskId:interruptedId})).result
 await f.command('task.interrupted',{binding:interrupted.binding,summary:'Fixture transport stopped',technicalFailure:{code:'TASK_PI_PROVIDER_ERROR',phase:'decision'}})
 await f.command('wake.ack',{binding:interrupted.binding,wakeIds:interrupted.wakeIds})
 await f.command('task.drained',{binding:interrupted.binding})
 assert.equal((await f.query('task.get',{taskId:pausedId})).control,'paused')
 assert.ok((await f.query('task.get',{taskId:interruptedId})).interruption)
 const now=Date.now()
 const expected=ids.filter(id=>!['extra-0','extra-1',pausedId].includes(id))
 await registerRoutineDue(f,expected,now+3600000)
 await f.command('router.self-check.tick',{now})
 await f.command('router.self-check.tick',{now:now+3600000})
 const checks=(await f.query('router.inbox',{conversationId:f.conversationId})).filter(row=>row.kind==='router.self-check')
 assert.equal(checks.length,1)
 const [check]=checks
 assert.deepEqual(new Set(check.selfCheck.taskIds),new Set(expected))
 assert.equal((await f.query('task.get',{taskId:'b'})).dependenciesReady,false)
 assert.equal((await f.query('task.get',{taskId:'extra-1'})).lastDecision.action,'wait')
 const snapshots=await Promise.all(expected.map(async taskId=>{
  const task=await f.query('task.get',{taskId})
  return {taskId,status:task.status,requirementRevision:task.requirementRevision,controlRevision:task.controlRevision,
    leaseEpoch:task.leaseEpoch??0,runSequence:task.runSequence??0,contextRevision:task.contextRevision??0}
 }))
 const lookup=(await f.command('router.lookup.submit',{conversationId:f.conversationId,generation:f.generation,
   selfCheckEventId:check.id,taskIds:expected,operationId:'review-all'})).result.lookup
 const {event}=(await f.command('router.lookup.complete',{conversationId:f.conversationId,lookupId:lookup.id,
   status:'completed',summary:'Inspected all candidates',limitations:[],snapshots})).result
 assert.equal(event.lookupResult.snapshots.length,expected.length)
 const b=snapshots.find(row=>row.taskId==='b')
 await assert.rejects(f.command('router.self-check.continue',{conversationId:f.conversationId,generation:f.generation,
   eventId:event.id,taskId:'b',kind:'resume',operationId:'must-not-start-waiting-task',expectedRequirementRevision:b.requirementRevision,
   expectedControlRevision:b.controlRevision}),/NOT_QUIESCENT/)
 for(const taskId of [interruptedId,'extra-6'])assert.ok(check.selfCheck.taskIds.includes(taskId))
 assert.ok(!check.selfCheck.taskIds.includes(pausedId),'an unplanned user pause is not a routine to-do')
 const c=snapshots.find(row=>row.taskId==='extra-2')
 const continuation={conversationId:f.conversationId,generation:f.generation,eventId:event.id,taskId:c.taskId,kind:'reopen',sameGoal:true,
   expectedRequirementRevision:c.requirementRevision,expectedControlRevision:c.controlRevision,expectedContextRevision:c.contextRevision}
 const wakesBefore=await f.query('wake.list',{taskId:c.taskId})
 await assert.rejects(f.command('router.self-check.continue',{...continuation,expectedContextRevision:c.contextRevision+1,
   operationId:'must-not-reopen-stale-context'}),/DYNAMIC_TASK_REVISION_STALE/)
 assert.deepEqual(await f.query('wake.list',{taskId:c.taskId}),wakesBefore)
 const reopened=await f.command('router.self-check.continue',{...continuation,operationId:'continue-unfinished-goal'})
 assert.equal(reopened.result.task.status,'active')
 assert.equal(reopened.result.task.completion,null)
 await assert.rejects(mark(c.taskId,event.id,'stale-after-reopen'),/DELIVERY_STALE/)
 assert.ok((await mark('extra-3',event.id,'confirmed-by-review')).result.task.completion.goalDeliveredAt)
 await registerRoutineDue(f,[c.taskId],now+7200000)
 await f.command('router.self-check.tick',{now:now+7200000})
 const later=(await f.query('router.inbox',{conversationId:f.conversationId})).filter(row=>row.kind==='router.self-check').at(-1)
 assert.ok(later.selfCheck.taskIds.includes(c.taskId))
 assert.ok(!later.selfCheck.taskIds.includes('extra-3'))
})

test('task reminder clock does not replay a previously consumed completion',async t=>{
 const f=await fixture(t,{channel:'im'});await f.plan()
 const {event}=await f.complete()
 const row=(await f.query('router.inbox',{conversationId:f.conversationId})).find(x=>x.taskEventId===event.id)
 assert.ok(row)
 await f.command('router.settle',{conversationId:f.conversationId,generation:f.generation,operationId:'original-outcome',eventIds:[row.id]})
 const now=Date.now()
 await f.command('router.self-check.tick',{now})
 await f.command('router.self-check.tick',{now:now+3600000})
 const retry=(await f.query('router.inbox',{conversationId:f.conversationId})).find(x=>x.eventId==='self-check-outcome:'+event.id)
 assert.equal(retry,undefined)
 await f.command('router.self-check.tick',{now:now+7200000})
 assert.ok(!(await f.query('router.inbox',{conversationId:f.conversationId})).some(x=>x.taskEventId===event.id))
 assert.equal((await f.query('task.get',{taskId:'a'})).completion.commandId,event.commandId)
})

test('a missed result remains diagnosable without clock-driven redelivery',async t=>{
 const f=await fixture(t,{channel:'chat-room'});await f.plan()
 const {event}=await f.complete()
 const scope={conversationId:f.conversationId,generation:f.generation}
 const inbox=()=>f.query('router.inbox',scope)
 const original=(await inbox()).find(row=>row.eventId===event.id)
 const {reviewEventId}=(await f.command('router.assessment.request',{...scope,eventId:original.id})).result
 const {key}=(await f.query('router.assessment-input',{conversationId:f.conversationId,eventId:reviewEventId}))
 await f.command('router.assessment.record',{...scope,eventId:reviewEventId,key,principlesVersion:'fixture',review:{met:['Verified'],gaps:[]}})
 await f.command('router.settle',{...scope,operationId:'review-without-reply',eventIds:[reviewEventId]})
 await f.reopen()
 const overdueBefore='2100-01-01T00:00:00.000Z'
 assert.deepEqual((await f.query('router.outcome-inspection',{overdueBefore})).map(row=>row.id),['router-outcome:'+reviewEventId])
 const now=Date.now()
 await f.command('router.self-check.tick',{now})
 await f.command('router.self-check.tick',{now:now+3600000})
 const retried=(await inbox()).filter(row=>row.taskEventId===event.id)
 assert.deepEqual(retried,[])
 await f.command('router.self-check.tick',{now:now+7200000})
 assert.ok(!(await inbox()).some(row=>row.taskEventId===event.id))
 assert.deepEqual(await f.query('notification.list'),[])
})

test('three Work sessions need current team evidence before closing, and a resolved held inspection settles',async t=>{
 const {GLOBAL_ROUTER_SESSION}=await import('../src/channels/router-identity.js')
 const {inspectionVersion}=await import('../src/tasks/inspection.js')
 const {completionReplyId,currentOutcomeBinding}=await import('../src/channels/router-task-context.js')
 const f=await fixture(t,{channel:'im'}),{command,query,conversationId,sourceId,generation}=f
 const router={conversationId,generation}
 await f.plan({tasks:['catalog','inventory','summary'].map(taskId=>({taskId,request:'Reconcile '+taskId,workRole:'general',reportsFinal:taskId==='summary'})),dependencies:[]})
 await command('router.shared.adopt',{conversationId,sessionId:GLOBAL_ROUTER_SESSION,expectedId:'router-generation-one',expectedGeneration:generation,eventIds:[]})
 const prior=(await command('task.claim',{taskId:'catalog'})).result
 await command('task.interrupted',{binding:prior.binding,summary:'Catalog lookup stopped',technicalFailure:{code:'TASK_PI_PROVIDER_ERROR'}})
 await command('wake.ack',{binding:prior.binding,wakeIds:prior.wakeIds});await command('task.drained',{binding:prior.binding})
 const task=await query('task.get',{taskId:'catalog'})
 await command('task.inspect',{taskId:task.taskId,expected:inspectionVersion(task)})
 const held=(await query('router.inbox',router)).find(row=>row.kind==='task.inspection')
 await command('router.shared.hold',{...router,sessionId:GLOBAL_ROUTER_SESSION,eventIds:[held.id],packetId:'committed-inspection-packet'})
 const advising=(await command('task.claim',{taskId:'inventory'})).result
 const {result:feedback}=await command('task.peer.send',{binding:advising.binding,taskId:'catalog',messageId:'missing-column',text:'Reconcile the missing stock column.'})
 const {event}=await f.complete('summary',{result:{action:'complete',summary:'Candidate report',evidence:['checked:summary'],limitations:[]}})
 const binding=currentOutcomeBinding(await query('task.get',{taskId:'summary'}),event,conversationId)
 const notificationId=completionReplyId(conversationId,event.id,sourceId,1)
 const notice={notificationId,kind:'router-reply',routerGeneration:generation,requirementRevision:binding.requirementRevision,
   payload:{conversationId,sourceId,sourceVersion:1,sourceRef:{messageId:'user-order',messageVersion:1,actorId:'alice'},text:'Inventory reconciled.',completionBinding:binding}}
 await assert.rejects(command('notification.prepare',notice),{code:'ROUTER_TEAM_REVIEW_REQUIRED'})
 assert.equal(await query('notification.get',{notificationId}),null)
 const review=await query('router.team-outcome',{...router,taskId:'summary',eventId:event.id})
 assert.deepEqual(review.members.map(m=>m.taskId),['catalog','inventory','summary'])
 assert.equal(review.feedback.find(w=>w.id===feedback.messageId)?.state,'pending')
 await assert.rejects(command('notification.prepare',{...notice,teamReview:{snapshotId:review.snapshotId,decision:'verified',evidence:['unrelated-receipt']}}),{code:'ROUTER_TEAM_REVIEW_INVALID'})
 const cancel={...router,operationId:'cancel-catalog',kind:'task.control',action:{taskId:'catalog',control:'cancelled',reason:'The catalog member cannot continue',expectedRequirementRevision:task.requirementRevision,expectedControlRevision:task.controlRevision}}
 await command('router.task-action',cancel)
 await command('router.task-action',cancel)
 const inspection=async()=>(await query('router.batch-events',{...router,eventIds:[held.id]}))[0]
 const row=await inspection()
 assert.equal(row.state,'consumed')
 assert.equal(row.outcomeDisposition.kind,'superseded')
 assert.equal(row.sharedHold.packetId,'committed-inspection-packet')
 assert.equal(row.inspectionDisposition.operationId,'cancel-catalog')
 await assert.rejects(command('notification.prepare',{...notice,teamReview:{snapshotId:review.snapshotId,decision:'verified',evidence:['checked:summary']}}),{code:'ROUTER_TEAM_REVIEW_INVALID'})
 const fresh=await query('router.team-outcome',{...router,taskId:'summary',eventId:event.id})
 await command('notification.prepare',{...notice,teamReview:{snapshotId:fresh.snapshotId,decision:'limited',reason:'Stock column still needs reconciliation.'}})
 await f.reopen()
 assert.deepEqual(await inspection(),row)
 const cancelled=await query('task.get',{taskId:'catalog'})
 await command('router.task-action',{...cancel,operationId:'keep-catalog-closed',action:{...cancel.action,expectedControlRevision:cancelled.controlRevision}})
 assert.equal((await query('task.get',{taskId:'catalog'})).inspection.resolvedOperationId,'cancel-catalog')
 assert.deepEqual(await inspection(),row)
 assert.equal((await query('notification.get',{notificationId})).payload.teamReview.decision,'limited')
})

test('oversized self-check authorizes only smaller subsets after its original event settles',async t=>{
 const f=await fixture(t,{channel:'im'});await f.plan()
 const now=Date.now(), identity={conversationId:f.conversationId,generation:f.generation}
 await registerRoutineDue(f,['a','b'],now+3600000)
 await f.command('router.self-check.tick',{now})
 await f.command('router.self-check.tick',{now:now+3600000})
 const check=(await f.query('router.inbox',identity)).find(row=>row.kind==='router.self-check')
 const submit=async(event,taskIds,operationId)=>(await f.command('router.lookup.submit',{...identity,selfCheckEventId:event.id,taskIds,operationId})).result.lookup
 const finish=async(lookup,code)=>(await f.command('router.lookup.complete',{...identity,lookupId:lookup.id,status:'failed',selfCheckDiagnostics:{timings:{collect:1},stage:'collect',code}})).result.event
 const oversized=await finish(await submit(check,['a','b'],'bulk'),'ROUTER_SELF_CHECK_INPUT_TOO_LARGE')
 await f.command('router.settle',{...identity,eventIds:[check.id],operationId:'settle-hourly'})
 await assert.rejects(submit(oversized,['a','b'],'same-size'),/ROUTER_SELF_CHECK_SCOPE/)
 await assert.rejects(submit(oversized,['other'],'outside-group'),/ROUTER_SELF_CHECK_SCOPE/)
 const smaller=await submit(oversized,['a'],'smaller')
 assert.equal((await submit(oversized,['a'],'smaller')).id,smaller.id)
 const singleton=await finish(smaller,'ROUTER_SELF_CHECK_INPUT_TOO_LARGE')
 await assert.rejects(submit(singleton,['a'],'same-singleton'),/ROUTER_SELF_CHECK_SCOPE/)
 const otherFailure=await finish(await submit(oversized,['b'],'smaller-b'),'ROUTER_SELF_CHECK_FAILED')
 await assert.rejects(submit(otherFailure,['b'],'other-failure'),/ROUTER_SELF_CHECK_SCOPE/)
})

test('self-check overlap returns receipt members and preserves Router control of the remainder',async t=>{
 const f=await fixture(t,{channel:'im'})
 await f.plan({dependencies:[],tasks:['a','b','c'].map(taskId=>({taskId,request:'Verify '+taskId,ownerActorId:'alice',groupId:f.conversationId}))})
 const now=Date.now(),identity={conversationId:f.conversationId,generation:f.generation}
 await registerRoutineDue(f,['a','b','c'],now+3600000)
 await f.command('router.self-check.tick',{now})
 await f.command('router.self-check.tick',{now:now+3600000})
 const check=(await f.query('router.inbox',identity)).find(row=>row.kind==='router.self-check')
 const submit=async(event,taskIds,operationId,mode)=>(await f.command('router.lookup.submit',{...identity,selfCheckEventId:event.id,taskIds,operationId,...mode?{mode}:{}})).result
 const first=(await submit(check,['a','b','c'],'bulk')).lookup
 const fail=async lookup=>(await f.command('router.lookup.complete',{...identity,lookupId:lookup.id,status:'failed',selfCheckDiagnostics:{timings:{collect:1},stage:'collect',code:'ROUTER_SELF_CHECK_INPUT_TOO_LARGE'}})).result.event
 const failed=await fail(first)
 const [left,right]=await Promise.all([submit(failed,['a','b'],'ab'),submit(failed,['b','c'],'bc')])
 assert.ok(left.lookup)
 assert.deepEqual(right,{status:'overlapping',acceptedTaskIds:[],overlappingTaskIds:['b']})
 assert.deepEqual(await submit(failed,['b','c'],'bc'),right)
 assert.deepEqual((await f.query('router.lookup.pending')).map(row=>row.taskIds),[['a','b']])
 const c=(await submit(failed,['c'],'c')).lookup
 await assert.rejects(submit(failed,['c'],'too-early-summary','summary'),/ROUTER_SELF_CHECK_SCOPE/)
 const failedC=await fail(c)
 const {lookup:summary}=await submit(failedC,['c'],'summary','summary')
 assert.equal(summary.mode,'summary')
 await assert.rejects(submit(failedC,['b'],'foreign-summary','summary'),/ROUTER_SELF_CHECK_SCOPE/)
 const task=await f.query('task.get',{taskId:'c'})
 const snapshots=[{taskId:'c',status:task.status,requirementRevision:task.requirementRevision,controlRevision:task.controlRevision,contextRevision:task.contextRevision??0,runSequence:task.runSequence??0,leaseEpoch:task.leaseEpoch??0}]
 const complete=async(lookup,extra={})=>(await f.command('router.lookup.complete',{...identity,lookupId:lookup.id,status:'completed',summary:'Ledger or page evidence',limitations:[],snapshots,...extra})).result.event
 const preview=await complete(summary)
 const taskBefore=await f.query('task.get',{taskId:'c'})
 const byId=async id=>(await f.query('router.batch-events',{conversationId:f.conversationId,eventIds:[id]}))[0]
 const inbox=()=>f.query('router.inbox-summary',{status:'queue',offset:0,limit:100,processingEventIds:[preview.id]})
 assert.equal((await inbox()).items.find(item=>item.id===preview.id)?.kind,'review-result')
 assert.equal((await inbox()).items.find(item=>item.id===preview.id)?.title,'Verify c')
 assert.equal((await f.command('router.self-check.settle-delegated',{...identity,eventId:preview.id})).result.settled,false)
 assert.equal((await byId(preview.id)).state,'pending')
 const unavailable=async lookup=>(await f.command('router.lookup.complete',{...identity,lookupId:lookup.id,status:'failed',
  selfCheckDiagnostics:{timings:{collect:1},stage:'collect',code:'ROUTER_SELF_CHECK_EVIDENCE_UNAVAILABLE'}})).result.event
 const {lookup:page}=await submit(preview,['c'],'page','evidence-page')
 assert.equal(page.cursor,undefined)
 await f.reopen()
 assert.equal((await byId(preview.id)).state,'consumed')
 assert.ok(!(await inbox()).items.some(item=>item.id===preview.id))
 assert.ok((await f.query('router.lookup.pending')).some(item=>item.id===page.id))
 assert.equal((await submit(preview,['c'],'page','evidence-page')).lookup.id,page.id)
 await f.command('router.settle',{...identity,eventIds:[preview.id],operationId:'explicit-after-handoff'})
 // Simulate the old process exiting after enqueue, before acknowledgment.
 const db=new DatabaseSync(f.dbPath)
 try{
   db.prepare("DELETE FROM dynamic_router_actions WHERE json_extract(body,'$.operationId')=?").run('self-check-evidence-delegated:'+preview.id)
   db.prepare('UPDATE dynamic_router_inbox SET body=? WHERE id=?').run(JSON.stringify({...preview,sharedHold:{reason:'unverified'}}),preview.id)
 }finally{db.close()}
 await f.reopen()
 assert.equal((await f.command('router.self-check.settle-delegated',{...identity,eventId:preview.id})).result.settled,false)
 assert.equal((await byId(preview.id)).state,'pending')
 assert.ok((await byId(preview.id)).sharedHold)
 const resumedDb=new DatabaseSync(f.dbPath)
 try{resumedDb.prepare('UPDATE dynamic_router_inbox SET body=? WHERE id=?').run(JSON.stringify(preview),preview.id)}finally{resumedDb.close()}
 const mutateReceipt=transform=>{
   const db=new DatabaseSync(f.dbPath)
   try{
     const {body}=db.prepare('SELECT body FROM dynamic_router_actions WHERE id=?').get(page.id)
     const receipt=JSON.parse(body)
     db.prepare('UPDATE dynamic_router_actions SET body=? WHERE id=?').run(JSON.stringify(transform(receipt)),page.id)
     return receipt
   }finally{db.close()}
 }
 for(const defect of [{mode:'summary'},{cursor:'wrong-page'},{conversationId:'different-scope'},
   {taskIds:['different-task']},{state:'failed'},{state:'timed-out'},{state:'completed'},
   {deadlineAt:new Date(0).toISOString()}]){
   const original=mutateReceipt(receipt=>({...receipt,result:{...receipt.result,lookup:{...receipt.result.lookup,...defect}}}))
   assert.equal((await f.command('router.self-check.settle-delegated',{...identity,eventId:preview.id})).result.settled,false,JSON.stringify(defect))
   assert.equal((await byId(preview.id)).state,'pending')
   mutateReceipt(()=>original)
 }
 assert.equal((await f.command('router.self-check.settle-delegated',{...identity,eventId:preview.id})).result.settled,true)
 assert.equal((await byId(preview.id)).state,'consumed')
 assert.deepEqual(await f.query('task.get',{taskId:'c'}),taskBefore)
 assert.equal((await byId(check.id)).state,'pending')
 const firstFailure=await unavailable(page)
 assert.equal(firstFailure.lookupResult.retryCursor,null)
 const {lookup:retryFirst}=await submit(firstFailure,['c'],'retry-first','evidence-page')
 assert.equal(retryFirst.cursor,undefined)
 const cursor=JSON.stringify(['entry-1',1199])
 const firstPage=await complete(retryFirst,{nextCursor:cursor})
 assert.equal(firstPage.lookupResult.nextCursor,cursor)
 const {lookup:second}=await submit(firstPage,['c'],'second-page','evidence-page')
 assert.equal(second.cursor,cursor)
 const secondFailure=await unavailable(second)
 assert.equal(secondFailure.lookupResult.retryCursor,cursor)
 assert.equal(Object.hasOwn(secondFailure.lookupResult,'nextCursor'),false)
 await assert.rejects(submit(secondFailure,['a'],'foreign-retry','evidence-page'),/ROUTER_SELF_CHECK_SCOPE/)
 const {lookup:resumed}=await submit(secondFailure,['c'],'retry-second','evidence-page')
 assert.equal(resumed.cursor,cursor)
 const last=await complete(resumed,{nextCursor:null})
 assert.equal((await byId(firstPage.id)).state,'consumed')
 assert.equal((await byId(firstFailure.id)).state,'pending')
 assert.equal((await byId(last.id)).state,'pending')
 await assert.rejects(submit(last,['c'],'past-end','evidence-page'),/ROUTER_SELF_CHECK_SCOPE/)
})

test('an old Work wait does not create an early reminder; after its time the missing ledger disposition is audited',async t=>{
 const f=await fixture(t,{channel:'im'}),scope={conversationId:f.conversationId,generation:f.generation}
 await f.plan({dependencies:[]})
 const claim=(await f.command('task.claim',{taskId:'a'})).result
 const now=Date.now(),due=now+7200000,summary='Wait until the evidence is available'
 await f.command('task.wait',{binding:claim.binding,action:'wait',summary,decision:{action:'wait',summary,until:new Date(due).toISOString()}})
 await f.command('wake.ack',{binding:claim.binding,wakeIds:claim.wakeIds})
 await f.command('task.drained',{binding:claim.binding})
 await f.command('router.self-check.tick',{now})
 assert.deepEqual((await f.command('router.self-check.tick',{now:now+3600000})).result.conversations,[])
 assert.deepEqual((await f.command('router.self-check.tick',{now:due})).result.conversations,[f.conversationId])
 const [check]=(await f.query('router.inbox',scope)).filter(row=>row.kind==='router.self-check')
 assert.equal(check.selfCheck.taskReminder,undefined)
 assert.equal(check.selfCheck.taskStateGap.reason,'missing-task-disposition')
})

test('routine clock selects due plans without importing an unplanned historical backlog',async t=>{
 const f=await fixture(t,{channel:'im'}),scope={conversationId:f.conversationId,generation:f.generation}
 const ids=Array.from({length:215},(_,i)=>'item-'+String(i).padStart(3,'0'))
 const now=Date.now(),tick=now+3600000,at=ms=>new Date(ms).toISOString()
 await f.plan({tasks:ids.map(taskId=>({taskId,request:'Verify '+taskId,ownerActorId:'alice',groupId:f.conversationId,
   ...taskId===ids[213]?{deliveryAt:at(tick+1000)}:{}})),dependencies:[]})
 const follow=(taskId,fields)=>f.command('router.external-progress.follow-up',{...scope,taskId,taskVersion:[1,1,0],...fields})
 await follow(ids[214],{deliveryAt:at(tick-100),nextAt:at(tick+100000)})
 await follow(ids[212],{nextStep:{action:'Check known evidence',owner:'Router',expectedAt:at(tick-400),estimated:false}})
 await follow(ids[211],{deliveryAt:at(tick-1000)})
 await follow(ids[211],{deliveryAt:null})
 await f.complete(ids[0],{result:{action:'blocked',summary:'Historical candidate; no follow-up was registered'}})
 await f.command('router.self-check.tick',{now})
 await f.command('router.self-check.tick',{now:tick})
 const checks=(await f.query('router.inbox',scope)).filter(row=>row.kind==='router.self-check')
 const planned=checks.filter(row=>row.selfCheck.plannedAt)
 assert.deepEqual(planned.map(row=>row.selfCheck.taskIds[0]),[ids[212]])
 assert.equal(planned[0].selfCheck.taskReminder.expectedAt,at(tick-400))
 assert.equal(checks.length,1)
 assert.deepEqual((await f.command('router.self-check.tick',{now:tick+3600000})).result.conversations,[])
 assert.ok((await f.query('router.inbox',scope)).filter(row=>row.kind==='router.self-check')
   .every(row=>!row.selfCheck.taskIds.includes(ids[0])))
 const historical=await f.query('router.historical-review.check',{taskIds:[ids[0]]})
 assert.deepEqual(historical.counts,{pending:1})
 await f.command('router.historical-review.start',{digest:historical.digest,taskIds:[ids[0]]})
 const manual=(await f.query('router.inbox',scope)).find(row=>row.selfCheck?.historicalReview?.digest===historical.digest)
 assert.deepEqual(manual.selfCheck.taskIds,[ids[0]])
})

for(const knownFirst of [true,false])test('known check and fresh investigation supply evidence but only one continuation; '+(knownFirst?'known first':'investigation first'),async t=>{
 const f=await fixture(t,{channel:'im'}),scope={conversationId:f.conversationId,generation:f.generation}
 await f.plan({dependencies:[]})
 await f.complete('a',{result:{action:'blocked',summary:'The original candidate is waiting for verification'}})
 const now=Date.now(),at=ms=>new Date(ms).toISOString()
 const invoke=(action,fields)=>f.command('router.external-progress.'+action,{...scope,...fields})
 await invoke('follow-up',{taskId:'a',taskVersion:[1,1,0],nextAt:at(now),deliveryAt:at(now+7200000),
  nextStep:{action:'Search for the current candidate',owner:'Router',expectedAt:at(now),estimated:false}})
 const {watch}=(await invoke('put',{taskId:'a',key:'old',taskVersion:[1,1,0],reader:'fixture-reader',target:'old-candidate',
  waitingFor:'Find an acceptable candidate',nextAt:at(now),expectedRevision:0})).result
 const [flight]=(await invoke('claim',{watchIds:[watch.id],now:at(now),nextAt:at(now+7200000),retryAt:at(now+1000),notifyFailureAfter:2})).result.flights
 const readLatest=async()=>{
   const now=at(Date.now())
   await invoke('finish',{flightId:flight.id,now,status:'complete',cursor:'version-2',evidence:'Old candidate has an update'})
   await invoke('drain',{flightId:flight.id,now})
 }
 if(knownFirst)await readLatest()
 await f.command('router.self-check.tick',{now})
 await f.command('router.self-check.tick',{now:now+3600000})
 const [check]=(await f.query('router.inbox',scope)).filter(row=>row.kind==='router.self-check')
 const first=await f.query('router.self-check.tasks',{...scope,eventId:check.id})
 assert.equal(first.tasks.find(task=>task.taskId==='a').reassessAt,at(now),'an old object changing does not reset reassessment')
 const assessment={...scope,sourceId:f.sourceId,messageVersion:1,operationId:'fresh-investigation',
   selfCheck:{eventId:check.id,taskId:'a',expectedRequirementRevision:1,expectedControlRevision:1,progressReassessment:true},
   tasks:[{taskId:'search-latest',title:'Find current candidate',objective:'Find the actual candidate now',requirements:[],
     request:'Find the newest candidate beyond the old reference; read only',workRole:'investigation',reportsFinal:false}],dependencies:[]}
 await f.plan(assessment)
 await assert.rejects(f.plan({...assessment,operationId:'duplicate-investigation',tasks:[{...assessment.tasks[0],taskId:'duplicate-helper'}]}),
  /REASSESSMENT_STALE/)
 await f.complete('search-latest',{result:{action:'complete',summary:'A replacement candidate was verified',evidence:['proof:replacement'],limitations:[]}})
 if(!knownFirst)await readLatest()
 await f.reopen()
 const events=(await f.query('router.inbox',scope)).filter(row=>row.kind==='router.external-progress.completed')
 assert.equal(events.length,2)
 const old=events.find(row=>row.externalProgress.observations.length),fresh=events.find(row=>row.externalProgress.reassessment)
 assert.equal(fresh.externalProgress.evidence.summary,'A replacement candidate was verified')
 const action=(evt,operationId)=>f.command('router.self-check.continue',{...scope,taskId:'a',eventId:evt.id,
   kind:'reopen',sameGoal:true,expectedRequirementRevision:1,expectedControlRevision:1,
   operationId,...evt===old?{watchId:watch.id}:{},continuation:'Verify the current candidate'})
 const firstEvent=knownFirst?old:fresh,secondEvent=knownFirst?fresh:old
 assert.equal((await action(firstEvent,'continue-first')).result.task.status,'active')
 await f.reopen()
 await assert.rejects(action(secondEvent,'continue-second'),/CONTINUATION_SCOPE|NOT_QUIESCENT|ALREADY_RESUMED|REVISION_STALE/)
 const [stillPending]=await f.query('router.batch-events',{...scope,eventIds:[secondEvent.id]})
 assert.ok(stillPending.externalProgress.evidence,'same-goal evidence survives even when the other path already continued Work')
 const task=await f.query('task.get',{taskId:'a'})
 assert.equal(task.completion,null)
 assert.equal((await f.query('router.external-progress.timing',{...scope,taskId:'a'})).deliveryAt,at(now+7200000))
 assert.equal((await f.query('notification.list')).length,0)
})

test('an old read cannot wake Work twice when a second watcher joins after the next lease',async t=>{
 const f=await fixture(t,{channel:'im'}),scope={conversationId:f.conversationId,generation:f.generation}
 await f.plan({dependencies:[]})
 const park=async()=>{
   const {binding,wakeIds}=(await f.command('task.claim',{taskId:'a'})).result
   await f.command('task.wait',{binding,action:'blocked',summary:'Still blocked after checking'})
   await f.command('wake.ack',{binding,wakeIds})
   await f.command('task.drained',{binding})
   return binding
 }
 const at=n=>new Date(Date.now()+n).toISOString()
 const op=(name,args)=>f.command('router.external-progress.'+name,{...scope,...args})
 const make=async key=>(await op('put',{taskId:'a',key,taskVersion:[1,1,0],reader:'fixture-reader',target:'the-same-object',
  waitingFor:'New evidence',nextAt:at(-60000),expectedRevision:0})).result.watch
 const w1=await make('first'),w2=await make('second')
 const claim=watch=>op('claim',{watchIds:[watch.id],roundId:'same-round',now:at(0),nextAt:at(60000),retryAt:at(60000),notifyFailureAfter:2})
 const eventFor=async watch=>(await f.query('router.inbox',scope)).find(event=>event.externalProgress?.observations.some(o=>o.watchId===watch.id))
 const cont=(e,watch,operationId,extra={})=>f.command('router.self-check.continue',{...scope,eventId:e.id,watchId:watch.id,taskId:'a',kind:'resume',
   expectedRequirementRevision:1,expectedControlRevision:1,operationId,continuation:'Recheck the candidate',...extra})
 const initial=await park()
 const {flights:[read]}=(await claim(w1)).result
 await op('finish',{flightId:read.id,status:'complete',now:at(0),cursor:'only-version',evidence:'One new fact'})
 await op('drain',{flightId:read.id,now:at(0)})
 await cont(await eventFor(w1),w1,'first-resume')
 const after=await park()
 assert.ok(after.leaseEpoch>initial.leaseEpoch)
 await f.reopen()
 assert.equal((await claim(w2)).result.flights.length,0)
 const late=await eventFor(w2)
 assert.equal(late.externalProgress.evidence,'One new fact')
 assert.equal(late.externalProgress.observations[0].canContinue,false)
 const before=await f.query('wake.list',{taskId:'a'})
 assert.equal((await cont(late,w2,'second-resume')).result.status,'already-continued')
 await op('follow-up',{taskId:'a',taskVersion:[1,1,0],
   nextStep:{action:'Verify a different fact',owner:'Router',expectedAt:at(0),estimated:true}})
 await assert.rejects(cont(late,w2,'new-step-for-stale-evidence'),/CONTINUATION_SCOPE/)
 assert.deepEqual(await f.query('wake.list',{taskId:'a'}),before)
})

test('explicit task search previews only current on-page follow-up plans',async t=>{
 const f=await fixture(t,{channel:'im'}),scope={conversationId:f.conversationId,generation:f.generation},expectedAt='2099-01-02T00:00:00.000Z'
 await f.plan({dependencies:[]})
 await f.complete('a')
 const task=await f.query('task.get',{taskId:'a'})
 await f.command('router.external-progress.follow-up',{...scope,taskId:'a',
   taskVersion:[task.requirementRevision,task.controlRevision,task.contextRevision??0],
   nextStep:{action:'Verify current target',owner:'Router',expectedAt,estimated:true,waitKind:'external-progress',waitingFor:'DETAIL_STAYS_IN_TASK'}})
 const fetch=async extra=>(await f.query('router.task-index',{conversationId:f.conversationId,taskIds:['a'],...extra})).tasks.find(row=>row.taskId==='a')
 assert.equal((await fetch({})).nextStep,undefined)
 assert.deepEqual((await fetch({includeNextStep:true})).nextStep,{action:'Verify current target',owner:'Router',expectedAt,waitKind:'external-progress'})
 assert.equal((await f.query('router.task-index',{conversationId:'foreign',taskIds:['a'],includeNextStep:true})).total,0)
 const paged=await f.query('router.task-index',{conversationId:f.conversationId,includeNextStep:true,limit:1})
 assert.equal(paged.tasks.length,1)
})

test('Router can start with a scoped ledger summary and selectively request a single evidence page',async t=>{
 const f=await fixture(t,{channel:'im'});await f.plan({dependencies:[]})
 const now=Date.now(),scope={conversationId:f.conversationId,generation:f.generation}
 await registerRoutineDue(f,['a','b'],now+3600000)
 await f.command('router.self-check.tick',{now})
 await f.command('router.self-check.tick',{now:now+3600000})
 const root=(await f.query('router.inbox',scope)).find(row=>row.kind==='router.self-check')
 const submit=async(event,ids,mode,operationId)=>(await f.command('router.lookup.submit',{
   ...scope,selfCheckEventId:event.id,taskIds:ids,operationId,mode})).result
 await assert.rejects(submit(root,['a','foreign'],'summary','outside-root'),/ROUTER_SELF_CHECK_SCOPE/)
 await assert.rejects(submit(root,['a'],'evidence-page','early-page'),/ROUTER_SELF_CHECK_SCOPE/)
 const {lookup}=await submit(root,['a','b'],'summary','group-summary')
 assert.equal(lookup.mode,'summary')
 assert.deepEqual(lookup.taskIds,['a','b'])
 const snapshots=[]
 for(const taskId of ['a','b']){
   const x=await f.query('task.get',{taskId})
   const {status,requirementRevision,controlRevision}=x
   snapshots.push({taskId,status,requirementRevision,controlRevision,contextRevision:x.contextRevision??0,runSequence:x.runSequence??0,leaseEpoch:x.leaseEpoch??0})
 }
 const {event}= (await f.command('router.lookup.complete',{...scope,lookupId:lookup.id,status:'completed',
   summary:'Fixture ledger summary only',limitations:[],snapshots})).result
 assert.equal(event.selfCheck.mode,'summary')
 await assert.rejects(submit(event,['a','b'],'evidence-page','group-page'),/ROUTER_SELF_CHECK_SCOPE/)
 await assert.rejects(submit(event,['other'],'evidence-page','foreign-page'),/ROUTER_SELF_CHECK_SCOPE/)
 const {lookup:page}=await submit(event,['b'],'evidence-page','selected-page')
 assert.deepEqual(page.taskIds,['b'])
 assert.equal(page.cursor,undefined)
 assert.equal((await submit(event,['b'],'evidence-page','selected-page')).lookup.id,page.id)
 const [remaining]=await f.query('router.batch-events',{conversationId:f.conversationId,eventIds:[event.id]})
 assert.equal(remaining.state,'pending')
 const {items}=await f.query('router.inbox-summary',{status:'queue',offset:0,limit:100,processingEventIds:[event.id]})
 const review=items.find(item=>item.id===event.id)
 assert.ok(review)
 assert.equal(review.kind,'review-result')
 assert.equal(review.taskId,undefined)
 assert.equal(review.title,undefined)
})

test('two completed siblings cannot borrow each other’s delivery or closure event',async t=>{
 const f=await fixture(t,{channel:'im'}),scope={conversationId:f.conversationId,generation:f.generation}
 await f.plan({dependencies:[]})
 await f.complete('a');await f.complete('b')
 const current=taskId=>f.query('task.get',{taskId})
 const version=task=>[task.requirementRevision,task.controlRevision,task.contextRevision??0]
 const a=await current('a'),b=await current('b')
 const rows=await f.query('router.inbox',scope)
 const eventId=taskId=>rows.find(row=>row.kind==='task.completed'&&row.taskId===taskId).id
 const existingWakes=await f.query('wake.list')
 const deliver=(operationId,fields)=>f.command('router.task-delivered',{...scope,operationId,taskId:'a',...fields})
 const close=(operationId,fields)=>f.command('router.task-close',{...scope,operationId,taskId:'b',taskVersion:version(b),
   reason:'The internal preparation result was incorporated; no remaining work.',...fields})
 const now=Date.now()+60000
 await f.command('router.external-progress.follow-up',{...scope,taskId:'b',taskVersion:version(b),nextStep:{action:'Review whether preparation still needs work',owner:'Router',expectedAt:new Date(now).toISOString(),estimated:false}})
 await f.command('router.self-check.tick',{now})
 const reminder=(await f.query('router.inbox',scope)).find(row=>row.kind==='router.self-check'&&row.taskId==='b')
 assert.ok(reminder?.selfCheck.taskReminder)
 await assert.rejects(deliver('borrow-completion',{eventId:eventId('b')}),/ROUTER_TASK_DELIVERY_STALE/)
 await assert.rejects(deliver('borrow-reminder',{eventId:reminder.id,completionCommandId:a.completion.commandId}),/ROUTER_TASK_DELIVERY_STALE/)
 await assert.rejects(close('wrong-close-event',{eventId:eventId('a')}),/ROUTER_TASK_CLOSE_STALE/)
 await assert.rejects(close('unreviewed-reminder',{eventId:reminder.id}),/ROUTER_TASK_CLOSE_STALE/)
 await assert.rejects(close('wrong-close-version',{eventId:eventId('b'),taskVersion:[b.requirementRevision,b.controlRevision,(b.contextRevision??0)+1]}),/ROUTER_TASK_CLOSE_STALE/)
 assert.equal((await current('a')).completion.goalDeliveredAt,undefined)
 assert.equal((await current('b')).control,'active')
 assert.deepEqual(await f.query('notification.list'),[])
 assert.deepEqual(await f.query('wake.list'),existingWakes)
 await deliver('deliver-a',{eventId:eventId('a')})
 await close('close-b',{eventId:eventId('b')})
 assert.ok((await current('a')).completion.goalDeliveredAt)
 assert.equal((await current('a')).control,'active')
 assert.equal((await current('b')).status,'closed')
 assert.equal((await current('b')).completion.goalDeliveredAt,undefined)
 assert.deepEqual(await f.query('notification.list'),[])
 const addedWakes=(await f.query('wake.list')).slice(existingWakes.length)
 assert.deepEqual(addedWakes.map(wake=>[wake.taskId,wake.kind]),[['b','task.control']],'only the expected closure control receipt is published')
 for(const task of [a,b]){
   const after=await current(task.taskId)
   assert.equal(after.runSequence,task.runSequence)
   assert.equal(after.leaseEpoch,task.leaseEpoch)
 }
})

test('silent team completion reaches Router for explicit disposition without a notification',async t=>{
 const f=await fixture(t,{channel:'im'}),scope={conversationId:f.conversationId,generation:f.generation}
 await f.plan({tasks:[
  {taskId:'a',request:'Own original goal',workRole:'development',reportsFinal:true},
  {taskId:'b',request:'Verify a separate part',workRole:'verification',reportsFinal:false},
 ],dependencies:[]})
 await f.complete('b')
 const receipt=(await f.query('router.inbox',scope)).find(row=>row.kind==='task.completed'&&row.taskId==='b')
 assert.equal(receipt?.suppressChannelOutcome,true)
 const task=await f.query('task.get',{taskId:'b'})
 assert.equal(task.status,'completed','the Host must not decide the disposition')
 await f.command('router.task-close',{...scope,eventId:receipt.id,taskId:'b',operationId:'close-silent-member',
  taskVersion:[task.requirementRevision,task.controlRevision,task.contextRevision??0],reason:'Verification accepted and recorded. This member has no remaining work.'})
 await f.command('router.settle',{...scope,eventIds:[receipt.id],operationId:'settle-silent-member'})
 assert.equal((await f.query('task.get',{taskId:'b'})).status,'closed')
 assert.notEqual((await f.query('task.get',{taskId:'a'})).status,'closed')
 assert.equal((await f.query('notification.list')).length,0)
})

test('explicit stop closes only an obsolete internal reassessment and preserves the shared hold',async t=>{
 const {GLOBAL_ROUTER_SESSION}=await import('../src/channels/router-identity.js')
 const f=await fixture(t,{channel:'im'}),scope={conversationId:f.conversationId,generation:f.generation}
 await f.plan({dependencies:[]})
 await f.complete('a',{result:{action:'blocked',summary:'The original task needs another check'}})
 const now=Date.now(),nextAt=new Date(now).toISOString()
 await f.command('router.external-progress.follow-up',{...scope,taskId:'a',taskVersion:[1,1,0],nextAt,
  nextStep:{action:'Read evidence only',owner:'Router',expectedAt:nextAt,estimated:false}})
 await f.command('router.self-check.tick',{now})
 await f.command('router.self-check.tick',{now:now+3600000})
 const check=(await f.query('router.inbox',scope)).find(row=>row.kind==='router.self-check')
 const taskId='legacy-check'
 await f.plan({...scope,sourceId:f.sourceId,messageVersion:1,operationId:'legacy-investigation',
  selfCheck:{eventId:check.id,taskId:'a',expectedRequirementRevision:1,expectedControlRevision:1,progressReassessment:true},
  tasks:[{taskId,title:'Check an internal fact',request:'Read evidence only',objective:'Read evidence only',requirements:[],workRole:'investigation',reportsFinal:false}],dependencies:[]})
 await f.complete(taskId,{result:{action:'complete',summary:'Known fact verified',evidence:['proof:fact'],limitations:[]}})
 const receipt=(await f.query('router.inbox',scope)).find(row=>row.externalProgress?.reassessment?.investigationTaskId===taskId)
 const child=await f.query('task.get',{taskId})
 const selection={items:[{taskId,scope:f.conversationId,completionCommandId:child.completion.commandId,
  expectedRequirementRevision:child.requirementRevision,expectedControlRevision:child.controlRevision,
  expectedContextRevision:child.contextRevision??0,expectedRunSequence:child.runSequence??0,expectedLeaseEpoch:child.leaseEpoch??0}],
  reason:'Operator stopped this obsolete internal follow-up.',operatorStop:true}
 await f.command('router.shared.adopt',{...scope,sessionId:GLOBAL_ROUTER_SESSION,expectedId:'router-generation-one',expectedGeneration:f.generation,eventIds:[]})
 const extra=(await f.query('router.inbox',scope)).find(row=>row.sourceId===f.sourceId)
 assert.ok(extra)
 await f.command('router.shared.hold',{...scope,sessionId:GLOBAL_ROUTER_SESSION,eventIds:[receipt.id,extra.id],packetId:'mixed-packet'})
 const preview=()=>f.query('router.historical-close.check',selection)
 assert.deepEqual((await preview()).counts,{'unresolved-effect':1},'a current parent must not be bypassed')
 const parent=await f.query('task.get',{taskId:'a'})
 const parentStop={...selection,items:[{...selection.items[0],taskId:'a',completionCommandId:parent.completion.commandId,
   expectedRequirementRevision:parent.requirementRevision,expectedControlRevision:parent.controlRevision,
   expectedContextRevision:parent.contextRevision??0,expectedRunSequence:parent.runSequence,expectedLeaseEpoch:parent.leaseEpoch}]}
 const parentPreview=await f.query('router.historical-close.check',parentStop)
 await f.command('router.historical-close.start',{...parentStop,digest:parentPreview.digest})
 const stopped=await f.query('task.get',{taskId:'a'})
 assert.equal(stopped.status,'closed')
 assert.deepEqual((await f.query('router.historical-close.check',{...selection,operatorStop:undefined})).counts,{'unresolved-effect':1})
 const candidate=await preview()
 assert.deepEqual(candidate.counts,{eligible:1})
 await f.command('router.historical-close.start',{...selection,digest:candidate.digest})
 assert.equal((await f.query('task.get',{taskId})).status,'closed')
 assert.deepEqual(await f.query('task.get',{taskId:'a'}),stopped)
 const held=await f.query('router.batch-events',{...scope,eventIds:[receipt.id,extra.id]})
 assert.equal(held.length,2)
 for(const row of held){
  assert.equal(row.sharedHold.packetId,'mixed-packet')
  assert.equal(row.state,'pending')
 }
 await f.reopen()
 assert.equal((await f.query('task.get',{taskId})).status,'closed')
 assert.deepEqual(await f.query('task.get',{taskId:'a'}),stopped)
 assert.equal((await f.query('notification.list')).length,0)
})

test('legacy consumed reassessment is available to historical review without replay or auto-close',async t=>{
 const f=await fixture(t,{channel:'im'}),scope={conversationId:f.conversationId,generation:f.generation}
 await f.plan({dependencies:[]})
 await f.complete('a',{result:{action:'blocked',summary:'The original task needs another check'}})
 const now=Date.now(),nextAt=new Date(now).toISOString()
 await f.command('router.external-progress.follow-up',{...scope,taskId:'a',taskVersion:[1,1,0],nextAt,
  nextStep:{action:'Read evidence only',owner:'Router',expectedAt:nextAt,estimated:false}})
 await f.command('router.self-check.tick',{now})
 await f.command('router.self-check.tick',{now:now+3600000})
 const check=(await f.query('router.inbox',scope)).find(row=>row.kind==='router.self-check')
 const taskId='legacy-check'
 await f.plan({...scope,sourceId:f.sourceId,messageVersion:1,operationId:'legacy-investigation',
  selfCheck:{eventId:check.id,taskId:'a',expectedRequirementRevision:1,expectedControlRevision:1,progressReassessment:true},
  tasks:[{taskId,title:'Check an internal fact',request:'Read evidence only',objective:'Read evidence only',requirements:[],workRole:'investigation',reportsFinal:false}],dependencies:[]})
 await f.complete(taskId,{result:{action:'complete',summary:'Known fact verified',evidence:['proof:fact'],limitations:[]}})
 const receipt=(await f.query('router.inbox',scope)).find(row=>row.externalProgress?.reassessment?.investigationTaskId===taskId)
 const preview=()=>f.query('router.historical-review.check',{taskIds:[taskId]})
 assert.deepEqual((await preview()).counts,{held:1},'an unconsumed result cannot be treated as received')
 await f.command('router.settle',{...scope,operationId:'receive-legacy-work',eventIds:[receipt.id],followUpDecisions:[
  {eventId:receipt.id,decision:'waiting',reason:'Receipt confirms the internal fact but the original acceptance is still incomplete.'}]})
 assert.ok((await f.query('task.get',{taskId})).completion.internalSettledAt)
 // The fixture simulates the older deployment, which did not write the settlement marker.
 const db=new DatabaseSync(f.dbPath)
 try{
  db.prepare("UPDATE dynamic_tasks SET body=json_remove(body,'$.completion.internalSettledAt') WHERE id=?").run(taskId)
  db.prepare("UPDATE dynamic_router_inbox SET body=json_set(body,'$.conversationId','other-room') WHERE id=?").run(receipt.id)
  assert.deepEqual((await preview()).counts,{held:1},'a consumed receipt from another conversation is not proof')
  db.prepare("UPDATE dynamic_router_inbox SET body=json_set(body,'$.conversationId',?) WHERE id=?").run(f.conversationId,receipt.id)
 }finally{db.close()}
 const admission=await preview()
 assert.deepEqual(admission.counts,{pending:1})
 await f.command('router.historical-review.start',{digest:admission.digest,taskIds:[taskId]})
 assert.equal((await f.query('task.get',{taskId})).status,'completed','admission alone cannot close work')
 const review=(await f.query('router.inbox',scope)).find(row=>row.selfCheck?.historicalReview?.digest===admission.digest)
 await f.command('router.self-check.page',{...scope,eventId:review.id,offset:0})
 const [child]=(await f.query('router.self-check.tasks',{...scope,eventId:review.id})).tasks
 assert.equal(child.internalResultProcessed,true)
 await f.command('router.task-close',{...scope,eventId:review.id,taskId,operationId:'close-legacy-child',
  taskVersion:[child.requirementRevision,child.controlRevision,child.contextRevision],reason:'Internal result already received; this child has no remaining work.'})
 assert.equal((await f.query('task.get',{taskId})).status,'closed')
 assert.equal((await f.query('task.get',{taskId:'a'})).status,'completed','the original task is separate')
 assert.equal((await f.query('notification.list')).length,0)
})

test('channel review freezes every authorized completed task across batches and restart',async t=>{
 const f=await fixture(t,{channel:'im'}), ids=Array.from({length:17},(_,i)=>'request-task-'+String(i).padStart(2,'0'))
 await f.plan({tasks:ids.map(taskId=>({taskId,request:'Check '+taskId,ownerActorId:'alice',groupId:f.conversationId})),dependencies:[]})
 for(const id of ids)await f.complete(id)
 const record=async(sourceId,actorId,version=1,messageId=sourceId)=>f.command('source.record-direct',{routeDirect:true,
  source:{sourceId,groupId:f.conversationId,messageId,actorId,version,text:'Please settle the previously completed work',channel:'im'},
  conversation:{conversationId:f.conversationId}})
 await record('review-request','alice')
 await record('other-review','bob')
 const auth={conversationId:f.conversationId,generation:f.generation,sourceId:'review-request',messageVersion:1}
 const preview=await f.query('router.historical-review.channel-check',auth)
 assert.equal(preview.total,17)
 const teammate=await f.query('router.historical-review.channel-check',{...auth,sourceId:'other-review'})
 assert.equal(teammate.total,17,'no second task-owner gate on existing conversation operations')
 const foreignScope={conversationId:'different-room',generation:1,sourceId:'different-request',messageVersion:1}
 await f.command('source.record-direct',{routeDirect:true,source:{sourceId:foreignScope.sourceId,groupId:foreignScope.conversationId,
  messageId:'review-in-another-room',actorId:'alice',version:1,text:'Check existing work',channel:'im'},conversation:{conversationId:foreignScope.conversationId}})
 await f.command('router.ensure',{conversationId:foreignScope.conversationId,sessionId:'different-router'})
 await assert.rejects(f.query('router.historical-review.channel-check',{...foreignScope,taskIds:[ids[0]]}),
  {code:'ROUTER_HISTORICAL_REVIEW_TASK_FORBIDDEN'})
 const args={...auth,digest:preview.digest}
 await f.command('router.historical-review.channel-start',args)
 const duplicate=await f.command('router.historical-review.channel-start',args)
 assert.deepEqual(duplicate.result.scopes,[])
 assert.equal((await f.query('task.get',{taskId:ids[0]})).status,'completed')
 const roots=(await f.query('router.inbox',{conversationId:f.conversationId})).filter(e=>e.selfCheck?.historicalReview?.digest===preview.digest)
 assert.deepEqual(roots.map(r=>r.selfCheck.taskIds.length).sort((a,b)=>a-b),[2,15])
 assert.equal(new Set(roots.flatMap(r=>r.selfCheck.taskIds)).size,17)
 assert.ok(roots.every(r=>r.suppressChannelOutcome))
 const first=roots[0],firstId=first.selfCheck.taskIds[0]
 async function readPage(root){await f.command('router.self-check.page',{...auth,eventId:root.id,offset:0})}
 await readPage(first)
 const item=await f.query('task.get',{taskId:firstId})
 await f.command('router.task-close',{...auth,eventId:first.id,taskId:firstId,operationId:'close-first',
  taskVersion:[item.requirementRevision,item.controlRevision,item.contextRevision??0],reason:'Checked the final evidence; no remaining work.'})
 await f.reopen()
 assert.deepEqual((await f.query('router.historical-review.channel-status',args)).counts,{closed:1,pending:16})
 await assert.rejects(f.query('router.historical-review.channel-status',{...args,sourceId:'other-review'}),
  {code:'ROUTER_HISTORICAL_REVIEW_NOT_FOUND'})
 const late=roots[1],lateId=late.selfCheck.taskIds[0]
 await readPage(late)
 await record('review-replaced','alice',2,'review-request')
 const still=await f.query('task.get',{taskId:lateId})
 await assert.rejects(f.command('router.task-close',{...auth,eventId:late.id,taskId:lateId,operationId:'never-close-after-edit',
  taskVersion:[still.requirementRevision,still.controlRevision,still.contextRevision??0],reason:'This old review no longer has authority.'}),
  {code:'ROUTER_HISTORICAL_REVIEW_STALE'})
 await assert.rejects(f.command('router.external-progress.follow-up',{...auth,selfCheckEventId:late.id,taskId:lateId,taskVersion:[still.requirementRevision,still.controlRevision,still.contextRevision??0],
  nextStep:{action:'Do not record a plan after the original request was replaced.',owner:'Router',expectedAt:'2099-01-01T00:00:00Z',estimated:true}}),
  {code:'ROUTER_HISTORICAL_REVIEW_STALE'})
 assert.equal((await f.query('task.get',{taskId:lateId})).status,'completed')
 assert.equal((await f.query('notification.list')).length,0)
})

test('a held historical item does not block admission of other authorized completed tasks',async t=>{
 const f=await fixture(t,{channel:'im'}),scope={conversationId:f.conversationId,generation:f.generation}
 await f.plan({dependencies:[]});await f.complete('a');await f.complete('b')
 const old=await f.query('router.historical-review.check',{taskIds:['a']})
 await f.command('router.historical-review.start',{digest:old.digest,taskIds:['a']})
 const prior=(await f.query('router.inbox',scope)).find(e=>e.selfCheck?.historicalReview?.digest===old.digest)
 const db=new DatabaseSync(f.dbPath)
 try{db.prepare("UPDATE dynamic_router_inbox SET body=json_set(body,'$.sharedHold',json_object('code','ROUTER_ADMITTED_BATCH_REVIEW_REQUIRED')) WHERE id=?").run(prior.id)}finally{db.close()}
 await f.command('source.record-direct',{routeDirect:true,source:{sourceId:'channel-resume',groupId:f.conversationId,messageId:'channel-resume',
  actorId:'alice',version:1,text:'Review all completed cases',channel:'im'},conversation:{conversationId:f.conversationId}})
 const auth={...scope,sourceId:'channel-resume',messageVersion:1}
 const next=await f.query('router.historical-review.channel-check',auth)
 assert.deepEqual(next.counts,{held:1,pending:1})
 await f.command('router.historical-review.channel-start',{...auth,digest:next.digest})
 const fresh=(await f.query('router.inbox',scope)).find(e=>e.selfCheck?.historicalReview?.digest===next.digest)
 assert.deepEqual(fresh.selfCheck.taskIds,['b'])
 assert.deepEqual((await f.query('router.historical-review.status',{digest:old.digest})).counts,{pending:1})
 assert.equal((await f.query('task.get',{taskId:'a'})).status,'completed')
 assert.equal((await f.query('notification.list')).length,0)
})

test('post-compaction work lookup reads linked tasks, not other or terminal work',async t=>{
 const f=await fixture(t,{channel:'chat-room'})
 const nextStep={action:'Check the fixture evidence',owner:'operator',expectedAt:'2027-01-01T10:00:00+08:00',estimated:false}
 await f.plan({tasks:[
  {taskId:'a',title:'Verify A',request:'Verify the current A release',objective:'Verify the current A release',groupId:f.conversationId,ownerActorId:'alice',nextStep,followUpAt:'2027-01-01T09:00:00+08:00'},
  {taskId:'b',title:'Produce B',request:'Produce B',groupId:f.conversationId,ownerActorId:'alice'},
 ]})
 const source=(await f.query('router.inbox',{conversationId:f.conversationId})).find(row=>row.sourceId===f.sourceId)
 assert.ok(source)
 await f.command('task.create',{taskId:'other',groupId:'different-room',conversationId:'different-room',ownerActorId:'alice',request:'Not in the current scope'})
 const q={conversationId:f.conversationId,eventIds:[source.id]}
 const work=await f.query('router.compacted-work',q)
 assert.deepEqual(work.map(task=>task.taskId).sort(),['a','b'])
 const a=work.find(task=>task.taskId==='a')
 assert.equal(a.objective,'Verify the current A release')
 assert.equal(a.owner,'operator')
 assert.equal(a.nextStep,nextStep.action)
 assert.equal(a.nextCheckAt,'2027-01-01T01:00:00.000Z')
 assert.deepEqual(await f.query('router.compacted-work',{...q,conversationId:'different-room'}),[])
 await f.command('task.control',{taskId:'b',control:'cancelled',expectedControlRevision:1})
 assert.deepEqual((await f.query('router.compacted-work',q)).map(task=>task.taskId),['a'])
})


test('exact operator close previews immutable versions, protects assigned work and unresolved effects, and persists a no-send receipt',async t=>{
 const f=await fixture(t,{channel:'chat-room'}),scope={conversationId:f.conversationId,generation:f.generation}
 const ids=['clear','owned','unresolved','late','uncertain-note','held-receipt']
 await f.plan({tasks:ids.map(taskId=>({taskId,request:'Verify '+taskId,ownerActorId:'alice',groupId:f.conversationId})),dependencies:[]})
 for(const id of ids)await f.complete(id,id==='unresolved'?{notification:{destination:f.conversationId,text:'Check pending acceptance'}}:
  id==='uncertain-note'?{result:{action:'blocked',summary:'Possible prior side effect',limitations:['TASK_EFFECT_UNCERTAIN_NO_REPLAY'],evidence:[]}}:{})
 const task=taskId=>f.query('task.get',{taskId})
 const toTarget=t=>({taskId:t.taskId,scope:f.conversationId,completionCommandId:t.completion.commandId,
  expectedRequirementRevision:t.requirementRevision,expectedControlRevision:t.controlRevision,
  expectedContextRevision:t.contextRevision??0,expectedRunSequence:t.runSequence??0,expectedLeaseEpoch:t.leaseEpoch??0})
 const reason='The operator confirmed that the original records contain no identifiable owner for a follow-up.'
 const check=(items,explanation=reason)=>f.query('router.historical-close.check',{items,reason:explanation})
 const apply=(preview,items,explanation=reason)=>f.command('router.historical-close.start',{digest:preview.digest,items,reason:explanation})
 const plan=async id=>{
  const t=await task(id)
  await f.command('router.external-progress.follow-up',{...scope,taskId:id,operationId:'assign-'+id,
    taskVersion:[t.requirementRevision,t.controlRevision,t.contextRevision??0],
    nextStep:{action:'Review acceptance record',owner:'Existing workline',expectedAt:'2099-01-01T00:00:00Z',estimated:true}})
 }
 await plan('owned')
 const existing=(await f.query('notification.list'))[0]
 await f.command('notification.start',{notificationId:existing.id})
 await f.reopen()
 const before=await task('clear'),beforeNotice=await f.query('notification.list')
 assert.equal(beforeNotice[0].state,'unknown')
 const [clear,owned,unresolved,late,uncertain]=await Promise.all(ids.map(async id=>toTarget(await task(id))))
 const whole=await check([clear,owned,unresolved,uncertain])
 assert.deepEqual(whole.counts,{eligible:1,'owner-or-wait-present':1,'unresolved-effect':2})
 await assert.rejects(apply(whole,[clear,owned,unresolved,uncertain]),{code:'ROUTER_HISTORICAL_CLOSE_INELIGIBLE'})
 assert.deepEqual(await task('clear'),before,'preview and refused batch never change tasks')
 const wrongScope={...clear,scope:'foreign-channel'},wrongVersion={...clear,expectedLeaseEpoch:clear.expectedLeaseEpoch+1}
 assert.deepEqual((await check([wrongScope])).counts,{'not-current':1})
 assert.deepEqual((await check([wrongVersion])).counts,{'not-current':1})
 const latePreview=await check([late]);assert.equal(latePreview.counts.eligible,1)
 await plan('late')
 await assert.rejects(apply(latePreview,[late]),{code:'ROUTER_HISTORICAL_CLOSE_STALE'})
 const candidate=await check([clear])
 const old=await f.query('router.historical-review.check',{taskIds:[clear.taskId]})
 await f.command('router.historical-review.start',{taskIds:[clear.taskId],digest:old.digest})
 assert.deepEqual((await check([clear])).counts,{'active-review':1})
 await assert.rejects(apply(candidate,[clear]),{code:'ROUTER_HISTORICAL_CLOSE_STALE'})
 const review=(await f.query('router.inbox',{conversationId:f.conversationId})).find(row=>row.selfCheck?.historicalReview?.digest===old.digest)
 const {GLOBAL_ROUTER_SESSION}=await import('../src/channels/router-identity.js')
 await f.command('router.shared.adopt',{conversationId:f.conversationId,sessionId:GLOBAL_ROUTER_SESSION,expectedId:'router-generation-one',expectedGeneration:f.generation,eventIds:[]})
 await f.command('router.shared.hold',{...scope,sessionId:GLOBAL_ROUTER_SESSION,eventIds:[review.id],packetId:'old-history-review-packet'})
 const held=()=>f.query('router.batch-events',{conversationId:f.conversationId,eventIds:[review.id]})
 const priorHold=await held()
 assert.ok(priorHold[0].sharedHold)
 assert.deepEqual(await check([clear]),candidate)
 await assert.rejects(apply(candidate,[clear],'A different authorized reason.'),{code:'ROUTER_HISTORICAL_CLOSE_STALE'})
 const {result:receipt}=await apply(candidate,[clear])
 assert.equal(receipt.counts.closed,1)
 const closed=await task('clear')
 assert.equal(closed.status,'closed');assert.equal(closed.closeKind,'not-pursuing')
 assert.equal(closed.closeReason,reason);assert.equal(closed.controlRevision,before.controlRevision+1)
 assert.deepEqual(closed.completion,before.completion);assert.deepEqual(closed.sourceRefs,before.sourceRefs)
 assert.deepEqual(await f.query('notification.list'),beforeNotice)
 assert.deepEqual(await held(),priorHold,'explicit close leaves the old held packet and its receipt unchanged')
 await f.reopen()
 assert.deepEqual(await f.query('router.historical-close.status',{digest:candidate.digest}),receipt)
 assert.deepEqual((await apply(candidate,[clear])).result,receipt)
 assert.deepEqual(await task('clear'),closed)
 assert.equal((await task('owned')).status,'completed')
 assert.equal((await task('unresolved')).status,'completed')
 assert.equal((await task('late')).status,'completed')
 const stop=async items=>f.query('router.historical-close.check',{items,reason,operatorStop:true})
 const stopApply=(preview,items)=>f.command('router.historical-close.start',{digest:preview.digest,items,reason,operatorStop:true})
 const stopProof=await stop([owned,unresolved,uncertain]);assert.equal(stopProof.operatorStop,true)
 assert.deepEqual(stopProof.counts,{eligible:1,'unresolved-effect':2})
 await assert.rejects(stopApply(stopProof,[owned,unresolved,uncertain]),{code:'ROUTER_HISTORICAL_CLOSE_INELIGIBLE'})
 const heldTask=await task('held-receipt'),heldTarget=toTarget(heldTask)
 const heldOutcome=(await f.query('router.inbox',{conversationId:f.conversationId})).find(row=>row.kind==='task.completed'&&row.taskId==='held-receipt')
 assert.ok(heldOutcome)
 await f.command('router.shared.hold',{...scope,sessionId:GLOBAL_ROUTER_SESSION,eventIds:[heldOutcome.id],packetId:'old-internal-outcome'})
 const heldInternal=()=>f.query('router.batch-events',{conversationId:f.conversationId,eventIds:[heldOutcome.id]})
 const oldInternal=await heldInternal()
 assert.deepEqual((await check([heldTarget])).counts,{'unresolved-effect':1})
 const operatorPreview=await stop([heldTarget]);assert.equal(operatorPreview.counts.eligible,1)
 assert.equal((await stopApply(operatorPreview,[heldTarget])).result.counts.closed,1)
 assert.deepEqual(await heldInternal(),oldInternal)
 assert.deepEqual((await task('held-receipt')).completion,heldTask.completion)
 const beforeOwned=await task('owned'),explicit=await stop([owned]);assert.equal(explicit.counts.eligible,1)
 await assert.rejects(apply(explicit,[owned]),{code:'ROUTER_HISTORICAL_CLOSE_STALE'})
 assert.equal((await stopApply(explicit,[owned])).result.counts.closed,1)
 assert.deepEqual((await task('owned')).completion,beforeOwned.completion)
 assert.equal((await task('owned')).status,'closed')
 assert.deepEqual(await f.query('notification.list'),beforeNotice)
 assert.equal((await task('unresolved')).status,'completed')
})

test('explicit successful Work delivers without a second team review; blocked next step remains readable',async t=>{
 const {completionReplyId,currentOutcomeBinding,completionResultView,isAchievedWorkOutcome}=await import('../src/channels/router-task-context.js')
 const f=await fixture(t,{channel:'im'}),{command,query,conversationId,sourceId,generation}=f
 await f.plan({tasks:['worker','summary'].map(taskId=>({taskId,request:taskId,workRole:'general',reportsFinal:taskId==='summary'})),dependencies:[]})
 const {binding:workBinding,wakeIds}= (await command('task.claim',{taskId:'worker'})).result
 await command('task.interrupted',{binding:workBinding,summary:'Unrelated check stopped',technicalFailure:{code:'TASK_PI_PROVIDER_ERROR'}})
 await command('wake.ack',{binding:workBinding,wakeIds})
 await command('task.drained',{binding:workBinding})
 const {event}=await f.complete('summary',{result:{action:'complete',workConclusion:'achieved',summary:'Verified requested result',evidence:['check:ok'],limitations:[]}})
 assert.equal(isAchievedWorkOutcome(event),true)
 assert.equal((await query('router.team-outcome',{conversationId,generation,taskId:'summary',eventId:event.id})).needsReview,true)
 const binding=currentOutcomeBinding(await query('task.get',{taskId:'summary'}),event,conversationId)
 const notificationId=completionReplyId(conversationId,event.id,sourceId,1)
 await command('notification.prepare',{notificationId,kind:'router-reply',routerGeneration:generation,requirementRevision:binding.requirementRevision,
   payload:{conversationId,sourceId,sourceVersion:1,sourceRef:{messageId:'user-order',messageVersion:1,actorId:'alice'},text:'Verified.',completionBinding:binding}})
 assert.ok(await query('notification.get',{notificationId}))
 const nextStep={action:'Validate the second entry',owner:'Work',deadline:'2026-12-05T10:00:00+08:00',deadlineEstimated:true}
 const blocked={action:'blocked',workConclusion:'not-achieved',summary:'Partial result',evidence:[],limitations:[],nextStep}
 assert.equal(isAchievedWorkOutcome({...event,result:blocked}),false)
 assert.deepEqual(completionResultView(blocked).nextStep,nextStep)
 assert.equal(isAchievedWorkOutcome({...event,result:{action:'complete'}}),false)
})

test('a new authenticated reply can reopen an operator-closed original task without making another task',async t=>{
 const f=await fixture(t,{channel:'chat-room'}); await f.plan({tasks:[{taskId:'a',request:'Verify the published result'}],dependencies:[]}); await f.complete()
 const router={conversationId:f.conversationId,generation:f.generation}
 const get=()=>f.query('task.get',{taskId:'a'})
 const prior=await get()
 const items=[{taskId:'a',scope:f.conversationId,completionCommandId:prior.completion.commandId,
  expectedRequirementRevision:prior.requirementRevision,expectedControlRevision:prior.controlRevision,
  expectedContextRevision:prior.contextRevision??0,expectedRunSequence:prior.runSequence??0,expectedLeaseEpoch:prior.leaseEpoch??0}]
 const stop={items,reason:'Operator stopped following this historic result.',operatorStop:true}
 const preview=await f.query('router.historical-close.check',stop)
 await f.command('router.historical-close.start',{...stop,digest:preview.digest})
 const closed=await get(); assert.equal(closed.status,'closed')
 const sourceId='fresh-evidence'
 await f.command('source.record-direct',{routeDirect:true,source:{sourceId,groupId:f.conversationId,messageId:'fresh-user-evidence',quotedMessageId:'user-order',actorId:'alice',version:1,channel:'chat-room',text:'The required independent evidence is now available. Please continue the original verification.'},conversation:{conversationId:f.conversationId}})
 await f.command('router.task-action',{...router,operationId:'same-goal-with-fresh-evidence',kind:'task.reopen',sameGoal:true,sourceId,messageVersion:1,
   action:{taskId:'a',expectedRequirementRevision:closed.requirementRevision,expectedControlRevision:closed.controlRevision},
   handoff:'Continue the original verification with newly supplied independent evidence.'})
 const current=await get(); assert.equal(current.status,'active');assert.equal(current.sessionId,prior.sessionId);assert.ok(current.sourceRefs.includes(sourceId))
 assert.equal((await f.query('task.list')).length,1)
})

test('minute cutover retires only unheld old patrol, preserving uncertain receipts',async t=>{
 const f=await fixture(t,{channel:'im'}),now=Date.now()+1000
 const db=new DatabaseSync(f.dbPath)
 try{
  db.prepare('DELETE FROM dynamic_router_upgrade_audit WHERE id=?').run('router-task-reminder-cutover-v1')
  const put=db.prepare('INSERT INTO dynamic_router_inbox(id,body) VALUES (?,?)')
  const rows=[
   ['old-unheld','router.self-check',{},{}],
   ['shared-held','router.self-check.completed',{sharedHold:{code:'ROUTER_PRIOR_SESSION_EFFECT_UNKNOWN'}},{}],
   ['delivery-held','router.self-check',{deliveryHold:{code:'ROUTER_BATCH_NO_PROGRESS'}},{}],
   ['historical','router.self-check.completed',{},{historicalReview:{id:'historical'}}],
   ['normal','source.message',{},{ }]
  ]
  for(const [id,kind,fields,selfCheck] of rows)put.run(id,JSON.stringify({id,eventId:id,kind,state:'pending',
   conversationId:f.conversationId,createdAt:new Date(now-1000).toISOString(),selfCheck,...fields}))
  await f.command('router.self-check.tick',{now})
  const get=db.prepare('SELECT body FROM dynamic_router_inbox WHERE id=?')
  const row=id=>JSON.parse(get.get(id).body)
  assert.equal(row('old-unheld').state,'consumed')
  assert.equal(row('old-unheld').retiredBy,'router-task-reminder-cutover-v1')
  for(const id of ['shared-held','delivery-held','historical','normal']) {
   assert.equal(row(id).state,'pending',id)
   assert.equal(row(id).retiredBy,undefined,id)
  }
  assert.equal(row('shared-held').sharedHold.code,'ROUTER_PRIOR_SESSION_EFFECT_UNKNOWN')
  assert.equal(row('delivery-held').deliveryHold.code,'ROUTER_BATCH_NO_PROGRESS')
 }finally{db.close()}
})


for(const state of ['no notification','unknown','delivered','failed'])test('assistance scan distinguishes '+state+' across checks and restart',async t=>{
 const f=await fixture(t,{channel:'chat-room'}),scope={conversationId:f.conversationId,generation:f.generation}
 await f.command('router.ensure',{conversationId:'helper-room',sessionId:'helper-router'})
 await f.plan()
 const {event}=await f.complete(),task=await f.query('task.get',{taskId:'a'})
 const outcome=(await f.query('router.inbox',{conversationId:f.conversationId})).find(row=>row.taskEventId===event.id)
 const intent={eventId:outcome.id,destinationScopeId:'helper-room',recipientActorId:'helper-actor'}
 await f.command('router.external-progress.follow-up',{...scope,taskId:'a',taskVersion:[task.requirementRevision,task.controlRevision,task.contextRevision??0],
  collaborators:[{name:'Helper',actorId:'helper-actor',responsibility:'Provide sample'}],
  nextStep:{action:'Provide sample',owner:'Helper',expectedAt:'2099-01-01T00:00:00Z',estimated:true,waitKind:'reply',waitingFor:'Sample',assistanceIntent:intent}})
 const existing=()=>f.query('router.inbox',{conversationId:f.conversationId})
 const pending=async()=>(await existing()).filter(row=>row.selfCheck?.taskReminder?.assistanceGap)
 const at=Date.now()+60000, tick=now=>f.command('router.self-check.tick',{now})
 await tick(at);assert.equal((await pending()).length,0)
 if(state!=='no notification'){
  const {crossChannelReplyId}=await import('../src/channels/router-task-context.js')
  const notificationId=crossChannelReplyId(event.id,intent.destinationScopeId)
  const bound=await f.query('router.cross-channel-request',{conversationId:f.conversationId,eventId:outcome.id})
  await f.command('notification.prepare',{notificationId,routerGeneration:f.generation,kind:'cross-channel-reply',taskId:null,requirementRevision:1,
   payload:{conversationId:intent.destinationScopeId,channelDestination:{channelId:'fixture',conversationId:'helper-room',type:'chat'},actorId:intent.recipientActorId,
    crossChannelRequest:bound.request,destinationName:'Helper',recipientActorIds:[],text:'Please provide the sample.',replyKind:'substantive',replyPurpose:'task-update'}})
  const started=await f.command('notification.start',{notificationId})
  await f.command('notification.receipt',{notificationId,dispatchToken:started.result.notification.dispatchToken,state,
   ...(state==='delivered'?{receipt:{messageId:'same-original'}}:{}),
   ...(state==='failed'?{error:{phase:'send',knownNotSent:true,retryable:false,message:'Fixture send permanently rejected'}}:{})})
 }
 await f.command('router.settle',{...scope,operationId:'assistance-original-settle',eventIds:[outcome.id]})
 await tick(at+60000);assert.equal((await pending()).length,0)
 await f.reopen();await tick(at+120000)
 if(state==='delivered'||state==='unknown'){
  assert.equal((await pending()).length,0)
  assert.deepEqual((await f.query('notification.list')).map(n=>n.state),[state])
  return
 }
 const [gap]=await pending();assert.ok(gap)
 assert.equal(gap.selfCheck.taskReminder.assistanceGap.originalEventId,outcome.id)
 assert.equal(gap.selfCheck.taskReminder.assistanceGap.recipientActorId,'helper-actor')
 assert.equal(gap.selfCheck.taskReminder.assistanceGap.reason,state==='failed'?'known-not-sent':'not-recorded')
 await tick(at+180000);assert.deepEqual((await pending()).map(row=>row.id),[gap.id])
 assert.equal((await f.query('notification.list')).length,state==='failed'?1:0)
})

test('current Work collaboration can bind only its delivered receipt for the intended actor',async t=>{
 const f=await fixture(t,{channel:'chat-room'})
 await f.plan()
 const {event}=await f.complete()
 const task=await f.query('task.get',{taskId:'a'})
 const [outcome]=(await f.query('router.inbox',{conversationId:f.conversationId})).filter(row=>row.taskEventId===event.id)
 const conversationId=f.conversationId,generation=f.generation
 const bound=await f.query('router.cross-channel-request',{conversationId,eventId:outcome.id})
 assert.ok(bound)
 const {crossChannelReplyId}=await import('../src/channels/router-task-context.js')
 const destination='fixture-assistance-target',notificationId=crossChannelReplyId(event.id,destination)
 const actorId='fixture-helper'
 const args={conversationId,generation,taskId:'a',taskVersion:[task.requirementRevision,task.controlRevision,task.contextRevision??0]}
 const plan=recipientActorId=>({
  ...args,collaborators:[{name:'Helper',responsibility:'Provide the sample',actorId:recipientActorId}],
  nextStep:{action:'Provide the sample',owner:'Helper',expectedAt:'2099-01-01T00:00:00Z',estimated:true,
   waitKind:'reply',waitingFor:'Authorized sample',assistanceReceipt:{notificationId,recipientActorId}}
 })
 await assert.rejects(f.command('router.external-progress.follow-up',plan(actorId)),{code:'ROUTER_ASSISTANCE_RECEIPT_UNVERIFIED'})
 await f.command('notification.prepare',{notificationId,routerGeneration:generation,kind:'cross-channel-reply',taskId:null,requirementRevision:1,
  payload:{conversationId:destination,channelDestination:{channelId:'fixture',conversationId:destination,type:'chat'},actorId,
   crossChannelRequest:bound.request,destinationName:'Helper',recipientActorIds:[],text:'Please provide the sample.',replyKind:'substantive',replyPurpose:'task-update'}})
 await assert.rejects(f.command('router.external-progress.follow-up',plan(actorId)),{code:'ROUTER_ASSISTANCE_RECEIPT_UNVERIFIED'})
 const started=await f.command('notification.start',{notificationId})
 const dispatchToken=started.result.notification.dispatchToken
 await f.command('notification.receipt',{notificationId,dispatchToken,state:'unknown',reason:'fixture acknowledgement lost'})
 await assert.rejects(f.command('router.external-progress.follow-up',plan(actorId)),{code:'ROUTER_ASSISTANCE_RECEIPT_UNVERIFIED'})
 await f.command('notification.reconcile',{notificationId,state:'delivered',evidenceRef:'fixture-readback',receipt:{messageId:'fixture-visible'}})
 await assert.rejects(f.command('router.external-progress.follow-up',plan('requester')),{code:'ROUTER_ASSISTANCE_RECEIPT_UNVERIFIED'})
 const result=await f.command('router.external-progress.follow-up',plan(actorId))
 assert.deepEqual(result.result.nextStep.assistanceReceipt,{notificationId,recipientActorId:actorId})
 await f.reopen()
 const current=await f.query('router.reply-history',{conversationId,notificationId})
 assert.equal(current.replies[0].state,'delivered')
 assert.deepEqual(current.replies[0].recipientActorIds,[actorId])
 assert.equal((await f.query('notification.list')).length,1)
})

test('a held assistance gap does not block a different conversation across restart',async t=>{
 const {GLOBAL_ROUTER_SESSION}=await import('../src/channels/router-identity.js')
 const f=await fixture(t,{channel:'chat-room'})
 await f.command('router.ensure',{conversationId:'helper-room',sessionId:'helper-router'})
 async function register(conversationId,sourceId,taskId){
  await f.plan({conversationId,sourceId,operationId:'plan-'+taskId,tasks:[{taskId,request:'Get sample'}],dependencies:[]})
  const {event}=await f.complete(taskId),task=await f.query('task.get',{taskId})
  const scope={conversationId,generation:f.generation}
  const outcome=(await f.query('router.inbox',{conversationId})).find(row=>row.taskEventId===event.id)
  await f.command('router.external-progress.follow-up',{...scope,taskId,taskVersion:[task.requirementRevision,task.controlRevision,task.contextRevision??0],
   collaborators:[{name:'Helper',actorId:'helper-actor',responsibility:'Provide sample'}],
   nextStep:{action:'Provide sample',owner:'Helper',expectedAt:'2099-01-01T00:00:00Z',estimated:true,waitKind:'reply',waitingFor:'Sample',
    assistanceIntent:{eventId:outcome.id,destinationScopeId:'helper-room',recipientActorId:'helper-actor'}}})
  await f.command('router.settle',{...scope,operationId:'settle-'+taskId,eventIds:[outcome.id]})
 }
 await register(f.conversationId,f.sourceId,'a')
 const at=Date.now()+60000,tick=offset=>f.command('router.self-check.tick',{now:at+offset})
 const gaps=()=>{
  const db=new DatabaseSync(f.dbPath,{readOnly:true})
  try{return db.prepare("SELECT body FROM dynamic_router_inbox WHERE json_type(body,'$.selfCheck.taskReminder.assistanceGap')='object' ORDER BY json_extract(body,'$.createdAt')").all().map(({body})=>JSON.parse(body))}
  finally{db.close()}
 }
 await tick(0)
 await tick(60000)
 const [a]=gaps();assert.equal(a?.taskId,'a')
 await f.command('source.record-direct',{routeDirect:true,source:{sourceId:'source-b',groupId:'conversation-b',messageId:'order-b',actorId:'bob',version:1,channel:'chat-room',text:'Get a different sample'},conversation:{conversationId:'conversation-b'}})
 await f.command('router.ensure',{conversationId:'conversation-b',sessionId:'other-router'})
 await register('conversation-b','source-b','b')
 await tick(120000);await tick(180000)
 assert.deepEqual(gaps().map(row=>row.id),[a.id])
 await f.command('router.shared.adopt',{conversationId:f.conversationId,sessionId:GLOBAL_ROUTER_SESSION,expectedId:'router-generation-one',expectedGeneration:f.generation,eventIds:[]})
 await f.command('router.shared.hold',{conversationId:f.conversationId,generation:f.generation,sessionId:GLOBAL_ROUTER_SESSION,eventIds:[a.id],packetId:'interrupted-assistance-review'})
 const [held]=gaps();assert.equal(held.sharedHold.packetId,'interrupted-assistance-review')
 await f.reopen()
 await tick(240000);assert.deepEqual(gaps(),[held])
 await tick(300000);await tick(360000)
 const [stillHeld,b]=gaps();assert.deepEqual(stillHeld,held)
 assert.equal(b?.taskId,'b');assert.equal(b.conversationId,'conversation-b')
 assert.equal(gaps().length,2)
 assert.deepEqual(await f.query('notification.list'),[])
})

test('assistance scan reaches a missing send behind a full page of retries',async t=>{
 const f=await fixture(t,{channel:'chat-room'}),scope={conversationId:f.conversationId,generation:f.generation}
 const {crossChannelReplyId}=await import('../src/channels/router-task-context.js')
 await f.command('router.ensure',{conversationId:'helper-room',sessionId:'helper-router'})
 const retrying=Array.from({length:32},(_,i)=>'retry-'+String(i).padStart(2,'0'))
 const missing='unsent'
 await f.plan({tasks:[...retrying,missing].map(taskId=>({taskId,request:'Get a sample'})),dependencies:[]})
 const retryIds=[]
 for(const taskId of [...retrying,missing]){
  const {event}=await f.complete(taskId),task=await f.query('task.get',{taskId})
  const outcome=(await f.query('router.inbox',{conversationId:f.conversationId})).find(row=>row.taskEventId===event.id)
  const intent={eventId:outcome.id,destinationScopeId:'helper-room',recipientActorId:'helper-actor'}
  await f.command('router.external-progress.follow-up',{...scope,taskId,taskVersion:[task.requirementRevision,task.controlRevision,task.contextRevision??0],
   collaborators:[{name:'Helper',actorId:'helper-actor',responsibility:'Provide sample'}],
   nextStep:{action:'Provide sample',owner:'Helper',expectedAt:'2099-01-01T00:00:00Z',estimated:true,waitKind:'reply',waitingFor:'Sample',assistanceIntent:intent}})
  if(taskId!==missing){
   const notificationId=crossChannelReplyId(event.id,intent.destinationScopeId)
   const {request}=await f.query('router.cross-channel-request',{conversationId:f.conversationId,eventId:outcome.id})
   await f.command('notification.prepare',{notificationId,routerGeneration:f.generation,kind:'cross-channel-reply',taskId:null,requirementRevision:1,
    payload:{conversationId:intent.destinationScopeId,channelDestination:{channelId:'fixture',conversationId:'helper-room',type:'chat'},actorId:intent.recipientActorId,
     crossChannelRequest:request,destinationName:'Helper',recipientActorIds:[],text:'Please provide the sample.',replyKind:'substantive',replyPurpose:'task-update'}})
   const started=await f.command('notification.start',{notificationId})
   await f.command('notification.receipt',{notificationId,dispatchToken:started.result.notification.dispatchToken,state:'failed',
    error:{phase:'send',knownNotSent:true,retryable:true,message:'Transport rejected before sending'}})
   retryIds.push(notificationId)
  }
  await f.command('router.settle',{...scope,operationId:'settle-'+taskId,eventIds:[outcome.id]})
 }
 const gaps=async()=>(await f.query('router.inbox',{conversationId:f.conversationId})).filter(row=>row.selfCheck?.taskReminder?.assistanceGap)
 const at=Date.now()+60000,tick=offset=>f.command('router.self-check.tick',{now:at+offset})
 await tick(0);assert.deepEqual(await gaps(),[])
 await f.reopen()
 await tick(60000)
 const [gap]=await gaps()
 assert.equal(gap?.taskId,missing)
 assert.equal(gap.selfCheck.taskReminder.assistanceGap.reason,'not-recorded')
 await tick(120000);assert.deepEqual((await gaps()).map(row=>row.id),[gap.id])
 const notices=await f.query('notification.list')
 assert.deepEqual(notices.map(row=>row.id).sort(),retryIds.sort())
 assert.ok(notices.every(row=>row.state==='failed'&&row.deliveryError.retryable===true))
})