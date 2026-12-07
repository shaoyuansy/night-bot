import test from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {mkdtemp,rm,readFile,writeFile} from 'node:fs/promises'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {fileURLToPath} from 'node:url'
import {tmpdir} from 'node:os'
import {MarkdownMemoryStore} from '../src/memory/store.js'
import {memoryScope} from '../src/memory/scope.js'
import {entryPath} from '../src/memory/layered-format.js'
import {HOT_PERIOD_MS,memoryTemperature,memoryTemperatureId} from '../src/memory/temperature.js'
import {verifiedLegacyBodyUpdatedAt} from '../src/memory/previous.js'

const created=Date.parse('2026-11-13T07:00:00.000Z')
const latest=Date.parse('2026-12-07T04:47:15.897Z')
const now=Date.parse('2026-12-07T08:00:00.000Z')
const at=value=>new Date(value).toISOString()
async function fixture(t,{portable=false,initialTime=created}={}){
 let clock=initialTime,seq=0
 const root=await mkdtemp(join(tmpdir(),'memory-body-timestamp-repair-')),scope=memoryScope({actorId:'host'}),reads=[]
 const memoryRoot=portable?join(root,'data','memory'):root
 const store=new MarkdownMemoryStore(memoryRoot,{now:()=>clock,onRead:name=>reads.push(name)})
 t.after(async()=>{await store.close();await rm(root,{recursive:true,force:true})})
 const remember=async(topic,key,args)=>store.remember(scope,{topic,key,...args,source:{sessionId:'test-time-repair',messageId:'write-'+(++seq)}})
 const read=async(topic,key)=>(await store.read(scope,{topic,key,includePrevious:true})).entries[0]
 const seed=async(keys,{time=latest,topic='experience'}={})=>{
  clock=initialTime
  for(const key of keys)await remember(topic,key,{text:'Original reasoning and safe check.',expectedRevision:0,title:'Custom title '+key,indexSummary:'Custom extract '+key})
  clock=time
  for(const key of keys)await remember(topic,key,{text:'Different reasoning with a verified safe check.',expectedRevision:1})
  // Encode exactly the legacy canonical shape, before bodyUpdatedAt existed.
  await store.transaction(scope,state=>{
   for(const e of state.topics.get(topic).entries)if(keys.includes(e.key))delete e.bodyUpdatedAt
   state.mark()
  })
  clock=now
 }
 return {root,store,scope,reads,read,remember,seed,setClock:value=>clock=value}
}

test('targeted repair uses verified legacy body timestamps and one durable generation',async t=>{
 const f=await fixture(t)
 await f.seed(['case-a','case-b','unselected'])
 await f.seed(['other-category'],{topic:'preferences'})
 await f.remember('experience','candidate-unselected',{text:'Unrelated retained candidate.',candidate:true})
 const candidatePath=join(f.store.directory(f.scope),'candidates.md'),candidateBefore=await readFile(candidatePath)
 const keys=['case-a','case-b'],before=await Promise.all(keys.map(key=>f.read('experience',key))),indexBefore=await f.store.index(f.scope)
 const entries=keys.map(key=>({key,expectedRevision:2})),request={topic:'experience',entries}
 f.reads.length=0
 const preview=await f.store.reconcileLegacyBodyUpdatedAtBatch(f.scope,request)
 assert.equal(preview.eligible,2)
 assert.deepEqual(preview.entries.map(row=>[row.key,row.bodyUpdatedAt]),keys.map(key=>[key,at(latest)]))
 assert.match(preview.digest,/^[a-f0-9]{64}$/)
 assert.equal(f.reads.includes(entryPath('experience','unselected')),false)
 assert.equal(f.reads.includes(entryPath('preferences','other-category')),false)
 assert.equal(f.reads.includes('candidates.md'),false)
 assert.equal((await f.store.index(f.scope)).revision,indexBefore.revision)
 const applied=await f.store.reconcileLegacyBodyUpdatedAtBatch(f.scope,{...request,expectedDigest:preview.digest})
 assert.equal(applied.updated,2)
 assert.equal(applied.scopeRevision,indexBefore.revision+1)
 assert.deepEqual(await readFile(candidatePath),candidateBefore)
 assert.deepEqual(await Promise.all(keys.map(key=>f.read('experience',key))),before.map(row=>({...row,bodyUpdatedAt:at(latest)})))
 assert.equal((await f.read('experience','unselected')).bodyUpdatedAt,undefined)
 const reopened=new MarkdownMemoryStore(f.root,{now:()=>now})
 t.after(()=>reopened.close())
 const indexAfter=await reopened.index(f.scope)
 for(const key of keys){
  const indexRow=indexAfter.entries.find(x=>x.key===key)
  const original=indexBefore.entries.find(x=>x.key===key)
  assert.equal(indexRow.updatedAt,original.updatedAt)
  assert.equal(indexRow.revision,original.revision)
  assert.equal(indexRow.title,original.title)
  assert.equal(indexRow.summary,original.summary)
  const id=memoryTemperatureId(indexRow.id)
  assert.equal(memoryTemperature({checkedAt:now},indexRow),'hot')
  assert.equal(memoryTemperature({checkedAt:latest+HOT_PERIOD_MS+1},indexRow),'cold')
  assert.equal(memoryTemperature({checkedAt:now,manual:{[id]:{state:'cold',at:latest-1000}}},indexRow),'cold')
 }
 assert.equal((await reopened.reconcileLegacyBodyUpdatedAtBatch(f.scope,{...request,expectedDigest:preview.digest})).updated,0)
 assert.equal((await reopened.index(f.scope)).revision,indexAfter.revision)
})

test('index-only edits, equivalent bodies and missing saved history never yield an apply digest',async t=>{
 const f=await fixture(t)
 await f.seed(['gap','whitespace','imported','real'])
 await f.remember('experience','gap',{title:'Historical index-only title',expectedRevision:2})
 await f.store.transaction(f.scope,state=>{
  const items=state.topics.get('experience').entries
  delete items.find(e=>e.key==='gap').bodyUpdatedAt // pre-upgrade index edit preserved the rev1 snapshot
  items.find(e=>e.key==='whitespace').previous.text='Different  reasoning   with a verified safe check.'
  delete items.find(e=>e.key==='imported').previous
  state.mark()
 })
 const selected=['gap','whitespace','imported','real']
 const before=(await f.store.index(f.scope)).revision
 const request={topic:'experience',entries:selected.map(key=>({key,expectedRevision:key==='gap'?3:2}))}
 const preview=await f.store.reconcileLegacyBodyUpdatedAtBatch(f.scope,request)
 assert.equal(preview.eligible,1)
 assert.equal(preview.digest,undefined)
 await assert.rejects(f.store.reconcileLegacyBodyUpdatedAtBatch(f.scope,{...request,expectedDigest:'0'.repeat(64)}),{code:'MEMORY_BODY_TIMESTAMP_REPAIR_STALE'})
 assert.equal((await f.store.index(f.scope)).revision,before)
 assert.equal((await f.read('experience','real')).bodyUpdatedAt,undefined)
})

test('a changed selected revision invalidates the whole preview',async t=>{
 const f=await fixture(t)
 await f.seed(['stale-a','stale-b'])
 const request={topic:'experience',entries:['stale-a','stale-b'].map(key=>({key,expectedRevision:2}))}
 const preview=await f.store.reconcileLegacyBodyUpdatedAtBatch(f.scope,request)
 assert.ok(preview.digest)
 await f.remember('experience','stale-b',{title:'Renamed after preview.',expectedRevision:2})
 const before=(await f.store.index(f.scope)).revision
 await assert.rejects(f.store.reconcileLegacyBodyUpdatedAtBatch(f.scope,{...request,expectedDigest:preview.digest}),{code:'MEMORY_BODY_TIMESTAMP_REPAIR_STALE'})
 assert.equal((await f.read('experience','stale-a')).bodyUpdatedAt,undefined)
 assert.equal((await f.store.index(f.scope)).revision,before)
})

test('legacy inference rejects noncanonical, future, equal or reverse-ordered dates',()=>{
 const e={revision:2,text:'new',createdAt:at(created),updatedAt:at(latest),previous:{text:'old',revision:1,updatedAt:at(created)}}
 assert.equal(verifiedLegacyBodyUpdatedAt(e,now),at(latest))
 for(const value of [
  {...e,updatedAt:'2026-12-07 04:47:15'},
  {...e,updatedAt:at(now+1)},
  {...e,updatedAt:at(created)},
  {...e,previous:{...e.previous,updatedAt:at(created-1)}},
  {...e,bodyUpdatedAt:at(created)},
 ])assert.equal(verifiedLegacyBodyUpdatedAt(value,now),undefined)
})


test('committed repair redo recovers the complete batch after interruption',async t=>{
 const f=await fixture(t)
 await f.seed(['redo-a','redo-b','leave-alone'])
 const request={topic:'experience',entries:['redo-a','redo-b'].map(key=>({key,expectedRevision:2}))}
 const preview=await f.store.reconcileLegacyBodyUpdatedAtBatch(f.scope,request)
 const revision=(await f.store.index(f.scope)).revision
 let journal
 f.store.beforeApply=async()=>{
  journal=JSON.parse(await readFile(join(f.store.directory(f.scope),'pending.json'),'utf8'))
  throw Error('simulated process stop before applying committed redo')
 }
 await assert.rejects(f.store.reconcileLegacyBodyUpdatedAtBatch(f.scope,{...request,expectedDigest:preview.digest}),{code:'MEMORY_COMMIT_UNCERTAIN'})
 assert.deepEqual(journal.writes.map(([name])=>name).sort(),['scope.json',...request.entries.map(({key})=>entryPath(request.topic,key))].sort())
 await f.store.close()
 const reopened=new MarkdownMemoryStore(f.root,{now:()=>now})
 t.after(()=>reopened.close())
 const view=await reopened.index(f.scope)
 assert.equal(view.revision,revision+1)
 assert.ok(view.entries.filter(row=>row.key.startsWith('redo-')).every(row=>row.bodyUpdatedAt===at(latest)))
 assert.equal(view.entries.find(row=>row.key==='leave-alone').bodyUpdatedAt,undefined)
})

test('operator CLI previews the exact keys and applies the batch only with its digest',async t=>{
 const clock=Date.now()
 const f=await fixture(t,{portable:true,initialTime:clock-HOT_PERIOD_MS*2})
 const touch=clock-5000
 await f.seed(['cli-one','cli-two'],{time:touch})
 const configPath=join(f.root,'config.json')
 await writeFile(configPath,JSON.stringify({installRoot:f.root,dataDir:'data',shell:'bash',model:{provider:'openai',model:'gpt-4.1'},
  providers:{openai:{apiKeyEnv:'OPENAI_API_KEY'}},skillDirs:[]}))
 const cli=fileURLToPath(new URL('../bin/night-bot-data.js',import.meta.url)),run=promisify(execFile)
 const args=[cli,configPath,'memory-body-time-batch','experience','cli-one:2','cli-two:2']
 const preview=JSON.parse((await run(process.execPath,args)).stdout)
 assert.equal(preview.eligible,2)
 assert.equal((await f.read('experience','cli-one')).bodyUpdatedAt,undefined)
 await assert.rejects(run(process.execPath,[...args,'--apply','0'.repeat(64)]),error=>error.stderr.includes('MEMORY_BODY_TIMESTAMP_REPAIR_STALE'))
 const applied=JSON.parse((await run(process.execPath,[...args,'--apply',preview.digest])).stdout)
 assert.equal(applied.updated,2)
 assert.equal((await f.read('experience','cli-one')).bodyUpdatedAt,at(touch))
 assert.equal((await f.read('experience','cli-two')).bodyUpdatedAt,at(touch))
})
