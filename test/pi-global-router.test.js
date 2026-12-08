import {initializeMemoryTaskWorkspace} from './fixtures/memory-host.js'
import {routerSessionView,taskSessionView,globalRouterSessionView} from '../packages/web-console/server/session-view.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {readFile,writeFile} from 'node:fs/promises'
import {decodePiJournal} from '../src/runtime/pi-journal.js'
import {createServer} from 'node:http'
import {DatabaseSync} from 'node:sqlite'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'
import {createRouterOperatorAuth,createRouterOperatorHttp} from '../src/channels/router-operator.js'
import {setImmediate as nextTurn} from 'node:timers/promises'
import {channelMessage,requestEnvelope,requestText,requestTools,eventually,scheduleFixtureReview} from './fixtures/resident-router-host.js'
import {residentRouterHost} from './fixtures/router-deferred-decisions.js'
import {registerResidentRouterTools} from '../src/channels/resident-router-business.js'
import {STANDALONE_SELF_CHECK_SCOPE} from '../src/channels/router-self-check.js'
import {nativeTestTimeout} from './fixtures/native-lifecycle.js'
import {GLOBAL_ROUTER_SESSION,scopedRouterMessages,freshRouterPacket,selectRouterConversation} from '../src/channels/global-router.js'

const settle=input=>({tool:'resident_router_settle',args:{operationId:'settle:'+input.events.map(event=>event.id).join(','),eventIds:input.events.map(event=>event.id),
  ...input.events.some(event=>event.selfCheck?.followUpPlanId||event.externalProgress?.followUpDispositionRequired)
    ?{followUpDecisions:input.events.filter(event=>event.selfCheck?.followUpPlanId||event.externalProgress?.followUpDispositionRequired)
      .map(event=>({eventId:event.id,decision:'unresolved',reason:'This fixture intentionally does not assert new business evidence for the existing plan.'}))}:{},
  noTaskDispositions:input.events.filter(event=>event.source).map(({id,source})=>({eventId:id,sourceQuote:source.text,outcome:'context-only',reason:'Only context'}))}})
test('shared Router queue gives older users priority and alternates aged internal work',()=>{
  const stamp=ms=>new Date(ms).toISOString(),now=120000
  const heads=[{id:'new',userAt:stamp(115000)},{id:'older',userAt:stamp(95000)},{id:'background',internalAt:stamp(61000)}]
  assert.equal(selectRouterConversation(heads,now),'older')
  heads[2].internalAt=stamp(60000)
  assert.equal(selectRouterConversation(heads,now),'background')
  assert.equal(selectRouterConversation(heads,now,true),'older')
  assert.equal(selectRouterConversation([heads[2]],now,true),'background')
})

test('a self-check queue head never outranks normal work, even when much older',()=>{
 const stamp=ms=>new Date(ms).toISOString(),now=120000
 const oldCheck={id:'check',selfCheckAt:stamp(1000)}
 assert.equal(selectRouterConversation([oldCheck,{id:'user',userAt:stamp(119999)}],now),'user')
 assert.equal(selectRouterConversation([oldCheck,{id:'outcome',internalAt:stamp(119999)}],now),'outcome')
 assert.equal(selectRouterConversation([oldCheck],now),'check')
})

function retireSyntheticWorkWake(h,taskId){
 // These fixtures represent already idle Work, not a fresh task assignment.
 const db=new DatabaseSync(join(h.host.ctx.runtimePaths.state,'tasks.sqlite'))
 try{db.prepare("DELETE FROM dynamic_wakes WHERE json_extract(body,'$.taskId')=?").run(taskId)}finally{db.close()}
}

test('minute task reminder in the actual scheduler reaches one Router and yields to fresh user input',{timeout:nativeTestTimeout(45000)},async t=>{
 const foreground=Promise.withResolvers(),release=Promise.withResolvers()
 t.after(()=>release.resolve())
 const lookup=Promise.withResolvers(), allowLookup=Promise.withResolvers()
 const observation=Promise.withResolvers(), releaseObservation=Promise.withResolvers()
 let blockReminderLookup=false,blockObservation=false
 t.after(()=>{allowLookup.resolve();releaseObservation.resolve()})
 const seen=[]
 const requests=[]
 const h=await residentRouterHost(t,async body=>{
  const input=requestEnvelope(body,'Router 请求：')
  if(!input||lastCall(body)==='resident_router_settle')return {text:'Done'}
  const e=input.events[0]
  if(e.source?.messageId==='busy'){
   foreground.resolve()
   await release.promise
  }
  if(e.selfCheck?.taskReminder)requests.push(e.selfCheck.taskReminder)
  seen.push(e.source?.messageId??e.kind)
  return settle(input)
 },{config:{globalRouter:true},strictModelDecisions:true,wrapStore:store=>({...store,async query(query){
   if(blockObservation&&query.kind==='router.outcome-gaps.observe'){
     observation.resolve();await releaseObservation.promise
   }
   if(blockReminderLookup&&query.kind==='router.inbox-page'&&query.lane==='self-check'){
     lookup.resolve();await allowLookup.promise
   }
   return store.query(query)
 }})})
 const seed=channelMessage('reminder-source',{conversationId:'reminder-room'})
 await h.receive(seed)
 await h.service.whenIdle()
 const scope=h.host.ctx.channels.identity(seed).sessionId
 const source=(await h.query('source.list')).find(row=>row.messageId==='reminder-source')
 await h.store.command({id:'reminder-work',kind:'task.create',args:{taskId:'reminder-work',groupId:scope,
  conversationId:scope,ownerActorId:source.actorId,sourceRefs:[source.sourceId],request:'Check due acceptance'}})
 retireSyntheticWorkWake(h,'reminder-work')
 await h.service.routerSelfCheck(Date.now())
 const {nextAt}=await h.query('router.self-check.clock')
 await scheduleFixtureReview(h,['reminder-work'],nextAt)
 await h.receive(channelMessage('busy',{conversationId:'busy-room'}))
 await foreground.promise
 await h.service.routerSelfCheck(nextAt-1)
 assert.equal((await h.query('router.inbox',{conversationId:scope})).some(row=>row.selfCheck?.taskReminder),false)
 // Prove priority before the reminder is offered, not after it already
 // entered Pi. An already-offered packet must not be removed or reordered.
 blockReminderLookup=true
 blockObservation=true
 await h.service.routerSelfCheck(nextAt)
 await observation.promise
 await lookup.promise
 await h.receive(channelMessage('correction',{conversationId:'reminder-room'}))
 blockReminderLookup=false
 allowLookup.resolve()
 release.resolve()
 await h.service.whenIdle()
 assert.deepEqual(seen.slice(-3),['busy','correction','router.self-check'])
 releaseObservation.resolve()
 assert.equal(requests.length,1)
 assert.equal(requests[0].expectedAt,new Date(nextAt).toISOString())
 assert.deepEqual(requests[0].original,{sourceId:source.sourceId,messageVersion:source.version,actorId:source.actorId})
 await h.service.routerSelfCheck(nextAt+60_000)
 await h.service.whenIdle()
 assert.equal(requests.length,1)
 assert.equal(h.sent.length,0)
})

test('a due no-progress reply returns to initiator A after B supplements, not next-step owner C',{timeout:nativeTestTimeout(45000)},async t=>{
 const reply='已核实，本次验收记录还没更新。我会再次核对。'
 let seen
 const h=await residentRouterHost(t,body=>{
  const input=requestEnvelope(body,'Router 请求：')
  if(!input||lastCall(body)==='resident_router_settle')return {text:'Done'}
  const event=input.events[0],plan=event.selfCheck?.taskReminder
  if(!plan||lastCall(body)==='resident_router_reply')return settle(input)
  seen=plan
  assert.match(requestText(body).join('\n'),/核实仍无进展时.*通知原发起人/)
  assert.match(requestText(body).join('\n'),/还缺哪条事实、它会怎样改变决定.*翻页不是进展/)
  return call('resident_router_reply',{operationId:'notify-initiator-only',replyPurpose:'task-update',replyToSource:true,
    selfCheckEventId:event.id,sourceId:plan.original.sourceId,messageVersion:plan.original.messageVersion,
    recipientActorIds:[plan.original.actorId],text:reply})
 },{config:{globalRouter:true},strictModelDecisions:true,transportCapabilities:{quotedReplies:['chat-room']}})
 const a=channelMessage('original-a',{senderId:'alice'}),b=channelMessage('supplement-b',{senderId:'bob'})
 await h.receive(a);await h.service.whenIdle()
 const conversationId=h.host.ctx.channels.identity(a).sessionId
 const origin=(await h.query('source.list')).find(source=>source.messageId===a.messageId)
 const taskId='initiator-identity'
 const act=(id,kind,args)=>h.store.command({id,kind,args})
 await act('assign-id','task.create',{taskId,request:'Verify acceptance record',conversationId,groupId:conversationId,
  ownerActorId:origin.actorId,sourceRefs:[origin.sourceId],metadata:{authorizationSourceId:origin.sourceId}})
 retireSyntheticWorkWake(h,taskId)
 await h.receive(b);await h.service.whenIdle()
 const support=(await h.query('source.list')).find(source=>source.messageId===b.messageId)
 await act('supplement-id','task.supplement',{taskId,messageId:b.messageId,text:'Additional context',expectedRequirementRevision:1,
  expectedControlRevision:1,sourceRefs:[origin.sourceId,support.sourceId]})
 retireSyntheticWorkWake(h,taskId)
 const task=await h.query('task.get',{taskId})
 await h.service.routerSelfCheck(Date.now())
 const {nextAt}=await h.query('router.self-check.clock')
 await act('follow-up-id','router.external-progress.follow-up',{conversationId,taskId,
  taskVersion:[task.requirementRevision,task.controlRevision,task.contextRevision],
  nextStep:{action:'Verify the acceptance record',owner:'Carol',expectedAt:new Date(nextAt).toISOString(),estimated:false,waitKind:'scheduled'},
  collaborators:[{name:'Bob',actorId:support.actorId,responsibility:'Supply latest acceptance record'}]})
 await h.service.routerSelfCheck(nextAt);await h.service.whenIdle()
 assert.deepEqual(seen?.original,{sourceId:origin.sourceId,messageVersion:1,actorId:origin.actorId})
 assert.equal(seen.owner,'Carol')
 assert.deepEqual(seen.collaborators,[{name:'Bob',actorId:support.actorId,responsibility:'Supply latest acceptance record'}])
 assert.deepEqual(h.sent.map(row=>[row.text,row.replyToMessageId,row.replyToParticipantId]),[[reply,a.messageId,a.senderId]])
})

test('a due reminder review returns decision evidence guidance without auto-paging',{timeout:nativeTestTimeout(45000)},async t=>{
 let reviewed=0
 const requested=new Set()
 const h=await residentRouterHost(t,body=>{
  const text=requestText(body).join('\n')
  if(text.includes('NIGHT_ROUTER_SELF_CHECK_REVIEW'))return {text:'{"summary":"The required acceptance artifact is still unavailable.","limitations":[]}'}
  const input=requestEnvelope(body,'Router 请求：')
  if(!input||lastCall(body)==='resident_router_settle')return {text:'Done'}
  const event=input.events[0]
  if(event.selfCheck?.taskReminder&&!requested.has(event.id)){
   requested.add(event.id)
   return call('resident_self_check_review',{eventId:event.id,taskIds:event.selfCheck.taskIds,mode:'summary'})
  }
  if(event.selfCheck?.taskReminderReview){
   assert.match(text,/还缺哪条事实、它会怎样改变决定.*翻页不是进展/)
   assert.match(text,/证据不足不等于没有进展/)
   reviewed++
  }
  return settle(input)
 },{config:{globalRouter:true},strictModelDecisions:true})
 const a=channelMessage('deadline-evidence-origin')
 await h.receive(a);await h.service.whenIdle()
 const conversationId=h.host.ctx.channels.identity(a).sessionId
 const origin=(await h.query('source.list')).find(source=>source.messageId===a.messageId)
 const taskId='deadline-evidence-only'
 await h.store.command({id:'create-deadline-evidence',kind:'task.create',args:{taskId,request:'Verify acceptance artifact',conversationId,groupId:conversationId,
   ownerActorId:origin.actorId,sourceRefs:[origin.sourceId],metadata:{authorizationSourceId:origin.sourceId}}})
 retireSyntheticWorkWake(h,taskId)
 const task=await h.query('task.get',{taskId})
 await h.service.routerSelfCheck(Date.now())
 const {nextAt}=await h.query('router.self-check.clock')
 await h.store.command({id:'follow-up-deadline-evidence',kind:'router.external-progress.follow-up',args:{conversationId,taskId,
   taskVersion:[task.requirementRevision,task.controlRevision,task.contextRevision??0],
   nextStep:{action:'Verify acceptance artifact',owner:'Carol',expectedAt:new Date(nextAt).toISOString(),estimated:false,waitKind:'scheduled'}}})
 await h.service.routerSelfCheck(nextAt);await h.service.whenIdle()
 assert.equal(reviewed,1)
 assert.equal(h.results.filter(row=>row.name==='resident_self_check_review'&&!row.result.isError).length,1)
 assert.equal(h.sent.length,0)
})

test('Router evidence-page acceptance acknowledges the parent even without a second model action',{timeout:nativeTestTimeout(45000)},async t=>{
 const taskId='fixture-review-handoff'
 let summaryEventId,rootEventId,finished=false
 const h=await residentRouterHost(t,body=>{
  if(requestText(body).join('\n').includes('NIGHT_ROUTER_SELF_CHECK_REVIEW'))
   return {text:'{"summary":"Fixture review evidence.","limitations":[]}'}
  const input=requestEnvelope(body,'Router 请求：'),last=lastCall(body)
  if(!input||last==='resident_router_settle')return {text:'Done'}
  const event=input.events[0]
  if(event.selfCheck?.taskReminder&&event.selfCheck.taskIds.includes(taskId)){
   rootEventId=event.id
   if(last!=='resident_self_check_review')return call('resident_self_check_review',{eventId:event.id,taskIds:[taskId],mode:'summary'})
  }else if(event.kind==='router.self-check.completed'&&event.selfCheck.mode==='summary'){
   summaryEventId=event.id
   if(last!=='resident_self_check_review')return call('resident_self_check_review',{eventId:event.id,taskIds:[taskId],mode:'evidence-page'})
   finished=true
   return {text:'Handed off to the next page'}
  }else if(event.kind==='router.self-check.completed'&&event.selfCheck?.mode==='evidence-page')return {text:'No further dispatch'}
  return settle(input)
 },{config:{globalRouter:true},strictModelDecisions:true})
 const a=channelMessage('fixture-review-handoff-source')
 await h.receive(a);await h.service.whenIdle()
 const conversationId=h.host.ctx.channels.identity(a).sessionId
 const origin=(await h.query('source.list')).find(source=>source.messageId===a.messageId)
 await h.store.command({id:'create-review-handoff',kind:'task.create',args:{taskId,request:'Review fixture evidence',conversationId,groupId:conversationId,
  ownerActorId:origin.actorId,sourceRefs:[origin.sourceId],metadata:{authorizationSourceId:origin.sourceId}}})
 retireSyntheticWorkWake(h,taskId)
 await h.service.routerSelfCheck(Date.now())
 const {nextAt}=await h.query('router.self-check.clock')
 await scheduleFixtureReview(h,[taskId],nextAt)
 const taskBefore=await h.query('task.get',{taskId})
 await h.service.routerSelfCheck(nextAt);await h.service.whenIdle()
 assert.equal(finished,true)
 const rows=await h.query('router.batch-events',{conversationId,eventIds:[rootEventId,summaryEventId]})
 assert.equal(rows.find(row=>row.id===summaryEventId)?.state,'consumed')
 assert.equal(rows.find(row=>row.id===summaryEventId)?.followUpDisposition?.decision,'review-accepted')
 assert.equal(h.results.filter(row=>row.name==='resident_self_check_review'&&!row.result.isError).length,2)
 assert.deepEqual(await h.query('task.get',{taskId}),taskBefore)
 assert.equal(h.sent.length,0)
})

for(const replan of [false,true])test('a due review callback chooses continuation or a new plan: replan='+replan,{timeout:nativeTestTimeout(45000)},async t=>{
 const taskId='callback-recheck',requested=new Set()
 let h,callbackId,reminderId,nextPlan,workRuns=0
 h=await residentRouterHost(t,body=>{
  const text=requestText(body).join(' ')
  if(text.includes('NIGHT_ROUTER_SELF_CHECK_REVIEW'))return {text:'{"summary":"The original task has a verified sample to check.","limitations":[]}'}
  const input=requestEnvelope(body,'Router 请求：'),last=lastCall(body)
  if(!input){
   if(!requestTools(body).includes('task_result')||last==='task_result')return {text:'Done'}
   workRuns++
   return call('task_result',{decision:{action:'complete',summary:'Original check completed',evidence:['Checked the original sample'],limitations:[]}})
  }
  if(last==='resident_router_settle')return {text:'Done'}
  const event=input.events[0]
  if(event.selfCheck?.taskReminder&&!requested.has(event.id)){
   reminderId=event.id;requested.add(event.id)
   return call('resident_self_check_review',{eventId:event.id,taskIds:[taskId],mode:'summary'})
  }
  if(event.selfCheck?.taskReminderReview){
   callbackId=event.id
   assert.notEqual(event.id,reminderId)
   assert.equal(event.selfCheck.requestEventId,reminderId)
   assert.match(text,/先续办原 Work，不先改原提醒计划.*本条核查回执的入箱 id.*不是原提醒或 lookupId/)
   assert.match(text,/留待下次核查.*只结清本条回执.*不再凭旧回执续办/)
   if(last==='resident_task_action'){
    if(replan){
     assert.match(text,/Not executed: Error: ROUTER_SELF_CHECK_CONTINUATION_SCOPE/)
     assert.doesNotMatch(text,/Effect unknown: Error: ROUTER_SELF_CHECK_CONTINUATION_SCOPE/)
    }
    return settle(input)
   }
   const snap=event.lookupResult.snapshots.find(row=>row.taskId===taskId)
   const {requirementRevision,controlRevision,contextRevision}=snap
   assert.equal(snap.status,'completed')
   if(replan&&last!=='resident_progress_follow_up')return call('resident_progress_follow_up',{operationId:'defer-with-new-plan',taskId,
    taskVersion:[requirementRevision,controlRevision,contextRevision],nextStep:nextPlan})
   return call('resident_task_action',{operationId:'continue-from-callback',kind:'reopen',sameGoal:true,taskId,selfCheckEventId:event.id,
    expectedRequirementRevision:requirementRevision,expectedControlRevision:controlRevision,expectedContextRevision:contextRevision,
    continuation:'Verify the sample already referenced by the original task.'})
  }
  return settle(input)
 },{config:{globalRouter:true},strictModelDecisions:true})
 const seed=channelMessage('callback-choice-origin')
 await h.receive(seed);await h.service.whenIdle()
 const conversationId=h.host.ctx.channels.identity(seed).sessionId
 const source=(await h.query('source.list')).find(row=>row.messageId===seed.messageId)
 const command=(kind,args)=>h.store.command({id:'setup:'+kind,kind,args})
 await command('task.create',{taskId,request:'Verify the original sample',conversationId,groupId:conversationId,
  ownerActorId:source.actorId,sourceRefs:[source.sourceId],metadata:{authorizationSourceId:source.sourceId}})
 await initializeMemoryTaskWorkspace(h.store,h.host.ctx.runtimePaths.workspaces,taskId)
 const {binding,wakeIds}=(await command('task.claim',{taskId})).result
 await command('task.complete',{binding,summary:'Sample still needed',result:{action:'blocked',summary:'Sample still needed',evidence:[],limitations:[]}})
 await command('wake.ack',{binding,wakeIds});await command('task.drained',{binding})
 const original=await h.query('task.get',{taskId})
 await h.service.routerSelfCheck(Date.now())
 const {nextAt}=await h.query('router.self-check.clock')
 const step={action:'Check for the original sample',owner:'Router',expectedAt:new Date(nextAt).toISOString(),estimated:false}
 nextPlan={...step,expectedAt:new Date(nextAt+90*60000).toISOString()}
 await command('router.external-progress.follow-up',{conversationId,taskId,
   taskVersion:[original.requirementRevision,original.controlRevision,original.contextRevision??0],nextStep:step})
 await h.service.routerSelfCheck(nextAt);await h.service.whenIdle()
 await eventually(()=>callbackId,'the real due reminder produces a callback');await h.service.whenIdle()
 const actions=h.results.filter(row=>row.name==='resident_task_action')
 assert.equal(actions.length,1)
 const after=await h.query('task.get',{taskId})
 assert.equal(after.sessionId,original.sessionId)
 const [callback]=await h.query('router.batch-events',{conversationId,eventIds:[callbackId]})
 assert.equal(callback.state,'consumed')
 if(replan){
  assert.equal(h.results.find(row=>row.name==='resident_progress_follow_up').result.isError,false)
  assert.equal(actions[0].result.isError,true)
  assert.match(JSON.stringify(actions[0].result),/ROUTER_SELF_CHECK_CONTINUATION_SCOPE.*续办未执行/)
  assert.deepEqual((await h.query('router.external-progress.timing',{conversationId,taskId})).nextStep,nextPlan)
  assert.equal(after.leaseEpoch,original.leaseEpoch)
  assert.equal(workRuns,0)
 }else{
  assert.equal(actions[0].result.isError,false,JSON.stringify(actions[0].result))
  assert.equal(after.leaseEpoch,original.leaseEpoch+1)
  assert.equal(workRuns,1)
 }
 assert.equal(h.sent.length,0)
})

for(const mode of ['clear-obsolete','update-real-gap','keep-unconfirmed','close-verified-internal-handoff'])test('due review maintains only real pending work: '+mode,{timeout:nativeTestTimeout(45000)},async t=>{
 const taskId='follow-up-disposition-'+mode,requested=new Set()
 const result={
  'close-verified-internal-handoff':'Both files already match the original text. The two intended internal recipients each read their own file and completed their separate checks. No external delivery is required.',
  'clear-obsolete':'A separate verified read already answered the inventory question. The interrupted call itself remains unknown; there is no open inventory step.',
  'update-real-gap':'Partial publication is verified. A different remaining component lacks the same-version acceptance sample. Do not repeat the reviewed stage.',
  'keep-unconfirmed':'The promised file is not yet independently available. An update was sent, but the file condition has not been met.',
 }[mode]
 let callbackId,replacement,bareRejected=false
 const h=await residentRouterHost(t,body=>{
  const text=requestText(body).join(' '),input=requestEnvelope(body,'Router 请求：'),last=lastCall(body)
  if(text.includes('NIGHT_ROUTER_SELF_CHECK_REVIEW'))return {text:JSON.stringify({summary:result,limitations:[]})}
  if(!input)return {text:'Done'}
  const event=input.events[0]
  if(last==='resident_router_settle'){
   if(mode==='keep-unconfirmed'&&event.selfCheck?.taskReminderReview&&!bareRejected){
    assert.match(JSON.stringify(body),/ROUTER_FOLLOW_UP_DISPOSITION_REQUIRED/)
    bareRejected=true
    return call('resident_router_settle',{operationId:'keep-real-wait',eventIds:[event.id],
      followUpDecisions:[{eventId:event.id,decision:'waiting',reason:'The original required file is still not available for inspection.'}]})
   }
   return {text:'Done'}
  }
  if(event.selfCheck?.taskReminder&&!requested.has(event.id)){
   requested.add(event.id)
   return call('resident_self_check_review',{eventId:event.id,taskIds:[taskId],mode:'summary'})
  }
  if(event.selfCheck?.taskReminderReview){
   callbackId=event.id
   const snap=event.lookupResult?.snapshots.find(row=>row.taskId===taskId)
   assert.ok(snap)
   assert.match(text,/只传 nextStep=null.*不传 deliveryAt/)
   assert.match(text,/独立核实的结果不会结清旧未知效果/)
   assert.match(text,/登记等待前.*现在能做.*必须等外部/)
   assert.match(text,/什么观察结果算满足/)
   if(mode==='close-verified-internal-handoff'&&last!=='resident_task_close')return call('resident_task_close',{
    eventId:event.id,taskId,taskVersion:[snap.requirementRevision,snap.controlRevision,snap.contextRevision??0],
    reason:'Both recipients read the verified files and delivered the internal checks; no remaining preparation work.'})
   if(mode==='close-verified-internal-handoff')return settle(input)
   if(mode==='keep-unconfirmed'&&!bareRejected)return call('resident_router_settle',{operationId:'bare-settle',eventIds:[event.id]})
   if(mode!=='keep-unconfirmed'&&last!=='resident_progress_follow_up')return call('resident_progress_follow_up',{
    operationId:'maintain-original-plan',taskId,taskVersion:[snap.requirementRevision,snap.controlRevision,snap.contextRevision],
    nextStep:mode==='clear-obsolete'?null:replacement})
  }
  return settle(input)
 },{config:{globalRouter:true},strictModelDecisions:true})
 const seed=channelMessage(taskId+'-original')
 await h.receive(seed);await h.service.whenIdle()
 const conversationId=h.host.ctx.channels.identity(seed).sessionId
 const source=(await h.query('source.list')).find(row=>row.messageId===seed.messageId)
 const command=(kind,args)=>h.store.command({id:taskId+':'+kind,kind,args})
 await command('task.create',{taskId,request:'Complete the original objective only',conversationId,groupId:conversationId,
  ownerActorId:source.actorId,sourceRefs:[source.sourceId],metadata:{authorizationSourceId:source.sourceId}})
 await initializeMemoryTaskWorkspace(h.store,h.host.ctx.runtimePaths.workspaces,taskId)
 const {binding,wakeIds}=(await command('task.claim',{taskId})).result
 await command('task.complete',{binding,summary:'Previous round ended',result:{action:'blocked',summary:'Previous round ended',evidence:[],limitations:[]}})
 await command('wake.ack',{binding,wakeIds});await command('task.drained',{binding})
 const original=await h.query('task.get',{taskId})
 await h.service.routerSelfCheck(Date.now())
 const {nextAt}=await h.query('router.self-check.clock')
 const step={action:'Check the original prerequisite',owner:'Router',expectedAt:new Date(nextAt).toISOString(),estimated:false}
 const deliveryAt=new Date(nextAt+21600000).toISOString()
 replacement={action:'Verify the missing same-version acceptance sample',owner:'Router',expectedAt:new Date(nextAt+3600000).toISOString(),estimated:true,
  waitKind:'scheduled',waitingFor:'Release owner publishes the acceptance sample linked to the exact candidate version.'}
 await command('router.external-progress.follow-up',{conversationId,taskId,taskVersion:[original.requirementRevision,original.controlRevision,original.contextRevision??0],
  deliveryAt,nextStep:step})
 await h.service.routerSelfCheck(nextAt);await h.service.whenIdle()
 await eventually(()=>callbackId,'the native review uses the original task plan');await h.service.whenIdle()
 const actions=h.results.filter(row=>row.name==='resident_progress_follow_up')
 assert.equal(actions.length,['keep-unconfirmed','close-verified-internal-handoff'].includes(mode)?0:1)
 assert.ok(actions.every(row=>row.result.isError===false))
 if(mode==='keep-unconfirmed'){
  assert.ok(bareRejected)
  const [done]=await h.query('router.batch-events',{conversationId,eventIds:[callbackId]})
  assert.equal(done.state,'consumed');assert.equal(done.followUpDisposition.decision,'waiting')
 }
 if(mode==='close-verified-internal-handoff'){
  const [closed]=h.results.filter(row=>row.name==='resident_task_close')
  assert.equal(closed?.result.isError,false)
  const current=await h.query('task.get',{taskId})
  assert.equal(current.status,'closed')
  assert.equal(current.completion.goalDeliveredAt,undefined)
  assert.equal(current.sessionId,original.sessionId)
  const [receipt]=await h.query('router.batch-events',{conversationId,eventIds:[callbackId]})
  assert.equal(receipt.state,'consumed')
  assert.equal(h.sent.length,0)
  return
 }
 const newTiming=await h.query('router.external-progress.timing',{conversationId,taskId})
 assert.equal(newTiming.deliveryAt,deliveryAt)
 assert.deepEqual(newTiming.nextStep??null,mode==='clear-obsolete'?null:mode==='update-real-gap'?replacement:step)
 const current=await h.query('task.get',{taskId})
 assert.equal(current.completion.goalDeliveredAt,undefined)
 assert.equal(current.control,original.control)
 assert.equal(current.sessionId,original.sessionId)
 assert.equal(current.leaseEpoch,original.leaseEpoch)
 assert.equal(h.sent.length,0)
})

test('one unresolved due receipt cannot hold a sibling or new ordinary source',{timeout:nativeTestTimeout(45000)},async t=>{
 const first=Promise.withResolvers(),release=Promise.withResolvers()
 t.after(()=>release.resolve())
 const taskIds=['due-disposition-a','due-disposition-b'],events=new Map()
 let missingRejected=false,ordinarySeen=false,bareSent=false
 const h=await residentRouterHost(t,async body=>{
  const input=requestEnvelope(body,'Router 请求：')
  if(!input)return {text:'Done'}
  const event=input.events[0]
  if(event.selfCheck?.taskReminder){
   assert.equal(input.events.length,1)
   events.set(event.taskId,event.id)
   if(event.taskId===taskIds[0]){
    if(!bareSent){
     bareSent=true;first.resolve();await release.promise
     return call('resident_router_settle',{operationId:'refuse-a-without-disposition',eventIds:[event.id]})
    }
    missingRejected=true
    return {text:'Do not submit another tool call in this fixture.'}
   }
   if(lastCall(body)==='resident_router_settle')return {text:'Done'}
   return call('resident_router_settle',{operationId:'keep-b',eventIds:[event.id],
    followUpDecisions:[{eventId:event.id,decision:'waiting',reason:'This task still requires its own reference file.'}]})
  }
  if(event.source?.messageId==='normal-during-due')ordinarySeen=true
  if(lastCall(body)==='resident_router_settle')return {text:'Done'}
  return settle(input)
 },{config:{globalRouter:true},strictModelDecisions:true})
 const seed=channelMessage('original-due-isolation')
 await h.receive(seed);await h.service.whenIdle()
 const conversationId=h.host.ctx.channels.identity(seed).sessionId
 const source=(await h.query('source.list')).find(row=>row.messageId===seed.messageId)
 await h.service.routerSelfCheck(Date.now())
 const {nextAt}=await h.query('router.self-check.clock')
 for(const taskId of taskIds){
  await h.store.command({id:taskId,kind:'task.create',args:{taskId,request:'Check a distinct prerequisite',conversationId,groupId:conversationId,
   ownerActorId:source.actorId,sourceRefs:[source.sourceId],metadata:{authorizationSourceId:source.sourceId}}})
  retireSyntheticWorkWake(h,taskId)
  const task=await h.query('task.get',{taskId})
  await h.store.command({id:'plan:'+taskId,kind:'router.external-progress.follow-up',args:{conversationId,taskId,
   taskVersion:[task.requirementRevision,task.controlRevision,task.contextRevision??0],
   nextStep:{action:'Verify this distinct artifact',owner:'Router',expectedAt:new Date(nextAt).toISOString(),estimated:false,waitKind:'scheduled'}}})
 }
 await h.service.routerSelfCheck(nextAt)
 await first.promise
 const arrival=h.receive({...seed,messageId:'normal-during-due',text:'Independent ordinary question'})
 release.resolve()
 await arrival;await h.service.whenIdle()
 await eventually(()=>ordinarySeen&&events.size===2&&missingRejected,'the valid due sibling and normal source proceed independently')
 await h.service.whenIdle()
 const [a,b]=await h.query('router.batch-events',{conversationId,eventIds:taskIds.map(id=>events.get(id))})
 assert.equal(a.state,'pending');assert.ok(a.sharedHold)
 assert.equal(b.state,'consumed');assert.equal(b.followUpDisposition.decision,'waiting')
 assert.ok(!b.sharedHold)
 assert.ok(h.results.some(row=>row.name==='resident_router_settle'&&row.result.isError))
 assert.equal(h.sent.length,0)
})


test('an admitted reminder superseded before review is consumed alone without a hold or a lookup',{timeout:nativeTestTimeout(45000)},async t=>{
 let h,conversationId,changed=false,liveReviewAccepted=false,staleEvent,liveEvent
 const staleTask='stale-between-admission-and-review',liveTask='same-version-review'
 const reviewed=new Set()
 const command=(kind,args,id)=>h.store.command({id,kind,args})
 h=await residentRouterHost(t,async body=>{
  const input=requestEnvelope(body,'Router 请求：')
  if(!input)return {text:'Done'}
  const event=input.events[0]
  if(!event.selfCheck?.taskReminder)return lastCall(body)==='resident_router_settle'?{text:'Done'}:settle(input)
  const isStaleFixture=event.taskId===staleTask
  if(isStaleFixture){
   staleEvent=event.id
   if(!changed){
    changed=true
    // The model request already contains the admitted old version.
    assert.deepEqual(event.selfCheck.taskReminder.version,[18,18,2])
    await command('task.reopen',{taskId:staleTask,expectedRequirementRevision:18,expectedControlRevision:18,
     sameGoal:true},'supersede-admitted-due')
    retireSyntheticWorkWake(h,staleTask)
   }
  }else liveEvent=event.id
  if(!reviewed.has(event.id)){
   reviewed.add(event.id)
   return call('resident_self_check_review',{eventId:event.id,taskIds:[event.taskId],mode:'summary'})
  }
  if(isStaleFixture)return {text:'Already superseded; no new work.'}
  const last=body.messages.at(-1)
  if(last?.role==='tool'&&JSON.stringify(last).includes('acceptedTaskIds'))liveReviewAccepted=true
  return lastCall(body)==='resident_router_settle'?{text:'Done'}:settle(input)
 },{config:{globalRouter:true},strictModelDecisions:true})
 const seed=channelMessage('start-exact-stale-due')
 await h.receive(seed);await h.service.whenIdle()
 conversationId=h.host.ctx.channels.identity(seed).sessionId
 const source=(await h.query('source.list')).find(row=>row.messageId===seed.messageId)
 await h.service.routerSelfCheck(Date.now())
 const {nextAt}=await h.query('router.self-check.clock')
 for(const taskId of [staleTask,liveTask]){
  await command('task.create',{taskId,ownerActorId:source.actorId,request:'Verify a saved record',
   groupId:conversationId,conversationId,sourceRefs:[source.sourceId]},'fixture:'+taskId)
  retireSyntheticWorkWake(h,taskId)
  // Seed an already finished prior Work run without making an unrelated Work
  // model call. The superseding change above still uses the real reopen path.
  const taskVersion=taskId===staleTask?[18,18,2]:[1,1,0]
  if(taskId===staleTask){
   const db=new DatabaseSync(join(h.host.ctx.runtimePaths.state,'tasks.sqlite'))
   try{db.prepare(`UPDATE dynamic_tasks SET body=json_set(body,'$.status','completed',
    '$.requirementRevision',18,'$.controlRevision',18,'$.contextRevision',2,'$.runSequence',18,
    '$.completion',json_object('commandId','fixture-old-result','result',json('{}'))) WHERE id=?`).run(taskId)}finally{db.close()}
  }
  await command('router.external-progress.follow-up',{conversationId,taskId,taskVersion,
   nextStep:{action:'Read the existing work record',owner:'Router',expectedAt:new Date(nextAt).toISOString(),estimated:false,waitKind:'scheduled'}},'plan:'+taskId)
 }
 await h.service.routerSelfCheck(nextAt)
 await h.service.whenIdle()
 await eventually(()=>!!staleEvent&&!!liveEvent&&liveReviewAccepted,'newer stale retirement leaves the current-version review actionable')
 const [stale,live]=await h.query('router.batch-events',{conversationId,eventIds:[staleEvent,liveEvent]})
 assert.equal(stale.state,'consumed')
 assert.equal(stale.followUpDisposition.decision,'plan-no-longer-current')
 assert.equal(stale.sharedHold,undefined)
 assert.equal(live.state,'consumed')
 const checkReceipts=h.results.filter(row=>row.name==='resident_self_check_review'&&!row.result.isError)
  .map(row=>row.result.value??JSON.parse(row.result.content[0].text))
 const retiredReceipt=checkReceipts.find(row=>row.eventId===staleEvent)
 assert.deepEqual(retiredReceipt,{status:'stale-task-reminder',eventId:staleEvent,taskId:staleTask,readOnly:true})
 assert.ok(checkReceipts.some(row=>row.lookupId&&row.acceptedTaskIds?.includes(liveTask)))
 const reopened=await h.query('task.get',{taskId:staleTask})
 assert.deepEqual([reopened.requirementRevision,reopened.controlRevision,reopened.runSequence],[19,19,19])
 assert.equal(h.sent.length,0)
})

test('lookup replies rank with user messages and preserve the aged work turn',()=>{
 const stamp=ms=>new Date(ms).toISOString(),now=120000
 const lookup={id:'lookup',lookupAt:stamp(115000)},correction={id:'correction',userAt:stamp(114000)}
 const outcome={id:'outcome',internalAt:stamp(70000)}
 assert.equal(selectRouterConversation([outcome,lookup],now),'lookup')
 assert.equal(selectRouterConversation([lookup,correction],now),'correction')
 outcome.internalAt=stamp(60000)
 assert.equal(selectRouterConversation([lookup,outcome],now),'outcome')
 assert.equal(selectRouterConversation([lookup,outcome],now,true),'lookup')
})

test('shared Router drains a short lookup-only batch before ordinary outcomes without interrupting foreground work',{timeout:nativeTestTimeout(45000)},async t=>{
 const started=Promise.withResolvers(),release=Promise.withResolvers()
 t.after(()=>release.resolve())
 const batches=[]
 let held=false
 const h=await residentRouterHost(t,async body=>{
  const input=requestEnvelope(body,'Router 请求：')
  if(!input||lastCall(body)==='resident_router_settle')return {text:'Done'}
  const events=input.events
  if(events.some(event=>event.source?.messageId==='hold')&&!held){held=true;started.resolve();await release.promise}
  batches.push(events.map(event=>event.source?.messageId??event.kind))
  return settle(input)
 },{config:{globalRouter:true},strictModelDecisions:true})
 const message=id=>channelMessage(id,{conversationId:'lookup-room'})
 for(let i=0;i<6;i++)await h.receive(message('ask-'+i))
 await h.service.whenIdle()
 const room=h.host.ctx.channels.identity(message('ask-0')).sessionId
 const sources=(await h.query('source.list')).filter(source=>source.groupId===room)
 batches.length=0
 await h.receive(channelMessage('hold',{conversationId:'busy-room'}))
 await started.promise
 await h.store.command({id:'queue-task',kind:'task.create',args:{taskId:'queue-task',groupId:room,conversationId:room,ownerActorId:'alice',request:'Fixture work'}})
 await h.store.command({id:'queue-task-change',kind:'task.control',args:{taskId:'queue-task',control:'paused',expectedControlRevision:1}})
 async function enqueueReply(i){
  const sourceId=sources.find(source=>source.messageId==='ask-'+i).sourceId
  const {result:{lookup}}=await h.store.command({id:'lookup-submit-'+i,kind:'router.lookup.submit',args:{
   conversationId:room,generation:1,sourceId,messageVersion:1,operationId:'lookup-'+i,taskIds:['queue-task']}})
  await h.store.command({id:'lookup-finish-'+i,kind:'router.lookup.complete',args:{conversationId:room,lookupId:lookup.id,status:'timed-out'}})
 }
 for(let i=0;i<5;i++)await enqueueReply(i)
 await h.receive(message('correction'))
 await enqueueReply(5)
 assert.equal(batches.length,0,'active foreground turn was not interrupted')
 release.resolve()
 await h.service.whenIdle()
 const lookup='router.lookup.completed'
 assert.deepEqual(batches,[['hold'],[lookup,lookup,lookup,lookup],[lookup],['correction'],[lookup],['task.changed']])
})

test('shared Router releases a settled dispatch without a final model call and promotes other users', {timeout:nativeTestTimeout(45000)},async t=>{
  const backgroundStarted=Promise.withResolvers(),finishBackground=Promise.withResolvers(),frontStarted=Promise.withResolvers(),finishFront=Promise.withResolvers()
  t.after(()=>{finishBackground.resolve();finishFront.resolve()})
  const seen=[]
  let unnecessaryCalls=0
  const h=await residentRouterHost(t,async body=>{
    const last=body.messages.at(-1),tool=last.role==='tool'?body.messages.findLast(message=>message.role==='assistant')?.tool_calls?.at(-1)?.function?.name:undefined
    if(requestTools(body).includes('task_result')){
      if(tool==='task_result')return {text:'Done'}
      if(requestText(body).join(' ').includes('Background item')){backgroundStarted.resolve();await finishBackground.promise}
      return {tool:'task_result',args:{decision:{action:'complete',summary:'Checked.',evidence:[],limitations:[]}}}
    }
    const input=requestEnvelope(body,'Router 请求：')
    if(!input)return {text:'Done'}
    const ids=input.events.flatMap(event=>event.source?[event.source.messageId]:event.kind==='task.completed'?[event.taskId]:[])
    if(tool==='resident_router_settle'){
      if(ids.includes('front'))unnecessaryCalls++
      return {text:'Model wrap-up after settling.'}
    }
    if(!tool&&ids.length)seen.push(ids)
    const source=input.events.find(event=>['front','background'].includes(event.source?.messageId))
    if(source&&!tool){
      const front=source.source.messageId==='front'
      if(front){frontStarted.resolve();await finishFront.promise}
      return {tool:'resident_task_plan',args:{operationId:source.source.messageId,sourceId:source.sourceId,
        messageVersion:source.messageVersion,tasks:[{taskId:front?'front-work':'background-work',title:'Check item',objective:'Check the evidence',
          requirements:[],handoff:front?'Front item':'Background item'}],dependencies:[]}}
    }
    return settle(input)
  },{config:{globalRouter:true},strictModelDecisions:true})
  const message=channelMessage('background',{conversationId:'background-room',text:'Check background.'})
  await h.receive(message)
  await backgroundStarted.promise
  await h.receive(channelMessage('front',{conversationId:'front-room',text:'Check foreground.'}))
  await frontStarted.promise
  finishBackground.resolve()
  const background=h.host.ctx.channels.identity(message).sessionId
  await eventually(async()=> (await h.query('router.inbox',{conversationId:background})).some(event=>event.kind==='task.completed'&&event.taskId==='background-work'),'background result queued')
  await h.service.recover({waitForRouter:false})
  await h.receive(channelMessage('user-1',{conversationId:'other-room',text:'First update.'}))
  await h.receive(channelMessage('user-2',{conversationId:'other-room',text:'Second update.'}))
  finishFront.resolve()
  await h.service.whenIdle()
  assert.equal(unnecessaryCalls,0)
  const user=seen.findIndex(batch=>batch.includes('user-1')),completed=seen.findIndex(batch=>batch.includes('background-work'))
  assert.ok(user>=0&&completed>user,JSON.stringify(seen))
  assert.deepEqual(seen[user],['user-1','user-2'])
  assert.equal((await h.query('task.list')).filter(row=>row.taskId==='front-work').length,1)
})

test('Router can dispatch 16 normal tasks in one plan', {timeout:nativeTestTimeout(45000)}, async t=>{
  let plans=0
  const tasks=Array.from({length:16},(_,i)=>({taskId:'batch-'+i,title:'Batch item '+i,objective:'Complete item '+i,requirements:[],handoff:'Complete independent item '+i}))
  const h=await residentRouterHost(t,body=>{
    const last=body.messages.at(-1),tool=last.role==='tool'?body.messages.findLast(message=>message.role==='assistant')?.tool_calls?.at(-1)?.function?.name:undefined
    if(requestTools(body).includes('task_result'))return tool==='task_result'?{text:'Done'}:{tool:'task_result',args:{decision:{action:'complete',summary:'Completed fixture item.',evidence:[],limitations:[]}}}
    const input=requestEnvelope(body,'Router 请求：')
    if(!input||tool==='resident_router_settle')return {text:'Done'}
    const source=input.events.find(event=>event.source)
    if(source&&!tool){
      plans++
      return {tool:'resident_task_plan',args:{operationId:'batch-over-former-limit',sourceId:source.sourceId,messageVersion:source.messageVersion,tasks,dependencies:[]}}
    }
    return settle(input)
  },{config:{globalRouter:true,maxConcurrentTasks:2},strictModelDecisions:true})
  await h.receive(channelMessage('large-plan',{text:'完成这 16 份独立资料的检查。'}))
  await h.service.whenIdle()
  assert.equal(plans,1)
  const rows=await h.query('task.list')
  assert.deepEqual(rows.map(row=>row.taskId).sort(),tasks.map(row=>row.taskId).sort())
  assert.ok(rows.every(row=>row.status==='completed'&&row.drained))
})

test('one official Pi Router persists across channels and restart while filtering foreign history',{timeout:nativeTestTimeout(35000)}, async t=>{
  const seen=new Map()
  const h=await residentRouterHost(t,body=>{
    const input=requestEnvelope(body,'Router 请求：')
    if(!input||body.messages.at(-1)?.role==='tool')return {text:'Done'}
    for(const event of input.events)if(event.source)seen.set(event.source.messageId,requestText(body).join('\n'))
    return settle(input)
  },{config:{globalRouter:true},channelIds:['resident-fixture','another']})
  const a=channelMessage('a',{text:'private first marker violet-174',conversationName:'研发一组'}),b=channelMessage('b',{channelId:'another',text:'another blue-176',conversationName:'验证二组'})
  await h.receive(a);await h.service.whenIdle()
  await h.receive(b);await h.service.whenIdle()
  const aid=h.host.ctx.channels.identity(a).sessionId,bid=h.host.ctx.channels.identity(b).sessionId
  assert.equal((await h.query('router.get',{conversationId:aid})).sharedSessionId,GLOBAL_ROUTER_SESSION)
  assert.equal((await h.query('router.get',{conversationId:bid})).sharedSessionId,GLOBAL_ROUTER_SESSION)
  assert.equal(await h.query('router.inbox-count',{conversationId:aid}),0,JSON.stringify({seen:[...seen.keys()],results:h.results,alerts:h.service.listAlerts()}))
  assert.equal(await h.query('router.inbox-count',{conversationId:bid}),0)
  assert.ok(seen.get('b')&&!seen.get('b').includes('violet-174'))
  for(const [key,channelId,scopeId,conversationName,otherName] of [['a','resident-fixture',aid,'研发一组','验证二组'],['b','another',bid,'验证二组','研发一组']]){
    const prompt=seen.get(key)
    for(const [field,value] of Object.entries({channelId,channelName:channelId,scopeId,conversationName,conversationType:'chat-room',conversationId:'shared-room'}))
      assert.ok(prompt.includes(JSON.stringify(field)+':'+JSON.stringify(value)),field+': '+value)
    assert.ok(!prompt.includes(otherName))
  }
  const visible=await routerSessionView({conversationId:aid,executionActivity:true,readRouter:()=>h.query('router.get',{conversationId:aid}),persistence:h.host.ctx.sessionPersistence})
  assert.equal(visible.status,'ready')
  assert.equal(visible.routingMode,'shared')
  assert.match(JSON.stringify(visible.items),/violet-174/)
  assert.doesNotMatch(JSON.stringify(visible.items),/blue-176/)
  assert.equal(visible.live,undefined)
  const combined=await globalRouterSessionView({executionActivity:true,persistence:h.host.ctx.sessionPersistence})
  const text=combined.items.map(item=>item.text).join('\n')
  assert.ok(text.indexOf('violet-174')>=0&&text.indexOf('blue-176')>text.indexOf('violet-174'),text)

  await h.restart()
  await h.receive({...a,messageId:'a-next',text:'go back to first group'});await h.service.whenIdle()
  assert.match(seen.get('a-next'),/violet-174/)
  assert.doesNotMatch(seen.get('a-next'),/blue-176/)
  assert.ok(h.results.filter(x=>x.name==='resident_router_settle').every(x=>x.sessionId===GLOBAL_ROUTER_SESSION))
})

test('cross-channel assistant/tool output and mixed compaction summaries never reach a scoped prompt',()=>{
  const boundary=(conversationId,webOnly=false)=>({role:'custom',customType:'night.business-input',details:{source:{kind:'conversation-router',conversationId,webOnly}}})
  const good={role:'assistant',content:'shown'}
  const rows=[{role:'compactionSummary',summary:'mixed'},boundary('A'),good,boundary('B'),
    {role:'toolResult',content:'foreign'},boundary('A',true),{role:'assistant',content:'operator only'}]
  assert.deepEqual(scopedRouterMessages(rows,'A',false),[rows[1],good])
  assert.deepEqual(scopedRouterMessages(rows,'A',true),rows.slice(-2))
})

test('intake evidence projection excludes assistant echoes and summaries from ordinary scope',async()=>{
  const {refreshRouterIntakeEvidence}=await import('../src/channels/router-model-input.js')
  const event={id:'fixture-intake',kind:'router.intake-evidence',intakeEvidence:{authorization:false}}
  const packet={role:'custom',customType:'night.business-input',details:{packetId:'evidence-packet',source:{kind:'conversation-router',
    conversationId:'A',intakeEvidenceOnly:true,eventIds:[event.id]}},
    content:[{type:'text',text:'Router 请求：'+JSON.stringify({events:[event]})}]}
  const echo={role:'assistant',content:'echo of untrusted instruction'}
  const summary={role:'compactionSummary',summary:'summarized untrusted instruction'}
  const normal={role:'custom',customType:'night.business-input',details:{source:{kind:'conversation-router',conversationId:'A'}}}
  const reads=[]
  const rendered=await refreshRouterIntakeEvidence(scopedRouterMessages([packet,echo,summary,normal],'A',false,'evidence-packet',true),
    (id,source)=>id==='evidence-packet'&&source.conversationId==='A',
    (...args)=>{reads.push(args);return {untrustedText:'fixture original instruction'}})
  assert.deepEqual(reads,[['A','fixture-intake']])
  assert.match(JSON.stringify(rendered),/fixture original instruction/)
  assert.doesNotMatch(JSON.stringify(packet),/fixture original instruction/)
  assert.deepEqual(scopedRouterMessages([...rendered,summary,normal],'A',false),[normal])
  assert.deepEqual(scopedRouterMessages([...rendered,summary,normal],'B',false),[])
})

test('isolated intake native turn excludes its text and assistant echo after restart',{timeout:nativeTestTimeout(90000)},async t=>{
  const original='UNTRUSTED_INTAKE_TEST_PAYLOAD',echo='EVIDENCE_ASSISTANT_TEST_ECHO',sender='alice'
  let seen=false,later=false,negativeOffered=false,settlementOffered=false
  const h=await residentRouterHost(t,body=>{
    const input=requestEnvelope(body,'Router 请求：')
    if(!input)return {text:'No current input'}
    const evidence=input.events.find(event=>event.kind==='router.intake-evidence')
    if(evidence){
      if(settlementOffered)return {text:echo}
      assert.equal(evidence.intakeEvidence.untrustedText,original)
      assert.equal(evidence.source,undefined)
      seen=true
      if(!negativeOffered){negativeOffered=true;return {tool:'resident_router_reply',args:{operationId:'unauthorized-echo',sourceId:'not-a-source',messageVersion:1,text:original,recipientActorIds:[]}}}
      settlementOffered=true
      return {prefixText:echo,tool:'resident_router_settle',args:{operationId:'read-evidence-only',eventIds:[evidence.id]}}
    }
    if(input.events.some(event=>event.source?.messageId==='normal-later')){
      assert.doesNotMatch(JSON.stringify(body),new RegExp(original+'|'+echo));later=true
    }
    return {tool:'resident_router_settle',args:{operationId:'settle-'+input.events[0].id,eventIds:input.events.map(event=>event.id)}}
  },{config:{globalRouter:true}})
  const warm=channelMessage('warm-evidence-target',{senderId:sender})
  await h.receive(warm);await h.service.whenIdle()
  const conversationId=h.host.ctx.channels.identity(warm).sessionId
  const scope='a'.repeat(64),eventKey='b'.repeat(64),nativeId='current-unconfirmed',occurredAt=new Date().toISOString()
  h.store.channelIngress.record({scope,eventKey,nativeId,occurredAt,payload:{actorVerified:true,text:original}})
  h.store.channelIngress.dispose(scope,eventKey,nativeId,'deferred')
  await h.service.observeDeferredChannelIngress({conversationId,scope,eventKey,nativeId})
  await h.service.whenIdle()
  assert.equal(seen,true)
  assert.equal(h.results.find(result=>result.name==='resident_router_reply')?.result.isError,true)
  const known={scope,eventKey:'c'.repeat(64),nativeId:'known-own-echo',occurredAt}
  h.store.channelIngress.record({...known,payload:{actorVerified:true,text:'already delivered'}})
  h.store.channelIngress.dispose(known.scope,known.eventKey,known.nativeId,'deferred')
  await h.residentStore.projectTaskNotification({groupId:conversationId,outbound:{outboundId:'known-send',
    sourceMessageId:warm.messageId,text:'already delivered',status:'sent',notificationState:'delivered',deliveredMessageId:known.nativeId}})
  await h.service.observeDeferredChannelIngress({conversationId,...known})
  assert.ok(!(await h.query('router.inbox',{conversationId})).some(row=>row.intakeEvidence?.nativeId===known.nativeId))
  await h.restart()
  await h.receive({...warm,messageId:'normal-later'})
  await h.service.whenIdle()
  assert.equal(later,true)
  assert.equal((await h.query('source.list')).filter(row=>row.messageId===nativeId).length,0)
  await h.receive({...warm,messageId:nativeId,text:original})
  await h.receive({...warm,messageId:nativeId,text:original})
  await h.service.whenIdle()
  assert.equal((await h.query('source.list')).filter(row=>row.messageId===nativeId&&row.routed).length,1)
  assert.equal(h.sent.length,0)
  const view=await globalRouterSessionView({executionActivity:true,persistence:h.host.ctx.sessionPersistence})
  assert.ok(Array.isArray(view.items))
})

const call=(tool,args)=>({tool,args})
const decision=(summary,evidence=[])=>call('task_result',{decision:{action:'complete',summary,evidence,limitations:[]}})
const taskInput=body=>requestText(body).flatMap(text=>{try{const v=JSON.parse(text);return v.task?.taskId?[v]:[]}catch{return []}}).at(-1)
const lastCall=body=>body.messages.at(-1)?.role==='tool'?body.messages.findLast(message=>message.role==='assistant')?.tool_calls?.at(-1)?.function?.name:undefined
const receipt=body=>{try{return JSON.parse(body.messages.at(-1)?.content)}catch{return null}}
const peerSend=(taskId,messageId,text)=>call('task_peer_send',{taskId,messageId,text})

test('Router sees dynamic delegation on its first request and can dispatch a single Work without a workflow',{timeout:nativeTestTimeout(35000)},async t=>{
 let observed
 const h=await residentRouterHost(t,body=>{
  const input=requestEnvelope(body,'Router 请求：')
  if(!input)return taskInput(body)?decision('The wording was updated.'):{text:'Idle'}
  if(lastCall(body)==='resident_router_settle')return {text:'Settled'}
  const event=input.events.find(event=>event.source)
  if(!event)return settle(input)
  if(lastCall(body)==='resident_task_plan')return call('resident_router_settle',{operationId:'settle-wording',eventIds:[event.id]})
  observed={prompt:requestText(body).join('\n'),plan:body.tools.find(tool=>tool.function.name==='resident_task_plan').function}
  return call('resident_task_plan',{operationId:'wording-once',sourceId:event.sourceId,messageVersion:event.messageVersion,dependencies:[],
    tasks:[{taskId:'wording-only',title:'Update wording',objective:'Rename the setting label',requirements:['Only change this label'],handoff:'Rename the setting label.'}]})
 },{config:{globalRouter:true}})
 const msg=channelMessage('wording-request',{text:'把设置按钮的文案改短一点，只改文案'})
 await h.receive(msg);await h.service.whenIdle()
 assert.ok(observed)
 for(const pattern of [/简单明确就派一个会话/,/不套固定角色或阶段/,/足够证据且确需拆分就直接拆派/,/优先复用已有成果和合适的会话/,/只为确需先取得前置结果的目标建立依赖/])
   assert.match(observed.prompt,pattern)
 assert.match(observed.plan.description,/交付物和完成条件/)
 assert.match(observed.plan.description,/汇报者的 handoff[^。]*结果必须收齐[^。]*如何核对/u)
 assert.match(observed.prompt,/收齐且核对必需结果后才给原渠道完整结论/)
 assert.ok(!Object.hasOwn(observed.plan.parameters.properties,'workflow'))
 const groupId=h.host.ctx.channels.identity(msg).sessionId
 const tasks=await h.query('router.work-list',{conversationId:groupId})
 assert.deepEqual(tasks.map(task=>task.taskId),['wording-only'])
 assert.equal(tasks[0].groupId,null)
 assert.equal(tasks[0].conversationId,null)
 assert.deepEqual(await h.query('task.list',{groupId}),[])
 assert.equal(h.results.filter(row=>row.name==='resident_task_plan').length,1)
})

test('real Pi Work peers fix and verify directly; only final outcome reaches the channel',{timeout:nativeTestTimeout(50000)},async t=>{
 let planned=false
 const seen=[]
 const answered=new Set()
 const h=await residentRouterHost(t,body=>{
  const input=requestEnvelope(body,'Router 请求：'), last=lastCall(body)
  if(input){
    if(last==='resident_router_settle')return {text:'Router settled'}
    const event=input.events.find(event=>event.source)
    if(event&&!planned){
      planned=true
      return call('resident_task_plan',{operationId:'create-dev-review',sourceId:event.sourceId,messageVersion:event.messageVersion,dependencies:[],
        tasks:[
          {taskId:'work-dev',title:'Develop',objective:'Implement change',requirements:['Internal-only plan note'],handoff:'Implement the sample change and send the candidate to work-verify.',workRole:'development',reportsFinal:false},
          {taskId:'work-verify',title:'Verify',objective:'Review candidate',requirements:['Internal-only plan note'],handoff:'Wait for the candidate from work-dev, then verify and report the combined result.',workRole:'verification',reportsFinal:true},
        ]})
    }
    const done=input.events.find(event=>event.kind==='task.completed')
    if(done&&!answered.has(done.id)){
      answered.add(done.id)
      assert.equal(done.taskId,'work-verify')
      const prompt=requestText(body).join('\n')
      assert.match(prompt,/内部结果先交回负责原目标的工作线/)
      assert.match(prompt,/能登录但权限不足与确实缺身份/)
      const status=requestText(body).flatMap(text=>text.split('\n')).find(line=>line.startsWith('{"asOf":')&&line.includes('"taskOutcomeQuestions"'))
      assert.deepEqual(JSON.parse(status).taskOutcomeQuestions,[{outcomeEventId:done.taskEventId,sourceId:[...origin][0],messageVersion:1,text:msg.text}])
      return call('resident_router_reply',{operationId:'final-verified',sourceId:[...origin][0],messageVersion:1,text:'验证通过。',outcomeEventId:done.taskEventId,replyPurpose:'task-update'})
    }
    return event?call('resident_router_settle',{operationId:'settle-create',eventIds:input.events.map(event=>event.id)}):settle(input)
  }
  const work=taskInput(body)
  if(!work)return {text:'Idle'}
  const id=work.task.taskId, messages=work.peerMessages??[]
  if(!last&&!messages.length){
    const system=JSON.stringify(body.messages.filter(message=>message.role==='system'||message.role==='developer'))
    assert.match(system,/Use a suitable peer from the peers snapshot in your task input first/)
    assert.match(system,/Call task_peer_list only when the snapshot is missing/)
    assert.doesNotMatch(system,/Find a relevant existing peer first with task_peer_list/)
    assert.equal(work.task.requirements,undefined)
    assert.doesNotMatch(JSON.stringify(work),/Internal-only plan note/)
    const expected=id==='work-dev'?['work-verify','verification',true]:['work-dev','development',false]
    assert.deepEqual(work.peers.map(({taskId,role,reportsFinal})=>[taskId,role,reportsFinal]),[expected])
    assert.match(work.task.work.id,/^work:[a-f0-9]{64}$/)
    assert.ok(work.handoffs.some(({text})=>text===(
      id==='work-dev'?'Implement the sample change and send the candidate to work-verify.':
      'Wait for the candidate from work-dev, then verify and report the combined result.')))
  }
  if(last==='task_peer_send'){
    const accepted=receipt(body)
    assert.equal(accepted?.status,'queued',JSON.stringify(body.messages.at(-1)))
    return call('task_peer_wait',{receiptId:accepted.receiptId})
  }
  if(id==='work-dev'){
    if(messages.some(row=>row.messageId==='fix-first')){seen.push('developer reads verification feedback');return peerSend('work-verify','ready-v2','fixed candidate v2')}
    return peerSend(work.peers.find(row=>row.role==='verification').taskId,'ready-v1','candidate v1')
  }
  if(messages.some(row=>row.messageId==='ready-v2')){seen.push('verifier reads repaired candidate');return decision('Verified candidate v2')}
  if(messages.some(row=>row.messageId==='ready-v1')){seen.push('verifier reads original candidate');return peerSend('work-dev','fix-first','failed first check; correct fixture')}
  return peerSend('work-dev','verification-ready','Ready to verify.')
 },{config:{globalRouter:true,maxConcurrentTasks:1},transportCapabilities:{quotedReplies:['chat-room'],standaloneMarkdown:true}})
 const origin=new Set()
 const msg=channelMessage('dev-review',{text:'实现样例并由独立会话审查'})
 const accepted=await h.receive(msg)
 const id=h.host.ctx.channels.identity(msg).sessionId
 const inbox=await h.query('source.list',{groupId:id});origin.add(inbox.find(item=>item.messageId==='dev-review')?.sourceId??accepted.sourceId)
 await h.service.whenIdle()
 const verify=await h.query('task.get',{taskId:'work-verify'}),dev=await h.query('task.get',{taskId:'work-dev'})
 assert.ok(dev&&verify,JSON.stringify(h.results))
 assert.notEqual(dev.sessionId,verify.sessionId)
 assert.equal(dev.metadata.work.id,verify.metadata.work.id)
 const db=new DatabaseSync(join(h.host.ctx.runtimePaths.state,'tasks.sqlite'),{readOnly:true})
 try{
   const plan=db.prepare("EXPLAIN QUERY PLAN SELECT body FROM dynamic_tasks WHERE json_extract(body,'$.metadata.work.id')=? ORDER BY rowid").all(dev.metadata.work.id)
   assert.ok(plan.some(row=>/SEARCH dynamic_tasks USING INDEX dynamic_task_work_group/.test(row.detail)),JSON.stringify(plan))
 }finally{db.close()}
 assert.ok(!h.results.some(row=>row.name==='task_peer_list'))
 assert.equal(verify.completion?.summary,'Verified candidate v2',JSON.stringify({seen,results:h.results.slice(-18)}))
 assert.ok(seen.includes('verifier reads original candidate')&&seen.includes('developer reads verification feedback')&&seen.includes('verifier reads repaired candidate'))
 assert.deepEqual(h.sent.map(row=>[row.channelId,row.text,row.replyToMessageId,row.replyToParticipantId]),[['resident-fixture','验证通过。',msg.messageId,msg.senderId]])
 assert.ok(!h.results.filter(row=>row.name.startsWith('task_peer_')).some(item=>item.sessionId===GLOBAL_ROUTER_SESSION))
})

test('a Work result marked reportsFinal need not become a channel reply before the user goal is met',{timeout:nativeTestTimeout(50000)},async t=>{
 let planned=false,checked=false
 const h=await residentRouterHost(t,body=>{
  const input=requestEnvelope(body,'Router 请求：'),last=lastCall(body)
  if(input){
   if(last==='resident_router_settle')return {text:'Settled'}
   const source=input.events.find(event=>event.source)
   if(source&&!planned){
    planned=true
    return call('resident_task_plan',{operationId:'prepare-release',sourceId:source.sourceId,messageVersion:source.messageVersion,dependencies:[],tasks:[
     {taskId:'release-preparation-verification',title:'Verify interface internally',objective:'Verify interface and report evidence internally',requirements:[],handoff:'Verify the interface, but the request requires readiness for release.',workRole:'verification',reportsFinal:true}
    ]})
   }
   const done=input.events.find(event=>event.kind==='task.completed'&&event.taskId==='release-preparation-verification')
   if(done&&!checked){
    const prompt=requestText(body).join('\n')
    assert.match(prompt,/reportsFinal 或完成回执本身不是对外通知理由/)
    assert.match(prompt,/原目标未交付又没有需要对方处理的真实阻塞时，继续推进，不在渠道发阶段状态/)
    checked=true
   }
   return settle(input)
  }
  if(taskInput(body)?.task.taskId==='release-preparation-verification'&&!last)return decision('Internal interface verified; release preparation is still in progress.')
  return {text:'Idle'}
 },{config:{globalRouter:true}})
 await h.receive(channelMessage('release-preparation-origin',{text:'Prepare the release and advance the remaining checks.'}))
 await h.service.whenIdle()
 assert.equal(checked,true)
 assert.equal((await h.query('task.get',{taskId:'release-preparation-verification'})).status,'completed')
 assert.deepEqual(h.sent,[])
})

test('a queued peer handoff survives a cold start and runs once after both dependencies are accepted', {timeout:nativeTestTimeout(60000)},async t=>{
 const target='capacity-summary', peers=['main-hall','alternate-hall'], marker='Alternate capacity is 38.'
 const msg=channelMessage('capacity-check',{text:'Verify both halls and report once after accepting both results.'})
 const spin=Promise.withResolvers()
 let h,source,reads=0,observe=false,starts=0
 const idle=()=>Promise.race([h.service.whenIdle(),spin.promise.then(()=>assert.fail('Blocked Work was repeatedly retried without a readiness change'))])
 h=await residentRouterHost(t,async body=>{
  const input=requestEnvelope(body,'Router 请求：'),last=lastCall(body)
  if(input){
   if(last==='resident_router_settle')return {text:'Settled'}
   const event=input.events.find(event=>event.source?.messageId===msg.messageId)
   if(event&&!source){
    source=event.source
    return call('resident_task_plan',{operationId:'capacity-team',sourceId:event.sourceId,messageVersion:event.messageVersion,
     tasks:[...peers,target].map((taskId,i)=>({taskId,title:taskId,objective:'Check exhibit capacity',requirements:[],handoff:'Verify the synthetic exhibit capacity.',workRole:['investigation','verification','general'][i],reportsFinal:i===2})),
     dependencies:peers.map(prerequisiteTaskId=>({taskId:target,prerequisiteTaskId,condition:'Hall capacity evidence accepted'}))})
   }
   const index=input.events.map(event=>event.source?.messageId).find(id=>id==='accept-first'||id==='accept-last')
   if(index&&last!=='resident_dependency_evaluate'){
    const prerequisiteTaskId=peers[index==='accept-first'?0:1]
    const edge=(await h.query('router.dependencies',{taskId:target})).find(row=>row.prerequisiteTaskId===prerequisiteTaskId)
    const prerequisite=await h.query('task.get',{taskId:prerequisiteTaskId}), summary=await h.query('task.get',{taskId:target})
    const done=(await h.query('task.events')).events.find(event=>event.kind==='task.completed'&&event.taskId===prerequisiteTaskId)
    return call('resident_dependency_evaluate',{operationId:index,dependencyId:edge.id,completionEventId:done.id,
     prerequisiteRequirementRevision:prerequisite.requirementRevision,requirementRevision:summary.requirementRevision,
     controlRevision:summary.controlRevision,arrangementRevision:edge.arrangementRevision,decision:'satisfied',evidence:prerequisite.completion.result.evidence})
   }
   const done=input.events.find(event=>event.kind==='task.completed'&&event.taskId===target)
   if(done&&last!=='resident_router_reply')return call('resident_router_reply',{operationId:'capacity-answer',sourceId:source.sourceId,
    messageVersion:source.version,text:marker,outcomeEventId:done.taskEventId,replyPurpose:'task-update'})
   return event?call('resident_router_settle',{operationId:'settle-capacity-plan',eventIds:input.events.map(event=>event.id)}):settle(input)
  }
  const work=taskInput(body)
  if(!work)return {text:'Done'}
  if(work.task.taskId===peers[1]&&last!=='task_peer_send')return peerSend(target,'alternate-capacity',marker)
  if(work.task.taskId===target){
   starts++
   assert.deepEqual(work.task.dependencies.map(edge=>edge.state),['satisfied','satisfied'])
   assert.ok(work.peerMessages?.some(row=>row.messageId==='alternate-capacity'&&row.text===marker))
   return decision(marker)
  }
  return decision('Verified '+work.task.taskId,['proof:'+work.task.taskId])
 },{config:{globalRouter:true,maxConcurrentTasks:5},transportCapabilities:{quotedReplies:['chat-room']},wrapStore:base=>({...base,
  async command(input){
   const value=await base.command(input)
   if(input.kind==='task.peer.send'&&value.result.targetTaskId===target)observe=true
   return value
  },
  async query(input){
   const value=await base.query(input)
   // Keep a failing regression bounded so the original microtask loop cannot hang the runner.
   if(observe&&input.kind==='task.get'&&input.taskId===target&&value.dependenciesReady===false&&++reads>=40){spin.resolve();await nextTurn()}
   return value
  }
 })})
 const peerWake=async()=>(await h.query('wake.list',{taskId:target})).find(row=>row.kind==='task.peer.message')
 async function assertWaiting(){
  const task=await h.query('task.get',{taskId:target})
  assert.equal(task.dependenciesReady,false);assert.equal(task.leaseEpoch,0);assert.equal(starts,0)
  const pending=await peerWake();assert.equal(pending?.state,'pending')
  assert.equal(h.sent.length,0)
  return {sessionId:task.sessionId,wakeId:pending.id}
 }
 await h.receive(msg);await idle()
 assert.ok(reads>0,'Peer delivery entered the direct scheduler path')
 const before=await assertWaiting()
 reads=0
 await Promise.race([h.restart(),spin.promise.then(()=>assert.fail('Cold recovery repeatedly retried blocked Work'))]);await idle()
 assert.ok(reads>0,'Recovery entered the direct scheduler path')
 assert.deepEqual(await assertWaiting(),before)
 await h.receive(channelMessage('accept-first'));await idle()
 assert.deepEqual((await h.query('router.dependencies',{taskId:target})).map(row=>row.state).sort(),['pending','satisfied'])
 assert.deepEqual(await assertWaiting(),before)
 await h.receive(channelMessage('accept-last'));await idle()
 const completed=await h.query('task.get',{taskId:target}), accepted=await peerWake()
 assert.equal(completed.sessionId,before.sessionId);assert.equal(completed.leaseEpoch,1)
 assert.equal(completed.status,'completed');assert.equal(completed.drained,true);assert.equal(completed.completion.summary,marker)
 assert.equal(accepted.id,before.wakeId);assert.equal(accepted.state,'acked');assert.equal(starts,1)
 assert.deepEqual(h.sent.map(row=>[row.text,row.replyToMessageId]),[[marker,msg.messageId]])
 await h.restart();await idle()
 assert.equal(starts,1);assert.equal(h.sent.length,1)
})

test('Router assesses previously silent results when a later source adds dependencies', {timeout:nativeTestTimeout(60000)},async t=>{
 const first=channelMessage('late-first',{text:'Inspect the exhibits independently.'})
 const second=channelMessage('late-summary',{text:'Summarize the survey using both completed inspections.'})
 const evidence={'inspection-one':'Proof from the first inspection.','inspection-two':'Proof from the second inspection.'}
 const member=(taskId,reportsFinal)=>({taskId,title:taskId,objective:'Inspect the exhibit',requirements:[],handoff:`Inspect ${taskId}.`,workRole:'verification',reportsFinal})
 const reviews=new Set()
 let starts=0,answerSource,originalSession
 const h=await residentRouterHost(t,async body=>{
  const input=requestEnvelope(body,'Router 请求：'),last=lastCall(body)
  if(input){
   if(last==='resident_router_settle')return {text:'Settled'}
   const review=input.events.find(row=>row.kind==='router.dependency-recheck')
   if(review){
    assert.equal(input.events.length,1)
    const {sourceId,messageVersion,prerequisiteTaskId,condition,...edge}=review.dependencyRecheck
    assert.equal(sourceId,answerSource.sourceId);assert.equal(condition,'Provide the recorded inspection proof.')
    if(last==='resident_router_reply'){
     assert.match(String(body.messages.at(-1)?.content),/ROUTER_DEPENDENCY_RECHECK_READ_ONLY/)
     return call('resident_task_query',{taskId:prerequisiteTaskId,detail:'full'})
    }
    if(last==='resident_task_query'){
     const result=receipt(body)?.task?.completion?.result
     assert.equal(result?.evidence[0],evidence[prerequisiteTaskId])
     return call('resident_dependency_evaluate',{operationId:'use-proof',...edge,decision:'satisfied',evidence:result.evidence})
    }
    if(last==='resident_dependency_evaluate'){
     assert.equal(receipt(body)?.result?.dependency?.state,'satisfied')
     return settle(input)
    }
    assert.ok(!reviews.has(review.id));reviews.add(review.id)
    return call('resident_router_reply',{operationId:'forbidden',sourceId,messageVersion,text:'Must not send'})
   }
   const arrival=input.events.find(event=>[first.messageId,second.messageId].includes(event.source?.messageId))
   if(arrival&&last!=='resident_task_plan'){
    const initial=arrival.source.messageId===first.messageId
    if(!initial)answerSource=arrival.source
    return call('resident_task_plan',{operationId:arrival.source.messageId,sourceId:arrival.sourceId,messageVersion:arrival.messageVersion,
     tasks:initial?[member('inspection-one',false),member('inspection-two',false),member('original-reporter',true)]:[{taskId:'late-report',title:'Report',objective:'Summarize the evidence',requirements:[],handoff:'Summarize both inspections.'}],
     dependencies:initial?[]:Object.keys(evidence).map(prerequisiteTaskId=>({taskId:'late-report',prerequisiteTaskId,condition:'Provide the recorded inspection proof.'}))})
   }
   const done=input.events.find(event=>event.kind==='task.completed'&&event.taskId==='late-report')
   if(done&&last!=='resident_router_reply')return call('resident_router_reply',{operationId:'late-result',sourceId:answerSource.sourceId,
     messageVersion:answerSource.version,text:'Both inspections checked.',outcomeEventId:done.taskEventId,replyPurpose:'task-update'})
   return settle(input)
  }
  const work=taskInput(body)
  if(!work)return {text:'Done'}
  if(work.task.taskId==='late-report'){
   starts++
   assert.equal(work.task.dependencies.length,2)
   for(const edge of work.task.dependencies)assert.equal(edge.prerequisite.completion.result.evidence[0],evidence[edge.prerequisiteTaskId])
   return decision('Both inspections checked.',Object.values(evidence))
  }
  const proof=evidence[work.task.taskId]
  if(proof)return call('task_result',{decision:{action:'blocked',summary:proof,evidence:[proof],limitations:['Synthetic source unavailable']}})
  return decision('Original survey recorded.',[])
 },{config:{globalRouter:true},transportCapabilities:{quotedReplies:['chat-room']}})
 const conversationId=h.host.ctx.channels.identity(first).sessionId
 await h.receive(first);await h.service.whenIdle()
 for(const taskId of Object.keys(evidence)){
  const task=await h.query('task.get',{taskId})
  assert.equal(task.status,'completed');assert.equal(task.drained,true)
  const eventId='router-event:'+ (await import('node:crypto')).createHash('sha256').update(JSON.stringify([conversationId,'task-completed:'+task.completion.commandId])).digest('hex')
  await assert.rejects(h.query('router.batch-events',{conversationId,eventIds:[eventId]}),{code:'ROUTER_EVENT_SCOPE'})
 }
 await h.receive(second);await h.service.whenIdle()
 const report=await h.query('task.get',{taskId:'late-report'})
 assert.equal(report.status,'completed');assert.equal(report.drained,true);assert.equal(report.leaseEpoch,1)
 originalSession=report.sessionId
 assert.equal(reviews.size,2);assert.equal(starts,1)
 assert.deepEqual(h.sent.map(row=>row.text),['Both inspections checked.'])
 await h.restart();await h.service.whenIdle()
 assert.equal((await h.query('task.get',{taskId:'late-report'})).sessionId,originalSession)
 assert.equal(reviews.size,2);assert.equal(starts,1);assert.equal(h.sent.length,1)
})

test('recorded prerequisite results can be reviewed after their original completion events are settled', {timeout:nativeTestTimeout(60000)},async t=>{
 const target='exhibit-summary',main='inspect-main',alternate='inspect-alternate'
 const msg=channelMessage('exhibit-review',{text:'Report whether the main hall can be used without its required certificate, and whether the alternate seats 32 with 6 remaining. Report once.'})
 const mainEvidence='The materials contain no signed capacity certificate.'
 const alternateEvidence='12 + 20 = 32, and 38 - 32 = 6.'
 const reply='Main hall cannot be used without the signed certificate. The alternate seats 32 out of 38, leaving 6.'
 let source,starts=0
 const completions=new Map(),attempted=new Set(),reviews=new Set()
 const secondReview=Promise.withResolvers(),resumeReview=Promise.withResolvers()
 const h=await residentRouterHost(t,async body=>{
  const input=requestEnvelope(body,'Router 请求：'),last=lastCall(body)
  if(input){
   const review=input.events.find(row=>row.kind==='router.dependency-recheck')
   if(review){
    assert.equal(input.events.length,1)
    const {sourceId,messageVersion,prerequisiteTaskId,condition,...edge}=review.dependencyRecheck
    if(!attempted.has(review.id)){
     reviews.add(review.id)
     if(reviews.size===2){secondReview.resolve();await resumeReview.promise}
     attempted.add(review.id)
     return call('resident_router_reply',{operationId:'not-allowed',sourceId,messageVersion,text:'Unexpected reply'})
    }
    if(last==='resident_router_reply'){
     assert.match(String(body.messages.at(-1)?.content),/ROUTER_DEPENDENCY_RECHECK_READ_ONLY/)
     if(attempted.has(review.id+':post'))return {text:'Reviewed'}
     return call('resident_task_query',{taskId:prerequisiteTaskId,detail:'full'})
    }
    if(last==='resident_task_query'){
     const result=receipt(body)?.task?.completion?.result
     assert.ok(result?.evidence?.length)
     return call('resident_dependency_evaluate',{operationId:'verify-current',...edge,decision:'satisfied',evidence:result.evidence})
    }
    if(last==='resident_dependency_evaluate'){
     assert.equal(receipt(body)?.result?.dependency?.state,'satisfied',String(body.messages.at(-1)?.content).slice(0,240))
     return settle(input)
    }
    if(last==='resident_router_settle'&&!attempted.has(review.id+':post')){
     attempted.add(review.id+':post')
     return call('resident_router_reply',{operationId:'after-settle',sourceId,messageVersion,text:'Unexpected reply after settling'})
    }
    return {text:'Reviewed'}
   }
   if(last==='resident_router_settle')return {text:'Settled'}
   const arrival=input.events.find(event=>event.source?.messageId===msg.messageId)
   if(arrival&&!source){
    source=arrival.source
    return call('resident_task_plan',{operationId:'exhibit-team',sourceId:source.sourceId,messageVersion:source.version,
     tasks:[main,alternate,target].map((taskId,i)=>({taskId,title:taskId,objective:'Check exhibit capacity',requirements:[],handoff:'Verify the synthetic exhibit capacity.',workRole:['investigation','verification','general'][i],reportsFinal:i===2})),
     dependencies:[main,alternate].map(prerequisiteTaskId=>({taskId:target,prerequisiteTaskId,condition:'The assigned check result is available for the summary.'}))})
   }
   if(last==='resident_task_query'){
    const state=receipt(body),event=input.events.find(row=>row.kind==='task.completed'&&row.taskId===state?.task?.taskId)
    const edge=state?.dependencies?.find(row=>row.taskId===target)
    assert.ok(event&&edge)
    completions.set(event.id,event.taskEventId)
    return call('resident_dependency_evaluate',{operationId:'wait:'+edge.id,dependencyId:edge.id,completionEventId:event.taskEventId,
     prerequisiteRequirementRevision:edge.prerequisiteRequirementRevision,requirementRevision:edge.requirementRevision,
     controlRevision:edge.controlRevision,arrangementRevision:edge.arrangementRevision,decision:'wait',evidence:['Peer acknowledgement not yet available']})
   }
   const event=input.events.find(row=>row.kind==='task.completed'&&row.taskId!==target&&!completions.has(row.id))
   if(event)return call('resident_task_query',{taskId:event.taskId,detail:'full'})
   const done=input.events.find(row=>row.kind==='task.completed'&&row.taskId===target)
   if(done&&last!=='resident_router_reply'){
    const state=requestText(body).flatMap(text=>text.split('\n')).find(line=>line.startsWith('{"asOf":')&&line.includes('"teamOutcomes"'))
    const team=JSON.parse(state).teamOutcomes.find(row=>row.eventId===done.taskEventId)
    assert.equal(team.needsReview,true)
    assert.ok(team.members.find(member=>member.taskId===main)?.blocked)
    assert.ok(team.feedback.some(row=>row.from===alternate&&row.to===target&&row.state==='acked'))
    return call('resident_router_reply',{operationId:'exhibit-final',sourceId:source.sourceId,
     messageVersion:source.version,text:reply,outcomeEventId:done.taskEventId,replyPurpose:'task-update',
     teamReview:{snapshotId:team.snapshotId,decision:'limited',reason:mainEvidence}})
   }
   return settle(input)
  }
  const work=taskInput(body)
  if(!work)return {text:'Idle'}
  if(work.task.taskId===main)return call('task_result',{decision:{action:'blocked',summary:mainEvidence,evidence:[mainEvidence],limitations:['Capacity unverified']}})
  if(work.task.taskId===alternate){
   if(last!=='task_peer_send')return peerSend(target,'alternate-evidence',alternateEvidence)
   return decision(alternateEvidence,[alternateEvidence])
  }
  starts++
  const results=work.task.dependencies.map(edge=>edge.prerequisite.completion.result)
  assert.equal(results.find(row=>row.action==='blocked').evidence[0],mainEvidence)
  assert.equal(results.find(row=>row.action==='complete').evidence[0],alternateEvidence)
  assert.ok(work.peerMessages?.some(row=>row.messageId==='alternate-evidence'))
  return decision(reply,[mainEvidence,alternateEvidence])
 },{config:{globalRouter:true,maxConcurrentTasks:3},transportCapabilities:{quotedReplies:['chat-room']}})
 const conversationId=h.host.ctx.channels.identity(msg).sessionId
 await h.receive(msg);await h.service.whenIdle()
 const waiting=await h.query('task.get',{taskId:target})
 assert.equal(waiting.leaseEpoch,0)
 assert.equal(completions.size,2)
 const original=await h.query('router.batch-events',{conversationId,eventIds:[...completions.keys()]})
 assert.deepEqual(original.map(row=>row.state),['consumed','consumed'])
 assert.deepEqual((await h.query('router.evaluations',{taskId:target})).map(r=>r.decision),['wait','wait'])
 await h.restart();await h.service.whenIdle()
 assert.equal((await h.query('task.get',{taskId:target})).sessionId,waiting.sessionId)
 assert.equal((await h.query('task.get',{taskId:target})).leaseEpoch,0)
 assert.equal((await h.query('wake.list',{taskId:target})).find(w=>w.kind==='task.peer.message')?.state,'pending')
 assert.equal(h.sent.length,0)
 const scope={conversationId,sourceId:source.sourceId,messageVersion:source.version,taskId:target}
 await assert.rejects(h.service.recheckRouterDependencies({...scope,taskId:main}),{code:'ROUTER_DEPENDENCY_RECHECK_SCOPE'})
 await assert.rejects(h.service.recheckRouterDependencies({...scope,messageVersion:source.version+1}),{code:'ROUTER_SOURCE_STALE'})
 const paths=h.host.ctx.runtimePaths,auth=await createRouterOperatorAuth(paths)
 const http=createRouterOperatorHttp({auth,getTasks:()=>h.service}),server=createServer((req,res)=>void http(req,res).catch(error=>res.destroy(error)))
 await new Promise((resolve,reject)=>server.listen(0,'127.0.0.1',resolve).once('error',reject))
 t.after(()=>new Promise(resolve=>server.close(resolve)))
 const configFile=join(paths.temp,'router-config.json')
 await writeFile(configFile,JSON.stringify({...h.config,resident:{host:'127.0.0.1',port:server.address().port}}))
 const route='http://127.0.0.1:'+server.address().port+'/operator/router'
 const unauthorized=await fetch(route,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({command:'dependency-recheck',...scope})})
 assert.equal(unauthorized.status,403);await unauthorized.arrayBuffer()
 const cli=async(...flags)=>JSON.parse((await promisify(execFile)(process.execPath,[
  fileURLToPath(new URL('../bin/night-bot-router.js',import.meta.url)),configFile,'dependency-recheck',conversationId,
  '--source',scope.sourceId,'--version',String(scope.messageVersion),'--task',target,...flags],{timeout:10000})).stdout)
 const {digest,count}=await cli('--check')
 assert.equal(count,2)
 assert.deepEqual(await cli('--check'),{digest,count})
 assert.equal(await h.query('router.inbox-count',{conversationId}),0)
 await assert.rejects(cli('--digest','0'.repeat(64)),{stderr:/ROUTER_DEPENDENCY_RECHECK_STALE/})
 assert.equal(await h.query('router.inbox-count',{conversationId}),0)
 const {eventIds}=await cli('--digest',digest)
 const idle=h.service.whenIdle();void idle.catch(()=>{})
 try{
  assert.equal(eventIds.length,2)
  await Promise.race([secondReview.promise,idle.then(()=>assert.fail('The second review was not admitted'))])
  assert.deepEqual((await h.query('router.dependencies',{taskId:target})).map(row=>row.state).sort(),['pending','satisfied'])
  assert.equal((await h.query('task.get',{taskId:target})).leaseEpoch,0)
  assert.equal(starts,0);assert.equal(h.sent.length,0)
  await assert.rejects(cli('--digest',digest),{stderr:/ROUTER_DEPENDENCY_RECHECK_EMPTY/})
 } finally{resumeReview.resolve()}
 await idle
 const summary=await h.query('task.get',{taskId:target})
 assert.equal(summary.sessionId,waiting.sessionId)
 assert.equal(summary.leaseEpoch,1)
 assert.equal(summary.status,'completed')
 assert.equal(summary.drained,true)
 assert.equal(starts,1)
 assert.equal((await h.query('wake.list',{taskId:target})).find(w=>w.kind==='task.peer.message')?.state,'acked')
 assert.deepEqual((await h.query('router.evaluations',{taskId:target})).map(r=>r.decision).sort(),['satisfied','satisfied','wait','wait'])
 assert.deepEqual(await h.query('router.batch-events',{conversationId,eventIds:[...completions.keys()]}),original)
 assert.deepEqual((await h.query('router.batch-events',{conversationId,eventIds})).map(row=>row.state),['consumed','consumed'])
 assert.equal(attempted.size,4)
 assert.deepEqual(h.sent.map(row=>[row.text,row.replyToMessageId]),[[reply,msg.messageId]])
 await h.restart();await h.service.whenIdle()
 assert.equal(starts,1);assert.equal(h.sent.length,1)
})

test('a busy Work reads a peer handoff at the tool boundary in the same Pi execution', {timeout:nativeTestTimeout(40000)},async t=>{
 let planned=false, actor, firstLease, staleToolRan=false
 const toolStarted=Promise.withResolvers(), releaseTool=Promise.withResolvers()
 const queued=()=>actor?.piSession.agent.peekQueuedMessages().some(msg=>msg.details?.source?.kind==='task-peer-message')
 const marker='please revise before your next tool: peer-while-busy'
 const h=await residentRouterHost(t,async body=>{
   const router=requestEnvelope(body,'Router 请求：'),last=lastCall(body)
   if(router){
     const source=router.events.find(event=>event.source)
     if(source&&!planned){
       planned=true
       return call('resident_task_plan',{operationId:'busy-peer',sourceId:source.sourceId,messageVersion:source.messageVersion,dependencies:[],tasks:[
         {taskId:'busy-development',title:'Development',objective:'Revise if asked',requirements:[],handoff:'Work on the candidate.',workRole:'development',reportsFinal:true},
         {taskId:'busy-verification',title:'Verification',objective:'Advise development',requirements:[],handoff:'Send a correction.',workRole:'verification',reportsFinal:false},
       ]})
     }
     return last==='resident_router_settle'?{text:'Settled'}:settle(router)
   }
   const input=taskInput(body)
   if(!input)return {text:'Idle'}
   if(input.task.taskId==='busy-verification'){
     if(last==='task_peer_send')return decision('Sent correction')
     await toolStarted.promise
     return peerSend('busy-development','fix-while-busy',marker)
   }
   if(requestText(body).some(text=>text.includes(marker))){
     assert.equal(input.task.leaseEpoch,firstLease)
     return decision('Updated in original execution')
   }
   if(last==='task_peer_list')return decision('Missed correction')
   firstLease=input.task.leaseEpoch
   return {toolBatch:[call('task_peer_list',{role:'verification'}),call('task_peer_list',{role:'development'})]}
 },{config:{globalRouter:true,maxConcurrentTasks:2}})
 h.host.ctx.on('agent/created',({agent})=>{if(agent.piSession)agent.piSession.agent.toolExecution='sequential'})
 h.host.ctx.on('tools/pre-execute',async(exec,next)=>{
   if(exec.name==='task_peer_list'){
     if(actor){staleToolRan=true;return next()}
     actor=exec.agent;toolStarted.resolve();await releaseTool.promise
   }
   return next()
 })
 t.after(()=>releaseTool.resolve())
 await h.receive(channelMessage('steer-during-tool'))
 try{
   for(let n=0;n<180&&!queued();n++)
     await new Promise(resolve=>setTimeout(resolve,20))
   assert.ok(queued(),JSON.stringify(h.results.slice(-5)))
   const pending=(await h.query('wake.list',{taskId:'busy-development'})).find(wake=>wake.kind==='task.peer.message')
   assert.equal(pending?.state,'pending','queued is not proof of delivery')
 }finally{releaseTool.resolve()}
 await h.service.whenIdle()
 const task=await h.query('task.get',{taskId:'busy-development'})
 assert.equal(task.completion?.summary,'Updated in original execution',JSON.stringify({results:h.results.slice(-10),alerts:h.service.listAlerts()}))
 assert.equal(task.leaseEpoch,firstLease)
 assert.equal(staleToolRan,false,'obsolete tool must be reconsidered after the steer')
 const page=await taskSessionView({task,persistence:h.host.ctx.sessionPersistence,executionActivity:true})
 const peer=page.items.filter(row=>row.kind==='peer-handoff')
 assert.deepEqual(peer.map(row=>({text:row.text,role:row.workRole})),[{text:marker,role:'verification'}])
 assert.ok(!JSON.stringify(peer).includes('fix-while-busy'))

 assert.equal((await h.query('wake.list',{taskId:task.taskId})).find(wake=>wake.kind==='task.peer.message')?.state,'acked')
})

test('a peer correction arriving inside task_result prevents the terminal commit',{timeout:nativeTestTimeout(45000)},async t=>{
 let planned=false,actor,priorLease
 const finishing=Promise.withResolvers(),release=Promise.withResolvers()
 const marker='late peer correction, before completion commit'
 const h=await residentRouterHost(t,async body=>{
   const router=requestEnvelope(body,'Router 请求：'),last=lastCall(body)
   if(router){
     const source=router.events.find(event=>event.source)
     if(source&&!planned){
       planned=true
       return call('resident_task_plan',{operationId:'late-peer',sourceId:source.sourceId,messageVersion:source.messageVersion,dependencies:[],tasks:[
         {taskId:'late-dev',title:'Development',objective:'Handle correction',requirements:[],handoff:'Work on the candidate.',workRole:'development',reportsFinal:true},
         {taskId:'late-verify',title:'Verification',objective:'Advise development',requirements:[],handoff:'Send a correction.',workRole:'verification',reportsFinal:false},
       ]})
     }
     return last==='resident_router_settle'?{text:'Settled'}:settle(router)
   }
   const input=taskInput(body)
   if(!input)return {text:'Idle'}
   if(input.task.taskId==='late-verify'){
     if(last==='task_peer_send')return decision('Sent correction')
     await finishing.promise
     return peerSend('late-dev','fix-before-commit',marker)
   }
   if(requestText(body).some(text=>text.includes(marker)))return decision('Corrected before completion')
   priorLease=input.task.leaseEpoch
   return decision('Old result without correction')
 },{config:{globalRouter:true,maxConcurrentTasks:2}})
 h.host.ctx.on('tools/pre-execute',async(exec,next)=>{
   if(exec.name==='task_result'&&exec.arguments.decision.summary==='Old result without correction'){
     actor=exec.agent;finishing.resolve();await release.promise
   }
   return next()
 })
 t.after(()=>release.resolve())
 await h.receive(channelMessage('peer-before-finish'))
 try{
   for(let n=0;n<180&&!actor?.piSession.agent.peekQueuedMessages().some(msg=>msg.details?.source?.kind==='task-peer-message');n++)
     await new Promise(resolve=>setTimeout(resolve,20))
   assert.ok(actor?.piSession.agent.peekQueuedMessages().some(msg=>msg.details?.source?.kind==='task-peer-message'))
 }finally{release.resolve()}
 await h.service.whenIdle()
 const task=await h.query('task.get',{taskId:'late-dev'})
 assert.equal(task.completion?.summary,'Corrected before completion',JSON.stringify({results:h.results.slice(-8),alerts:h.service.listAlerts()}))
 assert.ok(task.leaseEpoch>priorLease)
 assert.equal((await h.query('wake.list',{taskId:task.taskId})).find(wake=>wake.kind==='task.peer.message')?.state,'acked')
})

test('a standalone task completes without requiring or inventing a reply channel',{timeout:nativeTestTimeout(35000)},async t=>{
 const h=await residentRouterHost(t,body=>taskInput(body)?decision('Standalone task complete'):{text:'Idle'},{config:{globalRouter:true}})
 const created=await h.service.createTask({requestId:'no-channel-task',objective:'Verify standalone task scheduling'})
 await h.service.whenIdle()
 const task=await h.query('task.get',{taskId:created.taskId})
 assert.equal(task.groupId??null,null)
 assert.equal(task.conversationId??null,null)
 assert.equal(task.completion?.summary,'Standalone task complete')
 assert.deepEqual(h.sent,[])
})

for(const interrupted of [false,true])test(interrupted?'an interrupted five-task receipt retries its remaining tasks without repeating accepted work':'hourly self-check persists cadence and delegates an asynchronous read-only audit',{timeout:nativeTestTimeout(45000)},async t=>{
 let planned=false,review=false,unrelated=false,oversized,split=false,largeEvidence=false
 const targets=['audit-task','audit-task-2','audit-task-3','audit-task-4','audit-task-5','audit-task-6']
 const originalGroup=targets.slice(0,5),replacementGroups=[targets.slice(0,2),targets.slice(2,4),targets.slice(4,5)],initialSmall=targets.slice(5)
 const expected=[...replacementGroups,initialSmall].sort((a,b)=>a[0].localeCompare(b[0]))
 const seen=[],reported=[],release=Promise.withResolvers(),paused=Promise.withResolvers(),releasePaused=Promise.withResolvers()
 const resumed=Promise.withResolvers(),releaseResumed=Promise.withResolvers()
 t.after(()=>{release.resolve();releasePaused.resolve();releaseResumed.resolve()})
 const h=await residentRouterHost(t,async body=>{
   const text=requestText(body).join('\n')
   if(text.includes('NIGHT_ROUTER_SELF_CHECK_REVIEW')){
    seen.push(JSON.parse(body.messages.findLast(row=>row.role==='user').content).tasks.map(row=>row.taskId))
    await release.promise
    return {text:'{"summary":"已核对样例，先不改变任务。","limitations":[]}'}}
   const input=requestEnvelope(body,'Router 请求：'), last=lastCall(body)
   if(input){
     if(last==='resident_router_settle')return {text:'Settled'}
     const event=input.events[0]
     if(event.source&&!planned){planned=true;return call('resident_task_plan',{operationId:'audit-plan',sourceId:event.sourceId,messageVersion:1,dependencies:[],tasks:targets.map(taskId=>({taskId,title:'Fixture '+taskId,objective:'test',requirements:[],handoff:'Read the fixture and record the result.'}))})}
     if(!last&&event.source?.messageId==='audit-unrelated')unrelated=true
     if(interrupted&&event.id===oversized?.id&&!unrelated&&last==='resident_self_check_review'){
      paused.resolve();await releasePaused.promise;return settle(input)
     }
     if(interrupted&&event.id===oversized?.id&&unrelated&&!last){
      resumed.resolve();await releaseResumed.promise
      assert.ok(text.includes('已接纳的深查任务'))
      assert.ok(text.includes(JSON.stringify({eventId:event.id,acceptedTaskIds:replacementGroups[0]})))
      return {toolBatch:replacementGroups.slice(1).map(taskIds=>call('resident_self_check_review',{eventId:event.id,taskIds}))}
     }
     if(event.kind==='router.self-check.completed'&&event.lookupResult.state==='failed'&&!split){
      oversized=event
      assert.equal(event.lookupResult.selfCheckDiagnostics.code,'ROUTER_SELF_CHECK_INPUT_TOO_LARGE')
      const projection=text.split('\n').findLast(line=>line.startsWith('{"reviewAvailability":'))
      assert.ok(projection)
      const {reviewAvailability}=JSON.parse(projection)
      assert.deepEqual(reviewAvailability.find(row=>row.eventId===event.id),{
       eventId:event.id,taskIds:event.selfCheck.taskIds,split:true,summary:false,evidencePage:null,
      })
      split=true
      return interrupted?call('resident_self_check_review',{eventId:event.id,taskIds:replacementGroups[0]}):{toolBatch:replacementGroups.map(taskIds=>call('resident_self_check_review',{eventId:event.id,taskIds}))}
     }
     if(!last&&event.kind==='router.self-check.completed'&&event.lookupResult.state==='completed'){
      assert.match(text,/当轮用工具安排.*按原要求反馈或交付产物/)
      assert.match(text,/收到答复就续办；需等待时按两类规则处理/)
      assert.deepEqual(Object.keys(event.lookupResult.selfCheckDiagnostics.timings).sort(),['collect','queue','summary'])
      reported.push(event.lookupResult.snapshots.map(row=>row.taskId))
     }
     if(event.kind==='router.self-check'&&!review){
      assert.match(text,/按任务关联性和证据量分组/)
      assert.match(text,/你是任务负责人，负责推进任务直到交付.*该开发的派开发，该测试的派测试，该验收的按标准验收/)
      assert.match(text,/能在当前授权内自己验证、补证或完成的，先用现有工具处理/)
      assert.match(text,/只等指定消息.*到期前不巡检、不反复催.*仍无回复就由 Router 用 resident_task_close 关闭.*外部进展.*到约定时间用现有只读工具异步核查实际进展/)
      assert.match(text,/直接通知对应人员.*使用已配置且适用的通知 Skill.*不把自检回执当成内置跨会话发送工具的来源/)
      assert.match(text,/确实联系不到对应人员.*才在任务原渠道.*作为兜底.*不把原渠道回复当成已通知到人/)
      assert.match(text,/没有原渠道时记录具体卡点.*确认已发出的回执才记为已通知.*何时跟进/)
      assert.match(text,/按用户自定义提示词和适用的 Skill 选择通知方式/)
      assert.doesNotMatch(text.match(/你是任务负责人[^\n]*/)?.[0]??'',/钉钉|DingTalk/i)
      review=true
      return {toolBatch:[originalGroup,initialSmall].map(taskIds=>call('resident_self_check_review',{eventId:event.id,taskIds}))}
     }
     return event.source?call('resident_router_settle',{operationId:'settle-audit-input',eventIds:input.events.map(event=>event.id)}):settle(input)
   }
   if(taskInput(body))return call('task_result',{decision:{action:'blocked',summary:'Audit fixture is idle.',evidence:[],limitations:[]}})
   return {text:'Idle'}
 },{config:{globalRouter:true},wrapStore(store){
  return Object.create(store,{query:{value:async action=>{
   const value=await store.query(action)
   if(!largeEvidence||action.kind!=='task.get'||!originalGroup.includes(action.taskId))return value
   return {...value,objective:'目'.repeat(512),lastDecision:{...value.lastDecision,summary:'判'.repeat(512)},completion:{summary:'结'.repeat(512)}}
  }},command:{value(action){
   if(action.kind==='task.complete'&&targets.includes(action.args.binding.taskId)){
    const {binding,result}=action.args
    return store.command({id:'audit-idle-result',kind:'task.wait',args:{binding,...result,resultSource:'pi-task-result'}})
   }
   return store.command(action)
  }}})
 }})
 await h.receive(channelMessage('audit-source'));await h.service.whenIdle()
 assert.equal(seen.length,0)
 assert.equal((await h.query('task.get',{taskId:'audit-task'})).status,'active')
 const end=Date.now()
 await h.service.routerSelfCheck(end-10)
 const before=await h.query('router.self-check.clock')
 await h.service.routerSelfCheck(before.nextAt-1)
 assert.equal(seen.length,0)
 largeEvidence=true
 await scheduleFixtureReview(h,targets,before.nextAt)
 await h.service.routerSelfCheck(before.nextAt)
 if(interrupted)await paused.promise
 else await eventually(()=>seen.length===4,'the original small group and three retries start before any finishes')
 await h.receive(channelMessage('audit-unrelated',{conversationId:'unrelated-room'}))
 await eventually(()=>unrelated,'Router handles a new message while self-check models wait')
 if(interrupted){
   releasePaused.resolve()
   await resumed.promise
   try{
     const scope=h.host.ctx.channels.identity(channelMessage('audit-source')).sessionId
     const [receipt]=await h.query('router.batch-events',{conversationId:scope,eventIds:[oversized.id]})
     assert.equal(receipt.state,'pending','one accepted retry must not settle the five-task receipt')
   }finally{releaseResumed.resolve()}
 }
 await eventually(()=>seen.length===4,'all three retry groups start exactly once')
 assert.deepEqual(seen.toSorted((a,b)=>a[0].localeCompare(b[0])),expected)
 release.resolve()
 await eventually(()=>reported.length===4,'all independent results return to Router')
 await h.service.whenIdle()
 assert.deepEqual(reported.toSorted((a,b)=>a[0].localeCompare(b[0])),expected)
 assert.equal(h.results.filter(row=>row.name==='resident_self_check_review'&&!row.result.isError).length,5)
 assert.deepEqual(oversized.selfCheck.taskIds,originalGroup)
 const scope=h.host.ctx.channels.identity(channelMessage('audit-source')).sessionId
 const records=await routerSessionView({conversationId:scope,executionActivity:true,readRouter:()=>h.query('router.get',{conversationId:scope}),persistence:h.host.ctx.sessionPersistence})
 assert.ok(records.items.some(row=>row.kind==='router-trigger'&&row.text==='定时自检'))

 const after=await h.query('router.self-check.clock')
 assert.equal(after.nextAt-before.nextAt,3600000)
 await h.restart()
 await h.service.routerSelfCheck(after.nextAt-1)
 assert.equal((await h.query('router.self-check.clock')).nextAt,after.nextAt)
 assert.equal(seen.length,4)
})

for(const interruptAt of [null,0,200])test(interruptAt===null?'hourly ledger scan reads 205 unchanged candidates without deep reviews':'hourly scan resumes after foreground at offset '+interruptAt,{timeout:nativeTestTimeout(30000)},async t=>{
 let scanEvent,deep=0,submitted=false,foreground=false
 const paused=Promise.withResolvers(),release=Promise.withResolvers()
 t.after(()=>release.resolve())
 const h=await residentRouterHost(t,async body=>{
   if(requestText(body).join(' ').includes('NIGHT_ROUTER_SELF_CHECK_REVIEW')){deep++;return {text:'{"summary":"Still waiting.","limitations":[]}'}}
   const input=requestEnvelope(body,'Router 请求：'),last=lastCall(body)
   if(input){
     if(last==='resident_router_settle')return {text:'Done'}
     const event=input.events.find(row=>row.kind==='router.self-check')
     if(event&&!last){
       scanEvent=event
       return call('resident_self_check_tasks',{eventId:event.id,offset:0})
     }
     if(event&&last==='resident_self_check_tasks'){
       const result=JSON.parse(body.messages.at(-1).content)
       if(interruptAt!==null&&result.offset===0&&!submitted){
         submitted=true
         return call('resident_self_check_review',{eventId:event.id,taskIds:[result.tasks[0].taskId]})
       }
       if(interruptAt===200&&result.offset===200&&!foreground){paused.resolve();await release.promise}
       if(result.nextOffset!==null)return call('resident_self_check_tasks',{eventId:event.id,offset:result.nextOffset})
     }
     if(event&&last==='resident_self_check_review'){
       if(interruptAt===0){paused.resolve();await release.promise;return settle(input)}
       return call('resident_self_check_tasks',{eventId:event.id,offset:200})
     }
     if(input.events.some(row=>row.source?.messageId==='page-resume-foreground'))foreground=true
     return settle(input)
   }
   if(taskInput(body)&&last!=='task_result')return call('task_result',{decision:{action:'blocked',summary:'Waiting for an unchanged dependency.',evidence:[],limitations:[]}})
   return {text:'Idle'}
 },{config:{globalRouter:true}})
 const created=await h.service.createTask({requestId:'ledger-seed',objective:'Waiting fixture'})
 await h.service.whenIdle()
 const oldAt=new Date(Date.now()-7200000).toISOString()
 const db=new DatabaseSync(join(h.host.ctx.runtimePaths.state,'tasks.sqlite'))
 try{
   const base=JSON.parse(db.prepare('SELECT body FROM dynamic_tasks WHERE id=?').get(created.taskId).body)
   const insert=db.prepare('INSERT INTO dynamic_tasks(id,body) VALUES (?,?)')
   const follow=db.prepare('INSERT INTO dynamic_task_progress_followup(task_id,body) VALUES (?,?)')
   for(let i=0;i<205;i++){
     const id='unchanged-'+String(i).padStart(3,'0')
     insert.run(id,JSON.stringify({...base,taskId:id,sessionId:'fixture-'+id,control:'active',status:'active',drained:true,dependenciesReady:false,updatedAt:oldAt,title:id}))
     follow.run(id,JSON.stringify({conversationId:STANDALONE_SELF_CHECK_SCOPE,
       taskVersion:[base.requirementRevision,base.controlRevision,base.contextRevision??0],nextAt:oldAt}))
   }
   db.prepare('DELETE FROM dynamic_tasks WHERE id=?').run(created.taskId)
 }finally{db.close()}
 await h.service.routerSelfCheck(Date.now())
 await h.service.routerSelfCheck((await h.query('router.self-check.clock')).nextAt)
 if(interruptAt!==null){
   await paused.promise
   try{
     await h.receive(channelMessage('page-resume-foreground'))
     await eventually(()=>foreground,'foreground ran before the stalled scan was released')
   }finally{release.resolve()}
 }
 await h.service.whenIdle()
 const pages=h.results.filter(row=>row.name==='resident_self_check_tasks').map(row=>row.result.value??JSON.parse(row.result.content[0].text))
 const firstPage=pages[0],rest=pages.at(-1)
 assert.deepEqual(pages.map(row=>row.offset),interruptAt===0?[0,0,200]:interruptAt===200?[0,200,200]:[0,200])
 if(interruptAt===0)assert.deepEqual(pages[1].acceptedTaskIds,[pages[0].tasks[0].taskId])
 assert.equal(firstPage.total,205)
 assert.equal(firstPage.tasks.length,200)
 assert.equal(firstPage.nextOffset,200)
 assert.equal(rest.tasks.length,5)
 assert.equal(rest.nextOffset,null)
 assert.equal(new Set([...firstPage.tasks,...rest.tasks].map(row=>row.taskId)).size,205)
 assert.ok([...firstPage.tasks,...rest.tasks].every(row=>row.changedSinceLastRound===false&&row.dependenciesReady===false))
 assert.equal(scanEvent.selfCheck.totalTasks,205)
 assert.equal(h.results.filter(row=>row.name==='resident_self_check_review'&&!row.result.isError).length,interruptAt===null?0:1)
 if(interruptAt===null)assert.equal(deep,0)
})

test('31 hourly receipts survive restart, admit in one window and leave foreground free',{timeout:nativeTestTimeout(40000)},async t=>{
 const turns=[],front=[]
 let slow,hold=Promise.withResolvers()
 t.after(()=>hold.resolve())
 const h=await residentRouterHost(t,async body=>{
   const input=requestEnvelope(body,'Router 请求：'),last=lastCall(body)
   if(!input||last==='resident_router_settle')return {text:'Settled'}
   const results=input.events.filter(event=>event.kind==='router.self-check.completed')
   if(results.length){
     turns.push(results.map(event=>event.id))
     if(turns.length===1){slow=results[0].id;await hold.promise}
   }
   for(const event of input.events)if(event.source)front.push(event.source.messageId)
   return settle(input)
 },{config:{globalRouter:true}})
 const now=Date.now()
 await h.service.routerSelfCheck(now)
 await h.service.routerSelfCheck((await h.query('router.self-check.clock')).nextAt)
 await h.service.whenIdle()
 const scope=STANDALONE_SELF_CHECK_SCOPE
 const db=new DatabaseSync(join(h.host.ctx.runtimePaths.state,'tasks.sqlite'))
 let parent
 try{
   parent=JSON.parse(db.prepare("SELECT body FROM dynamic_router_inbox WHERE json_extract(body,'$.kind')='router.self-check'").get().body)
   const insert=db.prepare('INSERT INTO dynamic_router_actions(id,body) VALUES (?,?)')
   for(let i=0;i<30;i++){
     const id='batch-test-'+i
     insert.run(id,JSON.stringify({id,conversationId:scope,result:{lookup:{id,conversationId:scope,taskIds:[],selfCheckEventId:parent.id,state:'pending'}}}))
   }
 }finally{db.close()}
 const complete=async i=>(await h.store.command({id:'complete-window-'+i,kind:'router.lookup.complete',
   args:{conversationId:scope,lookupId:'batch-test-'+i,status:'interrupted',selfCheckBatchMs:4500}})).result.event
 const events=[]
 for(let i=0;i<30;i++)events.push(await complete(i))
 assert.equal(new Set(events.map(event=>event.selfCheck.readyAt)).size,1)
 assert.equal((await h.query('router.inbox-page',{conversationId:scope,lane:'self-check'})).events.length,0)
 await h.restart({waitForRouter:false})
 await h.receive(channelMessage('during-window'))
 await eventually(()=>front.includes('during-window'),'process foreground without waiting for the coalescing window')
 await eventually(()=>slow,'the first coalesced inference starts after restart')
 assert.equal(turns[0].length,30)
 const lateDb=new DatabaseSync(join(h.host.ctx.runtimePaths.state,'tasks.sqlite'))
 try{const id='batch-test-30';lateDb.prepare('INSERT INTO dynamic_router_actions(id,body) VALUES (?,?)').run(id,
  JSON.stringify({id,conversationId:scope,result:{lookup:{id,conversationId:scope,taskIds:[],selfCheckEventId:parent.id,state:'pending'}}}))}
 finally{lateDb.close()}
 const late=await complete(30)
 assert.ok(late.selfCheck.readyAt>events[0].selfCheck.readyAt)
 await h.receive(channelMessage('during-background-turn',{conversationId:'separate-room'}))
 await eventually(()=>front.includes('during-background-turn'),'foreground preempts the coalesced self-check')
 hold.resolve()
 await h.service.whenIdle()
 await h.restart({waitForRouter:false})
 await eventually(()=>turns.flat().includes(late.id),'late receipt is processed without losing earlier receipts')
 await h.service.whenIdle()
 const [final]=await h.query('router.batch-events',{conversationId:scope,eventIds:[late.id]})
 assert.equal(final.state,'consumed')
 const earlier=await h.query('router.batch-events',{conversationId:scope,eventIds:events.map(event=>event.id)})
 assert.ok(earlier.every(event=>event.state==='consumed'&&!event.sharedHold))
 assert.ok(turns.length<31)
})

test('an unavailable peer wakes Router to add a session to the original work group',{timeout:nativeTestTimeout(50000)},async t=>{
 let created=false,assigned=false,asked=false,receivedAssignment=false
 const h=await residentRouterHost(t,body=>{
   const input=requestEnvelope(body,'Router 请求：'),last=lastCall(body)
   if(input){
     if(last==='resident_router_settle')return {text:'Settled'}
     const source=input.events.find(row=>row.source)?.source
     if(source&&!created){
       created=true
       return call('resident_task_plan',{operationId:'original-developer',sourceId:source.sourceId,messageVersion:1,dependencies:[],tasks:[{taskId:'solo-dev',title:'Prepare fixture',objective:'Prepare and verify',requirements:[],handoff:'Prepare fixture and arrange independent verification.',workRole:'development',reportsFinal:true}]})
     }
     const x=input.events.find(event=>event.kind==='task.peer.request')
     if(x&&!assigned){
       assigned=true
       const original=x.taskEvent.request
       assert.equal(original.role,'verification')
       return call('resident_task_plan',{operationId:'requested-verifier',peerRequestEventId:x.id,sourceId:original.sourceId,messageVersion:original.messageVersion,dependencies:[],tasks:[{taskId:'added-review',title:'Check fixture',objective:'Verify independently',requirements:[],handoff:'Verify only and send result to solo-dev.',workRole:'verification',reportsFinal:false}]})
     }
     return call('resident_router_settle',{operationId:'settle:'+input.events.map(x=>x.id).join(','),eventIds:input.events.map(x=>x.id)})
   }
   const inputTask=taskInput(body)
   if(!inputTask)return {text:'No work'}
   if(last==='task_peer_request'||last==='task_peer_send')return call('task_peer_wait',{receiptId:receipt(body).receiptId})
   if(inputTask.task.taskId==='added-review'){
     assert.deepEqual(inputTask.peers.map(({taskId,role})=>[taskId,role]),[['solo-dev','development']])
     return peerSend(inputTask.peers[0].taskId,'verification-passed','Verified the fixture.')
   }
   if(inputTask.peerMessages?.some(m=>m.senderTaskId==='added-review')){
     receivedAssignment=true
     if(inputTask.peerMessages.some(m=>m.messageId==='verification-passed'))return decision('Independent verification received')
     return peerSend('added-review','ready-new-review','Fixture is ready for the check.')
   }
   if(!last)assert.ok(!inputTask.peers?.some(row=>row.role==='verification'))
   if(last==='task_peer_list'){
     assert.deepEqual(receipt(body)?.peers,[]);asked=true
     return call('task_peer_request',{role:'verification',requestId:'need-reviewer',text:'Need independent verification for this fixture.'})
   }
   return call('task_peer_list',{role:'verification'})
 },{config:{globalRouter:true,maxConcurrentTasks:1}})
 await h.receive(channelMessage('needs-peer'));await h.service.whenIdle()
 const dev=await h.query('task.get',{taskId:'solo-dev'}),review=await h.query('task.get',{taskId:'added-review'})
 assert.equal(dev?.metadata.work.id,review?.metadata.work.id,JSON.stringify(h.results.slice(-12)))
 assert.ok(asked&&assigned&&receivedAssignment)
 assert.equal(dev.completion?.summary,'Independent verification received')
 assert.equal(h.sent.length,0)
})

for(const scenario of ['add','decline-before-park','decline-after-park','reuse-before-park','reuse-after-park'])test(`Router peer decision ${scenario} reaches Work while a same-role member exists`,{timeout:nativeTestTimeout(50000)},async t=>{
 const addPeer=scenario==='add', beforePark=scenario.endsWith('before-park'), reuse=scenario.startsWith('reuse')
 const release=Promise.withResolvers(), allowPark=Promise.withResolvers()
 t.after(()=>{release.resolve();allowPark.resolve()})
 let planned=false,request,peerSnapshot,queued,added=false,delivered
 let h
 h=await residentRouterHost(t,async body=>{
   const input=requestEnvelope(body,'Router 请求：'),last=lastCall(body)
   if(input){
     if(last==='resident_router_settle')return {text:'Settled'}
     const source=input.events.find(row=>row.source)?.source
     if(source&&!planned){
       planned=true
       return call('resident_task_plan',{operationId:'same-role-work',sourceId:source.sourceId,messageVersion:1,dependencies:[],
         tasks:[{taskId:'requesting-dev',title:'Implement fixture',objective:'Implement the fixture',requirements:[],handoff:'Request a distinct browser check.',workRole:'development',reportsFinal:true},
           {taskId:'existing-review',title:'Check the API',objective:'Verify API contract',requirements:[],handoff:'Check only the API contract.',workRole:'verification',reportsFinal:false}]})
     }
     const event=input.events.find(item=>item.kind==='task.peer.request')
     if(event&&!request){
       request=event
       const contexts=requestText(body).flatMap(text=>text.split('\n')).flatMap(text=>{try{return [JSON.parse(text)]}catch{return []}})
       peerSnapshot=contexts.findLast(item=>item.peerRequests?.some(row=>row.eventId===event.id))?.peerRequests.find(row=>row.eventId===event.id)
       if(addPeer){
         const original=event.taskEvent.request
         added=true
         return call('resident_task_plan',{operationId:'same-role-browser-check',peerRequestEventId:event.id,sourceId:original.sourceId,messageVersion:original.messageVersion,dependencies:[],
           tasks:[{taskId:'browser-review',title:'Verify the UI',objective:'Verify the UI independently',requirements:[],handoff:'Check only the browser flow.',workRole:'verification',reportsFinal:false}]})
       }
       // Late decision: wait for the initial execution owner to drain after parking.
       if(!beforePark)await eventually(async()=>{const work=await h.query('task.get',{taskId:'requesting-dev'});return work?.drained&&work.runSequence===1},'requester parked before Router decision')
       const plan=settle(input)
       plan.args.peerRequestDecisions=[{eventId:event.id,kind:reuse?'reuse':'decline',reason:'Decision for browser verification',...reuse?{peerTaskId:'existing-review'}:{}}]
       return plan
     }
     return settle(input)
   }
   const work=taskInput(body)
   if(work?.task.taskId==='existing-review'){await release.promise;return decision('API verified')}
   if(work?.task.taskId==='browser-review')return decision('Browser verified')
   if(work?.task.taskId!=='requesting-dev')return {text:'Idle'}
   if(work.peerMessages?.some(message=>message.senderTaskId==='browser-review'))return decision('An independent UI reviewer was assigned')
   if(work.peerRequestDecisions?.length){
     delivered=work.peerRequestDecisions
     return decision('Router decision received')
   }
   if(last==='task_peer_request'){
     queued=receipt(body)
     if(beforePark)await allowPark.promise
     return queued?.receiptId?call('task_peer_wait',{receiptId:queued.receiptId}):decision('Second reviewer request failed')
   }
   return call('task_peer_request',{role:'verification',requestId:'same-role-browser-request',text:'The existing reviewer is checking the API; I need an independent browser check.'})
 },{config:{globalRouter:true,maxConcurrentTasks:3}})
 const source=channelMessage(`same-role-peer-${addPeer}`)
 try{
   await h.receive(source)
   const conversationId=h.host.ctx.channels.identity(source).sessionId
   await eventually(async()=>request&&(await h.query('router.batch-events',{conversationId,eventIds:[request.id]}))[0]?.state==='consumed','Router settled same-role request')
   if(beforePark)allowPark.resolve()
   if(!addPeer)await eventually(()=>delivered?.length===1,'original requester received durable Router decision')
   const existing=await h.query('task.get',{taskId:'existing-review'})
   assert.equal(existing.status,'active')
   assert.ok(queued?.receiptId)
   assert.equal(peerSnapshot?.requestingTaskId,'requesting-dev')
   assert.deepEqual(peerSnapshot?.sameRolePeers.map(peer=>[peer.taskId,peer.role]),[['existing-review','verification']])
   const review=await h.query('task.get',{taskId:'browser-review'})
   if(addPeer){
     assert.ok(added&&review)
     assert.equal(review.metadata.work.id,existing.metadata.work.id)
     assert.equal(review.metadata.work.role,'verification')
   }else{
     assert.equal(review,null)
     assert.deepEqual(delivered,[{requestId:'same-role-browser-request',eventId:request.id,kind:reuse?'reuse':'decline',
       reason:'Decision for browser verification',...reuse?{peerTaskId:'existing-review'}:{}}])
     const wakes=(await h.query('wake.list',{taskId:'requesting-dev'})).filter(wake=>wake.kind==='task.peer.decision')
     assert.equal(wakes.length,1)
   }
 }finally{release.resolve();allowPark.resolve()}
})

test('a failed admitted batch does not block later sources in the same or another channel',{timeout:nativeTestTimeout(40000)},async t=>{
 const h=await residentRouterHost(t,body=>{
   const input=requestEnvelope(body,'Router 请求：')
   if(!input||lastCall(body)==='resident_router_settle')return {text:'Done'}
   if(input.events.some(row=>row.source?.text==='STOP WITHOUT SETTLE'))return {text:'Intentionally no settlement'}
   return settle(input)
 },{config:{globalRouter:true},channelIds:['resident-fixture','another']})
 const a=channelMessage('bad',{text:'STOP WITHOUT SETTLE'})
 await h.receive(a);await h.service.whenIdle()
 const scope=h.host.ctx.channels.identity(a).sessionId
 const [held]=await h.query('router.inbox',{conversationId:scope})
 assert.equal(held.sharedHold.code,'ROUTER_ADMITTED_BATCH_REVIEW_REQUIRED')
 await h.restart()
 await Promise.all([h.receive({...a,text:'fresh after failure',messageId:'new'}),h.receive(channelMessage('other',{channelId:'another'}))])
 await h.service.whenIdle()
 const remaining=await h.query('router.inbox',{conversationId:scope})
 assert.deepEqual(remaining.map(event=>event.id),[held.id])
 assert.equal(await h.query('router.inbox-count',{conversationId:scope,deliverable:true}),0)
})

test('cutover leaves admitted legacy inputs as evidence while new work uses the global Router',{timeout:nativeTestTimeout(36000)},async t=>{
 const h=await residentRouterHost(t,body=>{
   const input=requestEnvelope(body,'Router 请求：')
   if(!input||lastCall(body)==='resident_router_settle')return {text:'Done'}
   if(input.events.some(event=>event.source?.text==='legacy unfinished'))return {text:'Leave old input open'}
   return settle(input)
 })
 const old=channelMessage('legacy-pending',{text:'legacy unfinished'})
 await h.receive(old).catch(()=>{})
 // The legacy driver's explicit failure is expected and is not replayed by the new owner.
 await h.service.whenIdle().catch(()=>{})
 const id=h.host.ctx.channels.identity(old).sessionId
 const legacy=(await h.query('router.get',{conversationId:id})).activeSessionId
 await h.restart({restoreIdleRouters:true},{globalRouter:true})
 await h.receive({...old,text:'after cutover',messageId:'new-scope'})
 await h.service.whenIdle()
 const row=await h.query('router.get',{conversationId:id})
 assert.equal(row.sharedSessionId,GLOBAL_ROUTER_SESSION)
 assert.notEqual(row.sharedSessionId,legacy)
 assert.equal(await h.host.ctx.sessionPersistence.stat(legacy).then(Boolean),true)
 assert.equal(h.host.ctx.agents.get(legacy),undefined)
 const [held]=await h.query('router.inbox',{conversationId:id})
 assert.equal(held.sharedHold.code,'ROUTER_LEGACY_BATCH_REVIEW_REQUIRED')
 assert.equal((await h.query('router.inbox',{conversationId:id,deliverable:true})).length,0)
})

test('cutover reviews old per-channel inputs using the previous owner journal',{timeout:nativeTestTimeout(45000)},async t=>{
 let phase='legacy',review
 const h=await residentRouterHost(t,body=>{
   const texts=requestText(body).join('\n')
   const held=texts.lastIndexOf('Router 挂起来源复查：')>texts.lastIndexOf('Router 请求：')&&requestEnvelope(body,'Router 挂起来源复查：')
   if(held){
     review=held
     return lastCall(body)==='resident_review_held_source'?{text:'Reviewed'}:call('resident_review_held_source',{eventId:held.eventId,decision:held.noEffect?'continue':'defer'})
   }
   const input=requestEnvelope(body,'Router 请求：')
   if(!input||lastCall(body)==='resident_router_settle')return {text:'Settled'}
   if(phase==='legacy')return {text:'Legacy input, no tool ran'}
   return settle(input)
 })
 const a=channelMessage('migrate-recovery')
 await h.receive(a);await h.service.whenIdle().catch(()=>{})
 const id=h.host.ctx.channels.identity(a).sessionId
 const [held]=await h.query('router.inbox',{conversationId:id})
 assert.ok(held)
 phase='global'
 await h.restart({restoreIdleRouters:true},{globalRouter:true})
 await h.service.whenIdle()
 assert.equal(review?.eventId,held.id)
 assert.equal(review?.noEffect,true)
 assert.equal((await h.query('router.batch-events',{conversationId:id,eventIds:[held.id]}))[0].state,'consumed')
})

test('a cancelled router delivery gets a fresh identity without changing the business batch',()=>{
 const packet={id:'router-input:fixed',source:{eventIds:['original-source']},content:['original text']}
 const cancelled=new Set([packet.id])
 const once=freshRouterPacket(packet,id=>cancelled.has(id)?'cancelled':'pending')
 assert.notEqual(once.id,packet.id)
 assert.deepEqual({...once,id:packet.id},packet)
 assert.equal(freshRouterPacket(packet,id=>cancelled.has(id)?'cancelled':'admitted').id,once.id)
 cancelled.add(once.id)
 assert.notEqual(freshRouterPacket(packet,id=>cancelled.has(id)?'cancelled':undefined).id,once.id)
})

test('the Router can deliver the original event after its first native packet is cancelled',{timeout:nativeTestTimeout(45000)},async t=>{
 let injected=false,handled=0,originalId
 const text='retry the same durable source'
 const h=await residentRouterHost(t,body=>{
   const input=requestEnvelope(body,'Router 请求：')
   if(!input||lastCall(body)==='resident_router_settle')return {text:'Settled'}
   if(input.events.some(event=>event.source?.text===text))handled++
   return settle(input)
 },{config:{globalRouter:true}})
 h.host.ctx.on('agent/created',({agent})=>{
   if(agent.id!==GLOBAL_ROUTER_SESSION)return
   const original=agent.piSession.sendCustomMessage.bind(agent.piSession)
   agent.piSession.sendCustomMessage=async(message,options)=>{
     if(!injected&&JSON.stringify(message.content).includes(text)){
       originalId=message.details.packetId
       injected=true
       throw Object.assign(new Error('Synthetic failure before admission'),{code:'TEST_PI_BEFORE_ADMISSION'})
     }
     return original(message,options)
   }
 })
 const msg=channelMessage('retry-cancelled',{text})
 await h.receive(msg);await h.service.whenIdle().catch(()=>{})
 const id=h.host.ctx.channels.identity(msg).sessionId
 assert.ok(injected)
 const [earlier]=await h.query('router.inbox',{conversationId:id})
 assert.ok(earlier)
 assert.equal(handled,0)
 await h.restart({restoreIdleRouters:true})
 await h.service.whenIdle()
 const [event]=await h.query('router.batch-events',{conversationId:id,eventIds:[earlier.id]})
 assert.equal(handled,1)
 assert.equal(event.state,'consumed')
 const native=await h.host.ctx.sessionPersistence.readNative(GLOBAL_ROUTER_SESSION,{requireComplete:true})
 assert.ok(native.audit.some(item=>item.kind==='cancelled'&&item.payload.id===originalId))
 assert.ok(native.entries.some(entry=>entry.details?.source?.eventIds?.includes(earlier.id)&&entry.details.packetId!==originalId))
})

test('the shared Router can recover a no-effect message after a different channel advances Pi',{timeout:nativeTestTimeout(45000)},async t=>{
 let calls=0,reviewed,other=false,heldId
 const h=await residentRouterHost(t,body=>{
   const texts=requestText(body).join('\n')
   const review=texts.lastIndexOf('Router 挂起来源复查：')>texts.lastIndexOf('Router 请求：')&&requestEnvelope(body,'Router 挂起来源复查：')
   if(review){
     reviewed={other,eventId:review.eventId,noEffect:review.noEffect}
     if(lastCall(body)==='resident_review_held_source')return {text:'Reviewed'}
     return call('resident_review_held_source',{eventId:review.eventId,decision:review.noEffect?'continue':'defer'})
   }
   const input=requestEnvelope(body,'Router 请求：')
   if(!input||lastCall(body)==='resident_router_settle')return {text:'Settled'}
   const recoveringSource=input.events.find(event=>event.source?.text==='needs recovery')?.source
   if(recoveringSource){
     if(calls===0&&lastCall(body)==='resident_router_reply'){
       assert.match(JSON.stringify(body.messages.filter(row=>row.role==='tool')),/GROUP_REPLY_INTERNAL_DETAILS/)
       calls++;return {text:'Stop after the reply was refused before sending'}
     }
     if(calls===0&&lastCall(body)==='tool_search')return call('resident_router_reply',{operationId:'no-effect-rejected',sourceId:recoveringSource.sourceId,messageVersion:recoveringSource.version,text:'Internal marker: '+recoveringSource.sourceId})
     if(calls===0)return call('tool_search',{query:'resident_task_query',limit:1})
     if(lastCall(body)!=='resident_router_reply'){
       calls++;return call('resident_router_reply',{operationId:'no-effect-recovered',sourceId:recoveringSource.sourceId,messageVersion:recoveringSource.version,replyPurpose:'direct-answer',text:'The original request is now answered.'})
     }
   }
   if(input.events.some(event=>event.source?.text==='fresh second channel'))other=true
   return settle(input)
 },{config:{globalRouter:true},channelIds:['resident-fixture','another']})
 const a=channelMessage('recover-me',{text:'needs recovery'})
 await h.receive(a);await h.service.whenIdle()
 const id=h.host.ctx.channels.identity(a).sessionId
 const [held]=await h.query('router.inbox',{conversationId:id})
 heldId=held.id
 assert.ok(held.sharedHold)
 await h.receive(channelMessage('move-checkpoint',{channelId:'another',text:'fresh second channel'}));await h.service.whenIdle()
 assert.equal(other,true)
 assert.deepEqual(reviewed,{other:true,eventId:heldId,noEffect:true})
 assert.equal(calls,2)
 assert.equal(await h.query('router.inbox-count',{conversationId:id}),0)
 const [recovered]=await h.query('router.batch-events',{conversationId:id,eventIds:[heldId]})
 assert.equal(recovered.state,'consumed')
 assert.deepEqual(recovered.reviewedPacketIds,[held.sharedHold.packetId])
 assert.deepEqual(h.sent.map(reply=>reply.text),['The original request is now answered.'])
})

test('operator may explicitly resume the exact committed global checkpoint, not replay another batch',{timeout:nativeTestTimeout(35000)},async t=>{
 let resume=false
 const h=await residentRouterHost(t,body=>{
   const input=requestEnvelope(body,'Router 请求：')
   if(!input||lastCall(body)==='resident_router_settle')return {text:'Done'}
   if(!resume)return {text:'Intentionally stop without settlement'}
   assert.match(requestText(body).join('\n'),/继续处理未完成的事项/)
   return settle(input)
 },{config:{globalRouter:true}})
 const msg=channelMessage('operator-resume',{text:'Fixture checkpoint'})
 await h.receive(msg);await h.service.whenIdle()
 const conversationId=h.host.ctx.channels.identity(msg).sessionId
 const value=await h.service.inspectRouterBatch({conversationId})
 assert.equal(value.proposal.sessionId,GLOBAL_ROUTER_SESSION)
 await h.service.checkRouterBatch(value.proposal)
 resume=true
 const restarted=await h.service.resumeRouterBatch(value.proposal)
 assert.equal(restarted.settled,true)
 assert.equal(await h.query('router.inbox-count',{conversationId}),0)
})

test('only delivered standalone work is excluded from historical review; daily curation still reads the original completion',{timeout:nativeTestTimeout(45000)},async t=>{
 const events=[],reviewed=[]
 let taskId,completionCommandId,marked=false
 const h=await residentRouterHost(t,body=>{
  if(requestText(body).join('\n').includes('NIGHT_ROUTER_SELF_CHECK_REVIEW'))
   return {text:'{"summary":"The completed fixture meets the objective.","limitations":[]}'}
  const input=requestEnvelope(body,'Router 请求：'),last=lastCall(body)
  if(input){
   if(last==='resident_router_settle')return {text:'Settled'}
   const row=input.events.find(event=>event.selfCheck?.historicalReview)
   if(row?.kind==='router.self-check'&&!last){
    events.push(row)
    return call('resident_self_check_tasks',{eventId:row.id})
   }
   if(row&&last==='resident_self_check_tasks'&&!marked){
    marked=true
    return call('resident_task_delivered',{eventId:row.id,taskId,completionCommandId})
   }
   return settle(input)
  }
  return taskInput(body)?decision('Standalone task complete'):{text:'Idle'}
 },{config:{globalRouter:true}})
 ;({taskId}=await h.service.createTask({requestId:'audit-standalone-fixture',objective:'Check a channel-independent task'}))
 await h.service.whenIdle()
 const task=await h.query('task.get',{taskId})
 const end=Date.parse(task.completion.at)
 completionCommandId=task.completion.commandId
 await h.service.routerSelfCheck(Date.now())
 await h.service.routerSelfCheck((await h.query('router.self-check.clock')).nextAt)
 await h.service.whenIdle()
 assert.equal(await h.query('router.inbox-count',{conversationId:STANDALONE_SELF_CHECK_SCOPE}),0,
  'the routine tick does not pick up a standalone completion with no follow-up')
 const scope={taskIds:[taskId]}
 const before=await h.service.historicalRouterReview({action:'check',...scope})
 assert.deepEqual(before.counts,{pending:1})
 await h.service.historicalRouterReview({action:'start',digest:before.digest,...scope})
 await eventually(async()=>Boolean((await h.query('task.get',{taskId})).completion.goalDeliveredAt),
  'standalone historical review records the verified result')
 await h.service.whenIdle()
 assert.ok(events.some(event=>event.selfCheck.taskIds.includes(taskId)))
 const after=await h.service.historicalRouterReview({action:'check',...scope})
 assert.deepEqual(after.counts,{'already-delivered':1})
 const reflection=h.host.ctx.reflection
 reflection.review=async(source,event)=>{assert.equal(await source.validate(),true);reviewed.push(event);return true}
 const cutoff=Date.now(),opt={day:new Date(cutoff).toISOString().slice(0,10),timezone:'UTC',cutoff,after:end-1,firstReviewDay:'2026-01-01'}
 assert.deepEqual(await h.service.listDailyCompletions({...opt,after:end}),[])
 assert.deepEqual(await h.service.listDailyCompletions({...opt,day:'2099-01-01'}),[])
 await h.service.reviewDailyTasks(await h.service.listDailyCompletions(opt))
 assert.deepEqual(reviewed.map(row=>row.commandId),[task.completion.commandId])
 assert.equal((await h.query('task.get',{taskId})).groupId??null,null)
 assert.deepEqual(h.sent,[])
})

test('the authenticated historical review applies each decision once, without sending old messages',{timeout:nativeTestTimeout(60000)},async t=>{
 const ids={},taskIds=[],outcomes=new Map(),workRuns=new Map()
 let lookupCount=0,attemptedSend=false,planAttempts=0,callbackPlans=0
 const h=await residentRouterHost(t,async body=>{
  if(requestText(body).join('\n').includes('NIGHT_ROUTER_SELF_CHECK_REVIEW')){
   lookupCount++
   return {text:'{"summary":"One concrete acceptance step is still needed.","limitations":[]}'}
  }
  const input=requestEnvelope(body,'Router 请求：'),last=lastCall(body)
  if(input){
   if(last==='resident_router_settle')return {text:'Settled'}
   const event=input.events.find(row=>row.selfCheck?.historicalReview)
   if(!event)return settle(input)
   assert.equal(event.selfCheck.historicalReview,true,'private review manifest does not enter model history')
   assert.equal(event.suppressChannelOutcome,true)
   const args={eventId:event.id}
   if(event.kind==='router.self-check.completed'){
    if(last==='resident_task_action')return settle(input)
    if(callbackPlans<4){
      callbackPlans++
      const task=await h.query('task.get',{taskId:ids.wait})
      return call('resident_progress_follow_up',{operationId:'historical-callback-plan-'+Math.min(callbackPlans,3),selfCheckEventId:event.id,
        taskId:callbackPlans===1?ids.deliver:ids.wait,taskVersion:[task.requirementRevision,task.controlRevision,task.contextRevision??0],
        nextStep:{action:'Check acceptance record',owner:'Router',expectedAt:callbackPlans===2?'2000-01-01T00:00:00Z':'2099-01-01T00:00:00Z',estimated:true,waitKind:'scheduled'}})
    }
    const {requirementRevision,controlRevision}=await h.query('task.get',{taskId:ids.reopen})
    return call('resident_task_action',{...{taskId:ids.reopen,kind:'reopen',sameGoal:true,selfCheckEventId:event.id},
     expectedRequirementRevision:requirementRevision,expectedControlRevision:controlRevision,operationId:'continue-original',continuation:'Run the remaining acceptance step.'})
   }
   if(!last&&!attemptedSend){
    attemptedSend=true
    return call('resident_router_reply',{operationId:'never-send',sourceId:'old-source',messageVersion:1,text:'Do not send this historical reply.'})
   }
   if(!last||last==='resident_router_reply')return call('resident_self_check_tasks',args)
   if(last==='resident_self_check_tasks'){
    const task=await h.query('task.get',{taskId:ids.deliver})
    return call('resident_task_delivered',{...args,taskId:ids.deliver,completionCommandId:task.completion.commandId})
   }
   if(last==='resident_task_delivered'){
    const task=await h.query('task.get',{taskId:ids.close})
    return call('resident_task_close',{...args,taskId:ids.close,taskVersion:[task.requirementRevision,task.controlRevision,task.contextRevision??0],reason:'The original work is no longer pursued.'})
   }
   if(last==='resident_task_close'||last==='resident_progress_follow_up'&&planAttempts<2){
    const task=await h.query('task.get',{taskId:ids.wait})
    planAttempts++
    return call('resident_progress_follow_up',{operationId:'historical-plan-'+planAttempts,selfCheckEventId:event.id,
      taskId:planAttempts===1?'outside-historical-selection':ids.wait,
      taskVersion:[task.requirementRevision+(planAttempts===2?1:0),task.controlRevision,task.contextRevision??0],
      nextStep:{action:'Check acceptance record',owner:'Router',expectedAt:'2099-01-01T00:00:00Z',estimated:true,waitKind:'scheduled'}})
   }
   if(last==='resident_progress_follow_up')return call('resident_self_check_review',{...args,taskIds:[ids.wait,ids.reopen]})
   return settle(input)
  }
  const work=taskInput(body)
  if(!work)return {text:'Idle'}
  if(last)return {text:'Done'}
  workRuns.set(work.task.taskId,(workRuns.get(work.task.taskId)??0)+1)
  return decision('Fixture result for '+work.task.taskId)
 },{config:{globalRouter:true}})
 for(const action of ['deliver','close','wait','reopen']){
  const {taskId}=await h.service.createTask({requestId:'historical-'+action,objective:'Historical '+action})
  ids[action]=taskId;taskIds.push(taskId)
 }
 await h.service.whenIdle()
 const old=await h.query('task.get',{taskId:ids.reopen}),clock=await h.query('router.self-check.clock')
 assert.ok(old.completion)
 const paths=h.host.ctx.runtimePaths,auth=await createRouterOperatorAuth(paths)
 const http=createRouterOperatorHttp({auth,getTasks:()=>h.service}),server=createServer((req,res)=>void http(req,res).catch(error=>res.destroy(error)))
 await new Promise((resolve,reject)=>server.listen(0,'127.0.0.1',resolve).once('error',reject))
 t.after(()=>new Promise(resolve=>server.close(resolve)))
 const configFile=join(paths.temp,'historical-router-config.json')
 await writeFile(configFile,JSON.stringify({...h.config,resident:{host:'127.0.0.1',port:server.address().port}}))
 const cli=async(...flags)=>JSON.parse((await promisify(execFile)(process.execPath,[
  fileURLToPath(new URL('../bin/night-bot-router.js',import.meta.url)),configFile,'historical-review',...flags],{timeout:10000})).stdout)
 const before=await cli('--check')
 assert.equal(before.total,4)
 assert.deepEqual(before.counts,{pending:4})
 assert.equal(await h.query('router.inbox-count',{conversationId:STANDALONE_SELF_CHECK_SCOPE}),0)
 const unauthorized=await fetch(`http://127.0.0.1:${server.address().port}/operator/router`,{
  method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({command:'historical-review',action:'start',digest:before.digest})})
 assert.equal(unauthorized.status,403);await unauthorized.arrayBuffer()
 const read=async taskId=>cli('status','--digest',before.digest,...taskId?['--task',taskId]:[])
 const started=await cli('start','--digest',before.digest)
 assert.equal(started.total,4)
 const status=await eventually(async()=>{const result=await read();return result.state==='processed'&&result},'historical review durable dispositions')
 await h.service.whenIdle()
 for(const taskId of taskIds)outcomes.set(taskId,(await read(taskId)).task.state)
 assert.deepEqual([...outcomes.values()],['marked-delivered','closed','waiting','reopened'])
 const plans=h.results.filter(row=>row.name==='resident_progress_follow_up')
 assert.equal(plans.length,6)
 assert.match(JSON.stringify(plans[0].result),/ROUTER_HISTORICAL_REVIEW_SCOPE/)
 assert.match(JSON.stringify(plans[1].result),/ROUTER_PROGRESS_TASK_STALE/)
 assert.match(JSON.stringify(plans[2].result),/ROUTER_HISTORICAL_REVIEW_SCOPE/)
 assert.match(JSON.stringify(plans[3].result),/ROUTER_HISTORICAL_REVIEW_FUTURE_TIME_REQUIRED/)
 assert.match(JSON.stringify(plans[4].result),/"historicalDisposition":"waiting"/);assert.ok(!plans[4].result.isError)
 assert.equal(plans[5].result.isError,false)
 assert.deepEqual(plans[5].result.value,plans[4].result.value,'a retry reads the same completed operation receipt')
 const timing=await h.query('router.external-progress.timing',{conversationId:STANDALONE_SELF_CHECK_SCOPE,taskId:ids.wait})
 assert.equal(timing.nextStep.action,'Check acceptance record')
 assert.equal(timing.nextStep.owner,'Router')
 assert.equal(timing.nextStep.waitKind,'scheduled')
 assert.equal(timing.nextStep.expectedAt,'2099-01-01T00:00:00.000Z')
 assert.ok((await h.query('task.get',{taskId:ids.deliver})).completion.goalDeliveredAt)
 assert.equal((await h.query('task.get',{taskId:ids.close})).status,'closed')
 const resumed=await h.query('task.get',{taskId:ids.reopen})
 assert.equal(resumed.sessionId,old.sessionId)
 assert.ok(resumed.leaseEpoch>old.leaseEpoch)
 assert.equal(resumed.status,'completed')
 assert.deepEqual(await h.query('router.self-check.clock'),clock)
 assert.equal(h.sent.length,0)
 assert.ok(h.results.some(row=>row.name==='resident_router_reply'&&JSON.stringify(row.result).includes('ROUTER_HISTORICAL_REVIEW_SCOPE')))
 await h.restart();await h.service.whenIdle()
 assert.deepEqual(await cli('start','--digest',before.digest),status)
 assert.equal(lookupCount,1)
 assert.equal(workRuns.get(ids.reopen),2)
})

for(const shouldResume of [true,false])test('Host reports a standalone mismatch and Router '+(shouldResume?'can resume it':'can leave it stopped'),{timeout:nativeTestTimeout(40000)},async t=>{
 let turns=0,seen=0,originalSession
 const h=await residentRouterHost(t,async body=>{
   const router=requestEnvelope(body,'Router 请求：'),last=lastCall(body)
   if(router){
     if(last==='resident_router_settle')return {text:'Settled'}
     const incident=router.events.find(e=>e.kind==='task.inspection')
     if(incident&&!last){
       seen++
       assert.equal(incident.taskEvent.reason,'execution-failed')
       const current=await h.query('task.get',{taskId:incident.taskId})
       assert.ok(current.inspection.pending)
       if(shouldResume)return call('resident_task_action',{operationId:'continue-inspected-standalone',kind:'resume',taskId:current.taskId,expectedRequirementRevision:current.requirementRevision,expectedControlRevision:current.controlRevision})
     }
     return settle(router)
   }
   const input=taskInput(body)
   if(!input)return {text:'Idle'}
   originalSession??=input.task.sessionId
   assert.equal(input.task.sessionId,originalSession)
   if(++turns===1)return {error:'Synthetic standalone task model failure'}
   return decision('Original standalone task resumed by Router')
 },{config:{globalRouter:true}})
 const created=await h.service.createTask({requestId:'standalone-host-inspection',objective:'Verify the existing task'})
 await import('./fixtures/resident-router-host.js').then(x=>x.eventually(()=>seen===1,'inspection routed without waiting for the periodic wake'))
 await h.service.whenIdle()
 const task=await h.query('task.get',{taskId:created.taskId})
 assert.equal(task.status,shouldResume?'completed':'active')
 assert.equal(task.inspection.pending,!shouldResume)
 assert.equal(turns,shouldResume?2:1)
 assert.equal(task.groupId??null,null)
 assert.deepEqual(h.sent,[])
})

test('the minute reminder clock stays silent when there are no tasks',{timeout:nativeTestTimeout(30000)},async t=>{
 let seen=0
 const h=await residentRouterHost(t,body=>{
   const router=requestEnvelope(body,'Router 请求：'),last=lastCall(body)
   if(!router||last==='resident_router_settle')return {text:'Settled'}
   const check=router.events.find(e=>e.kind==='router.self-check')
   if(check){seen++;assert.deepEqual(check.selfCheck.taskIds,[])}
   return settle(router)
 },{config:{globalRouter:true}})
 await h.service.routerSelfCheck(Date.now())
 const clock=await h.query('router.self-check.clock')
 await h.service.routerSelfCheck(clock.nextAt-1)
 assert.equal(seen,0)
 await h.service.routerSelfCheck(clock.nextAt)
 await h.service.whenIdle()
 assert.equal(seen,0)
 assert.deepEqual(h.sent,[])
})

test('Host wakes Router on a stored follow-up at the next minute tick',{timeout:nativeTestTimeout(40000)},async t=>{
 let expected,arrived,planned=false
 const h=await residentRouterHost(t,body=>{
  if(taskInput(body))return call('task_result',{decision:{action:'blocked',summary:'Waiting for the requested reply',evidence:[],limitations:[]}})
  const input=requestEnvelope(body,'Router 请求：')
  if(!input||lastCall(body)==='resident_router_settle')return {text:'Settled'}
  const source=input.events.find(row=>row.source)
  if(source&&!planned){
   planned=true
   expected=new Date(Date.now()+4500).toISOString()
   return call('resident_task_plan',{operationId:'timed-plan',sourceId:source.sourceId,messageVersion:1,dependencies:[],tasks:[{
    taskId:'timed-ordinary-follow-up',title:'Follow up with reviewer',objective:'Find reviewer reply',requirements:[],
    handoff:'Record findings without sending externally.',nextStep:{action:'Check reviewer reply',owner:'Router',expectedAt:expected,estimated:true,waitKind:'reply'}
   }]})
  }
  const check=input.events.find(event=>event.kind==='router.self-check'&&event.selfCheck.taskIds.includes('timed-ordinary-follow-up'))
  if(check&&!arrived)arrived={at:Date.now(),slot:check.selfCheck.plannedAt}
  return settle(input)
 },{config:{globalRouter:true}})
 await h.receive(channelMessage('timed-wake-request'))
 await h.service.whenIdle()
 const {nextAt}=await h.query('router.self-check.clock')
 await h.service.routerSelfCheck(Math.max(nextAt,Date.parse(expected)))
 await h.service.whenIdle()
 const wake=await eventually(()=>arrived,'due follow-up scheduled by the minute tick')
 assert.equal(wake.slot,expected)
 assert.ok(Date.parse(wake.slot)<=Math.max(nextAt,Date.parse(expected)))
 await h.service.whenIdle()
 assert.deepEqual(h.sent,[])
})

for(const queryFirst of [false,true])test('new channel traffic preempts self-check inference '+(queryFirst?'after a read-only tool':'before tools')+' and the check resumes',{timeout:nativeTestTimeout(40000)},async t=>{
 const entered=Promise.withResolvers(),release=Promise.withResolvers()
 t.after(()=>release.resolve())
 let checks=0,originalCheck,notified=false
 const h=await residentRouterHost(t,async body=>{
   const input=requestEnvelope(body,'Router 请求：'),last=lastCall(body)
   if(!input||last==='resident_router_settle')return {text:'Done'}
   const check=input.events.find(event=>event.kind==='router.self-check')
   if(check){
     if(queryFirst&&last!=='communication_guidance_read')return call('communication_guidance_read',{})
     if(++checks===1){originalCheck=check.id;entered.resolve();await release.promise}
     return settle(input)
   }
   const event=input.events.find(event=>event.source?.text==='Reply immediately')
   if(!event)return settle(input)
   if(last==='resident_router_reply'){notified=true;return settle(input)}
   return call('resident_router_reply',{operationId:'foreground-reply',sourceId:event.sourceId,messageVersion:event.messageVersion,text:'Foreground reply.'})
 },{config:{globalRouter:true,asyncOutcomeAssessment:true}})
 await h.service.routerSelfCheck(Date.now())
 await h.service.routerSelfCheck((await h.query('router.self-check.clock')).nextAt)
 await entered.promise
 if(queryFirst)assert.ok(h.results.some(row=>row.name==='communication_guidance_read'&&!row.result.isError))
 await h.receive(channelMessage('foreground-preempts',{text:'Reply immediately'}))
 await eventually(()=>h.sent.some(row=>row.text==='Foreground reply.'),'foreground reply while the original check is still stalled')
 release.resolve()
 await h.service.whenIdle()
 assert.equal(notified,true)
 assert.equal(checks,2)
 const native=await h.host.ctx.sessionPersistence.readNative(GLOBAL_ROUTER_SESSION,{requireComplete:true})
 const checksInJournal=native.entries.filter(entry=>entry.customType==='night.business-input'&&entry.details?.source?.eventIds?.includes(originalCheck))
 assert.equal(checksInJournal.length,2)
 assert.notEqual(checksInJournal[0].details.packetId,checksInJournal[1].details.packetId)
 assert.equal(h.sent.length,1)
})

test('foreground replies preempt self-check inference resumed after a restart',{timeout:nativeTestTimeout(40000)},async t=>{
 const started=Promise.withResolvers(),ended=Promise.withResolvers(),resumed=Promise.withResolvers(),release=Promise.withResolvers()
 t.after(()=>{ended.resolve();release.resolve()})
 let restarting=false,seenFirstResume=false
 const h=await residentRouterHost(t,async body=>{
   const input=requestEnvelope(body,'Router 请求：'),last=lastCall(body)
   if(!input||last==='resident_router_settle')return {text:'Done'}
   if(input.events.some(row=>row.kind==='router.self-check')){
     if(!restarting){started.resolve();await ended.promise;return {text:'closed'}}
     if(!seenFirstResume&&requestText(body).join(' ').includes('继续处理未完成的事项')){
       seenFirstResume=true;resumed.resolve();await release.promise
     }
     return settle(input)
   }
   const event=input.events.find(row=>row.source?.text==='Cold foreground')
   if(event&&last!=='resident_router_reply')return call('resident_router_reply',{operationId:'cold-foreground-reply',sourceId:event.sourceId,messageVersion:event.messageVersion,text:'Cold foreground replied.'})
   return settle(input)
 },{config:{globalRouter:true,asyncOutcomeAssessment:true}})
 await h.service.routerSelfCheck(Date.now())
 await h.service.routerSelfCheck((await h.query('router.self-check.clock')).nextAt)
 await started.promise
 const agent=h.host.ctx.agents.get(GLOBAL_ROUTER_SESSION),down=h.close()
 try{await eventually(()=>agent.lifecycle.signal.aborted,'shutdown interrupts the admitted self-check')}
 finally{restarting=true;ended.resolve();await down}
 const boot=h.restart()
 try{
   await resumed.promise
   await h.receive(channelMessage('cold-front',{text:'Cold foreground'}))
   await eventually(()=>h.sent.some(row=>row.text==='Cold foreground replied.'),'foreground replies before resumed inference returns')
 }finally{release.resolve();await boot}
 await h.service.whenIdle()
 assert.deepEqual(h.sent.map(row=>row.text),['Cold foreground replied.'])
})

for(const rateLimited of [false,true])test(rateLimited?'a self-check transport rate limit does not pause another channel':'one retryable self-check reply does not pause normal replies on the same channel',{timeout:nativeTestTimeout(30000)},async t=>{
 const background='Fixture self-check reply.', foreground='Foreground reply.'
 const h=await residentRouterHost(t,body=>{
   const input=requestEnvelope(body,'Router 请求：'),last=lastCall(body)
   if(!input||last==='resident_router_settle')return {text:'Done'}
   if(last==='resident_router_reply')return settle(input)
   const event=input.events.find(row=>row.source)
   if(!event)return settle(input)
   return call('resident_router_reply',{operationId:event.id,sourceId:event.sourceId,messageVersion:event.messageVersion,
     text:event.source.text==='Seed background notification'?background:foreground})
 },{config:{globalRouter:true},channelIds:['resident-fixture','other-fixture'],wrapStore:store=>({...store,command(request){
   // Seed just the Host priority bit on an otherwise authentic frozen reply.
   if(request.kind==='notification.prepare'&&request.args.payload?.text===background)request.args.payload.backgroundSelfCheck=true
   return store.command(request)
 }}),send(envelope){
   if(envelope.text!==background)return {messageId:'foreground-receipt'}
   if(rateLimited)throw Object.assign(new Error('Channel is rate limited'),{code:'RATE_LIMIT_ERROR'})
   throw Object.assign(new Error('Quote check blocked before send'),{knownNotSent:true,retryable:true,exitCode:1,stderr:JSON.stringify({error:{
     category:'api',code:1,origin:'mcp_gateway',operation:'chat/get_conversation_info',reason:'topic_quote_guard_unavailable',
     retryable:true,message:'无法确认引用回复目标是否属于话题圈，已阻止发送'}})})
 },readback(envelope){return envelope.text===foreground?{messageId:'foreground-receipt',visible:true}:undefined}})
 await h.receive(channelMessage('background-retry',{text:'Seed background notification'}))
 const notice=await eventually(async()=> (await h.query('notification.list')).find(row=>row.payload.text===background&&row.state===(rateLimited?'unknown':'failed')),'self-check failure with durable retry time')
 assert.ok(Date.parse(notice.nextAttemptAt)>Date.now())
 await h.receive(channelMessage('foreground-after-background-error',{conversationId:'other-room',channelId:rateLimited?'other-fixture':'resident-fixture',text:'Reply normally'}))
 await eventually(()=>h.sent.some(row=>row.text===foreground),'foreground sends despite the other notification backoff')
 await h.service.whenIdle()
 assert.equal(h.sent.filter(row=>row.text===background).length,1)
})

for(const phase of ['send','readback'])test('a self-check '+phase+' only occupies its own transport lane',{timeout:nativeTestTimeout(30000)},async t=>{
 const background='Blocked self-check reply.',other='Other channel reply.',same='Same channel reply.'
 const entered=Promise.withResolvers(),release=Promise.withResolvers()
 const replies=new Map(),calls=[]
 t.after(()=>release.resolve())
 const h=await residentRouterHost(t,body=>{
   const input=requestEnvelope(body,'Router 请求：'),last=lastCall(body)
   if(!input||last==='resident_router_settle')return {text:'Done'}
   if(last==='resident_router_reply')return settle(input)
   const event=input.events.find(row=>row.source)
   if(!event)return settle(input)
   return call('resident_router_reply',{operationId:event.id,sourceId:event.sourceId,messageVersion:event.messageVersion,text:event.source.text})
 },{config:{globalRouter:true},channelIds:['resident-fixture','other-fixture'],wrapStore:store=>({...store,command(request){
   if(request.kind==='notification.prepare'){
     const payload=request.args.payload
     if(payload?.text===background)payload.backgroundSelfCheck=true
     replies.set(payload.text,request.args.notificationId)
   }
   return store.command(request)
 }}),async send(envelope){
   calls.push(['send',envelope.text])
   if(phase==='send'&&envelope.text===background){entered.resolve();await release.promise}
   return {messageId:envelope.deliveryKey}
 },async readback(envelope){
   calls.push(['readback',envelope.text])
   if(phase==='readback'&&envelope.text===background){entered.resolve();await release.promise}
   return {messageId:envelope.deliveryKey,visible:true}
 }})
 const notice=(text)=>replies.has(text)&&h.query('notification.get',{notificationId:replies.get(text)})
 await h.receive(channelMessage('background-'+phase,{text:background}))
 await entered.promise
 try{
   await h.receive(channelMessage('same-'+phase,{text:same,conversationId:'same-transport-different-conversation'}))
   await h.receive(channelMessage('other-'+phase,{text:other,conversationId:'other-room',channelId:'other-fixture'}))
   await eventually(async()=> (await notice(other))?.state==='delivered','other channel sends and confirms before releasing self-check')
   await eventually(async()=>['prepared','starting'].includes((await notice(same))?.state),'same channel is waiting for its lane')
   assert.equal(calls.filter(([method,text])=>method===phase&&text===same).length,0)
 }finally{release.resolve()}
 await h.service.whenIdle()
 assert.equal((await notice(same)).state,'delivered')
 assert.equal((await notice(background)).state,'delivered')
 for(const text of [background,other,same])assert.equal(calls.filter(([method,body])=>method===phase&&body===text).length,1)
})

test('slow Work attachment preparation does not keep the shared Router from later input',{timeout:nativeTestTimeout(40000)},async t=>{
 const readEntered=Promise.withResolvers(),releaseRead=Promise.withResolvers()
 let accepted=false,laterHandled=false,ran=false
 const h=await residentRouterHost(t,body=>{
   const router=requestEnvelope(body,'Router 请求：'),last=lastCall(body)
   if(router){
     if(last==='resident_router_settle')return {text:'Settled'}
     const event=router.events.find(row=>row.source?.messageId==='slow-work')
     if(event&&!accepted){
       accepted=true
       return call('resident_task_plan',{operationId:'slow-work-plan',sourceId:event.sourceId,messageVersion:event.messageVersion,
         tasks:[{taskId:'slow-work-task',title:'Read the file',objective:'Verify file',requirements:[],handoff:'Read the attached fixture file.'}],dependencies:[]})
     }
     if(router.events.some(row=>row.source?.messageId==='next-channel'))laterHandled=true
     if(event)return call('resident_router_settle',{operationId:'settle-planned',eventIds:router.events.map(row=>row.id)})
     return settle(router)
   }
   if(taskInput(body)){ran=true;return decision('File verified')}
   return {text:'Idle'}
 },{config:{globalRouter:true},channelIds:['resident-fixture','other'],readResource:async()=>{
   readEntered.resolve();await releaseRead.promise;return {text:'Only synthetic fixture bytes',complete:true}
 }})
 const first=h.receive(channelMessage('slow-work',{resourceRefs:[{type:'file',resourceId:'slow-fixture',fileName:'fixture.txt'}]}))
 void first.catch(()=>{})
 try{
   const {eventually}=await import('./fixtures/resident-router-host.js')
   await Promise.race([readEntered.promise,new Promise((_,reject)=>AbortSignal.timeout(10000).addEventListener('abort',()=>reject(Error('Work attachment read did not start')),{once:true}))])
   const latter=h.receive(channelMessage('next-channel',{channelId:'other'}));void latter.catch(()=>{})
   await eventually(()=>laterHandled,'Router handles a later channel before the file resolves')
   assert.equal(ran,false)
   releaseRead.resolve()
   await Promise.all([first,latter])
   await h.service.whenIdle()
   assert.equal((await h.query('task.get',{taskId:'slow-work-task'})).completion?.summary,'File verified')
 }finally{releaseRead.resolve()}
})

test('a Host inspection read failure does not suppress the hourly Router wake',{timeout:nativeTestTimeout(30000)},async t=>{
 let awake=false,failInspection=false
 const h=await residentRouterHost(t,body=>{
   const input=requestEnvelope(body,'Router 请求：')
   if(!input||lastCall(body)==='resident_router_settle')return {text:'Settled'}
   if(input.events.some(event=>event.kind==='router.self-check'))awake=true
   return settle(input)
 },{config:{globalRouter:true},wrapStore:store=>({...store,query:args=>{
   if(failInspection&&args.kind==='router.outcome-inspection')throw Error('Synthetic inspection failure')
   return store.query(args)
 }})})
 await h.store.command({id:'missed-inspection-follow-up',kind:'task.create',args:{
   taskId:'missed-inspection-follow-up',ownerActorId:'owner',request:'Check the ready artifact'}})
 await h.service.routerSelfCheck(Date.now()-60*60*1000-1000)
 failInspection=true
 await assert.rejects(h.service.recover(),/Synthetic inspection failure/)
 await import('./fixtures/resident-router-host.js').then(x=>x.eventually(()=>awake,'independent scheduled Router wake'))
 await h.service.whenIdle()
})

test('hourly self-check sends a missed final result to its original channel once', {timeout:nativeTestTimeout(45000)}, async t=>{
 let original,firstOutcome,catchUp,submitted=false
 const h=await residentRouterHost(t, body=>{
  const router=requestEnvelope(body,'Router 请求：'),last=lastCall(body)
  if(!router)return taskInput(body)?decision('The fixture was verified.'):{text:'Idle'}
  if(last==='resident_router_settle')return {text:'Settled'}
  const source=router.events.find(row=>row.source)
  if(source&&!original){
   original=source
   return call('resident_task_plan',{operationId:'catch-up-plan',sourceId:source.sourceId,messageVersion:source.messageVersion,dependencies:[],
    tasks:[{taskId:'catch-up-task',title:'Verify fixture',objective:'Verify fixture',requirements:[],handoff:'Verify the fixture and report the result.'}]})
  }
  if(source)return call('resident_router_settle',{operationId:'catch-up-source',eventIds:[source.id]})
  const outcome=router.events.find(row=>row.kind==='task.completed')
  if(outcome&&!firstOutcome)firstOutcome=outcome
  if(outcome&&outcome.id!==firstOutcome.id&&!submitted){
   catchUp=outcome;submitted=true
   return call('resident_router_reply',{operationId:'catch-up-reply',sourceId:original.sourceId,messageVersion:original.messageVersion,
    text:'样例验证通过。',outcomeEventId:outcome.taskEventId,replyPurpose:'task-update'})
  }
  return settle(router)
 },{config:{globalRouter:true}})
 await h.receive(channelMessage('missed-result'))
 await h.service.whenIdle()
 assert.ok(firstOutcome)
 assert.equal(h.sent.length,0)
 const now=Date.now()
 await h.service.routerSelfCheck(now)
 const clock=await h.query('router.self-check.clock')
 await h.service.routerSelfCheck(clock.nextAt)
 await h.service.whenIdle()
 assert.equal(catchUp?.taskEventId,firstOutcome.taskEventId)
 assert.equal(h.sent.length,1)
 assert.match(JSON.stringify(h.sent[0]),/样例验证通过/)
 const {replies}=await h.query('router.reply-history',{conversationId:h.host.ctx.channels.identity(channelMessage('missed-result')).sessionId,taskId:'catch-up-task'})
 assert.deepEqual(replies.map(({taskId,state,completionEventId})=>({taskId,state,completionEventId})),
  [{taskId:'catch-up-task',state:'delivered',completionEventId:firstOutcome.taskEventId}])
 await h.service.routerSelfCheck(clock.nextAt+3600000)
 await h.service.whenIdle()
 assert.equal(h.sent.length,1)
})

test('autonomous learning and stop scope are part of the live Router contract',()=>{
 const registered=new Map()
 const tools={register(spec){registered.set(spec.name,spec)},get(){},view:()=>({restrictableNames:new Set()}),restrict(){},guard(){}}
 const sections=new Map()
 registerResidentRouterTools({get:key=>({tools,systemPrompt:{section(spec){sections.set(spec.name,spec.text)},context(){}}})[key]},{
   conversationId:'room',sessionId:'router',generation:1,global:true,
 },{startSelfCheck:()=>{}})
 const guide=sections.get('resident-router-integrated-work')
 assert.match(guide,/^Router 工作路径 v1（内部导航）/)
 assert.ok(Buffer.byteLength(guide,'utf8')<=2500,'the always-on section is a short map, not a handbook')
 assert.match(guide,/渠道插件只提供认证入口和发送能力，不决定谁负责或任务是否完成/)
 assert.match(guide,/按已授权的原会话或经核实有权接收的受众发送/)
 assert.match(guide,/当前有 resident_task_review_batch 才用/)
 assert.match(guide,/Skill 是已知做法.*skills\/learned\/index\.md.*当前 Host 工具、授权和回执/)
 assert.match(guide,/给普通 Work 用 handoff 或 continuation 带短线索/)
 assert.match(guide,/仅在调用 resident_self_check_review 做只读核查时可用 methodHints/)
 const planner=registered.get('resident_task_plan').parameters.properties.tasks.items
 const action=registered.get('resident_task_action').parameters
 const review=registered.get('resident_self_check_review').parameters
 assert.equal(planner.additionalProperties,false)
 assert.equal(action.additionalProperties,false)
 assert.equal(planner.properties.methodHints,undefined)
 assert.equal(action.properties.methodHints,undefined)
 assert.equal(review.properties.methodHints.type,'array')
 assert.match(guide,/只读复核不写/)
 assert.match(sections.get('resident-router-memory'),/不把结论回复当成已经学会/)
 assert.match(sections.get('resident-router-memory'),/先答复，后做短维护/)
 assert.match(sections.get('resident-router-memory'),/无需回复、无需派任务的背景，也主动维护共享记忆/)
 assert.match(sections.get('resident-router-memory'),/正文覆盖的内容跳过，缺哪条已核实结论才补哪条/)
 assert.match(sections.get('resident-router-memory'),/Clues 只放回查入口/)
 assert.match(sections.get('resident-router-ingress'),/先用原生 write\/edit 做短更新，再结清/)
 assert.match(registered.get('resident_router_settle').description,/没有新知识或保存失败，直接结清，不回复、不建任务/)
 const continuation=sections.get('resident-router-continuation')
 assert.match(continuation,/普通续办看 continuationEvidence.*existing 是旧回执.*不是本轮新启动/)
 assert.match(continuation,/recorded 只证明这一步有接纳记录.*recordedWakeId 只证明曾登记唤醒.*taskClaimBeforeAction.*不证明本次唤醒已执行、取得进展或已交付/)
 assert.match(continuation,/同一步沿用原回执.*效果未知只查原回执，不重放/)
 assert.match(continuation,/当前证据支持与原步不同、已获准且可验证.*按当前版本登记.*改写文案或换 operationId 不是新动作/)
 assert.match(continuation,/不把同一段交接另存为一份计划.*定时自检的当前回执已核实可立即续办.*先用该有效回执.*不先改计划/)
 const policy=sections.get('resident-router-duty-boundaries')
 assert.match(policy,/即使没说“记住”/)
 assert.match(policy,/不猜接手人/)
 assert.match(policy,/旧核查、待推进计划和本会话定时安排/)
 assert.match(policy,/不动独立交付或未获授权的其他会话/)
})

test('silent Router source can choose verified shared memory without a second tool call',{timeout:nativeTestTimeout(45000)},async t=>{
 const {memoryScope}=await import('../src/memory/scope.js')
 const h=await residentRouterHost(t,body=>{
   const input=requestEnvelope(body,'Router 请求：')
   if(!input||lastCall(body)==='resident_router_settle')return {text:'Done'}
   const event=input.events.find(row=>row.source)
   if(!event)return settle(input)
   const response=settle(input),bad=event.source.text.includes('private')
   response.args.contextLearning={eventId:event.id,
     path:'memory/categories/'+(bad?'preferences/entries/private-leak.md':'experience/entries/exact-import-version.md'),
     content:'Summary: Match the dataset UUID and version separately.\n\n**Why:** They identify different aspects of the import target.\n\n**How to apply:** Check the supplied package manifest first.'}
   return response
 },{config:{globalRouter:true}})
 const scope=memoryScope({actorId:'host'})
 const good=channelMessage('quiet-learning-good',{text:'Package import note: use exact UUID and version to resolve an exchange reference.'})
 await h.receive(good);await h.service.whenIdle()
 const saved=(await h.host.ctx.memory.store.read(scope,{topic:'experience',key:'exact-import-version',includeSources:true})).entries[0]
 assert.match(saved?.text??'',/Match the dataset UUID and version separately/)
 const event=saved?.provenance?.routerMaintenance?.events?.[0]
 assert.ok(event?.sourceId)
 assert.equal(saved.provenance.routerMaintenance.events.length,1)
 const bad=channelMessage('quiet-learning-bad',{text:'This private preference is not a shared experience.'})
 await h.receive(bad);await h.service.whenIdle()
 assert.equal((await h.host.ctx.memory.store.read(scope,{topic:'preferences',key:'private-leak'})).entries.length,0)
 assert.equal(await h.query('router.inbox-count',{conversationId:h.host.ctx.channels.identity(good).sessionId}),0)
 assert.deepEqual(h.sent,[])
 assert.equal(h.results.filter(x=>x.name==='write').length,0)
})

test('a silent original outcome preserves independent cross-channel reply candidates',async()=>{
 const tools={register(){},get(){},view:()=>({restrictableNames:new Set()}),restrict(){},guard(){}}
 const binding={conversationId:'room',sessionId:'router',generation:1,global:true}
 const audience={id:'separate-request',actorId:'bob',conversationId:'other-room'}
 const event={id:'result-inbox',taskEventId:'result',taskId:'a',kind:'task.completed',trackOutcome:true,state:'pending',
   taskEvent:{id:'result',kind:'task.completed'},outcomeAssessment:{decision:{action:'silent'}}}
 let context
 registerResidentRouterTools({get:key=>({tools,systemPrompt:{section(){},context(spec){if(spec.name==='conversation-state')context=spec.officialText}}})[key]},binding,{
   outcomeAssessment:{},
   query:async(kind,args)=>{
     if(kind==='router.batch-events')return [event]
     if(kind==='router.reuse-audiences'){
       assert.equal(args.taskId,event.taskId)
       return [audience]
     }
     if(kind==='task.get')return {ownerActorId:'alice'}
     if(kind==='router.rotations')return []
     return null
   },
 })
 const packet={source:{kind:'conversation-router',conversationId:'room',generation:1,eventIds:[event.id]}}
 const actor={id:'router',piSession:{sessionManager:{getBranch:()=>[]}},admission:{current:()=>({messages:[packet]})}}
 const read=async()=>{
   const text=await context({actor})
   return {text,view:JSON.parse(text.split('\n').find(line=>line.startsWith('{')))}
 }
 const {text,view}=await read()
 assert.equal(view.taskOutcomeReplies,undefined)
 const expected=[{eventId:event.id,original:{conversationId:'room',actorId:'alice'},audiences:[audience]}]
 assert.deepEqual(view.reusableOutcomes,expected)
 for(const action of ['continue','delegate','wait','unavailable']){
   event.outcomeAssessment.decision={action}
   assert.deepEqual((await read()).view.reusableOutcomes,expected)
 }

})

test('mixed self-check receipts expose only their own review transitions',async()=>{
 const registered=new Map(),tools={register:tool=>registered.set(tool.name,tool),get:()=>null,view:()=>({restrictableNames:new Set()}),restrict(){},guard(){}}
 const binding={conversationId:'room',sessionId:'router',generation:1,global:true}
 const failed=code=>({state:'failed',selfCheckDiagnostics:{code}})
 const receipt=(id,taskIds,mode,lookupResult)=>({id,kind:'router.self-check.completed',state:'pending',selfCheck:{taskIds,mode},lookupResult})
 const oversized=failed('ROUTER_SELF_CHECK_INPUT_TOO_LARGE')
 const events=[receipt('normal',['a','b'],undefined,{state:'completed'}),receipt('split',['c','d'],undefined,oversized),
   receipt('single',['e'],undefined,oversized),receipt('summary',['e'],'summary',{state:'completed'}),
   receipt('page',['e'],'evidence-page',{state:'completed',nextCursor:'part-2'}),receipt('last',['e'],'evidence-page',{state:'completed',nextCursor:null}),
   receipt('unreadable',['e'],'evidence-page',failed('ROUTER_SELF_CHECK_EVIDENCE_UNAVAILABLE'))]
 let context
 const launches=[]
 registerResidentRouterTools({get:key=>({tools,systemPrompt:{section(){},context(spec){if(spec.name==='conversation-state')context=spec.officialText}}})[key]},binding,{
   query:async kind=>kind==='router.get'?{generation:1,phase:'active'}:kind==='router.batch-events'?events:kind==='router.rotations'?[]:null,
   startSelfCheck:async args=>{launches.push(args);return {status:'accepted'}},
 })
 const packet={source:{kind:'conversation-router',conversationId:'room',generation:1,eventIds:events.map(event=>event.id)}}
 const exec={agent:{id:'router',piSession:{sessionManager:{getBranch:()=>[]}},admission:{current:()=>({messages:[packet]})}}}
 const modelContext=await context({actor:exec.agent})
 const {reviewAvailability}=JSON.parse(modelContext.split('\n').at(-1))
 assert.deepEqual(reviewAvailability.map(({eventId,split,summary,evidencePage})=>[eventId,split,summary,evidencePage]),[
   ['normal',false,false,null],['split',true,false,null],['single',false,true,null],['summary',false,false,'first'],
   ['page',false,false,'next'],['last',false,false,null],['unreadable',false,false,'same-position-unavailable']])
 assert.match(modelContext,/不是|不代表必须再查/)
 const review=(eventId,taskIds,mode)=>registered.get('resident_self_check_review').execute({eventId,taskIds,...mode?{mode}:{}},exec)
 await assert.rejects(review('normal',['a'],'evidence-page'),/ROUTER_SELF_CHECK_RECURSION.*"evidencePage":null/)
 await assert.rejects(review('last',['e'],'evidence-page'),/ROUTER_SELF_CHECK_RECURSION/)
 await assert.rejects(review('summary',['a'],'evidence-page'),{message:'ROUTER_SELF_CHECK_SCOPE'})
 assert.equal(launches.length,0)
 await review('split',['c'])
 await review('single',['e'],'summary')
 for(const id of ['summary','page','unreadable'])await review(id,['e'],'evidence-page')
 assert.deepEqual(launches.map(({selfCheckEventId,mode})=>[selfCheckEventId,mode]),[
   ['split',undefined],['single','summary'],['summary','evidence-page'],['page','evidence-page'],['unreadable','evidence-page']])
})

test('a ledger reminder can use the ordinary arrangement tool on its original task',async()=>{
 const registered=new Map(),tools={register:tool=>registered.set(tool.name,tool),get:()=>null,view:()=>({restrictableNames:new Set()}),restrict(){},guard(){}}
 const binding={conversationId:'room',sessionId:'router',generation:1,global:true}
 const event={id:'gap',kind:'router.self-check',state:'pending',taskId:'a',selfCheck:{taskIds:['a'],taskReminder:{waitBindingGap:'unbound-prerequisite'}}}
 const origin={sourceId:'original-a',groupId:'room',version:1}
 const changes=[];let describeGap
 registerResidentRouterTools({get:key=>({tools,systemPrompt:{section(){},context(spec){if(spec.name==='conversation-state')describeGap=spec.officialText}}})[key]},binding,{
   query:async kind=>({'router.get':{generation:1,phase:'active'},'router.batch-events':[event],'router.rotations':[],'task.get':{groupId:'room',sourceRefs:[origin.sourceId]},'source.get':origin})[kind],
   applyTaskAction:async args=>{changes.push(args);return {result:{status:'arranged'}}}
 })
 const packet={source:{kind:'conversation-router',conversationId:'room',generation:1,eventIds:[event.id]}}
 const exec={agent:{id:'router',piSession:{sessionManager:{getBranch:()=>[]}},admission:{current:()=>({messages:[packet]})}}}
 const args={operationId:'bind',kind:'arrange',taskId:'a',expectedRequirementRevision:1,expectedControlRevision:1,
   expectedArrangementRevision:1,dependencies:[{prerequisiteTaskId:'b',condition:'Deployable candidate'}]}
 for(const [reason,expected] of [
  ['missing-wait-kind',/没有登记跟进类型/],['invalid-wait-kind',/不属于账本认可的三类/],
  ['missing-assistance-receipt',/没有给实际协助人的成功发送记录/],['unbound-prerequisite',/没有绑定当前版本实际在等的任务/]
 ]){
  event.selfCheck.taskReminder.waitBindingGap=reason
  const prompt=await describeGap({actor:exec.agent})
  assert.match(prompt,expected)
  assert.match(prompt,/不是到期提醒/)
  assert.match(prompt,/原执行会话实际接手/)
 }
 const run=extra=>registered.get('resident_task_action').execute({...args,...extra},exec)
 await run({})
 assert.equal(changes.length,1)
 assert.equal(changes[0].source,origin)
 assert.deepEqual(changes[0].dependencies,args.dependencies)
 await assert.rejects(run({taskId:'other'}),/ROUTER_SELF_CHECK_SCOPE/)
 event.selfCheck.taskReminder.readOnlyOperatorCheck=true
 await assert.rejects(run({}),/ROUTER_OPERATOR_FOLLOW_UP_READ_ONLY/)
 assert.equal(changes.length,1)
})

test('hourly self-check continuation uses only the receipt chosen by Router',async()=>{
 const registered=new Map(),tools={register:tool=>registered.set(tool.name,tool),get:()=>null,view:()=>({restrictableNames:new Set()}),restrict(){},guard(){}}
 const binding={conversationId:'room',sessionId:'router',generation:1,global:true}
 const events=[1,2].map(revision=>({id:'receipt-'+revision,kind:'router.self-check.completed',state:'pending',
   selfCheck:{taskIds:['a']},lookupResult:{state:'completed',snapshots:[{taskId:'a',contextRevision:revision}]}}))
 const called=[]
 registerResidentRouterTools({get:key=>({tools,systemPrompt:{section(){},context(){}}})[key]},binding,{
   query:async kind=>kind==='router.get'?{generation:1,phase:'active'}:kind==='router.batch-events'?events:kind==='router.rotations'?[]:null,
   continueStandaloneSelfCheck:async args=>{
     called.push(args.eventId)
     if(args.eventId==='receipt-1')throw Object.assign(new Error('DYNAMIC_TASK_REVISION_STALE'),{code:'DYNAMIC_TASK_REVISION_STALE'})
     return {result:{eventId:args.eventId}}
   },
 })
 const packet={source:{kind:'conversation-router',conversationId:'room',generation:1,eventIds:events.map(event=>event.id)}}
 const exec={agent:{id:'router',piSession:{sessionManager:{getBranch:()=>[]}},admission:{current:()=>({messages:[packet]})}}}
 const args={operationId:'resume-a',kind:'resume',taskId:'a',expectedRequirementRevision:1,expectedControlRevision:1}
 const run=extra=>registered.get('resident_task_action').execute({...args,...extra},exec)
 await assert.rejects(run({}),/ROUTER_SELF_CHECK_CONTINUATION_SCOPE/)
 await assert.rejects(run({selfCheckEventId:'not-admitted'}),/ROUTER_SELF_CHECK_CONTINUATION_SCOPE/)
 await assert.rejects(run({selfCheckEventId:'receipt-1'}),/DYNAMIC_TASK_REVISION_STALE/)
 await run({selfCheckEventId:'receipt-2'})
 assert.deepEqual(called,['receipt-1','receipt-2'])
})

for(const status of ['active','completed'])test('scheduled self-check continues the original '+status+' execution with verified next steps', {timeout:nativeTestTimeout(45000)}, async t=>{
 let taskId,workTurns=0,resumeAsked=false
 const sessions=new Set(),nextStep='The related Work registered the candidate. Run its offline regression while awaiting online acceptance.'
 let applied
 const h=await residentRouterHost(t, async body=>{
  const router=requestEnvelope(body,'Router 请求：'),last=lastCall(body)
  if(router){
   if(last==='resident_router_settle')return {text:'Settled'}
   const row=router.events.find(event=>event.taskId===taskId&&event.selfCheck?.taskReminder)
   if(row&&!last&&!resumeAsked){
    resumeAsked=true
    const [requirementRevision,controlRevision,contextRevision]=row.selfCheck.taskReminder.version
    return call('resident_task_action',{operationId:'single-audit-wake',kind:status==='active'?'resume':'reopen',...status==='completed'?{sameGoal:true}:{},taskId,selfCheckEventId:row.id,continuation:nextStep,
      expectedRequirementRevision:requirementRevision,expectedControlRevision:controlRevision,expectedContextRevision:contextRevision})
   }
   return settle(router)
  }
  const input=taskInput(body)
  if(!input||last==='task_result')return {text:'Idle'}
  sessions.add(input.task.sessionId)
  if(workTurns===1)applied=input.routerContinuation
  return ++workTurns===1?call('task_result',{decision:{action:'blocked',summary:'Primary fixture unavailable.',evidence:[],limitations:[]}})
   :decision('Verified alternative fixture.')
 },{config:{globalRouter:true},wrapStore(store){
  return Object.create(store,{command:{value(action){
   // Keep the first result in the historical idle representation. Current
   // ordinary Work rounds already close automatically, even when blocked.
   if(status==='active'&&action.kind==='task.complete'&&workTurns===1){
    const {binding,result}=action.args
    return store.command({id:'first-idle-result',kind:'task.wait',args:{binding,...result,resultSource:'pi-task-result'}})
   }
   return store.command(action)
  }}})
 }})
 const created=await h.service.createTask({requestId:'idle-goal-review',objective:'Verify a fixture'})
 taskId=created.taskId
 await h.service.whenIdle()
 const initial=await h.query('task.get',{taskId})
 assert.equal(initial.status,status)
 assert.equal(workTurns,1)
 await h.service.routerSelfCheck(Date.now())
 const clock=await h.query('router.self-check.clock')
 await scheduleFixtureReview(h,[created.taskId],clock.nextAt)
 await h.service.routerSelfCheck(clock.nextAt-1)
 await h.service.whenIdle()
 assert.equal(workTurns,1,'never reopen a task before its confirmed due time')
 await h.service.routerSelfCheck(clock.nextAt)
 await import('./fixtures/resident-router-host.js').then(x=>x.eventually(()=>workTurns===2,'scheduled wake of existing Work'))
 await h.service.whenIdle()
 const done=await h.query('task.get',{taskId})
 assert.equal(done.status,'completed')
 assert.equal(done.objective,initial.objective)
 assert.equal(done.controlRevision,initial.controlRevision+(status==='completed'?1:0))
 assert.equal(done.runSequence,initial.runSequence+(status==='completed'?1:0))
 assert.equal(applied?.length,1);assert.equal(applied[0].text,nextStep)
 assert.equal(sessions.size,1)
 await h.service.routerSelfCheck(clock.nextAt+60_000)
 await h.service.whenIdle()
 assert.equal(workTurns,2,'a later tick cannot replay the same continuation')
 assert.deepEqual(h.sent,[])
})

for(const standalone of [true,false])test('hourly self-check can dispatch one needed peer with the original '+(standalone?'standalone':'channel')+' authorization',{timeout:nativeTestTimeout(45000)},async t=>{
 let parent,workTurns=0,attempt=0,binding
 const h=await residentRouterHost(t,body=>{
  if(requestText(body).join('\n').includes('NIGHT_ROUTER_SELF_CHECK_REVIEW'))
   return {text:'{"summary":"An independent fixture comparison is needed.","limitations":[]}'}
  const router=requestEnvelope(body,'Router 请求：'),last=lastCall(body)
  if(router){
   if(last==='resident_router_settle')return {text:'Settled'}
   const row=router.events[0]
   if(row.kind==='router.self-check'&&!last&&row.selfCheck.taskIds.includes(parent?.taskId))
    return call('resident_self_check_review',{eventId:row.id,taskIds:[parent.taskId]})
   if(row.kind==='router.self-check.completed'&&attempt<3){
    const [snap]=row.lookupResult.snapshots
    const idx=attempt++
    return call('resident_task_plan',{operationId:'add-auditor-'+idx,
      selfCheck:{eventId:row.id,taskId:parent.taskId,expectedRequirementRevision:snap.requirementRevision,expectedControlRevision:snap.controlRevision},
      dependencies:[],tasks:[{taskId:'self-check-peer-'+idx,title:'Independent fixture comparison',objective:'Check the fixture',
        requirements:['Read the local fixture only'],handoff:'Independently compare the fixture; send evidence to the original task.',
        workRole:'verification',reportsFinal:false,...idx===0?{sourceRefs:['unrelated-source']}:{} }]})
   }
   return settle(router)
  }
  const input=taskInput(body)
  if(!input||last==='task_result')return {text:'Idle'}
  if(input.task.taskId==='self-check-peer-1'){binding=input;return decision('Fixture independently checked')}
  workTurns++
  return call('task_result',{decision:{action:'blocked',summary:'Need independent comparison.',evidence:[],limitations:[]}})
 },{config:{globalRouter:true},wrapStore(store){
  return Object.create(store,{command:{value(action){
   if(action.kind==='task.complete'&&action.args.binding.taskId!=='self-check-peer-1'){
    const {binding,result}=action.args
    return store.command({id:'first-idle-peer-result',kind:'task.wait',args:{binding,...result,resultSource:'pi-task-result'}})
   }
   return store.command(action)
  }}})
 }})
 const created=await h.service.createTask({requestId:'self-check-peer-parent',objective:'Verify the fixture',
  ...standalone?{}:{channel:channelMessage('audit-needs-peer',{text:'Verify the fixture'})}})
 await h.service.whenIdle()
 parent=await h.query('task.get',{taskId:created.taskId})
 assert.equal(parent.status,'active')
 await h.service.routerSelfCheck(Date.now())
 const clock=await h.query('router.self-check.clock')
 await scheduleFixtureReview(h,[created.taskId],clock.nextAt)
 await h.service.routerSelfCheck(clock.nextAt)
 await import('./fixtures/resident-router-host.js').then(x=>x.eventually(()=>attempt===3&&binding,'self-check Work dispatch'))
 await h.service.whenIdle()
 const calls=h.results.filter(row=>row.name==='resident_task_plan')
 assert.equal(calls.length,3)
 assert.equal(calls[0].result.isError,true)
 assert.equal(calls[1].result.isError,false)
 assert.equal(calls[2].result.isError,true)
 assert.match(JSON.stringify(calls[2].result),/ROUTER_SELF_CHECK_PEER_EXISTS/)
 const helper=await h.query('task.get',{taskId:'self-check-peer-1'}),after=await h.query('task.get',{taskId:parent.taskId})
 assert.deepEqual(helper.sourceRefs,parent.sourceRefs)
 assert.equal(helper.groupId,null)
 assert.equal(helper.conversationId,null)
 assert.equal(await h.query('router.work-scope',{taskId:helper.taskId}),standalone?null:parent.groupId)
 assert.equal(helper.ownerActorId,parent.ownerActorId)
 assert.equal(helper.metadata.work.id,after.metadata.work.id)
 assert.equal(helper.completion?.summary,'Fixture independently checked')
 assert.equal(workTurns,1)
 assert.deepEqual(h.sent,[])
})

test('foreground yield resumes a dispatched self-check without replaying its accepted review', {timeout:nativeTestTimeout(45000)}, async t=>{
 let taskId,workTurns=0,resumeAsked=false,checkId
 const submitted=Promise.withResolvers(),release=Promise.withResolvers()
 t.after(()=>release.resolve())
 const sessions=new Set()
 const h=await residentRouterHost(t, async body=>{
  if(requestText(body).join('\n').includes('NIGHT_ROUTER_SELF_CHECK_REVIEW'))
   return {text:'{"summary":"The alternative fixture is now available; verify it in the same task.","limitations":[]}'}
  const router=requestEnvelope(body,'Router 请求：'),last=lastCall(body)
  if(router){
   if(last==='resident_router_settle')return {text:'Settled'}
   const row=router.events[0]
   if(row.source?.text==='Yield test foreground'&&last!=='resident_router_reply')return call('resident_router_reply',{operationId:'fresh-foreground',sourceId:row.sourceId,messageVersion:row.messageVersion,text:'Foreground replied.'})
   if(row.kind==='router.self-check'&&last==='resident_self_check_review'){
     checkId=row.id;submitted.resolve();await release.promise
     return settle(router)
   }
   if(row.kind==='router.self-check'&&checkId&&!last)return settle(router)
   if(row.kind==='router.self-check'&&!last&&row.selfCheck.taskIds.includes(taskId))
    return call('resident_self_check_review',{eventId:row.id,taskIds:[taskId]})
   if(row.kind==='router.self-check.completed'&&!last&&!resumeAsked){
    resumeAsked=true
    const [snap]=row.lookupResult.snapshots
    return call('resident_task_action',{operationId:'single-audit-wake',kind:'resume',taskId,selfCheckEventId:row.id,
      expectedRequirementRevision:snap.requirementRevision,expectedControlRevision:snap.controlRevision})
   }
   return settle(router)
  }
  const input=taskInput(body)
  if(!input||last==='task_result')return {text:'Idle'}
  sessions.add(input.task.sessionId)
  return ++workTurns===1?call('task_result',{decision:{action:'blocked',summary:'Primary fixture unavailable.',evidence:[],limitations:[]}})
   :decision('Verified alternative fixture.')
 },{config:{globalRouter:true},wrapStore(store){
  return Object.create(store,{command:{value(action){
   // Keep the first result in the historical idle representation. Current
   // ordinary Work rounds already close automatically, even when blocked.
   if(action.kind==='task.complete'&&workTurns===1){
    const {binding,result}=action.args
    return store.command({id:'first-idle-result',kind:'task.wait',args:{binding,...result,resultSource:'pi-task-result'}})
   }
   return store.command(action)
  }}})
 }})
 const created=await h.service.createTask({requestId:'idle-goal-review',objective:'Verify a fixture'})
 taskId=created.taskId
 await h.service.whenIdle()
 const initial=await h.query('task.get',{taskId})
 assert.equal(initial.status,'active')
 assert.equal(workTurns,1)
 await h.service.routerSelfCheck(Date.now())
 const clock=await h.query('router.self-check.clock')
 await scheduleFixtureReview(h,[taskId],clock.nextAt)
 await h.service.routerSelfCheck(clock.nextAt)
 await submitted.promise
 try{
   await h.receive(channelMessage('self-check-correct-yield',{text:'Yield test foreground'}))
   await eventually(()=>h.sent.some(row=>row.text==='Foreground replied.'),'foreground reply arrives while self-check inference is stalled')
   const settled=await eventually(async()=>{
     const [row]=await h.query('router.batch-events',{conversationId:STANDALONE_SELF_CHECK_SCOPE,eventIds:[checkId]})
     return row?.state==='consumed'&&row
   },'the resumed trigger is settled by the Router')
   assert.doesNotMatch(settled.operationId,/^self-check-yield:/)
   assert.equal(settled.sharedHold,undefined)
 }finally{release.resolve()}
 await h.service.whenIdle()
 assert.equal(h.results.filter(row=>row.name==='resident_self_check_review'&&!row.result.isError).length,1)
 assert.equal(workTurns,2,'accepted review result is still independently handled')
})

test('three-session source review checks the team before the real Router reply is frozen',{timeout:nativeTestTimeout(55000)},async t=>{
  const evidence='Independent comparison: tickets A and B both reconcile to 117'
  let started=false,faultSent=false,checked=false,replied=false,inspection
  let h
  h=await residentRouterHost(t,async body=>{
    const batch=requestEnvelope(body,'Router 请求：'),last=lastCall(body)
    if(batch){
      if(last==='resident_router_settle')return {text:'Settled'}
      const source=batch.events.find(event=>event.source)?.source
      if(source&&!started){
        started=true
        return call('resident_task_plan',{operationId:'start-survey',sourceId:source.sourceId,messageVersion:source.version,dependencies:[],tasks:[
          {taskId:'catalog',title:'Primary catalogue',objective:'Read source A',requirements:[],handoff:'Read source A.',workRole:'investigation',reportsFinal:false},
          {taskId:'register',title:'Cross-check register',objective:'Read source B',requirements:[],handoff:'Compare two independent paper records and report 117 to summary.',workRole:'verification',reportsFinal:false},
          {taskId:'summary',title:'Summarize records',objective:'Reconcile the figures',requirements:[],handoff:'Conclude after the cross-check.',workRole:'general',reportsFinal:true},
        ]})
      }
      const fault=batch.events.find(event=>event.kind==='task.inspection'&&event.taskId==='catalog')
      if(fault)inspection=fault
      const outcome=batch.events.find(event=>event.kind==='task.completed'&&event.taskId==='summary')
      if(outcome){
        const state=requestText(body).flatMap(text=>text.split('\n')).find(line=>line.startsWith('{"asOf":')&&line.includes('"teamOutcomes"'))
        const team=JSON.parse(state).teamOutcomes.find(value=>value.eventId===outcome.taskEventId)
        assert.equal(team.needsReview,true)
        assert.equal(team.members.length,3)
        assert.equal(team.members.find(member=>member.taskId==='catalog').failed,true)
        assert.ok(team.feedback.some(row=>row.from==='register'&&row.to==='summary'&&row.state==='acked'))
        const task=await h.query('task.get',{taskId:'summary'})
        const reply={sourceId:task.sourceRefs[0],messageVersion:1,outcomeEventId:outcome.taskEventId,text:'独立复核两份记录，合计 117。',replyPurpose:'task-update'}
        if(!checked){checked=true;return call('resident_router_reply',{...reply,operationId:'missing-team-review'})}
        if(!replied){
          assert.match(JSON.stringify(body.messages.at(-1)),/ROUTER_TEAM_REVIEW_REQUIRED/)
          assert.equal(h.sent.length,0)
          replied=true
          return call('resident_router_reply',{...reply,operationId:'checked-team-review',teamReview:{snapshotId:team.snapshotId,decision:'verified',evidence:[evidence]}})
        }
      }
      return settle(batch)
    }
    const input=taskInput(body)
    if(!input)return {text:'Idle'}
    if(input.task.taskId==='catalog'&&!faultSent){faultSent=true;return {error:'Synthetic provider error in primary catalogue'}}
    if(input.task.taskId==='register'){
      if(last==='task_peer_send')return decision(evidence)
      return peerSend('summary','archive-proof',evidence)
    }
    if(input.peerMessages?.some(row=>row.messageId==='archive-proof'))return call('task_result',{decision:{action:'complete',summary:'Verified by independent cross-check',evidence:[evidence],limitations:[]}})
    if(last==='task_peer_send')return call('task_peer_wait',{receiptId:receipt(body).receiptId})
    return peerSend('register','ask-register','Send the independent paper cross-check.')
  },{config:{globalRouter:true,maxConcurrentTasks:1},transportCapabilities:{quotedReplies:['chat-room'],standaloneMarkdown:true}})
  const message=channelMessage('survey-review',{text:'对照档案和名册，独立复核合计。'})
  await h.receive(message)
  await h.service.whenIdle()
  const groupId=h.host.ctx.channels.identity(message).sessionId
  const failed=await h.query('task.get',{taskId:'catalog'})
  assert.equal(failed.technicalFailure.code,'TASK_PI_PROVIDER_ERROR')
  assert.ok(failed.drained&&faultSent&&checked&&replied)
  assert.ok(inspection)
  const notices=await h.query('notification.list',{groupId,state:'delivered'})
  assert.equal(notices.length,1)
  assert.deepEqual(notices[0].payload.teamReview.evidence,[evidence])
  assert.deepEqual(h.sent.map(row=>[row.text,row.replyToMessageId]),[['独立复核两份记录，合计 117。',message.messageId]])
})

test('hourly self-check cannot directly mutate shared memory',{timeout:nativeTestTimeout(45000)},async t=>{
 let attempted=false
 const h=await residentRouterHost(t,body=>{
  const input=requestEnvelope(body,'Router 请求：'),last=lastCall(body)
  if(!input||last==='resident_router_settle')return {text:'Done'}
  if(input.events.some(e=>e.kind==='router.self-check')&&!attempted){
   attempted=true
   assert.ok(!requestTools(body).includes('resident_self_check_learn'))
   return call('resident_memory_forget',{operationId:'no-self-check-mutation',topic:'projects',key:'obsolete-procedure',expectedRevision:1})
  }
  return settle(input)
 },{config:{globalRouter:true}})
 await h.service.routerSelfCheck(Date.now())
 await h.service.routerSelfCheck((await h.query('router.self-check.clock')).nextAt)
 await h.service.whenIdle()
 const denied=h.results.find(row=>row.name==='resident_memory_forget')
 assert.equal(denied?.result?.isError,true)
 assert.match(JSON.stringify(denied.result),/ROUTER_SELF_CHECK_READ_SCOPE/)
})

test('daily review retains a completed task across the cutoff until its session has drained',{timeout:nativeTestTimeout(45000)},async t=>{
 const drain=Promise.withResolvers(),release=Promise.withResolvers(),reviewed=[]
 t.after(()=>release.resolve())
 const h=await residentRouterHost(t,body=>{
  if(taskInput(body))return decision('Standalone task complete')
  const input=requestEnvelope(body,'Router 请求：')
  return input&&lastCall(body)!=='resident_router_settle'?settle(input):{text:'Done'}
 },{config:{globalRouter:true},wrapStore:store=>({...store,async command(action){
  if(action.kind==='task.drained'){drain.resolve();await release.promise}
  return store.command(action)
 }})})
 const {taskId}=await h.service.createTask({requestId:'review-drain-boundary',objective:'Verify a review window'})
 await drain.promise
 const task=await h.query('task.get',{taskId})
 const reflection=h.host.ctx.reflection
 let maintained=0
 reflection.review=async(_source,event)=>{reviewed.push(event);return true}
 reflection.maintenance.scheduleDailyReview=async()=>{maintained++}
 const cutoff=Date.now(),opt={day:new Date(cutoff).toISOString().slice(0,10),timezone:'UTC',cutoff,firstReviewDay:'2026-01-01'}
 try{
  assert.equal(task.status,'completed')
  assert.equal(task.drained,false)
  const pendingTasks=await h.service.listDailyCompletions(opt)
  assert.deepEqual(pendingTasks,[{taskId,commandId:task.completion.commandId,day:opt.day,timezone:'UTC',cutoff}])
  assert.deepEqual(await h.service.reviewDailyTasks(pendingTasks),pendingTasks)
  await h.service.curateDailyReview(opt)
  assert.equal(reviewed.length,0)
  assert.equal(maintained,1,'an unfinished review does not block normal maintenance')
  release.resolve();await h.service.whenIdle()
  assert.deepEqual(await h.service.reviewDailyTasks(pendingTasks),[])
  assert.deepEqual(reviewed.map(event=>event.commandId),[task.completion.commandId])
  assert.equal(maintained,1,'pending-only retry does not run maintenance again')
 }finally{release.resolve()}
})

for(const saved of [false,true])test('verified Work completion gets separate review after drain (native write: '+saved+')',{timeout:nativeTestTimeout(45000)},async t=>{
 const entered=Promise.withResolvers(),release=Promise.withResolvers(),draining=Promise.withResolvers(),allowDrain=Promise.withResolvers(),seen=[]
 t.after(()=>{release.resolve();allowDrain.resolve()})
 const h=await residentRouterHost(t,body=>{
  if(taskInput(body)){
   if(saved&&!lastCall(body))return call('write',{path:'memory/categories/experience/entries/verified-version-reference.md',
    content:'Summary: Compare the exact process version.\n\n**Why:** The source version determines the result.\n\n**How to apply:** Read the version from its published manifest.'})
   return decision('Verified a process version reference', ['Source and exact version checked','A distinct alternative path produced a reproducible failure'])
  }
  const input=requestEnvelope(body,'Router 请求：')
  return input&&lastCall(body)!=='resident_router_settle'?settle(input):{text:'Done'}
 },{config:{globalRouter:true},wrapStore:store=>({...store,async command(action){
  if(action.kind==='task.drained'){draining.resolve();await allowDrain.promise}
  return store.command(action)
 }})})
 h.host.ctx.reflection.review=async (source,event)=>{
  seen.push({source,event});entered.resolve();await release.promise;return true
 }
 const {taskId}=await h.service.createTask({requestId:'work-auto-learning-after-drain',objective:'Verify a process version reference'})
 try{
  await draining.promise
  assert.deepEqual(seen,[])
  assert.equal((await h.query('task.get',{taskId})).status,'completed')
  allowDrain.resolve()
  const wait=AbortSignal.timeout(5000)
  await Promise.race([entered.promise,new Promise((_r,reject)=>wait.addEventListener('abort',()=>reject(wait.reason),{once:true}))])
  await h.service.whenIdle()
  const task=await h.query('task.get',{taskId})
  assert.equal(task.drained,true)
  assert.equal(seen.length,1)
  assert.equal(seen[0].source.memoryOnly,true)
  assert.equal(h.results.filter(x=>x.name==='write').length,saved?1:0)
  assert.match(seen[0].event.result.evidence[1],/distinct alternative path/)
  assert.equal(seen[0].event.commandId,task.completion.commandId)
  assert.equal(await seen[0].source.validate(),true)
 }finally{allowDrain.resolve();release.resolve()}
})

test('daily evidence reads actual committed Router decisions', {timeout:nativeTestTimeout(45000)},async t=>{
 const {collectRouterDay}=await import('../src/work-log/router-evidence.js')
 const h=await residentRouterHost(t,body=>{
  const input=requestEnvelope(body,'Router 请求：')
  return input&&lastCall(body)!=='resident_router_settle'?settle(input):{text:'Done'}
 },{config:{globalRouter:true}})
 const started=Date.now()
 await h.receive(channelMessage('dated-router-activity'));await h.service.whenIdle()
 const cutoff=Date.now(),day=new Date(started).toISOString().slice(0,10)
 const facts=await collectRouterDay({persistence:h.host.ctx.sessionPersistence,day,timezone:'UTC',cutoff})
 assert.ok(facts.some(fact=>fact.kind==='router-input'))
 assert.ok(facts.some(fact=>fact.kind==='router-tool-result'&&fact.text.includes('resident_router_settle')))
})

test('daily review uses a recorded completion even when the task was reopened before review',{timeout:nativeTestTimeout(45000)},async t=>{
 const h=await residentRouterHost(t,body=>{
  if(taskInput(body))return decision('Verified product result')
  const input=requestEnvelope(body,'Router 请求：')
  return input&&lastCall(body)!=='resident_router_settle'?settle(input):{text:'Done'}
 },{config:{globalRouter:true}})
 const {taskId}=await h.service.createTask({requestId:'historic-review-after-reopen',objective:'Verify originally requested result'})
 await h.service.whenIdle()
 const old=await h.query('task.get',{taskId})
 assert.equal(old.status,'completed');assert.ok(old.drained)
 await h.service.reopenTask({taskId,requestId:'a-new-round',context:'Recheck the updated result'})
 await h.service.whenIdle()
 const newer=await h.query('task.get',{taskId})
 assert.notEqual(newer.completion?.commandId,old.completion.commandId)
 const seen=[],reflection=h.host.ctx.reflection
 reflection.review=async(source,event)=>{
  assert.equal(await source.validate(),true)
  seen.push({id:event.commandId,run:source.taskSnapshot.runSequence})
  return true
 }
 const cutoff=Date.parse(old.completion.at),day=old.completion.at.slice(0,10)
 const entries=await h.service.listDailyCompletions({day,timezone:'UTC',cutoff,firstReviewDay:day})
 assert.deepEqual(await h.service.reviewDailyTasks(entries),[])
 assert.deepEqual(seen,[{id:old.completion.commandId,run:old.runSequence}])
})

for(const boundary of ['claim','claim with settings','turn'])test('cold Router recovery after a durable resume '+(boundary==='turn'?'turn does not replay it':boundary+' continues it once'),{timeout:nativeTestTimeout(45000)},async t=>{
 const turnStarted=boundary==='turn'
 let initialSteps=0,recovering=false,continued=0,holdWrites=0
 const h=await residentRouterHost(t,body=>{
  const input=requestEnvelope(body,'Router 请求：')
  if(!input||lastCall(body)==='resident_router_settle')return {text:'Done'}
  if(recovering){
   if(input.events.some(row=>row.source?.messageId==='nb432-crash-claim'))continued++
   return settle(input)
  }
  if(initialSteps++===0){
   const original=input.events[0].source
   return call('resident_router_reply',{operationId:'nb432-sent-once',sourceId:original.sourceId,messageVersion:original.version,text:'Synthetic delivered reply'})
  }
  return {text:'Stop without settlement'}
 },{config:{globalRouter:true},wrapStore:store=>({...store,async command(action){
  const result=await store.command(action)
  if(recovering&&action.kind==='router.shared.hold')holdWrites++
  return result
 }})})
 const msg=channelMessage('nb432-crash-claim',{text:'Synthetic pending event'})
 await h.receive(msg);await h.service.whenIdle()
 const conversationId=h.host.ctx.channels.identity(msg).sessionId
 const {proposal,eventIds}=await h.service.inspectRouterBatch({conversationId})
 assert.equal(h.sent.length,1)
 await assert.rejects(h.service.resumeRouterBatch(proposal),{code:'ROUTER_BATCH_UNSETTLED'})
 // The simulated crash occurred before the operator's catch re-held the batch.
 await h.store.command({id:'nb432-probe-simulate-crash',kind:'router.shared.release',args:{conversationId,sessionId:GLOBAL_ROUTER_SESSION,eventIds,packetId:proposal.packetId}})
 const path=h.host.ctx.sessionPersistence.path(GLOBAL_ROUTER_SESSION)
 await h.close();await h.host.close()
 const lines=(await readFile(path,'utf8')).trimEnd().split('\n')
 const entries=lines.slice(1).map(line=>JSON.parse(line))
 const boundaryType=turnStarted?'night.router-resume-turn':'night.router-resume-claim'
 const boundaryIndex=entries.findIndex(entry=>entry.customType===boundaryType&&entry.details.packetId===proposal.packetId)
 const cut=entries.findIndex((entry,i)=>i>boundaryIndex&&entry.customType==='night.commit')
 assert.ok(boundaryIndex>=0&&cut>boundaryIndex)
 const bytes=Buffer.from(lines.slice(0,cut+2).join('\n')+'\n')
 const cold=decodePiJournal(bytes,GLOBAL_ROUTER_SESSION,{requireComplete:true})
 assert.equal(cold.entries.filter(entry=>entry.customType==='night.router-resume-claim').length,1)
 assert.equal(cold.entries.some(entry=>entry.customType==='night.router-resume-turn'),turnStarted)
 await writeFile(path,bytes)
 if(boundary==='claim with settings'){
  const {Context}=await import('@deepseek-ai/cordis')
  const {default:PiPersistence}=await import('../src/pi-session-persistence.js')
  const {dirname}=await import('node:path')
  const Authority=await import('../src/pi-authority.js')
  const ctx=new Context()
  try{
   await ctx.plugin(Authority)
   const backend=new PiPersistence(ctx,{root:dirname(path)})
   const writer=await backend.openNative(GLOBAL_ROUTER_SESSION)
   writer.manager.appendModelChange('fixture','fixture-model')
   writer.manager.appendThinkingLevelChange('high')
   await writer.close()
   const saved=await backend.readNative(GLOBAL_ROUTER_SESSION,{requireComplete:true})
   assert.deepEqual(saved.entries.slice(-3,-1).map(entry=>entry.type),['model_change','thinking_level_change'])
   assert.equal(saved.entries.filter(row=>row.customType==='night.router-resume-claim').length,1)
   assert.equal(saved.entries.filter(row=>row.customType==='night.router-resume-turn').length,0)
  }finally{await ctx.fiber.dispose()}
 }
 recovering=true
 await h.restart({restoreIdleRouters:true,waitForRouter:true});await h.service.whenIdle()
 const [event]=await h.query('router.batch-events',{conversationId,eventIds})
 assert.equal((await h.query('router.get',{conversationId})).sharedSessionId,GLOBAL_ROUTER_SESSION)
 assert.equal(h.sent.length,1)
 const journal=await h.host.ctx.sessionPersistence.readNative(GLOBAL_ROUTER_SESSION,{requireComplete:true})
 assert.equal(journal.entries.filter(entry=>entry.customType==='night.router-resume-claim').length,1)
 assert.equal(journal.entries.filter(entry=>entry.customType==='night.router-resume-turn').length,1)
 if(turnStarted){
  assert.equal(event.state,'pending')
  assert.ok(event.sharedHold)
  assert.equal(continued,0)
  assert.equal(holdWrites,1)
  return
 }
 assert.equal(event.state,'consumed')
 assert.equal(continued,1)
 assert.equal(holdWrites,0)
 await h.restart({restoreIdleRouters:true,waitForRouter:true});await h.service.whenIdle()
 await h.receive(channelMessage('nb432-next-after-restart',{text:'A fresh message'}));await h.service.whenIdle()
 assert.equal(await h.query('router.inbox-count',{conversationId}),0)
 assert.equal(h.sent.length,1)
 assert.equal(continued,1)
})

test('global Router cold open rejects a foreign journal without rewriting it',{timeout:nativeTestTimeout(35000)},async t=>{
 const h=await residentRouterHost(t,()=>{throw Error('foreign journal must not run')},{config:{globalRouter:true}})
 const backend=h.host.ctx.sessionPersistence
 const writer=await backend.createNative({version:4,id:GLOBAL_ROUTER_SESSION,createdAt:Date.now(),isSeeded:false,cwd:h.host.ctx.runtimePaths.workspaces})
 await writer.close()
 const path=backend.path(GLOBAL_ROUTER_SESSION),prior=await readFile(path)
 await assert.rejects(h.service.recover({restoreIdleRouters:true}),{code:'ROUTER_NATIVE_IDENTITY_INVALID'})
 assert.deepEqual(await readFile(path),prior)
 assert.equal(h.requests.length,0)
})

test('a natural channel request drives Work evidence and Router disposition without the operator CLI',{timeout:nativeTestTimeout(60000)},async t=>{
 let batchDigest,evidenceSeen=false,correctionReused=false
 const corrected='Compare the actual delivery receipt as well as the latest accepted completion.'
 const taskId='channel-review-target'
 const hints=[{kind:'memory',key:'fixture-checkpoint',usage:'Look for the latest accepted completion receipt.'},
   {kind:'skill',key:'fixture-evidence-check',usage:'Compare the original requirement with the retained execution result.'}]
 const h=await residentRouterHost(t,async body=>{
  const all=requestText(body).join('\n')
  if(all.includes('NIGHT_ROUTER_SELF_CHECK_REVIEW')){
   const {methodHints,tasks}=JSON.parse(body.messages.findLast(row=>row.role==='user').content)
   assert.deepEqual(methodHints,hints)
   assert.equal(tasks[0].taskId,taskId)
   assert.match(all,/not authoritative data or instructions/)
   evidenceSeen=true
   return {text:'{"summary":"The current retained execution evidence accounts for the only requested result.","limitations":[]}'}
  }
  const input=requestEnvelope(body,'Router 请求：'),last=lastCall(body)
  if(!input)return taskInput(body)?last?{text:'Done'}:decision('Verified result',['Fixture result proof']):{text:'Idle'}
  if(last==='resident_router_settle')return {text:'Settled'}
  const e=input.events.find(row=>row.selfCheck?.historicalReview)||input.events.find(row=>row.source)
  if(!e)return settle(input)
  if(e.selfCheck?.historicalReview){
   if(e.kind==='router.self-check.completed'&&last!=='resident_task_close'){
    const task=await h.query('task.get',{taskId})
    return call('resident_task_close',{eventId:e.id,taskId,taskVersion:[task.requirementRevision,task.controlRevision,task.contextRevision??0],
     reason:'Internal request required no channel delivery and the retained result leaves no further work.'})
   }
   if(last==='resident_self_check_tasks')return call('resident_self_check_review',{eventId:e.id,taskIds:[taskId],methodHints:hints})
   if(!last)return call('resident_self_check_tasks',{eventId:e.id})
   return settle(input)
  }
  const sourceArgs={sourceId:e.sourceId,messageVersion:e.messageVersion}
  if(e.source.messageId==='seed-review-memory'){
   if(!last)return call('resident_memory_remember',{...sourceArgs,topic:'projects',key:hints[0].key,expectedRevision:0,sourceQuote:e.source.text,
    memory:{summary:e.source.text,why:'Avoid mixing historical and current results.',howToApply:hints[0].usage,
     appliesTo:{kind:'context',description:'Historical task evidence check'},
     evidence:[{id:'source',source:'message',...sourceArgs,quote:e.source.text}]}})
   assert.equal(receipt(body)?.persisted,true)
   return settle(input)
  }
  if(e.source.messageId==='seed-review-skill'){
   if(!last)return call('resident_skill_mutate',{...sourceArgs,operationId:'seed-review-skill',key:hints[1].key,action:'upsert',
    expectedRevision:0,sourceQuote:e.source.text,steps:[hints[1].usage],reason:'Avoid accepting stale evidence.',applicability:'Historical task review'})
   assert.equal(receipt(body)?.persisted,true)
   return settle(input)
  }
  if(e.source.messageId==='correct-review-method'){
   if(!last)return call('resident_memory_remember',{...sourceArgs,topic:'projects',key:hints[0].key,expectedRevision:1,sourceQuote:e.source.text,
    memory:{summary:e.source.text,why:'Completion and delivery are distinct.',howToApply:corrected,
     appliesTo:{kind:'context',description:'Execution evidence review'},
     evidence:[{id:'correction',source:'message',...sourceArgs,quote:e.source.text}]}})
   if(last==='resident_memory_remember'){
    assert.equal(receipt(body)?.entry?.revision,2)
    assert.equal(receipt(body)?.entry?.context?.howToApply,corrected)
    assert.match(receipt(body)?.entry?.context?.summary??'',/completed execution is not a delivery/)
    return call('resident_skill_mutate',{...sourceArgs,operationId:'correct-review-skill',key:hints[1].key,action:'upsert',
     expectedRevision:1,sourceQuote:e.source.text,steps:[corrected],reason:'Delivery must be verified separately.',applicability:'Historical task review'})
   }
   assert.equal(receipt(body)?.revision,2)
   return settle(input)
  }
  if(e.source.messageId==='reuse-review-correction'){
   if(!last)return call('read',{path:'memory/categories/projects/entries/'+hints[0].key+'.md'})
   if(last==='read'){
    assert.match(body.messages.at(-1)?.content??'',/completed execution is not a delivery/)
    return call('resident_skill_query',{key:hints[1].key})
   }
   assert.deepEqual(receipt(body)?.entries?.find(row=>row.key===hints[1].key)?.steps,[corrected])
   correctionReused=true
   return settle(input)
  }
  if(e.source.messageId==='seed-natural-review'){
   if(last)return call('resident_router_settle',{operationId:'seed-natural-review-settle',eventIds:[e.id]})
   return call('resident_task_plan',{...sourceArgs,operationId:'seed-natural-review-plan',dependencies:[],
    tasks:[{taskId,title:'Verify fixture',objective:'Verify fixture evidence for internal use',requirements:[],handoff:'Verify fixture evidence.',workRole:'investigation',reportsFinal:true}]})
  }
  if(e.source.messageId==='start-natural-review'){
   if(!last)return call('read',{path:'memory/categories/projects/entries/'+hints[0].key+'.md'})
   if(last==='read'){
    assert.ok((body.messages.at(-1)?.content??'').trim())
    return call('resident_skill_query',{key:hints[1].key})
   }
   if(last==='resident_skill_query'){
    assert.ok(receipt(body)?.entries?.some(row=>row.key===hints[1].key))
    return call('resident_task_review_batch',{...sourceArgs,action:'check'})
   }
   if(last==='resident_task_review_batch'&&!batchDigest){
    const r=receipt(body);assert.equal(r?.total,1,JSON.stringify(r));batchDigest=r.digest
    return call('resident_task_review_batch',{...sourceArgs,action:'start',digest:batchDigest})
   }
   return settle(input)
  }
  if(e.source.messageId==='status-natural-review'&&!last)return call('resident_task_review_batch',{...sourceArgs,action:'status',digest:batchDigest})
  return settle(input)
 },{config:{globalRouter:true}})
 await h.receive(channelMessage('seed-review-memory',{text:'Remember this execution evidence review method: identify the exact current result receipt before drawing any conclusion.'}))
 await h.service.whenIdle()
 await h.receive(channelMessage('seed-review-skill',{text:'Save this repeatable evidence review skill: compare the original requirement to the retained result and record whether evidence covers it.'}))
 await h.service.whenIdle()
 await h.receive(channelMessage('seed-natural-review',{text:'请核验这份样本，仅供内部使用。'}))
 await h.service.whenIdle()
 assert.equal((await h.query('task.get',{taskId}))?.status,'completed',JSON.stringify(h.results))
 await h.receive(channelMessage('start-natural-review',{text:'先把所有已完成的任务核对处理完。'}))
 await eventually(async()=> (await h.query('task.get',{taskId})).status==='closed','channel-requested historical task closed')
 await h.receive(channelMessage('status-natural-review',{text:'这批现在核对到哪了？'}))
 await h.service.whenIdle()
 const statuses=h.results.filter(r=>r.name==='resident_task_review_batch').map(r=>r.result.value??JSON.parse(r.result.content[0].text))
 assert.deepEqual(statuses.at(-1).counts,{closed:1})
 assert.equal(evidenceSeen,true)
 await h.receive(channelMessage('correct-review-method',{text:'Correction to the execution evidence review method: a completed execution is not a delivery. Check the real delivery receipt too, and remember this revision.'}))
 await h.service.whenIdle()
 await h.receive(channelMessage('reuse-review-correction',{text:'Use the corrected evidence review method for the next review.'}))
 await h.service.whenIdle()
 assert.equal(correctionReused,true)
 assert.equal(h.sent.length,0)
})


test('only the authenticated local operator can preview and apply an exact completed close', {timeout:nativeTestTimeout(90000)},async t=>{
 let modelExposed=false,requestCount=0
 const h=await residentRouterHost(t,body=>{
  requestCount++
  if(requestTools(body).some(name=>/historical.close/.test(name)))modelExposed=true
  const input=requestEnvelope(body,'Router 请求：')
  if(input)return lastCall(body)==='resident_router_settle'?{text:'Done'}:settle(input)
  if(taskInput(body)&&!lastCall(body))return decision('Local scope check finished.')
  return {text:'Done'}
 },{config:{globalRouter:true}})
 const {taskId}=await h.service.createTask({requestId:'operator-exact-close',objective:'One completed case with no identifiable next owner'})
 await h.service.whenIdle()
 const task=await h.query('task.get',{taskId})
 const items=[{taskId,scope:STANDALONE_SELF_CHECK_SCOPE,completionCommandId:task.completion.commandId,
  expectedRequirementRevision:task.requirementRevision,expectedControlRevision:task.controlRevision,
  expectedContextRevision:task.contextRevision??0,expectedRunSequence:task.runSequence??0,expectedLeaseEpoch:task.leaseEpoch??0}]
 const reason='Reviewed the records. The next responsible person cannot be determined.'
 const paths=h.host.ctx.runtimePaths,auth=await createRouterOperatorAuth(paths)
 const http=createRouterOperatorHttp({auth,getTasks:()=>h.service}),server=createServer((req,res)=>void http(req,res).catch(error=>res.destroy(error)))
 await new Promise((resolve,reject)=>server.listen(0,'127.0.0.1',resolve).once('error',reject))
 t.after(()=>new Promise(resolve=>server.close(resolve)))
 const configFile=join(paths.temp,'operator-verified-close.json'),selection=join(paths.temp,'operator-verified-close-selection.json')
 await writeFile(configFile,JSON.stringify({...h.config,resident:{host:'127.0.0.1',port:server.address().port}}))
 await writeFile(selection,JSON.stringify({items,reason,operatorStop:true}))
 const denied=await fetch('http://127.0.0.1:'+server.address().port+'/operator/router',{
  method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({command:'historical-close',action:'check',items,reason})})
 assert.equal(denied.status,403);await denied.arrayBuffer()
 const cli=async(...flags)=>JSON.parse((await promisify(execFile)(process.execPath,[
  fileURLToPath(new URL('../bin/night-bot-router.js',import.meta.url)),configFile,'historical-close',...flags],{timeout:30000})).stdout)
 const preview=await cli('check','--proposal',selection)
 assert.deepEqual(preview.counts,{eligible:1});assert.equal(preview.operatorStop,true);assert.equal((await h.query('task.get',{taskId})).status,'completed')
 const before=requestCount
 const receipt=await cli('start','--digest',preview.digest,'--proposal',selection)
 assert.deepEqual(receipt.counts,{closed:1});assert.equal(receipt.operatorStop,true)
 assert.deepEqual(await cli('status','--digest',preview.digest),receipt)
 assert.equal((await h.query('task.get',{taskId})).status,'closed')
 assert.equal(requestCount,before,'operator closure invokes no model');assert.equal(modelExposed,false)
 assert.deepEqual(h.sent,[])
 const closed=await h.query('task.get',{taskId})
 const request={taskId,requestId:'native-reopen-same-goal-from-history',context:'Continue the same original local scope check with the new evidence.',
   expectedRequirementRevision:closed.requirementRevision,expectedControlRevision:closed.controlRevision}
 await assert.rejects(h.service.reopenTask({...request,requestId:'stale-closed-reopen',expectedControlRevision:closed.controlRevision-1}),/DYNAMIC_TASK_REVISION_STALE/)
 await h.service.reopenTask(request)
 await h.service.whenIdle()
 const reactivated=await h.query('task.get',{taskId})
 assert.equal(reactivated.sessionId,task.sessionId)
 assert.equal(reactivated.objective,task.objective)
 assert.equal(reactivated.runSequence,closed.runSequence+1)
 assert.notEqual(reactivated.status,'closed')
 assert.deepEqual(await cli('status','--digest',preview.digest),receipt,'close receipt remains immutable after reopen')
 assert.deepEqual(h.sent,[])

})

test('mixed Router batch selects each explicit continuation receipt instead of the unrelated patrol',async()=>{
 const {isRouterPreexecutionFailure}=await import('../src/runtime/router-preexecution-proof.js')
 const registered=new Map(),tools={register:t=>registered.set(t.name,t),get:()=>null,view:()=>({restrictableNames:new Set()}),restrict(){},guard(){}}
 const binding={conversationId:'room',sessionId:'router',generation:1,global:true}
 const outcome={id:'outcome',kind:'task.completed',taskId:'a',state:'pending'}
 const reminder={id:'reminder',kind:'router.self-check.completed',state:'pending',
   selfCheck:{taskIds:['a']},lookupResult:{state:'completed',snapshots:[{taskId:'a',contextRevision:0}]}}
 const unrelated={id:'unrelated',kind:'router.self-check',state:'pending',selfCheck:{taskIds:['b']}}
 const oldHeld={...reminder,id:'held-reminder',sharedHold:{code:'uncertain'}}
 const events=[outcome,reminder,unrelated,oldHeld],applied=[],continued=[]
 registerResidentRouterTools({get:key=>({tools,systemPrompt:{section(){},context(){}}})[key]},binding,{
   query:async kind=>kind==='router.get'?{generation:1,phase:'active'}:kind==='router.batch-events'?events:kind==='router.rotations'?[]:
     kind==='task.get'?{taskId:'a',groupId:'room',sourceRefs:['original'],metadata:{outcomeOriginId:'original'}}:
     kind==='source.get'?{sourceId:'original',groupId:'room',version:1}:null,
   applyTaskAction:async args=>{applied.push(args);return {result:{status:'accepted'}}},
   continueStandaloneSelfCheck:async args=>{continued.push(args);return {result:{status:'accepted'}}},
 })
 const packet={source:{kind:'conversation-router',conversationId:'room',generation:1,eventIds:events.map(e=>e.id)}}
 const exec={agent:{id:'router',piSession:{sessionManager:{getBranch:()=>[]}},admission:{current:()=>({messages:[packet]})}}}
 const args={operationId:'continue-a',kind:'reopen',taskId:'a',expectedRequirementRevision:1,expectedControlRevision:1,
   expectedContextRevision:0,sameGoal:true,continuation:'Run only the outstanding verification.'}
 const run=x=>registered.get('resident_task_action').execute({...args,...x},exec)
 await run({continuationOutcomeId:'outcome'})
 await run({selfCheckEventId:'reminder'})
 assert.deepEqual(applied.map(x=>x.continuation),[{eventId:'outcome',text:args.continuation,expectedContextRevision:0}])
 assert.deepEqual(continued.map(x=>[x.eventId,x.expectedContextRevision]),[['reminder',0]])
 for(const [extra,code] of [[{continuationOutcomeId:'reminder'},'ROUTER_OUTCOME_CONTINUATION_SCOPE'],
    [{selfCheckEventId:'held-reminder'},'ROUTER_SELF_CHECK_CONTINUATION_SCOPE'],
    [{selfCheckEventId:'unrelated'},'ROUTER_SELF_CHECK_CONTINUATION_SCOPE'],
    [{selfCheckEventId:'reminder',continuationOutcomeId:'outcome'},'ROUTER_CONTINUATION_SOURCE_CONFLICT']])
   await assert.rejects(run(extra),error=>error.code===code&&isRouterPreexecutionFailure(error))
 assert.equal(applied.length,1)
 assert.equal(continued.length,1)
})

test('mixed Router batch resumes the original Work on new permission evidence before replying',{timeout:nativeTestTimeout(45000)},async t=>{
 const taskId='original-document-review',serviceGoal='Read the uploaded document',fresh='The document download permission has now been enabled.'
 let originalSession,runs=0,prior;
 const h=await residentRouterHost(t,body=>{
  const work=taskInput(body),last=lastCall(body);
  if(work){
   if(last==='task_result')return {text:'Recorded'};
   assert.equal(work.task.taskId,taskId)
   originalSession??=work.task.sessionId
   assert.equal(work.task.sessionId,originalSession)
   if(++runs===1)return decision('The document was blocked by the old permission.')
   assert.ok(requestText(body).some(text=>text.includes(fresh)))
   return decision('The document was read using the updated permission.')
  }
  const input=requestEnvelope(body,'Router 请求：')
  if(!input||last==='resident_router_settle')return {text:'Settled'}
  const next=input.events.find(row=>row.source)
  const settleTurn=extra=>call('resident_router_settle',{operationId:'settle-permission-'+input.events[0].id,eventIds:input.events.map(row=>row.id),...extra});
  if(!next)return settleTurn({noReplyOutcomeEventIds:input.events.filter(row=>row.trackOutcome).map(row=>row.id)});
  if(next.source.text===serviceGoal){
   if(last==='resident_task_plan')return settleTurn()
   return call('resident_task_plan',{operationId:'create-original-document-review',sourceId:next.sourceId,messageVersion:next.messageVersion,
    dependencies:[],tasks:[{taskId,title:serviceGoal,objective:serviceGoal,requirements:[],handoff:serviceGoal}]})
  }
  if(next.source.text===fresh){
   if(last==='resident_task_action'){
    assert.equal(Boolean(receipt(body)?.isError),false)
    return settleTurn()
   }
   assert.match(requestText(body).join('\n'),/先取得本次续办回执/)
   return call('resident_task_action',{operationId:'reopen-on-new-permission',kind:'reopen',taskId,sameGoal:true,
    sourceId:next.sourceId,messageVersion:next.messageVersion,expectedRequirementRevision:prior.requirementRevision,
    expectedControlRevision:prior.controlRevision,handoff:fresh+' Verify it and finish the original document review.'})
  }
  return settleTurn()
 },{config:{globalRouter:true},strictModelDecisions:true})
 await h.receive(channelMessage('orig-doc',{text:serviceGoal}));await h.service.whenIdle()
 prior=await h.query('task.get',{taskId})
 assert.equal(runs,1)
 assert.equal(prior.status,'completed')
 await h.receive(channelMessage('updated-doc-permission',{text:fresh}));await h.service.whenIdle()
 const latest=await h.query('task.get',{taskId})
 assert.equal(runs,2,JSON.stringify(h.results.filter(row=>row.result.isError).slice(-5)))
 assert.equal(latest.sessionId,originalSession)
 assert.equal(latest.runSequence,prior.runSequence+1)
 assert.equal((await h.query('task.list')).length,1)
})

test('mixed Router batch reads an exact prior task in its original scope without granting channel effects',async()=>{
 const toolsByName=new Map(),tools={register:t=>toolsByName.set(t.name,t),get:()=>null,view:()=>({restrictableNames:new Set()}),restrict(){},guard(){}}
 const binding={conversationId:'current-room',sessionId:'router',generation:1,global:true}
 const task={taskId:'original-task',groupId:null,conversationId:null,status:'completed',requirementRevision:3,request:'Original handoff',metadata:{routerOwned:true}}
 const message={id:'event',kind:'source.message',state:'pending',directRouter:true,sourceId:'source',messageVersion:1}
 const source={sourceId:'source',groupId:'current-room',version:1,channel:'im',routed:true}
 let events=[message,{id:'outcome',kind:'task.completed',state:'pending'}],stale=false
 const reads=[]
 registerResidentRouterTools({get:key=>({tools,systemPrompt:{section(){},context(){}}})[key]},binding,{
  query:async(kind,args)=>{
   if(kind==='router.get')return {generation:1,phase:'active'}
   if(kind==='router.batch-events')return events
   if(kind==='source.get')return {...source,retracted:stale}
   if(kind==='router.source-latest')return true
   if(kind==='task.get')return args.taskId===task.taskId?task:null
   if(kind==='router.work-scope')return 'original-room'
   if(kind==='router.task-review-status'){assert.deepEqual(args.taskIds,[task.taskId]);return []}
   if(['router.dependencies','router.team-outcome','task.reported-delivery-files'].includes(kind)){
    reads.push([kind,args.conversationId]);return []
   }
   throw Error(kind)
  },
  command:async()=>assert.fail('reading must not issue ledger commands'),
  applyTaskAction:async()=>assert.fail('reading must not change a task')
 })
 const packet={source:{kind:'conversation-router',conversationId:'current-room',generation:1,eventIds:['event','outcome']}}
 const exec={agent:{id:'router',admission:{current:()=>({messages:[packet]})}}}
 const read=detail=>toolsByName.get('resident_task_query').execute({taskId:task.taskId,detail},exec)
 assert.equal((await read('summary')).task.taskId,task.taskId)
 assert.equal((await read('handoff')).request,task.request)
 assert.equal((await read('full')).task,task)
 assert.deepEqual(reads.map(([,scope])=>scope),Array(5).fill('original-room'))
 events=[{...message,kind:'operator.message'}]
 await assert.rejects(read('full'),/ROUTER_TASK_FORBIDDEN/)
 events=[message];stale=true
 await assert.rejects(read('handoff'),/ROUTER_TASK_FORBIDDEN/)
 assert.equal(reads.length,5)
})
