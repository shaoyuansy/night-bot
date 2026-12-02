import test from 'node:test'
import assert from 'node:assert/strict'
import {channelMessage,eventually,requestEnvelope,requestText,requestTools,residentRouterHost} from './fixtures/resident-router-host.js'
import {nativeTestTimeout} from './fixtures/native-lifecycle.js'

const call=(tool,args)=>({tool,args})
const settle=(event,extra={})=>call('resident_router_settle',{operationId:'settle:'+event.id,eventIds:[event.id],...extra})
const task=(taskId)=>({taskId,title:taskId,objective:taskId,handoff:taskId,requirements:[]})
const lastCall=body=>body.messages.at(-1)?.role==='tool'?body.messages.findLast(m=>m.role==='assistant')?.tool_calls?.at(-1)?.function?.name:undefined

test('Router gets completed Work before review; may request optional advice without blocking the next message', {timeout:nativeTestTimeout(45000)},async t=>{
 const reviewing=Promise.withResolvers(),release=Promise.withResolvers()
 t.after(()=>release.resolve())
 let original,entered=0,finished=0,handledOther=false
 const sent='Router 选择交付，不要求额外截图。'
 const h=await residentRouterHost(t,async body=>{
  const prompt=requestText(body).join('\n'),tools=requestTools(body),last=lastCall(body)
  if(prompt.includes('NIGHT_ROUTER_OUTCOME_REVIEW')){
   entered++;reviewing.resolve();await release.promise
   return {text:'{"met":["核对完成"],"gaps":[{"item":"截图缺失","nextStep":"可另做截图"}]}'}
  }
  assert.doesNotMatch(prompt,/NIGHT_ROUTER_OUTCOME_DECIDE/)
  if(tools.includes('task_result'))return last==='task_result'?{text:'Done'}:call('task_result',{decision:{action:'complete',summary:'已核对系统。',evidence:[],limitations:[]}})
  const events=requestEnvelope(body,'Router 请求：')?.events;const event=events?.find(row=>row.kind==='router.lookup.completed')??events?.[0]
  if(!event||last==='resident_router_settle'||last==='resident_task_outcome_review')return {text:'Done'}
  if(event.source?.messageId==='work'){
   original=event
   return last==='resident_task_plan'?settle(event):call('resident_task_plan',{operationId:'plan',sourceId:event.sourceId,messageVersion:event.messageVersion,tasks:[task('fixture-review')],dependencies:[]})
  }
  if(event.source?.messageId==='other'){
   handledOther=true;return settle(event,{noTaskDispositions:[{eventId:event.id,sourceQuote:event.source.text,outcome:'context-only',reason:'Independent information'}]})
  }
  if(event.kind==='task.completed'){
   if(!event.outcomeAssessment){assert.equal(entered,0);return call('resident_task_outcome_review',{eventId:event.id})}
   assert.equal(event.outcomeAssessment.review.gaps[0].nextStep,'可另做截图')
   assert.equal(event.outcomeAssessment.decision,undefined)
   if(last==='resident_router_reply'){finished++;return settle(event)}
   return call('resident_router_reply',{operationId:'result',outcomeEventId:event.taskEventId,sourceId:original.sourceId,messageVersion:original.messageVersion,text:sent})
  }
  return settle(event)
 },{config:{globalRouter:true,asyncOutcomeAssessment:true},strictModelDecisions:true})
 await h.receive(channelMessage('work',{text:'核对系统，核对后回复。'}))
 await eventually(()=>entered===1,'Router explicitly requested review')
 await h.receive(channelMessage('other'))
 await eventually(()=>handledOther,'Router handles the next user message while review waits')
 assert.equal(h.sent.length,0)
 release.resolve()
 await eventually(()=>finished===1,'Router acted on its own decision')
 await h.service.whenIdle()
 assert.deepEqual(h.sent.map(x=>x.text),[sent])
})

test('a lookup callback can dispatch explicitly requested follow-up using its original source', {timeout:nativeTestTimeout(45000)},async t=>{
 let source,handled=false
 const h=await residentRouterHost(t,body=>{
  const prompt=requestText(body).join('\n'),tools=requestTools(body),last=lastCall(body)
  if(prompt.includes('NIGHT_ROUTER_TASK_LOOKUP。')){assert.deepEqual(tools,[]);return {text:'{"summary":"现有结果未验收","limitations":[]}' }}
  if(tools.includes('task_result'))return last==='task_result'?{text:'Done'}:call('task_result',{decision:{action:'complete',summary:'Work ended.',evidence:[],limitations:[]}})
  const events=requestEnvelope(body,'Router 请求：')?.events;const event=events?.find(row=>row.kind==='router.lookup.completed')??events?.[0]
  if(!event||last==='resident_router_settle')return {text:'Done'}
  if(event.source?.messageId==='check-first'){
   source=event
   if(!last)return call('resident_task_lookup_async',{operationId:'lookup',sourceId:event.sourceId,messageVersion:event.messageVersion,taskIds:['fixture-original']})
   const {lookupId}=JSON.parse(body.messages.at(-1).content)
   return settle(event,{noTaskDispositions:[{eventId:event.id,sourceQuote:event.source.text,outcome:'async-query',lookupId,reason:'Check first'}]})
  }
  if(event.kind==='router.lookup.completed'){
   assert.match(prompt,/没验收就安排验证/)
   if(last==='resident_task_plan'){handled=true;return settle(event)}
   return call('resident_task_plan',{operationId:'verification',sourceId:source.sourceId,messageVersion:source.messageVersion,tasks:[task('fixture-verify-later')],dependencies:[]})
  }
  return event.source?settle(event,{noTaskDispositions:[{eventId:event.id,sourceQuote:event.source.text,outcome:'context-only',reason:'Seed conversation'}]}):settle(event)
 },{config:{globalRouter:true},strictModelDecisions:true})
 const seed=channelMessage('seed')
 await h.receive(seed);await h.service.whenIdle()
 const conversationId=h.host.ctx.channels.identity(seed).sessionId
 await h.store.command({id:'seed-existing',kind:'task.create',args:{taskId:'fixture-original',groupId:conversationId,conversationId,ownerActorId:'alice',request:'Existing task'}})
 await h.store.command({id:'pause-existing',kind:'task.control',args:{taskId:'fixture-original',control:'paused',expectedControlRevision:1}})
 await h.receive(channelMessage('check-first',{text:'查一下原任务，没验收就安排验证。'}))
 try{await eventually(()=>handled,'Router was able to dispatch with the checked source')}catch(error){t.diagnostic(JSON.stringify({source,tools:h.results.map(({name,result})=>({name,error:result.isError,content:result.content})),alerts:h.service.listAlerts()}));throw error}
 assert.equal((await h.query('task.get',{taskId:'fixture-verify-later'})).metadata.routerOwned,true)
})
