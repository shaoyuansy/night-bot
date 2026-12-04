import test from 'node:test'
import assert from 'node:assert/strict'
import {channelMessage,requestEnvelope,requestTools,residentRouterHost} from './fixtures/resident-router-host.js'
import {nativeTestTimeout} from './fixtures/native-lifecycle.js'

for(const purpose of ['direct-answer','task-update'])test('Router only skips the extra settlement turn for a durable final reply: '+purpose,{timeout:nativeTestTimeout(30000)},async t=>{
 let eventId,scopeId,turns=0
 const h=await residentRouterHost(t,request=>{
  if(!requestTools(request).includes('resident_router_settle'))return {text:'No work'}
  const event=requestEnvelope(request,'Router 请求：')?.events[0]
  if(!event?.source)return {text:'Done'}
  eventId=event.id;scopeId=event.source.conversationId
  const last=request.messages.at(-1)?.role==='tool'?request.messages.findLast(m=>m.role==='assistant')?.tool_calls?.at(-1)?.function?.name:null
  turns++
  if(last==='resident_router_settle')return {text:'Done'}
  if(last==='resident_router_reply'){
   assert.equal(purpose,'task-update','a final answer must not ask the model to settle after sending')
   return {tool:'resident_router_settle',args:{operationId:'deliberate-settlement',eventIds:[event.id],
    noTaskDispositions:[{eventId:event.id,outcome:'handled-inline',sourceQuote:event.source.text,reason:'Fixture finished independently'}]}}
  }
  return {tool:'resident_router_reply',args:{operationId:'reply-once',sourceId:event.sourceId,messageVersion:event.messageVersion,replyPurpose:purpose,text:'核查结果：无需新建任务。'}}
 },{config:{globalRouter:true},strictModelDecisions:true})
 const message=channelMessage('inline-'+purpose,{text:'请只告诉我核查结果。'})
 await h.receive(message);await h.service.whenIdle()
 assert.equal(h.sent.length,1)
 const reply=h.results.find(row=>row.name==='resident_router_reply')
 assert.equal(reply.result.value.sourceProcessed,purpose==='direct-answer'?true:undefined)
 assert.equal(h.results.some(row=>row.name==='resident_router_settle'),purpose==='task-update')
 assert.equal(turns,purpose==='direct-answer'?1:2)
 const group=h.host.ctx.channels.identity(message).sessionId??scopeId
 const events=await h.query('router.batch-events',{conversationId:group,eventIds:[eventId]})
 assert.equal(events.find(e=>e.id===eventId)?.state,'consumed')
 const notifications=await h.query('notification.list')
 assert.equal(notifications.length,1)
 assert.equal(notifications[0].state,'delivered')
})
