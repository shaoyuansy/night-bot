import test from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {residentRouterHost,channelMessage,requestEnvelope,requestText,eventually} from './fixtures/resident-router-host.js'
import {memoryScope} from '../src/memory/scope.js'
import {renderLiteralMemory} from '../src/memory/format.js'
import {atomicWrite} from '../src/runtime/files.js'
import {readUsage,recordUsage} from '../src/memory/evolution.js'
import {HOT_PERIOD_MS,readTemperature,resourceTemperature,memoryTemperatureId,installedTemperatureId} from '../src/memory/temperature.js'
import {installedSkills} from '../src/memory/skill-inventory.js'

test('15 days is inclusive; the newest creation, update or recorded use wins',()=>{
 const now=Date.parse('2026-11-29T14:00:00Z'),cutoff=now-HOT_PERIOD_MS
 assert.equal(resourceTemperature({checkedAt:now},'a',[cutoff]),'hot')
 assert.equal(resourceTemperature({checkedAt:now},'a',[cutoff-1]),'cold')
 assert.equal(resourceTemperature({checkedAt:now,lastUsed:{a:now-1}},'a',[cutoff-1]),'hot')
 assert.equal(resourceTemperature({checkedAt:now},'a',[cutoff-1,now-1]),'hot')
 assert.equal(resourceTemperature(null,'a',[undefined,'broken'],now),'cold')
})

test('two-hour Router self-check persists temperatures and auto-indexes only hot entries; cold can still be loaded', {timeout:50000},async t=>{
 const scope=memoryScope({actorId:'host'}),observed=[],explicit=[]
 const h=await residentRouterHost(t,body=>{
  const context=requestText(body).join('\n')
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
   if(request==='explicit-memory'){observed.push(sys);return {tool:'memory_read',args:{topic:'standing-instructions',key:'old-anchor-cold'}}}
   if(request==='explicit-skill')return {tool:'skill',args:{name:'old-test-skill'}}
  }
  return {tool:'resident_router_settle',args:{operationId:'settle-'+envelope.events[0].id,eventIds:envelope.events.map(row=>row.id)}}
 },{config:{globalRouter:true}})
 const ctx=h.host.ctx,store=ctx.memory.store,now=Date.now(),check=now+HOT_PERIOD_MS+60000
 const cold=await store.remember(scope,{topic:'standing-instructions',key:'old-anchor-cold',text:renderLiteralMemory('Cold memory body.'),expectedRevision:0,instructionScope:{kind:'bot'},source:{sessionId:'seed',messageId:'cold'}})
 const hot=await store.remember(scope,{topic:'experience',key:'used-anchor-hot',text:renderLiteralMemory('Hot memory body.'),source:{sessionId:'seed',messageId:'hot'}})
 const items=(await store.index(scope)).entries
 assert.ok(cold&&hot)
 await recordUsage(store,scope,'readCount',{entries:[items.find(row=>row.key==='used-anchor-hot')]})
 const usagePath=join(store.directory(scope),'usage.json')
 const usage=await readUsage(store,scope)
 for(const row of Object.values(usage.entries))row.lastAccess.at=new Date(check-1000).toISOString()
 await atomicWrite(usagePath,JSON.stringify(usage))
 await atomicWrite(join(ctx.runtimePaths.skills,'old-test-skill','SKILL.md'),'---\nname: old-test-skill\ndescription: Cold injected skill fixture\n---\n\nCold skill instructions.\n')
 const installed=(await installedSkills(ctx.runtimePaths)).items.find(item=>item.name==='old-test-skill')
 assert.ok(installed)
 await h.service.routerSelfCheck(check-2*3600000)
 await h.service.routerSelfCheck(check)
 await eventually(async()=>(await readTemperature(store))?.checkedAt===check,'temperature updated by two-hour self-check')
 await ctx.reflection.whenIdle()
 const snapshot=await readTemperature(store)
 assert.equal(resourceTemperature(snapshot,memoryTemperatureId(items.find(row=>row.key==='old-anchor-cold').id),[items[0].updatedAt]),'cold')
 assert.equal(resourceTemperature(snapshot,installedTemperatureId(installed.id),[installed.createdAt,installed.updatedAt]),'cold')
 t.mock.timers.enable({apis:['Date'],now:check+1})
 await h.receive(channelMessage('explicit-memory'));await h.service.whenIdle()
 await h.receive(channelMessage('explicit-skill'));await h.service.whenIdle()
 assert.match(observed[0],/used-anchor-hot/)
 assert.doesNotMatch(observed[0],/old-anchor-cold|old-test-skill/)
 assert.match(explicit.join('\n'),/Cold memory body/)
 assert.match(explicit.join('\n'),/Cold skill instructions/)
 const next=check+2*3600000
 t.mock.timers.setTime(next)
 await h.service.routerSelfCheck(next)
 await eventually(async()=>(await readTemperature(store))?.checkedAt===next,'next self-check reclassifies used resources')
 const updated=await readTemperature(store)
 assert.equal(resourceTemperature(updated,memoryTemperatureId(items.find(row=>row.key==='old-anchor-cold').id),[items[0].updatedAt]),'hot')
 assert.equal(resourceTemperature(updated,installedTemperatureId(installed.id),[installed.createdAt,installed.updatedAt]),'hot')
})
