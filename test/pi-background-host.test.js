import test from 'node:test'
import assert from 'node:assert/strict'
import {setTimeout as delay} from 'node:timers/promises'
import {residentRouterHost,channelMessage,requestEnvelope,requestTools} from './fixtures/resident-router-host.js'
import {nativeTestTimeout} from './fixtures/native-lifecycle.js'
import {officialConversationContextBudget} from '../src/runtime/pi-official-settings.js'

test('real Router between the former idle waterline and foreground waterline does not start a background summary',{timeout:nativeTestTimeout(60000)},async t=>{
 let summaries=0,settles=0
 const h=await residentRouterHost(t,body=>{
  if(!requestTools(body).includes('resident_router_settle')){
   summaries++
   return {text:'Synthetic summary of already-settled events.'}
  }
  if(body.messages.at(-1)?.role==='tool')return {text:'Settled'}
  const input=requestEnvelope(body,'Router 请求：')
  settles++
  return {tool:'resident_router_settle',args:{eventIds:input.events.map(event=>event.id),operationId:'no-idle-summary:'+input.events.map(event=>event.id).join(',')}}
 },{config:{globalRouter:true},hostOptions:{hostConfig:config=>{config.providers.fixture.models[0].contextWindow=131072;return config}}})
 const phases=[]
 h.host.ctx.on('night/agent-observation',(_actor,record)=>{if(record.summary?.phase)phases.push(record.summary.phase)})
 const first=channelMessage('no-idle-summary-0'),conversationId=h.host.ctx.channels.identity(first).sessionId
 await h.receive(first);await h.service.whenIdle()
 const sessionId=(await h.query('router.get',{conversationId})).activeSessionId
 const session=h.host.ctx.agents.get(sessionId).piSession
 const {backgroundTokens,foregroundTokens}=officialConversationContextBudget(session.model)
 // Supply a controlled reading to the real Router/Pi boundary rather than
 // depending on token estimation of scripted output or tool declarations.
 t.mock.method(session,'getContextUsage',()=>({tokens:Math.floor((backgroundTokens+foregroundTokens)/2)}))
 await h.receive(channelMessage('no-idle-summary-1'));await h.service.whenIdle()
 await delay(40)
 assert.equal(summaries,0)
 assert.ok(!phases.some(phase=>phase.startsWith('background-compaction')))
 const count=settles,previous=await h.host.ctx.sessionPersistence.readNative(sessionId,{requireComplete:true})
 assert.ok(!previous.entries.some(entry=>entry.type==='compaction'))
 await h.restart({restoreIdleRouters:true,waitForRouter:true});await h.service.whenIdle()
 await h.receive(first);await h.service.whenIdle()
 assert.equal(settles,count,'cold duplicate does not repeat the Router action')
 assert.equal((await h.query('router.get',{conversationId})).activeSessionId,sessionId)
 assert.equal(summaries,0)
})
