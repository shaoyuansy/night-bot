import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {openDynamicTaskStore} from '../packages/dingtalk-core/dynamic-task-store.js'
import {residentRouterHost,channelMessage,requestEnvelope,requestText,eventually} from './fixtures/resident-router-host.js'
import {nativeTestTimeout} from './fixtures/native-lifecycle.js'
import {GLOBAL_ROUTER_SCOPE,GLOBAL_ROUTER_SESSION} from '../src/channels/router-identity.js'

const call=(tool,args)=>({tool,args})
const lastCall=body=>body.messages.at(-1)?.role==='tool'?body.messages.findLast(message=>message.role==='assistant')?.tool_calls?.at(-1)?.function?.name:undefined
const settle=(input,extra={})=>call('resident_router_settle',{operationId:'settle:'+input.events.map(row=>row.id).join(','),eventIds:input.events.map(row=>row.id),...extra})
const taskInput=body=>requestText(body).flatMap(text=>{try{const value=JSON.parse(text);return value.task?.taskId?[value]:[]}catch{return []}}).at(-1)

test('one-shot can notify another channel; repeating silent schedule uses only the shared Router and Work, including restart', {timeout:nativeTestTimeout(50000)},async t=>{
  const rooms={a:channelMessage('origin',{text:'Set a one-shot reminder and a silent repeating check.',conversationName:'Origin'}),b:channelMessage('target',{channelId:'another',conversationId:'other-room',senderId:'bob',conversationName:'Reports',text:'Fixture destination'})}
  const created=[],wakes=new Set(),completed=new Set(),sessions=[],notified=new Set()
  let at,firstDeliveryLost=false,stage=0
  const scheduledCandidates=new Map(),proofHandoff='Acceptance Evidence is now registered; verify the offline fixture again.'
  const h=await residentRouterHost(t,body=>{
    const router=requestEnvelope(body,'Router 请求：'),last=lastCall(body)
    if(!router){
      const work=taskInput(body)
      if(!work)return {text:'Idle'}
      sessions.push(work.task.taskId)
      return last==='task_result'?{text:'Done'}:call('task_result',{decision:{action:'complete',summary:work.handoffs?.some(item=>item.text===proofHandoff)?'Acceptance evidence verified.':'Acceptance evidence unavailable.',evidence:[],limitations:[]}})
    }
    if(last==='resident_router_settle')return {text:'Settled'}
    const event=router.events[0]
    if(event.schedule){
      assert.equal(router.conversationId,GLOBAL_ROUTER_SCOPE)
      const prompt=requestText(body).join('\n')
      if(event.kind==='task.completed'){
        assert.doesNotMatch(prompt,/查询此排期的历史任务和结果用 resident_schedule_task_query/)
        completed.add(event.id);return settle(router)
      }
      assert.match(prompt,/查询此排期的历史任务和结果用 resident_schedule_task_query/)
      wakes.add(event.id)
      assert.equal(event.source.conversationId,GLOBAL_ROUTER_SCOPE)
      if(event.schedule.instruction.includes('silent')){
        const toolResult=()=>JSON.parse(body.messages.at(-1).content)
        if(last==='resident_task_plan'||last==='resident_task_action')return settle(router)
        if(last==='resident_schedule_task_query'){
          const {tasks,nextCursor}=toolResult()
          assert.equal(nextCursor,null)
          if(!tasks.length)return call('resident_task_plan',{operationId:'one-work',sourceId:event.sourceId,messageVersion:1,tasks:[{taskId:'timer-work',title:'Verify fixture',objective:'Check the offline fixture',requirements:[],handoff:'Verify the offline fixture.'}],dependencies:[]})
          assert.deepEqual(tasks.map(task=>[task.taskId,task.status]),[['timer-work','completed']])
          assert.equal(tasks[0].result.summary,'Acceptance evidence unavailable.')
          scheduledCandidates.set(event.id,tasks[0])
          return call('resident_schedule_channels',{})
        }
        if(last==='resident_schedule_channels'){
          if(!toolResult().channels.some(row=>row.conversationName==='Acceptance Evidence'))return settle(router)
          const prior=scheduledCandidates.get(event.id)
          return call('resident_task_action',{operationId:'resume-after-evidence',kind:'reopen',sameGoal:true,taskId:prior.taskId,
            sourceId:event.sourceId,messageVersion:event.messageVersion,expectedRequirementRevision:prior.requirementRevision,expectedControlRevision:prior.controlRevision,handoff:proofHandoff})
        }
        return call('resident_schedule_task_query',{eventId:event.id,limit:1})
      }
      if(last==='resident_schedule_reply'){notified.add(event.id);return settle(router)}
      if(last==='resident_schedule_channels'){
        const choices=JSON.parse(body.messages.at(-1).content).channels
        const target=choices.find(row=>row.channelId==='another')
        assert.ok(target)
        return call('resident_schedule_reply',{eventId:event.id,scopeId:target.scopeId,text:'Scheduled fixture result.'})
      }
      return call('resident_schedule_channels',{})
    }
    const source=event.source
    if(source?.messageId==='origin'){
      if(last==='platform_schedule_submit'){
        const result=JSON.parse(body.messages.at(-1).content)
        assert.equal(result.status,'scheduled')
        created.push(result.scheduleId)
      }
      if(stage++===0){
        at=new Date(Date.now()+2500).toISOString()
        return call('platform_schedule_submit',{operationId:'one-shot',title:'Report once',prompt:'Notify Reports of the fixture result.',at})
      }
      if(stage===2)return call('platform_schedule_submit',{operationId:'recurring',title:'Silent verification',prompt:'silently verify the offline fixture; do not notify any channel.',every_seconds:600})
    }
    return settle(router,{noTaskDispositions:[{eventId:event.id,sourceQuote:source?.text??'',outcome:'context-only',reason:'Configured schedules or fixture context.'}]})
  },{config:{globalRouter:true},channelIds:['resident-fixture','another'],wrapStore:store=>({...store,async command(command){
    const receipt=await store.command(command)
    if(command.kind==='router.schedule.enqueue'&&!firstDeliveryLost){
      firstDeliveryLost=true
      throw new Error('fixture stops after Router enqueue, before native acknowledgement')
    }
    return receipt
  }})})
  const destination=await h.host.ctx.channels.registerConversation(rooms.b)
  assert.deepEqual(await h.query('source.list',{groupId:destination.sessionId}),[])
  await h.service.whenIdle()
  await h.receive(rooms.a);await h.service.whenIdle()
  assert.equal(created.length,2,JSON.stringify({results:h.results,alerts:h.service.listAlerts(),inbox:await h.query("router.pending-conversations"),stage,requests:h.requests.map(b=>b.tools?.map(t=>t.function.name).filter(n=>n.includes("schedule")))}))
  const scheduler=h.host.ctx.schedule,domain=await scheduler.getDomain(),tasks=domain.table('tasks')
  for(const id of created){
    const record=tasks.get(id)
    assert.equal(record.sessionId,GLOBAL_ROUTER_SESSION)
    assert.equal(record.groupId,undefined)
    assert.equal(record.record.groupId,undefined)
    assert.equal(record.record.conversationId,undefined)
  }
  await eventually(()=>firstDeliveryLost,'occurrence enqueued before scheduler acknowledgment')
  await h.restart()
  await eventually(()=>notified.size===1,'restarted Router delivers one chosen notification')
  await h.service.whenIdle()
  const next=h.host.ctx.schedule,recurring=(await next.getDomain()).table('tasks'),record=recurring.get(created[1])
  await recurring.put(created[1],{...record,record:{...record.record,scheduledAt:new Date(Date.now()-100).toISOString()}})
  next.start()
  await eventually(()=>completed.size===1,'silent recurring Work completion reaches Router')
  await h.service.whenIdle()
  assert.deepEqual([...new Set(sessions)],['timer-work'])
  assert.equal((await h.query('task.get',{taskId:'timer-work'})).groupId,null)
  assert.deepEqual(h.sent.map(({channelId,conversationId,text,replyToMessageId,recipientIds})=>({channelId,conversationId,text,replyToMessageId,recipientIds})),
    [{channelId:'another',conversationId:'other-room',text:'Scheduled fixture result.',replyToMessageId:undefined,recipientIds:[]}])
  const notice=(await h.query('notification.list')).find(item=>item.kind==='schedule-reply')
  assert.equal(notice.state,'delivered')
  assert.equal(notice.payload.sourceRef,undefined)
  assert.equal(notice.payload.conversationId,destination.sessionId)
  assert.equal(wakes.size,2)
  const following=recurring.get(created[1])
  await recurring.put(created[1],{...following,record:{...following.record,scheduledAt:new Date(Date.now()-100).toISOString()}})
  next.start()
  await eventually(()=>wakes.size===3,'second recurring occurrence sees prior work')
  await h.service.whenIdle()
  assert.equal(completed.size,1)
  const priorTask=await h.query('task.get',{taskId:'timer-work'})
  await h.host.ctx.channels.registerConversation(channelMessage('new-proof',{channelId:'another',conversationId:'acceptance-evidence',senderId:'bob',conversationName:'Acceptance Evidence'}))
  const unblocked=recurring.get(created[1])
  await recurring.put(created[1],{...unblocked,record:{...unblocked.record,scheduledAt:new Date(Date.now()-100).toISOString()}})
  next.start()
  await eventually(()=>completed.size===2,'third occurrence completes the original task after evidence becomes available')
  await h.service.whenIdle()
  const advanced=await h.query('task.get',{taskId:'timer-work'})
  assert.ok(advanced.runSequence>priorTask.runSequence)
  assert.match(JSON.stringify(advanced.completion),/Acceptance evidence verified/)
  assert.deepEqual([...new Set(sessions)],['timer-work'])
  assert.equal((await next.catalog()).find(row=>row.id===created[1]).status,'active')
  assert.ok(!h.host.ctx.agents.get('session-platform-schedule-'+created[0]))
})

test('channel-free Router can find, update and cancel a timer without rearming a cancelled create', {timeout:nativeTestTimeout(35000)},async t=>{
  let targetId
  const management=[]
  const h=await residentRouterHost(t,body=>{
    const router=requestEnvelope(body,'Router 请求：'),last=lastCall(body)
    if(!router)return {text:'Idle'}
    if(last==='resident_router_settle')return {text:'Settled'}
    if(router.events[0]?.kind!=='router.schedule')return settle(router)
    const action=router.events[0].schedule.instruction
    if(last==='platform_schedule_list'){
      const result=JSON.parse(body.messages.at(-1).content)
      assert.deepEqual(result.schedules.map(schedule=>schedule.scheduleId),[targetId])
      return call('platform_schedule_update',{operationId:'edit',scheduleId:targetId,change:{title:'Modified timer',prompt:'New instruction, still silent.',every_seconds:900}})
    }
    if(last==='platform_schedule_update'||last==='platform_schedule_delete'){
      management.push(JSON.parse(body.messages.at(-1).content))
      return settle(router)
    }
    if(action==='Find and edit the future timer.')return call('platform_schedule_list',{})
    if(action==='Cancel the future timer.')return call('platform_schedule_delete',{operationId:'stop',scheduleId:targetId})
    throw new Error('Unexpected scheduled work: '+action)
  },{config:{globalRouter:true},channelIds:[]})

  await h.service.routerSelfCheck(Date.now())
  await h.service.routerSelfCheck((await h.query('router.self-check.clock')).nextAt)
  await h.service.whenIdle()
  const scheduler=h.host.ctx.schedule
  const input={title:'Future timer',prompt:'Only do the work.',every_seconds:600}
  const pending=await scheduler.createRouter(input,'fixture-stable-create')
  targetId=pending.id
  async function trigger(instruction){
    await scheduler.create(GLOBAL_ROUTER_SESSION,{title:'Management',prompt:instruction,at:new Date(Date.now()+300).toISOString()})
    await eventually(()=>management.length===(instruction.startsWith('Cancel')?2:1),instruction)
    await h.service.whenIdle()
  }
  await trigger('Find and edit the future timer.')
  assert.equal(management[0].status,'updated')
  const row=(await scheduler.catalog()).find(schedule=>schedule.id===targetId)
  assert.equal(row.title,'Modified timer')
  assert.equal(row.prompt,'New instruction, still silent.')
  assert.equal(row.everySeconds,900)
  await trigger('Cancel the future timer.')
  assert.equal(management[1].status,'cancelled')
  assert.ok(!(await scheduler.catalog()).some(schedule=>schedule.id===targetId))
  await assert.rejects(scheduler.createRouter(input,'fixture-stable-create'),/NIGHT_SCHEDULE_ROUTER_CANCELLED/)
  const native=(await scheduler.getDomain()).table('tasks')
  await native.put('retired-legacy-fixture',{sessionId:'session-platform-schedule-retired-fixture',
    record:{...pending,id:'retired-legacy-fixture'},status:'active'})
  assert.equal((await scheduler.catalog()).find(row=>row.id==='retired-legacy-fixture').status,'inactive')
  assert.deepEqual(h.sent,[])
})

test('daily work log reads actual committed Router schedule registrations, not the live catalog',{timeout:nativeTestTimeout(30000)},async t=>{
 const {collectWorkLogEvidence}=await import('../src/work-log/evidence.js')
 const {localStamp,shiftDay}=await import('../src/work-log/calendar.js')
 const day=localStamp(Date.now(),'UTC').day,tomorrow=shiftDay(day),at=tomorrow+'T09:00:00.000Z'
 let registered
 const h=await residentRouterHost(t,body=>{
  const input=requestEnvelope(body,'Router 请求：'),last=lastCall(body)
  if(!input||last==='resident_router_settle')return {text:'Settled'}
  if(last==='platform_schedule_submit'){
   registered=JSON.parse(body.messages.at(-1).content).scheduleId
   return settle(input,{noTaskDispositions:input.events.filter(row=>row.source).map(row=>({eventId:row.id,sourceQuote:row.source.text,outcome:'context-only',reason:'Fixture scheduled.'}))})
  }
  return call('platform_schedule_submit',{operationId:'work-log-registration',title:'Tomorrow verification',prompt:'Unique private fixture instructions',at})
 },{config:{globalRouter:true}})
 await h.receive(channelMessage('register-plan-for-diary'));await h.service.whenIdle()
 assert.ok(registered)
 const observedAt=Date.parse(tomorrow+'T00:00:00.000Z')
 const evidence=await collectWorkLogEvidence({store:h.service.store,persistence:h.host.ctx.sessionPersistence,
  day,timezone:'UTC',cutoff:observedAt-1,observedAt})
 assert.equal(evidence.plans.length,1)
 assert.ok(evidence.plans[0].text.includes(registered))
 assert.ok(evidence.plans[0].text.includes(tomorrow+' 09:00'))
 assert.doesNotMatch(evidence.plans[0].text,/Unique private fixture instructions/)
})

test('schedule task pages retain older active work and exclude current, archived and other scopes',async t=>{
  const root=await mkdtemp(join(tmpdir(),'night-schedule-pages-')),dbPath=join(root,'tasks.sqlite')
  const store=await openDynamicTaskStore({dbPath,initialize:true,instanceId:'schedule-pages',ownerActorId:'operator',webActorId:'operator'})
  t.after(async()=>{await store.close();await rm(root,{recursive:true,force:true})})
  const enqueue=async(scheduleId,occurrenceAt)=>(await store.command({id:scheduleId+occurrenceAt,kind:'router.schedule.enqueue',
    args:{scheduleId,occurrenceAt,instruction:'Follow up on fixture.',actorId:'operator'}})).result.eventId
  const origins=[]
  for(const [scheduleId,time] of [['primary','2026-01-01'],['other','2026-01-01'],['primary','2026-01-02'],['primary','2026-01-03']]){
    const eventId=await enqueue(scheduleId,time+'T12:00:00.000Z')
    const [event]=await store.query({kind:'router.batch-events',eventIds:[eventId],conversationId:GLOBAL_ROUTER_SCOPE})
    origins.push(event)
  }
  const [older,other,recent,current]=origins
  const db=new DatabaseSync(dbPath)
  try{
    const live=db.prepare('INSERT INTO dynamic_tasks(id,body) VALUES (?,?)')
    const archived=db.prepare('INSERT INTO dynamic_archived_tasks(id,body,sequence) VALUES (?,?,1)')
    const route=db.prepare('INSERT INTO dynamic_router_work_routes(id,body) VALUES (?,?)')
    const seed=(taskId,sourceId,{status='completed',scope=GLOBAL_ROUTER_SCOPE,isArchived=false}={})=>{
      ;(isArchived?archived:live).run(taskId,JSON.stringify({taskId,title:taskId,sourceRefs:[sourceId],metadata:{routerOwned:true},status,control:'active',drained:true,requirementRevision:1,controlRevision:1}))
      route.run(taskId,JSON.stringify({conversationId:scope}))
    }
    seed('old-active',older.sourceId,{status:'active'})
    for(let i=10;i<20;i++)seed('completed-'+i,recent.sourceId)
    seed('other-schedule',other.sourceId)
    seed('other-scope',older.sourceId,{scope:'unrelated'})
    seed('current-occurrence',current.sourceId)
    seed('archived',older.sourceId,{isArchived:true})
  }finally{db.close()}
  const query=(cursor,conversationId=GLOBAL_ROUTER_SCOPE)=>store.query({kind:'router.schedule-tasks',conversationId,eventId:current.id,cursor,limit:5})
  const first=await query()
  assert.deepEqual(first.tasks.map(task=>task.taskId),Array.from({length:5},(_,i)=>'completed-'+(i+10)))
  await assert.rejects(query(undefined,'unrelated'),/ROUTER_SCHEDULE_EVENT_REQUIRED/)
  await assert.rejects(query({...first.nextCursor,eventId:recent.id}),/ROUTER_SCHEDULE_CURSOR_INVALID/)
  // Archive two rows already returned, including the anchor, before loading the next page.
  const archiveDb=new DatabaseSync(dbPath)
  try{
    archiveDb.exec('BEGIN')
    for(const [id,sequence] of [['completed-10',2],['completed-14',3]]){
      archiveDb.prepare('INSERT INTO dynamic_archived_tasks(id,body,sequence) SELECT id,body,? FROM dynamic_tasks WHERE id=?').run(sequence,id)
      archiveDb.prepare('DELETE FROM dynamic_tasks WHERE id=?').run(id)
    }
    archiveDb.exec('COMMIT')
  }finally{archiveDb.close()}
  const second=await query(first.nextCursor),third=await query(second.nextCursor)
  assert.deepEqual(second.tasks.map(task=>task.taskId),Array.from({length:5},(_,i)=>'completed-'+(i+15)))
  assert.deepEqual(third.tasks.map(task=>[task.taskId,task.status]),[['old-active','active']])
  assert.equal(third.nextCursor,null)
})
