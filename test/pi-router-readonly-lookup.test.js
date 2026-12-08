import {initializeMemoryTaskWorkspace} from './fixtures/memory-host.js'
import {routerModelEvent} from '../src/channels/router-model-input.js'
import {SettingsManager} from '@earendil-works/pi-coding-agent'
import {setImmediate as nextTurn} from 'node:timers/promises'
import {residentOperationId} from '../src/channels/resident-router-business.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {appendFile,readFile,writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {decodePiJournal,piJournalFilename} from '../src/runtime/pi-journal.js'
import {residentRouterHost,channelMessage,requestEnvelope,requestTools,requestText,eventually} from './fixtures/resident-router-host.js'
import {nativeTestTimeout} from './fixtures/native-lifecycle.js'
const call=(tool,args)=>({tool,args})
const input=body=>requestEnvelope(body,'Router 请求：')
const system=body=>body.messages.filter(row=>['system','developer'].includes(row.role)).map(row=>row.content).join('\n')
const done=body=>body.messages.at(-1)?.role==='tool'&&body.messages.findLast(row=>row.role==='assistant')?.tool_calls?.at(-1)?.function?.name==='resident_router_settle'

for(const scenario of ['prior-result','no-result','policy-refusal','native-reply','archive-before-read','current-state-pair'])test('ordinary lookup reconciles recorded Work after a changing journal: '+scenario,{timeout:nativeTestTimeout(45000)},async t=>{
 const {createRouterReadonlyLookups}=await import('../src/channels/router-readonly-lookup.js')
 const oldProof='The previous acceptance request returned 503; full acceptance did not pass.'
 const taskId='lookup-live-task-'+scenario,sourceMsg='lookup-progress-'+scenario
 let modelInput,modelCalls=0,reads=0,lookupAttempts=0,workCalls=0,nativeProof
 const h=await residentRouterHost(t,body=>{
  if(system(body).includes('NIGHT_ROUTER_TASK_LOOKUP。')){
   modelCalls++
   assert.deepEqual(requestTools(body),[])
   modelInput=JSON.parse(body.messages.findLast(row=>row.role==='user').content)
   if(scenario==='policy-refusal')return {errorStatus:400,error:'400 litellm.ContentPolicyViolationError: synthetic refusal'}
   return {text:'Synthetic non-JSON summary'}
  }
  if(requestTools(body).includes('task_result')){workCalls++;return {text:'The retained task must not be restarted.'}}
  const events=input(body)?.events??[],callback=events.find(row=>row.kind==='router.lookup.completed')
  if(scenario==='native-reply'&&callback){
   if(done(body))return {text:'Done'}
   if(!nativeProof){
    const result=callback.lookupResult
    assert.equal(result.state,'completed')
    const [proof]=result.recordedWork;nativeProof=proof
    assert.match(system(body),/不重新提交同一查询或恢复原任务来代替答复/)
    return call('resident_router_reply',{operationId:'return-recorded-work',sourceId:result.sourceId,messageVersion:result.messageVersion,
     replyPurpose:'direct-answer',text:`第 ${proof.runSequence} 轮（${proof.recordedAt}）确认接口返回 503，验收未通过；第 ${proof.currentRunSequence} 轮结果还未核实。`})
   }
   return call('resident_router_settle',{operationId:'finish-recorded-reply',eventIds:[callback.id]})
  }
  const event=events.find(row=>row.source)
  if(scenario==='native-reply'&&event?.source.messageId==='actual-native-progress-reply'&&!done(body)){
   if(lookupAttempts===0){
    lookupAttempts++
    return call('resident_task_lookup_async',{operationId:'actual-native-progress',sourceId:event.sourceId,messageVersion:event.messageVersion,taskIds:[taskId]})
   }
   const {lookupId}=JSON.parse(body.messages.at(-1).content)
   return call('resident_router_settle',{operationId:'accept-native-lookup',eventIds:[event.id],noTaskDispositions:[
    {eventId:event.id,sourceQuote:event.source.text,outcome:'async-query',lookupId,reason:'Accepted one read-only check for the original task.'}]})
  }
  if(!event||done(body))return {text:'Done'}
  return call('resident_router_settle',{operationId:'seed-readonly-source',eventIds:[event.id],noTaskDispositions:[
   {eventId:event.id,sourceQuote:event.source.text,outcome:'context-only',reason:'Fixture registers the exact task query source.'}]})
 },{config:{globalRouter:true}})
 try{
  const initial=channelMessage(sourceMsg,{text:'What was the actual last known progress on the retained task?'})
  await h.receive(initial);await h.service.whenIdle()
  const conversationId=h.host.ctx.channels.identity(initial).sessionId
  const source=(await h.query('source.list')).find(row=>row.messageId===sourceMsg)
  const command=(kind,args,id=kind)=>h.store.command({kind,args,id:scenario+':'+id})
  await command('task.create',{taskId,groupId:conversationId,conversationId,sourceRefs:[source.sourceId],ownerActorId:source.actorId,request:'Check retained fixture progress'})
  if(scenario!=='no-result'){
   await initializeMemoryTaskWorkspace(h.store,h.host.ctx.runtimePaths.workspaces,taskId)
   const {result:{binding,wakeIds}}=await command('task.claim',{taskId})
   await command('task.complete',{binding,summary:oldProof,result:{action:'blocked',summary:oldProof,evidence:[],limitations:[]}})
   await command('wake.ack',{binding,wakeIds});await command('task.drained',{binding})
   const completed=await h.query('task.get',{taskId})
   await command('task.reopen',{taskId,expectedRequirementRevision:completed.requirementRevision,expectedControlRevision:completed.controlRevision,sameGoal:true})
  }
  if(scenario==='native-reply'){
   // Fixture represents a drained, already interrupted next round. Do not
   // leave the synthetic reopen command's independent dispatch in the queue.
   const db=new DatabaseSync(join(h.host.ctx.runtimePaths.state,'tasks.sqlite'))
   try{db.prepare("DELETE FROM dynamic_wakes WHERE json_extract(body,'$.taskId')=?").run(taskId)}finally{db.close()}
  }
  const blockedId=taskId+'-blocked'
  if(scenario==='current-state-pair'){
   await command('task.claim',{taskId},'claim-reopened-work')
   await command('task.create',{taskId:blockedId,groupId:conversationId,conversationId,sourceRefs:[source.sourceId],ownerActorId:source.actorId,request:'Verify a separate blocked test target'},'create-blocked')
   await initializeMemoryTaskWorkspace(h.store,h.host.ctx.runtimePaths.workspaces,blockedId)
   const {result:{binding,wakeIds}}=await command('task.claim',{taskId:blockedId},'claim-blocked')
   await command('task.complete',{binding,summary:'The current import referenced an unavailable test fixture.',result:{action:'blocked',summary:'The current import referenced an unavailable test fixture.',evidence:[],limitations:[]}},'complete-blocked')
   await command('wake.ack',{binding,wakeIds},'ack-blocked');await command('task.drained',{binding},'drain-blocked')
  }
  const before=await h.query('task.get',{taskId})
  assert.equal(before.status,'active')
  if(scenario==='native-reply'){
   const query=channelMessage('actual-native-progress-reply',{text:'What verified progress came back from the latest check?'})
   await h.receive(query)
   await eventually(()=>h.sent.length===1,'the actual native Router publishes one reply to the original question')
   await h.service.whenIdle()
   const [sent]=h.sent
   assert.equal(sent.conversationId,query.conversationId)
   assert.equal(sent.replyToMessageId,query.messageId)
   assert.match(sent.text,new RegExp('第 '+nativeProof.runSequence+' 轮'))
   assert.ok(sent.text.includes(nativeProof.recordedAt))
   assert.match(sent.text,new RegExp('第 '+before.runSequence+' 轮结果还未核实'))
   assert.equal(lookupAttempts,1);assert.equal(modelCalls,1);assert.equal(workCalls,0)
   assert.deepEqual(await h.query('task.get',{taskId}),before)
   return
  }
  if(scenario==='archive-before-read'){
   const db=new DatabaseSync(join(h.host.ctx.runtimePaths.state,'tasks.sqlite'))
   try{db.prepare("UPDATE dynamic_tasks SET body=json_set(body,'$.archiveRestore.reviewRequired',json('true')) WHERE id=?").run(taskId)}
   finally{db.close()}
  }
  const base=h.host.ctx,worker=createRouterReadonlyLookups({
   ctx:{nativePiProvider:base.nativePiProvider,logger:base.logger,get:name=>name==='sessionPersistence'?{
    stat:async()=>true,readNative:async()=>{reads++;throw Object.assign(Error('fixture journal advanced during strict read'),{code:'PI_SESSION_CHANGED'})}
   }:base.get(name)},
   query:(kind,args)=>h.query(kind,args),command,models:()=>h.config.model,schedule:()=>{}
  })
  try{
   const receipt=await worker.submit({operationId:'lookup:'+scenario,conversationId,generation:(await h.query('router.get',{conversationId})).generation,
    sourceId:source.sourceId,messageVersion:source.version,taskIds:scenario==='current-state-pair'?[taskId,blockedId]:[taskId]})
   const event=await eventually(async()=>(await h.query('router.inbox',{conversationId})).find(e=>e.lookupResult?.lookupId===receipt.lookupId),
    'lookup leaves one real durable callback')
   const result=routerModelEvent(event).lookupResult
   const action=await h.query('router.action',{conversationId,operationId:'lookup:'+scenario})
   if(scenario==='archive-before-read'){
    assert.equal(result.state,'failed');assert.equal(reads,0);assert.equal(modelCalls,0)
    assert.equal(Object.hasOwn(result,'recordedWork'),false)
    return
   }
   assert.equal(result.state,'completed')
   assert.equal(modelCalls,1);assert.equal(reads,scenario==='current-state-pair'?4:2,'each journal read retried once')
   assert.equal(modelInput.tasks[0].drained,before.drained)
   assert.deepEqual(action.result.lookup.diagnostics,[
    {stage:'history',code:'PI_SESSION_CHANGED'},{stage:'summary',code:scenario==='policy-refusal'?'POLICY_REFUSAL':'ROUTER_LOOKUP_RESULT_INVALID'}])
   if(scenario==='current-state-pair'){
    assert.equal(modelInput.tasks[0].currentClaimAt,before.leaseClaimedAt)
    assert.equal(modelInput.tasks[1].completionAction,'blocked')
    assert.match(result.summary,/已有本轮执行领取记录/u)
    assert.match(result.summary,/本轮执行已结束，交付目标未达成/u)
    assert.match(result.summary,/unavailable test fixture/)
    assert.doesNotMatch(result.summary,/实际运行状态未确认|：已完成/u)
    assert.equal(h.sent.length,0)
    assert.deepEqual(await h.query('task.get',{taskId}),before)
    return
   }
   if(scenario==='prior-result'){
    const [proof]=result.recordedWork
    assert.equal(proof.taskId,taskId);assert.equal(proof.relation,'earlier-completion')
    assert.equal(proof.runSequence,before.runSequence-1);assert.ok(Number.isFinite(Date.parse(proof.recordedAt)))
    assert.equal(proof.currentRunSequence,before.runSequence);assert.equal(proof.currentExecutionDrained,before.drained)
    assert.equal(proof.action,'blocked');assert.equal(proof.summary,oldProof)
    assert.equal(modelInput.tasks[0].recordedWork.summary,oldProof)
   }else{
    assert.equal(Object.hasOwn(result,'recordedWork'),false)
    assert.doesNotMatch(JSON.stringify(result),/previous acceptance request returned/)
   }
   assert.match(result.summary,scenario==='policy-refusal'?/未能核实执行详情/:/尚未完成/)
   assert.deepEqual(await h.query('task.get',{taskId}),before)
   assert.equal(h.sent.length,0)
   if(scenario==='prior-result'){
    // A restore review can appear without changing task versions.
    const db=new DatabaseSync(join(h.host.ctx.runtimePaths.state,'tasks.sqlite'))
    try{
     db.prepare("UPDATE dynamic_tasks SET body=json_set(body,'$.archiveRestoreHold',json('true')) WHERE id=?").run(taskId)
     const held=await h.query('task.get',{taskId})
     assert.equal(held.requirementRevision,before.requirementRevision);assert.equal(held.runSequence,before.runSequence)
     const [hidden]=await h.query('router.batch-events',{conversationId,eventIds:[event.id]})
     assert.equal(hidden.lookupResult.state,'stale');assert.equal(Object.hasOwn(hidden.lookupResult,'recordedWork'),false)
    }finally{db.close()}
   }
  }finally{await worker.close()}
 }finally{await h.close()}
})

for(const mode of ['legacy','inference','overflow'])test('real readonly lookup returns asynchronously to same Router; mode='+mode,{timeout:nativeTestTimeout(45000)},async t=>{
 const globalRouter=mode!=='legacy',overflow=mode==='overflow'
 if(overflow){
  // Keep a small recent tail across Pi settings reload so the real overflow
  // path has enough eligible committed history to summarize.
  const inMemory=SettingsManager.inMemory
  t.mock.method(SettingsManager,'inMemory',function(settings,...options){
   const overrides=settings?.compaction?.modelOverrides
   return inMemory.call(this,overrides?.['fixture/m']?{...settings,compaction:{...settings.compaction,modelOverrides:{...overrides,'fixture/m':{...overrides['fixture/m'],keepRecentTokens:200}}}}:settings,...options)
  })
 }
 const compactionEvents=[]
 const entered=Promise.withResolvers(),release=Promise.withResolvers();const checkStarted=Promise.withResolvers(),releaseCheck=Promise.withResolvers()
 t.after(()=>{release.resolve();releaseCheck.resolve()});let checks=0,h,requested=false,lookupCalls=0,secondHandled=false,completion,lookupId
 h=await residentRouterHost(t,async body=>{
  if(requestText(body).some(text=>text.includes('NIGHT_ROUTER_TASK_LOOKUP'))){lookupCalls++;assert.match(system(body),/快照没有原始依据时，不写成已确认的门槛/);assert.deepEqual(requestTools(body),[]);assert.doesNotMatch(JSON.stringify(body),/PRIVATE_OTHER_ROOM|PRIVATE_USER_SOURCE/);entered.resolve();await release.promise;return {text:JSON.stringify({summary:'The retained task is paused; no execution was started.',limitations:[]})}}
  if(!requestTools(body).includes('resident_router_settle')){
   if(overflow){
    assert.match(JSON.stringify(body),/NIGHT_ROLE_SUMMARY=router/u)
    checkStarted.resolve()
    await releaseCheck.promise
    return {text:'Retain the existing task and its original source references.'}
   }
   return {text:'No work'}
  }
  const packet=input(body);if(done(body))return {text:'Settled'}
  if(packet.events.some(event=>event.kind==='router.self-check')){
   if(++checks===1){
    if(overflow)return {error:'maximum context length is 262144 tokens'}
    checkStarted.resolve()
    await releaseCheck.promise
   }
   if(overflow)assert.ok(completion,'lookup receipt gets the next inference after compaction')
   return call('resident_router_settle',{operationId:'settle-self-check',eventIds:packet.events.map(event=>event.id)})
  }
  const result=packet.events.find(event=>event.kind==='router.lookup.completed')
  if(result&&!completion){
   const prompt=body.messages.filter(row=>['system','developer'].includes(row.role)).map(row=>row.content).join('\n')
   assert.match(prompt,/结合当前可见的新消息判断快照是否仍适用。仍适用就短答，已过时不要当现状转达/u)
  }
  if(result){assert.equal(secondHandled,true,JSON.stringify(result));assert.equal(result.sourceId,undefined);assert.equal(result.source,undefined);if(!completion){completion=result;return call('resident_router_reply',{operationId:'answer-result',sourceId:result.lookupResult.sourceId,messageVersion:result.lookupResult.messageVersion,text:'The retained task is paused; no execution was started.',replyPurpose:'task-update'})}return call('resident_router_settle',{operationId:'settle-result',eventIds:packet.events.map(event=>event.id)})}
  const event=packet.events.find(event=>event.source)
  if(event?.source.messageId==='lookup'&&!requested){assert.match(system(body),/线上排查、需查\/分析代码/);assert.match(system(body),/缺少某人同意的记录，不等于需要那个人批准/);assert.match(system(body),/不要在回复、派发或后续汇报中继承/);requested=true;return call('resident_task_lookup_async',{operationId:'lookup-existing',sourceId:event.sourceId,messageVersion:event.messageVersion,taskIds:['existing-task']})}
  if(event?.source.messageId==='lookup'){
   const value=JSON.parse(body.messages.at(-1).content);lookupId=value.lookupId
   return call('resident_router_settle',{operationId:'settle-request',eventIds:packet.events.map(event=>event.id),noTaskDispositions:[{eventId:event.id,outcome:'async-query',lookupId,sourceQuote:event.source.text,reason:'Accepted durable read-only lookup; result follows separately'}]})
  }
  if(event?.source.messageId==='second')secondHandled=true
  return call('resident_router_settle',{operationId:'settle:'+packet.events.map(event=>event.id),eventIds:packet.events.map(event=>event.id)})
 },{config:{globalRouter}})
 await h.receive(channelMessage('register',overflow?{text:'Original evidence '.repeat(500)}:{}));await h.service.whenIdle()
 const conversationId=h.host.ctx.channels.identity(channelMessage('register')).sessionId
 await h.store.command({id:'seed-existing',kind:'task.create',args:{taskId:'existing-task',groupId:conversationId,conversationId,ownerActorId:'alice',request:'Retained task'}})
 await h.store.command({id:'seed-paused',kind:'task.control',args:{taskId:'existing-task',control:'paused',expectedControlRevision:1}})
 await h.service.whenIdle()
 const before=await h.query('task.get',{taskId:'existing-task'}),executions=(await h.query('execution.list')).length
 await h.receive(channelMessage('lookup',{text:'Please read the existing task status. PRIVATE_USER_SOURCE'}));await entered.promise
 await h.service.whenIdle();assert.equal(lookupCalls,1);assert.equal(h.sent.length,0)
 await h.receive(channelMessage('second',{text:overflow?'Additional evidence '.repeat(500):'Unrelated background while the slow lookup is pending.'}));await h.service.whenIdle();assert.equal(secondHandled,true)
 const session=overflow?h.host.ctx.agents.get((await h.query('router.get',{conversationId})).activeSessionId).piSession:undefined
 if(overflow)t.after(session.subscribe(event=>{if(event.type==='compaction_end')compactionEvents.push(event)}))
 if(globalRouter){
  await h.service.routerSelfCheck(Date.now())
  await h.service.routerSelfCheck((await h.query('router.self-check.clock')).nextAt)
  await checkStarted.promise
 }
 assert.equal(completion,undefined)
 if(overflow)assert.equal(session.isCompacting,true)
 release.resolve()
 if(overflow){
  await eventually(async()=> (await h.query('router.inbox',{conversationId})).some(event=>event.kind==='router.lookup.completed')||h.sent.length,
   'lookup receipt ready while the Pi summary response is held')
  await nextTurn()
  assert.equal(h.sent.length,0,'lookup reply must wait for in-progress compaction')
  assert.equal(session.isCompacting,true,'lookup must not abort in-progress compaction')
  releaseCheck.resolve()
 }
 await eventually(()=>h.sent.length,'durable lookup result sent without new input')
 releaseCheck.resolve()
 await h.service.whenIdle()
 if(globalRouter)assert.equal(checks,2,'the interrupted self-check resumes once')
 if(overflow){
  assert.equal(compactionEvents.length,1)
  assert.equal(compactionEvents[0].reason,'overflow')
  assert.equal(compactionEvents[0].aborted,false)
  assert.ok(compactionEvents[0].result)
  const journal=await h.host.ctx.sessionPersistence.readNative((await h.query('router.get',{conversationId})).activeSessionId,{requireComplete:true})
  assert.equal(journal.entries.filter(entry=>entry.type==='compaction').length,1)
 }
 assert.equal(completion.lookupResult.state,'completed');assert.match(completion.lookupResult.summary,/paused/);assert.equal(completion.lookupResult.snapshots,undefined);const stored=await h.query('router.action',{conversationId,operationId:(await import('../src/channels/resident-router-business.js')).residentOperationId(conversationId,'lookup-existing')});assert.equal(stored.result.lookup.result.snapshots[0].leaseEpoch,before.leaseEpoch)
 assert.equal((await h.query('task.list')).length,1);assert.equal((await h.query('execution.list')).length,executions);assert.deepEqual(await h.query('task.get',{taskId:'existing-task'}),before);assert.equal(h.sent.length,1);assert.equal(h.results.filter(row=>row.name==='resident_router_reply'&&!row.result.isError).length,1)
 const count=h.requests.length;await h.restart();await h.service.whenIdle();assert.equal(h.requests.length,count);assert.equal(lookupCalls,1)
})

for(const globalRouter of [false,true])for(const retractWhileActive of [false,true])test('Router cites only a fresh active receipt (global='+globalRouter+', retractWhileActive='+retractWhileActive+')',{timeout:nativeTestTimeout(90000)},async t=>{
 const urls=['https://github.com/example/fixture/issues/17','https://github.com/example/fixture/pull/31']
 const unsafe='https://example.org/download?sig=private-fixture',failed='https://example.org/failed',summary='Issue #17 and PR #31 were recorded.'
 const taskId='linked-evidence-task',shell=process.platform==='win32'?'pwsh':'bash',steps=new Map(),runs=[]
 const command=(lines,fail=false)=>shell==='pwsh'?[...lines.map(line=>`Write-Output '${line}'`),...fail?['exit 1']:[]].join('; ')
  :'printf \'%s\\n\' '+lines.map(line=>`'${line}'`).join(' ')+(fail?'; exit 1':'')
 let callback,reply,postRestart=false,redactedWhileActive=false
 const activeLookup=Promise.withResolvers(),releaseActive=Promise.withResolvers()
 t.after(()=>releaseActive.resolve())
 const h=await residentRouterHost(t,async body=>{
  if(system(body).includes('NIGHT_ROUTER_TASK_LOOKUP。')){
   const {tasks}=JSON.parse(body.messages.findLast(row=>row.role==='user').content)
   assert.equal(tasks[0].progress.coverage,'committed-current-run')
   assert.ok(urls.every(url=>!JSON.stringify(tasks[0].progress.activities).includes(url)))
   return {text:JSON.stringify({summary,limitations:[]})}
  }
  const tools=requestTools(body)
  if(tools.includes('task_result')){
   const step=runs.push(body.messages.at(-1)?.role)-1
   if(step===0)return call(shell,{description:'输出合成查询回执',command:command(["[Issue #17]("+urls[0]+")",unsafe])})
   if(step===1)return call(shell,{description:'输出合成后台回执',command:command(["See "+urls[1]+"."]),run_in_background:true})
   if(step===2)return call('job_output',{job_id:h.results.findLast(row=>row.name===shell).result.value.jobId,wait:true})
   if(step===3)return call(shell,{description:'生成失败退出回执',command:command([failed],true)})
   if(step===4)return call('task_result',{decision:{action:'complete',summary,evidence:['模型陈述 https://example.org/model-only'],limitations:[]}})
   return {text:'Done.'}
  }
  if(!tools.includes('resident_router_settle')||done(body))return {text:'Done.'}
  const packet=input(body),source=packet.events.find(e=>e.source),key=source?.source?.messageId??packet.events[0].id
  const step=steps.get(key)??0;steps.set(key,step+1)
  const settle=(extra={})=>call('resident_router_settle',{operationId:'settle:'+key,eventIds:packet.events.map(e=>e.id),...extra})
  if(key==='start-link-evidence'&&step===0)return call('resident_task_plan',{operationId:'link-plan',sourceId:source.sourceId,messageVersion:source.messageVersion,tasks:[{taskId,title:'Fixture links',objective:'Read synthetic issue and pull request details',requirements:[],handoff:'Run the fixture checks.'}],dependencies:[]})
  if(key==='check-no-old-lookup'){
   const previous=requestText(body).filter(text=>text.startsWith('Router 请求：')).flatMap(text=>JSON.parse(text.slice('Router 请求：'.length)).events)
   const historical=previous.find(event=>event?.lookupResult?.lookupId===callback.lookupId)?.lookupResult
   assert.equal(historical?.state,'historical')
   assert.equal(historical?.summary,undefined)
   assert.ok(urls.every(url=>!JSON.stringify(historical).includes(url)))
   postRestart=true
   return settle({noTaskDispositions:[{eventId:source.id,outcome:'context-only',reason:'Other ordinary message',sourceQuote:source.source.text}]})
  }
  if(key==='ask-link-evidence'&&source.messageVersion===1){
   if(step===0)return call('resident_task_lookup_async',{operationId:'link-lookup',sourceId:source.sourceId,messageVersion:source.messageVersion,taskIds:[taskId]})
   return settle({noTaskDispositions:[{eventId:source.id,outcome:'async-query',lookupId:JSON.parse(body.messages.at(-1).content).lookupId,sourceQuote:source.source.text,reason:'Query the retained fixture.'}]})
  }
  const result=packet.events.find(e=>e.kind==='router.lookup.completed')?.lookupResult
  if(result&&step>0&&retractWhileActive&&!redactedWhileActive){
   assert.equal(result.state,'discarded')
   assert.equal(result.linkEvidence,undefined)
   assert.equal(result.summary,undefined)
   redactedWhileActive=true
   return settle()
  }
  if(result&&step===0){
   callback=result
   assert.equal(result.summary,summary)
   assert.deepEqual(result.linkEvidence?.map(item=>item.url).sort(),urls)
   assert.deepEqual(result.linkEvidence.map(item=>item.toolName).sort(),[shell,'job_output'].sort())
   assert.ok(result.linkEvidence.every(item=>item.taskId===taskId&&item.entryId))
   assert.doesNotMatch(JSON.stringify(result),/private-fixture|example\.org\/(?:failed|model-only)/u)
   if(retractWhileActive){
    activeLookup.resolve()
    await releaseActive.promise
    return call('resident_task_query',{taskId,detail:'full'})
   }
   const link=id=>result.linkEvidence.find(item=>item.url.endsWith('/'+id)).url
   reply=`已同步到 [Issue #17](${link(17)}) 和 [PR #31](${link(31)})。`
   return call('resident_router_reply',{operationId:'link-reply',sourceId:result.sourceId,messageVersion:result.messageVersion,text:reply})
  }
  return settle()
 },{config:{globalRouter},strictModelDecisions:true})
 await h.receive(channelMessage('start-link-evidence'));await h.service.whenIdle()
 const before=await h.query('task.get',{taskId});assert.equal(before.status,'completed')
 const workCalls=runs.length
 await h.receive(channelMessage('ask-link-evidence',{text:'这项工作的结果同步到哪了？'}))
 if(retractWhileActive){
  await eventually(()=>callback,'active lookup before second model request',t.signal)
  await activeLookup.promise
  try{
   const source=await h.query('source.get',{sourceId:callback.sourceId})
   await h.store.command({id:'test-withdraw-active-link-query',kind:'source.record-direct',args:{
    source:{sourceId:source.sourceId+':withdrawn',groupId:source.groupId,messageId:source.messageId,actorId:source.actorId,version:2,text:'[withdrawn]',retracted:true},
    conversation:{conversationId:source.groupId},
   }})
  }finally{releaseActive.resolve()}
  await eventually(()=>redactedWhileActive,'same-turn model request redacts withdrawn lookup result',t.signal);await h.service.whenIdle()
 }else{
  await eventually(()=>callback&&h.sent.some(row=>row.text===reply),'Router sends original links',t.signal);await h.service.whenIdle()
 }
 const receipts=(await h.query('notification.list')).filter(n=>n.payload?.sourceId===callback.sourceId)
 if(retractWhileActive)assert.equal(receipts.length,0)
 else{assert.equal(receipts.length,1);assert.equal(receipts[0].state,'delivered');assert.equal(receipts[0].payload.replyRequest.text,reply)}
 assert.equal(runs.length,workCalls);assert.deepEqual(await h.query('task.get',{taskId}),before)
 if(!retractWhileActive){await h.receive(channelMessage('ask-link-evidence',{text:'[withdrawn]',messageVersion:2,platformFlags:{retracted:true}}));await h.service.whenIdle()}
 await h.restart();await h.service.whenIdle()
 await h.receive(channelMessage('check-no-old-lookup',{text:'与旧查询无关的当前消息。'}));await eventually(()=>postRestart,'historical lookup input is redacted after cold restart',t.signal);await h.service.whenIdle()
 const conversationId=h.host.ctx.channels.identity(channelMessage('ask-link-evidence')).sessionId
 const audit=(await h.query('router.action',{conversationId,operationId:residentOperationId(conversationId,'link-lookup')})).result.lookup
 assert.deepEqual(audit.result.linkEvidence,callback.linkEvidence)
 assert.equal(runs.length,workCalls)
})

test('known completed task retains its verified ledger result when summary inference fails',{timeout:nativeTestTimeout(90000)},async t=>{
 const taskId='summary-failure-task',fact='Synthetic export verified.',steps=new Map()
 let lookupCalls=0,workRuns=0,lookupResult
 const h=await residentRouterHost(t,body=>{
  const tools=requestTools(body),last=body.messages.at(-1)?.role==='tool'&&body.messages.findLast(row=>row.role==='assistant')?.tool_calls?.at(-1)?.function?.name
  if(system(body).includes('NIGHT_ROUTER_TASK_LOOKUP。')){
   const {tasks}=JSON.parse(body.messages.findLast(row=>row.role==='user').content)
   assert.equal(tasks[0].status,'completed');assert.equal(tasks[0].result,fact)
   if(++lookupCalls===1)return {errorStatus:400,error:'invalid fixture response request'}
   assert.deepEqual(tasks[0].progress,{coverage:'unavailable',activities:[]})
   assert.doesNotMatch(JSON.stringify(tasks),/PRIVATE_UNCOMMITTED_FIXTURE/)
   return {text:JSON.stringify({summary:'Synthetic export verified.',limitations:[]})}
  }
  if(tools.includes('task_result')){
   if(last==='task_result')return {text:'Work done.'}
   workRuns++;return call('task_result',{decision:{action:'complete',summary:fact,evidence:[],limitations:[]}})
  }
  if(!tools.includes('resident_router_settle')||done(body))return {text:'Done.'}
  const packet=input(body),source=packet.events.find(e=>e.source),key=source?.source?.messageId??packet.events[0].id
  const step=steps.get(key)??0;steps.set(key,step+1)
  const settle=(extra={})=>call('resident_router_settle',{operationId:'settle:'+key,eventIds:packet.events.map(e=>e.id),...extra})
  if(key==='start-summary-failure'&&step===0)return call('resident_task_plan',{operationId:'plan-summary-failure',sourceId:source.sourceId,messageVersion:source.messageVersion,tasks:[{taskId,title:'Export check',objective:'Verify synthetic export',requirements:[],handoff:'Verify fixture only.'}],dependencies:[]})
  if(key.startsWith('query-')){
   if(step===0)return call('resident_task_lookup_async',{operationId:'lookup:'+key,sourceId:source.sourceId,messageVersion:source.messageVersion,taskIds:[taskId]})
   return settle({noTaskDispositions:[{eventId:source.id,outcome:'async-query',lookupId:JSON.parse(body.messages.at(-1).content).lookupId,sourceQuote:source.source.text,reason:'Read the current task.'}]})
  }
  const result=packet.events.find(e=>e.kind==='router.lookup.completed')?.lookupResult
  if(result){
   lookupResult=result
   if(result.state==='completed'&&last!=='resident_router_reply')return call('resident_router_reply',{operationId:'reply:'+result.sourceId,sourceId:result.sourceId,messageVersion:result.messageVersion,text:result.summary})
  }
  return settle()
 })
 await h.receive(channelMessage('start-summary-failure'));await h.service.whenIdle()
 const baseline=await h.query('task.get',{taskId});assert.equal(baseline.status,'completed');assert.equal(baseline.drained,true)
 await h.receive(channelMessage('query-summary-failure',{text:'查一下导出验证任务进展'}))
 await eventually(()=>lookupResult,'lookup settles after early model error');await h.service.whenIdle()
 assert.equal(lookupResult.state,'completed');assert.match(lookupResult.summary,/已完成/);assert.match(lookupResult.summary,/Synthetic export verified/)
 const receipts=(await h.query('notification.list')).filter(n=>n.payload?.sourceId===lookupResult.sourceId)
 assert.equal(receipts.length,1);assert.equal(receipts[0].state,'delivered');assert.equal(h.sent.filter(e=>e.text===lookupResult.summary).length,1)
 const {residentOperationId}=await import('../src/channels/resident-router-business.js')
 const conversationId=h.host.ctx.channels.identity(channelMessage('query-summary-failure')).sessionId
 const receipt=async key=>(await h.query('router.action',{conversationId,operationId:residentOperationId(conversationId,'lookup:'+key)})).result.lookup
 const stored=await receipt('query-summary-failure')
 assert.equal(stored.result.snapshots[0].leaseEpoch,baseline.leaseEpoch)
 assert.deepEqual(stored.diagnostics,[{stage:'summary',code:'INVALID_REQUEST'}])
 assert.equal(lookupCalls,1);assert.equal(workRuns,1);assert.deepEqual(await h.query('task.get',{taskId}),baseline)

 const file=h.host.ctx.get('sessionPersistence').path(baseline.sessionId),committed=await readFile(file),tail='{"PRIVATE_UNCOMMITTED_FIXTURE":'
 const firstSource=lookupResult.sourceId
 await appendFile(file,tail)
 try{
  await h.receive(channelMessage('query-uncommitted-history',{text:'再查一下导出验证任务进展'}))
  await eventually(()=>lookupResult.sourceId!==firstSource,'lookup settles with history temporarily unavailable');await h.service.whenIdle()
  assert.equal(lookupResult.state,'completed');assert.match(lookupResult.limitations.join(''),/未读取到完整的已提交执行记录/)
  assert.deepEqual((await receipt('query-uncommitted-history')).diagnostics,[{stage:'history',code:'PI_SESSION_UNCOMMITTED_TAIL'}])
  assert.deepEqual(await readFile(file),Buffer.concat([committed,Buffer.from(tail)]))
  const delivered=(await h.query('notification.list')).filter(n=>n.payload?.sourceId===lookupResult.sourceId)
  assert.equal(delivered.length,1);assert.equal(delivered[0].state,'delivered')
 }finally{await writeFile(file,committed)}
 assert.equal(lookupCalls,2);assert.equal(workRuns,1);assert.deepEqual(await h.query('task.get',{taskId}),baseline)
})

test('accepted-but-not-launched lookup becomes one interrupted event on restart without new input or model work',{timeout:nativeTestTimeout(30000)},async t=>{
 let lookupCalls=0,result
 const h=await residentRouterHost(t,body=>{
  if(requestText(body).some(text=>text.includes('NIGHT_ROUTER_TASK_LOOKUP'))){lookupCalls++;return {text:'Should not run'}}
  if(!requestTools(body).includes('resident_router_settle'))return {text:'No work'}
  const packet=input(body);if(done(body))return {text:'Settled'}
  result??=packet.events.find(event=>event.kind==='router.lookup.completed')
  return call('resident_router_settle',{operationId:'settle:'+packet.events.map(event=>event.id).join(','),eventIds:packet.events.map(event=>event.id)})
 })
 await h.receive(channelMessage('orphan'));await h.service.whenIdle()
 const conversationId=h.host.ctx.channels.identity(channelMessage('orphan')).sessionId,source=(await h.query('source.list')).find(source=>source.messageId==='orphan'),row=await h.query('router.get',{conversationId})
 await h.store.command({id:'orphan-task',kind:'task.create',args:{taskId:'retained-orphan',groupId:conversationId,conversationId,ownerActorId:'alice',request:'Retained task'}})
 await h.store.command({id:'orphan-task-paused',kind:'task.control',args:{taskId:'retained-orphan',control:'paused',expectedControlRevision:1}})
 await h.store.command({id:'accepted-before-crash',kind:'router.lookup.submit',args:{conversationId,generation:row.generation,sourceId:source.sourceId,messageVersion:source.version,operationId:'orphan-lookup',taskIds:['retained-orphan']}})
 await h.restart();await h.service.whenIdle()
 assert.equal(result.lookupResult.state,'interrupted');assert.equal(lookupCalls,0);assert.equal(h.sent.length,0)
 const requests=h.requests.length;await h.restart();await h.service.whenIdle();assert.equal(h.requests.length,requests)
})

test('lookup timeout cancels its isolated provider, returns a durable result and ignores a late response',{timeout:nativeTestTimeout(30000)},async t=>{
 const {createRouterReadonlyLookups}=await import('../src/channels/router-readonly-lookup.js')
 const entered=Promise.withResolvers(),release=Promise.withResolvers();t.after(()=>release.resolve());let fire,queryTurns=0
 const h=await residentRouterHost(t,async body=>{
  if(requestText(body).some(text=>text.includes('NIGHT_ROUTER_TASK_LOOKUP'))){queryTurns++;entered.resolve();await release.promise;return {text:JSON.stringify({summary:'Must not replace timeout',limitations:[]})}}
  if(!requestTools(body).includes('resident_router_settle'))return {text:'No work'}
  const packet=input(body);if(done(body))return {text:'Settled'}
  return call('resident_router_settle',{operationId:'settle:'+packet.events.map(event=>event.id),eventIds:packet.events.map(event=>event.id)})
 })
 await h.receive(channelMessage('timeout-source'));await h.service.whenIdle()
 const conversationId=h.host.ctx.channels.identity(channelMessage('timeout-source')).sessionId,source=(await h.query('source.list')).find(row=>row.messageId==='timeout-source'),row=await h.query('router.get',{conversationId})
 await h.store.command({id:'timeout-task',kind:'task.create',args:{taskId:'timeout-existing',groupId:conversationId,conversationId,ownerActorId:'alice',request:'Retained task'}})
 await h.store.command({id:'timeout-paused',kind:'task.control',args:{taskId:'timeout-existing',control:'paused',expectedControlRevision:1}})
 const query=(kind,args={})=>h.query(kind,args),command=(kind,args,id)=>h.store.command({kind,args,id})
 let notices=0
 const worker=createRouterReadonlyLookups({ctx:h.host.ctx,query,command,models:()=>h.config.model,schedule:()=>{notices++;return Promise.resolve()},setTimer:fn=>{fire=fn;return {unref(){}}},clearTimer:()=>{}})
 t.after(()=>worker.close())
 const receipt=await worker.submit({conversationId,generation:row.generation,sourceId:source.sourceId,messageVersion:source.version,operationId:'timeout-operation',taskIds:['timeout-existing']})
 await entered.promise;fire()
 await eventually(async()=> (await h.query('router.action',{conversationId,operationId:'timeout-operation'})).result.lookup.state==='timed-out','fixed timeout completion')
 const retry=await worker.submit({conversationId,generation:row.generation,sourceId:source.sourceId,messageVersion:source.version,operationId:'timeout-operation',taskIds:['timeout-existing']});assert.equal(retry.status,'timed-out')
 await worker.close();release.resolve()
 assert.equal(queryTurns,1);assert.equal(notices,1)
 const action=await h.query('router.action',{conversationId,operationId:'timeout-operation'});assert.equal(action.result.lookup.result,undefined);assert.equal(action.result.lookup.id,receipt.lookupId)
 assert.equal(h.sent.length,0)
})

test('all independent Router lookups start without waiting for a concurrency slot',{timeout:nativeTestTimeout(55000)},async t=>{
 const {createRouterReadonlyLookups}=await import('../src/channels/router-readonly-lookup.js')
 const started=[],released=Array.from({length:4},()=>Promise.withResolvers())
 let active=0,peak=0
 t.after(()=>{for(const gate of released)gate.resolve()})
 const h=await residentRouterHost(t,async body=>{
  if(requestText(body).some(text=>text.includes('NIGHT_ROUTER_TASK_LOOKUP'))){
   const index=started.length;started.push(index);active++;peak=Math.max(peak,active)
   assert.deepEqual(requestTools(body),[]);await released[index].promise;active--
   return {text:JSON.stringify({summary:'Current snapshot '+index,limitations:[]})}
  }
  if(!requestTools(body).includes('resident_router_settle'))return {text:'No work'}
  const packet=input(body);if(done(body))return {text:'Settled'}
  return call('resident_router_settle',{operationId:'queue-settle:'+packet.events.map(event=>event.id).join(','),eventIds:packet.events.map(event=>event.id)})
 })
 const conversationId=h.host.ctx.channels.identity(channelMessage('queue-a')).sessionId
 for(const id of ['queue-a','queue-b','queue-c','queue-d'])await h.receive(channelMessage(id));await h.service.whenIdle()
 const sources=(await h.query('source.list')).filter(s=>['queue-a','queue-b','queue-c','queue-d'].includes(s.messageId)).sort((a,b)=>a.messageId.localeCompare(b.messageId))
 const router=await h.query('router.get',{conversationId})
 await h.store.command({id:'queue-task',kind:'task.create',args:{taskId:'queue-existing',groupId:conversationId,conversationId,ownerActorId:'alice',request:'Retained task'}})
 await h.store.command({id:'queue-paused',kind:'task.control',args:{taskId:'queue-existing',control:'paused',expectedControlRevision:1}})
 const task=await h.query('task.get',{taskId:'queue-existing'}),notifications=[]
 const query=(kind,args={})=>h.query(kind,args),command=(kind,args,id)=>h.store.command({kind,args,id})
 const worker=createRouterReadonlyLookups({ctx:h.host.ctx,query,command,models:()=>h.config.model,schedule:cid=>notifications.push(cid)})
 t.after(()=>worker.close())
 const args=sources.map((source,i)=>({conversationId,generation:router.generation,sourceId:source.sourceId,messageVersion:source.version,operationId:'queue-operation-'+i,taskIds:['queue-existing']}))
 const receipts=[];for(const arg of args)receipts.push(await worker.submit(arg))
 assert.equal(receipts.length,4);assert.equal(new Set(receipts.map(r=>r.lookupId)).size,4);assert.ok(receipts.every(r=>r.readOnly&&r.status==='pending'))
 await eventually(()=>started.length===4,'four reads reached the provider before any completed')
 await worker.recover();assert.equal((await query('router.lookup.pending')).length,4);assert.equal(started.length,4)
 assert.deepEqual(await worker.submit(args[2]),receipts[2])
 assert.equal(peak,4);for(const gate of released)gate.resolve()
 await eventually(()=>notifications.length===4,'all completion events durably enqueued')
 assert.equal(started.length,4);assert.ok(notifications.every(cid=>cid===conversationId));assert.deepEqual(await query('router.lookup.pending'),[])
 for(const [index,arg] of args.entries()){
  const row=await query('router.action',{conversationId,operationId:arg.operationId})
  assert.equal(row.result.lookup.id,receipts[index].lookupId);assert.equal(row.result.lookup.sourceId,arg.sourceId)
  assert.equal(row.result.lookup.state,'completed');assert.equal(row.result.lookup.result.snapshots[0].taskId,'queue-existing')
 }
 await worker.close();assert.deepEqual(await query('task.get',{taskId:'queue-existing'}),task);assert.equal(h.sent.length,0)
})

test('parallel lookups time out independently and an unresponsive read does not hang shutdown',{timeout:nativeTestTimeout(55000)},async t=>{
 const {createRouterReadonlyLookups}=await import('../src/channels/router-readonly-lookup.js')
 const h=await residentRouterHost(t,async body=>{
  if(!requestTools(body).includes('resident_router_settle'))return {text:'No work'}
  const packet=input(body);if(done(body))return {text:'Settled'}
  return call('resident_router_settle',{operationId:'deadline-settle:'+packet.events.map(event=>event.id).join(','),eventIds:packet.events.map(event=>event.id)})
 })
 const gate=Promise.withResolvers(),lateAdmission=Promise.withResolvers(),admissionReading=Promise.withResolvers(),started=[],notifications=[],timers=[]
 t.after(()=>{gate.resolve();lateAdmission.resolve()})
 const ids=['deadline-a','deadline-b','deadline-c','deadline-d','deadline-e']
 const conversationId=h.host.ctx.channels.identity(channelMessage(ids[0])).sessionId
 for(const id of ids)await h.receive(channelMessage(id))
 await h.service.whenIdle()
 const sources=(await h.query('source.list')).filter(s=>ids.includes(s.messageId)).sort((a,b)=>a.messageId.localeCompare(b.messageId))
 const router=await h.query('router.get',{conversationId})
 const worker=createRouterReadonlyLookups({ctx:h.host.ctx,
  query:async(kind,args)=>{
   if(kind==='router.source-current'){started.push(args.sourceId);return gate.promise}
   if(kind==='router.action'&&args.operationId==='deadline-operation-4'){admissionReading.resolve();await lateAdmission.promise}
   return h.query(kind,args)
  },
  command:(kind,args,id)=>h.store.command({kind,args,id}),
  models:()=>h.config.model,schedule:cid=>notifications.push(cid),
  setTimer:fire=>{const timer={fire,cleared:false};timers.push(timer);return timer},
  clearTimer:timer=>{timer.cleared=true},
 })
 t.after(()=>worker.close())
 const args=sources.map((s,i)=>({conversationId,generation:router.generation,sourceId:s.sourceId,messageVersion:s.version,operationId:'deadline-operation-'+i}))
 for(const a of args.slice(0,4))assert.equal((await worker.submit(a)).status,'pending')
 assert.deepEqual(started,args.slice(0,4).map(a=>a.sourceId))
 assert.equal(timers.length,4)
 timers[0].fire();timers[2].fire()
 await eventually(()=>notifications.length===2,'two lookups publish independent timeouts')
 const status=a=>h.query('router.action',{conversationId,operationId:a.operationId}).then(row=>row.result.lookup.state)
 assert.deepEqual(await Promise.all(args.slice(0,4).map(status)),['timed-out','pending','timed-out','pending'])
 assert.equal(started.length,4,'timeouts do not replay already-started jobs')
 const late=worker.submit(args[4]);await admissionReading.promise
 const closing=worker.close();lateAdmission.resolve()
 assert.equal((await late).status,'pending')
 await closing
 assert.deepEqual(await Promise.all(args.map(status)),['timed-out','interrupted','timed-out','interrupted','interrupted'])
 assert.equal(timers[3].cleared,true)
 assert.equal(h.host.ctx.get('jobs').list().filter(job=>job.kind==='router-readonly-lookup').length,0)
 gate.resolve({version:1,text:'a delayed result'})
 await Promise.resolve()
 assert.equal(notifications.length,2)
})

const hash=value=>createHash('sha256').update(value).digest('hex')

async function installLegacyLookupCheckpoint(file,sessionId,packetId,legacyIdentity){
 const lines=(await readFile(file,'utf8')).trimEnd().split('\n').map(JSON.parse)
 const [header,...entries]=lines
 let previous=null, batch=[], found=0
 for(const entry of entries){
  const receipt=entry.customType==='night.audit'&&entry.data.domain==='admission'&&entry.data.kind==='enqueued'&&entry.data.payload.id===packetId
  const input=entry.customType==='night.business-input'&&entry.details.packetId===packetId
  if(receipt||input){
   const source=receipt?entry.data.payload.source:entry.details.source
   assert.notEqual(source.ledgerIdentity,legacyIdentity)
   source.ledgerIdentity=legacyIdentity
   found++
  }
  if(entry.customType==='night.commit'){
   entry.data.entriesHash=hash((previous===null?JSON.stringify(header)+'\n':'')+batch.map(row=>JSON.stringify(row)).join('\n'))
   previous=entry.id
   batch=[]
  }else batch.push(entry)
 }
 assert.equal(found,2,'the admission receipt and Pi input both carry the old identity')
 const contents=Buffer.from(lines.map(row=>JSON.stringify(row)).join('\n')+'\n')
 decodePiJournal(contents,sessionId,{requireComplete:true})
 await writeFile(file,contents)
}

for(const legacy of [false,true])test(legacy
 ? 'Router cold recovery accepts a committed old lookup packet with its progress-only identity'
 : 'Router resumes its original timed-out lookup batch without another message or repeated effects',{timeout:nativeTestTimeout(45000)},async t=>{
 const taskId='timeout-retained-task',answer='The retained task is still paused.',operationId='lookup-before-router-timeout'
 let h,source,lookupId,completedId,reads=0,timeouts=0,submits=0,replies=0
 h=await residentRouterHost(t,async body=>{
  if(system(body).includes('NIGHT_ROUTER_TASK_LOOKUP。')){reads++;return {text:JSON.stringify({summary:answer,limitations:[]})}}
  if(!requestTools(body).includes('resident_router_settle')||done(body))return {text:'Done'}
  const packet=input(body),event=packet.events.find(e=>e.source?.messageId==='timeout-question')
  if(requestText(body).some(text=>text.includes('继续处理未完成的事项'))){
   const prefix='Router 请求：'
   const result=requestText(body).flatMap(text=>text.split('\n')).filter(line=>line.startsWith(prefix))
    .flatMap(line=>JSON.parse(line.slice(prefix.length)).events).find(e=>e.kind==='router.lookup.completed')
   assert.equal(result?.id,completedId);assert.equal(result.lookupResult.lookupId,lookupId)
   if(!replies++)return call('resident_router_reply',{operationId:'reply-after-timeout',sourceId:source.sourceId,messageVersion:source.messageVersion,text:result.lookupResult.summary,replyPurpose:'task-update'})
   return call('resident_router_settle',{operationId:'settle-after-timeout',eventIds:[source.id,completedId],noTaskDispositions:[{eventId:source.id,outcome:'async-query',lookupId,sourceQuote:source.source.text,reason:'Completed the already accepted lookup'}]})
  }
  if(event){
   source=event
   if(!submits++)return call('resident_task_lookup_async',{operationId,sourceId:source.sourceId,messageVersion:source.messageVersion,taskIds:[taskId]})
   lookupId??=JSON.parse(body.messages.at(-1).content).lookupId
   assert.ok(lookupId)
   const result=await eventually(async()=> (await h.query('router.inbox',{conversationId,deliverable:true})).find(e=>e.lookupResult?.lookupId===lookupId),'lookup completes before Router timeout')
   completedId=result.id
   timeouts++;return {errorStatus:504,error:'fixture gateway timeout'}
  }
  return call('resident_router_settle',{operationId:'settle:'+packet.events[0].id,eventIds:packet.events.map(e=>e.id)})
 },{hostOptions:{hostConfig:config=>{
  config.providers.fixture.retry={enabled:true,maxRetries:1,baseDelayMs:1,provider:{maxRetries:0}}
  return config
 }}})
 const conversationId=h.host.ctx.channels.identity(channelMessage('register-timeout')).sessionId
 await h.receive(channelMessage('register-timeout'));await h.service.whenIdle()
 await h.store.command({id:'seed-timeout-task',kind:'task.create',args:{taskId,groupId:conversationId,conversationId,ownerActorId:'alice',request:'Retained task'}})
 await h.store.command({id:'pause-timeout-task',kind:'task.control',args:{taskId,control:'paused',expectedControlRevision:1}})
 await h.service.recover();await h.service.whenIdle()
 assert.deepEqual(await h.query('router.inbox',{conversationId,deliverable:true}),[])
 const before=await h.query('task.get',{taskId}),executions=await h.query('execution.list')
 await h.receive(channelMessage('timeout-question'))
 const router=await eventually(async()=>{const row=await h.query('router.get',{conversationId});return row?.timeoutContinuation&&row},'Router defers its timed-out input')
 const events=()=>h.query('router.batch-events',{conversationId,eventIds:[source.id,completedId]})
 const waiting=await events()
 assert.deepEqual(waiting.map(e=>e.state),['pending','pending']);assert.equal(waiting[0].progressOnly,undefined)
 assert.equal(timeouts,2)
 await h.service.whenIdle().catch(error=>{assert.equal(error.code,'ROUTER_BATCH_UNSETTLED')})
 const {packetId,failedEntryId}=router.timeoutContinuation
 let legacyIdentity
 if(legacy){
  const {stages,...originalSource}=waiting[0].source
  assert.equal(waiting[0].triageReply,undefined)
  // Former compact-packet identity, when the ledger flag was already present
  // at enqueue. Only the durable admission and Pi envelope encoding differs.
  legacyIdentity=hash(JSON.stringify({conversationId,generation:router.generation,events:[{...Object.fromEntries(Object.entries(waiting[0]).filter(([k])=>k!=='source'&&k!=='triageReply'&&k!=='taskEvent')),progressOnly:true,source:originalSource}]}))
  const file=join(h.host.ctx.runtimePaths.state,'sessions',piJournalFilename(router.activeSessionId))
  const dbPath=join(h.host.ctx.runtimePaths.state,'tasks.sqlite')
  await h.close();await h.host.close()
  const db=new DatabaseSync(dbPath)
  try{db.prepare("UPDATE dynamic_router_inbox SET body=json_set(body,'$.progressOnly',json('true')) WHERE id=?").run(source.id)}finally{db.close()}
  await installLegacyLookupCheckpoint(file,router.activeSessionId,packetId,legacyIdentity)
  await h.restart()
 }else{
  // Periodic service recovery, without a new inbound message.
  const recovered=await h.service.recover()
  assert.deepEqual((await events()).map(e=>e.state),['consumed','consumed'],JSON.stringify(recovered))
 }
 await h.service.whenIdle()
 const after=await h.query('router.get',{conversationId})
 const notices=(await h.query('notification.list')).filter(n=>n.payload?.sourceId===source.sourceId)
 assert.equal(notices.length,1);assert.equal(notices[0].state,'delivered');assert.ok(notices[0].receipt)
 assert.deepEqual(h.sent.map(e=>e.text),[answer]);assert.equal(reads,1)
 assert.equal(h.results.filter(row=>row.name==='resident_task_lookup_async'&&!row.result.isError).length,1)
 assert.equal(after.activeSessionId,router.activeSessionId);assert.equal(after.generation,router.generation);assert.equal(after.timeoutContinuation,undefined)
 assert.deepEqual(await h.query('task.get',{taskId}),before);assert.deepEqual(await h.query('execution.list'),executions)
 const {entries}=await h.host.ctx.sessionPersistence.readNative(after.activeSessionId,{requireComplete:true})
 assert.deepEqual((await events()).map(e=>e.state),['consumed','consumed'])
 const originalInputs=entries.filter(e=>e.customType==='night.business-input'&&e.details?.packetId===packetId)
 assert.equal(originalInputs.length,1)
 if(legacy)assert.equal(originalInputs[0].details.source.ledgerIdentity,legacyIdentity,'recovery keeps the original journal input')
 assert.equal(entries.filter(e=>e.customType==='night.router-resume-claim'&&e.details?.failedEntryId===failedEntryId).length,1)
})

test('Router does not substitute a similar local task for a pasted answer from another conversation',{timeout:nativeTestTimeout(30000)},async t=>{
 const external='值班表核对因超时中断。还缺每个仓库的值班人。'
 let h,searched=false,asked=false
 h=await residentRouterHost(t,body=>{
  assert.doesNotMatch(system(body),/NIGHT_ROUTER_TASK_LOOKUP(?:_SELECT|。)/)
  if(!requestTools(body).includes('resident_router_settle')||done(body))return {text:'Done'}
  const packet=input(body),event=packet.events[0]
  if(event.source?.messageId==='copied-answer'){
   if(!searched){searched=true;return call('resident_task_lookup_context',{kind:'search',keywords:['值班表']})}
   if(!asked){
    assert.deepEqual(h.results.findLast(row=>row.name==='resident_task_lookup_context').result.value.tasks,[])
    asked=true
    return call('resident_router_reply',{sourceId:event.sourceId,messageVersion:event.messageVersion,operationId:'ask-target',text:'能发一下原任务链接吗？'})
   }
   return call('resident_router_settle',{eventIds:[event.id],operationId:'settle-clarified',noTaskDispositions:[{eventId:event.id,outcome:'handled-inline',sourceQuote:event.source.text,reason:'Requested the missing reference'}]})
  }
  return call('resident_router_settle',{operationId:'settle:'+event.id,eventIds:packet.events.map(e=>e.id)})
 })
 const foreign=channelMessage('foreign-notice',{conversationId:'other-room',text:external}),local=channelMessage('register-local')
 const foreignId=h.host.ctx.channels.identity(foreign).sessionId,localId=h.host.ctx.channels.identity(local).sessionId
 for(const [taskId,groupId,title] of [['foreign-roster',foreignId,'值班表核对'],['local-gateway',localId,'排查网关请求超时']]){
  await h.store.command({id:'seed:'+taskId,kind:'task.create',args:{taskId,groupId,conversationId:groupId,ownerActorId:'alice',title,request:title}})
  await h.store.command({id:'pause:'+taskId,kind:'task.control',args:{taskId,control:'paused',expectedControlRevision:1}})
 }
 await h.receive(foreign);await h.receive(local);await h.service.whenIdle()
 await h.receive(channelMessage('copied-answer',{text:`“${external}”这条消息对应的超时也是模型超时吗？`}))
 await eventually(()=>h.sent.length===1,'Router asks for the original task')
 await h.service.whenIdle()
 assert.match(h.sent[0].text,/原任务链接/)
 assert.equal(h.results.some(row=>row.name==='resident_task_lookup_async'),false)
})

test('Router reuses a verified A03 receipt and can page a search for a different explicit target',{timeout:nativeTestTimeout(45000)},async t=>{
 const a='old-a03',b='named-b07',seed=channelMessage('register-a03'),seen=[],received=[],steps=new Map()
 let h
 h=await residentRouterHost(t,body=>{
  const sys=system(body)
  assert.doesNotMatch(sys,/NIGHT_ROUTER_TASK_LOOKUP_SELECT/)
  if(sys.includes('NIGHT_ROUTER_TASK_LOOKUP。')){
   const taskIds=JSON.parse(body.messages.at(-1).content).tasks.map(task=>task.taskId)
   seen.push(...taskIds)
   return {text:'{"summary":"Read the selected fixture task.","limitations":[]}'}
  }
  if(!requestTools(body).includes('resident_router_settle')||done(body))return {text:'Done'}
  const packet=input(body),e=packet.events.find(e=>['lookup-a03-first','lookup-a03-follow-up','lookup-b07'].includes(e.source?.messageId))??packet.events[0],id=e.source?.messageId
  if(e.lookupResult)received.push(e.lookupResult)
  const settle=(extra={})=>call('resident_router_settle',{eventIds:packet.events.map(x=>x.id),operationId:'settle:'+e.id,...extra})
  if(!['lookup-a03-first','lookup-a03-follow-up','lookup-b07'].includes(id))return settle()
  const step=steps.get(id)??0;steps.set(id,step+1)
  const lookup=taskId=>call('resident_task_lookup_async',{operationId:'lookup:'+id,sourceId:e.sourceId,messageVersion:e.messageVersion,taskIds:[taskId]})
  if(id==='lookup-a03-first'&&step===0)return lookup(a)
  if(id==='lookup-a03-follow-up'&&step===0)return call('resident_task_lookup_context',{kind:'history'})
  if(id==='lookup-a03-follow-up'&&step===1){
   const history=h.results.findLast(row=>row.name==='resident_task_lookup_context').result.value
   assert.deepEqual(history.receipts[0].tasks,[{taskId:a,title:'工作区 Excel 清单 A03 PRD'}])
   return lookup(a)
  }
  if(id==='lookup-b07'&&step===0)return call('resident_task_lookup_context',{kind:'history'})
  if(id==='lookup-b07'&&step===1){
   assert.equal(h.results.findLast(row=>row.name==='resident_task_lookup_context').result.value.receipts[0].tasks[0].taskId,a)
   return call('resident_task_lookup_context',{kind:'search',keywords:['B07'],limit:10})
  }
  if(id==='lookup-b07'&&step===2){
   const result=h.results.findLast(row=>row.name==='resident_task_lookup_context').result.value
   assert.equal(result.hasMore,true);assert.ok(result.tasks.every(task=>task.taskId!==b))
   return call('resident_task_lookup_context',{kind:'search',keywords:['B07'],limit:20,offset:result.nextOffset})
  }
  if(id==='lookup-b07'&&step===3){
   const result=h.results.findLast(row=>row.name==='resident_task_lookup_context').result.value
   assert.ok(result.tasks.some(task=>task.taskId===b))
   return lookup(b)
  }
  const receipt=h.results.findLast(row=>row.name==='resident_task_lookup_async')
  assert.equal(receipt.result.isError,false)
  return settle({noTaskDispositions:[{eventId:e.id,outcome:'async-query',lookupId:receipt.result.value.lookupId,sourceQuote:e.source.text,reason:'Read the task identified by Router'}]})
 })
 const room=h.host.ctx.channels.identity(seed).sessionId
 await h.receive(seed);await h.service.whenIdle()
 const add=async(taskId,title)=>{
  await h.store.command({id:'seed:'+taskId,kind:'task.create',args:{taskId,groupId:room,conversationId:room,ownerActorId:'alice',title,request:title}})
  await h.store.command({id:'pause:'+taskId,kind:'task.control',args:{taskId,control:'paused',expectedControlRevision:1}})
 }
 await add(a,'工作区 Excel 清单 A03 PRD')
 await add(b,'明确的新事项 B07')
 for(let i=0;i<20;i++)await add('recent-'+i,'近期核对 A03 和 B07 的其他任务 '+i)
 await h.service.recover();await h.service.whenIdle()
 for(const [id,text] of [['lookup-a03-first','A03 工作区 Excel 清单的进度？'],['lookup-a03-follow-up','A03 PRD 附件拿到了吗？'],['lookup-b07','改问 B07 明确的新事项，做到哪了？']]){
  const before=received.length
  await h.receive(channelMessage(id,{text}))
  try{await eventually(()=>received.length>before,'lookup result '+id)}catch(error){t.diagnostic(JSON.stringify({seen,received,steps:[...steps],tools:h.results.slice(-12),events:(await h.query('router.inbox',{conversationId:room})).map(e=>[e.kind,e.state,e.lookupResult?.state,e.sharedHold?.reason])}));throw error}
  await h.service.whenIdle()
 }
 assert.deepEqual(seen,[a,a,b])
 assert.ok(received.every(row=>row.state==='completed'))
})

test('closing lookup service ignores a rejected submit but reports a late accepted result write failure',async t=>{
 const {Context}=await import('@deepseek-ai/cordis')
 const {default:NativeJobs}=await import('../src/native-jobs.js')
 const {createRouterReadonlyLookups}=await import('../src/channels/router-readonly-lookup.js')
 for(const accepted of [false,true]){
  const ctx=new Context();ctx.logger={warn(){}};new NativeJobs(ctx)
  t.after(()=>ctx.fiber.dispose())
  const gate=Promise.withResolvers(),failure=Object.assign(new Error('fixture'),{code:accepted?'FIXTURE_LOOKUP_WRITE_FAILED':'ROUTER_LOOKUP_SOURCE_ALREADY_SUBMITTED'})
  const work=createRouterReadonlyLookups({ctx,command:async(kind,args)=>{
   if(kind==='router.lookup.submit'){await gate.promise;if(!accepted)throw failure;return}
   assert.equal(kind,'router.lookup.complete');assert.equal(args.status,'interrupted')
   throw failure
  },query:async kind=>{
   assert.equal(kind,'router.action')
   return {result:{lookup:{id:'late-lookup',conversationId:'room',state:'pending',deadlineAt:new Date(Date.now()+30000).toISOString()}}}
  },schedule:()=>assert.fail('closing cannot wake Router')})
  const submitted=work.submit({conversationId:'room',operationId:'before-close'})
  const closing=work.close()
  const submitRejected=assert.rejects(submitted,error=>error===failure)
  const drained=accepted?assert.rejects(closing,error=>error.message==='ROUTER_LOOKUP_DRAIN_FAILED'&&error.errors[0]===failure):closing
  gate.resolve()
  await Promise.all([submitRejected,drained])
  assert.deepEqual(ctx.jobs.list(),[])
 }
})

test('cancelling a live lookup writes its result and immediately wakes only the original Router',{timeout:nativeTestTimeout(30000)},async t=>{
 const {createRouterReadonlyLookups}=await import('../src/channels/router-readonly-lookup.js')
 const h=await residentRouterHost(t,body=>{
  if(!requestTools(body).includes('resident_router_settle')||done(body))return {text:'Done'}
  const packet=input(body)
  return call('resident_router_settle',{operationId:'settle:'+packet.events[0].id,eventIds:packet.events.map(event=>event.id)})
 })
 const message=channelMessage('cancel-live-lookup'),conversationId=h.host.ctx.channels.identity(message).sessionId
 await h.receive(message);await h.service.whenIdle()
 const source=(await h.query('source.list')).find(s=>s.messageId===message.messageId)
 const router=await h.query('router.get',{conversationId}),gate=Promise.withResolvers(),wakes=[]
 const jobs=h.host.ctx.get('jobs')
 const worker=createRouterReadonlyLookups({ctx:h.host.ctx,query:(kind,args)=>kind==='router.source-current'?gate.promise:h.query(kind,args),
  command:(kind,args,id)=>h.store.command({kind,args,id}),schedule:id=>wakes.push(id)})
 t.after(async()=>{gate.resolve({version:source.version,text:source.text});await worker.close()})
 const receipt=await worker.submit({conversationId,generation:router.generation,sourceId:source.sourceId,messageVersion:source.version,operationId:'cancel-live'})
 const [job]=jobs.list().filter(job=>job.kind==='router-readonly-lookup')
 assert.equal(jobs.kill(job.id,undefined,'fixture live cancellation'),'requested')
 const event=await eventually(async()=>(await h.query('router.inbox',{conversationId})).find(e=>e.lookupResult?.lookupId===receipt.lookupId),'cancelled lookup enters original inbox')
 assert.equal(event.lookupResult.sourceId,source.sourceId)
 assert.equal(event.lookupResult.messageVersion,source.version)
 assert.equal(event.lookupResult.state,'timed-out')
 await eventually(()=>wakes.length===1,'live cancellation wakes Router without waiting for polling')
 assert.deepEqual(wakes,[conversationId])
 gate.resolve({version:source.version,text:source.text})
 await worker.close()
 assert.equal((await h.query('router.inbox',{conversationId})).filter(e=>e.lookupResult?.lookupId===receipt.lookupId).length,1)
 assert.equal(wakes.length,1)
})

test('date-based arrangement question without a task reference uses the durable readonly lookup',{timeout:nativeTestTimeout(45000)},async t=>{
 const completions=new Map(),replied=new Set();let workers=0
 const timezone='Asia/Shanghai',localDay=new Intl.DateTimeFormat('en-CA',{timeZone:timezone,dateStyle:'short'}).format(new Date())
 const h=await residentRouterHost(t,body=>{
  if(system(body).includes('NIGHT_ROUTER_ARRANGEMENT_LOOKUP')){
   workers++
   const facts=JSON.parse(requestText(body).at(-1))
   assert.deepEqual(requestTools(body),[])
   assert.deepEqual(facts.range,{day:localDay,through:localDay,timezone})
   assert.deepEqual(facts.records.map(row=>row.title),facts.question.includes('归档核对')||facts.question.includes('还有巡检')?['客户巡检安排','另一个任务']:['客户巡检安排'])
   assert.equal(facts.records[0].kind,'created')
   return {text:JSON.stringify({matches:facts.question.includes('巡检')?[1]:[],uncertain:false})}
  }
  if(!requestTools(body).includes('resident_router_settle'))return {text:'No work'}
  const packet=input(body);if(done(body))return {text:'Settled'}
  const result=packet.events.find(event=>event.kind==='router.lookup.completed')?.lookupResult
  if(result&&!replied.has(result.sourceId)){
   completions.set(result.sourceId,result);replied.add(result.sourceId)
   return call('resident_router_reply',{operationId:'arrangement-answer:'+result.sourceId,sourceId:result.sourceId,messageVersion:result.messageVersion,text:result.summary,replyPurpose:'task-update'})
  }
  const event=packet.events.find(event=>['today-matching','today-no-match','today-partial','empty-day','today-restricted'].includes(event.source?.messageId))
  if(event){
   const last=body.messages.at(-1)
   if(last.role==='tool'){
    const {lookupId}=JSON.parse(last.content)
    return call('resident_router_settle',{operationId:'arrangement-settle:'+event.sourceId,eventIds:packet.events.map(row=>row.id),noTaskDispositions:[{eventId:event.id,outcome:'async-query',lookupId,sourceQuote:event.source.text,reason:'Read arrangement records without task dispatch.'}]})
   }
   assert.match(system(body),/按日期|日期范围/)
   return call('resident_task_lookup_async',{operationId:'arrangement:'+event.sourceId,sourceId:event.sourceId,messageVersion:event.messageVersion,arrangement:{day:event.source.messageId==='empty-day'?'2020-01-01':'today'}})
  }
  return call('resident_router_settle',{operationId:'settle-date:'+packet.events.map(event=>event.id).join(','),eventIds:packet.events.map(event=>event.id),noTaskDispositions:packet.events.filter(event=>event.source).map(event=>({eventId:event.id,outcome:'context-only',sourceQuote:event.source.text,reason:'Setup message not requesting work.'}))})
 },{config:{timezone},strictModelDecisions:true})

 await h.receive(channelMessage('register-date'));await h.service.whenIdle()
 const conversationId=h.host.ctx.channels.identity(channelMessage('register-date')).sessionId
 for(const [taskId,groupId,title] of [['arranged-task',conversationId,'客户巡检安排'],['other-room','private-room','PRIVATE_OTHER_ROOM']]){
  await h.store.command({id:'seed-'+taskId,kind:'task.create',args:{taskId,groupId,ownerActorId:'alice',request:title}})
  await h.store.command({id:'pause-'+taskId,kind:'task.control',args:{taskId,control:'paused',expectedControlRevision:1}})
 }
 await h.service.whenIdle()
 const tasks=await h.query('task.list'),executions=await h.query('execution.list')
 await h.receive(channelMessage('today-matching',{text:'今天有没有安排过巡检？'}))
 await eventually(()=>h.sent.length===1,'matching arrangement response')
 await h.receive(channelMessage('today-no-match',{text:'今天有没有安排过费用汇总？'}))
 await eventually(()=>h.sent.length===2,'nonmatching arrangement response')
 await h.service.whenIdle()
 assert.deepEqual(await h.query('task.list'),tasks);assert.deepEqual(await h.query('execution.list'),executions)
 await h.store.command({id:'seed-clipped',kind:'task.create',args:{taskId:'clipped',groupId:conversationId,ownerActorId:'alice',title:'另一个任务',request:'不完整的目标。'.repeat(100)}})
 await h.store.command({id:'pause-clipped',kind:'task.control',args:{taskId:'clipped',control:'paused',expectedControlRevision:1}})
 await h.service.whenIdle()
 const moreTasks=await h.query('task.list'),moreExecutions=await h.query('execution.list')
 await h.receive(channelMessage('today-partial',{text:'今天有没有安排过归档核对？'}))
 await eventually(()=>h.sent.length===3,'partial arrangement response')
 await h.receive(channelMessage('empty-day',{text:'2020年1月1日有没有安排过任务？'}))
 await eventually(()=>h.sent.length===4,'empty date response')
 await h.service.whenIdle()
 assert.deepEqual(await h.query('task.list'),moreTasks);assert.deepEqual(await h.query('execution.list'),moreExecutions)
 await h.store.command({id:'seed-restricted',kind:'task.create',args:{taskId:'restricted',groupId:conversationId,ownerActorId:'alice',title:'不应披露的任务',request:'x'.repeat(233)+' sk-'+'X'.repeat(24)}})
 await h.store.command({id:'pause-restricted',kind:'task.control',args:{taskId:'restricted',control:'paused',expectedControlRevision:1}})
 await h.service.whenIdle()
 const restrictedTasks=await h.query('task.list'),restrictedExecutions=await h.query('execution.list')
 await h.receive(channelMessage('today-restricted',{text:'今天还有巡检安排吗？'}))
 await eventually(()=>h.sent.length===5,'safe records still match when one arrangement is excluded')
 await h.service.whenIdle()
 assert.equal(workers,4,'a date with no records is answered from the store without a model call')
 assert.deepEqual(await h.query('task.list'),restrictedTasks);assert.deepEqual(await h.query('execution.list'),restrictedExecutions)
 const results=[...completions.values()]
 assert.deepEqual(results.map(result=>result.state),['completed','completed','completed','completed','completed'])
 assert.match(results[0].summary,/查到1条.*客户巡检安排/)
 assert.match(results[1].summary,/没有查到匹配/)
 assert.match(results[2].summary,/已查记录没有明确匹配，不能确认没有安排/)
 assert.match(results[2].limitations[0],/缺少完整/)
 assert.match(results[3].summary,/2020-01-01.*本渠道没有记录到任务安排/)
 assert.match(results[4].summary,/查到1条.*客户巡检安排/)
 assert.match(results[4].limitations.join(' '),/含敏感信息/)
 assert.deepEqual([results[0],results[1],results[3]].map(result=>result.limitations),[[],[],[]])
})

test('single oversized self-check can review ledger first then paginate committed evidence',{timeout:nativeTestTimeout(30000)},async t=>{
 const {createRouterReadonlyLookups}=await import('../src/channels/router-readonly-lookup.js')
 const sent=[],results=new Map(),lookupRows=new Map()
 const taskId='one-rich-task',sessionId='rich-journal'
 const binding={taskId,sessionId,requirementRevision:1,controlRevision:1,leaseEpoch:1}
 const task={...binding,conversationId:'room',groupId:'room',title:'核查输出',status:'completed',
  objective:'核'.repeat(512),lastDecision:{summary:'查'.repeat(512)},completion:{summary:'结'.repeat(512)}}
 const source={id:'start',type:'custom_message',customType:'night.business-input',details:{source:{kind:'task-input',taskSession:binding}}}
 const tail=Array.from({length:2},(_,i)=>({id:'output-'+i,type:'message',message:{role:'toolResult',content:[{type:'text',text:i===1?'1'+String.fromCharCode(0).repeat(1198)+'🙂验收未通过':'0'+String.fromCharCode(0).repeat(1199)}]}}))
 let historyReads=0,unavailableReason,modelErrors=[]
 const persistence={stat:async()=>unavailableReason!=='missing-journal',readNative:async()=>{
  historyReads++
  if(unavailableReason==='uncommitted-tail')throw Object.assign(Error('fixture journal is still committing'),{code:'PI_SESSION_UNCOMMITTED_TAIL'})
  return {audit:[{domain:'task',kind:'identity',payload:{taskId,sessionId}}],entries:unavailableReason==='missing-current-run'?tail:[source,...tail],context:{projection:{entries:tail.map(sourceEntry=>({sourceEntry,messages:[sourceEntry.message]}))}}}
 }}
 const h=await residentRouterHost(t,body=>{
  if(!system(body).includes('NIGHT_ROUTER_SELF_CHECK_REVIEW'))return {text:'No work'}
  const input=JSON.parse(body.messages.findLast(row=>row.role==='user').content)
  sent.push({mode:input.evidenceMode,progress:input.tasks[0].progress})
  if(modelErrors.length)return {errorStatus:modelErrors.shift(),error:'fixture summary gateway error'}
  return {text:'{"summary":"Reviewed the bounded fixture input.","limitations":[]}'}
 })
 const base=h.host.ctx
 const worker=createRouterReadonlyLookups({ctx:{nativePiProvider:base.nativePiProvider,logger:base.logger,get:name=>name==='sessionPersistence'?persistence:base.get(name)},
  models:()=>h.config.model,schedule:()=>{},
  query:async(kind,args)=>kind==='task.get'?task:{result:lookupRows.get(args.operationId)},
  command:async(kind,args)=>{
   if(kind==='router.lookup.complete')results.set(args.lookupId,args)
   return {result:{}}
  }})
 t.after(()=>worker.close())
 async function submit(id,extra){
  lookupRows.set(id,{lookup:{id,conversationId:'room',state:'pending',selfCheckEventId:'fixture-'+id,taskIds:[taskId],
   createdAt:new Date().toISOString(),deadlineAt:new Date(Date.now()+3600000).toISOString(),...extra}})
  const receipt=await worker.submit({operationId:id,conversationId:'room'})
  assert.deepEqual(receipt.acceptedTaskIds,[taskId])
  return eventually(()=>results.get(id),'self-check result '+id)
 }
 const oversized=await submit('full')
 assert.equal(oversized.selfCheckDiagnostics.code,'ROUTER_SELF_CHECK_INPUT_TOO_LARGE')
 assert.equal(sent.length,0)
 const summary=await submit('summary',{mode:'summary'})
 assert.equal(summary.status,'completed')
 assert.equal(historyReads,1,'the summary does not read execution history')
 assert.deepEqual(sent[0],{mode:'summary',progress:{coverage:'ledger-only',activities:[]}})
 const page=await submit('page-1',{mode:'evidence-page'})
 assert.deepEqual(JSON.parse(page.nextCursor),['output-1',1199])
 for(const reason of ['uncommitted-tail','missing-journal','missing-current-run']){
  unavailableReason=reason
  const unavailable=await submit('page-'+reason,{mode:'evidence-page',cursor:page.nextCursor})
  assert.equal(unavailable.status,'failed',reason)
  assert.equal(unavailable.selfCheckDiagnostics.code,'ROUTER_SELF_CHECK_EVIDENCE_UNAVAILABLE',reason)
  assert.equal(Object.hasOwn(unavailable,'nextCursor'),false,reason)
 }
 assert.equal(sent.length,2,'unavailable evidence cannot reach the model as an empty page')
 unavailableReason=undefined
 const resumed=await submit('page-retry',{mode:'evidence-page',cursor:page.nextCursor})
 assert.equal(resumed.nextCursor,'output-1')
 assert.equal(sent[2].progress.activities[0].textPreview,'🙂验收未通过')
 assert.equal(sent[2].progress.activities[0].textOffset,1199)
 assert.equal(sent[2].progress.activities[0].entryId,'output-1')
 const last=await submit('page-2',{mode:'evidence-page',cursor:resumed.nextCursor})
 assert.equal(last.nextCursor,null)
 assert.deepEqual(sent.slice(1).map(row=>[row.mode,row.progress.activities.length,row.progress.activities[0].entryId]),
  [['evidence-page',1,'output-1'],['evidence-page',1,'output-1'],['evidence-page',1,'output-0']])
 lookupRows.set('overlap',{status:'overlapping',acceptedTaskIds:[],overlappingTaskIds:[taskId]})
 assert.deepEqual(await worker.submit({operationId:'overlap',conversationId:'room'}),
  {status:'overlapping',acceptedTaskIds:[],overlappingTaskIds:[taskId],readOnly:true})
 assert.equal(sent.length,4)
 const readsBeforeRetry=historyReads
 modelErrors=[504]
 const retried=await submit('summary-timeout-once',{mode:'evidence-page',cursor:page.nextCursor})
 assert.equal(retried.status,'completed')
 assert.equal(retried.nextCursor,resumed.nextCursor)
 assert.deepEqual(sent[4],sent[5],'both summary attempts receive the same page and offset')
 assert.equal(historyReads,readsBeforeRetry+1,'a retry never reads the evidence again')
 modelErrors=[504,504]
 const persistent=await submit('summary-timeout-twice',{mode:'evidence-page',cursor:page.nextCursor})
 assert.equal(persistent.status,'failed')
 assert.equal(persistent.selfCheckDiagnostics.stage,'summary')
 assert.equal(persistent.selfCheckDiagnostics.code,'TIMEOUT')
 assert.equal(sent.length,8,'the same job retries at most once')
 assert.equal(historyReads,readsBeforeRetry+2)
 modelErrors=[403]
 const denied=await submit('summary-permission-failure',{mode:'evidence-page',cursor:page.nextCursor})
 assert.equal(denied.status,'failed')
 assert.equal(sent.length,9,'non-timeout errors are not retried')
 await worker.close()
})

for(const refused of [false,true])test(refused?'multipage ordinary lookup drops earlier summaries and history after a later refusal':'one ordinary lookup covers all requested task IDs across bounded model pages and persists a 600 second deadline',{timeout:nativeTestTimeout(45000)},async t=>{
 const taskIds=Array.from({length:refused?80:34},(_,i)=>'progress-page-'+i),seen=[],pageSizes=[]
 let accepted=false,completion,lookupId
 const h=await residentRouterHost(t,body=>{
  if(system(body).includes('NIGHT_ROUTER_TASK_LOOKUP。')){
   const text=body.messages.findLast(row=>row.role==='user').content
   const {tasks}=JSON.parse(text)
   assert.ok(tasks?.length);assert.ok(Buffer.byteLength(text)<=16*1024)
   pageSizes.push(tasks.length);seen.push(...tasks.map(task=>task.taskId))
   if(refused){
    if(pageSizes.length===1)return {text:'Synthetic invalid first response'}
    if(pageSizes.length===2)return {text:JSON.stringify({summary:'EARLIER_PAGE_RESULT_MUST_NOT_LEAK',limitations:[]})}
    return {errorStatus:400,error:'400 litellm.ContentPolicyViolationError: synthetic later page refusal'}
   }
   return {text:JSON.stringify({summary:'This page contains '+tasks.length+' retained tasks.',limitations:[]})}
  }
  if(!requestTools(body).includes('resident_router_settle')||done(body))return {text:'Done.'}
  const packet=input(body),source=packet.events.find(e=>e.source)
  const result=packet.events.find(e=>e.kind==='router.lookup.completed')?.lookupResult
  if(result)completion=result
  const settle=extra=>call('resident_router_settle',{operationId:'settle:'+packet.events[0].id,eventIds:packet.events.map(e=>e.id),...extra})
  if(source?.source.messageId!=='query-many')return settle()
  if(!accepted){
   accepted=true
   return call('resident_task_lookup_async',{operationId:'lookup-many',sourceId:source.sourceId,messageVersion:source.messageVersion,taskIds})
  }
  lookupId=JSON.parse(body.messages.at(-1).content).lookupId
  return settle({noTaskDispositions:[{eventId:source.id,outcome:'async-query',lookupId,sourceQuote:source.source.text,reason:'All task IDs accepted in one lookup.'}]})
 })
 assert.equal(h.host.ctx.get('officialAgentFactory').parallelReadLimit,10)
 await h.receive(channelMessage('register-many'));await h.service.whenIdle()
 const conversationId=h.host.ctx.channels.identity(channelMessage('register-many')).sessionId
 for(const taskId of taskIds){
  await h.store.command({id:'create:'+taskId,kind:'task.create',args:{taskId,groupId:conversationId,conversationId,ownerActorId:'alice',title:'保留任务'.repeat(49),request:'Retained fixture'}})
  await h.store.command({id:'pause:'+taskId,kind:'task.control',args:{taskId,control:'paused',expectedControlRevision:1}})
 }
 await h.receive(channelMessage('query-many',{text:'Please read all 34 task states.'}))
 await eventually(()=>completion,'all progress pages finish')
 await h.service.whenIdle()
 assert.equal(completion.state,'completed')
 assert.equal(completion.lookupId,lookupId)
 if(refused){
  assert.equal(pageSizes.length,3)
  assert.doesNotMatch(JSON.stringify(completion),/EARLIER_PAGE_RESULT_MUST_NOT_LEAK/)
  assert.match(completion.summary,/未能核实执行详情/)
  for(const key of ['recordedWork','history','olderEvidenceTaskIds','linkEvidence','nextCursor'])assert.equal(Object.hasOwn(completion,key),false)
 }else{
  assert.deepEqual(seen,taskIds)
  assert.ok(pageSizes.length>1)
  assert.match(completion.limitations.join(' '),/全部 34 个任务/)
 }
 const {residentOperationId}=await import('../src/channels/resident-router-business.js')
 const receipt=await h.query('router.action',{conversationId,operationId:residentOperationId(conversationId,'lookup-many')})
 const lookup=receipt.result.lookup
 if(refused)assert.deepEqual(lookup.diagnostics,[{stage:'summary',code:'POLICY_REFUSAL'}])
 assert.equal(Date.parse(lookup.deadlineAt)-Date.parse(lookup.createdAt),600_000)
 assert.deepEqual(lookup.result.snapshots.map(snapshot=>snapshot.taskId),taskIds)
 assert.equal((await h.query('execution.list')).length,0)
})

for(const refused of [true,false])test(refused?'focused refused lookup cannot publish a history cursor or accept follow-on paging':'focused same-version archived task denies old callback paging',async t=>{
 const h=await residentRouterHost(t,()=>({text:'Fixture source only'}),{config:{globalRouter:true}})
 const message=channelMessage('focused-policy-source')
 await h.receive(message);await h.service.whenIdle()
 const conversationId=h.host.ctx.channels.identity(message).sessionId
 const source=(await h.query('source.list')).find(row=>row.messageId===message.messageId)
 const scope={conversationId,generation:(await h.query('router.get',{conversationId})).generation},taskId='focused-policy-task'
 const command=(kind,args,id=kind)=>h.store.command({kind,args,id:'focused-policy:'+id})
 await command('task.create',{taskId,groupId:conversationId,conversationId,sourceRefs:[source.sourceId],ownerActorId:source.actorId,request:'Retained fixture'})
 const args={...scope,sourceId:source.sourceId,messageVersion:source.version,taskIds:[taskId]}
 const {result:{lookup}}=await command('router.lookup.submit',{...args,operationId:'focus',lookupFocus:'Check a prior recorded observation.'})
 const task=await h.query('task.get',{taskId})
 const snapshot={taskId,requirementRevision:task.requirementRevision,controlRevision:task.controlRevision,contextRevision:task.contextRevision??0,
  runSequence:task.runSequence??0,status:task.status,leaseEpoch:task.leaseEpoch??0}
 const {result:{event}}=await command('router.lookup.complete',{...scope,lookupId:lookup.id,status:'completed',
  summary:'Legacy summary cannot be disclosed',limitations:['Legacy detail'],snapshots:[snapshot],...refused?{diagnostics:[{stage:'summary',code:'POLICY_REFUSAL'}]}:{},
  history:[{taskId,nextCursor:'older-private-entry'}],linkEvidence:[{taskId,entryId:'hidden',toolName:'read',url:'https://example.invalid/fixture'}]})
 if(refused){
  assert.equal(event.lookupResult.summary,'本次未能核实执行详情。')
  for(const key of ['history','recordedWork','linkEvidence','olderEvidenceTaskIds','nextCursor'])assert.equal(Object.hasOwn(event.lookupResult,key),false)
 }else{
  assert.equal(event.lookupResult.history[0].nextCursor,'older-private-entry')
  const db=new DatabaseSync(join(h.host.ctx.runtimePaths.state,'tasks.sqlite'))
  try{db.prepare("UPDATE dynamic_tasks SET body=json_set(body,'$.archiveRestoreHold',json('true')) WHERE id=?").run(taskId)}
  finally{db.close()}
  const held=await h.query('task.get',{taskId})
  assert.equal(held.requirementRevision,snapshot.requirementRevision)
  assert.equal(held.controlRevision,snapshot.controlRevision)
  assert.equal(held.runSequence,snapshot.runSequence)
  const [projected]=await h.query('router.batch-events',{conversationId,eventIds:[event.id]})
  assert.equal(projected.lookupResult.state,'stale')
 }
 await assert.rejects(command('router.lookup.submit',{...args,operationId:'page',historyEventId:event.id},'page'),/ROUTER_LOOKUP_HISTORY_SCOPE/)
})

for(const scenario of ['recent','earlier status without evidence','earlier investigation handoff','earlier environment receipt verification','long receipt status without evidence'])test('Router corrects an unquoted historical question without replay: '+scenario,{timeout:nativeTestTimeout(45000)},async t=>{
 const releaseFact=scenario==='earlier environment receipt verification',investigate=releaseFact||scenario==='earlier investigation handoff',previous=scenario.startsWith('earlier'),long=scenario.startsWith('long'),insufficient=previous||long
 const taskId='prior-synthetic-report', original='之前是怎么从测试环境查到正式环境的报表的？',
  correction=releaseFact?'这项是不是已经提测 UAT2 了？':investigate?'我问的是从测试环境查正式环境。请继续查原任务留存的报表证据，不重跑。':'我问的是从测试环境查正式环境',
  focus=original+' '+correction+'；查对应的已记录调用与结果。',
  known='当时从测试环境发起，查的是正式环境的报表。',unknown='已核对最近记录，仍不能确认当时的查询目标。',
  handoff='沿用原任务，只读核对本工作区留存的报表证据和对应调用。不重跑，不写业务数据。'
 let h,workRuns=0,lookupResult,filler=0,lookupPages=0,priorTask,readOriginal,workHandoffAccepted=false
 const steps=new Map()
 h=await residentRouterHost(t,body=>{
  const tools=requestTools(body),last=body.messages.findLast(row=>row.role==='assistant')?.tool_calls?.at(-1)?.function?.name
  if(system(body).includes('NIGHT_ROUTER_TASK_LOOKUP。')){
   assert.deepEqual(tools,[])
   const data=JSON.parse(body.messages.at(-1).content)
   assert.equal(data.lookupFocus,focus)
   assert.deepEqual(data.tasks.map(task=>task.taskId),[taskId])
   const activities=data.tasks[0].progress.activities
   lookupPages++
   if(releaseFact)return {text:JSON.stringify({summary:unknown,limitations:['记录没有 UAT2 当前候选的部署回执。']})}
   const output=activities.find(row=>row.kind==='toolResult'&&row.toolName==='bash'&&row.textPreview.includes('report-fixture'))
   if(!output){
    assert.equal(insufficient,true)
    return {text:JSON.stringify({summary:unknown,limitations:[]})}
   }
   assert.match(output.textPreview,/source=test target=production result=report-fixture/)
   assert.equal(output.run.requirementRevision,1)
   assert.equal(insufficient,false)
   return {text:JSON.stringify({summary:known,limitations:[]})}
  }
  if(tools.includes('task_result')){
   if(body.messages.at(-1)?.role==='tool'&&last==='task_result')return {text:'Done'}
   const current=requestText(body).map(text=>{try{return JSON.parse(text)}catch{return null}}).findLast(row=>row?.task?.taskId===taskId)?.task
   if(investigate&&current?.requirementRevision===3){
    if(last!=='read'){
     assert.ok(requestText(body).some(text=>text.includes(handoff)))
     workRuns++;return call('read',{path:'retained-report-fixture.txt'})
    }
    readOriginal=h.results.findLast(row=>row.name==='read')?.result
    assert.equal(readOriginal?.isError,false)
    assert.match(JSON.stringify(readOriginal),/recorded-report-proof/)
    return call('task_result',{decision:{action:'complete',summary:known,evidence:['recorded-report-proof'],limitations:[]}})
   }
   if(previous&&current?.requirementRevision===2){
    if(filler===0)workRuns++
    if(filler++<4)return call('bash',{description:'输出另一次合成样本',command:"printf '%s\\n' 'unrelated-next-round'"})
    return call('task_result',{decision:{action:'complete',summary:'后来完成了另一笔记录。',evidence:[],limitations:[]}})
   }
   if(last==='bash')return call('task_result',{decision:{action:'complete',summary:'已记录报表结果。',evidence:[],limitations:[]}})
   workRuns++
   if(investigate)return call('bash',{description:'保存合成报表证据并记录回执',command:"printf '%s\\n' 'recorded-report-proof' > retained-report-fixture.txt; printf '%s\\n' 'source=test target=production result=report-fixture'"})
   return call('bash',{description:'输出合成回执',command:`printf '%s\\n' '${long?'x'.repeat(1100)+' ':''}source=test target=production result=report-fixture'`})
  }
  if(!tools.includes('resident_router_settle')||done(body))return {text:'Done'}
  const packet=input(body),e=packet.events[0],id=e.source?.messageId
  const settle=(extra={})=>call('resident_router_settle',{operationId:'settle:'+e.id,eventIds:[e.id],...extra})
  if(e.lookupResult){
   if(releaseFact)assert.ok([system(body),...requestText(body)].some(text=>text.includes('拿到结果再给最终答复')), 'a verifiable release fact must go back to evidence when the snapshot is incomplete')
   if(e.lookupResult.state==='completed')lookupResult=e.lookupResult
   const spec=body.tools.find(tool=>tool.function.name==='resident_task_lookup_async').function.parameters
   if(spec.properties.historyEventId)assert.match(spec.properties.historyEventId.description,/日期安排.*不续查执行证据/);
   assert.equal(e.lookupResult.olderEvidenceTaskIds,undefined,'continuation targets stay out of the model input')
   if(insufficient&&!releaseFact&&e.lookupResult.state==='completed')assert.equal(e.lookupResult.historyNotExhausted,true)
   if(investigate){
    if(last==='resident_task_action'&&body.messages.at(-1)?.role==='tool'){
     assert.equal(h.results.findLast(row=>row.name==='resident_task_action').result.isError,false)
     workHandoffAccepted=true
     return settle()
    }
    return call('resident_task_action',{operationId:'continue-original-readonly',kind:'reopen',sameGoal:true,taskId,
      sourceId:e.lookupResult.sourceId,messageVersion:e.lookupResult.messageVersion,
      expectedRequirementRevision:priorTask.requirementRevision,expectedControlRevision:priorTask.controlRevision,
      expectedContextRevision:priorTask.contextRevision??0,handoff})
   }
   if(last!=='resident_router_reply')return call('resident_router_reply',{operationId:'correction-reply',sourceId:e.lookupResult.sourceId,messageVersion:e.lookupResult.messageVersion,text:e.lookupResult.summary})
   return settle()
  }
  const step=steps.get(e.id)??0;steps.set(e.id,step+1)
  if(id==='report-fixture-seed'&&step===0)return call('resident_task_plan',{operationId:'report-fixture',sourceId:e.sourceId,messageVersion:e.messageVersion,tasks:[{taskId,title:'报表只读样本',objective:'核对从测试入口读取正式报表的样本',requirements:[],handoff:'使用 printf 生成样本回执。'}],dependencies:[]})
  if(id==='report-fixture-refresh'){
   if(step===0)return call('resident_task_action',{operationId:'new-fixture-round',kind:'reopen',sameGoal:true,taskId,
    sourceId:e.sourceId,messageVersion:e.messageVersion,expectedRequirementRevision:1,expectedControlRevision:1,handoff:'记录之后的合成样本。'})
   return settle()
  }
  if(id==='report-fixture-original'){
   if(step===0)return call('resident_router_reply',{operationId:'original-reply',sourceId:e.sourceId,messageVersion:e.messageVersion,text:'以为你问的是测试报表。'})
   return settle({noTaskDispositions:[{eventId:e.id,outcome:'handled-inline',sourceQuote:e.source.text,reason:'Direct answer.'}]})
  }
  if(id==='report-fixture-correction'){
   if(step===0){
    assert.match(system(body),/即使没有引用，也先从当前对话找回原问题/)
    assert.equal(e.source.text,correction)
    return call('resident_source_query',{keyword:'之前是怎么'})
   }
   if(step===1){
    assert.match(JSON.stringify(h.results.findLast(row=>row.name==='resident_source_query').result.value),/之前是怎么从测试环境查到正式环境/)
    return call('resident_task_lookup_context',{kind:'search',keywords:['正式报表']})
   }
   if(step===2){
    assert.match(JSON.stringify(h.results.findLast(row=>row.name==='resident_task_lookup_context').result.value),new RegExp(taskId))
    return call('resident_task_lookup_async',{operationId:'lookup-corrected-report',sourceId:e.sourceId,messageVersion:e.messageVersion,taskIds:[taskId],lookupFocus:focus,...investigate?{alongsideWork:true}:{}})
   }
   const receipt=h.results.findLast(row=>row.name==='resident_task_lookup_async').result
   assert.equal(receipt.isError,false)
   return settle({noTaskDispositions:[{eventId:e.id,outcome:'async-query',lookupId:receipt.value.lookupId,sourceQuote:e.source.text,reason:'核对更正后的历史问题'}]})
  }
  return settle()
 })
 t.after(()=>{if(!lookupResult)t.diagnostic(JSON.stringify(h.results.map(row=>[row.name,row.result.isError,row.result.error])))})
 await h.receive(channelMessage('report-fixture-seed',{text:'读取报表样本'}));await h.service.whenIdle()
 if(previous){
  await h.receive(channelMessage('report-fixture-refresh',{text:'继续记录之后的合成样本。'}));await h.service.whenIdle()
 }
 const task=priorTask=await h.query('task.get',{taskId})
 assert.equal(task.status,'completed')
 assert.equal(task.requirementRevision,previous?2:1)
 await h.receive(channelMessage('report-fixture-original',{text:original}));await h.service.whenIdle()
 await h.receive(channelMessage('report-fixture-correction',{text:correction}))
 if(investigate)await eventually(()=>workHandoffAccepted&&readOriginal,'original Work reads retained evidence')
 else await eventually(()=>h.sent.some(row=>row.text===(insufficient?unknown:known)),'corrected answer is delivered')
 await h.service.whenIdle()
 assert.equal(lookupResult.state,'completed')
 const final=await h.query('task.get',{taskId})
 if(investigate){
  assert.equal(final.sessionId,task.sessionId)
  assert.equal(final.requirementRevision,3)
  assert.equal(final.status,'completed')
  assert.equal(final.completion.summary,known)
  assert.equal(workRuns,3)
  if(releaseFact)assert.equal(h.sent.some(row=>row.text===unknown),false,'the incomplete callback must not become the final status reply')
  assert.equal(h.results.filter(row=>row.name==='bash').length,5,'Work did not replay the original operation')
 }else{
  assert.deepEqual(final,task)
  assert.equal(workRuns,previous?2:1)
  assert.equal(h.sent.filter(row=>row.text===(insufficient?unknown:known)).length,1)
 }
 assert.equal(lookupPages,1,'Router does not launch a second historical lookup')
 assert.equal(h.results.filter(row=>row.name==='resident_task_lookup_async').length,1)
 assert.equal(h.sent.filter(row=>row.text==='以为你问的是测试报表。').length,1)
})

test('historical evidence pairs safe structured request facts with the recorded tool result in its own run',async()=>{
 const {routerTaskProgress}=await import('../src/channels/router-progress.js')
 const task={taskId:'receipt-test',sessionId:'receipt-session',requirementRevision:2,controlRevision:2,leaseEpoch:2}
 const marker=round=>({id:'request-'+round,type:'custom_message',customType:'night.business-input',details:{source:{kind:'task-input',
  taskSession:{...task,requirementRevision:round,controlRevision:round,leaseEpoch:round}}}})
 const entries=[marker(1),{id:'call-1',type:'message',message:{role:'assistant',content:[{type:'toolCall',id:'same-provider-id',name:'fixture_report',arguments:{sourceEnvironment:'test',targetEnvironment:'production',requestId:'R-170',token:'fixture-do-not-copy',command:'also-do-not-copy'}}]}},
  {id:'result-1',type:'message',message:{role:'toolResult',toolName:'fixture_report',toolCallId:'same-provider-id',content:[{type:'text',text:'OK'}]}},
  marker(2),{id:'call-2',type:'message',message:{role:'assistant',content:[{type:'toolCall',id:'same-provider-id',name:'fixture_report',arguments:{sourceEnvironment:'test',targetEnvironment:'test'}}]}},
  {id:'result-2',type:'message',message:{role:'toolResult',toolName:'fixture_report',toolCallId:'same-provider-id',content:[{type:'text',text:'OK'}]}}]
 entries.forEach((entry,index)=>{entry.parentId=entries[index-1]?.id??null})
 const persistence={stat:async()=>true,readNative:async()=>({entries,audit:[{domain:'task',kind:'identity',payload:task}],
   context:{projection:{entries:entries.filter(item=>item.type==='message').map(sourceEntry=>({sourceEntry,messages:[sourceEntry.message]}))}}})}
 const current=await routerTaskProgress(task,{persistence,history:true,limit:2})
 assert.deepEqual(current.activities[0].requestFacts,{sourceEnvironment:'test',targetEnvironment:'test'})
 const earlier=await routerTaskProgress(task,{persistence,history:true,limit:2,cursor:current.nextCursor})
 assert.equal(earlier.activities[0].run.leaseEpoch,1)
 assert.deepEqual(earlier.activities[0].requestFacts,{sourceEnvironment:'test',targetEnvironment:'production',requestId:'R-170'})
 assert.doesNotMatch(JSON.stringify(earlier.activities),/do-not-copy/)
 assert.equal(earlier.nextCursor,null)
})

test('a focused history cursor reads every part of an entry before older receipts',async()=>{
 const {routerTaskProgress}=await import('../src/channels/router-progress.js')
 const task={taskId:'receipt-test',sessionId:'receipt-session',requirementRevision:1,controlRevision:1,leaseEpoch:1}
 const body='x'.repeat(511)+'🔎'+'z'.repeat(700)+' target=production'
 const result=(id,text)=>({id,type:'message',message:{role:'toolResult',toolName:'bash',content:[{type:'text',text}]}})
 const entries=[{id:'input',type:'custom_message',customType:'night.business-input',details:{source:{kind:'task-input',taskSession:task}}},
  result('older','older result'),result('long',body)]
 entries.forEach((entry,index)=>{entry.parentId=entries[index-1]?.id??null})
 const persistence={stat:async()=>true,readNative:async()=>({entries,audit:[{domain:'task',kind:'identity',payload:task}],
  context:{projection:{entries:entries.filter(item=>item.type==='message').map(sourceEntry=>({sourceEntry,messages:[sourceEntry.message]}))}}})}
 let cursor,seen=[],parts=[]
 do{
  const page=await routerTaskProgress(task,{persistence,history:true,limit:2,cursor})
  for(const row of page.activities){
   if(row.entryId==='long'){
    assert.equal(row.textOffset,parts.join('').length)
    parts.push(row.textPreview)
   }
   seen.push(row.entryId)
  }
  cursor=page.nextCursor
 }while(cursor&&seen.length<5)
 assert.deepEqual(seen,['long','long','long','older'])
 assert.equal(parts[0].length,511)
 assert.equal(parts.join(''),body)
 assert.equal(cursor,null)
})

test('focused history reads pre-compaction receipts only from the committed branch, without edited evidence',async()=>{
 const {buildSessionProjection}=await import('@earendil-works/pi-coding-agent')
 const {routerTaskProgress}=await import('../src/channels/router-progress.js')
 const task={taskId:'compact-receipt',sessionId:'compact-session',requirementRevision:1,controlRevision:1,leaseEpoch:1}
 const timestamp='2026-12-03T00:00:00Z'
 const result=(id,parentId,text)=>({id,parentId,type:'message',timestamp,message:{role:'toolResult',toolCallId:id,toolName:'fixture',content:[{type:'text',text}]}})
 const entries=[
  {id:'input',parentId:null,type:'custom_message',customType:'night.business-input',timestamp,details:{source:{kind:'task-input',taskSession:task}}},
  result('other-branch','input','abandoned-result'),
  {id:'call',parentId:'input',type:'message',timestamp,message:{role:'assistant',content:[{type:'toolCall',id:'receipt',name:'fixture',arguments:{sourceEnvironment:'test',targetEnvironment:'production'}}]}},
  result('receipt','call','verified report result'),
  result('edited','receipt','removed result'),
  {id:'keep',parentId:'edited',type:'message',timestamp,message:{role:'user',content:'later question'}},
  {id:'compaction',parentId:'keep',type:'compaction',firstKeptEntryId:'keep',timestamp,summary:'prior work summarized',tokensBefore:12000},
  {id:'edit',parentId:'compaction',type:'context_edit',targetId:'edited',replacement:null,timestamp},
 ]
 const projection=buildSessionProjection(entries,'edit')
 assert.ok(!projection.entries.some(row=>row.sourceEntry.id==='receipt'))
 const persistence={stat:async()=>true,readNative:async()=>({entries,audit:[{domain:'task',kind:'identity',payload:task}],context:{projection}})}
 const page=await routerTaskProgress(task,{persistence,history:true,limit:1})
 assert.equal(page.activities[0].entryId,'receipt')
 assert.equal(page.activities[0].textPreview,'verified report result')
 assert.deepEqual(page.activities[0].requestFacts,{sourceEnvironment:'test',targetEnvironment:'production'})
 const next=await routerTaskProgress(task,{persistence,history:true,limit:3,cursor:page.nextCursor})
 assert.deepEqual(next.activities.map(row=>row.entryId),['call'])
 assert.equal(next.nextCursor,null)
})

test('native Router compaction projects an exact-scope work preview once', {timeout:nativeTestTimeout(90000)},async t=>{
 const inMemory=SettingsManager.inMemory
 t.mock.method(SettingsManager,'inMemory',function(settings,...options){
  const overrides=settings?.compaction?.modelOverrides
  return inMemory.call(this,overrides?.['fixture/m']?{...settings,compaction:{...settings.compaction,modelOverrides:{...overrides,'fixture/m':{...overrides['fixture/m'],keepRecentTokens:200}}}}:settings,...options)
 })
 const marker='压缩后回查到的当前在办事项'
 let h,reads=0,compactions=0,previews=0
 h=await residentRouterHost(t,async body=>{
  if(!requestTools(body).includes('resident_router_settle')){
   if(JSON.stringify(body).includes('NIGHT_ROLE_SUMMARY=router'))compactions++
   return {text:'Retain only the known work references.'}
  }
  const packet=input(body),prompt=system(body)
  if(prompt.includes(marker)){
   previews++
   assert.ok(packet.events.some(event=>event.kind==='router.self-check'||event.taskId==='compaction-work-local'),JSON.stringify(packet.events.map(event=>[event.kind,event.taskId])))
   assert.match(prompt,/compaction-work-local/)
   assert.doesNotMatch(prompt,/compaction-work-other/)
  }
  if(done(body))return {text:'Settled'}
  return call('resident_router_settle',{operationId:'settle:'+packet.events.map(event=>event.id),eventIds:packet.events.map(event=>event.id)})
 },{config:{globalRouter:true},wrapStore:store=>({...store,query(q){if(q.kind==='router.compacted-work')reads++;return store.query(q)}})})
 for(const id of ['register','background','evidence']){
  await h.receive(channelMessage(id,{text:(id+' synthetic context ').repeat(500)}))
  await h.service.whenIdle()
 }
 assert.equal(reads,0)
 const conversationId=h.host.ctx.channels.identity(channelMessage('register')).sessionId
 for(const [taskId,scope] of [['compaction-work-local',conversationId],['compaction-work-other','foreign-compaction-room']]){
  await h.store.command({id:'seed:'+taskId,kind:'task.create',args:{taskId,groupId:scope,conversationId:scope,ownerActorId:'alice',request:'Verify the known release scope'}})
  await h.store.command({id:'pause:'+taskId,kind:'task.control',args:{taskId,control:'paused',expectedControlRevision:1}})
 }
 await h.service.whenIdle()
 const before=await h.query('task.get',{taskId:'compaction-work-local'})
 const session=h.host.ctx.agents.get((await h.query('router.get',{conversationId})).activeSessionId).piSession
 const compactEvents=[]
 t.after(session.subscribe(event=>{if(event.type==='compaction_end')compactEvents.push(event)}))
 await session.compact()
 assert.ok(compactions>=1)
 assert.equal(compactEvents.filter(event=>event.result&&!event.aborted).length,1)
 assert.equal(reads,0,'successful compaction must not fetch data until a scoped request')
 await h.service.routerSelfCheck(Date.now())
 await h.service.routerSelfCheck((await h.query('router.self-check.clock')).nextAt)
 await h.service.whenIdle()
 assert.equal(previews,1)
 assert.equal(reads,1)
 await h.receive(channelMessage('after-compaction'))
 await h.service.whenIdle()
 assert.equal(previews,1)
 assert.equal(reads,1,'later normal requests must not read the preview')
 assert.deepEqual(await h.query('task.get',{taskId:'compaction-work-local'}),before)
 assert.equal(h.sent.length,0)
})

test('mixed arrangement query is rejected before dispatch with a native not-started proof',{timeout:nativeTestTimeout(45000)},async t=>{
 const name='resident_task_lookup_async',sourceMsg='mixed-arrangement-preflight';let sent=false,returned=false;
 const h=await residentRouterHost(t,body=>{
  const event=(input(body)?.events??[]).find(row=>row.source?.messageId===sourceMsg);
  if(!event||done(body))return {text:'Done'};
  if(!sent){sent=true;return call(name,{operationId:'invalid-arrangement-mix',sourceId:event.sourceId,messageVersion:event.messageVersion,arrangement:{day:'2026-12-01',through:'2026-12-05'},lookupFocus:'Confirm release progress'});}
  if(!returned){const result=body.messages.at(-1);assert.equal(result.role,'tool');assert.match(result.content,/ROUTER_LOOKUP_ARGUMENT_INVALID/);assert.doesNotMatch(result.content,/Effect unknown/);returned=true;return call('resident_router_reply',{operationId:'respond-after-rejection',sourceId:event.sourceId,messageVersion:event.messageVersion,replyPurpose:'direct-answer',text:'I can look up the release list separately.'});}
  return {text:'Done'};
 },{config:{globalRouter:true}});
 try{
  const message=channelMessage(sourceMsg,{text:'How are the items planned for release last week progressing?'});
  await h.receive(message);await h.service.whenIdle();assert.ok(returned);
  const conversationId=h.host.ctx.channels.identity(message).sessionId;
  const router=await h.query('router.get',{conversationId});
  const journal=await h.host.ctx.sessionPersistence.readNative(router.activeSessionId,{requireComplete:true});
  assert.equal(journal.audit.filter(x=>x.domain==='router-tool'&&x.kind==='not-started'&&x.payload?.toolName===name).length,1);
 }finally{await h.close();}
});
