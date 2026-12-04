import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {performance} from 'node:perf_hooks'
import {MarkdownMemoryStore} from '../src/memory/store.js'
import {memoryScope} from '../src/memory/scope.js'

const size=Number(process.argv[2]??128)
if(!Number.isSafeInteger(size)||size<32||size>4096)throw new Error('entry count must be an integer between 32 and 4096')
const root=await mkdtemp(join(tmpdir(),'night-memory-bench-'))
const scope=memoryScope({actorId:'fixture'})
const store=new MarkdownMemoryStore(root)
const source=id=>({sessionId:'benchmark',messageId:id})
const item=(n,text,id,revision)=>({topic:'topic-'+n%32,key:'entry-'+n,text,source:source(id),expectedRevision:revision})
const samples={}
const timed=async(name,run)=>{
 const start=performance.now(),result=await run()
 ;(samples[name]??=[]).push(performance.now()-start)
 return result
}
try{
 // Seeding is outside the timed workload; use one isolated transaction.
 const now=new Date().toISOString()
 await store.transaction(scope,state=>{
  for(let n=0;n<size;n++){
   const {topic,key,text,source:from}=item(n,'lookup'+n,'seed-'+n,0)
   const group=state.topics.get(topic)??{topic,entries:[]}
   group.entries.push({id:randomUUID(),key,text,revision:1,scope:scope.kind,createdAt:now,updatedAt:now,source:{...from,observedAt:now,actor:scope.actor},origins:[]})
   state.topics.set(topic,group)
  }
  state.mark()
 })
 console.log(JSON.stringify({stage:'seeded',entries:size}))
 for(let n=0;n<24;n++){
  const id=size-24+n,needle='lookup'+id
  const hits=await timed('search',()=>store.search(scope,{query:needle,mode:'relevant-index',limit:1}))
  assert.equal(hits.entries[0]?.key,'entry-'+id)
  assert.equal((await timed('read',()=>store.read(scope,{topic:'topic-'+id%32,key:'entry-'+id,includeSources:false}))).entries[0]?.text,needle)
 }
 for(let n=0;n<8;n++){
  const id=size-8+n,updated='corrected '+id
  const outcomes=await timed('twoUpdatesSameRevision',()=>Promise.allSettled([
   store.remember(scope,item(id,updated+' a','update-a-'+n,1)),
   store.remember(scope,item(id,updated+' b','update-b-'+n,1)),
  ]))
  assert.equal(outcomes.filter(v=>v.status==='fulfilled').length,1)
  assert.equal(outcomes.find(v=>v.status==='rejected')?.reason?.code,'MEMORY_REVISION_CONFLICT')
  const receipt=await timed('forget',()=>store.forget(scope,{topic:'topic-'+id%32,key:'entry-'+id,expectedRevision:2,source:source('delete-'+n)}))
  assert.equal(receipt.forgotten,true)
 }
 const check=new MarkdownMemoryStore(root)
 try{
  for(let n=size-8;n<size;n++){
   const result=await check.search(scope,{query:'corrected '+n,mode:'index'})
   assert.equal(result.entries.length,0)
   assert.equal((await check.read(scope,{topic:'topic-'+n%32,key:'entry-'+n})).entries.length,0)
  }
  assert.equal((await check.index(scope)).entries.length,size-8)
 }finally{await check.close()}
 const report=Object.fromEntries(Object.entries(samples).map(([key,values])=>{
  values.sort((a,b)=>a-b)
  const percentile=p=>Math.round(values[Math.ceil(values.length*p)-1]*10)/10
  return [key,{samples:values.length,p50:percentile(.5),p95:percentile(.95)}]
 }))
 console.log(JSON.stringify({entries:size,unit:'ms',...report,reopened:true}))
}finally{await store.close();await rm(root,{recursive:true,force:true})}
