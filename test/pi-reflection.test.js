import test from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {readFile,writeFile} from 'node:fs/promises'
import {memoryHost,initializeMemoryTaskWorkspace} from './fixtures/memory-host.js'
import {openDynamicTaskStore} from '../packages/dingtalk-core/dynamic-task-store.js'
import {openResidentStore} from '../packages/dingtalk-core/store.js'
import {openTaskSessionService} from '../packages/dingtalk-core/task-session-service.js'
import {memoryScope} from '../src/memory/scope.js'
import {readUsage} from '../src/memory/evolution.js'
import {createPiProjectionRequest} from '../src/runtime/pi-request-context.js'

async function completed(store,workspaceRoot,id,groupId){let seq=0;const command=(kind,args)=>store.command({id:id+'-'+(++seq),kind,args});await command('task.create',{taskId:id,request:'bounded local task',ownerActorId:'owner',...groupId?{groupId}:{}});await initializeMemoryTaskWorkspace(store,workspaceRoot,id);const binding=(await command('task.claim',{taskId:id})).result.binding;return (await command('task.complete',{binding,summary:'Verified bounded task result'})).completionEvent}
const lesson=input=>({text:JSON.stringify({lessons:[{key:'inspect-first',summary:'Read evidence before changing files',why:'The completion record depends on the observed current state',howToApply:'Inspect current state before choosing a write',evidenceIds:[input.eventId],skill:{steps:['Inspect current state','Make the smallest authorized change','Read back the result'],reason:'Evidence from this bounded task is reusable',applicability:'Local evidence-first edits: inspect state before writes',evidenceBacked:true}}]})})
test('real default Host learns completed SQLite task evidence, deduplicates, creates evidence-justified scoped skills without a fixed repetition threshold and cold reopens',async t=>{
  let store,service,fixtureHost
  t.after(async()=>{await service?.close();await fixtureHost?.close();await store?.close()})
  let analyses=0
  const f=fixtureHost=await memoryHost(t,body=>{if(JSON.stringify(body).includes('NIGHT_BOT_TASK_REFLECTION')){analyses++;return lesson(JSON.parse(body.messages.findLast(m=>m.role==='user').content))}})
  store=await openDynamicTaskStore({dbPath:join(f.host.ctx.runtimePaths.state,'tasks.sqlite'),instanceId:'learning',initialize:true});
  await completed(store,f.host.ctx.runtimePaths.workspaces,'one');let detach=f.host.ctx.reflection.attachStore(store,{ownerActorId:'owner',model:f.config.model});await f.host.ctx.reflection.whenIdle()
  const a=await f.agent('owner-session',{actorId:'owner'}),other=await f.agent('other-session',{actorId:'other'})
  const saved=(await f.host.ctx.memory.read(a.agent,{topic:'experience'})).entries;assert.equal(saved.length,1);for(const header of ['Summary:','**Why:**','**How to apply:**'])assert.ok(saved[0].text.includes(header));assert.doesNotMatch(saved[0].text,/Hypothesis|Possible direct path|Model observation|Evidence:/)
  assert.equal(saved[0].key,'inspect-first');assert.equal(saved[0].provenance.taskId,'one');assert.ok(saved[0].source.messageId)
  assert.equal((await f.host.ctx.skills.list({scope:a.agent})).filter(s=>s.provider==='learned').length,1)
  await completed(store,f.host.ctx.runtimePaths.workspaces,'two');f.host.ctx.reflection.scan();await f.host.ctx.reflection.whenIdle()
  const description='When the evidenced local scenario recurs — Choose an evidence-backed action before writing'
  const available=await f.host.ctx.skills.list({scope:a.agent});assert.equal(available.find(s=>s.name==='inspect-first')?.description,description)
  const skill=await f.host.ctx.skills.get('inspect-first',{scope:a.agent});assert.doesNotMatch(skill.content,/Observed in tasks:|Skill revision:|Current instructions and permissions prevail|Applicability:|not authority/);assert.match(skill.content,/Inspect current state/);assert.ok(skill.content.includes(`description: ${JSON.stringify(description)}`))
  const learnedFile=join(f.host.ctx.reflection.directory(await f.host.ctx.memory.scope(a.agent,{})),'skills','inspect-first','SKILL.md');assert.equal(await readFile(learnedFile,'utf8'),skill.content)
  const usageScope=await f.host.ctx.memory.scope(a.agent,{})
  assert.equal((await readUsage(f.host.ctx.memory.store,usageScope)).readCount,1)
  assert.equal((await readUsage(f.host.ctx.memory.store,usageScope)).loadCount,1)
  await f.host.ctx.memory.search(a.agent,{query:'Summary'})
  assert.equal((await readUsage(f.host.ctx.memory.store,usageScope)).searchCount,1)
  assert.equal((await f.host.ctx.memory.read(a.agent,{scope:'group',topic:'experience'})).entries.length,1)
  assert.equal((await readUsage(f.host.ctx.memory.store,usageScope)).readCount,2)
  assert.equal((await f.host.ctx.skills.list({scope:other.agent})).filter(s=>s.provider==='learned').length,1)
  f.host.ctx.reflection.scan();await f.host.ctx.reflection.whenIdle();assert.equal(analyses,2)
  const scope=await f.host.ctx.memory.scope(a.agent,{}),state=JSON.parse(await readFile(join(f.host.ctx.reflection.directory(scope),'state.json'),'utf8'));assert.equal(Object.keys(state.reviews).length,2);assert.ok(Object.values(state.reviews).every(r=>r.lessons[0].evidenceIds.length&&r.lessons[0].summary&&!Object.hasOwn(r.lessons[0],'hypothesis')));assert.ok(state.skills['inspect-first'].taskIds.includes('one'))
  assert.deepEqual((await f.host.ctx.memory.store.read(scope,{topic:'experience'})).entries.map(row=>row.key),['inspect-first'])
  for(const id of ['two']){
    const report=Object.values(state.reviews).find(row=>row.taskId===id),task=await store.query({kind:'task.get',taskId:id})
    assert.equal(report.destinations[0].memory.key,report.lessons[0].memoryKey)
    const detail=await f.host.ctx.reflection.inspectTask(task,{actorId:'owner'},{store}),change=detail.changes.find(row=>row.kind==='memory')
    assert.equal(change.name,report.lessons[0].memoryKey);assert.equal(change.status,'applied');assert.equal(change.source.eventId,report.eventId)
    const body=await f.host.ctx.reflection.inspectTask(task,{actorId:'owner'},{store,changeId:change.id,version:change.version})
    assert.match(body.text,/Read evidence before changing files/)
  }
  await assert.rejects(f.host.ctx.agents.withInitiator(a.agent,()=>f.host.ctx.memory.inspectEvolution({actorId:'owner'})),{code:'EVOLUTION_HOST_REQUIRED'})
  const usagePath=join(f.host.ctx.memory.store.directory(scope),'usage.json'),savedUsage=await readFile(usagePath,'utf8')
  await writeFile(usagePath,'invalid telemetry data')
  try{
    assert.ok((await f.host.ctx.memory.read(a.agent,{topic:'experience'})).entries.length)
    assert.doesNotMatch((await f.host.ctx.skills.get('inspect-first',{scope:a.agent})).content,/Observed in tasks:|Skill revision:|Current instructions and permissions prevail/)
    await assert.rejects(f.host.ctx.memory.inspectEvolution({actorId:'owner'}))
  }finally{await writeFile(usagePath,savedUsage)}
  const rememberedSkill=skill.content
  const key=(await f.host.ctx.memory.read(a.agent,{topic:'experience'})).entries[0].key
  const manager=a.session.sessionManager
  const historicalId=manager.appendCustomMessageEntry('night.tool-context',[{type:'text',text:rememberedSkill}],false)
  const correction='Use the current evidence record before changing files'
  assert.equal((await f.host.ctx.memory.store.index(scope,{topic:'experience'})).entries[0].summary,description)
  await f.say(a.agent,`修改记忆 experience/${key}：${correction}`)
  assert.equal((await f.host.ctx.memory.store.index(scope,{topic:'experience'})).entries[0].summary,correction)
  assert.equal((await f.host.ctx.skills.list({scope:a.agent})).filter(s=>s.provider==='learned').length,0)
  await f.say(a.agent,'忘记 experience/'+key)
  assert.equal((await f.host.ctx.skills.list({scope:a.agent})).filter(s=>s.provider==='learned').length,0)
  const projection=manager.buildSessionProjection(),historical=projection.entries.find(entry=>entry.sourceEntry.id===historicalId).messages[0]
  const filtered=await f.host.ctx.memory.filterRequest(createPiProjectionRequest(projection),a.agent)
  assert.match(filtered.messages[projection.messages.indexOf(historical)].content[0].text,/revoked/)
  assert.equal(manager.buildSessionProjection().entries.find(entry=>entry.sourceEntry.id===historicalId).messages[0].content[0].text,rememberedSkill)
  const forgotten=await f.host.ctx.reflection.state(scope)
  assert.ok(Object.values(forgotten.reviews).every(review=>review.lessons.every(lesson=>lesson.memoryKey!==key)&&review.destinations.every(row=>row.memory?.key!==key)))
  assert.deepEqual(Object.values(forgotten.reviews).find(review=>review.taskId==='two').lessons,[])
  detach();await f.close();await store.close();await f.boot();store=await openDynamicTaskStore({dbPath:join(f.host.ctx.runtimePaths.state,'tasks.sqlite'),instanceId:'learning'});detach=f.host.ctx.reflection.attachStore(store,{ownerActorId:'owner',model:f.config.model});await f.host.ctx.reflection.whenIdle();assert.equal(analyses,2);detach()
})
test('reflection reports invalid memory keys, skill keys and evidence separately without writing or undoing completion',async t=>{
  let store,f,detach
  t.after(async()=>{detach?.();await f?.close();await store?.close()})
  const cases={
    'unknown-evidence':{code:'REFLECTION_EVIDENCE_INVALID',evidenceIds:['forged']},
    'empty-evidence':{code:'REFLECTION_EVIDENCE_INVALID',evidenceIds:[]},
    'invalid-memory':{code:'REFLECTION_MEMORY_KEY_INVALID',memoryKey:'Box quote'},
    'invalid-skill':{code:'REFLECTION_SKILL_KEY_INVALID',skillKey:'../verify'},
  }
  let prompt,creatorCalls=0
  f=await memoryHost(t,body=>{
    const text=JSON.stringify(body.messages)
    if(text.includes('NIGHT_BOT_SKILL_GENERATION')){creatorCalls++;return}
    if(!text.includes('NIGHT_BOT_TASK_REFLECTION'))return
    prompt=text
    const input=JSON.parse(body.messages.findLast(m=>m.role==='user').content),scenario=cases[input.taskId],value=JSON.parse(lesson(input).text),row=value.lessons[0]
    if(scenario.evidenceIds)row.evidenceIds=scenario.evidenceIds
    row.key=scenario.memoryKey??'inspection-note'
    if(scenario.skillKey)row.skillDecision={action:'new',key:scenario.skillKey,expectedRevision:0,category:'Inspection',when:'Before inspection',changes:'Read evidence',boundaries:'Current task only',reason:'Recorded result'}
    if(scenario.memoryKey)delete row.skill
    return {text:JSON.stringify(value)}
  })
  store=await openDynamicTaskStore({dbPath:join(f.host.ctx.runtimePaths.state,'tasks.sqlite'),instanceId:'learning-fail',initialize:true})
  for(const id of Object.keys(cases))await completed(store,f.host.ctx.runtimePaths.workspaces,id,'group-a')
  detach=f.host.ctx.reflection.attachStore(store,{ownerActorId:'owner',model:f.config.model});await f.host.ctx.reflection.whenIdle()
  const scope=memoryScope({actorId:'owner',groupId:'group-a',groupWrite:true},{scope:'group'}),state=await f.host.ctx.reflection.state(scope)
  for(const [id,{code}]of Object.entries(cases)){
    assert.equal((await store.query({kind:'task.get',taskId:id})).status,'completed')
    const review=Object.values(state.reviews).find(row=>row.taskId===id)
    assert.equal(review?.status,'failed',id);assert.equal(review?.code,code,id)
    assert.equal(review.attempts,1);assert.ok(Number.isFinite(review.retryAt));assert.deepEqual(review.destinations,[])
  }
  assert.equal(creatorCalls,0);assert.deepEqual(state.skills,{})
  assert.equal((await f.host.ctx.memory.store.read(scope,{topic:'experience'})).entries.length,0)
  assert.match(prompt,/\^\[a-z0-9\]\+\(\?:-\[a-z0-9\]\+\)\*\$/)
  assert.match(prompt,/1–60/)
})
test('实际复盘的最终准入超过旧期限仍能更新原 Skill，并留存真实 creator 回执',{timeout:90000},async t=>{
  let store,f,detach
  t.after(async()=>{detach?.();await f?.close();await store?.close()})
  f=await memoryHost(t,async body=>{
    if(!JSON.stringify(body.messages).includes('NIGHT_BOT_TASK_REFLECTION'))return
    const input=JSON.parse(body.messages.findLast(m=>m.role==='user').content)
    if(input.taskId==='update')await new Promise(resolve=>setTimeout(resolve,31000))
    const output=JSON.parse(lesson(input).text)
    if(input.taskId==='update')output.lessons[0].skill.steps.push('Verify the matching receipt before reporting completion')
    return {text:JSON.stringify(output)}
  })
  const ctx=f.host.ctx,scope=memoryScope({actorId:'owner'})
  store=await openDynamicTaskStore({dbPath:join(ctx.runtimePaths.state,'slow-reflection.sqlite'),instanceId:'slow-reflection',initialize:true})
  await completed(store,ctx.runtimePaths.workspaces,'first')
  detach=ctx.reflection.attachStore(store,{ownerActorId:'owner',model:f.config.model});await ctx.reflection.whenIdle()
  const prior=(await ctx.reflection.state(scope)).skills['inspect-first']
  assert.equal(prior?.revision,1);assert.ok(prior.generation.creator.callId)
  await completed(store,ctx.runtimePaths.workspaces,'update');ctx.reflection.scan();await ctx.reflection.whenIdle()
  const state=await ctx.reflection.state(scope),report=Object.values(state.reviews).find(row=>row.taskId==='update')
  assert.equal((await store.query({kind:'task.get',taskId:'update'})).status,'completed')
  assert.equal(report?.status,'done',String(report?.code));assert.equal(report.attempts,1)
  assert.deepEqual(Object.keys(state.skills),['inspect-first'])
  const skill=state.skills['inspect-first'];assert.equal(skill.revision,2)
  assert.ok(skill.generation.creator.callId);assert.notEqual(skill.generation.creator.callId,prior.generation.creator.callId)
  assert.match(skill.body,/Verify the matching receipt/)
})

test('actual task service attaches the default Host reflection consumer and recovers preexisting durable completion events',async t=>{
  let store,service,fixtureHost
  t.after(async()=>{await service?.close();await fixtureHost?.close();await store?.close()})
  let analyses=0
  const f=fixtureHost=await memoryHost(t,body=>{if(JSON.stringify(body).includes('NIGHT_BOT_TASK_REFLECTION')){analyses++;return lesson(JSON.parse(body.messages.findLast(m=>m.role==='user').content))}}),ctx=f.host.ctx
  const residentStore=await openResidentStore(ctx.storageDomain);store=await openDynamicTaskStore({dbPath:join(ctx.runtimePaths.state,'tasks.sqlite'),instanceId:'service-learning',initialize:true});
  await completed(store,f.host.ctx.runtimePaths.workspaces,'already-delivered','group-a')
  const config={...f.config.model,workspaceDir:ctx.runtimePaths.workspaces,dbPath:store.info.dbPath,instanceId:'service-learning',ownerActorId:'owner',webActorId:'owner',agentPreset:'night-bot'}
  service=await openTaskSessionService({ctx,config,store,residentStore,legacy:{getAgentConfig:()=>({...config,agentNames:[]}),getGroup:id=>residentStore.getGroup(id)},notifications:{send:async()=>{throw Error('no real notifications')},readback:async()=>{throw Error('no real notifications')}}});
  await ctx.reflection.whenIdle();assert.equal(analyses,1);assert.equal((await store.query({kind:'task.get',taskId:'already-delivered'})).status,'completed')
})

test('a real default Host task turn completes through the native submit tool and automatically schedules a review',{timeout:20000},async t=>{
  let store,service,fixtureHost
  t.after(async()=>{await service?.close();await fixtureHost?.close();await store?.close()})
  let analyses=0,submits=0
  const f=fixtureHost=await memoryHost(t,body=>{
    if(JSON.stringify(body).includes('NIGHT_BOT_TASK_REFLECTION')){analyses++;return lesson(JSON.parse(body.messages.findLast(m=>m.role==='user').content))}
    if(body.tools?.some(t=>t.function.name==='task_result')){submits++;return {tool:'task_result',args:{decision:{action:'complete',summary:'Literal local request resolved',evidence:[],limitations:[]}}}}
  }),ctx=f.host.ctx,residentStore=await openResidentStore(ctx.storageDomain)
  await residentStore.subscribe({groupId:'group-a',responsibility:'isolated test'})
  store=await openDynamicTaskStore({dbPath:join(ctx.runtimePaths.state,'tasks.sqlite'),instanceId:'live-learning',initialize:true});

  const config={...f.config.model,workspaceDir:ctx.runtimePaths.workspaces,dbPath:store.info.dbPath,instanceId:'live-learning',ownerActorId:'owner',webActorId:'owner',agentPreset:'night-bot',reasoningMode:'model-default'}
  service=await openTaskSessionService({ctx,config,store,residentStore,legacy:{getAgentConfig:()=>({...config,agentNames:[]}),getGroup:id=>residentStore.getGroup(id)},notifications:{send:async()=>{throw Error('no external sends')},readback:async()=>{throw Error('no external sends')}}});
  const created=await service.createTask({requestId:'new-live-task',objective:'Reply with the literal word verified; no external work'}),taskId=created.taskId
  for(let n=0;n<160;n++){if((await store.query({kind:'task.get',taskId})).status==='completed')break;await new Promise(r=>setTimeout(r,25))}
  assert.equal((await store.query({kind:'task.get',taskId})).status,'completed',JSON.stringify({errors:f.errors,recovery:await service.recover(),task:await store.query({kind:'task.get',taskId}),requests:f.requests.map(r=>r.tools?.map(t=>t.function.name))}))
  await ctx.reflection.whenIdle();assert.ok(submits>0);assert.equal(analyses,1);assert.equal((await store.query({kind:'execution.list'})).length,0)
  assert.equal((await ctx.sessionPersistence.list()).filter(row=>row.header.agentPreset==='night-bot-task').length,1)
  for(const request of f.requests)assert.ok(!request.tools?.some(t=>/^(subagent|task_delegate)/.test(t.function.name)))
})

test('automatic reviews replace only the prior learned body and forgetting removes that comparison',async t=>{
 let step=0,store,detach,f
 t.after(async()=>{detach?.();await f?.close();await store?.close()})
 f=await memoryHost(t,body=>{
  if(!JSON.stringify(body).includes('NIGHT_BOT_TASK_REFLECTION'))return
  const input=JSON.parse(body.messages.findLast(m=>m.role==='user').content),value=JSON.parse(lesson(input).text)
  value.lessons[0].skill.steps=['Distinct revision '+(++step)];return {text:JSON.stringify(value)}
 })
 store=await openDynamicTaskStore({dbPath:join(f.host.ctx.runtimePaths.state,'latest-review.sqlite'),instanceId:'latest-review',initialize:true})
 detach=f.host.ctx.reflection.attachStore(store,{ownerActorId:'owner',model:f.config.model})
 for(const id of ['one','two','three']){await completed(store,f.host.ctx.runtimePaths.workspaces,id);f.host.ctx.reflection.scan();await f.host.ctx.reflection.whenIdle()}
 const list=await f.host.ctx.memory.inspectEvolution({actorId:'reader'},{kind:'skill'}),item=list.items.find(row=>row.name==='inspect-first')
 const body=await f.host.ctx.memory.inspectEvolutionItem({actorId:'reader'},{id:item.id,revision:String(item.revision)})
 assert.match(body.current.text,/Distinct revision 3/);assert.match(body.previous.text,/Distinct revision 2/);assert.doesNotMatch(JSON.stringify(body),/Distinct revision 1/)
 const scope=memoryScope({actorId:'reader'}),state=await f.host.ctx.reflection.state(scope)
 assert.equal(state.skills['inspect-first'].previous.previous,undefined)
 const agent=await f.agent('forget-latest',{actorId:'owner'}),key=state.skills['inspect-first'].memoryKeys[0]
 await f.say(agent.actor,'忘记 experience/'+key)
 await assert.rejects(f.host.ctx.memory.inspectEvolutionItem({actorId:'reader'},{id:item.id,revision:String(item.revision)}),{code:'EVOLUTION_ITEM_NOT_FOUND'})
 assert.deepEqual((await f.host.ctx.reflection.state(scope)).skills,{})
})


test('task reflection refuses a missing reason instead of storing speculative filler',async t=>{
 let f,store,detach
 t.after(async()=>{detach?.();await f?.close();await store?.close()})
 f=await memoryHost(t,body=>{
  if(!JSON.stringify(body).includes('NIGHT_BOT_TASK_REFLECTION'))return
  const input=JSON.parse(body.messages.findLast(m=>m.role==='user').content),output=JSON.parse(lesson(input).text)
  delete output.lessons[0].why;output.lessons[0].hypothesis='An unsupported guess'
  return {text:JSON.stringify(output)}
 })
 store=await openDynamicTaskStore({dbPath:join(f.host.ctx.runtimePaths.state,'missing-reason.sqlite'),instanceId:'missing-reason',initialize:true})
 await completed(store,f.host.ctx.runtimePaths.workspaces,'one')
 detach=f.host.ctx.reflection.attachStore(store,{ownerActorId:'owner',model:f.config.model});await f.host.ctx.reflection.whenIdle()
 const scope=memoryScope({actorId:'owner'}),state=await f.host.ctx.reflection.state(scope)
 assert.equal(Object.values(state.reviews)[0].code,'MEMORY_TEXT_INVALID')
 assert.deepEqual((await f.host.ctx.memory.store.read(scope,{topic:'experience'})).entries,[]);assert.deepEqual(state.skills,{})
 assert.equal((await store.query({kind:'task.get',taskId:'one'})).status,'completed')
})

test('single-session completion evidence and limitations support sufficiently complete three-part lessons',async t=>{
 let store,input,f
 const fields={summary:'Bounded conclusion. '.repeat(48),why:'Observed reason. '.repeat(48),howToApply:'Check the stated limits before reuse. '.repeat(35)}
 t.after(async()=>{await f?.close();await store?.close()})
 f=await memoryHost(t,body=>{
  if(!JSON.stringify(body).includes('NIGHT_BOT_TASK_REFLECTION'))return
  input=JSON.parse(body.messages.findLast(m=>m.role==='user').content)
  return {text:JSON.stringify({lessons:[{key:'bounded-complete-lesson',...fields,evidenceIds:[input.eventId]}]})}
 })
 store=await openDynamicTaskStore({dbPath:join(f.host.ctx.runtimePaths.state,'evidence.sqlite'),instanceId:'evidence',initialize:true})
 let seq=0;const command=(kind,args)=>store.command({id:'evidence-'+(++seq),kind,args})
 await command('task.create',{taskId:'evidence-task',request:'Verify local behavior without live delivery',ownerActorId:'owner'})
 await initializeMemoryTaskWorkspace(store,f.host.ctx.runtimePaths.workspaces,'evidence-task')
 const binding=(await command('task.claim',{taskId:'evidence-task'})).result.binding
 const event=(await command('task.complete',{binding,summary:'Local check complete',result:{summary:'Local check complete',evidence:['Local test passed'],limitations:['Live vendor delivery was not tested']}})).completionEvent
 assert.deepEqual(await store.query({kind:'execution.list',taskId:'evidence-task'}),[])
 const detach=f.host.ctx.reflection.attachStore(store,{ownerActorId:'owner',model:f.config.model});t.after(detach);await f.host.ctx.reflection.whenIdle()
 assert.equal(input.facts[0].id,event.id);assert.deepEqual(input.facts[0].evidence,['Local test passed']);assert.deepEqual(input.facts[0].limitations,['Live vendor delivery was not tested']);assert.equal(input.facts[0].request,'Verify local behavior without live delivery')
 const scope=memoryScope({actorId:'owner'}),saved=(await f.host.ctx.memory.store.read(scope,{topic:'experience',key:'bounded-complete-lesson'})).entries[0]
 assert.ok(saved?.text.length>2048);for(const value of Object.values(fields))assert.ok(saved.text.includes(value.trim()))
 assert.equal(saved.source.messageId,event.id)
})

test('default Host skill catalog checks support descriptors once without reading memory bodies',async t=>{
 let store,f
 t.after(async()=>{await f?.close();await store?.close()})
 f=await memoryHost(t,body=>{
  if(!JSON.stringify(body).includes('NIGHT_BOT_TASK_REFLECTION'))return
  const input=JSON.parse(body.messages.findLast(m=>m.role==='user').content),output=lesson(input)
  const parsed=JSON.parse(output.text);parsed.lessons[0].key=input.taskId;return {text:JSON.stringify(parsed)}
 })
 store=await openDynamicTaskStore({dbPath:join(f.host.ctx.runtimePaths.state,'catalog.sqlite'),instanceId:'catalog',initialize:true})
 await completed(store,f.host.ctx.runtimePaths.workspaces,'one');await completed(store,f.host.ctx.runtimePaths.workspaces,'two')
 const detach=f.host.ctx.reflection.attachStore(store,{ownerActorId:'owner',model:f.config.model});t.after(detach);await f.host.ctx.reflection.whenIdle()
 const actor=await f.agent('catalog-reader',{actorId:'owner'}),reads=[];f.host.ctx.memory.store.onRead=name=>reads.push(name)
 const catalog=await f.host.ctx.reflection.catalog(actor.agent)
 assert.equal(catalog.length,2);assert.deepEqual(reads.filter(name=>name==='index.md'),['index.md']);assert.ok(!reads.some(name=>name.startsWith('categories/')||name.startsWith('sources/')||name==='candidates.md'))
 reads.length=0;const scope=memoryScope({actorId:'owner'});await f.host.ctx.reflection.readSkills(scope,{})
 assert.deepEqual(reads.filter(name=>name==='index.md'),['index.md'])
 const state=await f.host.ctx.reflection.state(scope)
 assert.ok(Object.values(state.reviews).every(review=>/^[a-f0-9]{64}$/.test(review.input.sha256)&&review.input.coverage.taskContext==='matching-completion-version'))
 const original=f.host.ctx.reflection.state.bind(f.host.ctx.reflection)
 f.host.ctx.reflection.state=async()=>({...state,skills:{}})
 reads.length=0;assert.deepEqual(await f.host.ctx.reflection.catalog(actor.agent),[]);assert.deepEqual(reads,[])
 f.host.ctx.reflection.state=async()=>({...state,skills:{router:{active:true,origin:'router',applicability:'Scoped router lesson',source:{messageId:'m',sessionId:'s',actor:scope.actor,quoteSha256:'a'.repeat(64)}}}})
 assert.equal((await f.host.ctx.reflection.catalog(actor.agent)).length,1);assert.deepEqual(reads,[])
 f.host.ctx.reflection.state=original
})

test('任务 Skill 保留完整指引，经实际 creator 生成；缺证据判断或适用范围不发布技能',async t=>{
 for(const scenario of ['guidance','unverified','unbounded'])await t.test(scenario,async t=>{
  const cleanups=[];let store
  t.after(async()=>{await store?.close();for(const cleanup of cleanups.reverse())await cleanup()})
  const guidance='事项：对照当前材料核实结果。目标：结论和证据一致。环节：识别目标、查找信息、按场景核对。信息来源：当前源文件、执行回执与可读回的产物。正例：材料更新后调整核对方式。反例：机械执行旧命令。\n'+'适用场景的必要说明。'.repeat(260)
  const f=await memoryHost({after:cleanup=>cleanups.push(cleanup)},body=>{
   if(!JSON.stringify(body.messages).includes('NIGHT_BOT_TASK_REFLECTION'))return
   const input=JSON.parse(body.messages.findLast(m=>m.role==='user').content),value=JSON.parse(lesson(input).text)
   value.lessons[0].skill={guidance,reason:'已提供证据支持方法与场景',applicability:scenario==='unbounded'?'Not established':'核对当前材料与执行结果',evidenceBacked:scenario!=='unverified'}
   return {text:JSON.stringify(value)}
  })
  store=await openDynamicTaskStore({dbPath:join(f.host.ctx.runtimePaths.state,'guidance.sqlite'),instanceId:'guidance',initialize:true})
  await completed(store,f.host.ctx.runtimePaths.workspaces,'one')
  const r=f.host.ctx.reflection,detach=r.attachStore(store,{ownerActorId:'owner',model:f.config.model});t.after(detach);await r.whenIdle()
  const state=await r.state(memoryScope({actorId:'owner'})),report=Object.values(state.reviews)[0]
  assert.equal(report.status,'done',r.lastError)
  if(scenario==='guidance'){
   const value=state.skills['inspect-first'];assert.ok(value.guidance.startsWith(guidance));assert.equal(value.body,value.guidance);assert.match(value.body,/适用类别：Evidence-first local changes/);assert.match(value.body,/必要边界：/);assert.ok(value.body.length>2048);assert.ok(value.generation.creator.callId)
   assert.match(f.requests.find(body=>JSON.stringify(body.messages).includes('NIGHT_BOT_TASK_REFLECTION')).messages[0].content,/正向.*反向/)
  }else{assert.deepEqual(state.skills,{});assert.equal(report.lessons[0].skill,undefined);assert.equal(f.requests.filter(body=>JSON.stringify(body.messages).includes('NIGHT_BOT_SKILL_GENERATION')).length,0)}
 })
})
