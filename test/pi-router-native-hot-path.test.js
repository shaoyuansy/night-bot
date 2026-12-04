import test from 'node:test'
import assert from 'node:assert/strict'
import {memoryScope} from '../src/memory/scope.js'
import {residentRouterHost,channelMessage,requestEnvelope,requestTools,eventually} from './fixtures/resident-router-host.js'
import {nativeTestTimeout} from './fixtures/native-lifecycle.js'

const call=(tool,args)=>({tool,args})
const path='memory/categories/preferences/entries/rounding.md'
const text='Remember this as my own preference: round chart labels to one decimal place.'
const body='<!-- memory: personal -->\nSummary: Round my chart labels to one decimal place.\n\n**Why:** I use one decimal in review.\n\n**How to apply:** Format chart labels for my reports with one decimal.'
const base='hot-query-existing'
const latestCall=req=>req.messages.findLast(row=>row.role==='assistant')?.tool_calls?.at(-1)?.function?.name

test('global Router handles ordinary task status and personal memory through the native hot menu',{timeout:nativeTestTimeout(35000)},async t=>{
 let h
 h=await residentRouterHost(t,req=>{
  if(!requestTools(req).includes('resident_router_settle'))return {text:'Done'}
  const event=requestEnvelope(req,'Router 请求：').events[0]
  const latest=req.messages.at(-1).role==='tool'?latestCall(req):undefined
  const settle=()=>call('resident_router_settle',{operationId:'settle:'+event.id,eventIds:[event.id]})
  const finish=()=>call('resident_router_settle',{operationId:'settle:'+event.id,eventIds:[event.id],noTaskDispositions:[{eventId:event.id,outcome:'handled-inline',sourceQuote:event.source.text,reason:'Answered based on existing facts'}]})
  if(latest==='resident_router_settle')return {text:'Done'}
  if(event.source?.messageId==='native-seed'&&event.kind==='source.message'){
   if(latest==='resident_task_plan')return settle()
   return call('resident_task_plan',{operationId:'seed-hot-path',sourceId:event.sourceId,messageVersion:event.messageVersion,
     tasks:[{taskId:base,title:'Existing status',objective:'Record a fixture task',requirements:[],handoff:'Record a fixture task'}],dependencies:[]})
  }
  if(event.source?.messageId==='native-pref'){
   if(latest==='write')return finish()
   assert.ok(requestTools(req).includes('write'))
   return call('write',{path,content:body})
  }
  if(event.source?.messageId==='native-progress'){
   if(latest==='resident_router_reply')return finish()
   if(latest==='resident_task_query'){
    const lookups=h.results.filter(row=>row.name==='resident_task_query'),lookup=lookups.at(-1)
    assert.equal(lookup.result.isError,false,JSON.stringify(lookup.result))
    assert.equal(lookup.result.value.task.title,'Existing status')
    return call('resident_router_reply',{operationId:'native-fast-reply',sourceId:event.sourceId,messageVersion:event.messageVersion,text:'Existing status checked.'})
   }
   return call('resident_task_query',{taskId:base})
  }
  return settle()
 },{rawMessaging:true,strictModelDecisions:true,config:{globalRouter:true}})
 await h.receive(channelMessage('native-seed',{text:'Create a fixture task called Existing status.'}))
 await h.service.whenIdle()
 assert.equal(h.results.find(row=>row.name==='resident_task_plan').result.isError,false)
 await h.receive(channelMessage('native-progress',{text:'What is the status of Existing status?'}))
 await eventually(()=>h.sent.some(row=>row.text==='Existing status checked.'),'direct task status reply')
 assert.ok(!h.results.some(row=>row.name==='resident_task_lookup_async'))
 await h.service.whenIdle()
 await h.receive(channelMessage('native-pref',{text}))
 await eventually(()=>h.results.some(row=>row.name==='write'&&!row.result.isError),'native personal memory write')
 await h.service.whenIdle()
 const {entries}=await h.host.ctx.memory.store.read(memoryScope({actorId:'verify'}),{topic:'preferences',key:'rounding',includeSources:true})
 assert.equal(entries.length,1)
 assert.equal(entries[0].context?.subject?.kind,'actor')
 assert.match(entries[0].text,/one decimal/)
})
