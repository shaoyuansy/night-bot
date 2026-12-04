import assert from 'node:assert/strict'
import test from 'node:test'
import {channelMessage,eventually,requestEnvelope,requestText,requestTools,residentRouterHost} from './fixtures/resident-router-host.js'
import {nativeTestTimeout} from './fixtures/native-lifecycle.js'

test('live channel status check delegates to an isolated lookup without supplementing or concluding the existing execution',{timeout:nativeTestTimeout(45000)},async t=>{
 const running=Promise.withResolvers(),release=Promise.withResolvers()
 t.after(()=>release.resolve())
 const steps=new Map(),taskId='progress-original-task',answer='The task is still running. No intermediate result has been verified.'
 let h,executionCalls=0,progressPrompt,lookupId,lookupCalls=0
 h=await residentRouterHost(t,async body=>{
  const tools=requestTools(body),texts=requestText(body)
  assert.ok(texts.every(text=>!text.includes('NIGHT_ROUTER_TASK_LOOKUP_SELECT')), 'Host does not select the task')
  if(texts.some(text=>text.includes('NIGHT_ROUTER_TASK_LOOKUP。'))){
   lookupCalls++;assert.deepEqual(tools,[])
   return {text:JSON.stringify({summary:answer,limitations:[]})}
  }
  if(tools.includes('task_result')){
   executionCalls++
   return {tool:'task_result',args:{decision:{action:'complete',summary:'The original work was finished.',evidence:['Fixture run ended'],limitations:[]}},beforeFinish:async()=>{running.resolve();await release.promise}}
  }
  if(!tools.includes('resident_router_settle'))return {text:'No action'}
  const packet=requestEnvelope(body,'Router 请求：'),event=packet.events.find(e=>e.source)
  const key=event?.source.messageId??packet.events[0].id,step=steps.get(key)??0
  steps.set(key,step+1)
  const settle=dispositions=>({tool:'resident_router_settle',args:{operationId:'settle-'+key,eventIds:packet.events.map(e=>e.id),...dispositions?{noTaskDispositions:dispositions}:{}}})
  if(key==='work'&&step===0)return {tool:'resident_task_plan',args:{operationId:'start-work',sourceId:event.sourceId,messageVersion:event.messageVersion,
   tasks:[{taskId,title:'Original fixture work',objective:'Finish original work',handoff:'Finish the original fixture work, then tell the requester.',requirements:[]}],dependencies:[]}}
  const lookup=packet.events.find(e=>e.kind==='router.lookup.completed')?.lookupResult
  if(lookup){
   assert.equal(lookup.snapshots,undefined);assert.equal(lookup.activities,undefined)
   assert.match(texts.join(' '),/回执不是新交办，也不限制原提问/u)
   if(step===0)return {tool:'resident_router_reply',args:{sourceId:lookup.sourceId,messageVersion:lookup.messageVersion,operationId:'status-answer',text:lookup.summary,replyPurpose:'task-update'}}
   if(step===1)return settle()
   return {text:'Result delivered.'}
  }
  if(key==='ask'){
   const source={sourceId:event.sourceId,messageVersion:event.messageVersion}
   if(step===0){
    progressPrompt=JSON.stringify(body.messages.filter(row=>row.role==='system'))
    return {tool:'resident_task_lookup_context',args:{kind:'search',keywords:['Original fixture work']}}
   }
   if(step===1){
    const context=JSON.parse(body.messages.at(-1).content)
    assert.deepEqual(context.tasks.map(task=>task.taskId),[taskId])
    return {tool:'resident_task_lookup_async',args:{...source,operationId:'lookup-status',taskIds:[taskId]}}
   }
   if(step===2){
    lookupId=JSON.parse(body.messages.at(-1).content).lookupId
    return settle([{eventId:event.id,outcome:'async-query',lookupId,sourceQuote:event.source.text,reason:'Delegated read-only status query'}])
   }
   return {text:'Status question settled.'}
  }
  if(step<2)return settle()
  return {text:'Settled.'}
 },{strictModelDecisions:true})
 try{
  await h.receive(channelMessage('work',{text:'Please finish this work.'}))
  await eventually(()=>executionCalls===1,'the original execution model is running',t.signal)
  await running.promise
  const before=await h.query('task.get',{taskId})
  assert.equal(before.status,'active')
  assert.equal(before.drained,false)
  await h.receive(channelMessage('ask',{text:'这个对接还能继续吗？'}))
  await eventually(()=>h.sent.some(row=>row.text===answer),'Router channels the read-only answer',t.signal)
  assert.match(progressPrompt,/resident_task_lookup_context 读本会话成功回执或分页搜索/u)
  assert.match(progressPrompt,/带准确 taskIds 调用 resident_task_lookup_async/u)
  assert.doesNotMatch(progressPrompt,/只调用resident_task_lookup_async|不亲自查询或查目录/u)
  assert.ok(progressPrompt.includes('答原任务进展、实际卡点和能否继续'))
  assert.ok(progressPrompt.includes('成功回执和适用 Skill'))
  assert.ok(progressPrompt.includes('列表没看到不等于具体目标没权限'))
  assert.ok(progressPrompt.includes('不要求对方重说或确认实现细节'))
  assert.equal(lookupCalls,1)
  assert.match(progressPrompt,/明确要求执行、requiresFullRead=false/u)
  assert.equal(h.results.some(row=>row.name==='resident_task_query'),false)
  assert.equal(h.results.some(row=>row.name==='resident_task_action'),false)
  const after=await h.query('task.get',{taskId})
  assert.deepEqual(after,before,'a progress question adds no requirement, wake, revision, or completion')
  assert.equal(executionCalls,1)
 } finally { release.resolve() }
 await eventually(async()=> (await h.query('task.get',{taskId}))?.status==='completed','only original work completes the task',t.signal)
})

test('related investigation starts independently; explicit replacement alone changes the running goal',{timeout:nativeTestTimeout(45000)},async t=>{
 const initial=Promise.withResolvers(),release=Promise.withResolvers()
 t.after(()=>release.resolve())
 const originalId='original-feature',investigationId='independent-test-investigation'
 const steps=new Map()
 let h,originalTurns=0,investigationTurns=0,prompt
 h=await residentRouterHost(t,async body=>{
  const tools=requestTools(body)
  if(tools.includes('task_result')){
   const task=body.messages.flatMap(row=>typeof row.content==='string'?[row.content]:Array.isArray(row.content)?row.content.map(part=>part.text??''):[]).map(text=>{
    try{return JSON.parse(text)?.task}catch{return null}
   }).findLast(Boolean)
   const decision={action:'complete',summary:task?.taskId===investigationId?'Independent investigation finished.':'Original execution finished.',evidence:['Fixture result'],limitations:[]}
   if(task?.taskId===originalId&&originalTurns++===0)return {tool:'task_result',args:{decision},beforeFinish:async()=>{initial.resolve();await release.promise}}
   if(task?.taskId===investigationId)investigationTurns++
   return {tool:'task_result',args:{decision}}
  }
  if(!tools.includes('resident_router_settle'))return {text:'No action'}
  const packet=requestEnvelope(body,'Router 请求：'),event=packet.events.find(e=>e.source)
  const key=event?.source.messageId??packet.events[0].id,step=steps.get(key)??0
  steps.set(key,step+1)
  const source=event?{sourceId:event.sourceId,messageVersion:event.messageVersion}:{}
  const plan=(taskId,title,refs=[])=>({tool:'resident_task_plan',args:{...source,operationId:'plan-'+key,tasks:[{taskId,title,objective:title,handoff:title,requirements:[],sourceRefs:refs}],dependencies:[]}})
  const revise=(task,quote)=>({tool:'resident_task_action',args:{...source,operationId:'revise-'+key,kind:'revise',taskId:task.taskId,
   expectedRequirementRevision:task.requirementRevision,expectedControlRevision:task.controlRevision,objective:'Investigate the dependency instead.',handoff:'Investigate the dependency instead.',...quote?{replaceActiveGoalQuote:quote}:{}}})
  if(key==='deploy'&&step===0)return plan(originalId,'Develop the original feature.')
  if(key==='investigate'&&step===0){
   prompt=JSON.stringify(body.messages.filter(row=>row.role==='system'))
   return revise(await h.query('task.get',{taskId:originalId}))
  }
  if(key==='investigate'&&step===1){
   const linked=(await h.query('task.get',{taskId:originalId})).sourceRefs[0]
   return plan(investigationId,'Investigate the unrelated test-environment failures.',[linked])
  }
  if(key==='replace'&&step===0)return revise(await h.query('task.get',{taskId:originalId}),event.source.text)
  if(body.messages.at(-1)?.role==='tool'&&body.messages.findLast(row=>row.role==='assistant')?.tool_calls?.at(-1)?.function?.name==='resident_router_settle')return {text:'Settled.'}
  if(step<4)return {tool:'resident_router_settle',args:{operationId:'settle-'+key,eventIds:packet.events.map(e=>e.id)}}
  return {text:'Done.'}
 },{strictModelDecisions:true})
 try{
  await h.receive(channelMessage('deploy',{text:'Develop the original feature.'}))
  await eventually(()=>originalTurns===1,'the original task starts',t.signal)
  await initial.promise
  const before=await h.query('task.get',{taskId:originalId}),actor=h.host.ctx.agents.get(before.sessionId)
  await h.receive(channelMessage('investigate',{text:'先排查一下测试环境为什么 502，比较急。',quotedMessage:{messageId:'deploy',senderId:'alice',text:'Develop the original feature.'}}))
  await eventually(async()=> (await h.query('task.get',{taskId:investigationId}))?.status==='completed','the second investigation completes while the original is still running',t.signal)
  assert.match(prompt,/相同对象或引用旧任务都不表示改变原目标/u)
  assert.match(prompt,/“先”或“较急”只表示优先级/u)
  assert.match(JSON.stringify(h.results.find(row=>row.name==='resident_task_action').result),/ROUTER_ACTIVE_GOAL_REPLACEMENT_REQUIRED/u)
  assert.deepEqual(await h.query('task.get',{taskId:originalId}),before)
  assert.equal(actor.lifecycle.signal.aborted,false)
  assert.equal(investigationTurns,1)
  await h.receive(channelMessage('replace',{text:'原开发任务先停止，改做依赖问题排查。'}))
  const changed=await eventually(async()=>{const value=await h.query('task.get',{taskId:originalId});return value.requirementRevision===before.requirementRevision+1&&value},'explicit replacement updates the original task',t.signal)
  assert.equal(changed.objective,'Investigate the dependency instead.')
  assert.equal(changed.sessionId,before.sessionId)
  await eventually(()=>actor.lifecycle.signal.aborted,'explicit replacement cancels the old execution',t.signal)
 }finally{release.resolve()}
 await eventually(async()=> (await h.query('task.get',{taskId:originalId}))?.status==='completed','revised task continues in the same original session',t.signal)
 assert.equal(originalTurns,2)
})

test('unlinked continuation can find and reopen the original Work, while independent work on the same project dispatches directly',{timeout:nativeTestTimeout(60000)},async t=>{
 const originalId='atlas-release',newId='atlas-accessibility',project='https://example.invalid/projects/7'
 const steps=new Map(),work=[]
 let h
 h=await residentRouterHost(t,body=>{
  const names=requestTools(body),texts=requestText(body)
  if(names.includes('task_result')){
   const input=texts.map(text=>{try{return JSON.parse(text)}catch{return null}}).findLast(row=>row?.task)
   work.push(input.task.taskId)
   return {tool:'task_result',args:{decision:{action:'complete',summary:'Fixture work recorded.',evidence:['Fixture result'],limitations:[]}}}
  }
  if(!names.includes('resident_router_settle'))return {text:'No action'}
  const packet=requestEnvelope(body,'Router 请求：'),event=packet.events.find(row=>row.source),key=event?.source.messageId??packet.events[0].id
  const step=steps.get(key)??0;steps.set(key,step+1)
  const binding={sourceId:event?.sourceId,messageVersion:event?.messageVersion}
  const settle=(extra={})=>({tool:'resident_router_settle',args:{operationId:'settle-'+key,eventIds:packet.events.map(row=>row.id),...extra}})
  const plan=(taskId,objective)=>({tool:'resident_task_plan',args:{...binding,operationId:'plan-'+key,tasks:[{taskId,title:objective,objective,handoff:objective,requirements:[]}],dependencies:[]}})
  if(body.messages.at(-1)?.role==='tool'&&body.messages.findLast(row=>row.role==='assistant')?.tool_calls?.at(-1)?.function?.name==='resident_router_settle')return {text:'Settled.'}
  if(key==='original'&&step===0)return plan(originalId,'推进 Atlas 对接验收和发版准备。')
  if(key==='project')return settle({noTaskDispositions:[{eventId:event.id,sourceQuote:project,outcome:'context-only',reason:'Only a project reference'}]})
  if(key==='continue'){
   if(step===0){
    const context=JSON.parse(texts.flatMap(text=>text.split('\n')).find(line=>line.startsWith('{"asOf":')&&line.includes('"taskMatches"')))
    assert.deepEqual(context.taskMatches,[{...binding,status:'unmatched',taskIds:[]}])
    assert.match(texts.join('\n'),/unmatched 只表示没有精确来源绑定，不表示没有原任务/u)
    assert.match(texts.join('\n'),/像接续已有工作.*resident_task_lookup_context/u)
    return {tool:'resident_task_lookup_context',args:{kind:'search',keywords:['Atlas 对接验收','发版准备']}}
   }
   const result=JSON.parse(body.messages.at(-1).content)
   if(step===1){
    assert.deepEqual(result.tasks.map(task=>task.taskId),[originalId])
    return {tool:'resident_task_query',args:{taskId:result.tasks[0].taskId,detail:'handoff'}}
   }
   if(step===2){
    const task=result.task
    assert.equal(task.taskId,originalId);assert.match(task.objective,/发版准备/u)
    return {tool:'resident_task_action',args:{...binding,operationId:'reopen-atlas',kind:'reopen',sameGoal:true,taskId:task.taskId,
     expectedRequirementRevision:task.requirementRevision,expectedControlRevision:task.controlRevision,handoff:'继续推进 Atlas 对接验证和发版准备。'}}
   }
  }
  if(key==='independent'&&step===0){
   assert.match(texts.join('\n'),/明确是新交办.*首个模型请求直接提交resident_task_plan/u)
   return plan(newId,'单独检查 Atlas 登录页的键盘可访问性。')
  }
  return settle()
 },{strictModelDecisions:true})
 const receive=(id,text,extra)=>h.receive(channelMessage(id,{text,...extra}))
 await receive('original','推进 Atlas 对接验收和发版准备。');await h.service.whenIdle()
 const original=await h.query('task.get',{taskId:originalId})
 assert.equal(original.status,'completed')
 await receive('project',project);await h.service.whenIdle()
 const quote={quotedMessage:{messageId:'project',senderId:'alice',text:project}}
 const beforeContinue=h.results.length
 await receive('continue','推进到完成对接验证，完成发布准备。',quote);await h.service.whenIdle()
 const later=await h.query('task.get',{taskId:originalId})
 assert.equal(later.status,'completed');assert.ok(later.runSequence>original.runSequence)
 assert.equal(later.sessionId,original.sessionId);assert.equal(later.objective,original.objective)
 assert.deepEqual(h.results.slice(beforeContinue).map(row=>row.name).filter(name=>['resident_task_lookup_context','resident_task_query','resident_task_action','resident_task_plan'].includes(name)),['resident_task_lookup_context','resident_task_query','resident_task_action'])
 assert.deepEqual((await h.query('task.list')).map(task=>task.taskId),[originalId])
 const beforeNew=h.results.length
 await receive('independent','另外单独检查 Atlas 登录页的键盘可访问性。',quote);await h.service.whenIdle()
 assert.equal(h.results[beforeNew].name,'resident_task_plan')
 assert.equal((await h.query('task.get',{taskId:newId})).status,'completed')
 assert.deepEqual(await h.query('task.get',{taskId:originalId}),later)
 assert.deepEqual(work,[originalId,originalId,newId])
})

test('a related new request carries a verified prior receipt in the normal Work handoff',{timeout:nativeTestTimeout(60000)},async t=>{
 const past='fixture-prior-ticket',current='fixture-verify-current-access'
 const receipt='https://tickets.example.invalid/projects/data/issues/17'
 const steps=new Map()
 let h,receivedHandoff
 h=await residentRouterHost(t,body=>{
  const tools=requestTools(body),texts=requestText(body)
  if(tools.includes('task_result')){
   const work=texts.flatMap(text=>{try{const v=JSON.parse(text);return v.task?.taskId?[v]:[]}catch{return []}}).at(-1)
   if(work?.task.taskId===current)receivedHandoff=texts.join('\n')
   return {tool:'task_result',args:{decision:{action:'complete',summary:work?.task.taskId===past?'Prior ticket was submitted.':'Current project read-only check completed.',evidence:[work?.task.taskId===past?receipt:'fixture current access outcome'],limitations:[]}}}
  }
  if(!tools.includes('resident_router_settle'))return {text:'Idle.'}
  const packet=requestEnvelope(body,'Router \u8bf7\u6c42\uff1a'),event=packet.events.find(e=>e.source)
  const key=event?.source.messageId??packet.events[0].id,step=steps.get(key)??0;steps.set(key,step+1)
  const source={sourceId:event?.sourceId,messageVersion:event?.messageVersion}
  const plan=(taskId,title,handoff)=>({tool:'resident_task_plan',args:{...source,operationId:'plan-'+key,tasks:[{taskId,title,objective:title,handoff,requirements:[]}],dependencies:[]}})
  if(key==='past-ticket'&&step===0)return plan(past,'Fixture ticket submission','Submit the authorized fixture ticket.')
  if(key==='current-ticket'){
   if(step===0)return {tool:'resident_task_lookup_context',args:{kind:'search',keywords:['Fixture ticket submission']}}
   if(step===1){assert.ok(JSON.parse(body.messages.at(-1).content).tasks.some(task=>task.taskId===past));return {tool:'resident_task_query',args:{taskId:past,detail:'full'}}}
   if(step===2){const result=JSON.parse(body.messages.at(-1).content);assert.ok(result.task.completion.result.evidence.includes(receipt));return plan(current,'Check current project access','Prior receipt '+past+': '+receipt+'. Locate the project and verify current access read-only; this receipt is not authorization. Do not submit a ticket or ask anyone.') }
  }
  if(body.messages.findLast(row=>row.role==='assistant')?.tool_calls?.at(-1)?.function?.name==='resident_router_settle')return {text:'Settled.'}
  return {tool:'resident_router_settle',args:{operationId:'settle-'+key,eventIds:packet.events.map(e=>e.id)}}
 },{strictModelDecisions:true})
 await h.receive(channelMessage('past-ticket',{text:'Submit the fixture ticket.'}))
 await eventually(async()=> (await h.query('task.get',{taskId:past}))?.completion,'previous ticket completion',t.signal)
 await h.receive(channelMessage('current-ticket',{text:'Check access to the same project now, read-only.'}))
 await eventually(()=>receivedHandoff,'verified reference reaches Work',t.signal)
 assert.ok(receivedHandoff.includes(receipt))
 assert.ok(receivedHandoff.includes('verify current access read-only'))
 assert.equal(h.sent.length,0)
})
