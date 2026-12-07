import test from 'node:test'
import assert from 'node:assert/strict'
import {GLOBAL_ROUTER_SESSION} from '../src/channels/router-identity.js'
import {channelMessage,eventually,requestEnvelope,requestText,requestTools,residentRouterHost} from './fixtures/resident-router-host.js'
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

for(const length of [16,20,21,31])test(`backlog (${length}) steers at most 20 and leaves overflow for normal delivery`,{timeout:nativeTestTimeout(65000)},async t=>{
 const started=Promise.withResolvers(),firstRelease=Promise.withResolvers(),queryGate=Promise.withResolvers(),queryStarted=Promise.withResolvers()
 const names=Array.from({length},(_,i)=>'overflow-'+(i+1))
 const groups=[names.slice(0,20),names.slice(20)].filter(ids=>ids.length)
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
  try{if(i===0&&groups.length>1){await new Promise(resolve=>setTimeout(resolve,120));assert.equal(Boolean(hasQueued()),false)}}
  finally{gate.release.resolve()}
 }
 await h.service.whenIdle()
 assert.deepEqual(seen,[['overflow-start'],...groups])
})

test('a second channel steers with its own prompt, quote and reply destination',{timeout:nativeTestTimeout(45000)},async t=>{
 const first=Promise.withResolvers(),release=Promise.withResolvers(),second=Promise.withResolvers()
 t.after(()=>release.resolve())
 const seen=new Set()
 const h=await residentRouterHost(t,async request=>{
  const e=requestEnvelope(request,'Router 请求：')?.events?.[0]
  if(!e?.source||seen.has(e.id))return {text:'Done'}
  seen.add(e.id)
  if(e.source.messageId==='source-a'){first.resolve();await release.promise}
  else{
    assert.equal(e.source.messageId,'source-b')
    assert.ok(!requestText(request).some(text=>text.includes('PRIVATE_SCOPE_A_MARKER')))
    second.resolve()
  }
  return {tool:'resident_router_reply',args:{operationId:'reply-'+e.id,sourceId:e.sourceId,messageVersion:e.messageVersion,replyPurpose:'direct-answer',text:e.source.messageId==='source-a'?'Confirmed in the first room':'Confirmed in the second room'}}
 },{config:{globalRouter:true},strictModelDecisions:true,channelIds:['resident-fixture','second-fixture']})
 await h.receive(channelMessage('source-a',{text:'PRIVATE_SCOPE_A_MARKER'}));await first.promise
 await h.receive(channelMessage('source-b',{channelId:'second-fixture',conversationId:'second-room',text:'Question in channel B'}))
 await eventually(()=>h.host.ctx.agents.get(GLOBAL_ROUTER_SESSION)?.piSession?.agent.hasQueuedMessages(),'steer from second channel before first answer')
 release.resolve();await second.promise;await h.service.whenIdle()
 assert.deepEqual(h.sent.map(row=>[row.text,row.replyToMessageId]),[['Confirmed in the first room','source-a'],['Confirmed in the second room','source-b']])
})

test('Web operator input steers during an ordinary turn without leaking into the external reply',{timeout:nativeTestTimeout(45000)},async t=>{
 const first=Promise.withResolvers(),release=Promise.withResolvers()
 t.after(()=>release.resolve())
 const done=new Set()
 let operatorReplied=false
 const h=await residentRouterHost(t,async request=>{
  const e=requestEnvelope(request,'Router 请求：')?.events?.[0]
  if(e?.kind==='operator.message'){
   assert.ok(!requestText(request).some(text=>text.includes('PRIVATE_CHAT_MARKER')))
   assert.equal(e.operator.requestId,'web-steer-exact-request')
   if(!operatorReplied){operatorReplied=true;return {tool:'resident_operator_reply',args:{eventId:e.id,text:'Web only result'}}}
   if(!done.has(e.id)){done.add(e.id);return {tool:'resident_router_settle',args:{operationId:'web-steer-settle',eventIds:[e.id]}}}
  }else if(e&&!done.has(e.id)){
   done.add(e.id)
   first.resolve(e.source.conversationId);await release.promise
   return {tool:'resident_router_reply',args:{operationId:'origin-web-steer-test',sourceId:e.sourceId,messageVersion:e.messageVersion,replyPurpose:'direct-answer',text:'Channel result'}}
  }
  return {text:'Done'}
 },{config:{globalRouter:true},strictModelDecisions:true})
 await h.receive(channelMessage('initial-chat',{text:'PRIVATE_CHAT_MARKER'}))
 const conversationId=await first.promise,requestId='web-steer-exact-request'
 await h.service.sendRouterOperatorMessage({conversationId,requestId,text:'Web read-only question'})
 await eventually(()=>h.host.ctx.agents.get(GLOBAL_ROUTER_SESSION)?.piSession?.agent.hasQueuedMessages(),'operator input enters native steer')
 release.resolve();await h.service.whenIdle()
 assert.equal(operatorReplied,true)
 const result=await h.service.routerOperatorRequest({conversationId,requestId})
 assert.equal(result.status,'accepted')
 assert.equal(h.results.find(row=>row.name==='resident_operator_reply')?.result.value?.result?.text,'Web only result')
 assert.equal((await h.query('router.batch-events',{conversationId,eventIds:[result.eventId]}))[0].state,'consumed')
 assert.deepEqual(h.sent.map(row=>row.text),['Channel result'])
})

test('ordinary input enters native steer during a background Router receipt',{timeout:nativeTestTimeout(45000)},async t=>{
 const started=Promise.withResolvers(),release=Promise.withResolvers()
 t.after(()=>release.resolve())
 const seen=new Set()
 const h=await residentRouterHost(t,async request=>{
  if(requestTools(request).includes('task_result')&&!requestTools(request).includes('resident_router_settle'))return {tool:'task_result',args:{decision:{action:'blocked',summary:'Awaiting evidence',evidence:[],limitations:[]}}}
  const e=requestEnvelope(request,'Router 请求：')?.events?.[0]
  if(!e||seen.has(e.id))return {text:'Done'}
  seen.add(e.id)
  if(e.source?.messageId==='setup-reminder')return {tool:'resident_task_plan',args:{operationId:'reminder-setup',sourceId:e.sourceId,messageVersion:e.messageVersion,dependencies:[],tasks:[{taskId:'real-background-reminder-fixture',title:'Check for the reviewer reply',objective:'Read an eventual reviewer reply',requirements:[],handoff:'Return findings only, without external messages.',nextStep:{action:'Check reviewer reply',owner:'Router',expectedAt:new Date(Date.now()+2500).toISOString(),estimated:true,waitKind:'reply'}}]}}
  if(e.kind==='router.self-check'){
    started.resolve();await release.promise
    return {tool:'resident_router_settle',args:{operationId:'fixture-background-complete',eventIds:[e.id],
     followUpDecisions:[{eventId:e.id,decision:'waiting',reason:'Reviewer reply is still missing.'}]}}
  }
  if(e.source?.messageId==='live-channel-during-check')return {tool:'resident_router_reply',args:{operationId:'fixture-foreground-complete',sourceId:e.sourceId,messageVersion:e.messageVersion,replyPurpose:'direct-answer',text:'The reply reached this room.'}}
  return {text:'Done'}
 },{config:{globalRouter:true,asyncOutcomeAssessment:true},strictModelDecisions:true})
 await h.receive(channelMessage('setup-reminder'))
 await h.service.whenIdle()
 await h.service.routerSelfCheck(Date.now()+120000)
 await started.promise
 await h.receive(channelMessage('live-channel-during-check'))
 await eventually(()=>h.host.ctx.agents.get(GLOBAL_ROUTER_SESSION)?.piSession?.agent.hasQueuedMessages(),'foreground queued into running background')
 assert.equal(h.sent.length,0)
 release.resolve();await h.service.whenIdle()
 assert.deepEqual(h.sent.map(row=>[row.replyToMessageId,row.text]),[['live-channel-during-check','The reply reached this room.']])
})

test('a message arriving after successful settlement starts a new writable Router turn',{timeout:nativeTestTimeout(45000)},async t=>{
 const first=Promise.withResolvers(),allowSettle=Promise.withResolvers(),settleEnded=Promise.withResolvers(),finishSdkTurn=Promise.withResolvers()
 t.after(()=>{allowSettle.resolve();finishSdkTurn.resolve()})
 let scope,plans=0,firstSettled=false,secondSettled=false
 const handled=new Set()
 const h=await residentRouterHost(t,async request=>{
  const tools=requestTools(request)
  if(tools.includes('task_result')&&!tools.includes('resident_router_settle'))
    return {tool:'task_result',args:{decision:{action:'blocked',summary:'Test complete',evidence:[],limitations:[]}}}
  const e=requestEnvelope(request,'Router 请求：')?.events?.[0]
  if(!e?.source)return {text:'Done'}
  if(handled.has(e.id)){
    if(e.source.messageId==='arrival-after-settlement'&&!secondSettled){
      secondSettled=true
      return {tool:'resident_router_settle',args:{operationId:'settle-created-second',eventIds:[e.id]}}
    }
    return {text:'Done'}
  }
  handled.add(e.id)
  if(e.source.messageId==='settled-before-arrival'){
    scope=e.source.conversationId;first.resolve();await allowSettle.promise
    return {tool:'resident_router_settle',args:{operationId:'finish-first',eventIds:[e.id],noTaskDispositions:[{eventId:e.id,outcome:'not-assigned',sourceQuote:e.source.text,reason:'Fixture read.'}]}}
  }
  assert.equal(e.source.messageId,'arrival-after-settlement')
  plans++
  return {tool:'resident_task_plan',args:{operationId:'create-after-settle',sourceId:e.sourceId,messageVersion:e.messageVersion,dependencies:[],
    tasks:[{taskId:'create-after-settle',title:'Check the new source',objective:'Inspect only the input',requirements:[],handoff:'Read and report.'}]}}
 },{config:{globalRouter:true},strictModelDecisions:true})
 await h.receive(channelMessage('settled-before-arrival'));await first.promise
 const sdk=h.host.ctx.agents.get(GLOBAL_ROUTER_SESSION).piSession.agent
 const unsubscribe=sdk.subscribe(async e=>{
   if(e.type==='tool_execution_end'&&e.toolName==='resident_router_settle'&&!firstSettled){
     firstSettled=true;settleEnded.resolve()
     // Reproduce a busy SDK after the prior business turn already closed.
     await finishSdkTurn.promise
   }
 })
 t.after(unsubscribe)
 allowSettle.resolve();await settleEnded.promise
 await h.receive(channelMessage('arrival-after-settlement',{text:'Please investigate this new case.'}))
 try {
   // The SDK is intentionally still writable only for its old round.
   // The scheduler must leave the incoming item in its durable inbox.
   await new Promise(resolve=>setTimeout(resolve,200))
   assert.equal(Boolean(sdk.hasQueuedMessages()),false,'never steer into the concluded round')
 } finally { finishSdkTurn.resolve() }
 await h.service.whenIdle()
 const task=(await h.query('task.get',{taskId:'create-after-settle'}))
 assert.equal(task?.taskId,'create-after-settle')
 assert.equal(plans,1)
 assert.equal((await h.query('router.inbox',{conversationId:scope})).some(row=>row.source?.messageId==='arrival-after-settlement'),false)
})
