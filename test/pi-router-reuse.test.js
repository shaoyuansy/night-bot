import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {join} from 'node:path'
import {residentRouterHost,channelMessage,requestEnvelope,requestText,eventually} from './fixtures/resident-router-host.js'
import {nativeTestTimeout} from './fixtures/native-lifecycle.js'

const call=(tool,args)=>({tool,args})
const taskInput=body=>requestText(body).flatMap(text=>{try{const v=JSON.parse(text);return v.task?.taskId?[v]:[]}catch{return []}}).at(-1)
const lastCall=body=>body.messages.at(-1)?.role==='tool'?body.messages.findLast(message=>message.role==='assistant')?.tool_calls?.at(-1)?.function?.name:undefined
const settle=(batch,args={})=>call('resident_router_settle',{operationId:'settle:'+batch.events.map(event=>event.id).join(','),eventIds:batch.events.map(event=>event.id),...args})
const done=(summary,evidence=[])=>call('task_result',{decision:{action:'complete',summary,evidence,limitations:[]}})

for(const mode of ['projection','same-first','same-later','transfer','cancel','restart-omitted','review-omitted'])test('cross-channel task reuse '+({projection:'sends isolated results to both audiences','same-first':'lets Router reply only to the original source for the same person','same-later':'lets Router reply only to the later source for the same person',transfer:'moves the pending replies when another Work takes over the report',cancel:'notifies the other request after the original Work is cancelled','restart-omitted':'preserves undecided replies across restart without repeating Work','review-omitted':'recovers a pending audience after explicit review without repeating the original reply'}[mode]),{timeout:nativeTestTimeout(40000)},async t=>{
  const reviewed=mode==='review-omitted', catchUp=reviewed||mode==='restart-omitted'
  const same=mode.startsWith('same-'),sendA=mode!=='cancel'&&mode!=='same-later',sendB=mode!=='same-first'
  const key='status panel: staging / current / public service availability'
  const privateSource='A-ONLY-source-marker'
  const privateEvidence='A-ONLY-private-evidence'
  const shared='公共状态页确认测试服务可用。'
  const resultId='reusable-a',finalId=mode==='transfer'?'share-verifier':resultId,runs=[],answered=new Set(),requestsB=[]
  let startA,finishA,linked=false,queryChecked=false,omitted=false
  const aStarted=new Promise(resolve=>{startA=resolve}),aFinish=new Promise(resolve=>{finishA=resolve})
  t.after(finishA)
  const h=await residentRouterHost(t,async body=>{
    if(reviewed&&requestText(body).join('\n').includes('NIGHT_ROUTER_OUTCOME_REVIEW'))
      return {text:'{"met":["Public service checked"],"gaps":[]}'}
    const input=requestEnvelope(body,'Router 请求：'),last=lastCall(body)
    if(!input){
      const work=taskInput(body)
      if(!work)return {text:'Idle'}
      assert.equal(work.task.groupId,undefined)
      assert.equal(work.task.conversationId,undefined)
      assert.equal(work.task.ownerActorId,undefined)
      assert.equal(work.task.sourceRefs,undefined)
      assert.deepEqual(work.sources,[])
      if(last==='task_result')return {text:'Work done'}
      if(!runs.includes(work.task.taskId))runs.push(work.task.taskId)
      if(work.task.taskId===resultId){
        startA();await aFinish
        if(mode==='transfer'){
          if(last==='task_peer_request')return call('task_peer_wait',{receiptId:JSON.parse(body.messages.at(-1).content).receiptId})
          if(work.peerMessages?.length||last==='task_peer_wait')return done('Source checked')
          return call('task_peer_request',{role:'verification',requestId:'reuse-verifier',text:'Check public availability and own the final report.'})
        }
        return done('Public service available',[privateEvidence])
      }
      if(work.task.taskId===finalId)return done('Public service available',[privateEvidence])
      return done('Distinct production probe finished')
    }
    if(last==='resident_task_outcome_review')return {text:'Review requested'}
    if(last==='resident_router_settle')return {text:'Router settled'}
    const reuse=input.events.find(row=>row.kind==='router.reuse.result')
    if(reuse){
      requestsB.push(requestText(body).join('\n'))
      assert.ok(!reuse.taskId&&!reuse.taskEvent&&!reuse.taskEventId)
      if(last==='resident_task_reuse_reply')return settle(input)
      if(mode==='cancel'){
        const state=requestText(body).flatMap(text=>text.split('\n')).filter(line=>line.startsWith('[{')).map(line=>{try{return JSON.parse(line)}catch{return []}}).flat().find(row=>row.eventId===reuse.id)
        assert.equal(state?.change,'cancelled')
        assert.equal(state?.text,undefined)
        return call('resident_task_reuse_reply',{eventId:reuse.id,text:'排查已停止，本渠道没有可共享的结论。'})
      }
      return call('resident_task_reuse_reply',{eventId:reuse.id})
    }
    const source=input.events.find(event=>event.kind==='source.message')?.source
    if(source){
      if(['b','c'].includes(source.messageId))requestsB.push(requestText(body).join('\n'))
      if(last==='resident_task_plan'){
        if(source.messageId==='b'){
          assert.equal(JSON.parse(body.messages.at(-1).content).result.status,'reused')
          linked=true
          return call('resident_task_query',{taskId:resultId,detail:'full'})
        }
        if(source.messageId==='c')assert.equal(JSON.parse(body.messages.at(-1).content).result.relatedWork,true)
        return settle(input)
      }
      if(last==='resident_task_query'){
        assert.match(JSON.stringify(body.messages.at(-1)),/ROUTER_TASK_FORBIDDEN/)
        queryChecked=true
        return settle(input)
      }
      if(source.messageId==='cancel'){
        if(last==='resident_task_action')return settle(input)
        return call('resident_task_action',{kind:'control',taskId:resultId,control:'cancelled',expectedRequirementRevision:1,expectedControlRevision:1,
          operationId:'cancel-original',reason:'原提问者要求停止排查',sourceId:source.sourceId,messageVersion:source.version})
      }
      const taskId={a:resultId,b:'must-not-create-b',c:'distinct-c'}[source.messageId]
      return call('resident_task_plan',{operationId:'plan-'+source.messageId,sourceId:source.sourceId,messageVersion:source.version,
        reusableObjective:source.messageId==='c'?key.replace('staging','production'):key,relatedSubject:'public service status panel',
        tasks:[{taskId,title:'Read public status',objective:'Verify service availability',requirements:['Read public status, no write'],handoff:'Verify public service availability from public status.',workRole:'investigation',reportsFinal:true}],dependencies:[]})
    }
    const peer=input.events.find(row=>row.kind==='task.peer.request')
    if(peer&&mode==='transfer'){
      if(last==='resident_task_plan')return settle(input)
      const origin=peer.taskEvent.request
      return call('resident_task_plan',{operationId:'transfer-report',peerRequestEventId:peer.id,sourceId:origin.sourceId,messageVersion:origin.messageVersion,
        dependencies:[],tasks:[{taskId:finalId,title:'Verify the status',objective:'Confirm service availability',requirements:[],
          handoff:'Check the public status and report the complete result.',workRole:'verification',reportsFinal:true}]})
    }
    const outcome=input.events.find(event=>event.kind==='task.completed')
    if(outcome?.taskId===finalId){
      if(reviewed&&!omitted&&!outcome.outcomeAssessment)return call('resident_task_outcome_review',{eventId:outcome.id})
      const state=requestText(body).flatMap(x=>x.split('\n')).find(line=>line.startsWith('{"asOf":')&&line.includes('taskOutcomeReplies'))
      const view=JSON.parse(state),choice=view.reusableOutcomes.find(x=>x.eventId===outcome.id)
      assert.equal(choice.audiences.length,1)
      assert.equal(choice.original.actorId===choice.audiences[0].actorId,same)
      const originalReplyKey=reviewed?outcome.taskEventId:outcome.id
      if(sendA&&!answered.has(originalReplyKey)){
        answered.add(originalReplyKey)
        return call('resident_router_reply',{...view.taskOutcomeReplies[0],replyPurpose:'task-update',text:'原渠道排查完成。'})
      }
      if(catchUp&&!omitted){omitted=true;return settle(input)}
      return settle(input,{sharedOutcomes:[{eventId:outcome.id,replyOriginal:sendA,replies:sendB?[{audienceId:choice.audiences[0].id,text:shared}]:[],
        ...sendB?{}:{skipAudienceIds:[choice.audiences[0].id]}}]})
    }
    if(outcome?.taskId==='distinct-c'&&!answered.has(outcome.id)){
      answered.add(outcome.id)
      const state=requestText(body).flatMap(x=>x.split('\n')).find(line=>line.startsWith('{"asOf":')&&line.includes('taskOutcomeReplies'))
      return call('resident_router_reply',{...JSON.parse(state).taskOutcomeReplies[0],replyPurpose:'task-update',text:'生产环境排查完成。'})
    }
    return settle(input)
  },{config:{globalRouter:true,maxConcurrentTasks:2,...reviewed?{asyncOutcomeAssessment:true}:{}},channelIds:['resident-fixture','another'],transportCapabilities:{quotedReplies:['chat-room'],standaloneMarkdown:true}})
  const a=channelMessage('a',{text:'请检查测试环境公共状态页是否显示服务可用。'+privateSource,conversationName:'A-only title'})
  const b=channelMessage('b',{channelId:same?'resident-fixture':'another',conversationId:'other-room',senderId:same?'alice':'bob',text:'测试环境的公共状态页能确认服务现在可用吗？'})
  const c=channelMessage('c',{channelId:b.channelId,conversationId:b.conversationId,senderId:b.senderId,text:'请检查生产环境公共状态页是否显示服务可用。'})
  await h.receive(a)
  await Promise.race([aStarted,eventually(async()=>runs.includes(resultId),'first execution started')])
  await h.receive(b)
  await eventually(async()=>linked&&queryChecked,'subscriber joined and could not read foreign task')
  await h.receive(c)
  await eventually(async()=>runs.includes('distinct-c'),'different scope dispatched separately')
  assert.ok(h.sent.every(row=>row.replyToMessageId==='c'))
  if(mode==='cancel'){
    await h.receive(channelMessage('cancel',{text:'停止刚才的测试环境公共状态页排查。'}))
    await eventually(async()=>(await h.query('task.get',{taskId:resultId})).control==='cancelled','original Work cancelled')
  }
  finishA()
  await h.service.whenIdle()
  assert.deepEqual(runs.sort(),['distinct-c',resultId,...mode==='transfer'?[finalId]:[]].sort())
  assert.equal(await h.query('task.get',{taskId:'must-not-create-b'}),null)
  const aid=h.host.ctx.channels.identity(a).sessionId,bid=h.host.ctx.channels.identity(b).sessionId
  assert.deepEqual((await h.query('router.work-list',{conversationId:aid})).map(row=>row.taskId).sort(),[resultId,...mode==='transfer'?[finalId]:[]].sort())
  assert.deepEqual((await h.query('router.work-list',{conversationId:bid})).map(row=>row.taskId),['distinct-c'])
  const work=await h.query('task.get',{taskId:resultId})
  assert.equal(work.groupId,null)
  assert.equal(work.conversationId,null)
  assert.equal(work.sourceRefs.length,mode==='cancel'?2:1)
  assert.ok(requestsB.length)
  for(const message of requestsB)assert.doesNotMatch(message,/A-ONLY|A-only title/)
  const expected=[
    ...(sendA?[['resident-fixture','a','原渠道排查完成。']]:[]),
    ...(sendB?[[b.channelId,'b',mode==='cancel'?'排查已停止，本渠道没有可共享的结论。':shared]]:[]),
    [c.channelId,'c','生产环境排查完成。'],
  ]
  if(catchUp){
    if(reviewed){
      // The review runs outside the foreground Router pump. Wait for the
      // reviewed event's durable settlement, not just the original handoff.
      const db=new DatabaseSync(join(h.host.ctx.runtimePaths.state,'tasks.sqlite'),{readOnly:true})
      try{
        const pending=db.prepare(`SELECT 1 FROM dynamic_router_inbox
          WHERE json_extract(body,'$.taskId')=? AND json_extract(body,'$.outcomeReviewRequested')=1
          AND json_extract(body,'$.state')='consumed' AND json_extract(body,'$.reuseDecisionPending')=1
          AND json_type(body,'$.outcomeAssessment.review')='object'`)
        await eventually(()=>!!pending.get(finalId),'reviewed completion durably leaves B undecided')
      }finally{db.close()}
      await h.service.whenIdle()
    }
    assert.equal(h.sent.filter(row=>row.replyToMessageId==='b').length,0)
    assert.equal((await h.query('task.get',{taskId:resultId})).status,'completed')
    await h.restart()
    await h.service.routerSelfCheck((await h.query('router.self-check.clock')).nextAt)
    await h.service.whenIdle()
    assert.deepEqual(runs.sort(),['distinct-c',resultId].sort())
  }
  assert.deepEqual(h.sent.map(({channelId,replyToMessageId,text})=>[channelId,replyToMessageId,text]).sort(),expected.sort())
  await h.restart();await h.service.whenIdle()
  if(same||reviewed){
    await h.service.routerSelfCheck((await h.query('router.self-check.clock')).nextAt)
    await h.service.whenIdle()
  }
  assert.equal(h.sent.length,expected.length)

})
