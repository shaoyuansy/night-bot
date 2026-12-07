import {GLOBAL_ROUTER_SESSION} from '../src/channels/router-identity.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import {readFile,writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {createRouterOutcomeAssessment} from '../src/channels/router-outcome-assessment.js'
import {previousReworkResult} from '../src/channels/router-task-context.js'
import {residentRouterHost,channelMessage,requestEnvelope,requestText,requestTools,eventually,scheduleFixtureReview} from './fixtures/resident-router-host.js'
import {memoryScope} from '../src/memory/scope.js'
import {nativeTestTimeout} from './fixtures/native-lifecycle.js'

const call=(tool,args)=>({tool,args})
const latestTool=body=>body.messages.at(-1)?.role==='tool'?body.messages.findLast(row=>row.role==='assistant')?.tool_calls?.at(-1)?.function?.name:undefined
const settle=(events,extra={})=>call('resident_router_settle',{eventIds:events.map(e=>e.id),operationId:'settle:'+events.map(e=>e.id).join(','),...extra})
test('rework baseline is bounded and stays on the exact same task and goal',()=>{
 const task={taskId:'work-a',contextRevision:0,metadata:{routerOutcomeContinuation:{eventId:'prior-inbox',text:'Verify one gap.',requirementRevision:2,controlRevision:3,contextRevision:0}}}
 const current={kind:'task.completed',taskId:'work-a',requirementRevision:2,controlRevision:3,contextRevision:0,runSequence:4}
 const prior={id:'prior-completion',kind:'task.completed',taskId:'work-a',requirementRevision:1,controlRevision:2,runSequence:3,
  result:{action:'blocked',summary:'x'.repeat(1000),evidence:['A','B','Internal extra'],limitations:['y'.repeat(400)]}}
 assert.deepEqual(previousReworkResult(task,current,prior),{eventId:'prior-completion',runSequence:3,action:'blocked',summary:'x'.repeat(560),evidence:['A','B'],limitations:['y'.repeat(220)]})
 for(const change of [{taskId:'unrelated'},{requirementRevision:0},{requirementRevision:2},{runSequence:4},{runSequence:undefined},{kind:'task.changed'}])
  assert.equal(previousReworkResult(task,current,{...prior,...change}),undefined)
 assert.equal(previousReworkResult(task,{...current,contextRevision:1},prior),undefined)
})

for(const mode of ['review','blocked','direct','memory','memory-denied'])test({
 review:'Router uses review evidence to continue the same goal and sends only its final decision',
 blocked:'Router reports a remaining gap without reopening when no new evidence path exists',
 direct:'Router checks ordinary Work completion against the original acceptance goal without requiring a review',
 memory:'Router checks ordinary Work completion using a verified memory fallback and retests in the same Work',
 'memory-denied':'Router checks ordinary Work completion without adopting a memory fallback outside the current scope',
}[mode], {timeout:nativeTestTimeout(45000)},async t=>{
 const memoryDenied=mode==='memory-denied',noNewPath=mode==='blocked'||memoryDenied
 const usesMemory=mode==='memory'||memoryDenied,requiresReview=mode==='review'||mode==='blocked'
 const memoryPath='memory/categories/experience/entries/format-b-fixture.md'
 const sample='FORM_B_APPROVED_FIXTURE_02'
 let samplePath
 const memoryBody='Summary: 格式 B 只读验收已有离线样本。\n\n**Why:** 上次核对两种格式时，离线样本不依赖服务。\n\n**How to apply:** 在原授权范围内对 '+sample+' 做读回校验。'
 const finalText=noNewPath?'格式 A 已通过，格式 B 缺少样本，无法确认。':'两种格式都通过了。'
 const incomplete=usesMemory?'只验了格式 A。格式 B 线上样本未取得，尚未验收。':'只验了格式 A。转做与原验收无关的格式 C 服务，端口冲突，建议优先修端口。'
 const rework=usesMemory?'保留格式 A 回执；格式 B 未验收。用已获准的离线样本 '+sample+' 做只读校验，以读回一致和 B-02 新回执为通过。不得修改权限或外发。':'格式 B 缺验收，首轮报告只有格式 A 回执 A-01；保留 A 的结果，停止格式 C 服务支线。用格式 B 样本 B-02 运行验收，以读回一致且有测试回执 B-02 为通过。'
 let source,rounds=0,sentFinal=false,originalSessionId,firstResultEventId
 const waitingPlan={action:'查原样本是否已收到，收到后继续验收格式 B。',owner:'Router',
  expectedAt:new Date(Date.now()+2*86400000).toISOString(),estimated:true,waitKind:'external-progress',waitingFor:'格式 B 的验收样本'}
 let currentPlanAccepted=false,memoryRead=false,fixtureRetested=false
 const memoryReads=[]
 const reviewed=new Set()
 const h=await residentRouterHost(t,async body=>{
  const texts=requestText(body).join('\n'),last=latestTool(body),tools=requestTools(body)
  if(texts.includes('NIGHT_ROUTER_OUTCOME_REVIEW')){
   const input=JSON.parse(body.messages.at(-1).content)
   reviewed.add(input.eventId)
   assert.match(texts,/两种格式/)
   assert.match(texts,/换个说法重查同一来源不算新路径/)
   assert.match(texts,/具体修复或补查方向和验收办法/)
   assert.match(texts,/不为偏题步骤解卡/)
   if(reviewed.size===1)assert.equal(input.beforeRework,undefined)
   if(reviewed.size===2){
    assert.equal(input.workHandoff,rework)
    assert.equal(input.beforeRework?.summary,incomplete)
    assert.equal(input.beforeRework?.runSequence,1)
    assert.deepEqual(input.beforeRework?.evidence,['格式 A 测试回执 A-01'])
    assert.match(texts,/缺口原样时别重复上一轮计划/)
   }
   return {text:JSON.stringify(input.result.summary===incomplete?{met:['格式 A 已验'],gaps:[{item:'格式 B 还没有验收',nextStep:'停止格式 C 服务支线，用格式 B 样本 B-02 验收，保留格式 A；核对读回值和测试回执 B-02。'}]}:noNewPath?{met:['格式 A 已验'],gaps:[{item:'格式 B 缺少样本',nextStep:''}]}:{met:['两种格式都已通过'],gaps:[]})}
  }
  if(tools.includes('task_result')){
   if(last==='task_result')return {text:'Work finished'}
   rounds++
   if(rounds>1){
    assert.ok(texts.includes(rework),'the same execution is redirected to format B with prior valid work and acceptance')
    assert.doesNotMatch(rework,/改端口|修端口/)
    if(usesMemory){
     assert.equal(memoryRead,true)
     assert.deepEqual(JSON.parse(await readFile(samplePath,'utf8')),{schema:'B',rows:[{id:2,value:'fixture observation'}]})
     fixtureRetested=true
    }
   }
   const unmet=rounds===1||noNewPath
   return call('task_result',{decision:{action:unmet?'blocked':'complete',summary:rounds===1?incomplete:noNewPath?finalText:'两种格式都通过验收。',evidence:rounds===1?['格式 A 测试回执 A-01']:noNewPath?['样本 B-02 未取得，未验证']:['格式 B 样本 B-02 读回一致，测试回执 B-02 已记录'],limitations:[],
    ...(unmet?{nextStep:{action:'使用样本 B-02 验收格式 B',owner:'验收执行人',deadline:'2026-12-07T09:00:00+08:00'}}:{})}})
  }
  const events=requestEnvelope(body,'Router 请求：')?.events
  if(!events||['resident_router_settle','resident_task_outcome_review'].includes(last))return {text:'Done'}
  const result=events.find(row=>['task.completed','task.blocked'].includes(row.kind))
  if(result){
   // 重开已使本轮完成证据失效；依据动作回执结清旧事件。
   if(last==='resident_task_action')return settle(events)
   // Another Work can begin before Router settles the previous receipt.
   // Compare the conclusion with this receipt's run, not model call count.
   const firstRun=result.taskEvent.runSequence===1
   const unmet=firstRun||noNewPath
   assert.equal(result.taskEvent.result.workConclusion,unmet?'not-achieved':'achieved')
   if(firstRun){
    firstResultEventId??=result.id
    if((await h.query('task.get',{taskId:'two-formats'})).runSequence>1)return settle(events)
   }
   if(requiresReview&&unmet&&!result.outcomeAssessment)return call('resident_task_outcome_review',{eventId:result.id})
   if(usesMemory&&firstRun&&!memoryRead){
    assert.match(texts,/原生 read 直读对应记忆正文/)
    assert.match(texts,/记忆只提供线索.*不授予改权限、外发/)
    assert.match(texts,/交原 Work 试做并实测原验收缺口/)
    if(last!=='read'||memoryReads.at(-1)!==memoryPath){
     assert.ok(!texts.includes(sample),'neither a hint nor either index leaks the fallback sample from the body')
     const category='memory/categories/experience/index.md'
     const path=texts.includes(memoryPath)?memoryPath:memoryReads.length===0?'memory/index.md':category
     assert.ok(!memoryReads.includes(path),'lookup follows the direct link or one path through the indexes')
     if(path===category)assert.match(requestText(body).at(-1),/categories\/experience\/index\.md/)
     memoryReads.push(path)
     return call('read',{path})
    }
    assert.match(requestText(body).at(-1),new RegExp(sample))
    memoryRead=true
    assert.equal(h.sent.length,0)
   }
   if(!requiresReview&&unmet){
    assert.equal(result.schedule,undefined)
    assert.match(texts,/不要发交付回复/)
    assert.match(texts,/打回原 Work.*推进原目标/)
    assert.match(texts,/计划缺失、过期或等待条件已变.*resident_progress_follow_up.*taskVersion.*确认写入再结清/)
    assert.match(texts,/仍有效就沿用，不重复查或写.*没有已核实的人不编造.*外部效果未知.*不重放/)
    assert.equal(result.taskEvent.result.nextStep.action,'使用样本 B-02 验收格式 B')
   }
   if(firstRun)originalSessionId=(await h.query('task.get',{taskId:'two-formats'})).sessionId
   if(firstRun&&!memoryDenied){
    if(requiresReview)assert.ok(result.outcomeAssessment.review.gaps.some(gap=>gap.nextStep))
    return call('resident_task_action',{operationId:'continue',taskId:'two-formats',kind:'reopen',sameGoal:true,continuationOutcomeId:result.id,continuation:rework,expectedRequirementRevision:1,expectedControlRevision:1})
   }
   if(!memoryDenied){
    assert.ok(texts.includes(JSON.stringify({text:rework})), 'the second Router review sees the exact previous rework, not just chat history')
    assert.ok(texts.includes('"beforeRework":'))
    assert.ok(texts.includes(incomplete),'previous outcome must survive independently of model history')
   }
   assert.match(texts,noNewPath?/未达标的 Work 结果/:/不重新验收、不派审核/)
   if(!noNewPath)assert.doesNotMatch(texts,/原生 read 直读对应记忆正文/)
   if(noNewPath&&!currentPlanAccepted){
    assert.match(texts,/计划缺失、过期或等待条件已变.*确认写入再结清/)
    if(last==='resident_progress_follow_up'){
     const saved=h.results.findLast(row=>row.name==='resident_progress_follow_up')
     assert.equal(saved.result.isError,false,JSON.stringify(saved.result))
     currentPlanAccepted=true
    }else if(last==='resident_task_query'){
     const {task,timing}=h.results.findLast(row=>row.name==='resident_task_query').result.value
     assert.equal(timing.nextStep,undefined,'the first-run plan is not current after rework')
     return call('resident_progress_follow_up',{operationId:'register-missing-sample',taskId:task.taskId,
      taskVersion:[task.requirementRevision,task.controlRevision,task.contextRevision??0],nextStep:waitingPlan})
    }else return call('resident_task_query',{taskId:result.taskId,detail:'full'})
   }
   if(last==='resident_router_reply'){sentFinal=true;return settle(events)}
   return call('resident_router_reply',{operationId:'reply-'+result.id,sourceId:source.sourceId,messageVersion:source.messageVersion,outcomeEventId:result.taskEventId,text:finalText})
  }
  const fresh=events.find(row=>row.source)
  if(fresh?.source.messageId==='work'){
   source=fresh
   if(last==='resident_task_plan')return settle(events)
   return call('resident_task_plan',{operationId:'plan-both',sourceId:source.sourceId,messageVersion:source.messageVersion,tasks:[
    {taskId:'two-formats',title:'验收两种格式',objective:'验收两种格式',requirements:['格式 A','格式 B'],handoff:'验收两种格式。',...noNewPath&&!memoryDenied?{nextStep:{...waitingPlan,action:'首次验收后检查样本'}}:{}}],dependencies:[]})
  }
  return settle(events)
 },{config:{globalRouter:true,asyncOutcomeAssessment:true},strictModelDecisions:true})
 if(usesMemory){
  const memory=h.host.ctx.get('memory'),scope=memoryScope({actorId:'alice'})
  samplePath=join(h.root,sample+'.json')
  await writeFile(samplePath,'{"schema":"B","rows":[{"id":2,"value":"fixture observation"}]}')
  await memory.store.remember(scope,{topic:'experience',key:'format-b-fixture',expectedRevision:0,text:memoryBody,title:'格式 B 只读验收',indexSummary:'两种格式验收遇到格式 B 线上样本未取得时，查离线样本。',source:{sessionId:'fixture-history',messageId:'fixture-evidence'}})
 }
 await h.receive(channelMessage('work',{text:memoryDenied?'验收两种格式，格式 B 仅允许现场样本，只读；没有现场样本就等待，不得使用离线样本、修改权限或外发；结果回本会话。':usesMemory?'验收两种格式，格式 B 只读验收，允许使用离线样本，不得修改权限或外发；做完回本会话。':'验收两种格式，做完告诉我。'}))
 await eventually(()=>sentFinal,'Router resumes original Work and sends only final result')
 await h.service.whenIdle()
 assert.equal(rounds,memoryDenied?1:2)
 if(usesMemory){assert.equal(memoryRead,true);assert.equal(fixtureRetested,!memoryDenied)}
 assert.equal(h.results.filter(row=>row.name==='read').length,memoryReads.length)
 if(usesMemory)assert.ok(memoryReads.length===1||memoryReads.length===3)
 assert.equal(reviewed.size,requiresReview?(noNewPath?2:1):0)
 const finished=await h.query('task.get',{taskId:'two-formats'})
 assert.equal(finished.status,'completed')
 assert.equal(finished.runSequence,memoryDenied?1:2)
 if(noNewPath){
  assert.equal(currentPlanAccepted,true)
  const conversationId=await h.query('router.work-scope',{taskId:finished.taskId})
  assert.deepEqual((await h.query('router.external-progress.timing',{conversationId,taskId:finished.taskId})).nextStep,waitingPlan)
  assert.equal(finished.completion.goalDeliveredAt,undefined)
  assert.equal(finished.control,'active','tracking the missing sample does not close or deliver the result')
 }
 assert.equal(finished.sessionId,originalSessionId)
 assert.deepEqual(h.results.filter(row=>row.name==='resident_task_action').map(row=>row.result.isError===true),memoryDenied?[]:[false])
 const native=await h.host.ctx.sessionPersistence.readNative(GLOBAL_ROUTER_SESSION,{requireComplete:true})
 assert.ok(firstResultEventId)
 assert.equal(native.entries.filter(entry=>entry.customType==='night.business-input'&&entry.details?.source?.eventIds?.includes(firstResultEventId)).length,1,'the first outcome is not sent to Pi twice')
 assert.deepEqual(h.sent.map(x=>x.text),[finalText])
})


for(const waiting of [false,true])test('silent ordinary Work '+(waiting?'tracks an external prerequisite':'continues the original goal')+' without sending a reply',{timeout:nativeTestTimeout(45000)},async t=>{
 const taskId='silent-acceptance'
 let original,rounds=0,firstResult,finalResult
 const nextStep={action:'核对权限规则回执，收到后继续验收格式 B',owner:'Router',
  waitingFor:'原需求负责人提供格式 B 的行级权限规则及配置来源',
  expectedAt:new Date(Date.now()+3600000).toISOString(),estimated:true,waitKind:'reply'}
 const h=await residentRouterHost(t,async body=>{
  const texts=requestText(body).join('\n'),tools=requestTools(body),last=latestTool(body)
  if(tools.includes('task_result')){
   if(last==='task_result')return {text:'Done'}
   rounds++
   if(rounds===1)return {error:'400 litellm.ContentPolicyViolationError: synthetic first attempt'}
   if(rounds===3)assert.match(texts,/验收格式 B/)
   return call('task_result',{decision:{action:rounds===2?'blocked':'complete',summary:rounds===2?'格式 A 已通过。':'两种格式均已通过。',evidence:[],limitations:[],
    ...(rounds===2?{nextStep:waiting?{action:nextStep.waitingFor,owner:'原需求负责人',deadline:nextStep.expectedAt}:{action:'验收格式 B',owner:'验收执行人',deadline:'2026-12-07T09:00:00+08:00'}}:{})}})
  }
  const events=requestEnvelope(body,'Router 请求：')?.events
  if(!events||last==='resident_router_settle')return {text:'Done'}
  if(!original){
   original=events.find(row=>row.source)
   return call('resident_task_plan',{operationId:'plan-silent',sourceId:original.sourceId,messageVersion:original.messageVersion,tasks:[{taskId,title:'验收两种格式',objective:'验收两种格式',requirements:['格式 A','格式 B'],handoff:'验收两种格式，不向渠道发消息。'}],dependencies:[]})
  }
  if(last==='resident_task_action')return settle(events)
  const event=events.find(row=>['task.completed','task.blocked'].includes(row.kind))
  if(!event)return settle(events)
  if(rounds===2){
   firstResult=event
   assert.equal(event.suppressChannelOutcome,true)
   assert.match(texts,/未达标的 Work 结果.*打回原 Work/)
   assert.match(texts,/结清一轮回执不等于结清原事项/)
   assert.match(texts,/只抑制渠道发送，不抑制原任务的审核、续办、依赖评估和跟进/)
   assert.match(texts,/明确缺什么、谁能补，由你负责跟进/)
   assert.equal(event.taskEvent.result.nextStep.action,waiting?nextStep.waitingFor:'验收格式 B')
   assert.doesNotMatch(texts,/"taskOutcomeReplies":/)
   const task=await h.query('task.get',{taskId})
   if(waiting){
    if(last==='resident_progress_follow_up')return settle(events)
    return call('resident_progress_follow_up',{operationId:'track-silent-dependency',taskId,
     taskVersion:[task.requirementRevision,task.controlRevision,task.contextRevision??0],nextStep})
   }
   return call('resident_task_action',{operationId:'continue-silently',taskId,kind:'reopen',sameGoal:true,continuationOutcomeId:event.id,continuation:'验收格式 B，仍不向渠道发消息。',expectedRequirementRevision:task.requirementRevision,expectedControlRevision:task.controlRevision})
  }
  finalResult=event
  assert.match(texts,/还没建发送单.*不得登记成等回执/)
  assert.ok(texts.includes(JSON.stringify({status:event.suppressChannelOutcome?"suppressed":"not-queued"})))
  return settle(events,event.suppressChannelOutcome?{}:{noReplyOutcomeEventIds:[event.id]})
 },{config:{globalRouter:true,asyncOutcomeAssessment:true},strictModelDecisions:true})
 await h.receive(channelMessage('silent-acceptance',{text:'验收两种格式，不用回渠道。'}));await h.service.whenIdle()
 const before=await h.query('task.get',{taskId})
 await h.service.appendTaskContext({taskId,requestId:'silent-context',context:'继续按原目标验收，保持静默。',progressImpact:'preserve',suppressChannelOutcome:true,expectedRequirementRevision:before.requirementRevision,expectedControlRevision:before.controlRevision})
 await h.service.whenIdle()
 const task=await h.query('task.get',{taskId})
 assert.ok(firstResult&&(waiting||finalResult))
 assert.equal(rounds,waiting?2:3)
 assert.equal(task.sessionId,before.sessionId)
 assert.equal(task.requirementRevision,before.requirementRevision+(waiting?0:1))
 assert.equal(task.status,'completed')
 assert.deepEqual(h.results.filter(row=>row.name==='resident_task_action').map(row=>row.result.isError===true),waiting?[]:[false])
 if(waiting){
  const conversationId=await h.query('router.work-scope',{taskId})
  assert.deepEqual(h.results.filter(row=>row.name==='resident_progress_follow_up').map(row=>row.result.isError===true),[false])
  assert.equal(task.control,'active')
  assert.equal(task.completion.goalDeliveredAt,undefined)
  const [receipt]=await h.query('router.batch-events',{conversationId,eventIds:[firstResult.id]})
  assert.equal(receipt.state,'consumed')
  await h.restart();await h.service.whenIdle()
  assert.deepEqual((await h.query('router.external-progress.timing',{conversationId,taskId})).nextStep,nextStep)
 }
 assert.equal(h.sent.length,0)
})

for(const mode of ['simple','complex-known','complex-unknown'])test('scope probe: '+mode,{timeout:nativeTestTimeout(45000)},async t=>{
 const started=[],plans=[]
 let source
 const scope='清单与导出分别需要核对；导出与清单可独立开始。'
 const final='已完成约定的核对。'
 const plan=(id,tasks)=>call('resident_task_plan',{operationId:id,sourceId:source.sourceId,messageVersion:source.messageVersion,tasks,dependencies:[]})
 const work=(taskId,objective,handoff,team)=>({taskId,title:objective,objective,requirements:[],handoff,...team})
 const split=()=>plan('split',[
  work('list','核对清单','核对清单；把结果交给 export。',{workRole:'investigation',reportsFinal:false}),
  work('export','核对导出并汇总','核对导出；收齐清单会话结果后汇报。',{workRole:'verification',reportsFinal:true})])
 const h=await residentRouterHost(t,body=>{
  const text=requestText(body).join('\n'),last=latestTool(body),tools=requestTools(body)
  if(text.includes('NIGHT_ROUTER_OUTCOME_REVIEW')){
   assert.match(text,/只完成摸底不等于原交办已完成/)
   const {result}=JSON.parse(body.messages.at(-1).content)
   return {text:JSON.stringify(result.summary===scope?{met:['范围已查清'],gaps:[{item:'清单和导出均未验收',nextStep:'分别核对两个独立工作面'}]}:{met:['原目标已核对'],gaps:[]})}
  }
  if(tools.includes('task_result')){
   if(last==='task_result')return {text:'Done'}
   const input=requestText(body).map(value=>{try{return JSON.parse(value)}catch{return null}}).findLast(value=>value?.task)
   const id=input.task.taskId
   started.push(id)
   if(id==='scope')assert.match(input.handoffs.map(item=>item.text).join('\n'),/只摸底/)
   return call('task_result',{decision:{action:'complete',summary:id==='scope'?scope:id==='list'?'清单已核对。':final,evidence:[],limitations:[]}})
  }
  const events=requestEnvelope(body,'Router 请求：')?.events
  if(!events||last==='resident_router_settle')return {text:'Done'}
  if(last==='resident_task_outcome_review')return {text:'Review accepted'}
  const result=events.find(row=>row.kind==='task.completed')
  if(result&&!result.outcomeAssessment)return call('resident_task_outcome_review',{eventId:result.id})
  if(result?.outcomeAssessment?.review.gaps.length){
   if(last==='resident_task_plan')return settle(events)
   plans.push('split')
   return split()
  }
  if(result){
   if(last==='resident_router_reply')return settle(events)
   return call('resident_router_reply',{operationId:'final-'+result.id,sourceId:source.sourceId,messageVersion:source.messageVersion,outcomeEventId:result.taskEventId,text:final})
  }
  const fresh=events.find(event=>event.source)
  if(!fresh||last==='resident_task_plan')return settle(events)
  assert.match(text,/简单明确就派一个会话在原约束内直接完成/)
  assert.match(text,/已有足够证据且确需拆分就直接拆派/)
  assert.match(text,/关键信息时才派一个会话只摸底/)
  source=fresh
  if(mode==='complex-known'){plans.push('split');return split()}
  plans.push('first')
  return plan('first',mode==='complex-unknown'?[work('scope','查清工作范围','只摸底：核对现状、分项和依赖，回报 Router。')]:[work('list-only','核对清单','直接核对这份清单并返回结果。')])
 },{config:{globalRouter:true,asyncOutcomeAssessment:true},strictModelDecisions:true})
 await h.receive(channelMessage('scope-request',{text:mode==='complex-known'?'核对清单项是否齐全，并独立核对现成导出样本格式，汇总结果。':mode==='complex-unknown'?'推进工单里的验收，做完回报。':'核对这份清单，做完回报。'}))
 await eventually(()=>h.sent.length===1,'only the final result reaches the channel')
 await h.service.whenIdle()
 assert.deepEqual(plans,mode==='complex-unknown'?['first','split']:mode==='complex-known'?['split']:['first'])
 assert.deepEqual(started.sort(),mode==='complex-unknown'?['export','list','scope']:mode==='complex-known'?['export','list']:['list-only'])
 assert.deepEqual(h.sent.map(item=>item.text),[final])
})


test('a requested review returns unavailable evidence after bounded failures', async t=>{
 const timers=new Map(),queued=new Map(),wakes=[],delays=[]
 const h=await residentRouterHost(t,()=>({text:'Idle'}))
 const task={id:'pending-result',trackOutcome:true,outcomeReviewRequested:true}
 const ctx={get:name=>name==='runtimePaths'?h.host.ctx.runtimePaths:{createDeadlineQueue:()=>({
   has:id=>queued.has(id),
   enqueue:(id,spec)=>queued.set(id,spec),
   close:async()=>queued.clear()
 })}}
 const service=createRouterOutcomeAssessment({ctx,models:()=>({}),command:async(_kind,args)=>{task.outcomeAssessment=args},query:async()=>({key:'evidence'}),
  schedule:async id=>{wakes.push(id);await service.ready(id,task)},
  setTimer:(fn,ms)=>{delays.push(ms);const id=Symbol();timers.set(id,fn);return id},clearTimer:id=>timers.delete(id)})
 t.after(()=>service.close())
 const failReview=async()=>{
  const spec=queued.get(task.id)
  assert.ok(spec)
  await spec.settle({status:'failed'})
  queued.delete(task.id)
 }
 const expire=async()=>{
  const [id,fn]=timers.entries().next().value
  timers.delete(id);fn()
  await eventually(()=>queued.has(task.id),'retry has independently submitted review')
 }
 assert.equal(await service.ready('room',task),false)
 await failReview();await expire()
 await failReview()
 assert.equal(await service.ready('room',task),true)
 assert.equal(task.outcomeAssessment.failureCode,'ROUTER_ASSESSMENT_UNAVAILABLE')
 assert.deepEqual(delays,[1000,0])
 assert.deepEqual(wakes,['room'])
 await service.close()
 assert.equal(timers.size,0)
})

test('a Work result can send its reply without background review while self-check inference is waiting',{timeout:nativeTestTimeout(45000)},async t=>{
 const workEntered=Promise.withResolvers(),finishWork=Promise.withResolvers(),checkEntered=Promise.withResolvers(),finishCheck=Promise.withResolvers()
 t.after(()=>{finishWork.resolve();finishCheck.resolve()})
 let source,reviewed=0,decided=0,checkAttempts=0,finishedCheck=false
 const sentText='正常任务已完成。'
 const h=await residentRouterHost(t,async body=>{
  const text=requestText(body).join('\n'),tools=requestTools(body),last=latestTool(body)
  if(text.includes('NIGHT_ROUTER_OUTCOME_REVIEW')){
   reviewed++;return {text:JSON.stringify({met:['核实已完成'],gaps:[]})}
  }
  if(text.includes('NIGHT_ROUTER_OUTCOME_DECIDE')){
   decided++;return {text:JSON.stringify({action:'reply',text:sentText})}
  }
  if(tools.includes('task_result')){
   if(last==='task_result')return {text:'Done'}
   if(text.includes('"taskId":"audit-work"'))return call('task_result',{decision:{action:'complete',summary:'待复核的独立工作已提交。',evidence:[],limitations:[]}})
   workEntered.resolve();await finishWork.promise
   return call('task_result',{decision:{action:'complete',summary:'已完成检查。',evidence:[],limitations:[]}})
  }
  const events=requestEnvelope(body,'Router 请求：')?.events
  if(!events||last==='resident_router_settle')return {text:'Done'}
  if(events.some(row=>row.kind==='router.self-check')){
   assert.ok(events.some(row=>row.selfCheck?.taskIds?.includes('audit-work')),'the clock woke a real review, not an empty hourly turn')
   checkAttempts++;checkEntered.resolve();await finishCheck.promise;finishedCheck=true
   return settle(events)
  }
  const outcome=events.find(row=>row.kind==='task.completed')
  if(outcome){
   if(outcome.taskId==='audit-work'||last==='resident_router_reply')return settle(events)
   return call('resident_router_reply',{operationId:outcome.taskEventId,sourceId:source.sourceId,messageVersion:source.messageVersion,
    outcomeEventId:outcome.taskEventId,text:sentText})
  }
  source=events.find(row=>row.source)??source
  if(last==='resident_task_plan'||!source)return settle(events)
  return call('resident_task_plan',{operationId:'foreground-work',sourceId:source.sourceId,messageVersion:source.messageVersion,tasks:[
   {taskId:'foreground-work',title:'核对结果',objective:'核对结果',requirements:[],handoff:'核对完成后回报。'},
   {taskId:'audit-work',title:'已有任务待核实',objective:'准备待审核的独立结果',requirements:[],handoff:'准备材料，静默提交。'}],dependencies:[]})
 },{config:{globalRouter:true,asyncOutcomeAssessment:true},strictModelDecisions:true})
 await h.receive(channelMessage('foreground-work',{text:'核对完成之后回复我。'}))
 await workEntered.promise
 await eventually(async()=>{
  const task=await h.query('task.get',{taskId:'audit-work'})
  return task?.status==='completed'&&task.drained===true
 },'the independent task is ready to review')
 await h.service.routerSelfCheck(Date.now())
 const due=(await h.query('router.self-check.clock')).nextAt
 await scheduleFixtureReview(h,['audit-work'],due)
 await h.service.routerSelfCheck(due)
 await checkEntered.promise
 finishWork.resolve()
 try{await eventually(()=>h.sent.some(row=>row.text===sentText),'checked Work result delivered before self-check')}
 catch(error){
   const task=await h.query('task.get',{taskId:'foreground-work'})
   const queue=await h.query('router.inbox',{conversationId:source.source.conversationId})
   t.diagnostic(JSON.stringify({checkAttempts,reviewed,decided,sent:h.sent,task:task?.status,queue:queue.map(({kind,sharedHold,outcomeAssessment})=>({kind,sharedHold,outcomeAssessment})),alerts:h.service.listAlerts(),tools:h.results.map(row=>({name:row.name,error:row.result.isError,content:row.result.isError?row.result.content:undefined}))}))
   throw error
 }
 assert.equal(finishedCheck,false)
 assert.equal(reviewed,0);assert.equal(decided,0)
 finishCheck.resolve()
 await h.service.whenIdle()
 assert.ok(checkAttempts>=2)
 assert.equal(h.sent.filter(row=>row.text===sentText).length,1)
})

test('unchanged oversized evidence is recorded and not sent to a provider or retried',async t=>{
 const timers=[],queued=new Map(),failures=[]
 let evidence={key:'oversized',evidence:{text:'x'.repeat(256*1024+1)}}
 const event={id:'outcome',trackOutcome:true,outcomeReviewRequested:true}
 const h=await residentRouterHost(t,()=>({text:'Idle'}))
 const ctx={get:name=>name==='runtimePaths'?h.host.ctx.runtimePaths:{createDeadlineQueue:()=>({
   has:id=>queued.has(id),enqueue:(id,spec)=>queued.set(id,spec),close:async()=>queued.clear()
 })},nativePiProvider:{official:{resolve(){assert.fail('must not call provider for oversized input')}}}}
 const service=createRouterOutcomeAssessment({ctx,models:()=>({}),schedule:()=>{},
  query:async()=>evidence,
  command:async(kind,args)=>{assert.equal(kind,'router.assessment.record');event.outcomeAssessment=args;return {result:{status:'recorded'}}},
  reportFailure:(_id,err)=>failures.push(err.code),setTimer:(fn,ms)=>{timers.push({fn,ms});return timers.length},clearTimer:()=>{}})
 t.after(()=>service.close())
 assert.equal(await service.ready('room',event),false)
 const spec=queued.get(event.id), value=await spec.run(new AbortController().signal)
 await spec.settle({status:'completed',value})
 queued.delete(event.id)
 assert.deepEqual(timers.map(timer=>timer.ms),[0]);timers[0].fn()
 assert.equal(await service.ready('room',event),true)
 assert.equal(queued.size,0)
 assert.equal(event.outcomeAssessment.failureCode,'ROUTER_ASSESSMENT_INPUT_TOO_LARGE')
 assert.deepEqual(new Set(failures),new Set(['ROUTER_ASSESSMENT_INPUT_TOO_LARGE']))
 evidence={key:'reduced',evidence:{text:'short enough'}}
 assert.equal(await service.ready('room',event),false)
 assert.ok(queued.has(event.id))
})

test('one Router starts more than four asynchronous assessments without awaiting another result',{timeout:nativeTestTimeout(35000)},async t=>{
 const gate=Promise.withResolvers(),started=new Set(),recorded=new Set()
 t.after(()=>gate.resolve())
 const h=await residentRouterHost(t,async body=>{
  const texts=requestText(body).join('\n')
  if(texts.includes('NIGHT_ROUTER_OUTCOME_REVIEW')){
   started.add(JSON.parse(body.messages.at(-1).content).eventId)
   await gate.promise
   return {text:'{"met":[],"gaps":[]}'}
  }
  if(texts.includes('NIGHT_ROUTER_OUTCOME_DECIDE'))return {text:'{"action":"silent"}'}
  return {text:'No work'}
 })
 const worker=createRouterOutcomeAssessment({ctx:h.host.ctx,models:()=>h.config.model,schedule:()=>{},
  query:async(_kind,{eventId})=>({key:eventId,evidence:{eventId}}),command:async(_kind,{eventId})=>{
   recorded.add(eventId);return {result:{status:'recorded'}}
  }})
 t.after(()=>worker.close())
 const events=Array.from({length:6},(_,i)=>({id:'review-'+i,trackOutcome:true,outcomeReviewRequested:true}))
 assert.ok((await Promise.all(events.map(event=>worker.ready('one-router',event)))).every(value=>value===false))
 await eventually(()=>started.size===events.length,'all six reviews reached the model before release')
 gate.resolve()
 await eventually(()=>recorded.size===events.length,'all six decisions were recorded')
 await worker.close()
})

test('three accepted result returns surface the same-task retrospective before a fourth return', {timeout:nativeTestTimeout(90000)},async t=>{
 let source,received=false,session
 const id='three-returns'
 const h=await residentRouterHost(t,async body=>{
  const texts=requestText(body).join('\n'),last=latestTool(body),tools=requestTools(body)
  if(tools.includes('task_result')){
   if(last==='task_result')return {text:'Work finished'}
   return call('task_result',{decision:{action:'blocked',summary:'The target output format is still ambiguous.',evidence:['Formats A and B differ.'],limitations:[],nextStep:{action:'Confirm whether A or B is the expected output',owner:'Requester',deadline:'2026-12-07T09:00:00+08:00'}}})
  }
  const events=requestEnvelope(body,'Router 请求：')?.events
  if(!events||last==='resident_router_settle')return {text:'Done'}
  const result=events.find(row=>['task.completed','task.blocked'].includes(row.kind))
  if(result){
   if(last==='resident_task_action')return settle(events)
   const task=await h.query('task.get',{taskId:id})
   const run=result.taskEvent.runSequence
   if(task.runSequence!==run)return settle(events)
   session??=task.sessionId
   assert.equal(task.sessionId,session)
   if(run===1)assert.doesNotMatch(texts,/"reviewReturnStreak":/)
   else assert.match(texts,new RegExp('"reviewReturnStreak":'+(run-1)))
   if(run<=2)assert.doesNotMatch(texts,/准备第三次打回前先复盘/)
   else assert.match(texts,/准备第三次打回前先复盘/)
   if(run>1&&run<4&&last!=='resident_progress_follow_up')return call('resident_progress_follow_up',{operationId:'new-evidence-'+run,taskId:id,taskVersion:[task.requirementRevision,task.controlRevision,task.contextRevision??0],nextStep:{action:'核对另一个已找到的验收来源 '+run,owner:'原执行会话',expectedAt:new Date(Date.now()+86400000).toISOString(),estimated:true,waitKind:'external-progress',waitingFor:'新找到的格式证据来源 '+run}})
   if(run<4)return call('resident_task_action',{operationId:'return-'+run,kind:'reopen',taskId:id,sameGoal:true,continuationOutcomeId:result.id,continuation:'Check source '+run+' for the expected format; preserve previous evidence.',expectedRequirementRevision:task.requirementRevision,expectedControlRevision:task.controlRevision})
   assert.match(texts,/原交办的已核实回复对象集中问具体问题/)
   assert.equal(task.metadata.routerOutcomeContinuation.reviewReturnStreak,3)
   if(last==='resident_router_reply'){received=true;return settle(events)}
   if(last==='resident_progress_follow_up')return call('resident_router_reply',{operationId:'one-question',sourceId:source.sourceId,messageVersion:source.messageVersion,outcomeEventId:result.taskEventId,text:'验收以格式 A 还是 B 为准？两种格式的输出不同。'})
   return call('resident_progress_follow_up',{operationId:'wait-original-question',taskId:id,taskVersion:[task.requirementRevision,task.controlRevision,task.contextRevision??0],nextStep:{action:'收到原提出人的格式确认后按所选格式验收。',owner:'Router',expectedAt:new Date(Date.now()+86400000).toISOString(),estimated:true,waitKind:'reply',waitingFor:'原提出人确认格式 A 或 B'}})
  }
  const fresh=events.find(row=>row.source?.messageId==='work')
  if(fresh){
   source=fresh
   if(last==='resident_task_plan')return settle(events)
   return call('resident_task_plan',{operationId:'plan-three-returns',sourceId:source.sourceId,messageVersion:source.messageVersion,tasks:[{taskId:id,title:'验证输出',objective:'验证输出',requirements:['正确格式'],handoff:'核对预期格式并验证输出。'}],dependencies:[]})
  }
  return settle(events)
 },{config:{globalRouter:true,asyncOutcomeAssessment:true},strictModelDecisions:true})
 await h.receive(channelMessage('work',{text:'核对预期格式并验证输出。'}))
 try{await eventually(()=>received&&h.sent.length===1,'third return leads to one clarification')}catch(error){
  throw new Error(JSON.stringify({task:(await h.query('task.get',{taskId:id}))?.runSequence,received,sent:h.sent.length,tools:h.results.map(x=>[x.name,x.result?.isError,x.result?.code,x.result?.value?.code,x.result?.content?.[0]?.text?.slice(0,240)])}),{cause:error})
 }
 const task=await h.query('task.get',{taskId:id})
 assert.equal(task.runSequence,4)
 assert.equal(task.sessionId,session)
})
