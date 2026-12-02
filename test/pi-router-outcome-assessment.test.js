import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {join} from 'node:path'
import {GLOBAL_ROUTER_SESSION} from '../src/channels/router-identity.js'
import {createRouterOutcomeAssessment} from '../src/channels/router-outcome-assessment.js'
import {saveRouterPrinciples,readRouterPrinciples} from '../src/settings/execution-principles.js'
import {residentRouterHost,channelMessage,requestEnvelope,requestText,requestTools,eventually} from './fixtures/resident-router-host.js'
import {nativeTestTimeout} from './fixtures/native-lifecycle.js'

const call=(tool,args)=>({tool,args})
const latestTool=body=>body.messages.at(-1)?.role==='tool'?body.messages.findLast(row=>row.role==='assistant')?.tool_calls?.at(-1)?.function?.name:undefined
const settle=(events,extra={})=>call('resident_router_settle',{eventIds:events.map(e=>e.id),operationId:'settle:'+events.map(e=>e.id).join(','),...extra})
const assessedContext=body=>{
 const line=requestText(body).flatMap(text=>text.split('\n')).findLast(text=>text.startsWith('{')&&text.includes('"assessedOutcome":'))
 assert.ok(line,'Router tool turn has the current assessment and event bindings')
 return JSON.parse(line)
}
const answer='已经核实两种导入格式。'
const finalAnswer='两种导入格式都核实了。'
const principle='先核实两种格式，再结案。'

test('Router stays responsive through both stages, discards a stale decision and sends only the checked reply', {timeout:nativeTestTimeout(45000)},async t=>{
 const reviewing=Promise.withResolvers(),deciding=Promise.withResolvers(),releaseReview=Promise.withResolvers(),releaseDecision=Promise.withResolvers()
 t.after(()=>{releaseReview.resolve();releaseDecision.resolve()})
 let source,reviewCalls=0,decisionCalls=0,assessment,applied
 const handled=new Set()
 const h=await residentRouterHost(t,async body=>{
  const texts=requestText(body),system=texts.join('\n'),tools=requestTools(body),last=latestTool(body)
  if(system.includes('NIGHT_ROUTER_OUTCOME_REVIEW')){
   assert.deepEqual(tools,[]);assert.match(system,new RegExp(principle));assert.match(system,/核查两种导入格式/)
   reviewCalls++;reviewing.resolve();await releaseReview.promise
   return {text:JSON.stringify({met:['两种格式均有核对记录'],gaps:[{item:'额外截图不在验收范围',nextStep:'如另有要求再截图'}]})}
  }
  if(system.includes('NIGHT_ROUTER_OUTCOME_DECIDE')){
   assert.deepEqual(tools,[]);assert.match(system,/两种格式均有核对记录/);assert.match(system,/删除重复未确认/)
   const round=++decisionCalls
   deciding.resolve();await releaseDecision.promise
   return {text:JSON.stringify({action:'reply',text:round===1?'旧工作原则下的答复，不应发出。':answer})}
  }
  if(tools.includes('task_result')){
   if(last==='task_result')return {text:'Work done'}
   return call('task_result',{decision:{action:'complete',summary:'导入格式已核实。',evidence:['两种格式均有核对记录'],limitations:['不相关的内部环境说明。']}})
  }
  const events=requestEnvelope(body,'Router 请求：')?.events
  if(!events||last==='resident_router_settle')return {text:'Done'}
  const fresh=events.find(event=>event.source)
  const result=events.find(event=>event.kind==='task.completed')
  if(result){
   assessment=result.outcomeAssessment
   assert.equal(assessment?.decision.text,answer)
   const context=assessedContext(body)
   assert.equal(context.assessedOutcome.eventId,result.id)
   assert.equal(context.assessedOutcome.action,'reply')
   assert.match(system,/本轮为 reply/)
   if(last==='resident_router_reply'){applied=true;return settle(events)}
   const [target]=context.taskOutcomeReplies
   assert.equal(target.outcomeEventId,result.taskEventId)
   return call('resident_router_reply',{...target,operationId:'send-checked-result',text:finalAnswer})
  }
  if(fresh?.source.messageId==='work'){
   source=fresh
   if(last==='resident_task_plan')return settle(events)
   return call('resident_task_plan',{operationId:'plan',sourceId:source.sourceId,messageVersion:source.messageVersion,tasks:[
    {taskId:'import-check',title:'核查导入',objective:'核查两种导入格式',requirements:['两种格式均须验证'],handoff:'核查两种导入格式。'}],dependencies:[]})
  }
  if(fresh){
   handled.add(fresh.source.messageId)
   return settle(events,{noTaskDispositions:[{eventId:fresh.id,sourceQuote:fresh.source.text,outcome:'context-only',reason:'Independent background'}]})
  }
  return settle(events)
 },{config:{globalRouter:true,asyncOutcomeAssessment:true},strictModelDecisions:true})
 const paths=h.host.ctx.runtimePaths,existing=await readRouterPrinciples(paths)
 await saveRouterPrinciples(paths,{text:principle,expectedVersion:existing.version})
 await h.receive(channelMessage('work',{text:'核查两种导入格式。'}))
 await reviewing.promise
 assert.equal(decisionCalls,0)
 await h.receive(channelMessage('during-review'));await eventually(()=>handled.has('during-review'),'Router stays responsive during review')
 assert.equal(h.sent.length,0)
 releaseReview.resolve();await deciding.promise
 await h.receive(channelMessage('during-decision'));await eventually(()=>handled.has('during-decision'),'Router stays responsive during decision')
 assert.equal(h.sent.length,0)
 const current=await readRouterPrinciples(paths)
 await saveRouterPrinciples(paths,{text:principle+' 使用最新规则。',expectedVersion:current.version})
 releaseDecision.resolve()
 await eventually(()=>applied,'Router submitted background decision')
 await h.service.whenIdle()
 assert.equal(reviewCalls,2);assert.equal(decisionCalls,2)
 assert.deepEqual(h.sent.map(x=>x.text),[finalAnswer])
})

for(const noNewPath of [false,true])test(noNewPath?'Router reports a remaining gap without reopening when no new evidence path exists':'missing requirement makes Router continue the same goal and cannot send a premature reply', {timeout:nativeTestTimeout(45000)},async t=>{
 const finalText=noNewPath?'格式 A 已通过，格式 B 缺少样本，无法确认。':'两种格式都通过了。'
 let source,rounds=0,firstTried=false,sentFinal=false,closeoutRetried=false
 const reviewed=new Set(),decided=new Set()
 const h=await residentRouterHost(t,body=>{
  const texts=requestText(body).join('\n'),last=latestTool(body),tools=requestTools(body)
  if(texts.includes('NIGHT_ROUTER_OUTCOME_REVIEW')){
   const input=JSON.parse(body.messages.at(-1).content)
   reviewed.add(input.eventId)
   assert.match(texts,/两种格式/)
   assert.match(texts,/换个说法重查同一来源不算新路径/)
   if(reviewed.size===2)assert.match(input.workHandoff,/运行格式 B 的验收/)
   return {text:JSON.stringify(input.result.summary==='只验了格式 A。'?{met:['格式 A 已验'],gaps:[{item:'格式 B 还没有验收',nextStep:'运行格式 B 的验收'}]}:noNewPath?{met:['格式 A 已验'],gaps:[{item:'格式 B 缺少样本',nextStep:''}]}:{met:['两种格式都已通过'],gaps:[]})}
  }
  if(texts.includes('NIGHT_ROUTER_OUTCOME_DECIDE')){
   const input=JSON.parse(body.messages.at(-1).content)
   decided.add(input.eventId)
   if(input.review.gaps.some(gap=>gap.nextStep))return {text:JSON.stringify({action:'continue',taskId:'two-formats',handoff:'运行格式 B 的验收。'})}
   assert.match(texts,/审查没有找到可执行的补查步骤/)
   if(noNewPath&&!texts.includes('上次动作与审查矛盾'))
    return {text:JSON.stringify({action:'continue',taskId:'two-formats',handoff:'运行格式 B 的验收。'})}
   if(noNewPath)closeoutRetried=true
   return {text:JSON.stringify({action:noNewPath?'blocked':'reply',text:finalText})}
  }
  if(tools.includes('task_result')){
   if(last==='task_result')return {text:'Work finished'}
   rounds++
   if(rounds>1)assert.match(texts,/运行格式 B 的验收/)
   return call('task_result',{decision:{action:'complete',summary:rounds===1?'只验了格式 A。':noNewPath?finalText:'两种格式都通过验收。',evidence:[],limitations:[]}})
  }
  const events=requestEnvelope(body,'Router 请求：')?.events
  if(!events||last==='resident_router_settle'&&!String(body.messages.at(-1).content).includes('ROUTER_OUTCOME_ACTION_REQUIRED'))return {text:'Done'}
  const result=events.find(row=>row.outcomeAssessment)
  if(result){
   const reply=()=>call('resident_router_reply',{operationId:'reply-'+result.id,sourceId:source.sourceId,messageVersion:source.messageVersion,
    outcomeEventId:result.taskEventId,text:result.outcomeAssessment.decision.text??'还有很多未确认，暂不下结论。'})
   if(result.outcomeAssessment.decision.action==='continue'){
    const {assessedOutcome,taskOutcomeReplies}=assessedContext(body)
    assert.equal(taskOutcomeReplies,undefined,'a continuation must not present reply arguments')
    if(last==='resident_task_action'){
     assert.equal(assessedOutcome.actionRecorded,true)
     assert.equal(assessedOutcome.eventId,result.id)
     assert.match(texts,/已经有持久回执/)
     return settle(events)
    }
    assert.deepEqual(assessedOutcome,{eventId:result.id,taskEventId:result.taskEventId,action:'continue',taskId:'two-formats',sourceId:source.sourceId,messageVersion:source.messageVersion})
    assert.match(texts,/本轮为 continue[^\n]+resident_task_action/)
    if(!firstTried){firstTried=true;return reply()}
    if(last==='resident_router_reply'){
     assert.match(body.messages.at(-1).content,/ROUTER_OUTCOME_ASSESSMENT_SCOPE/)
     return settle(events)
    }
    assert.match(body.messages.at(-1).content,/ROUTER_OUTCOME_ACTION_REQUIRED/)
    return call('resident_task_action',{operationId:'continue',taskId:assessedOutcome.taskId,kind:'reopen',sameGoal:true,sourceId:assessedOutcome.sourceId,messageVersion:assessedOutcome.messageVersion,handoff:'运行格式 B 的验收。',expectedRequirementRevision:1,expectedControlRevision:1})
   }
   if(last==='resident_router_reply'){sentFinal=true;return settle(events)}
   return reply()
  }
  const fresh=events.find(row=>row.source)
  if(fresh?.source.messageId==='work'){
   source=fresh
   if(last==='resident_task_plan')return settle(events)
   return call('resident_task_plan',{operationId:'plan-both',sourceId:source.sourceId,messageVersion:source.messageVersion,tasks:[
    {taskId:'two-formats',title:'验收两种格式',objective:'验收两种格式',requirements:['格式 A','格式 B'],handoff:'验收两种格式。'}],dependencies:[]})
  }
  return settle(events)
 },{config:{globalRouter:true,asyncOutcomeAssessment:true},strictModelDecisions:true})
 await h.receive(channelMessage('work',{text:'验收两种格式，做完告诉我。'}))
 await eventually(()=>sentFinal,'Router resumes original Work and sends only final result')
 await h.service.whenIdle()
 assert.equal(rounds,2)
 assert.equal(closeoutRetried,noNewPath)
 assert.equal(reviewed.size,2);assert.deepEqual(decided,reviewed)
 assert.deepEqual(h.sent.map(x=>x.text),[finalText])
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
  if(text.includes('NIGHT_ROUTER_OUTCOME_DECIDE')){
   assert.match(text,/原目标适合拆分时选 delegate/)
   const {review}=JSON.parse(body.messages.at(-1).content)
   return {text:JSON.stringify(review.gaps.length?{action:'delegate',handoff:scope}:{action:'reply',text:final})}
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
  const result=events.find(event=>event.outcomeAssessment)
  if(result?.outcomeAssessment.decision.action==='delegate'){
   const {assessedOutcome,taskOutcomeReplies}=assessedContext(body)
   assert.equal(assessedOutcome.action,'delegate')
   assert.equal(assessedOutcome.eventId,result.id)
   assert.equal(taskOutcomeReplies,undefined)
   if(last==='resident_task_plan'){
    assert.equal(assessedOutcome.actionRecorded,true)
    assert.match(text,/已经有持久回执/)
    return settle(events)
   }
   assert.equal(assessedOutcome.sourceId,source.sourceId)
   assert.equal(assessedOutcome.messageVersion,source.messageVersion)
   assert.match(text,/本轮为 delegate[^\n]+resident_task_plan/)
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


for(const action of ['continue','delegate'])test('cold restart settles a committed assessment '+action+' without replay', {timeout:nativeTestTimeout(45000)},async t=>{
 const committed=Promise.withResolvers(),release=Promise.withResolvers()
 t.after(()=>release.resolve())
 const nextTaskId=action==='continue'?'original':'verification'
 let source,initialRuns=0,followUpRuns=0,actionCalls=0
 const h=await residentRouterHost(t,body=>{
  const text=requestText(body).join('\n'),last=latestTool(body),tools=requestTools(body)
  if(text.includes('NIGHT_ROUTER_OUTCOME_REVIEW')){
   const {result}=JSON.parse(body.messages.at(-1).content)
   return {text:JSON.stringify(result.summary==='格式 B 未验证。'?{met:[],gaps:[{item:'缺格式 B 的结果',nextStep:'核对格式 B'}]}:{met:['格式 B 已验证'],gaps:[]})}
  }
  if(text.includes('NIGHT_ROUTER_OUTCOME_DECIDE')){
   const {review}=JSON.parse(body.messages.at(-1).content)
   return {text:JSON.stringify(review.gaps.length?{action,handoff:'核对格式 B。',...action==='continue'?{taskId:'original'}:{}}:{action:'reply',text:'格式 B 已验证。'})}
  }
  if(tools.includes('task_result')){
   if(last==='task_result')return {text:'Done'}
   const followUp=text.includes('核对格式 B。')
   if(followUp)followUpRuns++;else initialRuns++
   return call('task_result',{decision:{action:'complete',summary:followUp?'格式 B 已验证。':'格式 B 未验证。',evidence:[],limitations:[]}})
  }
  const events=requestEnvelope(body,'Router 请求：')?.events
  if(!events||last==='resident_router_settle')return {text:'Done'}
  const result=events.find(event=>event.outcomeAssessment)
  const plan=(taskId,handoff)=>call('resident_task_plan',{operationId:'plan-'+taskId,sourceId:source.sourceId,
   messageVersion:source.messageVersion,tasks:[{taskId,title:'验证两种格式',objective:'验证两种格式',requirements:[],handoff}],dependencies:[]})
  if(result?.outcomeAssessment.decision.action==='reply'){
   if(last==='resident_router_reply')return settle(events)
   return call('resident_router_reply',{operationId:'reply-'+result.id,sourceId:source.sourceId,messageVersion:source.messageVersion,outcomeEventId:result.taskEventId,text:'格式 B 已验证。'})
  }
  if(result){
   if(['resident_task_action','resident_task_plan'].includes(last))return settle(events)
   actionCalls++
   return action==='delegate'?plan(nextTaskId,'核对格式 B。'):call('resident_task_action',{
    operationId:'continue',taskId:nextTaskId,kind:'reopen',sameGoal:true,sourceId:source.sourceId,messageVersion:source.messageVersion,handoff:'核对格式 B。',expectedRequirementRevision:1,expectedControlRevision:1})
  }
  const fresh=events.find(event=>event.source)
  if(fresh?.source.messageId==='work'){
   source=fresh
   return last==='resident_task_plan'?settle(events):plan('original','验证两种格式。')
  }
  return settle(events)
 },{config:{globalRouter:true,asyncOutcomeAssessment:true},strictModelDecisions:true,wrapStore:store=>({...store,async command(request){
  const receipt=await store.command(request)
  if(['router.task-action','router.plan'].includes(request.kind)&&request.args.assessmentRef){
   committed.resolve(request.args.assessmentRef)
   await release.promise
  }
  return receipt
 }})})
 await h.receive(channelMessage('work',{text:'验收两种格式，做完告诉我。'}))
 const ref=await committed.promise
 const agent=h.host.ctx.agents.get(GLOBAL_ROUTER_SESSION),closing=h.close()
 try{await eventually(()=>agent.lifecycle.signal.aborted,'Router stops before receiving the durable action receipt')}
 finally{release.resolve();await closing}
 await h.restart()
 await eventually(()=>h.sent.length===1,'follow-up finishes and sends the final reply')
 await h.service.whenIdle()
 const [prior]=await h.query('router.batch-events',{conversationId:ref.conversationId,eventIds:[ref.eventId]})
 assert.equal(prior.state,'consumed')
 assert.equal(prior.sharedHold,undefined)
 assert.equal(prior.outcomeDisposition.kind,'router-continued')
 assert.equal(actionCalls,1)
 assert.equal(initialRuns,1)
 assert.equal(followUpRuns,1)
 assert.deepEqual(h.sent.map(x=>x.text),['格式 B 已验证。'])
})

test('assessment retries itself after both a short delay and a cooldown', async t=>{
 const timers=new Map(),queued=new Map(),wakes=[],delays=[]
 const h=await residentRouterHost(t,()=>({text:'Idle'}))
 const task={id:'pending-result',trackOutcome:true}
 const ctx={get:name=>name==='runtimePaths'?h.host.ctx.runtimePaths:{createDeadlineQueue:()=>({
   has:id=>queued.has(id),
   enqueue:(id,spec)=>queued.set(id,spec),
   close:async()=>queued.clear()
 })}}
 const service=createRouterOutcomeAssessment({ctx,models:()=>({}),command:async()=>{},query:async()=>({key:'evidence'}),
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
 await failReview();await expire()
 assert.deepEqual(delays,[1000,120000])
 assert.deepEqual(wakes,['room','room'])
 await failReview();await service.close()
 assert.equal(timers.size,0)
})

test('a Work result can start review and send its reply while self-check inference is waiting',{timeout:nativeTestTimeout(45000)},async t=>{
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
   workEntered.resolve();await finishWork.promise
   return call('task_result',{decision:{action:'complete',summary:'已完成检查。',evidence:[],limitations:[]}})
  }
  const events=requestEnvelope(body,'Router 请求：')?.events
  if(!events||last==='resident_router_settle')return {text:'Done'}
  if(events.some(row=>row.kind==='router.self-check')){
   checkAttempts++;checkEntered.resolve();await finishCheck.promise;finishedCheck=true
   return settle(events)
  }
  const outcome=events.find(row=>row.outcomeAssessment)
  if(outcome){
   if(last==='resident_router_reply')return settle(events)
   return call('resident_router_reply',{operationId:outcome.taskEventId,sourceId:source.sourceId,messageVersion:source.messageVersion,
    outcomeEventId:outcome.taskEventId,text:outcome.outcomeAssessment.decision.text})
  }
  source=events.find(row=>row.source)??source
  if(last==='resident_task_plan'||!source)return settle(events)
  return call('resident_task_plan',{operationId:'foreground-work',sourceId:source.sourceId,messageVersion:source.messageVersion,tasks:[
   {taskId:'foreground-work',title:'核对结果',objective:'核对结果',requirements:[],handoff:'核对完成后回报。'}],dependencies:[]})
 },{config:{globalRouter:true,asyncOutcomeAssessment:true},strictModelDecisions:true})
 await h.receive(channelMessage('foreground-work',{text:'核对完成之后回复我。'}))
 await workEntered.promise
 await h.service.routerSelfCheck(Date.now())
 await h.service.routerSelfCheck((await h.query('router.self-check.clock')).nextAt)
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
 assert.equal(reviewed,1);assert.equal(decided,1)
 finishCheck.resolve()
 await h.service.whenIdle()
 assert.ok(checkAttempts>=2)
 assert.equal(h.sent.filter(row=>row.text===sentText).length,1)
})

test('ready outcome behind 30 parked outcomes is reviewed, and a stale notification freeze is retried', {timeout:nativeTestTimeout(45000)},async t=>{
 let source,seeded=false,blockedFreeze=false,inserted=0,reran=false,sawStale=false
 const message=channelMessage('work',{text:'核对样品，完成后回复。'})
 const reviewState=[]
 const h=await residentRouterHost(t,body=>{
  const texts=requestText(body).join('\n'),tools=requestTools(body),last=latestTool(body)
  if(texts.includes('NIGHT_ROUTER_OUTCOME_REVIEW')){
   const input=JSON.parse(body.messages.at(-1).content)
   reviewState.push(input.title)
   return {text:JSON.stringify({met:['已核对样品'],gaps:[]})}
  }
  if(texts.includes('NIGHT_ROUTER_OUTCOME_DECIDE')){
   const input=JSON.parse(body.messages.at(-1).content)
   return {text:JSON.stringify({action:'reply',text:input.title==='新标题'?'已按最新要求核对样品。':'过时答复，不应发送。'})}
  }
  if(tools.includes('task_result')){
   if(last==='task_result')return {text:'Work done'}
   return call('task_result',{decision:{action:'complete',summary:'样品已核对。',evidence:[],limitations:[]}})
  }
  const events=requestEnvelope(body,'Router 请求：')?.events
  if(!events||last==='resident_router_settle')return {text:'Done'}
  const outcome=events.find(row=>row.outcomeAssessment)
  if(outcome){
   if(last==='resident_router_reply'){
    if(outcome.outcomeAssessment.decision.text.startsWith('过时')){
     sawStale=true
     assert.match(body.messages.at(-1)?.content,/ROUTER_OUTCOME_ASSESSMENT_STALE/)
    }else reran=true
    return settle(events)
   }
   return call('resident_router_reply',{operationId:outcome.taskEventId,sourceId:source.sourceId,messageVersion:source.messageVersion,
    outcomeEventId:outcome.taskEventId,text:outcome.outcomeAssessment.decision.text})
  }
  source=events.find(row=>row.source)??source
  if(last==='resident_task_plan')return settle(events)
  return call('resident_task_plan',{operationId:'plan-sample',sourceId:source.sourceId,messageVersion:source.messageVersion,tasks:[
   {taskId:'sample',title:'核对样品',objective:'核对样品',requirements:[],handoff:'核对样品。'}],dependencies:[]})
 },{config:{globalRouter:true,asyncOutcomeAssessment:true},strictModelDecisions:true,wrapStore:store=>({...store,
  query:args=>args.kind==='router.assessment-input'&&args.eventId.startsWith('parked-')?
   Promise.resolve({key:'parked'}):store.query(args),
  async command(request){
   if(request.kind==='task.complete'&&!seeded){
    seeded=true
    const conversationId=h.host.ctx.channels.identity(message).sessionId
    const {version:principlesVersion}=await readRouterPrinciples(h.host.ctx.runtimePaths)
    const db=new DatabaseSync(join(h.host.ctx.runtimePaths.state,'tasks.sqlite'))
    try{
     const write=db.prepare('INSERT INTO dynamic_router_inbox(id,body) VALUES (?,?)')
     for(let i=0;i<30;i++){
      const id='parked-'+i
      write.run(id,JSON.stringify({id,eventId:id,conversationId,kind:'task.completed',state:'pending',trackOutcome:true,
       taskId:'parked',createdAt:new Date().toISOString(),outcomeAssessment:{key:'parked',principlesVersion,decision:{action:'wait'}}}))
      inserted++
     }
    }finally{db.close()}
   }
   if(request.kind==='notification.prepare'&&request.args.assessmentRef&&!blockedFreeze){
    // Simulate a relevant task change after the Router's check, at the last
    // possible point before the durable transaction. The outcome remains live.
    blockedFreeze=true
    const db=new DatabaseSync(join(h.host.ctx.runtimePaths.state,'tasks.sqlite'))
    try{db.prepare("UPDATE dynamic_tasks SET body=json_set(body,'$.title','新标题') WHERE id=?").run('sample')}
    finally{db.close()}
    await assert.rejects(store.command(request),{code:'ROUTER_OUTCOME_ASSESSMENT_STALE'})
    throw Object.assign(new Error('ROUTER_OUTCOME_ASSESSMENT_STALE'),{code:'ROUTER_OUTCOME_ASSESSMENT_STALE'})
   }
   return store.command(request)
  }
 })})
 await h.receive(message)
 await eventually(()=>reran,'later outcome gets a fresh review and freezes only the current answer')
 await h.service.whenIdle()
 assert.equal(inserted,30)
 assert.equal(sawStale,true)
 assert.deepEqual(reviewState,['核对样品','新标题'])
 assert.deepEqual(h.sent.map(x=>x.text),['已按最新要求核对样品。'])
})


test('unchanged oversized evidence is recorded and not sent to a provider or retried',async t=>{
 const timers=[],queued=new Map(),failures=[]
 let evidence={key:'oversized',evidence:{text:'x'.repeat(256*1024+1)}}
 const event={id:'outcome',trackOutcome:true}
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
 assert.equal(await service.ready('room',event),false)
 assert.equal(queued.size,0)
 assert.equal(event.outcomeAssessment.decision.action,'unavailable')
 assert.deepEqual(new Set(failures),new Set(['ROUTER_ASSESSMENT_INPUT_TOO_LARGE']))
 evidence={key:'reduced',evidence:{text:'short enough'}}
 assert.equal(await service.ready('room',event),false)
 assert.ok(queued.has(event.id))
})

test('Router resumes the admitted outcome past page one before another channel after restart',{timeout:nativeTestTimeout(45000)},async t=>{
 const entered=Promise.withResolvers(),release=Promise.withResolvers()
 t.after(()=>release.resolve())
 const message=channelMessage('restart-work',{text:'核查后回复。'})
 const second=channelMessage('other-first',{conversationId:'second-room',text:'Other conversation'})
 let otherScope,otherHandled=false
 const order=[]
 let source,ending=false,resumed=false,submitted=false,seeded=false,eventId
 const h=await residentRouterHost(t,async body=>{
  const prompt=requestText(body).join('\n'),tools=requestTools(body),last=latestTool(body)
  if(prompt.includes('NIGHT_ROUTER_OUTCOME_REVIEW'))return {text:'{"met":["已核查"],"gaps":[]}'}
  if(prompt.includes('NIGHT_ROUTER_OUTCOME_DECIDE'))return {text:'{"action":"reply","text":"核查完成。"}'}
  if(tools.includes('task_result'))return last==='task_result'?{text:'Done'}:call('task_result',{decision:{action:'complete',summary:'已核查。',evidence:[],limitations:[]}})
  const events=requestEnvelope(body,'Router 请求：')?.events
  if(!events||last==='resident_router_settle')return {text:'Done'}
  const outcome=events.find(row=>row.outcomeAssessment)
  if(outcome){
   eventId=outcome.id
   if(!ending){
    entered.resolve()
    await release.promise
    return {text:'旧连接已关闭'}
   }
   if(!resumed&&/继续处理未完成的事项/.test(prompt)){resumed=true;order.push('resumed')}
   if(last==='resident_router_reply'){submitted=true;return settle(events)}
   return call('resident_router_reply',{operationId:outcome.taskEventId,sourceId:source.sourceId,messageVersion:source.messageVersion,
    outcomeEventId:outcome.taskEventId,text:outcome.outcomeAssessment.decision.text})
  }
  const other=events.find(row=>row.source?.messageId==='other-first')
  if(other){
   if(!otherHandled){otherHandled=true;order.push('other')}
   return settle(events,{noTaskDispositions:[{eventId:other.id,sourceQuote:other.source.text,outcome:'context-only',reason:'Other user message'}]})
  }
  source=events.find(row=>row.source)??source
  if(last==='resident_task_plan')return settle(events)
  return call('resident_task_plan',{operationId:'restart-plan',sourceId:source.sourceId,messageVersion:source.messageVersion,tasks:[
   {taskId:'restart-check',title:'核查',objective:'核查',requirements:[],handoff:'核查。'}],dependencies:[]})
 },{config:{globalRouter:true,asyncOutcomeAssessment:true},strictModelDecisions:true,wrapStore:store=>({...store,
  query:async args=>{
   if(args.kind==='router.pending-conversations'){
    const rows=await store.query(args)
    return rows.sort((a,b)=>Number(b===otherScope)-Number(a===otherScope))
   }
   if(args.kind==='router.assessment-input'&&args.eventId.startsWith('restart-parked-'))return {key:'parked'}
   return store.query(args)
  },
  async command(request){
   if(request.kind==='task.complete'&&!seeded){
    seeded=true
    const conversationId=h.host.ctx.channels.identity(message).sessionId
    const {version:principlesVersion}=await readRouterPrinciples(h.host.ctx.runtimePaths)
    const db=new DatabaseSync(join(h.host.ctx.runtimePaths.state,'tasks.sqlite'))
    try{
     const write=db.prepare('INSERT INTO dynamic_router_inbox(id,body) VALUES (?,?)')
     for(let i=0;i<30;i++){
      const id='restart-parked-'+i
      write.run(id,JSON.stringify({id,eventId:id,conversationId,kind:'task.completed',state:'pending',trackOutcome:true,
       taskId:'parked',createdAt:new Date().toISOString(),outcomeAssessment:{key:'parked',principlesVersion,decision:{action:'wait'}}}))
     }
    }finally{db.close()}
   }
   return store.command(request)
  }
 })})
 await h.receive(message)
 await entered.promise
 await h.receive(second)
 otherScope=h.host.ctx.channels.identity(second).sessionId
 const agent=h.host.ctx.agents.get(GLOBAL_ROUTER_SESSION)
 const closing=h.close()
 try{await eventually(()=>agent.lifecycle.signal.aborted,'shutdown interrupts the exact admitted Router turn')}
 finally{ending=true;release.resolve();await closing}
 await h.restart()
 await eventually(()=>submitted,'the admitted outcome resumes from its exact checkpoint')
 await h.service.whenIdle()
 const conversationId=h.host.ctx.channels.identity(message).sessionId
 assert.equal(resumed,true)
 assert.deepEqual(order,['resumed','other'])
 const [settled]=await h.query('router.batch-events',{conversationId,eventIds:[eventId]})
 assert.equal(settled.state,'consumed')
 assert.deepEqual(h.sent.map(row=>row.text),['核查完成。'])
})

test('an aged outcome waiting for assessment cannot advance a newer user message in its scope',
 {timeout:nativeTestTimeout(45000)},async t=>{
 const entered=Promise.withResolvers(),release=Promise.withResolvers(),order=[]
 t.after(()=>release.resolve())
 const front=channelMessage('front',{conversationId:'front-room'})
 const older=channelMessage('older',{conversationId:'older-room'})
 const newer=channelMessage('newer',{conversationId:'newer-room'})
 const h=await residentRouterHost(t,async body=>{
  const events=requestEnvelope(body,'Router 请求：')?.events
  if(!events||latestTool(body)==='resident_router_settle')return {text:'Done'}
  const event=events[0]
  assert.ok(event.source,'parked result must not reach the model')
  order.push(event.source.messageId)
  if(event.source.messageId==='front'){entered.resolve();await release.promise}
  return settle(events,{noTaskDispositions:events.map(({id,source})=>({
   eventId:id,sourceQuote:source.text,outcome:'context-only',reason:'Only context'}))})
 },{config:{globalRouter:true,asyncOutcomeAssessment:true},strictModelDecisions:true,
  wrapStore:store=>({...store,query:args=>args.kind==='router.assessment-input'&&args.eventId==='parked-queue-head'
   ?Promise.resolve({key:'parked'}):store.query(args)})})
 await h.receive(front)
 await entered.promise
 await h.receive(older)
 await h.receive(newer)
 const conversationId=h.host.ctx.channels.identity(newer).sessionId
 const {version:principlesVersion}=await readRouterPrinciples(h.host.ctx.runtimePaths)
 const db=new DatabaseSync(join(h.host.ctx.runtimePaths.state,'tasks.sqlite'))
 const id='parked-queue-head'
 try{db.prepare('INSERT INTO dynamic_router_inbox(id,body) VALUES (?,?)').run(id,JSON.stringify({
  id,eventId:id,conversationId,kind:'task.completed',state:'pending',trackOutcome:true,taskId:'parked',
  createdAt:new Date(Date.now()-120000).toISOString(),
  outcomeAssessment:{key:'parked',principlesVersion,decision:{action:'wait'}}
 }))}finally{db.close()}
 release.resolve()
 await h.service.whenIdle()
 assert.deepEqual(order,['front','older','newer'])
 const [parked]=await h.query('router.batch-events',{conversationId,eventIds:[id]})
 assert.equal(parked.state,'pending')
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
 const events=Array.from({length:6},(_,i)=>({id:'review-'+i,trackOutcome:true}))
 assert.ok((await Promise.all(events.map(event=>worker.ready('one-router',event)))).every(value=>value===false))
 await eventually(()=>started.size===events.length,'all six reviews reached the model before release')
 gate.resolve()
 await eventually(()=>recorded.size===events.length,'all six decisions were recorded')
 await worker.close()
})
