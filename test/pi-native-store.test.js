import {tmpdir} from 'node:os'
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm,readFile,appendFile,mkdir,cp,writeFile,rename} from 'node:fs/promises'
import {join} from 'node:path'
import {Context} from '@deepseek-ai/cordis'
import {SessionManager,buildSessionProjection} from '@earendil-works/pi-coding-agent'
import PiPersistence from '../src/pi-session-persistence.js'
import * as Authority from '../src/pi-authority.js'
import {decodePiJournal} from '../src/runtime/pi-journal.js'

async function fixture(t){
 const root=await mkdtemp(join(tmpdir(),'night-native-store-')),ctx=new Context();await ctx.plugin(Authority)
 const backend=new PiPersistence(ctx,{root:join(root,'sessions')})
 t.after(async()=>{await ctx.fiber.dispose();await rm(root,{recursive:true,force:true})})
 return {root,ctx,backend,header:id=>({version:4,id,createdAt:Date.now(),isSeeded:false,cwd:root})}
}
const message=text=>({role:'user',content:[{type:'text',text}],timestamp:Date.now()})
test('official native entries persist directly with branch leaf and no Host history',async t=>{
 const f=await fixture(t),h=await f.backend.createNative(f.header('native'))
 h.manager.appendMessage(message('first'));const first=h.manager.getLeafId()
 h.manager.appendMessage(message('second'));await h.commit()
 assert.throws(()=>h.enqueue({type:'user/message'}),{code:'PI_SESSION_NATIVE_HOST_EVENT_FORBIDDEN'})
 h.manager.branch(first);await h.commit()
 const path=f.backend.path(h.id),bytes=await readFile(path),data=decodePiJournal(bytes,h.id,{requireComplete:true})
 assert.equal(data.format,'pi-native-v1');assert.equal('events' in data,false)
 assert.deepEqual(buildSessionProjection(data.entries,data.entries.at(-1).id).messages.map(m=>m.content[0].text),['first'])
 assert.equal(data.entries.filter(e=>e.type==='message').length,2)
 assert.equal((await f.backend.stat(h.id)).nativeEntryCount,data.entries.length)
 assert.deepEqual((await f.backend.list()).map(row=>row.format),['pi-native-v1'])
 await h.close();const restored=await f.backend.openNative('native')
 assert.deepEqual(restored.manager.buildSessionProjection().messages.map(m=>m.content[0].text),['first'])
 restored.manager.appendMessage(message('third'));await restored.close()
 assert.ok((await readFile(path)).subarray(0,bytes.length).equals(bytes))
})
test('native typed receipts require registered business schema; no generic events',async t=>{
 const f=await fixture(t),h=await f.backend.createNative(f.header('audit'),{auditKinds:{'approval/asked':v=>typeof v.id==='string'}})
 assert.throws(()=>h.appendAudit({version:1,domain:'approval',kind:'asked',payload:{}}))
 assert.throws(()=>h.appendAudit({version:1,domain:'approval',kind:'user',payload:{}}))
 h.appendAudit({version:1,domain:'approval',kind:'asked',payload:{id:'request'}});await h.commit()
 assert.deepEqual(await h.readAudit(),[{version:1,domain:'approval',kind:'asked',payload:{id:'request'}}]);await h.close()
})
test('native open rejects uncommitted tails without mutation and rejects legacy upgrade',async t=>{
 const f=await fixture(t),h=await f.backend.createNative(f.header('tail'));h.manager.appendMessage(message('safe'));await h.close()
 const path=f.backend.path('tail');await appendFile(path,'{"torn":');const bytes=await readFile(path)
 await assert.rejects(f.backend.openNative('tail'),{code:'PI_SESSION_UNCOMMITTED_TAIL'})
 assert.deepEqual(await readFile(path),bytes)
 const foreign=SessionManager.inMemory(f.root);foreign.newSession({id:'old'});foreign.appendCustomEntry('night.header',{header:f.header('old'),inheritedEventCount:0})
 await writeFile(f.backend.path('old'),[foreign.getHeader(),...foreign.getEntries()].map(entry=>JSON.stringify(entry)).join('\n')+'\n')
 const before=await readFile(f.backend.path('old'))
 await assert.rejects(f.backend.openNative('old'),{code:'PI_SESSION_FORMAT_UNSUPPORTED'})
 assert.deepEqual(await readFile(f.backend.path('old')),before)
 assert.equal(f.backend.create,undefined);assert.equal(f.backend.open,undefined)
})
test('native reader keeps the last committed cut and never reuses it for changed bytes',async t=>{
 const f=await fixture(t),h=await f.backend.createNative(f.header('multi-commit'))
 h.manager.appendMessage(message('已提交甲'));await h.commit()
 h.manager.appendMessage(message('已提交乙'));await h.close()
 const path=f.backend.path(h.id),bytes=await readFile(path),first=await f.backend.readNative(h.id,{requireComplete:true})
 await appendFile(path,JSON.stringify({type:'message',id:'tail-only',parentId:first.entries.at(-1).id,timestamp:'2026-01-01T00:00:00.000Z',message:message('未提交')})+'\n')
 const prefix=decodePiJournal(await readFile(path),h.id)
 assert.equal(prefix.committedBytes,bytes.length)
 assert.deepEqual(prefix.entries,first.entries)
 await assert.rejects(f.backend.readNative(h.id,{requireComplete:true}),{code:'PI_SESSION_UNCOMMITTED_TAIL'})
 const changed=Buffer.from(bytes.toString('utf8').replace('已提交甲','已提交丙'))
 assert.equal(changed.length,bytes.length)
 await writeFile(path,changed)
 await assert.rejects(f.backend.readNative(h.id,{requireComplete:true}),{code:'PI_SESSION_CHECKSUM_MISMATCH'})
})

test('native owner shares lease with old writer and abort never publishes',async t=>{
 const f=await fixture(t),h=await f.backend.createNative(f.header('lease'))
 await assert.rejects(f.backend.openNative('lease'))
 await assert.rejects(f.backend.createNative(f.header('lease')),{name:'SessionAlreadyOwnedError'})
 const controller=new AbortController();controller.abort()
 await assert.rejects(h.commit({signal:controller.signal}),{name:'AbortError'})
 h.manager.appendMessage(message('after abort'));await h.close()
 assert.equal(decodePiJournal(await readFile(f.backend.path('lease')),'lease',{requireComplete:true}).entries.filter(e=>e.type==='message').length,1)
})

test('readNative uses committed cut without flushing live manager or copying authority',async t=>{
 const f=await fixture(t),h=await f.backend.createNative(f.header('cut'))
 h.manager.appendMessage(message('committed'));await h.commit();h.manager.appendMessage(message('inflight'))
 const path=f.backend.path(h.id),bytes=await readFile(path),data=await f.backend.readNative(h.id)
 assert.deepEqual(data.context.piMessages.map(m=>m.content[0].text),['committed'])
 data.context.piMessages[0].content[0].text='tamper'
 assert.equal((await f.backend.readNative(h.id)).context.piMessages[0].content[0].text,'committed')
 assert.deepEqual(await readFile(path),bytes);assert.equal(h.manager.buildSessionProjection().messages.length,2)
 await h.close()
})

test('native task router requires existing binding, exact cwd and Host writer scope',async t=>{
 const {installTaskSessionPersistence}=await import('../packages/dingtalk-core/task-session-persistence.js')
 const f=await fixture(t);f.ctx.provide('agents',{create(){},resume(){},get(){}})
 const router=await installTaskSessionPersistence(f.ctx,{root:f.root}),taskId='task',id='routed-native',cwd=join(f.root,'tasks',taskId,'work')
 await router.register({taskId,sessionId:id,cwd})
 const header={...f.header(id),cwd}
 await assert.rejects(f.backend.createNative(header),{code:'TASK_SESSION_HOST_WRITER_REQUIRED'})
 await assert.rejects(router.runOwned({taskId,sessionId:id},()=>f.backend.createNative({...header,cwd:f.root})),{code:'TASK_SESSION_CWD_MISMATCH'})
 const h=await router.runOwned({taskId,sessionId:id},()=>f.backend.createNative(header))
 h.manager.appendMessage(message('task-only'));await h.close()
 await assert.rejects(f.backend.openNative(id),{code:'TASK_SESSION_HOST_WRITER_REQUIRED'})
 assert.deepEqual((await f.backend.readNative(id)).context.piMessages.map(m=>m.content[0].text),['task-only'])
 const reopened=await router.runOwned({taskId,sessionId:id},()=>f.backend.openNative(id));await reopened.close()
 await router.close()
})

test('official compaction and branch summary survive direct commit unchanged',async t=>{
 const f=await fixture(t),h=await f.backend.createNative(f.header('summary'))
 h.manager.appendMessage(message('old'));h.manager.appendMessage(message('keep'));const keep=h.manager.getLeafId()
 h.manager.appendCompaction('official summary',keep,100)
 h.manager.branchWithSummary(keep,'official branch summary')
 const expected=structuredClone(h.manager.buildSessionProjection().messages)
 await h.commit();await h.close()
 const actual=await f.backend.readNative('summary')
 assert.deepEqual(actual.context.piMessages,expected)
 assert.ok(actual.context.projection.entries.some(e=>e.sourceEntry.type==='branch_summary'))
 const reopened=await f.backend.openNative('summary');assert.deepEqual(reopened.manager.buildSessionProjection().messages,expected);await reopened.close()
})


test('native portable copy restores logical cwd without rewriting original Pi bytes or user text',async t=>{
 const {runtimePaths}=await import('../src/runtime/paths.js'),{portablePaths}=await import('../src/runtime/portable.js')
 const root=await mkdtemp(join(tmpdir(),'night-native-portable-')),contexts=[]
 t.after(async()=>{for(const ctx of contexts)await ctx.fiber.dispose();await rm(root,{recursive:true,force:true})})
 async function setup(installRoot){const paths=runtimePaths({installRoot});await mkdir(paths.workspaces,{recursive:true});const ctx=new Context();contexts.push(ctx);ctx.provide('portablePaths',portablePaths(paths));await ctx.plugin(Authority);return {paths,ctx,backend:new PiPersistence(ctx,{root:join(paths.state,'sessions')})}}
 const source=await setup(join(root,'source')),header={version:4,id:'portable',createdAt:Date.now(),isSeeded:false,cwd:source.paths.workspaces}
 const h=await source.backend.createNative(header);h.manager.appendMessage(message(source.paths.workspaces));await h.close()
 const bytes=await readFile(source.backend.path('portable'));await source.ctx.fiber.dispose();await cp(source.paths.installRoot,join(root,'target'),{recursive:true})
 const target=await setup(join(root,'target')),read=await target.backend.readNative('portable')
 assert.equal(read.header.cwd,target.paths.workspaces);assert.equal(read.context.piMessages[0].content[0].text,source.paths.workspaces)
 const reopened=await target.backend.openNative('portable');assert.equal(reopened.manager.getCwd(),target.paths.workspaces);await reopened.close()
 assert.deepEqual(await readFile(target.backend.path('portable')),bytes)
})

test('native context edits retain original evidence and use official projection on restore',async t=>{
 const f=await fixture(t),h=await f.backend.createNative(f.header('edit'))
 const target=h.manager.appendMessage(message('original'))
 await h.commit();h.manager.appendContextEdit(target,{content:[{type:'text',text:'replacement'}]});await h.close()
 const data=decodePiJournal(await readFile(f.backend.path('edit')),'edit',{requireComplete:true})
 assert.equal(data.entries.find(e=>e.id===target).message.content[0].text,'original')
 assert.equal((await f.backend.readNative('edit')).context.piMessages[0].content[0].text,'replacement')
})

test('multi-batch listing preserves strict central, routed and live snapshots without rewriting journals',async t=>{
 const f=await fixture(t),routes=new Map();f.backend.taskRoutes=routes
 const ids=Array.from({length:18},(_,i)=>'list-'+i)
 for(const id of ids){const h=await f.backend.createNative(f.header(id));h.manager.appendMessage(message('retained-'+id));await h.close()}
 const directory=join(f.root,'task-session');await mkdir(directory)
 routes.set('routed',join(directory,'routed.pi.jsonl'))
 const routed=await f.backend.createNative(f.header('routed'));routed.manager.appendMessage(message('routed'));await routed.close()
 const live=await f.backend.createNative(f.header('live'));live.manager.appendMessage(message('committed'));await live.commit();live.manager.appendMessage(message('pending'))
 const before=await readFile(f.backend.path('list-0'));await appendFile(f.backend.path('list-0'),'{"uncommitted":')
 const preserved=await readFile(f.backend.path('list-0'))
 const listed=await f.backend.list(),expected=await Promise.all([...ids,'routed','live'].map(id=>f.backend.stat(id)))
 assert.deepEqual(listed.sort((a,b)=>a.header.id.localeCompare(b.header.id)),expected.sort((a,b)=>a.header.id.localeCompare(b.header.id)))
 assert.equal(listed.length,20);assert.equal(listed.find(row=>row.header.id==='list-0').sizeBytes,before.length)
 assert.deepEqual(await readFile(f.backend.path('list-0')),preserved)
 await assert.rejects(f.backend.openNative('list-0'),{code:'PI_SESSION_UNCOMMITTED_TAIL'})
 await live.close()
})

test('listing cannot replace commit validation with a header or accept a renamed journal or hard link',async t=>{
 const f=await fixture(t),h=await f.backend.createNative(f.header('guarded'));h.manager.appendMessage(message('ORIGINAL'));await h.close()
 const path=f.backend.path('guarded'),before=await readFile(path)
 const corrupted=Buffer.from(before.toString().replace('ORIGINAL','MODIFIED'));await writeFile(path,corrupted)
 await assert.rejects(f.backend.list(),{code:'PI_SESSION_CHECKSUM_MISMATCH'});assert.deepEqual(await readFile(path),corrupted)
 await writeFile(path,before)
 const other=join(f.root,'sessions','wrong.pi.jsonl');await cp(path,other)
 await assert.rejects(f.backend.list(),{code:'PI_SESSION_FILENAME_MISMATCH'});await rm(other)
 const {link}=await import('node:fs/promises');await link(path,other)
 await assert.rejects(f.backend.list(),{code:'PI_SESSION_PATH_UNSAFE'});await rm(other)
 assert.equal((await f.backend.list()).length,1)
 await assert.rejects(f.backend.list({signal:AbortSignal.abort(new Error('cancelled-list'))}),/cancelled-list/)
})


test('cached native projection refreshes live digest after same-byte file replacement',async t=>{
 const f=await fixture(t),writer=await f.backend.createNative(f.header('cached-digest'))
 writer.manager.appendMessage(message('safe cached content'));await writer.close()
 const path=f.backend.path('cached-digest'),first=await f.backend.readNative('cached-digest',{requireComplete:true})
 assert.equal(first.journalDigest,await f.backend.readNativeDigest('cached-digest'))
 const bytes=await readFile(path);await writeFile(path+'.replacement',bytes);await rename(path+'.replacement',path)
 const next=await f.backend.readNative('cached-digest',{requireComplete:true})
 assert.notEqual(next.journalDigest,first.journalDigest)
 assert.equal(next.journalDigest,await f.backend.readNativeDigest('cached-digest'))
 assert.deepEqual(next.context,first.context)
 next.context.projection.entries.length=0
 assert.deepEqual((await f.backend.readNative('cached-digest',{requireComplete:true})).context,first.context)
})

test('committed owner name matches Pi projection across pending, clearing and reopen',async t=>{
 const f=await fixture(t),h=await f.backend.createNative(f.header('title'))
 assert.deepEqual(await h.readCommittedSessionName(),{name:undefined,nameEntryId:undefined})
 h.manager.appendSessionInfo('Original title')
 assert.equal((await h.readCommittedSessionName()).name,undefined)
 await h.commit()
 const before=await h.readCommittedSessionName()
 assert.equal(before.name,'Original title')
 assert.deepEqual(before,(await f.backend.readNative(h.id,{requireComplete:true})).sessionName)
 h.manager.appendSessionInfo('  ')
 assert.deepEqual(await h.readCommittedSessionName(),before)
 await h.commit()
 const cleared=await h.readCommittedSessionName()
 assert.equal(cleared.name,undefined);assert.notEqual(cleared.nameEntryId,before.nameEntryId)
 assert.deepEqual(cleared,(await f.backend.readNative(h.id,{requireComplete:true})).sessionName)
 await h.close()
 const resumed=await f.backend.openNative(h.id)
 assert.deepEqual(await resumed.readCommittedSessionName(),cleared)
 await resumed.close()
})
