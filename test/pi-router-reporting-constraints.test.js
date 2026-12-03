import test from 'node:test'
import assert from 'node:assert/strict'
import {residentRouterHost,channelMessage,requestEnvelope,requestText,requestTools,eventually} from './fixtures/resident-router-host.js'
import {nativeTestTimeout} from './fixtures/native-lifecycle.js'

const call=(tool,args)=>({tool,args})
const latestTool=body=>body.messages.at(-1)?.role==='tool'?body.messages.findLast(row=>row.role==='assistant')?.tool_calls?.at(-1)?.function?.name:undefined
const settle=(events,extra={})=>call('resident_router_settle',{eventIds:events.map(e=>e.id),operationId:'settle:'+events.map(e=>e.id).join(','),...extra})

for(const finish of ['ready','external','long-history','self-check'])test('same-goal continuation retains conditional reporting until '+finish,{timeout:nativeTestTimeout(45000)},async t=>{
 const selfCheckOnly=finish==='self-check'
 const longHistory=finish==='long-history'||selfCheckOnly
 const taskId='conditional-reporting'
 const condition='准备好或确实需要我介入才说。'
 const final=finish==='ready'?'两个格式都已通过。':'格式 B 需要你提供验收样本。'
 const middle='前段。'.repeat(210)+condition+'后段。'.repeat(210)
 let origin,rounds=0,reported=false,pageStage=0,cursor=0,middleRef,settledSilently=false,reviewRequested=false,checkedScope=false
 const h=await residentRouterHost(t,async body=>{
  const texts=requestText(body).join('\n'),last=latestTool(body)
  if(requestTools(body).includes('task_result')){
   if(last==='task_result')return {text:'Done'}
   rounds++
   return call('task_result',{decision:{action:'complete',summary:longHistory||rounds<3?'只完成格式 A。':final,evidence:[],limitations:[]}})
  }
  if(texts.includes('NIGHT_ROUTER_SELF_CHECK_REVIEW'))return {text:JSON.stringify({summary:'格式 B 还没验收，有具体卡点。',limitations:[]})}
  const envelope=requestEnvelope(body,'Router 请求：'),events=envelope?.events
  if(!events||last==='resident_router_settle')return {text:'Done'}
  const scan=selfCheckOnly&&events.find(row=>row.kind==='router.self-check')
  if(scan){
   if(reviewRequested)return settle(events)
   reviewRequested=true
   return call('resident_self_check_review',{eventId:scan.id,taskIds:[taskId]})
  }
  const review=selfCheckOnly&&events.find(row=>row.kind==='router.self-check.completed')
  if(review){
   assert.match(texts,/selfCheckEventId, taskId/)
   if(!checkedScope){
    checkedScope=true
    return call('resident_task_query',{detail:'outcome-sources',selfCheckEventId:review.id,taskId:'unrelated'})
   }
   if(last==='resident_task_query'){
    const value=body.messages.at(-1).content
    if(typeof value==='string'&&value.includes('ROUTER_TASK_FORBIDDEN')){
     assert.equal(cursor,0)
    }else{
     const page=JSON.parse(value)
     assert.equal(page.taskId,taskId)
     if(cursor===0)assert.equal(page.original.text,'验收格式 A 和 B。')
     middleRef??=page.items.find(item=>item.textTruncated)
     cursor=page.nextOffset
    }
   }
   if(cursor!==null)return call('resident_task_query',{detail:'outcome-sources',selfCheckEventId:review.id,taskId,offset:cursor,limit:4})
   assert.ok(middleRef,'the self-check can find the same middle source as a normal completion')
   if(last!=='resident_source_get')return call('resident_source_get',{sourceId:middleRef.sourceId})
   const source=JSON.parse(body.messages.at(-1).content)
   assert.equal(source.version,middleRef.messageVersion)
   assert.equal(source.text,middle)
   settledSilently=true
   return settle(events)
  }
  const fresh=events.find(row=>row.source)
  if(fresh?.source.messageId==='original'){
   if(last==='resident_task_plan')return settle(events)
   origin=fresh
   return call('resident_task_plan',{operationId:'plan',sourceId:fresh.sourceId,messageVersion:fresh.messageVersion,tasks:[{taskId,title:'验收格式',objective:'验收格式 A 和 B',requirements:['格式 A、B'],handoff:'验收格式 A 和 B。'}],dependencies:[]})
  }
  const reopen=async(source,operationId,handoff)=>{
   const task=await h.query('task.get',{taskId})
   return call('resident_task_action',{operationId,taskId,kind:'reopen',sameGoal:true,
    ...(source?{sourceId:source.sourceId,messageVersion:source.messageVersion,handoff}:{}),
    expectedRequirementRevision:task.requirementRevision,expectedControlRevision:task.controlRevision})
  }
  if(longHistory&&fresh?.source.messageId?.startsWith('supplement-')){
   return last==='resident_task_action'?settle(events):reopen(fresh,'reopen-'+fresh.source.messageId,'继续验收格式 B。')
  }
  if(fresh?.source.messageId==='condition')return last==='resident_task_action'?settle(events):reopen(fresh,'conditional-handoff','继续原目标，准备好或确实需要用户介入才通知。')
  if(fresh?.source.messageId==='progress'){
   if(last==='resident_router_reply')return settle(events)
   return call('resident_router_reply',{operationId:'direct-progress',sourceId:fresh.sourceId,messageVersion:fresh.messageVersion,text:'格式 A 已验。'})
  }
  if(last==='resident_task_action')return settle(events)
  const result=events.find(row=>row.kind==='task.completed')
  if(!result)return settle(events)
  if(longHistory){
   if(selfCheckOnly||rounds<10)return settle(events,{noReplyOutcomeEventIds:[result.id]})
   const outcome=JSON.parse(texts.split('\n').find(line=>line.startsWith('{')&&line.includes('taskOutcomeQuestions'))).taskOutcomeQuestions[0]
   assert.equal(outcome.sourceHistory.totalRefs,9)
   assert.ok(!JSON.stringify(outcome).includes(condition),'the middle rule is absent from the automatic preview')
   assert.match(texts,/从 nextOffset 起逐页核对，直到 nextOffset 为 null/)
   if(last==='resident_task_query'){
    const page=JSON.parse(body.messages.at(-1).content)
    middleRef??=page.items.find(item=>item.textTruncated)
    cursor=page.nextOffset
   }
   if(cursor!==null)return call('resident_task_query',{detail:'outcome-sources',outcomeEventId:result.taskEventId,offset:cursor,limit:4})
   assert.ok(middleRef,'bounded paging finds the omitted source')
   if(last!=='resident_source_get')return call('resident_source_get',{sourceId:middleRef.sourceId})
   const source=JSON.parse(body.messages.at(-1).content)
   assert.equal(source.version,middleRef.messageVersion)
   assert.equal(source.text,middle)
   settledSilently=true
   return settle(events,{noReplyOutcomeEventIds:[result.id]})
  }
  if(rounds===1)return settle(events,{noReplyOutcomeEventIds:[result.id]})
  assert.match(texts,/同一目标的重开或自检续办不取消它/)
  const scoped=texts.split('\n').filter(line=>line.startsWith('{')).map(line=>{try{return JSON.parse(line)}catch{return null}}).findLast(value=>value?.taskOutcomeQuestions)
  assert.ok(scoped?.taskOutcomeQuestions?.some(item=>item.updates?.some(update=>update.text===condition)),'Router receives the original accepted reporting condition')
  if(rounds===2)return reopen(null,'continue-from-outcome')
  if(pageStage===0){
   pageStage++
   return call('resident_task_query',{detail:'outcome-sources',outcomeEventId:'another-outcome'})
  }
  if(last==='resident_task_query'&&pageStage===1){
   assert.match(body.messages.at(-1).content,/ROUTER_TASK_FORBIDDEN/)
   pageStage++
   return call('resident_task_query',{detail:'outcome-sources',outcomeEventId:result.taskEventId,offset:0,limit:1})
  }
  if(last==='resident_task_query'&&pageStage===2){
   const page=JSON.parse(body.messages.at(-1).content)
   assert.equal(page.outcomeEventId,result.taskEventId)
   assert.equal(page.items[0].text,condition)
   assert.equal(page.nextOffset,null)
   pageStage++
  }
  if(last==='resident_router_reply'){reported=true;return settle(events)}
  return call('resident_router_reply',{operationId:'closing',sourceId:origin.sourceId,messageVersion:origin.messageVersion,outcomeEventId:result.taskEventId,text:final})
 },{config:{globalRouter:true},strictModelDecisions:true})
 await h.receive(channelMessage('original',{text:'验收格式 A 和 B。'}))
 await h.service.whenIdle()
 assert.equal(rounds,1)
 if(longHistory){
  for(let i=0;i<9;i++){
   await h.receive(channelMessage('supplement-'+i,{text:i===4?middle:'补充执行细节 '+i}))
   await h.service.whenIdle()
  }
  assert.equal(rounds,10)
  if(selfCheckOnly){
   await h.service.routerSelfCheck(Date.now())
   await h.service.routerSelfCheck((await h.query('router.self-check.clock')).nextAt)
   await eventually(()=>settledSilently,'hourly self-check reads the original reporting agreement before deciding not to notify')
   await h.service.whenIdle()
  }
  assert.equal(settledSilently,true)
  assert.deepEqual(h.sent,[])
  return
 }
 await h.receive(channelMessage('progress',{text:'进度怎么样？'}))
 await h.service.whenIdle()
 assert.deepEqual(h.sent.map(row=>row.text),['格式 A 已验。'])
 await h.receive(channelMessage('condition',{text:condition}))
 await eventually(()=>reported,'conditional reporting sends only once the result is ready or truly blocked')
 await h.service.whenIdle()
 assert.equal(rounds,3)
 assert.equal(pageStage,3)
 assert.equal((await h.query('task.get',{taskId})).metadata.routerReplyScopeSince,1)
 assert.deepEqual(h.sent.map(row=>row.text),['格式 A 已验。',final])
})
