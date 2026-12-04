import test from 'node:test'
import assert from 'node:assert/strict'
import {GLOBAL_ROUTER_SESSION} from '../src/channels/router-identity.js'
import {channelMessage,eventually,requestEnvelope,requestTools,residentRouterHost} from './fixtures/resident-router-host.js'
import {nativeTestTimeout} from './fixtures/native-lifecycle.js'

test('Router steers the waiting messages together before the previous request has finished',{timeout:nativeTestTimeout(40000)},async t=>{
 const first=Promise.withResolvers(), finish=Promise.withResolvers(), collect=Promise.withResolvers(), allowCollect=Promise.withResolvers()
 const second=Promise.withResolvers(), finishSecond=Promise.withResolvers()
 t.after(()=>{finish.resolve();finishSecond.resolve();allowCollect.resolve()})
 let seen=[],scope,heldCollection=false
 const h=await residentRouterHost(t,async request=>{
   if(!requestTools(request).includes('resident_router_settle'))return {text:'No work'}
   const events=requestEnvelope(request,'Router 请求：')?.events
   if(!events?.length)return {text:'No work'}
   const names=events.map(event=>event.source.messageId)
   if(seen.some(e=>e.join(',')===names.join(',')))return {text:'done'}
   seen.push(names)
   if(names[0]==='steer-first'){
     scope=events[0].source.conversationId
     first.resolve()
     await finish.promise
     const [e]=events
     return {tool:'resident_router_reply',args:{operationId:'first-reply',sourceId:e.sourceId,messageVersion:e.messageVersion,replyPurpose:'direct-answer',text:'First reply'}}
   }
   if(names[0]==='steer-second'){second.resolve();await finishSecond.promise}
   const eventIds=events.map(e=>e.id)
   return {tool:'resident_router_settle',args:{operationId:'finish-'+names.join('-'),eventIds,noTaskDispositions:events.map(e=>({eventId:e.id,outcome:'not-assigned',sourceQuote:e.source.text,reason:'Fixture received the supplement'}))}}
 },{config:{globalRouter:true},strictModelDecisions:true,wrapStore:raw=>new Proxy({...raw},{get(target,key){
   if(key==='query')return async args=>{
     if(args.kind==='router.inbox-page'&&args.lane==='foreground'&&heldCollection){
       collect.resolve()
       await allowCollect.promise
     }
     return target.query(args)
   }
   const value=Reflect.get(target,key)
   return typeof value==='function'?value.bind(target):value
 }})})
 await h.receive(channelMessage('steer-first'))
 await first.promise
 heldCollection=true
 await h.receive(channelMessage('steer-second'))
 await collect.promise
 await h.receive(channelMessage('steer-third'))
 heldCollection=false
 allowCollect.resolve()
 await eventually(()=>h.host.ctx.agents.get(GLOBAL_ROUTER_SESSION)?.piSession?.agent.hasQueuedMessages(),'native steer queued before first reply')
 assert.equal(h.sent.length,0)
 finish.resolve()
 await second.promise
 await h.receive(channelMessage('steer-fourth'))
 await eventually(()=>h.host.ctx.agents.get(GLOBAL_ROUTER_SESSION)?.piSession?.agent.hasQueuedMessages(),'next steer after the previous steer was admitted')
 finishSecond.resolve()
 await h.service.whenIdle()
 assert.deepEqual(seen,[['steer-first'],['steer-second','steer-third'],['steer-fourth']])
 const events=await h.query('router.inbox',{conversationId:scope,limit:10})
 assert.equal(events.length,0)
 assert.equal(h.sent.length,1)
})

for(const length of [16,31])test(`existing backlog (${length}) drains without another arrival after Pi accepts each batch`,{timeout:nativeTestTimeout(65000)},async t=>{
 const started=Promise.withResolvers(),firstRelease=Promise.withResolvers(),queryGate=Promise.withResolvers(),queryStarted=Promise.withResolvers()
 const names=Array.from({length},(_,i)=>'overflow-'+(i+1))
 const groups=Array.from({length:Math.ceil(length/15)},(_,i)=>names.slice(i*15,(i+1)*15))
 const gates=new Map(groups.map(ids=>[ids[0],{received:Promise.withResolvers(),release:Promise.withResolvers()}]))
 t.after(()=>{firstRelease.resolve();queryGate.resolve();for(const {release}of gates.values())release.resolve()})
 let seen=[],closeGate=true
 const h=await residentRouterHost(t,async request=>{
  if(!requestTools(request).includes('resident_router_settle'))return {text:'Done'}
  const es=requestEnvelope(request,'Router 请求：')?.events
  if(!es?.length)return {text:'Done'}
  const ids=es.map(e=>e.source.messageId)
  if(seen.some(e=>e.join(',')===ids.join(',')))return {text:'Done'}
  seen.push(ids)
  if(ids[0]==='overflow-start'){started.resolve();await firstRelease.promise}
  const gate=gates.get(ids[0])
  if(gate){gate.received.resolve(ids);await gate.release.promise}
  return {tool:'resident_router_settle',args:{operationId:'settle-'+ids[0],eventIds:es.map(e=>e.id),noTaskDispositions:es.map(e=>({eventId:e.id,outcome:'not-assigned',sourceQuote:e.source.text,reason:'Fixture read'}))}}
 },{config:{globalRouter:true},strictModelDecisions:true,wrapStore:store=>({...store,async query(q){if(closeGate&&q.kind==='router.inbox-page'&&q.lane==='foreground'){const page=await store.query(q);queryStarted.resolve();await queryGate.promise;return page}return store.query(q)}})})
 const hasQueued=()=>h.host.ctx.agents.get(GLOBAL_ROUTER_SESSION)?.piSession?.agent.hasQueuedMessages()
 await h.receive(channelMessage('overflow-start'));await queryStarted.promise
 for(const id of names)await h.receive(channelMessage(id))
 closeGate=false;queryGate.resolve()
 await started.promise
 await eventually(hasQueued,'first steer')
 firstRelease.resolve()
 for(const [i,group]of groups.entries()){
  const gate=gates.get(group[0])
  assert.deepEqual(await gate.received.promise,group)
  try{if(i<groups.length-1)await eventually(hasQueued,'next existing batch before the current steer finishes',AbortSignal.timeout(2500))}
  finally{gate.release.resolve()}
 }
 await h.service.whenIdle()
 assert.deepEqual(seen,[['overflow-start'],...groups])
})
