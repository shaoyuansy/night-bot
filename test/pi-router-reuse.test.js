import test from 'node:test'
import assert from 'node:assert/strict'
import {residentRouterHost,channelMessage,requestEnvelope,requestText,eventually} from './fixtures/resident-router-host.js'
import {nativeTestTimeout} from './fixtures/native-lifecycle.js'

const call=(tool,args)=>({tool,args})
const taskInput=body=>requestText(body).flatMap(text=>{try{const v=JSON.parse(text);return v.task?.taskId?[v]:[]}catch{return []}}).at(-1)
const lastCall=body=>body.messages.at(-1)?.role==='tool'?body.messages.findLast(message=>message.role==='assistant')?.tool_calls?.at(-1)?.function?.name:undefined
const settle=(batch,args={})=>call('resident_router_settle',{operationId:'settle:'+batch.events.map(event=>event.id).join(','),eventIds:batch.events.map(event=>event.id),...args})
const done=(summary,evidence=[])=>call('task_result',{decision:{action:'complete',summary,evidence,limitations:[]}})

for(const mode of ['projection','fallback','cancel'])test('cross-channel task reuse '+({projection:'sends isolated results to both audiences',fallback:'returns a safe no-shareable-result notice',cancel:'notifies the other request after the original Work is cancelled'}[mode]),{timeout:nativeTestTimeout(40000)},async t=>{
  const publish=mode==='projection'
  const key='status panel: staging / current / public service availability'
  const privateSource='A-ONLY-source-marker'
  const privateEvidence='A-ONLY-private-evidence'
  const shared='公共状态页确认测试服务可用。'
  const resultId='reusable-a',runs=[],answered=new Set(),requestsB=[]
  let startA,finishA,linked=false,queryChecked=false,privateRejected=false
  const aStarted=new Promise(resolve=>{startA=resolve}),aFinish=new Promise(resolve=>{finishA=resolve})
  t.after(finishA)
  const h=await residentRouterHost(t,async body=>{
    const input=requestEnvelope(body,'Router 请求：'),last=lastCall(body)
    if(!input){
      const work=taskInput(body)
      if(!work)return {text:'Idle'}
      if(last==='task_result')return {text:'Work done'}
      runs.push(work.task.taskId)
      if(work.task.taskId===resultId){startA();await aFinish;return done('Public service available', [privateEvidence])}
      return done('Distinct production probe finished')
    }
    if(last==='resident_router_settle'){
      if(!body.messages.at(-1)?.content?.includes('ROUTER_REUSE_PROJECTION_INVALID'))return {text:'Router settled'}
      privateRejected=true
    }
    const reuse=input.events.find(row=>row.kind==='router.reuse.result')
    if(reuse){
      requestsB.push(requestText(body).join('\n'))
      assert.ok(!reuse.taskId&&!reuse.taskEvent&&!reuse.taskEventId)
      if(last==='resident_task_reuse_reply')return settle(input)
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
    const outcome=input.events.find(event=>event.kind==='task.completed')
    if(outcome?.taskId===resultId){
      if(!answered.has(outcome.id)){
        answered.add(outcome.id)
        const state=requestText(body).flatMap(x=>x.split('\n')).find(line=>line.startsWith('{"asOf":')&&line.includes('taskOutcomeReplies'))
        const view=JSON.parse(state)
        assert.deepEqual(view.reusableOutcomes,[outcome.id])
        return call('resident_router_reply',{...view.taskOutcomeReplies[0],replyPurpose:'task-update',text:'原渠道排查完成。'})
      }
      // The ledger rejects literal private evidence before freezing a B projection.
      if(publish&&!privateRejected)return settle(input,{sharedOutcomes:[{eventId:outcome.id,text:privateEvidence}]})
      return settle(input,publish?{sharedOutcomes:[{eventId:outcome.id,text:shared}]}:{})
    }
    return settle(input)
  },{config:{globalRouter:true,maxConcurrentTasks:2},channelIds:['resident-fixture','another'],transportCapabilities:{quotedReplies:['chat-room'],standaloneMarkdown:true}})
  const a=channelMessage('a',{text:'请检查测试环境公共状态页是否显示服务可用。'+privateSource,conversationName:'A-only title'})
  const b=channelMessage('b',{channelId:'another',senderId:'bob',text:'测试环境的公共状态页能确认服务现在可用吗？'})
  const c=channelMessage('c',{channelId:'another',senderId:'bob',text:'请检查生产环境公共状态页是否显示服务可用。'})
  await h.receive(a)
  await Promise.race([aStarted,eventually(async()=>runs.includes(resultId),'first execution started')])
  await h.receive(b)
  await eventually(async()=>linked&&queryChecked,'subscriber joined and could not read foreign task')
  await h.receive(c)
  await eventually(async()=>runs.includes('distinct-c'),'different scope dispatched separately')
  assert.equal(h.sent.length,0)
  if(mode==='cancel'){
    await h.receive(channelMessage('cancel',{text:'停止刚才的测试环境公共状态页排查。'}))
    await eventually(async()=>(await h.query('task.get',{taskId:resultId})).control==='cancelled','original Work cancelled')
  }
  finishA()
  await h.service.whenIdle()
  assert.deepEqual(runs.sort(),['distinct-c',resultId].sort())
  assert.equal(await h.query('task.get',{taskId:'must-not-create-b'}),null)
  const aid=h.host.ctx.channels.identity(a).sessionId,bid=h.host.ctx.channels.identity(b).sessionId
  assert.deepEqual((await h.query('task.list',{groupId:aid})).map(row=>row.taskId),[resultId])
  assert.deepEqual((await h.query('task.list',{groupId:bid})).map(row=>row.taskId),['distinct-c'])
  assert.equal((await h.query('task.get',{taskId:resultId})).sourceRefs.length,mode==='cancel'?2:1)
  assert.equal(privateRejected,publish)
  assert.ok(requestsB.length)
  for(const message of requestsB)assert.doesNotMatch(message,/A-ONLY|A-only title/)
  assert.deepEqual(h.sent.map(({channelId,replyToMessageId,text})=>[channelId,replyToMessageId,text]),[
    ...mode!=='cancel'?[['resident-fixture','a','原渠道排查完成。']]:[],
    ['another','b',publish?shared:mode==='cancel'?'排查已停止，本渠道没有可共享的结论。':'排查已结束，本渠道没有可共享的结论。'],
  ])
  await h.restart();await h.service.whenIdle()
  assert.equal(h.sent.length,mode==='cancel'?1:2)
})
