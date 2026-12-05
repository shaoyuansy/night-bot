import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import Memory from '../src/memory/service.js'
import {MarkdownMemoryStore} from '../src/memory/store.js'
import {memoryScope} from '../src/memory/scope.js'
import {buildRouterMemory,hash,isStructuredMemory,renderMemoryContent} from '../src/memory/format.js'
import {explicitPersonalMemoryArgs,routerMemoryMutations} from '../src/memory/router-write.js'

const content={summary:'Use concise reports.',why:'The requester confirmed the preference.',howToApply:'Summarize before details.'}
const entry='memory/categories/preference/entries/report.md'
const body=renderMemoryContent(content)

async function setup(t){
 const dir=await mkdtemp(join(tmpdir(),'night-router-memory-write-'))
 const actor={piSession:{}},actorId='router',scope=memoryScope({actorId},{},true),memory=Object.create(Memory.prototype)
 const store=new MarkdownMemoryStore(dir)
 t.after(async()=>{await store.close();await rm(dir,{recursive:true,force:true})})
 Object.assign(memory,{store,scope:async()=>scope,binding:async()=>true,actorId:()=>actorId,officialActors:new WeakMap([[actor,{authorizeWrite:()=>true}]]),contexts:new WeakMap(),host:{get:()=>undefined}})
 let counter=0
 const proof={events:[{id:'source'}]},run=async(args,exec)=>memory.maintainRouterMemory(exec.agent,proof,args,async()=>{})
 const tools=routerMemoryMutations(memory,run),execute=(tool,args)=>tool.execute(args,{signal:new AbortController().signal,agent:actor,callId:'call-'+(++counter)})
 return {store,scope,memory,run,tools,execute}
}

test('normal write and edit create and edit canonical body and keep source, one catalog entry',async t=>{
 const {store,scope,tools:[write,edit],execute}=await setup(t)
 assert.deepEqual([write.name,edit.name],['write','edit'])
 await execute(write,{path:entry,content:body})
 const first=(await store.read(scope,{topic:'preference',key:'report'})).entries[0]
 assert.equal(first.text,body)
 const result=await execute(edit,{path:entry,edits:[{oldText:content.summary,newText:'Use a short report.'}]})
 assert.match(result.text,/edited|replaced/i)
 const after=(await store.read(scope,{topic:'preference',key:'report'})).entries[0]
 assert.equal(after.revision,2)
 assert.equal(after.id,first.id)
 assert.equal(after.originSource.messageId,first.source.messageId)
 const index=await store.index(scope)
 assert.equal(index.entries.length,1)
 assert.match(index.entries[0].summary,/Use a short report/)
})

test('failed mutations to indexes, unconfirmed writes and stale edits do not report success',async t=>{
 const {scope,store,tools:[write,edit],execute,memory}=await setup(t)
 await assert.rejects(execute(write,{path:'memory/index.md',content:body}),{code:'MEMORY_INDEX_LINK_INVALID'})
 await assert.rejects(execute(write,{path:entry,content:'plain'}),{code:'MEMORY_STRUCTURE_INVALID'})
 await execute(write,{path:entry,content:body})
 await assert.rejects(execute(edit,{path:entry,edits:[{oldText:'stale',newText:'fresh'}]}))
 const [badWrite]=routerMemoryMutations(memory,async()=>({ok:false,code:'MEMORY_REVISION_CONFLICT'}))
 await assert.rejects(execute(badWrite,{path:entry,content:body.replace('concise','short')}),{code:'MEMORY_REVISION_CONFLICT'})
 assert.equal((await store.read(scope,{topic:'preference',key:'report'})).entries[0].text,body)
})

test('forget requires an explicit edit of the exact body and updates the index',async t=>{
 const {store,scope,tools:[write,edit],execute}=await setup(t)
 await execute(write,{path:entry,content:body})
 const marker='\n\n<!-- memory: forget -->'
 await assert.rejects(execute(write,{path:entry,content:body+marker}),{code:'MEMORY_FORGET_MARKER_INVALID'})
 await assert.rejects(execute(edit,{path:entry,edits:[{oldText:body,newText:body.replace('concise','alternate')+marker}]}),{code:'MEMORY_FORGET_MARKER_INVALID'})
 const result=await execute(edit,{path:entry,edits:[{oldText:body,newText:body+marker}]})
 assert.match(result.text,/^Forgot /)
 assert.equal((await store.index(scope)).entries.length,0)
})

test('new personal write is bound to current verified message; subsequent edits keep subject and evidence',async t=>{
 const {store,scope,memory,run,execute}=await setup(t)
 const source={sourceId:'source-1',version:2,messageId:'channel-1',actorId:'requester',text:'Please remember that I prefer concise reports.'}
 const [write,edit]=routerMemoryMutations(memory,async(args,exec)=>{
  if(!args.personal)return run(args,exec)
  const adapted=explicitPersonalMemoryArgs(source,args)
  const prepared=buildRouterMemory(adapted.memory,{actor:hash(source.actorId),message:{id:source.sourceId,content:source.text},sources:[source]})
  const result=await store.remember(scope,{topic:adapted.topic,key:adapted.key,expectedRevision:0,...prepared,source:{sessionId:'session',messageId:source.sourceId}})
  return {...result,persisted:true}
 })
 assert.throws(()=>explicitPersonalMemoryArgs(undefined,{content}),{code:'MEMORY_CHANNEL_SOURCE_INVALID'})
 const clue='Company style guide.'
 const text='<!-- memory: personal -->\n\n'+renderMemoryContent({...content,clues:clue})
 await execute(write,{path:entry,content:text})
 await assert.rejects(execute(write,{path:entry,content:text}),{code:'MEMORY_PERSONAL_SCOPE_CHANGE_INVALID'})
 const before=(await store.read(scope,{topic:'preference',key:'report'})).entries[0]
 assert.deepEqual(before.context.subject,{kind:'actor',actor:hash(source.actorId),description:content.summary})
 await execute(edit,{path:entry,edits:[{oldText:'Use concise reports.',newText:'Use short reports.'}]})
 const after=(await store.read(scope,{topic:'preference',key:'report'})).entries[0]
 assert.deepEqual(after.context.subject,before.context.subject)
 assert.deepEqual(after.context.evidence,before.context.evidence)
 assert.equal(before.context.clues,clue)
 assert.equal(after.context.clues,clue)
 assert.match(after.text,/\*\*Clues:\*\* Company style guide\./)
 assert.equal(after.originSource.messageId,source.sourceId)
})

test('Pi abort after persistence reports a confirmed mutation, not a safe retry',async t=>{
 const {scope,store,memory,run}=await setup(t)
 const control=new AbortController()
 const [write]=routerMemoryMutations(memory,async(args,exec)=>{
  const result=await run(args,exec)
  control.abort()
  return result
 })
 const exec={signal:control.signal,agent:(()=>{const actor={piSession:{}};memory.officialActors.set(actor,{authorizeWrite:()=>true});return actor})(),callId:'abort-after-write'}
 await assert.rejects(write.execute({path:entry,content:body},exec),{code:'MEMORY_WRITE_UNCONFIRMED',committed:true})
 assert.equal((await store.read(scope,{topic:'preference',key:'report'})).entries[0].text,body)
})

test('optional Clues survive native edits without entering the index or changing the original entry',async t=>{
 const {store,scope,tools:[write,edit],execute}=await setup(t)
 await execute(write,{path:entry,content:body})
 const prior=(await store.read(scope,{topic:'preference',key:'report'})).entries[0]
 const clues='[Examples](https://example.com/style)\n- Search: concise reports'
 const withClues=renderMemoryContent({...content,clues})
 await execute(edit,{path:entry,edits:[{oldText:body,newText:withClues}]})
 const {entries:[saved]}=await store.read(scope,{topic:'preference',key:'report'})
 assert.equal(saved.text,withClues)
 assert.equal(saved.id,prior.id)
 assert.equal(saved.originSource.messageId,prior.source.messageId)
 const {entries:[indexEntry]}=await store.index(scope)
 assert.equal(indexEntry.summary,content.summary)
 assert.ok(isStructuredMemory(saved.text))
 assert.ok(isStructuredMemory(body))
 const heading='\n\n**Clues:**'
 for(const invalid of [body+heading,withClues+heading+' duplicate',body+'\n\n**Why:** duplicate'+heading+' clue']){
  await assert.rejects(execute(write,{path:entry,content:invalid}),{code:'MEMORY_STRUCTURE_INVALID'})
 }
 assert.equal((await store.read(scope,{topic:'preference',key:'report'})).entries[0].text,withClues)
})

test('native Router memory reports a rejected edit without claiming unknown persistence',async t=>{
 const {memory,execute}=await setup(t)
 const {reportedToolEffect}=await import('../src/runtime/tool-effect-feedback.js')
 const {routerMemoryRead}=await import('../src/memory/router-read.js')
 const verify=(code,effect)=>error=>error.code===code&&reportedToolEffect(error)===effect
 let attempts=0
 const [write]=routerMemoryMutations(memory,async()=>{attempts++;throw Object.assign(new Error('write response lost'),{code:'MEMORY_WRITE_UNCONFIRMED'})})
 await assert.rejects(execute(write,{path:entry,content:'plain'}),verify('MEMORY_STRUCTURE_INVALID','not-executed'))
 await assert.rejects(execute(write,{path:'memory/index.md',content:body}),verify('MEMORY_INDEX_LINK_INVALID','not-executed'))
 await assert.rejects(execute(routerMemoryRead(memory),{path:'unlinked.txt'}),verify('MEMORY_INDEX_LINK_INVALID','not-executed'))
 assert.equal(attempts,0)
 await assert.rejects(execute(write,{path:entry,content:body}),verify('MEMORY_WRITE_UNCONFIRMED',undefined))
 assert.equal(attempts,1)
})

test('native edit updates a migrated-style custom index summary with the entry, or on its own',async t=>{
 const {store,scope,tools:[write,edit],execute}=await setup(t)
 await execute(write,{path:entry,content:body})
 assert.ok(edit.parameters.properties.indexSummary)
 await execute(edit,{path:entry,indexSummary:'Locate the delivery checklist.'})
 const first=(await store.read(scope,{topic:'preference',key:'report'})).entries[0]
 assert.equal(first.text,body)
 assert.equal((await store.index(scope)).entries[0].summary,'Locate the delivery checklist.')
 await execute(edit,{path:entry,edits:[{oldText:'Use concise reports.',newText:'Use short reports.'}]})
 assert.equal((await store.index(scope)).entries[0].summary,'Locate the delivery checklist.')
 await assert.rejects(execute(edit,{path:'memory/categories/preference/index.md',indexSummary:'Wrong target.'}),{code:'MEMORY_INDEX_LINK_INVALID'})
 await assert.rejects(execute(edit,{path:entry,edits:[{oldText:'missing',newText:'replacement'}],indexSummary:'Must not commit.'}))
 await execute(edit,{path:entry,edits:[{oldText:'Use short reports.',newText:'Use a short verified report.'}],indexSummary:'Find the delivery checklist and evidence limit.'})
 const saved=(await store.read(scope,{topic:'preference',key:'report'})).entries[0]
 assert.match(saved.text,/Use a short verified report/)
 assert.equal(saved.id,first.id)
 assert.equal(saved.originSource.messageId,first.originSource.messageId)
 assert.equal(saved.revision,first.revision+2)
 const index=await store.index(scope)
 assert.equal(index.entries.length,1)
 assert.equal(index.entries[0].summary,'Find the delivery checklist and evidence limit.')
})
