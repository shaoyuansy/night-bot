import test from 'node:test'
import assert from 'node:assert/strict'
import {channelMessage,requestEnvelope,requestText} from './fixtures/resident-router-host.js'
import {residentRouterHost} from './fixtures/router-deferred-decisions.js'
import {nativeTestTimeout} from './fixtures/native-lifecycle.js'
import {hash,renderLiteralMemory} from '../src/memory/format.js'
import {memoryScope} from '../src/memory/scope.js'
import {STANDING_TOPIC,legacyMemorySubjects} from '../src/memory/standing-instructions.js'

test('one Router memory interface saves preferences, reads legacy entries and updates or deletes them normally',{timeout:nativeTestTimeout(90000)},async t=>{
 const steps=new Map(),results=new Map(),prompts=new Map()
 const h=await residentRouterHost(t,body=>{
  const input=requestEnvelope(body,'Router 请求：'),source=input?.events.find(event=>event.source)?.source
  if(!source)return {text:'Done.'}
  const id=source.messageId,step=steps.get(id)??0;steps.set(id,step+1)
  if(step===0){
   prompts.set(id,requestText({...body,messages:body.messages.filter(message=>message.role==='system')}).join('\n'))
   if(id==='save')return {tool:'resident_memory_remember',args:{sourceId:source.sourceId,messageVersion:source.version,sourceQuote:source.text,topic:'preferences',key:'report-order',expectedRevision:0,memory:{summary:source.text,why:'用户明确要求',howToApply:'仅在本人汇报场景使用',appliesTo:{kind:'actor',description:'请求者'},evidence:[{id:'message',source:'message',sourceId:source.sourceId,messageVersion:source.version,quote:source.text}]}}}
   if(id==='correct-saved'){
    const prompt=prompts.get(id)
    assert.match(prompt,/每次已核实的用户纠偏都要保留/)
    assert.match(prompt,/当轮维护到适用的共享记忆/)
    assert.match(prompt,/一次性授权、凭据、无关聊天和模型猜测不升级为长期记忆/)
    return {tool:'edit',args:{path:'memory/categories/preferences/entries/report-order.md',edits:[{oldText:'以后汇报先说结论。',newText:'汇报先报已核实的结论；只有会影响下一步才补依据。'}]}}
   }
   if(id==='read')return {tool:'read',args:{path:'memory/categories/'+STANDING_TOPIC+'/entries/legacy-format-cue.md'}}
   if(id==='edit')return {tool:'resident_memory_remember',args:{operationId:'edit-legacy',topic:STANDING_TOPIC,key:'legacy-format-cue',expectedRevision:1,title:'汇报格式',content:{summary:'汇报时标注时间和单位。',why:'延续原有要求',howToApply:'只用于原适用对象'}}}
   if(id==='delete')return {tool:'resident_memory_forget',args:{operationId:'delete-legacy',topic:STANDING_TOPIC,key:'legacy-format-cue',expectedRevision:2}}
  }
  if(step===1&&['save','read','edit','delete'].includes(id))results.set(id,id==='read'?body.messages.at(-1).content:JSON.parse(body.messages.at(-1).content))
  if(step<2)return {tool:'resident_router_settle',args:{operationId:'settle-'+id,eventIds:input.events.map(event=>event.id)}}
  return {text:'Done.'}
 },{config:{globalRouter:true}})
 const scope=memoryScope({actorId:'host'}),store=()=>h.host.ctx.memory.store
 const alice=hash(h.host.ctx.channels.identity(channelMessage('sample',{senderId:'alice'})).principal)
 const source={sessionId:'legacy-store',messageId:'legacy-record'}
 await store().remember(scope,{topic:STANDING_TOPIC,key:'legacy-format-cue',text:renderLiteralMemory('汇报时标注时间。'),instructionScope:{kind:'actor',id:alice},expectedRevision:0,source})
 const send=async(id,text='检查已有记忆',senderId='alice')=>{await h.receive(channelMessage(id,{text,senderId}));await h.service.whenIdle()}
 await send('save','以后汇报先说结论。')
 assert.equal(results.get('save')?.persisted,true)
 const [saved]=(await store().read(scope,{topic:'preferences',key:'report-order'})).entries
 assert.equal(saved.context.subject.actor,alice)
 assert.equal(saved.context.summary,'以后汇报先说结论。')
 await send('correct-saved','纠正一下：以后汇报先报已核实的结论，只有会影响下一步才补依据。')
 await h.restart()
 const corrected=(await store().read(scope,{topic:'preferences',key:'report-order'})).entries
 assert.equal(corrected.length,1)
 assert.equal(corrected[0].id,saved.id)
 assert.equal(corrected[0].revision,2)
 assert.equal(corrected[0].context.subject.actor,alice)
 assert.equal(corrected[0].context.summary,'汇报先报已核实的结论；只有会影响下一步才补依据。')
 await send('read')
 assert.match(prompts.get('read'),/memory\/index\.md/)
 assert.doesNotMatch(prompts.get('read'),/standingInstructions:/)
 assert.match(results.get('read'),/\u6c47\u62a5\u65f6\u6807\u6ce8\u65f6\u95f4/)
 const read=h.results.find(row=>row.name==='read'&&row.result.value?.view?.entries?.length)
 assert.equal(read?.result.value.view.entries[0]?.applicability.status,'matching-subject')
 await send('edit','把汇报格式改成时间和单位','bob')
 assert.doesNotMatch(prompts.get('edit'),/legacy-format-cue/)
 assert.equal(results.get('edit')?.persisted,true)
 const [edited]=(await store().read(scope,{topic:STANDING_TOPIC,key:'legacy-format-cue',includeSources:true})).entries
 assert.equal(edited.revision,2)
 assert.deepEqual(edited.instructionScope,{kind:'actor',id:alice})
 assert.match(edited.text,/标注时间和单位/)
 await send('delete','删掉那条汇报格式','bob')
 assert.equal(results.get('delete')?.persisted,true)
 assert.deepEqual((await store().read(scope,{topic:STANDING_TOPIC,key:'legacy-format-cue'})).entries,[])
})

test('pre-upgrade memory keeps exact actor and conversation applicability',()=>{
 const subjects=[{actor:hash('alice'),messageId:'a',conversationId:'room'},{actor:hash('bob'),messageId:'b',conversationId:'room'}]
 const ids=scope=>legacyMemorySubjects(scope,subjects).map(row=>row.messageId)
 assert.deepEqual(ids({kind:'actor',id:hash('alice')}),['a'])
 assert.deepEqual(ids({kind:'conversation',id:'room'}),['a','b'])
 assert.deepEqual(ids({kind:'conversation',id:'other'}),[])
 assert.deepEqual(ids({kind:'bot'}),['a','b'])
})
