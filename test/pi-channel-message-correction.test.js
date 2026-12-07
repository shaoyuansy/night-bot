import test from 'node:test'
import assert from 'node:assert/strict'
import {residentRouterHost,channelMessage,requestEnvelope} from './fixtures/resident-router-host.js'
import {nativeTestTimeout} from './fixtures/native-lifecycle.js'

for(const mode of ['edit','recall','recall-and-resend','unknown-recall','other-actor'])test('Router channel correction: '+mode,{timeout:nativeTestTimeout(30000)},async t=>{
 const calls=[]
 let h,oldId,attempts=0
 h=await residentRouterHost(t,body=>{
  const packet=requestEnvelope(body,'Router 请求：'),event=packet?.events.find(row=>row.source)
  if(!event)return {text:'Idle'}
  const source=event.source,last=h.results.at(-1)
  if(body.messages.at(-1)?.role==='tool'&&last?.name==='resident_router_settle')return {text:'Settled'}
  const toolArgs={sourceId:source.sourceId,messageVersion:source.version}
  const correction=source.messageId==='fix'
  if(correction&&mode==='recall'&&body.messages.at(-1)?.role!=='tool')return {tool:'resident_reply_query',args:{keyword:'旧数字是 9'}}
  if(correction&&mode==='recall'&&last?.name==='resident_reply_query'){
   const [reply]=last.result.value.replies
   assert.equal(reply.notificationId,oldId)
   attempts++
   return {tool:'resident_router_correct_message',args:{...toolArgs,notificationId:reply.notificationId,action:'recall'}}
  }
  if(body.messages.at(-1)?.role!=='tool'&&(!correction||attempts===0)){
   if(!correction)return {tool:'resident_router_reply',args:{...toolArgs,operationId:'old-outbound',text:'旧数字是 9。'}}
   attempts++
   return {tool:'resident_router_correct_message',args:{...toolArgs,...mode==='recall-and-resend'?{messageId:'visible-1'}:{notificationId:oldId},action:mode==='recall'?'recall':['unknown-recall','recall-and-resend'].includes(mode)?'recall-and-resend':'edit',...mode==='recall'?{}:{text:'正确数字是 6。'}}}
  }
  if(correction&&last?.name==='resident_router_correct_message'&&attempts===1){
   attempts++
   return {tool:'resident_router_correct_message',args:{...toolArgs,...mode==='recall-and-resend'?{messageId:'visible-1'}:{notificationId:oldId},action:mode==='recall'?'recall':['unknown-recall','recall-and-resend'].includes(mode)?'recall-and-resend':'edit',...mode==='recall'?{}:{text:'正确数字是 6。'}}}
  }
  return {tool:'resident_router_settle',args:{operationId:'settle:'+event.id,eventIds:[event.id],noTaskDispositions:[{eventId:event.id,sourceQuote:source.text,outcome:correction?'context-only':'handled-inline',reason:correction?'Correction handled without a separate reply.':'Answered directly.'}]}}
 },{config:{globalRouter:true},channelIds:['resident-fixture','other-fixture'],correctionTransport:{
  correctionIdentity:()=> 'test-bot',
  readCorrectionTarget:async()=>true,
  correctMessage:async(envelope,_notice,request)=>{
   calls.push({envelope,request})
   if(mode==='unknown-recall')return null
   return {messageId:request.messageId,conversationId:envelope.conversationId,...request.action==='edit'?{edited:true}:{recalled:true}}
  },
 }})
 await h.receive(channelMessage('original',{text:'原问题'}));await h.service.whenIdle()
 const [old]=await h.query('notification.list');oldId=old.id
 assert.equal(old.state,'delivered')
 const different=mode==='recall-and-resend'
 await h.receive(channelMessage('fix',{text:mode==='recall'?'把你之前说旧数字是 9 的消息撤回，不用补发。':'更正这条消息，正确数字是 6。',...different?{channelId:'other-fixture',conversationId:'correct-room'}:{},...mode==='other-actor'?{senderId:'bob'}:{}}))
 await h.service.whenIdle()
 const results=h.results.filter(row=>row.name==='resident_router_correct_message')
 assert.equal(results.length,2)
 if(mode==='other-actor'){
  assert.equal(calls.length,0)
  assert.match(JSON.stringify(results[0].result),/CHANNEL_CORRECTION_SOURCE_MISMATCH/)
 }else{
  assert.equal(calls.length,1,JSON.stringify(results))
  assert.equal(calls[0].request.messageId,'visible-1')
 }
 if(mode==='unknown-recall'){
  assert.match(JSON.stringify(results[0].result),/CHANNEL_CORRECTION_UNCONFIRMED/)
  assert.match(JSON.stringify(results[1].result),/CHANNEL_CORRECTION_RECONCILE_REQUIRED/)
 }
 if(mode==='edit')assert.ok(results.every(row=>!row.result.isError))
 if(mode==='recall'){
  for(const row of results)assert.deepEqual(row.result.value,{state:'recalled',notificationId:oldId})
  assert.equal(calls[0].request.action,'recall')
  assert.equal(calls[0].request.text,undefined)
 }
 assert.equal(h.sent.length,different?2:1)
 if(different){
  assert.equal(h.sent.at(-1).channelId,'other-fixture');assert.equal(h.sent.at(-1).text,'正确数字是 6。')
  assert.equal(h.sent.at(-1).replyToMessageId,undefined)
 }
})
