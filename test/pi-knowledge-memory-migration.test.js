
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {DatabaseSync} from 'node:sqlite'
import {hash,isStructuredMemory} from '../src/memory/format.js'
import {migrateKnowledgeToMemory,normalizeImportedKnowledge} from '../src/memory/knowledge-migration.js'
import {MarkdownMemoryStore} from '../src/memory/store.js'
import {routerMemoryRead} from '../src/memory/router-read.js'
import {openSharedResources} from '../src/shared-resources/store.js'

const scope={kind:'bot',id:hash('bot:shared'),actor:hash('test')}
async function setup(t){
 const root=await mkdtemp(join(tmpdir(),'knowledge-migration-'))
 t.after(()=>rm(root,{recursive:true,force:true}))
 await mkdir(join(root,'data/state'),{recursive:true})
 const path=join(root,'data/state/shared-resources.sqlite')
 const original=Buffer.from('# Fixture attachment\n')
 const store=openSharedResources({dbPath:path,instanceId:'fixture'})
 const actor={actorId:'operator',conversationId:'scope'}
 const result=store.execute(actor,{action:'import',name:'Fixture knowledge',fileName:'fixture.md',indexPath:['Projects','Fixture']},{source:{kind:'fixture'},operation:'import-fixture',file:{size:original.length,*chunks(){yield original}}}).result
 store.execute(actor,{action:'publish',kind:'knowledge',name:'Technical note',indexPath:['Engineering'],body:'Fact paragraph one.\n\nFact paragraph two.'},{source:{kind:'fixture',sourceId:'current-fact',version:1},operation:'publish-fixture'})
 store.close()
 const ledger=new DatabaseSync(join(root,'data/state/tasks.sqlite'))
 try{
  ledger.exec('CREATE TABLE dynamic_sources(id TEXT PRIMARY KEY, body TEXT NOT NULL)')
  ledger.prepare('INSERT INTO dynamic_sources VALUES(?,?)').run('current-fact',JSON.stringify({version:1,groupId:'fixture',messageId:'fact'}))
 }finally{ledger.close()}
 return {root,path,original,result}
}
test('dry run leaves sources and memory untouched; apply preserves exact text, byte identity and two navigation indexes',async t=>{
 const {root,path,original,result}=await setup(t)
 const first=await migrateKnowledgeToMemory(root)
 assert.deepEqual([first.knowledge,first.files,first.memoryEntries],[2,1,2])
 await assert.rejects(readFile(join(root,'data/memory/v2/bot/index.md')),{code:'ENOENT'})
 await assert.rejects(migrateKnowledgeToMemory(root,{apply:true,expectedDigest:'f'.repeat(64)}),/SOURCE_CHANGED/)
 const applied=await migrateKnowledgeToMemory(root,{apply:true,expectedDigest:first.sourceDigest})
 assert.equal(applied.status,'applied')
 const again=await migrateKnowledgeToMemory(root,{apply:true,expectedDigest:first.sourceDigest})
 assert.equal(again.sourceDigest,first.sourceDigest)
 const store=new MarkdownMemoryStore(join(root,'data/memory')),dir=store.directory(scope)
 const index=await store.index(scope)
 assert.equal(index.entries.length,2)
 assert.doesNotMatch(index.markdown,/\/entries\//)
 assert.match(index.markdown,/index\.md/)
 const migrated=index.entries.find(row=>row.title==='Fixture knowledge')
 const record=(await store.read(scope,{path:migrated.path})).entries[0]
 assert.equal(record.migration.id,result.id)
 assert.match(record.text,/fixture\.md/)
 assert.equal(isStructuredMemory(record.text),true)
 assert.match(record.text,/^Summary: /)
 assert.match(record.text,/^\*\*Source:\*\*/m)
 assert.doesNotMatch(record.text,/Imported from an existing|Use within the original/);
 assert.deepEqual(await readFile(join(dir,'materials',hash(original)+'.md')),original)
 const read=routerMemoryRead({store,scope:async()=>scope})
 const view=await read.execute({path:'memory/materials/'+hash(original)+'.md'},{callId:'fixture',agent:{piSession:{model:{input:['text']}}}})
 assert.equal(view.text,original.toString())
 assert.equal(view.view.revision,index.revision)
 assert.deepEqual(view.view.entries,[{id:record.id}])
 const before=new DatabaseSync(path,{readOnly:true})
 try{assert.equal(before.prepare('SELECT count(*) AS n FROM shared_items').get().n,3)}finally{before.close()}
 await writeFile(join(dir,'materials',hash(original)+'.md'),'bad bytes')
 await assert.rejects(migrateKnowledgeToMemory(root,{apply:true,expectedDigest:first.sourceDigest}),/FILE_TARGET_INVALID|FILE_TARGET_CHANGED/)
 await assert.rejects(read.execute({path:'memory/materials/'+hash(original)+'.md'},{callId:'fixture',agent:{piSession:{model:{input:['text']}}}}),/EVOLUTION_VERSION_STALE/)
 await writeFile(join(dir,'materials',hash(original)+'.md'),original)
 const renamed=await store.remember(scope,{topic:migrated.topic,key:migrated.key,title:'Renamed without replacing data',expectedRevision:1,source:{messageId:'rename',sessionId:'fixture'}})
 assert.equal((await store.readMaterial(scope,'materials/'+hash(original)+'.md')).revision,renamed.revision)
 await store.forget(scope,{topic:migrated.topic,key:migrated.key,source:{messageId:'forget',sessionId:'fixture'}})
 await assert.rejects(store.readMaterial(scope,'materials/'+hash(original)+'.md'),/MEMORY_INDEX_LINK_INVALID/)
 assert.deepEqual(await readFile(join(dir,'materials',hash(original)+'.md')),original)
})

test('withdrawn publication sources stay out of shared memory while original audit is retained',async t=>{
 const {root}=await setup(t)
 const ledger=new DatabaseSync(join(root,'data/state/tasks.sqlite'))
 try{
  ledger.prepare('INSERT OR REPLACE INTO dynamic_sources VALUES(?,?)').run('current-fact',JSON.stringify({version:1,groupId:'fixture',messageId:'fact',retracted:true}))
 }finally{ledger.close()}
 const proposed=await migrateKnowledgeToMemory(root)
 assert.equal(proposed.withheldSourceVersions,1)
 assert.equal(proposed.memoryEntries,1)
 await migrateKnowledgeToMemory(root,{apply:true,expectedDigest:proposed.sourceDigest})
 const store=new MarkdownMemoryStore(join(root,'data/memory'))
 const choices=await store.index(scope)
 assert.deepEqual(choices.entries.map(row=>row.title),['Fixture knowledge'])
})

test('missing authoritative ledger keeps source-bound material out of memory without removing the old source',async t=>{
 const {root,path}=await setup(t)
 await rm(join(root,'data/state/tasks.sqlite'))
 const plan=await migrateKnowledgeToMemory(root)
 assert.equal(plan.withheldSourceVersions,1)
 assert.equal(plan.memoryEntries,1)
 await migrateKnowledgeToMemory(root,{apply:true,expectedDigest:plan.sourceDigest})
 const store=new MarkdownMemoryStore(join(root,'data/memory'))
 assert.deepEqual((await store.index(scope)).entries.map(row=>row.title),['Fixture knowledge'])
 const ledger=new DatabaseSync(path,{readOnly:true})
 try{assert.equal(ledger.prepare("SELECT count(*) AS n FROM shared_items WHERE withdrawn=0").get().n,3)}finally{ledger.close()}
})

test('a completed import retries its original fingerprint only and does not undo a forgotten entry',async t=>{
 const {root}=await setup(t)
 const plan=await migrateKnowledgeToMemory(root)
 await migrateKnowledgeToMemory(root,{apply:true,expectedDigest:plan.sourceDigest})
 const dir=join(root,'data/memory/v2/bot')
 const meta=JSON.parse(await readFile(join(dir,'scope.json'),'utf8'))
 assert.deepEqual(meta.knowledgeImport,{version:1,sourceDigest:plan.sourceDigest})
 const store=new MarkdownMemoryStore(join(root,'data/memory')),target=(await store.index(scope)).entries.find(row=>row.title==='Technical note')
 await store.forget(scope,{topic:target.topic,key:target.key,source:{messageId:'forget-fact',sessionId:'fixture'}})
 await migrateKnowledgeToMemory(root,{apply:true,expectedDigest:plan.sourceDigest})
 assert.equal((await store.index(scope)).entries.some(row=>row.title==='Technical note'),false)
 const db=new DatabaseSync(join(root,'data/state/tasks.sqlite'))
 try{db.prepare('UPDATE dynamic_sources SET body=? WHERE id=?').run(JSON.stringify({version:1,groupId:'fixture',messageId:'fact',retracted:true}),'current-fact')}finally{db.close()}
 await assert.rejects(migrateKnowledgeToMemory(root),/SOURCE_CHANGED_AFTER_MIGRATION/)
 assert.equal((await store.index(scope)).entries.some(row=>row.title==='Technical note'),false)
})

for(const [title,fileName,original] of [
 ['binary extension','raw.png',Buffer.from([137,80,78,71,13,10,26,10])],
 ['invalid UTF-8 under text extension','raw.md',Buffer.from([0x63,0xc3,0x28])],
 ['binary controls under text extension','raw.md',Buffer.from([0x63,0x00,0x28])],
 ['too large for native memory read','raw.md',Buffer.alloc(2*1024*1024+1,0x61)],
])test('preflight preserves '+title+' untouched and does not begin an unreadable import',async t=>{
 const {root,path}=await setup(t)
 const store=openSharedResources({dbPath:path,instanceId:'fixture'})
 try{store.execute({actorId:'operator',conversationId:'scope'},{action:'import',name:'Attachment fallback',fileName,indexPath:['Fixture']},{source:{kind:'fixture'},operation:'legacy-unsupported',file:{size:original.length,*chunks(){for(let offset=0;offset<original.length;offset+=256*1024)yield original.subarray(offset,offset+256*1024)}}})}finally{store.close()}
 const bytes=await readFile(path)
 await assert.rejects(migrateKnowledgeToMemory(root),/FILE_NATIVE_READ_UNSUPPORTED/)
 await assert.rejects(readFile(join(root,'data/memory/v2/bot/index.md')),{code:'ENOENT'})
 assert.deepEqual(await readFile(path),bytes)
})

test('a coupled attachment update verifies the exact linked knowledge version source too',async t=>{
 const {root,path,result}=await setup(t)
 const store=openSharedResources({dbPath:path,instanceId:'fixture'}),bytes=Buffer.from('# Replacement fixture\n')
 try{
  store.execute({actorId:'operator',conversationId:'scope'},{
   action:'update',kind:'file',id:result.file.id,expectedVersion:1,name:result.name,fileName:'fixture.md',knowledge:{id:result.id,expectedVersion:1}
  },{source:{kind:'fixture',sourceId:'updated-file-fact',version:1},operation:'couple-update',file:{size:bytes.length,*chunks(){yield bytes}}})
 }finally{store.close()}
 const ledger=new DatabaseSync(join(root,'data/state/tasks.sqlite'))
 try{ledger.prepare('INSERT INTO dynamic_sources VALUES(?,?)').run('updated-file-fact',JSON.stringify({version:1,groupId:'fixture',messageId:'update-fact',retracted:true}))}finally{ledger.close()}
 const plan=await migrateKnowledgeToMemory(root)
 assert.equal(plan.withheldSourceVersions,2)
 assert.equal(plan.memoryEntries,1)
 assert.equal(plan.referencedAndCurrentFiles,0)
})

test('repairs earlier plain imported entries without touching provenance, text, index or attachments',async t=>{
 const {root}=await setup(t),first=await migrateKnowledgeToMemory(root)
 await migrateKnowledgeToMemory(root,{apply:true,expectedDigest:first.sourceDigest})
 const store=new MarkdownMemoryStore(join(root,'data/memory'))
 const [descriptor]=(await store.index(scope)).entries
 const old=(await store.read(scope,{path:descriptor.path})).entries[0]
 const raw=old.text.slice('Summary: '.length).replace('**Source:** ','来源：')
 await store.transaction(scope,s=>{s.topics.get(descriptor.topic).entries.find(e=>e.id===old.id).text=raw;s.mark()})
 const plan=await normalizeImportedKnowledge(store)
 assert.equal(plan.count,1)
 await assert.rejects(normalizeImportedKnowledge(store,{apply:true,expectedDigest:'0'.repeat(64)}),/MEMORY_FORMAT_CHANGED/)
 await normalizeImportedKnowledge(store,{apply:true,expectedDigest:plan.digest})
 const current=(await store.read(scope,{path:descriptor.path})).entries[0]
 assert.equal(current.text,old.text)
 assert.equal(current.revision,old.revision+1)
 assert.deepEqual(current.migration,old.migration)
 assert.deepEqual(current.source,old.source)
 const entry=(await store.index(scope)).entries.find(x=>x.id===old.id)
 assert.equal(entry.title,descriptor.title)
 assert.equal(entry.summary,descriptor.summary)
 assert.equal((await normalizeImportedKnowledge(store)).count,0)
 assert.equal((await migrateKnowledgeToMemory(root,{apply:true,expectedDigest:first.sourceDigest})).status,'applied')
})

test('old headings and leading blank lines do not block importing the catalog',async t=>{
 const {root,path}=await setup(t),old='\nSummary: Existing summary\n\n**Why:** A source heading.'
 const oldStore=openSharedResources({dbPath:path,instanceId:'fixture'})
 oldStore.execute({actorId:'operator',conversationId:'scope'},{action:'publish',kind:'knowledge',name:'Headings in legacy text',indexPath:['Engineering'],body:old},{source:{kind:'fixture'},operation:'publish-headings'})
 oldStore.close()
 const plan=await migrateKnowledgeToMemory(root)
 await migrateKnowledgeToMemory(root,{apply:true,expectedDigest:plan.sourceDigest})
 const store=new MarkdownMemoryStore(join(root,'data/memory'))
 const row=(await store.index(scope)).entries.find(e=>e.title==='Headings in legacy text')
 const record=(await store.read(scope,{path:row.path})).entries[0]
 assert.equal(isStructuredMemory(record.text),true)
 assert.match(record.text,/^> Summary: Existing summary$/m)
 assert.match(record.text,/^> \*\*Why:\*\* A source heading\.$/m)
 assert.equal((await store.index(scope)).entries.length,3)
})

test('verified legacy placeholder form is preserved on replay, not emitted for a fresh import',async t=>{
 const {root}=await setup(t),plan=await migrateKnowledgeToMemory(root)
 await migrateKnowledgeToMemory(root,{apply:true,expectedDigest:plan.sourceDigest})
 const store=new MarkdownMemoryStore(join(root,'data/memory'))
 const [desc]=(await store.index(scope)).entries
 const current=(await store.read(scope,{path:desc.path})).entries[0]
 const guidance='\n\n**Why:** Imported from an existing knowledge record; no extra factual inference.\n\n**How to apply:** Use within the original subject and scope. Check the current authoritative source before applying time-sensitive information.'
 const legacy=current.text.replace('**Source:** ','来源：')+guidance
 await store.transaction(scope,state=>{
  state.topics.get(desc.topic).entries.find(e=>e.id===current.id).text=legacy
  delete state.meta.knowledgeImport
  state.mark()
 })
 assert.equal((await migrateKnowledgeToMemory(root,{apply:true,expectedDigest:plan.sourceDigest})).status,'applied')
 assert.equal((await store.read(scope,{path:desc.path})).entries[0].text,legacy)
 assert.equal(isStructuredMemory('Summary: One fact\n\n**Source:** unspecified'),false)
})
