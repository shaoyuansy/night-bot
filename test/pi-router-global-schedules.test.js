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
import {scheduleOriginEvents} from '../src/channels/router-schedule-origin.js'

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
      const verified=work.handoffs?.some(item=>item.text===proofHandoff)
      return last==='task_result'?{text:'Done'}:call('task_result',{decision:{action:verified?'complete':'blocked',summary:verified?'Acceptance evidence verified.':'Acceptance evidence unavailable.',evidence:[],limitations:[]}})
    }
    if(last==='resident_router_settle')return {text:'Settled'}
    const event=router.events[0]
    if(event.schedule){
      assert.equal(router.conversationId,GLOBAL_ROUTER_SCOPE)
      const prompt=requestText(body).join('\n')
      if(event.kind==='task.completed'){
        assert.doesNotMatch(prompt,/查询此排期的历史任务和结果用 resident_schedule_task_query/)
        const achieved=completed.size>0
        assert.equal(event.taskEvent.result.action,achieved?'complete':'blocked')
        if(achieved){
          assert.doesNotMatch(prompt,/按原目标审核这轮执行结果|原生 read 直读对应记忆正文/)
        }else{
          assert.match(prompt,/按原目标审核这轮执行结果/)
          assert.match(prompt,/有可执行的下一步就当轮安排/)
          assert.match(prompt,/已尝试的动作|实际尝试/)
          assert.equal(prompt.split('原生 read 直读对应记忆正文').length-1,1)
        }
        completed.add(event.id);return settle(router)
      }
      assert.match(prompt,/查询此排期的历史任务和结果用 resident_schedule_task_query/)
      assert.doesNotMatch(prompt,/按原目标审核这轮执行结果/)
      assert.doesNotMatch(prompt,/原生 read 直读对应记忆正文/,'a schedule wake without a Work result is not a blocker review')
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

test('bound schedules continue the original Work in two channel scopes, including a legacy timer and a lost queue acknowledgement', {timeout:nativeTestTimeout(65000)},async t=>{
  const room=(id,messageId,extra={})=>channelMessage(messageId,{conversationId:'room-'+id,senderId:id,...extra})
  const ids=['original-a','original-b'],timers=new Map(),scopes=new Map(),occurrences=new Map()
  let lostAck=false,loseNextAck=false,legacyDenied=0,revokedOccurrence
  const boundResults=new Map(),workContinuations=new Map()
  const nextStep='The local candidate is usable. Run focused offline acceptance while the external endpoint is pending.'
  let requestedReview,reviewedInput,receivedReview,reviewReturned
  let unknownTimer,legacyCreationEvent,proofGate,secondDecisionEvent
  const toolResult=body=>{
    const content=body.messages.at(-1).content
    assert.match(content,/^\{/,content)
    return JSON.parse(content)
  }
  const h=await residentRouterHost(t,async body=>{
    if(requestText(body).join(' ').includes('NIGHT_ROUTER_OUTCOME_REVIEW')){
      reviewedInput=JSON.parse(body.messages.at(-1).content)
      return {text:JSON.stringify({met:['Routine verified'],gaps:[{item:'Missing repeat-run evidence',nextStep:'Verify the new run'}]})}
    }
    const input=requestEnvelope(body,'Router 请求：'),last=lastCall(body)
    if(last==='resident_task_outcome_review'){
      requestedReview=toolResult(body)
      assert.equal(requestedReview.status,'accepted')
      return {text:'Review requested'}
    }
    if(!input||!body.tools?.some(tool=>tool.function.name==='resident_router_settle')){
      const work=taskInput(body)
      if(work?.routerContinuation?.length)workContinuations.set(work.task.taskId,work.routerContinuation)
      return !work||last==='task_result'?{text:'Done'}:call('task_result',{decision:{action:'complete',summary:'Executed '+work.task.taskId,evidence:[],limitations:[]}})
    }
    const event=input.events[0]
    if(last==='resident_router_settle'){
      if(event.schedule?.targetTaskId===ids[0]&&!secondDecisionEvent){
        await eventually(async()=>{
          const task=await h.query('task.get',{taskId:ids[0]})
          return task.status==='completed'&&task.drained&&task.leaseEpoch>original[0].leaseEpoch
        },'first continuation finished')
        secondDecisionEvent=event.id
        return call('resident_schedule_task_query',{eventId:event.id})
      }
      return {text:'Settled'}
    }
    if(event.kind==='router.schedule'){
      if(!event.schedule.targetTaskId){
        assert.equal(input.conversationId,GLOBAL_ROUTER_SCOPE)
        if(!last)return call('resident_task_query',{taskId:ids[1]})
        assert.match(body.messages.at(-1).content,/ROUTER_TASK_FORBIDDEN/)
        assert.match(requestText(body).join('\n'),/不补绑也能继续/)
        legacyDenied++
        return settle(input)
      }
      const {targetTaskId,scheduleId}=event.schedule
      assert.equal(input.conversationId,scopes.get(targetTaskId))
      assert.equal(event.source,undefined)
      assert.equal(event.schedule.grantRevision,undefined)
      occurrences.set(event.id,targetTaskId)
      if(!last)return call('resident_task_query',{taskId:ids.find(id=>id!==targetTaskId)})
      if(last==='resident_task_query'){
        assert.match(body.messages.at(-1).content,/ROUTER_TASK_FORBIDDEN/)
        return call('platform_schedule_list',{})
      }
      if(last==='platform_schedule_list'){
        const {schedules}=toolResult(body)
        assert.equal(schedules.find(timer=>timer.scheduleId===scheduleId)?.targetTaskId,targetTaskId)
        assert.ok(!schedules.some(timer=>timer.scheduleId===timers.get(ids.find(id=>id!==targetTaskId))), 'other conversations cannot see a bound timer')
        return call('resident_schedule_task_query',{eventId:event.id})
      }
      if(last==='resident_schedule_task_query'){
        const {tasks,nextCursor,continuations}=toolResult(body)
        assert.equal(nextCursor,null)
        assert.equal(continuations.count,event.id===secondDecisionEvent?1:0)
        if(event.id===secondDecisionEvent)assert.equal(continuations.lastAccepted.kind,'reopen')
        assert.deepEqual(tasks.map(task=>[task.taskId,task.status]),[[targetTaskId,'completed']])
        const [task]=tasks
        if(event.id===secondDecisionEvent)return call('resident_progress_follow_up',{operationId:'register-second:'+scheduleId,taskId:targetTaskId,
          taskVersion:[task.requirementRevision,task.controlRevision,task.contextRevision??0],
          nextStep:{action:'Verify the independent second fixture case.',owner:'Router',expectedAt:'2027-01-01T12:00:00Z',estimated:true}})
        return call('resident_task_action',{operationId:'continue:'+scheduleId,taskId:targetTaskId,kind:'reopen',sameGoal:true,
          expectedRequirementRevision:task.requirementRevision,expectedControlRevision:task.controlRevision,continuation:nextStep})
      }
      if(last==='resident_progress_follow_up'){
        const task=await h.query('task.get',{taskId:targetTaskId})
        return call('resident_task_action',{operationId:'again:'+scheduleId,taskId:targetTaskId,kind:'reopen',sameGoal:true,
          expectedRequirementRevision:task.requirementRevision,expectedControlRevision:task.controlRevision,continuation:'Verify the independent second fixture case.'})
      }
      assert.equal(last,'resident_task_action')
      assert.doesNotMatch(body.messages.at(-1).content,/ROUTER_|DYNAMIC_TASK_/)
      if(event.id===secondDecisionEvent)return {text:'Finished decision'}
      return settle(input)
    }
    if(event.kind==='task.completed'&&ids.includes(event.taskId)){
      if(event.taskId===ids[1]&&event.schedule?.targetTaskId===ids[1]){
        if(event.id!==requestedReview?.reviewEventId){
          return call('resident_task_outcome_review',{eventId:event.id})
        }
        receivedReview=event.outcomeAssessment
        reviewReturned=true
      }
      boundResults.set(event.id,{taskId:event.taskId,runSequence:event.taskEvent?.runSequence,schedule:event.schedule,
        hasReview:requestText(body).join(' ').includes('按原目标审核这轮执行结果')})
    }
    if(event.kind!=='source.message'||!event.source)return settle(input)
    const {messageId,text}=event.source,source={sourceId:event.sourceId,messageVersion:event.messageVersion}
    const taskId=ids.find(id=>messageId.endsWith(id)),operationId=messageId
    if(messageId.startsWith('plan-')){
      if(last==='resident_task_plan')return settle(input)
      scopes.set(taskId,input.conversationId)
      return call('resident_task_plan',{...source,operationId,tasks:[{taskId,title:taskId,objective:'Check the fixture',requirements:[],handoff:'Check the fixture.'}],dependencies:[]})
    }
    if(last==='platform_schedule_submit'){
      assert.equal(toolResult(body).status,'scheduled')
      timers.set(taskId,toolResult(body).scheduleId)
    }else if(last==='platform_schedule_update'){
      if(messageId.startsWith('refuse-'))assert.match(body.messages.at(-1).content,/ROUTER_SCHEDULE_AUTHORITY_REQUIRED/)
      else if(messageId.startsWith('unknown-'))assert.match(body.messages.at(-1).content,/ROUTER_SCHEDULE_ORIGIN_UNPROVEN/)
      else assert.equal(toolResult(body).targetTaskId,taskId)
    }else if(messageId.startsWith('timer-')){
      assert.ok(body.tools.some(tool=>tool.function.name==='platform_schedule_submit'),JSON.stringify({messageId,tools:body.tools.map(tool=>tool.function.name)}))
      const args={operationId,title:'Check '+taskId,prompt:'Recheck the existing work without notifying anyone.',every_seconds:600}
      if(taskId===ids[1])legacyCreationEvent=event.id
      return call('platform_schedule_submit',taskId===ids[0]?{...args,...source,targetTaskId:taskId}:args)
    }else if(messageId.startsWith('bind-')&&!last){
      assert.match(requestText(body).join('\n'),/原会话明确要求恢复已有排期跟进/)
      return call('platform_schedule_list',{})
    }else if(/^(bind|refuse|unknown)-/.test(messageId)){
      const scheduleId=messageId.startsWith('unknown-')?unknownTimer:timers.get(taskId)
      if(last==='platform_schedule_list')assert.equal(toolResult(body).schedules.find(timer=>timer.scheduleId===scheduleId)?.targetTaskId,null)
      return call('platform_schedule_update',{...source,operationId,scheduleId,change:{targetTaskId:taskId}})
    }
    return settle(input,{noTaskDispositions:[{eventId:event.id,sourceQuote:text,outcome:'handled-inline',reason:'Processed the timer request.'}]})
  },{config:{globalRouter:true,asyncOutcomeAssessment:true},strictModelDecisions:true,wrapStore:store=>({...store,async query(query){
    if(proofGate&&query.kind==='router.batch-events'&&query.eventIds?.includes(legacyCreationEvent)){
      proofGate.started=true
      await proofGate.promise
    }
    return store.query(query)
  },async command(command){
    const receipt=await store.command(command)
    if(command.kind==='router.schedule.enqueue'&&receipt.result.status==='not-authorized')revokedOccurrence=command.args
    if(command.kind==='router.schedule.enqueue'&&loseNextAck&&!lostAck){lostAck=true;throw new Error('lost native acknowledgement')}
    return receipt
  }})})
  const send=async input=>{await h.receive(input);await h.service.whenIdle()}
  const task=taskId=>h.query('task.get',{taskId})
  const table=async()=>(await h.host.ctx.schedule.getDomain()).table('tasks')
  const fire=async taskId=>{
    const domain=await table(),id=timers.get(taskId),row=domain.get(id)
    await domain.put(id,{...row,record:{...row.record,scheduledAt:new Date().toISOString()}})
    h.host.ctx.schedule.start()
  }
  for(const [idx,id]of ids.entries()){
    const actor=idx?'b':'a'
    await send(room(actor,'plan-'+id))
    await eventually(async()=>{const value=await task(id);return value?.status==='completed'&&value.drained},'original Work reached its first result')
    await send(room(actor,'timer-'+id))
  }
  assert.equal(timers.size,2)
  for(let i=1;i<=2;i++){
    await fire(ids[1]);await eventually(()=>legacyDenied===i,'legacy timer cannot read a channel task');await h.service.whenIdle()
  }
  assert.deepEqual((await h.query('task.list')).map(row=>row.taskId).sort(),[...ids].sort())
  const before=(await table()).get(timers.get(ids[1]))
  await send(room('b','refuse-author-'+ids[1],{senderId:'other'}))
  await send(room('other','refuse-scope-'+ids[1],{senderId:'b'}))
  unknownTimer=(await h.host.ctx.schedule.createRouter({title:'Unproven timer',prompt:'Fixture without a committed creation call',every_seconds:600},'fixture-unproven')).id
  await send(room('b','unknown-'+ids[1]))
  proofGate=Promise.withResolvers()
  const bound=send(room('b','bind-'+ids[1],{text:'恢复原来的定时排期，继续推进 Check original-b，保持原频率。'}))
  try{
    await eventually(()=>proofGate.started,'legacy creation proof is being read')
    let timerEntered=false
    const next= h.host.ctx.schedule.serialize(()=>{timerEntered=true})
    await eventually(()=>timerEntered,'timer processing can enter the schedule lane while proof is pending',AbortSignal.timeout(2500))
    await next
  }finally{proofGate.resolve();await bound;proofGate=undefined}
  assert.deepEqual((await table()).get(timers.get(ids[1])),before,'binding leaves the timer and its receipts intact')
  assert.equal((await h.query('router.schedule-binding',{scheduleId:timers.get(ids[1])}))?.conversationId,scopes.get(ids[1]))
  const original=await Promise.all(ids.map(task))
  loseNextAck=true
  await fire(ids[0]);await eventually(()=>lostAck,'bound occurrence must survive the lost acknowledgement')
  await h.restart()
  const complete=async(i)=>eventually(async()=>{const current=await task(ids[i]);return current.status==='completed'&&current.drained&&current.leaseEpoch>=original[i].leaseEpoch+(i===0?2:1)&&current},'bound wake completes the existing Work')
  const a=await complete(0)
  await fire(ids[1]);const b=await complete(1)
  await eventually(()=>reviewReturned,'Router receives the asynchronous scheduled review')
  await h.service.whenIdle()
  for(const [i,actual]of [a,b].entries()){
    assert.equal(actual.sessionId,original[i].sessionId)
    assert.equal(actual.leaseEpoch,original[i].leaseEpoch+(i===0?2:1))
    assert.equal(actual.runSequence,original[i].runSequence+(i===0?2:1))
    assert.equal(actual.objective,original[i].objective)
  }
  assert.deepEqual([...occurrences.values()].sort(),ids)
  for(const id of ids){
    const work=[...boundResults.values()].filter(row=>row.taskId===id).sort((a,b)=>a.runSequence-b.runSequence)
    assert.equal(work[0]?.runSequence,1)
    assert.equal(work[0]?.schedule,undefined,'ordinary first run has no schedule')
    assert.ok(work.length>1,'Router received a result from the scheduled continuation')
    for(const row of work.slice(1)){
      assert.equal(row.schedule?.scheduleId,timers.get(id))
      assert.equal(row.schedule?.instruction,'Recheck the existing work without notifying anyone.')
      assert.equal(row.hasReview,true)
    }
  }
  assert.equal(requestedReview?.status,'accepted')
  assert.equal(reviewedInput?.taskId,ids[1])
  assert.deepEqual(reviewedInput?.scheduleOccurrences?.map(({scheduleId,instruction})=>[scheduleId,instruction]),
    [[timers.get(ids[1]),'Recheck the existing work without notifying anyone.']])
  assert.deepEqual(receivedReview?.review?.gaps,[{item:'Missing repeat-run evidence',nextStep:'Verify the new run'}])
  const info=await h.query('router.schedule-tasks',{conversationId:scopes.get(ids[0]),eventId:secondDecisionEvent})
  assert.equal(info.continuations.count,2,'Router explicitly chose two executions, with no extra timer delivery')
  assert.equal(info.tasks[0].status,'completed')
  await send(room('b','bind-'+ids[1],{messageVersion:2,text:'[Withdrawn]',platformFlags:{retracted:true,retractedBy:'b',retractedAt:new Date().toISOString()}}))
  await fire(ids[1]);await eventually(()=>revokedOccurrence?.scheduleId===timers.get(ids[1]),'revoked source prevents a new Router occurrence')
  await h.service.whenIdle()
  assert.equal((await task(ids[1])).leaseEpoch,b.leaseEpoch)
  assert.equal(occurrences.size,2)
  assert.equal(workContinuations.get(ids[0])?.[0].text,'Verify the independent second fixture case.')
  assert.equal(workContinuations.get(ids[1])?.[0].text,nextStep)
  assert.equal(h.sent.length,0)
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

  // Production opens the shared Router even if no channels have written to it.
  await h.service.recover({waitForRouter:false,restoreIdleRouters:true})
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

test('scheduled progress uses actual past receipts, not a consumed reminder, for notification decisions', {timeout:nativeTestTimeout(50000)},async t=>{
 const views=new Map(),outcomeViews=[]
 const target=channelMessage('report-room',{conversationName:'Authorized Reports'})
 const blocker='The review is blocked on the external acceptance endpoint.'
 const progress='The offline candidate passed focused regression; external acceptance is still pending.'
 const uncertain='The acceptance link was requested.'
 let scopeId,sendAttempts=0,workRuns=0
 const h=await residentRouterHost(t,body=>{
  const input=requestEnvelope(body,'Router 请求：'),last=lastCall(body)
  if(!input){
   const work=taskInput(body)
   if(!work||last==='task_result')return {text:'Done'}
   workRuns++
   return call('task_result',{decision:{action:'blocked',summary:progress,evidence:['Offline verification passed.'],limitations:['No external endpoint.']}})
  }
  if(last==='resident_router_settle')return {text:'Settled'}
  const row=input.events[0],schedule=row.schedule
  if(!schedule)return settle(input)
  const result=()=>JSON.parse(body.messages.at(-1).content)
  if(!last)return call('resident_schedule_reply_history',{eventId:row.id})
  if(last==='resident_schedule_reply')return settle(input)
  if(last==='resident_task_plan')return settle(input)
  assert.equal(last,'resident_schedule_reply_history')
  const {replies,nextCursor}=result()
  assert.equal(nextCursor,null)
  views.set(row.id,replies)
  if(row.kind==='task.completed'){
   assert.equal(row.taskEvent.result.summary,progress)
   outcomeViews.push(row.id)
   return call('resident_schedule_reply',{eventId:row.id,scopeId,text:progress})
  }
  assert.match(requestText(body).join('\n'),/原交办明确授权且能用 resident_schedule_channels 核实目标/)
  switch(schedule.instruction){
   case 'No notification authorized.':return settle(input)
   case 'Notify Authorized Reports of first blocker.':return call('resident_schedule_reply',{eventId:row.id,scopeId,text:blocker})
   case 'Notify Authorized Reports when unchanged only if not already sent.':
    assert.equal(replies[0]?.state,'delivered');assert.equal(replies[0]?.textPreview,blocker);return settle(input)
   case 'Prepare the offline candidate and notify Authorized Reports of new progress.':
    return call('resident_task_plan',{operationId:'prepare-once',sourceId:row.sourceId,messageVersion:row.messageVersion,dependencies:[],
     tasks:[{taskId:'candidate-check',title:'Candidate check',objective:'Verify the offline candidate',requirements:[],handoff:'Run focused offline regression.'}]})
   case 'Notify Authorized Reports of a new request.':return call('resident_schedule_reply',{eventId:row.id,scopeId,text:uncertain})
   case 'Review the prior uncertain request.':
    assert.deepEqual(replies.map(({state,textPreview})=>[state,textPreview]),[['unknown',uncertain],['delivered',progress],['delivered',blocker]])
    return settle(input)
   default:throw new Error('Unexpected fixture instruction')
  }
 },{config:{globalRouter:true},send(envelope){
   sendAttempts++
   if(envelope.text===uncertain)throw new Error('Transport lost its acknowledgement')
   return {messageId:'fixture-'+sendAttempts}
 },readback(envelope){return envelope.text===uncertain?undefined:{messageId:'fixture-'+sendAttempts,visible:true}}})
 scopeId=(await h.host.ctx.channels.registerConversation(target)).sessionId
 const fire=async(scheduleId,day,instruction)=>{
  const occurrenceAt='2026-11-'+day+'T12:00:00.000Z'
  const {result:{eventId}}=await h.store.command({id:scheduleId+day,kind:'router.schedule.enqueue',args:{scheduleId,occurrenceAt,instruction,actorId:'owner'}})
  await h.service.recover();await h.service.whenIdle()
  const [event]=await h.query('router.batch-events',{conversationId:GLOBAL_ROUTER_SCOPE,eventIds:[eventId]})
  assert.equal(event.state,'consumed')
  assert.ok(views.has(eventId),'Router received the actual scoped history')
  return views.get(eventId)
 }
 assert.deepEqual(await fire('other','20','No notification authorized.'),[])
 assert.deepEqual(await fire('fixture','21','Notify Authorized Reports of first blocker.'),[])
 assert.equal((await fire('fixture','22','Notify Authorized Reports when unchanged only if not already sent.')).length,1)
 assert.equal(sendAttempts,1)
 await fire('fixture','23','Prepare the offline candidate and notify Authorized Reports of new progress.')
 assert.equal(workRuns,1)
 assert.equal(outcomeViews.length,1)
 const [outcome]=await h.query('router.batch-events',{conversationId:GLOBAL_ROUTER_SCOPE,eventIds:outcomeViews})
 const progressNotice=(await h.query('notification.list')).find(row=>row.payload.text===progress)
 assert.equal(progressNotice.state,'delivered')
 assert.deepEqual(outcome.outcomeDisposition,{kind:'notification-frozen',notificationId:progressNotice.id})
 assert.equal((await fire('fixture','24','Notify Authorized Reports of a new request.')).length,2)
 assert.equal((await fire('fixture','25','Review the prior uncertain request.')).length,3)
 assert.deepEqual(await fire('other','26','No notification authorized.'),[])
 assert.equal(sendAttempts,3,'the uncertain notification is never sent twice')
 assert.deepEqual(h.sent.map(row=>row.text),[blocker,progress,uncertain])
})

for(const variant of ['original','edited','batched','legacy-batched','changed-goal','slow-history','recover-history','lost-start-ack','lost-finish-write','lost-finish-ack','start-not-committed','continue-outcome','follow-up-outcome','reply-after-lookup'])test('an unbound legacy reminder continues the original Work: '+variant,{timeout:nativeTestTimeout(45000)},async t=>{
 const taskId='release-alpha',keyword='release-alpha',origin=channelMessage('start-release'),reminder=channelMessage('request-old-reminder')
 const proof='Prepare the verified candidate in the original task.'
 const sameRoomOtherActor=channelMessage('release-other-actor',{senderId:'bob'})
 const batched=variant.endsWith('batched')
 const batchNeighbor=channelMessage('same-batch-unrelated',{senderId:'charlie'})
 const held=channelMessage('hold-router',{conversationId:'hold-router-room'})
 const holding=Promise.withResolvers(),release=Promise.withResolvers()
 t.after(()=>release.resolve())
 const otherRoom=channelMessage('release-other-room',{conversationId:'other-release-room'})
 const neighbors=new Map([[sameRoomOtherActor.messageId,'release-alpha-other-actor'],[otherRoom.messageId,'release-alpha-other-room']])
 const foreground=channelMessage('foreground-during-origin-check',{conversationId:'other-foreground'})
 const reading=Promise.withResolvers(),finishRead=Promise.withResolvers()
 t.after(()=>finishRead.resolve())
 const fault=variant.startsWith('lost-')||variant==='start-not-committed', finishCalls=[]
 let foregroundHandled=false,originEventId, faultSeen=false, backgroundReads=0, originResults=new Set()
 const nextAcceptance='Verify the remaining acceptance case without rerunning the initial check.'
 const scheduledRuns=[]
 let replyAttempts=0,notificationId,continuationReceipt,continuationReplay,duplicateContinuation,continuationArgs,firstOutcome,secondOutcome,followUpSaved
 const followUpPlan={action:nextAcceptance,owner:'Router',expectedAt:new Date(Date.now()+86400000).toISOString(),estimated:true}
 let timer,creationEventIds,scope,continued=false,candidates,forwarded
 const h=await residentRouterHost(t,async body=>{
   const input=requestEnvelope(body,'Router 请求：'),last=lastCall(body)
   const result=()=>{const value=body.messages.at(-1).content;assert.match(value,/^\{/,value);return JSON.parse(value)}
   if(!input||!body.tools?.some(tool=>tool.function.name==='resident_router_settle')){
     const work=taskInput(body)
     if(!work||last==='task_result')return {text:'Done'}
     const continuation=work.routerContinuation?.[0]?.text
     if(work.task.taskId===taskId&&continuation===proof)continued=true
     if(variant==='follow-up-outcome'&&work.task.taskId===taskId&&continuation===proof){
       scheduledRuns.push({continuation,sessionId:work.task.sessionId})
       return call('task_result',{decision:{action:'blocked',summary:'Acceptance is waiting on the sample',
         evidence:['local check'],limitations:['acceptance case not run'],
         nextStep:{action:nextAcceptance,owner:'Router',deadline:followUpPlan.expectedAt,deadlineEstimated:true}}})
     }
     if(variant==='continue-outcome'&&work.task.taskId===taskId&&continuation){
       assert.ok([proof,nextAcceptance].includes(continuation),continuation)
       scheduledRuns.push({continuation,sessionId:work.task.sessionId})
       return call('task_result',{decision:{action:'complete',summary:continuation===proof?'Local check passed; acceptance case still to verify':'Remaining acceptance case verified',
         evidence:[continuation===proof?'local check':'acceptance case'],limitations:continuation===proof?['acceptance case not run']:[]}})
     }
     return call('task_result',{decision:{action:continued?'complete':'blocked',summary:continued?'Prepared':'Waiting on the candidate',evidence:[],limitations:[]}})
   }
   if(last==='resident_router_settle')return {text:'Done'}
   const event=input.events.find(event=>event.source?.messageId===reminder.messageId)??input.events[0]
   if(event.kind==='source.message'&&event.source.messageId===foreground.messageId){
     foregroundHandled=true
     return settle(input)
   }
   if(event.kind==='source.message'&&!last&&event.source.messageId===held.messageId){
     holding.resolve()
     await release.promise
     return settle(input)
   }
   if(event.kind==='source.message'&&!last&&event.source.messageId===origin.messageId){
     scope=input.conversationId
     return call('resident_task_plan',{operationId:'original-release',sourceId:event.sourceId,messageVersion:event.messageVersion,
       tasks:[{taskId,title:'Release alpha',objective:'Verify and prepare release alpha',requirements:[],handoff:'Prepare the existing alpha release.'}],dependencies:[]})
   }
   if(event.kind==='source.message'&&!last&&neighbors.has(event.source.messageId)){
     return call('resident_task_plan',{operationId:event.source.messageId,sourceId:event.sourceId,messageVersion:event.messageVersion,
       tasks:[{taskId:neighbors.get(event.source.messageId),title:'Release alpha',objective:'Unrelated alpha release',requirements:[],handoff:'Verify a different release.'}],dependencies:[]})
   }
   if(event.kind==='source.message'&&event.source.messageId===reminder.messageId){
     if(!last)return call('platform_schedule_submit',{operationId:'legacy-release-reminder',title:'Old timer',prompt:'Follow the existing release-alpha work.',every_seconds:600})
     if(last==='platform_schedule_submit')({scheduleId:timer,creationEventIds}=result())
   }
   if(event.kind==='router.schedule'&&!event.schedule.targetTaskId){
     assert.equal(input.conversationId,GLOBAL_ROUTER_SCOPE)
     if(!last)return call('resident_schedule_follow_existing',{eventId:event.id,keywords:[keyword]})
     if(!event.scheduleOriginResult){
       originEventId=event.id
       if(variant==='lost-start-ack'||variant==='start-not-committed'){
         assert.match(body.messages.at(-1).content,/FIXTURE_SCHEDULE_START_FAILED/)
         return settle(input) // Do not depend on the model retrying a technical failure.
       }
       assert.equal(result().status,'accepted')
       return settle(input)
     }
     assert.equal(event.scheduleOriginResult,'ready')
     originResults.add(event.id)
     if(last==='resident_task_plan'){assert.doesNotMatch(body.messages.at(-1).content,/ROUTER_TASK_TIMING_REQUIRED/);return settle(input)}
     if(variant==='reply-after-lookup'&&last==='resident_schedule_reply'){
       assert.ok(['prepared','delivered'].includes(result().notification.state))
       notificationId??=result().notification.id
       assert.equal(result().notification.id,notificationId)
       if(++replyAttempts===2)return settle(input)
       return call('resident_schedule_reply',{eventId:event.id,scopeId:scope,text:'Fixture scheduled notice.'})
     }
     if(!candidates){
       candidates=result()
       assert.equal(candidates.status,'candidates')
       assert.deepEqual(candidates.tasks.map(row=>row.taskId),[taskId])
       if(variant==='changed-goal'){
         assert.equal(event.schedule.instruction,'Prepare the separate release-beta work.')
         return call('resident_task_plan',{operationId:'separate-beta',sourceId:event.sourceId,messageVersion:event.messageVersion,
           tasks:[{taskId:'release-beta',title:'Release beta',objective:'Prepare separate release beta',requirements:[],handoff:'Prepare release beta.',deliveryAt:'2099-12-31T00:00:00Z',deliveryAtEstimated:true}],dependencies:[]})
       }
       if(variant==='reply-after-lookup')return call('resident_schedule_reply',{eventId:event.id,scopeId:scope,text:'Fixture scheduled notice.'})
       const [{requirementRevision,controlRevision}]=candidates.tasks
       return call('resident_schedule_follow_existing',{eventId:event.id,taskId,expectedRequirementRevision:requirementRevision,expectedControlRevision:controlRevision})
     }
     forwarded=result()
   }
   if(event.kind==='router.schedule'&&event.schedule.targetTaskId){
     assert.equal(input.conversationId,scope)
     assert.equal(event.source,undefined)
     if(!last)return call('resident_schedule_task_query',{eventId:event.id})
     if(last==='resident_schedule_task_query'){
       const [{requirementRevision,controlRevision}]=result().tasks
       return call('resident_task_action',{operationId:'continue-legacy-occurrence',taskId,kind:'reopen',sameGoal:true,
         expectedRequirementRevision:requirementRevision,expectedControlRevision:controlRevision,continuation:proof})
     }
   }
   if(variant==='follow-up-outcome'&&event.kind==='task.completed'&&event.schedule?.targetTaskId===taskId){
     if(last==='resident_progress_follow_up'){followUpSaved=result();return settle(input)}
     const instructions=requestText(body).join(' ')
     assert.match(instructions,/按原目标审核这轮执行结果/)
     assert.match(instructions,/计划缺失、过期或等待条件已变.*resident_progress_follow_up.*taskVersion.*确认写入再结清/)
     assert.equal(instructions.split('计划缺失、过期或等待条件已变').length-1,1,'bound guidance appears only once')
     assert.equal(instructions.split('原生 read 直读对应记忆正文').length-1,1,'scheduled blocker gets the same selective recall guidance exactly once')
     const {requirementRevision,controlRevision,contextRevision}=event.taskEvent
     return call('resident_progress_follow_up',{operationId:'register-scheduled-acceptance-follow-up',taskId,
       taskVersion:[requirementRevision,controlRevision,contextRevision??0],nextStep:followUpPlan})
   }
   if(variant==='continue-outcome'&&event.kind==='task.completed'&&event.schedule?.targetTaskId===taskId){
     assert.equal(input.conversationId,scope)
     if(event.taskEvent.result.summary==='Remaining acceptance case verified'){
       secondOutcome=event
       return settle(input)
     }
     if(last==='resident_task_action'){
       if(!continuationReceipt){
         continuationReceipt=result()
         return call('resident_task_action',continuationArgs)
       }
       if(!continuationReplay){
         continuationReplay=result()
         return call('resident_task_action',{...continuationArgs,operationId:'same-step-different-operation'})
       }
       duplicateContinuation=result()
       return settle(input)
     }
     if(last==='resident_progress_follow_up')return call('resident_task_action',continuationArgs)
     firstOutcome=event
     assert.match(requestText(body).join(' '),/已完成但未验收的用 reopen/)
     assert.deepEqual(event.taskEvent.result.limitations,['acceptance case not run'])
     continuationArgs={operationId:'after-incomplete-acceptance',taskId,kind:'reopen',sameGoal:true,
       expectedRequirementRevision:event.taskEvent.requirementRevision,expectedControlRevision:event.taskEvent.controlRevision,continuation:nextAcceptance}
     return call('resident_progress_follow_up',{operationId:'register-remaining-acceptance',taskId,
       taskVersion:[event.taskEvent.requirementRevision,event.taskEvent.controlRevision,event.taskEvent.contextRevision??0],
       nextStep:{action:nextAcceptance,owner:'Router',expectedAt:'2027-01-01T12:00:00Z',estimated:true}})
   }
   return settle(input)
 },{config:{globalRouter:true},...fault?{wrapStore:store=>({...store,command:async input=>{
   if(input.kind==='router.schedule.origin.start'&&!faultSeen&&(variant==='lost-start-ack'||variant==='start-not-committed')){
     faultSeen=true
     if(variant==='lost-start-ack')await store.command(input)
     throw Object.assign(Error('FIXTURE_SCHEDULE_START_FAILED'),{code:'FIXTURE_SCHEDULE_START_FAILED'})
   }
   if(input.kind==='router.schedule.origin.finish'){
     finishCalls.push(structuredClone(input))
     if(!faultSeen&&variant.startsWith('lost-finish-')){
       faultSeen=true
       if(variant==='lost-finish-ack')await store.command(input)
       throw Object.assign(Error('FIXTURE_SCHEDULE_FINISH_FAILED'),{code:'FIXTURE_SCHEDULE_FINISH_FAILED'})
     }
   }
   return store.command(input)
 }})}:{}})
 for(const message of [origin,sameRoomOtherActor,otherRoom]){
   await h.receive(message)
   await h.service.whenIdle()
 }
 const before=await h.query('task.get',{taskId})
 assert.equal(before.status,'completed')
 if(batched){
   await h.receive(held)
   await holding.promise
   try{
     await h.receive(batchNeighbor)
     await h.receive(reminder)
   }finally{release.resolve()}
 }else await h.receive(reminder)
 await h.service.whenIdle()
 assert.ok(timer)
 if(batched)assert.equal(creationEventIds?.length,2,'schedule was actually created from two admitted events')
 if(variant==='legacy-batched'){
   // Replay only the old receipt shape, leaving the actual admitted Pi inputs unchanged.
   const persistence=h.host.ctx.sessionPersistence
   persistence.readRouterScheduleOriginEvents=async(scheduleId,digest)=>{
     const snapshot=await persistence.readNative(GLOBAL_ROUTER_SESSION,{requireComplete:true})
     for(const {message} of snapshot.entries)
       if(message?.details?.nativeResult?.value?.scheduleId===timer)delete message.details.nativeResult.value.creationEventIds
     return scheduleOriginEvents(snapshot,scheduleId,digest)
   }
 }
 if(variant==='edited'||variant==='changed-goal'){
   const schedule=h.host.ctx.schedule
   const expected=(await schedule.list({sessionId:GLOBAL_ROUTER_SESSION})).find(row=>row.id===timer)
   const edit=await schedule.update({id:timer,sessionId:GLOBAL_ROUTER_SESSION,expected,prompt:variant==='edited'?'Continue the existing release-alpha work.':'Prepare the separate release-beta work.'})
   assert.equal(edit.updated,true)
 }
 if(fault){
   const persistence=h.host.ctx.sessionPersistence,read=persistence.readRouterScheduleOriginEvents.bind(persistence)
   persistence.readRouterScheduleOriginEvents=async(...args)=>{backgroundReads++;return read(...args)}
 }
 if(variant==='recover-history'){
   const persistence=h.host.ctx.sessionPersistence
   persistence.readRouterScheduleOriginEvents=async(_scheduleId,_digest,signal)=>{
     reading.resolve()
     return new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}))
   }
 }
 if(variant==='slow-history'){
   const persistence=h.host.ctx.sessionPersistence,read=persistence.readRouterScheduleOriginEvents.bind(persistence)
   persistence.readRouterScheduleOriginEvents=async(...args)=>{
     reading.resolve()
     await finishRead.promise
     return read(...args)
   }
 }
 const table=(await h.host.ctx.schedule.getDomain()).table('tasks')
 const old=table.get(timer)
 await table.put(timer,{...old,record:{...old.record,scheduledAt:new Date(Date.now()-10).toISOString()}})
 h.host.ctx.schedule.start()
 if(variant==='slow-history'){
   await reading.promise
   try{
     await h.receive(foreground)
     await eventually(()=>foregroundHandled,'another channel is handled while the old history is still blocked')
   }finally{finishRead.resolve()}
 }
 if(variant==='recover-history'){
   await reading.promise
   await eventually(async()=>{
     if(!originEventId)return
     const [row]=await h.query('router.batch-events',{conversationId:GLOBAL_ROUTER_SCOPE,eventIds:[originEventId]})
     return row?.state==='consumed'
   },'initial reminder is settled while its background lookup stays pending')
   assert.equal((await h.query('router.schedule.origin.pending')).length,1)
   await h.restart({waitForRouter:false})
 }
 if(variant==='start-not-committed'){
   await eventually(()=>originEventId,'tool failure was visible to Router')
   await h.service.whenIdle()
   assert.equal(backgroundReads,0)
   assert.equal(finishCalls.length,0)
   assert.equal((await h.query('router.schedule.origin.pending')).length,0)
   assert.equal(continued,false)
   return
 }
 if(variant==='changed-goal'){
   await eventually(async()=> (await h.query('task.get',{taskId:'release-beta'})),'Router chooses the new release')
   await h.service.whenIdle()
   assert.equal(continued,false)
   assert.equal((await h.query('task.get',{taskId})).controlRevision,before.controlRevision)
   return
 }
 if(variant==='reply-after-lookup'){
   await eventually(()=>replyAttempts===2,'same history receipt can use the original notification identity')
   await h.service.whenIdle()
   assert.equal(h.sent.length,1)
   assert.equal(h.sent[0].text,'Fixture scheduled notice.')
   assert.equal((await h.query('notification.get',{notificationId})).state,'delivered')
   return
 }
 if(variant==='follow-up-outcome'){
   await eventually(()=>followUpSaved,'Router records the genuine blocked result with a current plan')
   await h.service.whenIdle()
   assert.deepEqual((await h.query('router.external-progress.timing',{conversationId:scope,taskId})).nextStep,followUpPlan)
   const after=await h.query('task.get',{taskId})
   assert.equal(after.sessionId,before.sessionId)
   assert.equal(after.completion.goalDeliveredAt,undefined)
   assert.equal(after.control,'active')
   assert.equal(scheduledRuns.length,1)
   assert.equal(h.sent.length,0)
   return
 }
 if(variant==='continue-outcome'){
   await eventually(()=>secondOutcome,'original Work completes remaining acceptance without waiting for the next occurrence')
   await h.service.whenIdle()
   assert.ok(continuationReceipt?.result?.task,JSON.stringify(continuationReceipt))
   assert.equal(continuationReplay?.replayed,true)
   assert.equal(duplicateContinuation?.result?.status,'already-continued')
   assert.equal(duplicateContinuation?.result?.task.runSequence,continuationReceipt.result.task.runSequence)
   assert.deepEqual(scheduledRuns.map(row=>row.continuation),[proof,nextAcceptance])
   assert.equal((await h.query('task.get',{taskId})).sessionId,before.sessionId)
   assert.equal((await h.query('task.get',{taskId})).objective,before.objective)
   assert.equal(secondOutcome.schedule.occurrenceAt,firstOutcome.schedule.occurrenceAt)
   assert.equal(h.sent.length,0)
   return
 }
 await eventually(()=>continued,'legacy reminder continues the original task')
 await h.service.whenIdle()
 assert.equal(forwarded.status,'queued')
 if(fault){
   assert.equal(faultSeen,true)
   assert.equal(backgroundReads,1)
   assert.equal(originResults.size,1,'same occurrence produces only one result')
   assert.equal(finishCalls.length,variant.startsWith('lost-finish-')?2:1)
   if(finishCalls.length===2)assert.deepEqual(finishCalls[1],finishCalls[0],'retry reuses the exact receipt')
 }
 assert.equal((await h.query('router.schedule.origin.pending')).length,0)
 assert.deepEqual(await h.query('router.schedule-binding',{scheduleId:timer}),null)
 assert.equal((await h.query('task.get',{taskId})).sessionId,before.sessionId)
 assert.deepEqual(new Set((await h.query('task.list')).map(row=>row.taskId)),new Set([taskId,...neighbors.values()]))
})

test('new Work records deadlines without requiring a follow-up for dispatch',{timeout:nativeTestTimeout(30000)},async t=>{
 const deadline='2027-02-01T07:00:00Z',estimate='2027-02-02T05:00:00Z',followUpAt='2027-02-01T04:00:00Z'
 let scope
 const h=await residentRouterHost(t,body=>{
   const input=requestEnvelope(body,'Router 请求：'),last=lastCall(body)
   if(!input||last==='resident_router_settle'||!body.tools?.some(tool=>tool.function.name==='resident_router_settle'))return {text:'Done'}
   const event=input.events[0]
   if(event.kind!=='source.message')return settle(input)
   scope=input.conversationId
   const tasks=['with-deadline','estimated-deadline'].map(taskId=>({taskId,title:taskId,objective:'Prepare '+taskId,requirements:[],handoff:'Prepare the assigned output.'}))
   const dispatch=items=>call('resident_task_plan',{operationId:'schedule-new-work',sourceId:event.sourceId,messageVersion:event.messageVersion,tasks:items,dependencies:[]})
   if(!last)return dispatch([{...tasks[0],deliveryAt:deadline},{...tasks[1],deliveryAt:estimate,deliveryAtEstimated:true,followUpAt}])
   return settle(input)
 },{config:{globalRouter:true}})
 await h.receive(channelMessage('new-timed-work',{text:'Please finish the first item by 2027-02-01 15:00 +08:00; schedule the second yourself.'}))
 await h.service.whenIdle()
 const timing=async taskId=>h.query('router.external-progress.timing',{conversationId:scope,taskId})
 assert.deepEqual(await timing('with-deadline'),{deliveryAt:new Date(deadline).toISOString(),reassessAt:null})
 assert.deepEqual(await timing('estimated-deadline'),{deliveryAt:new Date(estimate).toISOString(),reassessAt:new Date(followUpAt).toISOString(),deliveryAtEstimated:true})
 const task=await h.query('task.get',{taskId:'estimated-deadline'})
 await h.store.command({id:'replace-estimate',kind:'router.external-progress.follow-up',args:{conversationId:scope,
   generation:(await h.query('router.get',{conversationId:scope})).generation,taskId:task.taskId,
   taskVersion:[task.requirementRevision,task.controlRevision,task.contextRevision??0],deliveryAt:deadline}})
 assert.deepEqual(await timing(task.taskId),{deliveryAt:new Date(deadline).toISOString(),reassessAt:new Date(followUpAt).toISOString()})
 assert.equal((await h.host.ctx.schedule.list({sessionId:GLOBAL_ROUTER_SESSION})).length,0)
})
