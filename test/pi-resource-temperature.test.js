import test from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {MarkdownMemoryStore} from '../src/memory/store.js'
import {channelMessage,requestEnvelope,requestText,eventually} from './fixtures/resident-router-host.js'
import {residentRouterHost} from './fixtures/router-deferred-decisions.js'
import {memoryScope} from '../src/memory/scope.js'
import {renderLiteralMemory,hash} from '../src/memory/format.js'
import {atomicWrite} from '../src/runtime/files.js'
import {readUsage,recordUsage} from '../src/memory/evolution.js'
import {HOT_PERIOD_MS,readTemperature,resourceTemperature,memoryTemperature,memoryTemperatureId,learnedTemperatureId,installedTemperatureId} from '../src/memory/temperature.js'
import {installedSkills} from '../src/memory/skill-inventory.js'

test('15 days is inclusive; only creation and confirmed reactivation count',()=>{
 const now=Date.parse('2026-11-29T14:00:00Z'),cutoff=now-HOT_PERIOD_MS
 assert.equal(resourceTemperature({checkedAt:now},'a',[cutoff]),'hot')
 assert.equal(resourceTemperature({checkedAt:now},'a',[cutoff-1]),'cold')
 assert.equal(resourceTemperature({checkedAt:now,lastUsed:{a:now-1}},'a',[cutoff-1]),'cold')
 assert.equal(resourceTemperature({checkedAt:now,reactivated:{a:now-1}},'a',[cutoff-1]),'hot')
 assert.equal(resourceTemperature(null,'a',[undefined,'broken'],now),'cold')
})

test('changed memory body reheats after restart; index-only, equivalent content and manual cold do not',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'night-body-heat-'))
 t.after(()=>rm(dir,{recursive:true,force:true}))
 const scope=memoryScope({actorId:'host'})
 const old=Date.parse('2026-10-01T08:00:00Z'),now=old+20*86400000
 let clock=old
 const store=new MarkdownMemoryStore(dir,{now:()=>clock})
 const args={topic:'experience',key:'verify-source-before-resume'}
 const write=async(changes,id)=>store.remember(scope,{...args,...changes,source:{sessionId:'test-source',messageId:id}})
 const created=(await write({text:'Read the original receipt.',expectedRevision:0},'create')).entry
 clock=now
 const indexOnly=(await write({indexSummary:'Find the original receipt.',expectedRevision:created.revision},'index')).entry
 assert.equal(memoryTemperature({checkedAt:now},indexOnly),'cold')
 const same=(await write({text:'Read  the original receipt.',expectedRevision:indexOnly.revision},'same')).entry
 assert.equal(memoryTemperature({checkedAt:now},same),'cold')
 const changed=(await write({text:'Read the original receipt and verify the exact tenant.',expectedRevision:same.revision},'changed')).entry
 assert.equal(changed.bodyUpdatedAt,new Date(now).toISOString())
 clock+=3600000
 await write({title:'Check the original receipt',expectedRevision:changed.revision},'rename')
 const restarted=new MarkdownMemoryStore(dir,{now:()=>clock})
 const row=(await restarted.index(scope)).entries.find(x=>x.id===created.id)
 assert.equal(row.bodyUpdatedAt,changed.bodyUpdatedAt)
 assert.equal(memoryTemperature({checkedAt:clock},row),'hot')
 const id=memoryTemperatureId(row.id)
 assert.equal(memoryTemperature({checkedAt:clock,manual:{[id]:{state:'cold',at:now-1}}},row),'cold')
 assert.equal(memoryTemperature({checkedAt:now+HOT_PERIOD_MS},row),'hot')
 assert.equal(memoryTemperature({checkedAt:now+HOT_PERIOD_MS+1},row),'cold')
})

test('daily review uses task evidence, not index edits or successful usage, to reheat cold resources', {timeout:50000},async t=>{
 const scope=memoryScope({actorId:'host'}),observed=[],explicit=[]
 let target,analysis=0
 const h=await residentRouterHost(t,body=>{
  const context=requestText(body).join('\n')
  if(context.includes('NIGHT_BOT_TASK_REFLECTION')){
   const input=JSON.parse(body.messages.findLast(row=>row.role==='user').content)
   analysis++
   if(input.taskId==='stable')return {text:JSON.stringify({lessons:[],reactivations:[]})}
   if(input.taskId==='new')return {text:JSON.stringify({reactivations:[],lessons:[{
    key:'header-order',summary:'导入前核对列顺序',why:'第一轮表头顺序错误',howToApply:'仅用于固定表头的导入',evidenceIds:[input.eventId],problemFactId:'native:problem',problemQuote:'第一轮表头顺序错误'
   }]})}
   const problemQuote=input.taskId==='invented'?'Not in the record':input.taskId==='stable-false-positive'?'顺利完成':'第一轮漏查原始版本'
   return {text:JSON.stringify({lessons:[],reactivations:[
    {kind:'memory',id:target.id,revision:target.revision,factId:input.taskId==='actual'?'native:problem':input.eventId,problemQuote,reason:'原记忆已要求先核对原始版本'},
    {kind:'skill',id:'check-version',revision:1,factId:input.taskId==='actual'?'native:problem':input.eventId,problemQuote,reason:'原 Skill 的首步直接核对原始版本'}
   ]})}
  }
  if(context.includes('NIGHT_BOT_MEMORY_MAINTENANCE_INDEX'))return {text:'{"groups":[],"deferred":[]}'}
  const envelope=requestEnvelope(body,'Router 请求：')
  if(!envelope)return {text:'done'}
  const last=body.messages.at(-1)
  if(last?.role==='tool'){
   const name=body.messages.findLast(message=>message.role==='assistant')?.tool_calls?.at(-1)?.function?.name
   if(name==='resident_router_settle')return {text:'settled'}
   explicit.push(last.content)
  }else{
   const sys=body.messages.filter(m=>m.role==='system').map(m=>m.content).join('\n')
   const request=envelope.events[0]?.source?.messageId
   if(request==='explicit-memory'){observed.push(sys);return {tool:'read',args:{path:'memory/categories/standing-instructions/entries/old-anchor-cold.md'}}}
   if(request==='explicit-skill')return {tool:'skill',args:{name:'old-test-skill'}}
  }
  return {tool:'resident_router_settle',args:{operationId:'settle-'+envelope.events[0].id,eventIds:envelope.events.map(row=>row.id)}}
 },{config:{globalRouter:true}})
 const ctx=h.host.ctx,store=ctx.memory.store,now=Date.now(),check=now+HOT_PERIOD_MS+60000
 const cold=await store.remember(scope,{topic:'standing-instructions',key:'old-anchor-cold',text:renderLiteralMemory('Cold memory body.'),expectedRevision:0,instructionScope:{kind:'bot'},source:{sessionId:'seed',messageId:'cold'}})
 const hot=await store.remember(scope,{topic:'experience',key:'used-anchor-hot',text:renderLiteralMemory('Hot memory body.'),source:{sessionId:'seed',messageId:'hot'}})
 const items=(await store.index(scope)).entries
 assert.ok(cold&&hot)
 const initial=await ctx.reflection.state(scope)
 initial.skills['check-version']={active:true,origin:'router',source:{sessionId:'router',messageId:'im:fixture',actor:scope.actor,quoteSha256:hash('fixture')},revision:1,createdAt:new Date(now).toISOString(),updatedAt:new Date(now).toISOString(),applicability:'核对原始版本',steps:['先核对原始版本'],supports:[]}
 await atomicWrite(join(ctx.reflection.directory(scope),'state.json'),JSON.stringify(initial))
 await recordUsage(store,scope,'readCount',{entries:[items.find(row=>row.key==='used-anchor-hot')]})
 const usagePath=join(store.directory(scope),'usage.json')
 const usage=await readUsage(store,scope)
 for(const row of Object.values(usage.entries))row.lastAccess.at=new Date(check-1000).toISOString()
 await atomicWrite(usagePath,JSON.stringify(usage))
 await atomicWrite(join(ctx.runtimePaths.skills,'old-test-skill','SKILL.md'),'---\nname: old-test-skill\ndescription: Cold injected skill fixture\n---\n\nCold skill instructions.\n')
 const installed=(await installedSkills(ctx.runtimePaths)).items.find(item=>item.name==='old-test-skill')
 assert.ok(installed)
 await h.service.curateDailyReview({cutoff:check,firstReviewDay:'2026-01-01',timezone:'UTC'})
 assert.equal((await readTemperature(store))?.checkedAt,check)
 await ctx.reflection.whenIdle()
 const snapshot=await readTemperature(store)
 assert.equal(resourceTemperature(snapshot,memoryTemperatureId(items.find(row=>row.key==='old-anchor-cold').id),[items[0].updatedAt]),'cold')
 assert.equal(resourceTemperature(snapshot,installedTemperatureId(installed.id),[installed.createdAt,installed.updatedAt]),'cold')
 t.mock.timers.enable({apis:['Date'],now:check+1})
 await h.receive(channelMessage('explicit-memory'));await h.service.whenIdle()
 await h.receive(channelMessage('explicit-skill'));await h.service.whenIdle()
 assert.doesNotMatch(observed[0],/used-anchor-hot/)
 assert.doesNotMatch(observed[0],/old-anchor-cold|old-test-skill/)
 assert.match(explicit.join('\n'),/Cold memory body/)
 assert.match(explicit.join('\n'),/Cold skill instructions/)
 const next=check+24*3600000
 t.mock.timers.setTime(next)
 await h.service.curateDailyReview({cutoff:next,after:check,firstReviewDay:'2026-01-01',timezone:'UTC'})
 assert.equal((await readTemperature(store))?.checkedAt,next)
 const updated=await readTemperature(store)
 const before=(await store.read(scope,{topic:'standing-instructions',key:'old-anchor-cold'})).entries[0]
 assert.equal(resourceTemperature(updated,memoryTemperatureId(before.id),[before.createdAt]),'cold')
 assert.equal(resourceTemperature(updated,installedTemperatureId(installed.id),[installed.createdAt]),'cold')
 store.now=()=>Date.now()
 const replacement=await store.remember(scope,{topic:'standing-instructions',key:before.key,expectedRevision:before.revision,indexSummary:'Check the source revision before resuming.',source:{sessionId:'edit',messageId:'index-only-update'}})
 target=replacement.entry
 assert.equal(resourceTemperature(updated,memoryTemperatureId(target.id),[target.createdAt]),'cold')
 const review=async(id,summary)=>{
  const task={taskId:id,sessionId:'work-'+id,ownerActorId:'owner',status:'completed'}
  const event={id:'task-completion-'+id,taskId:id,result:{summary}}
  return ctx.reflection.review({selfCheck:true,
   readProgress:async()=>({coverage:'committed-current-run',activities:['actual','new'].includes(id)?[{entryId:'problem',kind:'toolResult',verification:'recorded-tool-result',isError:true,toolName:'read',textPreview:id==='new'?'第一轮表头顺序错误':'第一轮漏查原始版本'}]:[]}),
   ownerActorId:'owner',model:h.config.model,store:{query:async({kind})=>kind==='task.get'?task:[]}},event)
 }
 await review('stable','任务顺利完成，没有走弯路')
 assert.equal(resourceTemperature(await readTemperature(store),memoryTemperatureId(target.id),[target.createdAt]),'cold')
 assert.equal((await ctx.reflection.state(scope)).reviews[hash('task-completion-stable')].status,'skipped')
 await review('stable-false-positive','任务顺利完成，没有绕路或返工')
 assert.equal((await ctx.reflection.state(scope)).reviews[hash('task-completion-stable-false-positive')].code,'REFLECTION_REACTIVATION_EVIDENCE_INVALID')
 await review('invented','未提供对应问题')
 assert.equal((await ctx.reflection.state(scope)).reviews[hash('task-completion-invented')].code,'REFLECTION_REACTIVATION_EVIDENCE_INVALID')
 assert.equal(resourceTemperature(await readTemperature(store),learnedTemperatureId('check-version'),[initial.skills['check-version'].createdAt]),'cold')
 await review('actual','已经完成')
 const recovered=await readTemperature(store)
 assert.equal(resourceTemperature(recovered,memoryTemperatureId(target.id),[target.createdAt]),'hot')
 assert.equal(resourceTemperature(recovered,learnedTemperatureId('check-version'),[initial.skills['check-version'].createdAt]),'hot')
 assert.equal((await store.read(scope,{topic:'standing-instructions',key:target.key})).entries[0].revision,target.revision)
 assert.equal((await ctx.reflection.state(scope)).skills['check-version'].revision,1)
 t.mock.timers.setTime(next+1000)
 await review('actual','已经完成')
 assert.equal(analysis,4)
 assert.deepEqual((await readTemperature(store)).reactivated,recovered.reactivated)
 await review('new','第一轮表头顺序错误，校验后正常导入')
 const additions=(await store.read(scope,{topic:'experience',key:'header-order'})).entries
 assert.equal(additions.length,1)
 assert.equal(resourceTemperature(await readTemperature(store),memoryTemperatureId(additions[0].id),[additions[0].createdAt]),'hot')
 const skill=ctx.reflection.renderSkill(scope,'check-version',initial.skills['check-version'])
 assert.match(skill,/^name: check-version$/m)
 assert.doesNotMatch(skill,/learned-check-version|Source message: im:|im:fixture/)
})

test('a current channel request can set memory and skill temperature without editing their content', {timeout:45000},async t=>{
 let key,installed
 const results=new Map(),events=new Set()
 const h=await residentRouterHost(t,body=>{
  const envelope=requestEnvelope(body,'Router 请求：')
  const source=envelope?.events.find(row=>row.source)?.source
  if(!source)return {text:'done'}
  const id=source.messageId
  const last=body.messages.at(-1)
  if(last?.role==='tool'){
   const name=body.messages.findLast(row=>row.role==='assistant')?.tool_calls?.at(-1)?.function.name
   if(name==='resident_router_settle')return {text:'done'}
   results.set(id,JSON.parse(last.content))
  }
  if(!events.has(id)){
   events.add(id)
   const target=id==='warm-skill'?{kind:'installed',id:installed.id,revision:installed.revision}:id==='cool-learned'?{kind:'skill',key:'own-guide',revision:1}:{kind:'memory',topic:'experience',key,revision:1}
   return {tool:'resident_resource_temperature',args:{sourceId:source.sourceId,messageVersion:source.version,sourceQuote:source.text,temperature:id.startsWith('cool-')?'cold':'hot',target}}
  }
  return {tool:'resident_router_settle',args:{operationId:'settle-'+id,eventIds:envelope.events.map(row=>row.id)}}
 },{config:{globalRouter:true}})
 const ctx=h.host.ctx,store=ctx.memory.store,scope=memoryScope({actorId:'host'})
 key='manual-temperature'
 await store.remember(scope,{topic:'experience',key,text:renderLiteralMemory('核对原始版本。'),source:{sessionId:'seed',messageId:'initial'}})
 const memory=(await store.read(scope,{topic:'experience',key})).entries[0]
 await atomicWrite(join(ctx.runtimePaths.skills,'manual-check','SKILL.md'),'---\nname: manual-check\ndescription: Version check\n---\n\nCheck version.\n')
 installed=(await installedSkills(ctx.runtimePaths)).items.find(row=>row.name==='manual-check')
 const state=await ctx.reflection.state(scope)
 state.skills['own-guide']={active:true,origin:'router',source:{sessionId:'router',messageId:'im:own-guide',actor:scope.actor,quoteSha256:hash('own-guide')},revision:1,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString(),applicability:'Version verification',steps:['Check version.'],supports:[]}
 await atomicWrite(join(ctx.reflection.directory(scope),'state.json'),JSON.stringify(state))
 const act=async(id,text)=>{await h.receive(channelMessage(id,{text}));await h.service.whenIdle()}
 await act('cool-memory','把 manual-temperature 记忆改成 cold')
 assert.deepEqual(results.get('cool-memory'),{ok:true,temperature:'cold'})
 assert.equal(resourceTemperature(await readTemperature(store),memoryTemperatureId(memory.id),[memory.createdAt]),'cold')
 assert.equal((await store.read(scope,{topic:'experience',key})).entries[0].revision,1)
 await act('warm-memory','把 manual-temperature 记忆改成 hot')
 await act('warm-skill','把 manual-check 技能改成 hot')
 await act('cool-learned','把 own-guide 技能改成 cold')
 assert.deepEqual(results.get('cool-learned'),{ok:true,temperature:'cold'})
 assert.equal((await ctx.reflection.state(scope)).skills['own-guide'].revision,1)
 assert.deepEqual(results.get('warm-memory'),{ok:true,temperature:'hot'})
 assert.deepEqual(results.get('warm-skill'),{ok:true,temperature:'hot'})
 assert.equal(resourceTemperature(await readTemperature(store),installedTemperatureId(installed.id),[installed.createdAt]),'hot')
})
