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

test('a confirmed action may yield without assigning it to one receipt in the coalesced batch',()=>{
 const resume={...tool('resume','resident_task_action'),arguments:{taskId:'shared',kind:'resume',operationId:'resume-shared'}}
 const evaluation={...tool('evaluate','resident_dependency_evaluate'),arguments:{dependencyId:'edge',completionEventId:'task-completion',operationId:'evaluate-edge'}}
 const aborted=entry({role:'assistant',stopReason:'aborted',content:[]})
 const journal=native(ask(resume,evaluation),result(resume.id,resume.name),result(evaluation.id,evaluation.name),aborted)
 journal.entries[0].details.source.eventIds=['event','other']
 for(const eventId of ['event','other'])assert.equal(settledSelfCheckPacket(journal,{...scope,eventId}),'packet')
 journal.entries.splice(3,1)
 assert.equal(settledSelfCheckPacket(journal,scope),undefined)
})

test('read-only task candidates and receipted historical decisions do not falsely hold a yielded review',()=>{
 const search=tool('search','resident_task_lookup_context'),decision=tool('decision','resident_historical_review_record')
 assert.equal(noEffectRouterPacket(native(ask(search),result(search.id,search.name)),scope),'packet')
 assert.equal(settledSelfCheckPacket(native(ask(search,decision),result(search.id,search.name),result(decision.id,decision.name)),scope),'packet')
 assert.equal(settledSelfCheckPacket(native(ask(search,decision),result(search.id,search.name)),scope),undefined)
 assert.equal(settledSelfCheckPacket(native(ask(search,decision),result(search.id,search.name),result(decision.id,decision.name,true)),scope),undefined)
})