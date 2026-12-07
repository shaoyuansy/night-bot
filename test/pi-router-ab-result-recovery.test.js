import test from 'node:test'
import assert from 'node:assert/strict'
import {residentRouterHost,channelMessage,requestEnvelope,requestTools,requestText,eventually} from './fixtures/resident-router-host.js'
import {nativeTestTimeout} from './fixtures/native-lifecycle.js'
for(const mode of ['read-timeout','cold-before-requeue','model-unavailable'])test('AB outcome recovery: '+mode,{timeout:nativeTestTimeout(65000)},async t=>{
 const aEntered=Promise.withResolvers(),releaseA=Promise.withResolvers()
 t.after(()=>releaseA.resolve())
 let h,failures=0,bFinished=false,injected=false,hasRestarted=false
 const followed=new Set(),deferFault=Promise.withResolvers()
 const plans=new Set(), runs=new Map(), replies=new Set()
 const idA='observe-a-task',idB='observe-b-task'
 const wrapStore=store=>({...store,
  command:async c=>{
   if(mode==='cold-before-requeue'&&!hasRestarted&&injected&&c.kind==='router.shared.defer-steered'){
    deferFault.resolve();throw Object.assign(new Error('fixture service stopped before deferral commit'),{code:'FIXTURE_SERVICE_STOP'})
   }
   return store.command(c)
  },query:async q=>{
  const result=await store.query(q)
  if(mode!=='model-unavailable'&&!injected&&bFinished&&q.kind==='router.reply-history'&&q.notificationId){
   failures++;injected=mode!=='cold-before-requeue'||failures===2
   throw Object.assign(new Error('fixture result receipt read timed out'),{code:'ETIMEDOUT'})
  }
  return result
 }})
 h=await residentRouterHost(t,async body=>{
  const tools=requestTools(body),text=requestText(body),tail=body.messages.at(-1)
  const last=body.messages.findLast(m=>m.tool_calls)?.tool_calls?.at(-1)?.function?.name
  if(tools.includes('task_result')){
   if(tail.role==='tool')return {text:'Work finished.'}
   const isA=text.some(s=>s.includes('KEEP_A_WAITING'))
   const k=isA?idA:idB;runs.set(k,(runs.get(k)??0)+1)
   if(isA){aEntered.resolve();await releaseA.promise}else bFinished=true
   return {tool:'task_result',args:{decision:{action:'blocked',summary:isA?'A_VERIFIED':'B_VERIFIED',evidence:['fixture read'],limitations:[],nextStep:{action:'Verify remaining fixture',owner:'Router',deadline:'2099-01-01T00:00:00Z'}}}}
  }
  const packet=requestEnvelope(body,'Router 请求：');if(!packet||!tools.includes('resident_router_settle'))return {text:'No work.'}
  if(tail.role==='tool'&&last==='resident_router_settle')return {text:'Settled.'}
  const e=packet.events.find(x=>x.source&&!plans.has(x.source.messageId))
  if(e){
   const k=e.source.messageId==='A'?idA:idB;plans.add(e.source.messageId)
   return {tool:'resident_task_plan',args:{operationId:'plan-'+k,sourceId:e.source.sourceId,messageVersion:e.source.version,tasks:[{taskId:k,title:k,objective:'Verify fixture only',handoff:k===idA?'KEEP_A_WAITING':'READ_B_ONLY',requirements:[]}],dependencies:[]}}
  }
  const context=text.flatMap(s=>s.split('\n')).findLast(l=>l.startsWith('{"asOf":')&&l.includes('"sourceTaskLinks"'))
  const events=packet.events.filter(x=>x.taskEventId)
  const pending=events.find(x=>!replies.has(x.taskEventId))
  if(mode==='model-unavailable'&&pending?.taskId===idB&&!injected){
   failures++;injected=true;return {error:'fixture model temporarily unavailable',errorStatus:503}
  }
  if(pending&&context){
   const binding=JSON.parse(context).taskOutcomeReplies?.find(x=>x.outcomeEventId===pending.taskEventId)
   if(binding){replies.add(pending.taskEventId);return {tool:'resident_router_reply',args:{...binding,replyPurpose:'task-update',text:pending.taskId===idA?'A_VERIFIED':'B_VERIFIED'}}}
  }
  const ready=events.find(x=>replies.has(x.taskEventId)&&!followed.has(x.taskEventId))
  if(ready){
   const t=await h.query('task.get',{taskId:ready.taskId})
   followed.add(ready.taskEventId)
   return {tool:'resident_progress_follow_up',args:{operationId:'follow-'+ready.taskId,taskId:ready.taskId,taskVersion:[t.requirementRevision,t.controlRevision,t.contextRevision??0],nextStep:{action:'Verify remaining fixture',owner:'Router',expectedAt:'2099-01-01T00:00:00Z',estimated:false}}}
  }
  return {tool:'resident_router_settle',args:{operationId:'settle:'+packet.events.map(x=>x.id).join(','),eventIds:packet.events.map(x=>x.id)}}
 },{wrapStore,config:{globalRouter:true,inspectionIntervalMs:0},transportCapabilities:{quotedReplies:['chat-room']}})
 if(mode!=='cold-before-requeue'){
  await h.receive(channelMessage('A',{text:'请读 A 项。'}))
  await aEntered.promise
 }
 await h.receive(channelMessage('B',{text:'再读 B 项。',conversationId:'other-room'}))
 await eventually(()=>injected,'B first outcome read or model call fails',t.signal)
 const bScope=h.host.ctx.channels.identity(channelMessage('B',{conversationId:'other-room'})).sessionId
 const bPending=async()=> (await h.query('router.inbox',{conversationId:bScope})).filter(x=>x.kind==='task.completed')
 if(mode==='cold-before-requeue'){
  await deferFault.promise
  await h.service.whenIdle().catch(e=>{if(e.code!=='FIXTURE_SERVICE_STOP')throw e})
  const [queued]=await bPending()
  assert.ok(queued&&!queued.sharedHold);assert.equal(h.sent.filter(s=>s.text==='B_VERIFIED').length,0)
  hasRestarted=true
  await h.restart()
 }else{
  await eventually(async()=>h.sent.some(s=>s.text==='B_VERIFIED')&&!(await bPending()).length,'B replied and handled while A is active',t.signal).catch(async e=>{t.diagnostic(JSON.stringify({sends:h.sent.map(s=>s.text),results:h.results.map(x=>[x.name,x.result.isError,x.result.value?.result?.pendingTaskOutcomes??null]),errors:h.errors.map(x=>x.message??String(x)),pending:(await bPending()).map(x=>({hold:!!x.sharedHold,reviewed:x.reviewedPacketIds?.length}))}));throw e})
  releaseA.resolve()
 }
 await h.service.whenIdle()
 const pendingAfterRecovery=await bPending()
 if(pendingAfterRecovery.length)t.diagnostic(JSON.stringify({sends:h.sent.map(s=>s.text),tools:h.results.map(x=>[x.name,x.result.isError,x.result.value?.result?.pendingTaskOutcomes??null])}))
 assert.deepEqual(pendingAfterRecovery,[])
 const beforeRestart=h.sent.length
 await h.restart()
 await h.service.whenIdle()
 assert.equal(h.sent.length,beforeRestart,'restart did not resend')
 const rows=(await h.query('notification.list')).filter(n=>n.kind==='router-reply')
 assert.equal(rows.filter(n=>n.state==='delivered'&&n.payload.text==='B_VERIFIED'&&n.payload.conversationId===bScope).length,1)
 const b=await h.query('task.get',{taskId:idB})
 assert.deepEqual([...plans],mode==='cold-before-requeue'?['B']:['A','B'])
 assert.equal(failures,mode==='cold-before-requeue'?2:1);assert.deepEqual([...runs.values()],mode==='cold-before-requeue'?[1]:[1,1])
 assert.equal(b.status,'completed')
 if(mode!=='cold-before-requeue'){
  assert.equal((await h.query('task.get',{taskId:idA})).status,'completed')
  assert.equal(h.sent.filter(s=>s.text==='A_VERIFIED').length,1)
 }
 assert.equal(h.sent.filter(s=>s.text==='B_VERIFIED').length,1)
})
