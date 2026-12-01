import assert from 'node:assert/strict'
import test from 'node:test'
import {noEffectRouterPacket,settledSelfCheckPacket} from '../src/channels/router-held-proof.js'

const scope={conversationId:'test',generation:1,eventId:'event',packetId:'packet'}
const entry=(message)=>({type:'message',message})
const tool=(id,name)=>({type:'toolCall',id,name,arguments:{}})
const ask=(...content)=>entry({role:'assistant',stopReason:'toolUse',content})
const result=(toolCallId,toolName,isError=false)=>entry({role:'toolResult',toolCallId,toolName,isError})
const native=(...body)=>({entries:[
  {id:'input',type:'custom_message',customType:'night.business-input',details:{packetId:'packet',source:{kind:'conversation-router',conversationId:'test',generation:1,eventIds:['event']}}},
  ...body],audit:[{domain:'admission',kind:'admitted',payload:{id:'packet',entryId:'input'}}]})

test('self-check yield proof distinguishes read-only, fully receipted and ambiguous effects',()=>{
 const read=tool('read','communication_guidance_read'),review=tool('effect','resident_self_check_review')
 const accepted=result(review.id,review.name)
 assert.equal(noEffectRouterPacket(native(ask(read),result(read.id,read.name)),scope),'packet')
 assert.equal(noEffectRouterPacket(native(ask(review),accepted),scope),undefined)
 assert.equal(settledSelfCheckPacket(native(ask(review,read),result(read.id,read.name),accepted,
   entry({role:'assistant',stopReason:'aborted',content:[tool('unstarted','resident_task_plan')]})),scope),'packet')
 for(const records of [[ask(review)],[ask(review),result(review.id,review.name,true)],
   [ask(review),result(review.id,'resident_task_plan')],[ask(review),accepted,accepted],
   [ask(review),accepted,ask(tool('maybe','resident_router_reply'))],
   [ask(review),accepted,{type:'custom',customType:'night.audit',data:{domain:'job'}}]]){
   assert.equal(settledSelfCheckPacket(native(...records),scope),undefined)
 }
})
