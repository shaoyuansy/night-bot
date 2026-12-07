import assert from 'node:assert/strict'
import test from 'node:test'
import {createHash} from 'node:crypto'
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
test('native discovery remains read-only, but discovering a write does not authorize replay of that write',()=>{
 const search=tool('discover','tool_search'), read=tool('read','resident_source_query'), write=tool('send','resident_router_reply')
 const reads=[ask(search),result(search.id,search.name),ask(read),result(read.id,read.name)]
 assert.equal(noEffectRouterPacket(native(...reads,entry({role:'assistant',stopReason:'error',content:[]})),scope),'packet')
 assert.equal(noEffectRouterPacket(native(...reads,ask(write),result(write.id,write.name,true)),scope),undefined)
 assert.equal(noEffectRouterPacket(native(...reads,ask(write),result(write.id,write.name)),scope),undefined)
 assert.equal(noEffectRouterPacket(native(...reads),{...scope,packetId:'other-packet'}),undefined)
})
test('only a committed exact not-started proof clears a rejected potentially mutating call',()=>{
 const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex')
 const send=tool('rejected','resident_router_reply')
 const assistant={id:'assistant',...ask(send)}
 const rejected=entry({role:'toolResult',toolCallId:send.id,toolName:send.name,isError:true,content:[{type:'text',text:'Rejected before sending'}]})
 const proof={type:'custom',customType:'night.audit',data:{domain:'router-tool',kind:'not-started',payload:{
  version:1,sessionId:'router',packetId:scope.packetId,assistantEntryId:assistant.id,callId:send.id,toolName:send.name,
  argsHash:hash(send.arguments),contentHash:hash(rejected.message.content),stage:'router-guard'}}}
 const snapshot=(...records)=>({...native(assistant,...records),header:{id:'router'}})
 assert.equal(noEffectRouterPacket(snapshot(proof,rejected),scope),'packet')
 for(const records of [[rejected],[rejected,proof],[proof],[proof,proof,rejected],[proof,{...rejected,message:{...rejected.message,isError:false}}],
  [proof,{...rejected,message:{...rejected.message,content:[]}}],[proof,rejected,result(send.id,send.name)],
  [proof,rejected,{type:'custom',customType:'night.audit',data:{domain:'job'}}]]){
   assert.equal(noEffectRouterPacket(snapshot(...records),scope),undefined)
 }
})
test('completed native memory read does not hold an otherwise untouched Router turn',()=>{
 const read={...tool('memory','read'),arguments:{path:'memory/categories/reference/entries/example.md'}}
 const readResult=entry({...result(read.id,read.name).message,details:{nativeResult:{value:{kind:'night-router-memory-file'}}}})
 assert.equal(noEffectRouterPacket(native(ask(read),readResult),scope),'packet')
 for(const entries of [[ask(read)],[ask(read),result(read.id,read.name)],
   [ask(read),entry({...readResult.message,isError:true})],
   [ask(read),entry({...readResult.message,toolName:'write'})],
   [ask(read),readResult,readResult],
   [ask(read,{...tool('write','write'),arguments:read.arguments}),readResult,result('write','write')]]){
   assert.equal(noEffectRouterPacket(native(...entries),scope),undefined)
 }
})

test('only the exact stale reminder no-dispatch receipt proves an admitted review had no effect',()=>{
 const review={...tool('effect','resident_self_check_review'),arguments:{eventId:'event',taskIds:['task']}}
 const receipt={status:'stale-task-reminder',eventId:'event',taskId:'task',readOnly:true}
 const toolResult=(value,isError=false)=>entry({...result(review.id,review.name,isError).message,details:{nativeResult:{value}}})
 const options={staleReminderTaskId:'task'}
 assert.equal(noEffectRouterPacket(native(ask(review),toolResult(receipt)),scope,options),'packet')
 assert.equal(noEffectRouterPacket(native(ask(review),toolResult(receipt)),scope),undefined)
 for(const records of [
  [ask(review),toolResult({...receipt,status:'pending'})],
  [ask(review),toolResult({...receipt,eventId:'other'})],
  [ask(review),toolResult({...receipt,taskId:'other'})],
  [ask(review),toolResult(receipt,true)],
  [ask(review),toolResult(receipt),ask(tool('unknown','resident_router_reply'))],
  [ask(review),toolResult(receipt),{type:'custom',customType:'night.audit',data:{domain:'job'}}],
 ]){
  assert.equal(noEffectRouterPacket(native(...records),scope,options),undefined)
 }
 const mixed=native(ask(review),toolResult(receipt))
 mixed.entries[0].details.source.eventIds.push('other')
 assert.equal(noEffectRouterPacket(mixed,scope,options),undefined)
})

test('foreground preemption can defer a read-only reminder with an undispatched terminal tool draft',()=>{
 const read=tool('query','resident_task_lookup_context'),write=tool('planned','resident_task_plan')
 const reads=[ask(read),result(read.id,read.name)]
 const aborted=entry({role:'assistant',stopReason:'aborted',content:[write]})
 assert.equal(noEffectRouterPacket(native(...reads,aborted),scope),'packet')
 assert.equal(settledSelfCheckPacket(native(...reads,aborted),scope),undefined)
 const system=entry({role:'system',content:'The foreground turn interrupted this run'})
 assert.equal(noEffectRouterPacket(native(...reads,aborted,system),scope),'packet')
 assert.equal(noEffectRouterPacket(native(...reads,ask(write),aborted,system),scope),undefined)
 for(const entries of [[...reads,ask(write),aborted],[...reads,aborted,result(write.id,write.name)],
   [...reads,aborted,{type:'custom',customType:'night.audit',data:{domain:'job'}}]]){
   assert.equal(noEffectRouterPacket(native(...entries),scope),undefined)
 }
})
