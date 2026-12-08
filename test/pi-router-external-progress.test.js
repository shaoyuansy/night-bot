import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {existsSync,readFileSync} from 'node:fs'
import {mkdtemp,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {createExternalProgressJobs,createExternalProgressLedger,externalProgressSchema} from '../src/channels/router-external-progress.js'
import {residentRouterHost,channelMessage,requestEnvelope,requestText,eventually} from './fixtures/resident-router-host.js'
import {initializeMemoryTaskWorkspace} from './fixtures/memory-host.js'
import {readInProgressProcess} from '../src/channels/external-progress-reader-process.js'
import {openWebLedger} from '../packages/web-console/server/ledger.js'
import {nativeTestTimeout} from './fixtures/native-lifecycle.js'

const observed='2026-12-02T08:00:00.000Z',nextAt='2026-12-02T09:00:00.000Z',retryAt='2026-12-02T08:30:00.000Z'
function ledger(t) {
 const db=new DatabaseSync(':memory:'),tasks=new Map(),events=[]
 t.after(()=>db.close());db.exec(externalProgressSchema)
 const taskFor=(id,scope)=>{const task=tasks.get(id);return task?.scope===scope?task:undefined}
 const engine=createExternalProgressLedger({db,changed:result=>result,conversationOf:()=>{},taskFor,viewTask:taskFor,
   enqueue:(conversationId,id,row)=>{const event={id,eventId:id,conversationId,...row};events.push(event);return event}})
 let serial=0
 const query=(action,args={})=>engine.query({kind:'router.external-progress.'+action,conversationId:'a',now:observed,...args})
 const command=(action,args)=>engine.command('router.external-progress.'+action,{conversationId:'a',now:observed,...args},String(++serial))
 const add=(taskId,{scope='a',actor='owner',...fields}={})=>{
   tasks.set(taskId,{taskId,scope,ownerActorId:actor,status:'active',control:'active',requirementRevision:1,controlRevision:1,contextRevision:0,leaseEpoch:1})
   return command('put',{conversationId:scope,taskId,key:'acceptance',reader:'fixture-reader',target:'test-object',waitingFor:'Wait for the designated reviewer',nextAt:observed,
     taskVersion:[1,1,0],expectedRevision:0,...fields}).watch
 }
 const claim=(watchIds,args={})=>command('claim',{watchIds,nextAt,retryAt,notifyFailureAfter:2,...args})
 const finish=(flightId,args={})=>{
   command('finish',{flightId,status:'complete',cursor:'external-version-2',evidence:'A new review was posted.',...args})
   while(command('drain',{flightId,...args}).more){}
 }
 return {tasks,events,query,command,add,claim,finish,project:engine.project}
}

test('next step belongs to the current unfinished task version and is independently editable',t=>{
 const h=ledger(t)
 h.add('blocked')
 const task=h.tasks.get('blocked'),taskVersion=[1,1,0]
 const nextStep={action:'Follow up on acceptance',owner:'Router',expectedAt:nextAt,estimated:true,waitingFor:'Reviewer reply'}
 h.command('follow-up',{taskId:'blocked',taskVersion,nextStep})
 assert.deepEqual(h.query('timing',{taskId:'blocked'}).nextStep,nextStep)
 task.status='completed'
 assert.deepEqual(h.query('timing',{taskId:'blocked'}).nextStep,nextStep)
 task.control='paused';task.controlRevision++
 assert.equal(h.query('timing',{taskId:'blocked'}).nextStep,undefined)
 h.command('follow-up',{taskId:'blocked',taskVersion:[1,2,0],nextStep:{...nextStep,action:'Check for reviewer reply'}})
 assert.equal(h.query('timing',{taskId:'blocked'}).nextStep.action,'Check for reviewer reply')
 task.completion={goalDeliveredAt:observed}
 assert.equal(h.query('timing',{taskId:'blocked'}).nextStep,undefined)
})

test('due pages do not strand 201 ties and share only a same-access read across pages',t=>{
 const h=ledger(t)
 for(let i=0;i<201;i++)h.add('task-'+i)
 const first=h.query('due')
 assert.equal(first.watches.length,200);assert.ok(first.nextCursor)
 const second=h.query('due',{cursor:first.nextCursor})
 assert.equal(second.watches.length,1);assert.equal(second.nextCursor,null)
 assert.equal(new Set([...first.watches,...second.watches].map(w=>w.taskId)).size,201)
 const queued=h.claim(first.watches.map(w=>w.id))
 assert.equal(queued.flights.length,1)
 assert.equal(h.claim(second.watches.map(w=>w.id)).flights.length,0,'the 201st check joins the already pending read')
 const anotherActor=h.add('actor-bound',{actor:'another'})
 const otherScope=h.add('separate-scope',{scope:'b'})
 assert.equal(h.claim([anotherActor.id]).flights.length,1)
 assert.throws(()=>h.claim([otherScope.id]),{code:'ROUTER_PROGRESS_SCOPE'})
 assert.equal(h.claim([otherScope.id],{conversationId:'b'}).flights.length,1)
 h.finish(queued.flights[0].id)
 assert.equal(h.events.reduce((count,event)=>count+h.project(event).observations.length,0),201)
})

test('incomplete reads preserve checkpoints; a changed goal invalidates queued and already returned evidence',t=>{
 const h=ledger(t),one=h.add('one',{cursor:'old-version'}),two=h.add('two',{cursor:'old-version',waitingFor:'Wait for a different answer'})
 const outstanding=h.claim([one.id,two.id])
 h.finish(outstanding.flights[0].id,{status:'incomplete',cursor:'must-not-be-saved'})
 assert.equal(h.events.length,0)
 assert.equal(h.query('get',{watchId:one.id}).cursor,'old-version')
 assert.equal(h.query('get',{watchId:one.id}).lastCheck.status,'incomplete')
 assert.equal(h.query('get',{watchId:one.id}).nextAt,retryAt)
 const failure=h.claim([one.id,two.id],{now:retryAt,retryAt:'2026-12-02T08:40:00Z'})
 h.finish(failure.flights[0].id,{status:'unavailable',now:retryAt})
 assert.equal(h.events.length,1)
 assert.ok(h.project(h.events[0]).observations.every(row=>row.status==='unavailable'))
 const success=h.claim([one.id,two.id],{now:'2026-12-02T08:40:00Z',retryAt:'2026-12-02T08:50:00Z'})
 h.finish(success.flights[0].id,{now:'2026-12-02T08:40:00Z'})
 const event=h.events[1]
 assert.deepEqual(new Set(h.project(event).observations.map(row=>row.taskId)),new Set(['one','two']))
 h.tasks.get('one').contextRevision++
 assert.deepEqual(h.project(event).observations.map(row=>row.taskId),['two'])
 const other=h.claim([two.id],{now:nextAt,nextAt:'2026-12-02T10:00:00Z',retryAt:'2026-12-02T09:10:00Z'})
 h.tasks.get('two').control='paused'
 h.finish(other.flights[0].id,{now:nextAt,cursor:'new-while-paused'})
 assert.equal(h.events.length,2)
 assert.equal(h.query('get',{watchId:two.id}).cursor,'external-version-2')
 assert.equal(h.project(event).observations.length,0)
})

test('startup recovery records an interrupted read without replaying it or advancing its cursor',async t=>{
 const h=ledger(t),w=h.add('first',{cursor:'initial'})
 h.claim([w.id],{notifyFailureAfter:1})
 let providerCalls=0,wakes=0
 const service=createExternalProgressJobs({
   ctx:{get:()=>({externalProgressReader(){providerCalls++;throw Error('must not replay')}})},
   command:async(kind,args)=>({result:h.command(kind.split('.').at(-1),{...args,now:observed})}),
   query:async kind=>h.query(kind.split('.').at(-1)),wake:()=>{wakes++},
 })
 await service.recover()
 await service.recover()
 assert.equal(providerCalls,0);assert.equal(wakes,1)
 const current=h.query('get',{watchId:w.id})
 assert.equal(current.cursor,'initial');assert.equal(current.lastCheck.status,'unavailable')
 assert.equal(current.nextAt,retryAt);assert.equal(current.checking,false)
 assert.equal(h.events.length,1)
 await service.close()
})

test('watch refresh only retains a checkpoint for the same task version and condition',t=>{
 const h=ledger(t),watch=h.add('first',{cursor:'old-version'})
 h.tasks.get('first').contextRevision++
 const refreshed=h.command('put',{...watch,taskVersion:[1,1,1],expectedRevision:watch.revision,
   cursor:undefined,waitingFor:'Identify the newly requested candidate'}).watch
 assert.equal(refreshed.cursor,undefined)
 assert.equal(refreshed.current,true)
 assert.deepEqual(h.query('task',{taskId:'first'}).watches.map(w=>w.id),[watch.id])
 assert.deepEqual(h.query('task',{taskId:'first',conversationId:'other'}).watches,[])
})

test('completed same-round reads survive paging and same-scope replacement of a watch',t=>{
 const h=ledger(t),one=h.add('one'),two=h.add('two')
 const roundId='hourly-window'
 const [read]=h.claim([one.id],{roundId}).flights
 const moved=h.command('put',{...one,expectedRevision:one.revision,nextAt:observed}).watch
 assert.equal(moved.checking,true)
 h.finish(read.id)
 assert.equal(h.claim([two.id],{roundId}).flights.length,0)
 assert.deepEqual(h.events.flatMap(event=>h.project(event).observations.map(row=>row.taskId)),['one','two'])
 assert.equal(h.query('get',{watchId:two.id}).cursor,'external-version-2')
 assert.equal(h.claim([two.id],{roundId,now:nextAt,nextAt:'2026-12-02T10:00:00Z',retryAt:'2026-12-02T09:10:00Z'}).flights.length,0)
 assert.equal(h.claim([two.id],{roundId:'next-interval',now:nextAt,nextAt:'2026-12-02T10:00:00Z',retryAt:'2026-12-02T09:10:00Z'}).flights.length,1)
})
test('an older lease cannot use its late evidence to continue but Router can still see it',t=>{
 const h=ledger(t),watch=h.add('one')
 const [flight]=h.claim([watch.id]).flights
 h.tasks.get('one').leaseEpoch++
 h.finish(flight.id)
 assert.equal(h.project(h.events[0]).observations[0].canContinue,false)
 assert.equal(h.project(h.events[0]).evidence,'A new review was posted.')
 h.tasks.get('one').completion={goalDeliveredAt:observed}
 h.tasks.get('one').status='completed'
 assert.deepEqual(h.project(h.events[0]).observations,[])
})

const call=(tool,args={})=>({tool,args})
const lastCall=body=>body.messages.at(-1)?.role==='tool'?body.messages.findLast(message=>message.tool_calls)?.tool_calls?.at(-1)?.function.name:undefined
const workInput=body=>requestText(body).flatMap(text=>{try{const row=JSON.parse(text);return row?.task?.taskId?[row]:[]}catch{return []}}).at(-1)

test('Router registers a generic reader, checks it in the background, and continues only the relevant original task', {timeout:nativeTestTimeout(50000)}, async t=>{
 let source,scope,watchA,watchB,progressEvent,accepted,firstResults=0,watchPage=0,cursor,foreground,watchRound
 const seen=new Set()
 const tmp=await mkdtemp(join(tmpdir(),'night-progress-reader-'))
 t.after(()=>rm(tmp,{recursive:true,force:true}))
 const started=join(tmp,'started'),released=join(tmp,'released'),module=join(tmp,'reader.mjs')
 const fixtureDelivery=new Date(Date.now()+86400000).toISOString(),fixtureReview=new Date(Date.now()+7200000).toISOString()
 const tasks=['external-a','external-b'],sessions=new Map(),continuations=[]
 const backlog=Array.from({length:203},(_,i)=>'wait-fixture-'+i)
 const h=await residentRouterHost(t,body=>{
  const input=requestEnvelope(body,'Router 请求：'),last=lastCall(body)
  if(!input&&!body.tools?.some(tool=>tool.function.name==='resident_router_settle')){
    const work=workInput(body)
    if(!work||last==='task_result')return {text:'Done'}
    const {taskId,sessionId}=work.task
    const set=sessions.get(taskId)??new Set();set.add(sessionId);sessions.set(taskId,set)
    if(work.routerContinuation){continuations.push([taskId,work.routerContinuation[0].text]);return call('task_result',{decision:{action:'complete',summary:'Verified the authorized candidate',evidence:[],limitations:[]}})}
    return call('task_result',{decision:{action:'blocked',summary:'Waiting on external evidence',evidence:[],limitations:[]}})
  }
  if(!input||last==='resident_router_settle')return {text:'Done'}
  const row=input.events[0],settle=()=>call('resident_router_settle',{operationId:'settle:'+row.id,eventIds:input.events.map(row=>row.id),
    ...row.selfCheck?.followUpPlanId?{followUpDecisions:[{eventId:row.id,decision:'unresolved',
      reason:'The exact candidate acceptance is not yet known; the background reader may report a changed result.'}]}:{}})
  const result=()=>JSON.parse(body.messages.at(-1).content)
  if(row.kind==='source.message'&&!source){
    source=row.source
    return call('resident_task_plan',{operationId:'prepare',sourceId:source.sourceId,messageVersion:source.version,dependencies:[],
      tasks:tasks.map(taskId=>({taskId,title:taskId,objective:'Verify '+taskId,requirements:[],handoff:'Check only the authorized fixture.',deliveryAt:fixtureDelivery,followUpAt:fixtureReview,
        ...taskId===tasks[0]?{nextStep:{action:'Check agreed external candidate',owner:'Router',expectedAt:new Date(Date.now()-1000).toISOString(),estimated:false,waitKind:'scheduled'}}:{}}))})
  }
  if(row.kind==='source.message'&&row.source.messageId==='another-user-message'){
    if(last==='resident_router_reply')return settle()
    foreground='Foreground reply before the reader exits.'
    return call('resident_router_reply',{operationId:'foreground',sourceId:row.sourceId,messageVersion:row.messageVersion,text:foreground})
  }
  if(row.kind==='task.completed'&&row.taskEvent.result.action==='blocked'){firstResults++;return settle()}
  if(row.kind==='router.self-check'&&(row.selfCheck.watchOnly||row.selfCheck.taskIds.includes(tasks[0]))){
    if(watchRound&&watchRound!==row.id)return settle()
    watchRound=row.id
    if(!last)return call('resident_external_progress_readers')
    if(last==='resident_external_progress_readers'||last==='resident_external_progress_put'&&!watchA){
      const put=(taskId,waitingFor)=>call('resident_external_progress_put',{operationId:'put:'+taskId,taskId,key:'candidate',reader:'fixture-reader',
        target:'scope-confirmed-object',waitingFor,nextAt:observed,taskVersion:[1,1,0],expectedRevision:0})
      if(last==='resident_external_progress_readers'){
        assert.equal(result().readers[0].id,'fixture-reader')
        return put(tasks[0],'Wait until candidate A is ready')
      }
      watchA=result().watch.id
      return put(tasks[1],'Wait until candidate B is ready')
    }
    if(last==='resident_external_progress_put'){watchB=result().watch.id;return call('resident_external_progress_query')}
    if(last==='resident_external_progress_query'){
      const page=result()
      cursor=page.nextCursor
      const time=new Date(Date.now()+3600000).toISOString()
      assert.equal(page.watches.length,watchPage===0?200:5)
      return call('resident_external_progress_check',{operationId:'check-page-'+watchPage,
        watchIds:page.watches.map(item=>item.id),nextAt:time,retryAt:time,notifyFailureAfter:2})
    }
    if(last==='resident_external_progress_check'){
      assert.equal(result().accepted,watchPage===0?200:5)
      if(cursor){watchPage++;return call('resident_external_progress_query',{cursor})}
    }
    return settle()
  }
  if(row.kind==='router.external-progress.completed'){
    const progress=input.events.filter(event=>event.kind==='router.external-progress.completed')
    for(const event of progress){
      for(const item of event.externalProgress.observations)seen.add(item.watchId)
      assert.equal(event.externalProgress.evidence,'Candidate A is ready; candidate B still needs sign-off.')
      assert.ok(event.externalProgress.observations.length<=100)
    }
    if(last==='resident_task_action'){accepted=result();return settle()}
    progressEvent=row
    const actionable=progress.find(event=>event.externalProgress.observations.some(item=>item.watchId===watchA&&item.canContinue))
    if(!actionable||accepted)return settle()
    return call('resident_task_action',{operationId:'continue-a',taskId:tasks[0],kind:'reopen',sameGoal:true,
      externalProgressEventId:actionable.id,watchId:watchA,expectedRequirementRevision:1,expectedControlRevision:1,
      continuation:'Verify ready candidate A; candidate B is not part of this task.'})
  }
  return settle()
 },{config:{globalRouter:true}})
 scope=h.host.ctx.channels.identity(channelMessage('external-evidence')).sessionId
 await writeFile(module,`import {appendFileSync,existsSync} from 'node:fs'
 export function readExternalProgress(input,options){
   if(input.conversationId!==options.scope||input.target!=='scope-confirmed-object')throw Error('Unexpected scope')
   appendFileSync(options.started,'read\\n')
   const deadline=Date.now()+15000
   while(!existsSync(options.released)&&Date.now()<deadline){}
   if(!existsSync(options.released))return {complete:false}
   return {complete:true,cursor:'fixture-v2',evidence:'Candidate A is ready; candidate B still needs sign-off.'}
 }`)
 h.host.ctx.channels.registerExternalProgressReader('fixture-reader',{target:'A fixture object ID',concurrency:1,
   module:pathToFileURL(module).href,options:{scope,started,released}})
 await h.receive(channelMessage('external-evidence'))
 await h.service.whenIdle()
 assert.ok(firstResults>=1)
 const row=await h.query('router.get',{conversationId:scope})
 const gate='wait-on-independent-dependency'
 const command=(kind,args)=>h.store.command({id:'gate:'+kind,kind,args})
 await command('router.plan',{conversationId:scope,generation:row.generation,sourceId:source.sourceId,
   messageVersion:source.version,operationId:'fixture-gate',tasks:[{taskId:gate,objective:'Wait for an unrelated dependency'}],dependencies:[]})
 if((await h.query('task.get',{taskId:gate})).workspaceInitialization?.state==='pending')
   await initializeMemoryTaskWorkspace(h.store,h.host.ctx.runtimePaths.workspaces,gate)
 const parked=(await command('task.claim',{taskId:gate})).result
 const wait={action:'wait',summary:'Waiting for unrelated fixture data',until:new Date(Date.now()+86400000).toISOString()}
 await command('task.wait',{binding:parked.binding,...wait,decision:wait})
 await command('wake.ack',{binding:parked.binding,wakeIds:parked.wakeIds})
 await command('task.drained',{binding:parked.binding})
 for(let i=0;i<backlog.length;i+=29){
   const batch=backlog.slice(i,i+29)
   await h.store.command({id:'seed:'+i,kind:'router.plan',args:{
     conversationId:scope,generation:row.generation,sourceId:source.sourceId,messageVersion:source.version,operationId:'seed:'+i,
     tasks:batch.map(taskId=>({taskId,title:taskId,objective:'Wait for independent confirmation'})),
     dependencies:batch.map(taskId=>({taskId,prerequisiteTaskId:gate,condition:'Wait for a separate verification'})),
   }})
   for(const taskId of batch)await h.store.command({id:'seed-watch:'+taskId,kind:'router.external-progress.put',args:{
     conversationId:scope,generation:row.generation,taskId,key:'same-object',reader:'fixture-reader',target:'scope-confirmed-object',
     waitingFor:'Await the other candidate',nextAt:observed,taskVersion:[1,1,0],expectedRevision:0,
   }})
 }
 await h.service.routerSelfCheck(Date.now())
 const clock=await h.query('router.self-check.clock')
 await h.service.routerSelfCheck(clock.nextAt)
 await eventually(()=>existsSync(started),'a synchronous adapter starts in a separate process')
 await h.service.whenIdle()
 try{
  await h.receive(channelMessage('another-user-message',{text:'Foreground fixture'}))
  await h.service.whenIdle()
  assert.equal(progressEvent,undefined)
  assert.ok(h.sent.some(row=>row.text===foreground),'an actual channel reply is delivered before the reader can finish')
 }finally{await writeFile(released,'go')}
 await eventually(()=>continuations.length===1,'Router resumes the original Work after the external read')
 await h.service.whenIdle()
 await eventually(()=>seen.size===205,'all 205 observations arrive in bounded receipts')
 assert.equal(accepted.result.task.taskId,tasks[0])
 assert.equal(readFileSync(started,'utf8'),'read\n')
 assert.deepEqual(continuations,[[tasks[0],'Verify ready candidate A; candidate B is not part of this task.']])
 assert.deepEqual([...sessions.values()].map(set=>set.size),[1,1])
 assert.equal((await h.query('task.get',{taskId:tasks[1]})).runSequence,1)
 assert.equal(h.sent.length,1)
})

for(const [recurring,restartOnly] of [[false,false],[true,false],[false,true]])test(restartOnly?'an isolated review closes only its Work; original result and callback evidence survive Router restart':recurring?'Router checks real external progress at the planned waiting date without a separately scheduled reassessment':'at its deadline Router sends a fresh Work to find replacement evidence with no external reader', {timeout:nativeTestTimeout(50000)},async t=>{
 const parent='deliver-today',helper='find-replacement'
 const fixtureDelivery=new Date(Date.now()+86400000).toISOString()
 const fixtureReview=new Date(Date.now()-1000).toISOString()
 let originalFinished=false,continuation,planned=false,reply,originalSource
 let completionCommandId,closedRounds=0,helperReceipt
 const h=await residentRouterHost(t,body=>{
  const input=requestEnvelope(body,'Router 请求：'),last=lastCall(body)
  if(!input&&!body.tools?.some(tool=>tool.function.name==='resident_router_settle')){
   const work=workInput(body)
   if(!work||last==='task_result')return {text:'Done'}
   if(work.task.taskId===helper)return call('task_result',{decision:{action:'complete',summary:'Current work moved to a replacement candidate',evidence:['replacement proof'],limitations:[]}})
   if(work.routerContinuation){
    continuation=work.routerContinuation[0].text
    return call('task_result',{decision:{action:'complete',summary:'Accepted the replacement and completed the original delivery',evidence:['replacement proof'],limitations:[]}})
   }
   return call('task_result',{decision:{action:'blocked',summary:'The old candidate has stopped',evidence:[],limitations:[]}})
  }
  if(!input||last==='resident_router_settle')return {text:'Done'}
  const row=input.events[0]
  const settle=()=>call('resident_router_settle',{operationId:'settle:'+row.id,eventIds:input.events.map(row=>row.id)})
  if(row.kind==='source.message'&&row.source.messageId==='accept-fixture'){
   if(!last)return call('resident_task_delivered',{eventId:row.id,taskId:parent,completionCommandId})
   return call('resident_router_settle',{operationId:'accept-fixture',eventIds:[row.id],
    noTaskDispositions:[{eventId:row.id,sourceQuote:row.source.text,outcome:'handled-inline',reason:'Confirmed delivery of the verified result.'}]})
  }
  if(row.kind==='source.message'&&!last){originalSource=row;return call('resident_task_plan',{operationId:'assign',sourceId:row.sourceId,messageVersion:row.messageVersion,
   dependencies:[],tasks:[{taskId:parent,title:'Deliver today',objective:'Deliver the verified candidate',requirements:['Verify the actual candidate'],
    handoff:'Verify the latest candidate and deliver it.',deliveryAt:fixtureDelivery,nextStep:{action:'Verify the candidate',owner:'Work',expectedAt:fixtureDelivery,estimated:false,waitKind:'scheduled'}}]})}
  if(row.kind==='task.completed'&&row.taskId===parent&&row.taskEvent.result.action==='blocked'){
   originalFinished=true
   if(!last)return call('resident_progress_follow_up',{operationId:'set-review-time',taskId:parent,taskVersion:[1,1,0],...recurring?{}:{nextAt:fixtureReview},nextStep:{action:'Find replacement evidence',owner:'Router',expectedAt:fixtureReview,estimated:true,waitingFor:'The original candidate stopped',waitKind:'scheduled'}})
   return settle()
  }
  if(row.kind==='router.self-check'){
   if(!last&&completionCommandId){closedRounds++;return settle()}
   if(!last)return call('resident_self_check_tasks',{eventId:row.id})
   if(last==='resident_self_check_tasks'&&!planned){
    const {tasks}=JSON.parse(body.messages.at(-1).content)
    const item=tasks.find(task=>task.taskId===parent)
    assert.equal(item.deliveryAt,fixtureDelivery)
    assert.equal(item.reassessAt,fixtureReview)
    assert.equal(item.nextStep.action,'Find replacement evidence')
    planned=true
    return call('resident_task_plan',{operationId:'reassess',selfCheck:{eventId:row.id,taskId:parent,
     expectedRequirementRevision:1,expectedControlRevision:1,progressReassessment:true},dependencies:[],
     tasks:[{taskId:helper,title:'Find current candidate',objective:'Find current evidence, including a possible replacement',requirements:[],
      handoff:'Read current authorized sources to find the replacement. Report the facts to Router without taking over delivery.',workRole:'investigation',reportsFinal:false}]})
   }
   return settle()
  }
  if(row.kind==='router.external-progress.completed'){
   const fresh=row.externalProgress.reassessment
   assert.equal(fresh.taskId,parent)
   assert.equal(row.externalProgress.internalWorkTaskId,helper)
   assert.equal(row.externalProgress.followUpDispositionRequired,true)
   helperReceipt={eventId:row.id,conversationId:input.conversationId}
   assert.equal(row.externalProgress.evidence.summary,'Current work moved to a replacement candidate')
   if(last==='resident_task_close')return restartOnly
    ?call('resident_router_settle',{operationId:'keep-parent-after-internal-review',eventIds:[row.id],followUpDecisions:[
      {eventId:row.id,decision:'waiting',reason:'The isolated proof is recorded; the original candidate still requires its real acceptance.'}]})
    :settle()
   if(restartOnly||last==='resident_task_action')return call('resident_task_close',{eventId:row.id,taskId:helper,
    taskVersion:[1,1,0],reason:'Fresh investigation evidence received; no remaining work in this subtask.'})
   return call('resident_task_action',{operationId:'continue-after-discovery',taskId:parent,kind:'reopen',sameGoal:true,externalProgressEventId:row.id,
    expectedRequirementRevision:1,expectedControlRevision:1,continuation:'Verify and deliver the replacement candidate.'})
  }
  if(row.kind==='task.completed'&&row.taskId===parent&&row.taskEvent.result.action==='complete'){
   if(!last){
    reply='已验证并交付替代结果。'
    return call('resident_router_reply',{operationId:'one-delivery',sourceId:originalSource.sourceId,messageVersion:originalSource.messageVersion,
     text:reply,outcomeEventId:row.taskEventId,replyPurpose:'task-update'})
   }
  }
  return settle()
 },{config:{globalRouter:true}})
 await h.receive(channelMessage('delivery-deadline',{text:'Please deliver the verified candidate by the stated deadline.'}))
 await h.service.whenIdle()
 assert.equal(originalFinished,true)
 await h.service.routerSelfCheck(Date.now())
 const clock=await h.query('router.self-check.clock')
 await h.service.routerSelfCheck(clock.nextAt)
 if(restartOnly){
  await eventually(async()=>(await h.query('task.get',{taskId:helper}))?.status==='closed','only the isolated Work is closed')
  await h.service.whenIdle()
  const before=await h.query('task.get',{taskId:parent})
  assert.equal(before.status,'completed')
  assert.equal(before.completion.result.action,'blocked')
  assert.equal(before.completion.goalDeliveredAt,undefined)
  assert.equal(h.sent.length,0)
  await h.restart()
  await h.service.whenIdle()
  const after=await h.query('task.get',{taskId:parent})
  assert.equal(after.status,before.status)
  assert.equal(after.sessionId,before.sessionId)
  assert.equal(after.runSequence,before.runSequence)
  assert.deepEqual(after.completion,before.completion)
  assert.equal((await h.query('task.get',{taskId:helper})).status,'closed')
  const [callback]=await h.query('router.batch-events',{conversationId:helperReceipt.conversationId,eventIds:[helperReceipt.eventId]})
  assert.equal(callback.state,'consumed')
  assert.equal(callback.externalProgress.reassessment.taskId,parent)
  assert.equal(callback.externalProgress.evidence.summary,'Current work moved to a replacement candidate')
  assert.equal(callback.externalProgress.internalWorkTaskId,undefined,'a consumed callback does not grant permission to close again')
  const [proof]=after.internalReviewEvidence
  assert.equal(proof.taskId,helper)
  assert.equal(proof.eventId,helperReceipt.eventId)
  assert.equal(proof.completionCommandId,(await h.query('task.get',{taskId:helper})).completion.commandId)
  assert.deepEqual(proof.taskVersion,[before.requirementRevision,before.controlRevision,before.contextRevision??0])
  assert.equal(h.sent.length,0)
  return
 }
 await eventually(()=>continuation,'the replacement evidence returns to Router and continues the original Work')
 await h.service.whenIdle()
 assert.equal(continuation,'Verify and deliver the replacement candidate.')
 assert.equal((await h.query('task.get',{taskId:parent})).completion.result.summary,'Accepted the replacement and completed the original delivery')
 assert.equal(h.sent.filter(message=>message.text===reply).length,1,'only the original task is delivered')
 const finishedHelper=await h.query('task.get',{taskId:helper})
 assert.equal(finishedHelper.status,'closed')
 assert.ok(finishedHelper.completion.internalSettledAt)
 assert.equal(finishedHelper.completion.goalDeliveredAt,undefined)
 const finishedParent=await h.query('task.get',{taskId:parent})
 assert.equal(finishedParent.completion.goalDeliveredAt,undefined)
 assert.ok(helperReceipt)
 completionCommandId=finishedParent.completion.commandId
 await h.receive(channelMessage('accept-fixture',{text:'I received and accept the verified replacement.'}))
 await h.service.whenIdle()
 assert.ok((await h.query('task.get',{taskId:parent})).completion.goalDeliveredAt)
 closedRounds=0
 for(let i=0;i<3;i++){
  const {nextAt:due}=await h.query('router.self-check.clock')
  await h.service.routerSelfCheck(due)
  await h.service.whenIdle()
 }
 assert.equal(closedRounds,0,'settled delivery did not wake Router on later minute ticks')
 assert.ok((await h.query('task.get',{taskId:parent})).completion.goalDeliveredAt)
 assert.equal(h.sent.filter(message=>message.text===reply).length,1)
})

test('bulk receipts apply in bounded chunks, yield to the foreground and recover without re-reading',async t=>{
 const h=ledger(t),roundId='busy-round'
 const ids=Array.from({length:4000},(_,i)=>h.add('bulk-'+i).id)
 let flight
 for(let start=0;start<ids.length;start+=200){
   const {flights}=h.claim(ids.slice(start,start+200),{roundId})
   if(!start)[flight]=flights
   else assert.equal(flights.length,0)
 }
 h.command('finish',{flightId:flight.id,status:'complete',cursor:'read-once',evidence:'Bulk result'})
 assert.equal(h.events.length,0)
 assert.equal(h.command('drain',{flightId:flight.id}).more,true)
 assert.equal(h.events[0].externalProgress.observations.length,100)
 let applied=0,foregroundRan=false
 const service=createExternalProgressJobs({
   ctx:{get:()=>({externalProgressReader(){assert.fail('recovery must not open the reader again')}})},
   command:async(kind,args)=>{
     const action=kind.split('.').at(-1)
     if(action==='drain'){
       applied++
       if(applied===1)setImmediate(()=>{foregroundRan=true})
       if(applied>1)assert.equal(foregroundRan,true)
     }
     return {result:h.command(action,{...args,now:observed})}
   },
   query:async kind=>h.query(kind.split('.').at(-1)),wake:()=>{},
 })
 await service.recover()
 assert.equal(applied,39)
 assert.equal(h.query('pending').length,0)
 assert.equal(h.events.flatMap(event=>h.project(event).observations).length,4000)
 assert.ok(h.events.every(event=>Buffer.byteLength(JSON.stringify(event))<32*1024))
 assert.ok(h.events.every(event=>event.externalProgress.evidence==='Bulk result'))
 await service.close()
})

test('built-in Web channel advertises and reads only known messages using a read-only subprocess',async t=>{
 const root=await mkdtemp(join(tmpdir(),'night-web-progress-'))
 const ledger=await openWebLedger(root)
 t.after(async()=>{ledger.close();await rm(root,{recursive:true,force:true})})
 const h=await residentRouterHost(t,()=>({text:'Done'}),{config:{globalRouter:true}})
 const service=h.host.ctx.channels
 const transport=ledger.transport('web-progress','alice')
 service.registerTransport('web-progress',transport)
 const input={...channelMessage('own',{type:'chat',channelId:'web-progress',conversationId:'own'})}
 ledger.reserve({requestId:'own',conversationId:'own',groupId:'own',text:'WEB observed fact',senderId:'alice',channelId:'web-progress'})
 ledger.settle('own','accepted')
 ledger.reserve({requestId:'outside',conversationId:'other',groupId:'other',text:'private outside fact',senderId:'bob',channelId:'web-progress'})
 ledger.settle('outside','accepted')
 const {sessionId}=await service.registerConversation(input)
 assert.ok(service.externalProgressReaders(sessionId).some(r=>r.id==='channel-message'))
 const reader=service.externalProgressReader('channel-message',sessionId)
 const read=target=>service.readChannelProgress(sessionId,reader,channel=>readInProgressProcess(reader,{target,channel},AbortSignal.timeout(8000)))
 assert.equal((await read('own')).evidence,'WEB observed fact')
 assert.deepEqual(await read('outside'),{complete:false})
 assert.equal(service.externalProgressReader('channel-message','unregistered'),undefined)
 const foreign=await service.registerConversation({...input,senderId:'bob',messageId:'foreign'})
 assert.equal(service.externalProgressReader('channel-message',foreign.sessionId),undefined)
})

test('DingTalk background reader uses the existing exact, read-only CLI operation', {skip:process.platform==='win32'},async t=>{
 const root=await mkdtemp(join(tmpdir(),'night-dws-progress-'))
 t.after(()=>rm(root,{recursive:true,force:true}))
 const executable=join(root,'fake-dws')
 await writeFile(executable,`#!${process.execPath}
 const args=process.argv.slice(2);
 if(!args.includes('chat')||!args.includes('+messages-mget')||args.includes('--yes'))process.exit(1);
 const messageId=args[args.indexOf('--msg-ids')+1];
 const messages=[{messageId,conversationId:'group-fixture',text:'DingTalk observed fact'}];
 console.log(JSON.stringify({complete:true,hasMore:false,failedCount:0,failures:[],foundCount:1,notFoundMessageIds:[],messages}));
 `,{mode:0o700})
 const channel={channelId:'dws-fixture',type:'chat-room',conversationId:'group-fixture'}
 const reader={module:new URL('../src/channels/plugins/dingtalk-progress-reader.js',import.meta.url).href,
   options:{...channel,executable,profile:'fixture',cwd:root,paths:{temp:root},accountMode:'system'}}
 assert.equal((await readInProgressProcess(reader,{target:'exact-123',channel},AbortSignal.timeout(8000))).evidence,'DingTalk observed fact')
 assert.deepEqual(await readInProgressProcess(reader,{target:'exact-123',channel:{...channel,conversationId:'outside'}},AbortSignal.timeout(8000)),{complete:false})
})

test('late cached evidence is not refreshed by a new lease from the other path',t=>{
 const h=ledger(t),first=h.add('task'),second=h.add('task',{key:'second'}),independent=h.add('other')
 const task=h.tasks.get('task')
 task.leaseClaimedAt='2026-12-02T07:50:00.000Z'
 h.tasks.get('other').leaseClaimedAt=task.leaseClaimedAt
 const roundId='evidence-before-the-new-lease'
 const [read]=h.claim([first.id],{roundId}).flights
 h.finish(read.id)
 // The external read has not been consumed. The independent Work path moved the parent.
 task.leaseEpoch++
 task.leaseClaimedAt='2026-12-02T08:05:00.000Z'
 assert.equal(h.claim([second.id,independent.id],{roundId,now:'2026-12-02T08:10:00.000Z'}).flights.length,0)
 const event=h.project(h.events[1])
 assert.equal(event.evidence,'A new review was posted.')
 assert.deepEqual(Object.fromEntries(event.observations.map(row=>[row.taskId,row.canContinue])),{task:false,other:true})
})

test('cold Router receives and replies before the saved progress backlog drains',{timeout:nativeTestTimeout(50000)},async t=>{
 const held=Promise.withResolvers()
 const taskId='cold-progress-work'
 const answer='Foreground reply after restart.'
 let scope,flightId,drainCalls=0,returned,restored,oldEvidence
 const h=await residentRouterHost(t,body=>{
   const input=requestEnvelope(body,'Router 请求：'),last=lastCall(body)
   if(!input&&!body.tools?.some(tool=>tool.function.name==='resident_router_settle')){
     if(workInput(body)&&last!=='task_result')return call('task_result',{decision:{action:'blocked',summary:'Waiting on the progress reader',evidence:[],limitations:[]}})
     return {text:'Done'}
   }
   if(!input||last==='resident_router_settle')return {text:'Done'}
   const row=input.events[0]
   if(row.kind==='source.message'&&!last){
     if(row.source.messageId==='cold-progress-original')return call('resident_task_plan',{operationId:'start-old-work',sourceId:row.sourceId,
       messageVersion:row.messageVersion,dependencies:[],tasks:[{taskId,title:'Waiting Work',objective:'Verify updated evidence',requirements:[],handoff:'Verify updated evidence.'}]})
     if(row.source.messageId==='cold-progress-foreground')return call('resident_router_reply',{operationId:'reply-before-drain',sourceId:row.sourceId,
       messageVersion:row.messageVersion,text:answer})
   }
   if(row.kind==='router.external-progress.completed')oldEvidence=row.externalProgress.evidence
   return call('resident_router_settle',{operationId:'settle:'+row.id,eventIds:input.events.map(event=>event.id)})
 },{config:{globalRouter:true},wrapStore:store=>({
   ...store,async command(c){
     if(c.kind==='router.external-progress.drain'&&c.args.flightId===flightId){
       drainCalls++
       await held.promise
     }
     return store.command(c)
   },
 })})
 await h.receive(channelMessage('cold-progress-original'))
 await h.service.whenIdle()
 scope=h.host.ctx.channels.identity(channelMessage('cold-progress-original')).sessionId
 const now=new Date().toISOString(),later=new Date(Date.now()+3600000).toISOString()
 const generation=(await h.query('router.get',{conversationId:scope})).generation
 const op=(name,args)=>h.store.command({kind:'router.external-progress.'+name,id:'cold-fixture:'+name,args:{conversationId:scope,generation,...args}})
 const item=(await op('put',{taskId,key:'reply',reader:'test-reader',target:'test-target',waitingFor:'Wait for updated evidence',
   nextAt:now,taskVersion:[1,1,0],expectedRevision:0})).result.watch
 const [read]=(await op('claim',{watchIds:[item.id],now,nextAt:later,retryAt:later,notifyFailureAfter:1})).result.flights
 flightId=read.id
 await op('finish',{flightId,now,status:'complete',cursor:'saved-result',evidence:'Evidence saved before restart'})
 const restart=h.restart({waitForRouter:false,restoreIdleRouters:true}).then(()=>{restored=true},error=>{returned=error})
 try{
   await eventually(()=>drainCalls===1||returned,'cold recovery reaches the gated saved write')
   if(returned)throw returned
   await eventually(()=>restored||returned,'cold readiness returns while the saved write is gated')
   if(returned)throw returned
   await h.service.recover({waitForRouter:false})
   assert.equal(drainCalls,1,'periodic recovery joins the existing run rather than draining twice')
   await h.receive(channelMessage('cold-progress-foreground'))
   await eventually(()=>h.sent.some(message=>message.text===answer),'foreground reply before backlog completes')
   assert.equal(oldEvidence,undefined)
   assert.deepEqual(await h.query('router.external-progress.pending'),[flightId])
 }finally{
   held.resolve()
   await restart
 }
 await eventually(()=>oldEvidence==='Evidence saved before restart','the saved evidence is delivered after the foreground')
 assert.equal(drainCalls,1)
 assert.deepEqual(await h.query('router.external-progress.pending'),[])
 assert.equal(h.sent.filter(message=>message.text===answer).length,1)
})

test('closing background recovery releases the store only after the active receipt batch ends',async ()=>{
 const entered=Promise.withResolvers(),release=Promise.withResolvers()
 let drains=0,closed=false
 const service=createExternalProgressJobs({ctx:{get:()=>({})},
   query:async()=>['first','leave-for-restart'],
   command:async(kind)=>{
     if(kind.endsWith('.finish'))return {result:{stored:true}}
     assert.ok(kind.endsWith('.drain'))
     drains++
     entered.resolve()
     await release.promise
     return {result:{more:true,notifications:[]}}
   },wake:()=>{},
 })
 const pending=service.recover()
 await entered.promise
 const closing=service.close().then(()=>{closed=true})
 try{
   await new Promise(resolve=>setImmediate(resolve))
   assert.equal(closed,false)
 }finally{release.resolve()}
 await Promise.all([pending,closing])
 assert.equal(drains,1,'leave undispatched receipt batches durable for the next boot')
 await service.recover()
 assert.equal(drains,1,'closed services do not restart background recovery')
})

test('shutdown rejects checks still reading their receipts before they can claim work',async ()=>{
 const entered=Promise.withResolvers(),release=Promise.withResolvers()
 const writes=[]
 let closed=false
 const service=createExternalProgressJobs({ctx:{get:()=>({})},wake:()=>{},
   async query(kind){assert.equal(kind,'receipt.get');entered.resolve();await release.promise},
   async command(kind){writes.push(kind);assert.fail('unclaimed work must not write')},
 })
 const args={operationId:'before-close',conversationId:'scope',watchIds:['watch']}
 const check=assert.rejects(service.submit(args),{code:'ROUTER_PROGRESS_CLOSED'})
 await entered.promise
 const closing=service.close().then(()=>{closed=true})
 try{
   await assert.rejects(service.submit({...args,operationId:'after-close'}),{code:'ROUTER_PROGRESS_CLOSED'})
   assert.equal(closed,false)
 }finally{release.resolve()}
 await Promise.all([check,closing])
 assert.deepEqual(writes,[])
})

test('shutdown joins a claim already writing and leaves the committed flight for recovery',async ()=>{
 const entered=Promise.withResolvers(),release=Promise.withResolvers()
 const order=[]
 const service=createExternalProgressJobs({ctx:{get:()=>({externalProgressReader(){assert.fail('do not launch during shutdown')}})},
   wake:()=>assert.fail('closing must not wake Router'),query:async()=>undefined,
   async command(kind){
     assert.equal(kind,'router.external-progress.claim')
     order.push('claim-start')
     entered.resolve()
     await release.promise
     order.push('claim-committed')
     return {result:{flights:[{id:'committed-flight',reader:'reader',conversationId:'scope'}],notifications:[],skipped:[]}}
   },
 })
 const accepted=service.submit({operationId:'already-writing',conversationId:'scope',watchIds:['watch']})
 await entered.promise
 const closing=service.close().then(()=>order.push('close-complete'))
 try{
   await new Promise(resolve=>setImmediate(resolve))
   assert.deepEqual(order,['claim-start'])
 }finally{release.resolve()}
 assert.equal((await accepted).accepted,1)
 await closing
 await new Promise(resolve=>setImmediate(resolve))
 assert.deepEqual(order,['claim-start','claim-committed','close-complete'])
})
