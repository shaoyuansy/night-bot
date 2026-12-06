import test from 'node:test'
import assert from 'node:assert/strict'
import {nativeTestTimeout} from './fixtures/native-lifecycle.js'
import {residentRouterHost,channelMessage,requestEnvelope,requestTools,requestText,eventually} from './fixtures/resident-router-host.js'
import {initializeMemoryTaskWorkspace} from './fixtures/memory-host.js'

function taskInput(body){for(const text of requestText(body).toReversed()){try{const input=JSON.parse(text);if(input.task)return input}catch{}}}
const call=(tool,args)=>({tool,args})

test('default Router creates A then B, rejects preliminary completion, reworks original A session and releases B only on current accepted evidence',{timeout:nativeTestTimeout(90000)},async t=>{
  let h,originalSession;const taskTurns=[],bStarts=[],evaluations=[],queries=[]
  const aHandoff='Verify synthetic A and retain the verified evidence.',bHandoff='Produce B only after A’s evidence has been verified.',recheckHandoff='Finish verifying the evidence for A before B starts.'
  h=await residentRouterHost(t,async body=>{
    if(requestText(body).some(text=>text.includes('NIGHT_BOT_TASK_REFLECTION')))return {text:'{"lessons":[]}'}
    const names=requestTools(body),first=requestEnvelope(body,'一级分诊请求：')
    if(names.includes('channel_triage_submit'))return call('channel_triage_submit',{dispositions:first.messages.map(source=>({sourceId:source.sourceId,messageVersion:source.version,needsHandling:true,reason:'Original request explicitly orders dependent tasks'}))})
    const handoff=requestEnvelope(body,'Router 交接请求：')
    if(!names.length&&handoff)return {text:JSON.stringify({currentIntent:'Verify A before B; preliminary evidence is not accepted; retain the original authorization',unresolvedQuestions:[],referents:['A is verification; B is the dependent result'],assumptions:[],evidenceRefs:handoff.requiredSourceIds.map(sourceId=>({sourceId})),cutoff:handoff.cutoff})}
    if(names.includes('task_result')){
      const input=taskInput(body),task=input.task;taskTurns.push({taskId:task.taskId,revision:task.requirementRevision})
      const system=body.messages.filter(message=>message.role==='system').map(message=>message.content).join(String.fromCharCode(10))
      assert.match(system,/Checks explicitly removed or reassigned/);assert.match(system,/Leave unrelated concurrent changes untouched/);assert.match(system,/configured default timeout/)
      if(task.taskId==='a-e2e')assert.deepEqual(task.dependencies,[],'A outgoing dependencies must not become its input evidence')
      if(task.taskId==='a-e2e')return call('task_result',{decision:{action:'complete',summary:task.requirementRevision===1?'Preliminary investigation only':'Verification evidence accepted',evidence:[task.requirementRevision===1?'proof:preliminary':'proof:verified'],limitations:task.requirementRevision===1?['Verification incomplete']:[]}})
      assert.equal(task.dependencies.length,1,'B receives only its actual incoming dependency')
      const dependency=task.dependencies[0],prior=dependency.prerequisite
      assert.equal(dependency.taskId,task.taskId);assert.equal(prior.taskId,'a-e2e');assert.equal(prior.requirementRevision,2)
      assert.equal(dependency.state,'satisfied');assert.equal(dependency.prerequisiteRequirementRevision,2)
      assert.equal(dependency.evaluation,undefined,'Router evaluation prose is not a new execution instruction')
      assert.equal(dependency.completionEvent.kind,'task.completed');assert.equal(dependency.completionEvent.taskId,prior.taskId);assert.equal(dependency.completionEvent.requirementRevision,2)
      assert.equal(prior.completion.result.summary,'Verification evidence accepted');assert.deepEqual(prior.completion.result.evidence,['proof:verified']);assert.deepEqual(prior.completion.result.limitations,[])
      assert.equal(prior.sessionId,undefined);assert.equal(dependency.authorization.actorId,task.ownerActorId);assert.match(dependency.authorization.actorId,/^channel-actor-/);assert.equal(dependency.authorization.messageVersion,1)
      assert.ok(input.sources.some(source=>source.sourceId===dependency.authorization.sourceId&&source.version===dependency.authorization.messageVersion&&source.actorId===dependency.authorization.actorId))
      assert.ok(!JSON.stringify(dependency).includes('proof:preliminary'),'Rejected old completion evidence must not enter B input')
      bStarts.push({aRevision:prior.requirementRevision,dependencyState:dependency.state,dependency:structuredClone(dependency)})
      return call('task_result',{decision:{action:'complete',summary:'B uses the verified current A evidence',evidence:['proof:b'],limitations:[]}})
    }
    if(names.includes('resident_router_settle')){
      if(body.messages.at(-1)?.role==='tool'&&h.results.at(-1)?.result.isError)return {text:'Host rejection is retained for investigation.'}
      const input=requestEnvelope(body,'Router 请求：'),source=(await h.query('source.list')).find(source=>source.messageId==='ordered-work')
      const tasks=await h.query('task.list'),a=tasks.find(task=>task.taskId==='a-e2e'),b=tasks.find(task=>task.taskId==='b-e2e')
      if(!a)return call('resident_task_plan',{operationId:'ordered-plan',sourceId:source.sourceId,messageVersion:source.version,
        tasks:[{taskId:'a-e2e',handoff:aHandoff,title:'Verify A',objective:'Verify A',requirements:['Evidence must be verified']},{taskId:'b-e2e',handoff:bHandoff,title:'Produce B',objective:'Produce B only after verified A',requirements:['Use current verified A']}],
        dependencies:[{taskId:'b-e2e',prerequisiteTaskId:'a-e2e',condition:'A evidence is verified with no remaining verification limitation'}]})
      originalSession??=a.sessionId
      const event=input.events.find(event=>event.taskEvent?.taskId==='a-e2e'&&event.taskEvent.kind==='task.completed')
      if(event){
        const revision=event.taskEvent.requirementRevision,key=event.id
        if(!queries.includes(key)){queries.push(key);return call('resident_task_query',{taskId:'a-e2e',detail:'full'})}
        if(revision===a.requirementRevision){
          const dependency=(await h.query('router.dependencies',{taskId:'b-e2e'}))[0]
          const previous=await h.query('router.evaluations',{taskId:'b-e2e'})
          if(!previous.some(row=>row.completionEventId===event.taskEventId)){
            const decision=revision===1?'continue':'satisfied';evaluations.push({revision,decision})
            const {dependencyCompletion}=h.results.findLast(row=>row.name==='resident_task_query'&&!row.result.isError).result.value
            assert.equal(dependencyCompletion.completionEventId,event.taskEventId)
            assert.equal(dependencyCompletion.prerequisiteRequirementRevision,revision)
            return call('resident_dependency_evaluate',{operationId:'evaluate-a-'+revision,dependencyId:dependency.id,
              completionEventId:dependencyCompletion.completionEventId,prerequisiteRequirementRevision:dependencyCompletion.prerequisiteRequirementRevision,
              requirementRevision:b.requirementRevision,controlRevision:b.controlRevision,arrangementRevision:dependency.arrangementRevision,
              decision,evidence:dependencyCompletion.evidenceRefs})
          }
          if(revision===1)return call('resident_task_action',{operationId:'rework-a',continuationOutcomeId:event.id,
            kind:'reopen',taskId:'a-e2e',expectedRequirementRevision:a.requirementRevision,expectedControlRevision:a.controlRevision,sameGoal:true,continuation:recheckHandoff})
        }
      }
      if(body.messages.at(-1)?.role==='tool'&&h.results.at(-1)?.name==='resident_router_settle'&&!h.results.at(-1).result.isError)return {text:'Current batch disposition is committed.'}
      return call('resident_router_settle',{eventIds:input.events.map(event=>event.id),operationId:'settle:'+input.events.map(event=>event.id).join(',')})
    }
    return {text:'No additional work'}
  })
  await h.receive(channelMessage('ordered-work',{text:'First verify synthetic A. Only after the evidence is verified, produce B.'}))
  await h.service.whenIdle()
  const a=await h.query('task.get',{taskId:'a-e2e'}),b=await h.query('task.get',{taskId:'b-e2e'})
  t.diagnostic(JSON.stringify({taskTurns,evaluations,errors:h.errors.map(error=>error?.message),toolErrors:h.results.filter(row=>row.result.isError),a:{status:a.status,revision:a.requirementRevision,drained:a.drained},b:{status:b.status,drained:b.drained}}))
  const planned=h.results.find(row=>row.name==='resident_task_plan'&&!row.result.isError).result.value
  assert.ok(planned.result.tasks.every(task=>task.projection==='summary'&&task.request===undefined),'plan returns compact receipts, not accumulated full input')
  const revised=h.results.find(row=>row.name==='resident_task_action'&&!row.result.isError).result.value
  assert.equal(revised.result.task.projection,'summary');assert.equal(revised.result.task.request,undefined)
  assert.equal(a.request,aHandoff,'same-goal rework keeps the original task brief')
  const originalSource=(await h.query('source.list')).find(row=>row.messageId==='ordered-work');assert.match(originalSource.text,/First verify synthetic A/,'original user evidence remains intact')
  const journalA=await h.host.ctx.sessionPersistence.readNative(a.sessionId,{requireComplete:true});const revisedInput=journalA.audit.filter(row=>row.domain==='admission'&&row.kind==='enqueued'&&row.payload.source.kind==='task-input').map(row=>JSON.parse(row.payload.content[0].text)).find(body=>body.task.requirementRevision===2);assert.equal(revisedInput.task.request,undefined);assert.deepEqual(revisedInput.routerContinuation.map(row=>row.text),[recheckHandoff])
  assert.equal(a.requirementRevision,2);assert.equal(a.status,'completed');assert.equal(a.sessionId,originalSession)
  assert.equal(b.status,'completed');assert.equal(b.requirementRevision,1)
  assert.deepEqual(evaluations,[{revision:1,decision:'continue'},{revision:2,decision:'satisfied'}])
  assert.equal(bStarts.length,1);assert.equal(bStarts[0].aRevision,2);assert.equal(bStarts[0].dependencyState,'satisfied')
  assert.equal(taskTurns.filter(turn=>turn.taskId==='b-e2e').length,1)
  const stored=await h.host.ctx.sessionPersistence.readNative(b.sessionId,{requireComplete:true})
  const packet=stored.audit.find(row=>row.domain==='admission'&&row.kind==='enqueued'&&row.payload.source.kind==='task-input')?.payload
  assert.ok(packet,'B evidence is retained in the real official admission packet')
  const source=(await h.query('source.list')).find(row=>row.messageId==='ordered-work')
  assert.ok(packet.source.traceSources?.some(ref=>ref.sourceId===source.sourceId&&ref.sourceVersion===source.version))
  const trace=await h.service.listExecutionTrace({sourceId:source.sourceId,sourceVersion:source.version,groupId:source.groupId,limit:500})
  assert.ok(trace.items.some(row=>row.taskId==='b-e2e'&&row.sourceLinks.some(link=>link.association==='admitted-input')))
  const completion=await h.service.listExecutionTrace({taskId:'a-e2e',limit:500});assert.ok(completion.items.some(row=>row.runtimeOwner==='conversation-router'))
  await assert.rejects(h.service.listExecutionTrace({sourceId:source.sourceId,sourceVersion:source.version,groupId:'foreign'}))
  const admitted=JSON.parse(packet.content.find(part=>part.type==='text').text)
  assert.deepEqual(admitted.task.dependencies,[bStarts[0].dependency])
  assert.deepEqual(admitted.handoffs.map(row=>row.text),[bHandoff])
  const accepted=(await h.query('router.evaluations',{taskId:'b-e2e'})).find(row=>row.decision==='satisfied')
  assert.equal(accepted.completionEventId,bStarts[0].dependency.completionEvent.id)
  assert.equal(accepted.prerequisiteRequirementRevision,2);assert.equal(accepted.requirementRevision,b.requirementRevision);assert.equal(accepted.controlRevision,b.controlRevision)
  assert.equal(admitted.task.sessionId,b.sessionId)
  assert.deepEqual(await h.query('execution.list'),[],'one task keeps one direct execution session, not a split team')
  assert.equal((await h.query('wake.list',{taskId:'b-e2e'})).filter(wake=>wake.kind==='dependency.satisfied').length,1)
  assert.ok(h.results.some(row=>row.name==='resident_task_query'&&!row.result.isError&&row.result.value?.task?.completion?.result?.evidence?.includes('proof:verified')),'Router reads complete current execution evidence through the actual full-detail tool')
})

for(const continueTask of [true,false,'router-outage','router-busy','self-check'])test('an unexpected task turn exit reaches the existing Router once; continuation='+continueTask,{timeout:nativeTestTimeout(60000)},async t=>{
  const scheduled=continueTask==='self-check'
  let h,turns=0,incidents=0,originalSession,arranged=false,handledIncident=false,outage=continueTask==='router-outage'
  let resumeRequested=false
  const admittedReminders=new Set()
  const entered=Promise.withResolvers(),release=Promise.withResolvers();let held=false;t.after(()=>release.resolve())
  h=await residentRouterHost(t,async body=>{
    const text=requestText(body)
    if(text.some(value=>value.includes('NIGHT_BOT_TASK_REFLECTION')))return {text:'{"lessons":[]}'}
    const names=requestTools(body)
    if(names.includes('channel_triage_submit')){
      const input=requestEnvelope(body,'一级分诊请求：')
      return call('channel_triage_submit',{dispositions:input.messages.map(source=>({sourceId:source.sourceId,messageVersion:source.version,needsHandling:true,reason:'Requested work'}))})
    }
    if(names.includes('task_result')){
      turns++;const task=taskInput(body).task
      originalSession??=task.sessionId;assert.equal(task.sessionId,originalSession)
      if(turns===1)return {error:'Synthetic nonretryable execution model failure'}
      return call('task_result',{decision:{action:'complete',summary:'Recovered original objective',evidence:['synthetic-proof'],limitations:[]}})
    }
    if(names.includes('resident_router_settle')){
      if(body.messages.at(-1)?.role==='tool'&&h.results.at(-1)?.name==='resident_router_settle'&&!h.results.at(-1).result.isError)return {text:'Batch committed'}
      const input=requestEnvelope(body,'Router 请求：')
      if(!arranged){arranged=true;const source=input.events.find(event=>event.source).source
        return call('resident_task_plan',{operationId:'inspection-plan',sourceId:source.sourceId,messageVersion:source.version,tasks:[{taskId:'inspect-e2e',handoff:'Complete the synthetic work and verify the result.',title:'Inspect recovery',objective:'Finish synthetic work',requirements:['Verify completion']}],dependencies:[]})}
      const event=input.events.find(event=>event.kind==='task.inspection')
      if(event&&continueTask==='router-busy'&&!held){held=true;entered.resolve();await release.promise}
      if(event&&outage)return {error:'TEST_INSPECTION_ROUTER_UNAVAILABLE'}
      if(event&&!handledIncident){handledIncident=true;incidents++;const task=await h.query('task.get',{taskId:'inspect-e2e'})
        assert.equal(task.inspection.pending,true)
        if(continueTask&&!scheduled)return call('resident_task_action',{operationId:'inspection-continue',kind:'resume',taskId:task.taskId,expectedRequirementRevision:task.requirementRevision,expectedControlRevision:task.controlRevision})
      }
      const reminder=input.events.find(event=>event.kind==='router.self-check'&&event.taskId==='inspect-e2e'&&event.selfCheck?.taskReminder)
      if(scheduled&&reminder)admittedReminders.add(reminder.id)
      if(scheduled&&reminder&&!resumeRequested){
        resumeRequested=true
        const {action,version}=reminder.selfCheck.taskReminder
        const [expectedRequirementRevision,expectedControlRevision,expectedContextRevision]=version
        return call('resident_task_action',{operationId:'due-reminder-continue',kind:'resume',taskId:reminder.taskId,selfCheckEventId:reminder.id,
          expectedRequirementRevision,expectedControlRevision,expectedContextRevision,continuation:action})
      }
      return call('resident_router_settle',{operationId:'settle-'+input.events.map(event=>event.id).join('|'),eventIds:input.events.map(event=>event.id)})
    }
    return {text:'Done'}
  },scheduled?{config:{globalRouter:true}}:undefined)
  await h.receive(channelMessage('inspection-work'))
  if(continueTask==='router-busy'){
    await entered.promise
    const original=await h.query('task.get',{taskId:'inspect-e2e'})
    await h.store.command({id:'orphan-create',kind:'task.create',args:{taskId:'orphan-e2e',request:'Retain this orphan for investigation',groupId:original.groupId,ownerActorId:original.ownerActorId,sourceRefs:original.sourceRefs}})
    await initializeMemoryTaskWorkspace(h.store,h.host.ctx.runtimePaths.workspaces,'orphan-e2e')
    await h.store.command({id:'orphan-claim',kind:'task.claim',args:{taskId:'orphan-e2e'}})
    await h.service.recover()
    assert.equal((await h.query('task.get',{taskId:'orphan-e2e'})).inspection.pending,true)
    assert.equal(handledIncident,false,'inspection is durable while Router inference is still held')
    release.resolve()
  }
  if(outage){
    await h.service.whenIdle().catch(()=>{})
    assert.equal((await h.query('task.get',{taskId:'inspect-e2e'})).inspection.pending,true)
    const conversationId=h.host.ctx.channels.identity(channelMessage('inspection-work')).sessionId,requests=h.requests.length
    await h.service.recover();await h.service.whenIdle()
    assert.equal(h.requests.length,requests,'a committed model error is not automatically replayed')
    const {proposal}=await h.service.inspectRouterBatch({conversationId})
    outage=false
    await h.service.resumeRouterBatch(proposal)
  }
  else await h.service.whenIdle()
  if(scheduled){
    const stopped=await h.query('task.get',{taskId:'inspect-e2e'})
    assert.equal(stopped.inspection.reason,'execution-failed')
    assert.equal(stopped.inspection.pending,true)
    assert.equal(stopped.drained,true)
    assert.equal(turns,1)
    const conversationId=await h.query('router.work-scope',{taskId:stopped.taskId})
    const reminders=async()=> (await h.query('router.inbox',{conversationId})).filter(event=>event.kind==='router.self-check'&&event.taskId===stopped.taskId)
    const tick=async now=>{await h.service.routerSelfCheck(now);await h.service.whenIdle()}
    await tick(Date.now())
    await tick((await h.query('router.self-check.clock')).nextAt)
    assert.deepEqual(await reminders(),[],'an unscheduled failure does not generate a reminder')
    assert.equal(turns,1)
    const {nextAt,intervalMs}=await h.query('router.self-check.clock')
    const dueAt=nextAt+intervalMs
    const {generation}=await h.query('router.get',{conversationId})
    const actionText='Resume the stopped original work and verify the result.'
    const plan=await h.store.command({id:'record-recovery-next-step',kind:'router.external-progress.follow-up',args:{conversationId,generation,taskId:stopped.taskId,
      taskVersion:[stopped.requirementRevision,stopped.controlRevision,stopped.contextRevision??0],
      nextStep:{action:actionText,owner:'Router',expectedAt:new Date(dueAt).toISOString(),estimated:false}}})
    assert.equal(plan.result.nextStep.expectedAt,new Date(dueAt).toISOString())
    await tick(nextAt)
    assert.deepEqual(await reminders(),[],'a saved future plan does not generate an early reminder')
    assert.equal(turns,1)
    await tick(dueAt)
    const action=await eventually(()=>h.results.find(row=>row.name==='resident_task_action'),'due reminder resumes the stopped task')
    assert.equal(action.result.isError,false,JSON.stringify(action.result))
    await eventually(async()=> (await h.query('task.get',{taskId:'inspect-e2e'})).status==='completed','original task reaches completion without a new message')
    await h.service.whenIdle()
    const finished=await h.query('task.get',{taskId:'inspect-e2e'})
    assert.equal(finished.requirementRevision,stopped.requirementRevision)
    assert.equal(finished.controlRevision,stopped.controlRevision,'resume must not invalidate accepted dependency evidence')
    assert.equal(finished.inspection.pending,false)
    assert.equal(finished.leaseEpoch,stopped.leaseEpoch+1)
    await tick(dueAt+intervalMs)
    assert.deepEqual(await reminders(),[],'no reminder remains pending after recovery')
    assert.equal(admittedReminders.size,1,'only one due reminder is admitted')
    const [reminder]=await h.query('router.batch-events',{conversationId,eventIds:[...admittedReminders]})
    assert.equal(reminder.selfCheck.plannedAt,new Date(dueAt).toISOString())
    assert.equal(reminder.state,'consumed')
  }
  for(let i=0;i<3;i++){await h.service.recover();await h.service.whenIdle()}
  const task=await h.query('task.get',{taskId:'inspect-e2e'})
  assert.equal(task.status,continueTask?'completed':'active');assert.equal(turns,continueTask?2:1);assert.equal(incidents,1)
  if(!continueTask){assert.equal(task.inspection.pending,true);await h.restart();await h.service.whenIdle();assert.equal(turns,1);assert.equal((await h.query('task.get',{taskId:task.taskId})).inspection.pending,true)}
  assert.equal(task.sessionId,originalSession)
  assert.equal((await h.query('task.events')).events.filter(event=>event.kind==='task.inspection').length,continueTask==='router-busy'?2:1)
})

test('a normal round with missing input stays completed across time and restart without an inspection or retry',{timeout:nativeTestTimeout(60000)},async t=>{
  const day=24*60*60*1000
  t.mock.timers.enable({apis:['Date'],now:Date.now()-2*day})
  let h,planned=false,turns=0
  h=await residentRouterHost(t,body=>{
    const names=requestTools(body)
    if(names.includes('task_result')){turns++;return {text:'Current evidence verified. The external observation is not available.'}}
    if(names.includes('resident_router_settle')){
      if(body.messages.at(-1)?.role==='tool'&&h.results.at(-1)?.name==='resident_router_settle'&&!h.results.at(-1).result.isError)return {text:'Current batch settled'}
      const input=requestEnvelope(body,'Router 请求：')
      if(!planned){planned=true;const source=input.events.find(e=>e.source).source;return call('resident_task_plan',{operationId:'normal-stop-plan',sourceId:source.sourceId,messageVersion:source.version,tasks:[{taskId:'normal-stop-e2e',handoff:'Verify the current evidence and report any external observation still missing.',title:'Verify available evidence',objective:'Report current evidence',requirements:[]}],dependencies:[]})}
      return call('resident_router_settle',{operationId:'normal-stop-settle:'+input.events.map(e=>e.id).join(','),eventIds:input.events.map(e=>e.id)})
    }
    return {text:'No additional action'}
  })
  await h.receive(channelMessage('normal-stop'));await h.service.whenIdle()
  const taskId='normal-stop-e2e',original=await h.query('task.get',{taskId}),sent=h.sent.length
  assert.equal(original.status,'completed');assert.equal(original.drained,true);assert.match(original.completion.summary,/observation is not available/)
  t.mock.timers.tick(day+1)
  await h.service.recover();await h.service.whenIdle()
  await h.restart();await h.service.whenIdle()
  assert.equal(turns,1);assert.equal(h.sent.length,sent)
  const current=await h.query('task.get',{taskId});assert.equal(current.leaseEpoch,original.leaseEpoch);assert.deepEqual(current.completion,original.completion)
  const events=(await h.query('task.events')).events.filter(event=>event.taskId===taskId)
  assert.equal(events.filter(event=>event.kind==='task.completed').length,1);assert.equal(events.filter(event=>event.kind==='task.inspection').length,0)
})

test('legacy normal blocked rounds close from their own receipts without new delivery or execution',{timeout:nativeTestTimeout(120000)},async t=>{
  const taskIds=['legacy-drained-e2e','legacy-missing-drain-e2e'];let h,planned=false,turns=0
  h=await residentRouterHost(t,body=>{
    const names=requestTools(body)
    if(names.includes('task_result')){turns++;return call('task_result',{decision:{action:'blocked',summary:'External observation is unavailable.',evidence:[],limitations:['No external observation']}})}
    if(names.includes('resident_router_settle')){
      if(body.messages.at(-1)?.role==='tool'&&h.results.at(-1)?.name==='resident_router_settle'&&!h.results.at(-1).result.isError)return {text:'Current batch settled'}
      const input=requestEnvelope(body,'Router 请求：')
      if(!planned){planned=true;const source=input.events.find(e=>e.source).source;return call('resident_task_plan',{operationId:'legacy-close-plan',sourceId:source.sourceId,messageVersion:source.version,tasks:taskIds.map(taskId=>({taskId,handoff:'Verify the external observation.',title:taskId,objective:'Report the result of the attempted observation',requirements:[]})),dependencies:[]})}
      return call('resident_router_settle',{operationId:'legacy-close-settle:'+input.events.map(e=>e.id).join(','),eventIds:input.events.map(e=>e.id)})
    }
    return {text:'No additional action'}
  },{wrapStore(store){
    return Object.create(store,{command:{value(action){
      const {binding,result}=action.args
      if(action.kind==='task.complete'&&taskIds.includes(binding.taskId))return store.command({id:`wait:${binding.taskId}:${binding.leaseEpoch}`,kind:'task.wait',args:{binding,...result,resultSource:'pi-task-result'}})
      if(action.kind==='task.drained'&&binding.taskId===taskIds[1])return store.command({...action,id:'test-drain-without-legacy-receipt'})
      return store.command(action)
    }}})
  }})
  await h.receive(channelMessage('legacy-rounds'));await h.service.whenIdle()
  const before=await Promise.all(taskIds.map(taskId=>h.query('task.get',{taskId})))
  assert.equal(turns,2)
  for(const task of before){assert.equal(task.status,'active');assert.equal(task.drained,true);assert.equal(task.lastDecision.action,'blocked')}
  const events=await h.query('task.events'),sent=h.sent.length
  const journals=await Promise.all(before.map(task=>h.host.ctx.sessionPersistence.readNative(task.sessionId,{requireComplete:true})))
  const drain=await h.query('receipt.get',{id:`task-drained:${taskIds[0]}:${before[0].leaseEpoch}`})
  await h.restart();await h.service.whenIdle()
  const closed=await h.query('task.get',{taskId:taskIds[0]}),unproven=await h.query('task.get',{taskId:taskIds[1]})
  assert.equal(closed.status,'completed');assert.deepEqual(closed.completion.result,before[0].lastDecision)
  assert.equal(closed.completion.at,drain.result.task.updatedAt);assert.equal(closed.sessionId,before[0].sessionId)
  assert.equal(closed.completion.historical.journalDigest,journals[0].journalDigest.split(':').at(-1))
  assert.deepEqual(unproven,before[1],'missing original drain receipt must preserve the entire task')
  const completed=await h.query('observer.page',{collection:'tasks',state:'completed'})
  assert.deepEqual(completed.items.map(task=>task.taskId),[taskIds[0]])
  await h.restart();await h.service.whenIdle()
  assert.deepEqual((await h.query('task.get',{taskId:taskIds[0]})).completion,closed.completion)
  assert.equal(turns,2);assert.equal(h.sent.length,sent);assert.deepEqual(await h.query('task.events'),events)
  for(const [index,task] of before.entries())assert.deepEqual((await h.host.ctx.sessionPersistence.readNative(task.sessionId,{requireComplete:true})).entries,journals[index].entries)
})
