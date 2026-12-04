import {symlink} from './fixtures/filesystem-link.js'
import test from 'node:test'
import NativeAgents from '../src/native-agents.js'
import {officialToolsFixture} from './fixtures/pi-official-tools.js'
import {createAgentSession,SessionManager} from '@earendil-works/pi-coding-agent'
import assert from 'node:assert/strict'
import {Context} from '@deepseek-ai/cordis'
import {mkdtemp,mkdir,readFile,writeFile,rm,stat} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import OldWorkspace from './fixtures/legacy-workspace-interface.mjs'
import NativeWorkspace,{fullyQualifiedWorkspacePath,underArchivedSession} from '../src/native-workspace.js'
import {openNativeDomains} from '../src/native-domain.js'
const gate=()=>Promise.withResolvers()
async function fixture(t,{Impl=NativeWorkspace,root,headers=[],beforeCommit,onChange,list}={}){root??=await mkdtemp(join(tmpdir(),'night-workspace-'));const ctx=new Context(),live=new Map(),warnings=[],domains=await openNativeDomains({root:join(root,'storage'),beforeCommit:beforeCommit&&(({change})=>beforeCommit(change)),onChange});ctx.logger={warn:m=>warnings.push(m),error:m=>warnings.push(m)};ctx.provide('storageDomain',domains);ctx.effect(()=>()=>domains.closeAll());ctx.provide('sessionPersistence',{list:list??(async()=>headers.map(header=>({header,get events(){throw new Error('workspace must not read event bodies')}})))});ctx.provide('sessions',{list:()=>[...live.values()],get:id=>live.get(id)});ctx.provide('sessionCatalog',{async listHeaders(){return [...(await ctx.sessionPersistence.list()).map(row=>row.header),...[...live.values()].map(row=>row.header)]},async header(id){return live.get(id)?.header??headers.find(row=>row.id===id)},async isKnown(id){return live.has(id)||headers.some(row=>row.id===id)}});try{await ctx.plugin(Impl)}catch(e){await ctx.fiber.dispose();throw e}t.after(async()=>{await ctx.fiber.dispose();await rm(root,{recursive:true,force:true})});return{ctx,root,domains,live,warnings,registry:ctx.workspaceRegistry,headers,async directory(name){const path=join(root,name);await mkdir(path,{recursive:true});return path}}}
async function contract(t,Impl){const h=await fixture(t,{Impl}),a=await h.directory('a'),b=await h.directory('b'),one=await h.registry.create(a,'One'),two=await h.registry.create(b,'Two');h.live.set('a1',{header:{id:'a1',createdAt:1,cwd:a}});h.live.set('a2',{header:{id:'a2',createdAt:2,cwd:a}});await one.attachSession('a1');await one.attachSession('a2');await one.insertSessionBefore('a1','a2');await one.setTitle('Renamed');await h.registry.insertBefore(one.id,two.id);await h.registry.pinSession('a1');await h.registry.archiveSession('a1');const archived=[...h.registry.archivedSessionIds],pins=[...h.registry.pinnedSessionIds];await h.registry.unarchiveSession('a1');await h.registry.pinSession('a2');const result={workspaces:h.registry.list().map(e=>({title:e.title,path:e.path.slice(h.root.length),sessions:e.sessionIds,status:undefined})),archived,pins,afterUnarchive:h.registry.archivedSessionIds,afterPin:h.registry.pinnedSessionIds,sameEntity:await h.registry.create(a,'Ignored')===one};await one.detachSession('a1');result.detached=one.sessionIds;await h.registry.delete(two.id);result.deleted=await h.registry.delete(two.id);return result}
test('native workspace public lifecycle, membership, ordering, archive and pin behavior match legacy',async t=>assert.deepEqual(await contract(t,NativeWorkspace),await contract(t,OldWorkspace)))
test('workspace canonical paths reuse symlinks and validate immutable session cwd before membership',async t=>{const h=await fixture(t),path=await h.directory('project'),alias=join(h.root,'alias');await symlink(path,alias,'dir');const workspace=await h.registry.create(path);assert.equal(await h.registry.create(alias),workspace);assert.equal(await h.registry.resolveByPath(alias),workspace);h.live.set('wrong',{header:{id:'wrong',createdAt:1,cwd:await h.directory('other')}});await assert.rejects(workspace.attachSession('wrong'),/does not match/);h.live.set('missing-cwd',{header:{id:'missing-cwd',createdAt:1}});await assert.rejects(workspace.attachSession('missing-cwd'),/no immutable cwd/);await assert.rejects(h.registry.create('relative'),/fully qualified/);assert.equal(fullyQualifiedWorkspacePath('C:relative','win32'),false);assert.equal(fullyQualifiedWorkspacePath('C:\\absolute','win32'),true);assert.equal(fullyQualifiedWorkspacePath('\\current-drive','win32'),false);assert.equal(fullyQualifiedWorkspacePath('\\\\server\\share\\folder','win32'),true);assert.deepEqual(workspace.sessionIds,[])})
test('default workspace initializes once and its tombstone prevents automatic recreation after deletion',async t=>{const h=await fixture(t),path=join(h.root,'default','nested');let resolutions=0;const first=await h.registry.initializeDefault(async()=>{resolutions++;return path});assert.equal(first.path,path);assert.equal((await stat(path)).isDirectory(),true);assert.equal(await h.registry.initializeDefault(async()=>{throw new Error('must not resolve twice')}),first);await h.registry.delete(first.id);assert.equal(await h.registry.initializeDefault(async()=>{resolutions++;return path}),undefined);assert.equal(resolutions,1)})
test('header-only bootstrap is deterministic and filters missing, invalid or mismatched session accounts',async t=>{const root=await mkdtemp(join(tmpdir(),'night-workspace-bootstrap-')),a=join(root,'a'),b=join(root,'b');await mkdir(a);await mkdir(b);const headers=[{id:'old',cwd:a,createdAt:100},{id:'new',cwd:a,createdAt:300},{id:'second',cwd:b,createdAt:200},{id:'missing',cwd:join(root,'missing'),createdAt:500},{id:'no-cwd',createdAt:600}],h=await fixture(t,{root,headers});assert.deepEqual(h.registry.list().map(e=>({path:e.path,ids:e.sessionIds})),[{path:a,ids:['new','old']},{path:b,ids:['second']}]);assert.equal(h.registry.state.initialized,true);assert.deepEqual(h.registry.list().flatMap(e=>e.sessionIds).sort(),['new','old','second'])})
test('archive checks activity before writing and retains durable gate when a stop provider fails',async t=>{
 const h=await fixture(t);h.live.set('session',{header:{id:'session',createdAt:1,cwd:await h.directory('project')}})
 await h.registry.pinSession('session');h.ctx.on('workspace/session-activity',async(_subject,next)=>[{kind:'fixture',items:[]},...await next()])
 await assert.rejects(h.registry.archiveSession('session'),error=>error.name==='WorkspaceActiveSessionError');assert.deepEqual(h.registry.pinnedSessionIds,['session'])
 let stops=0
 h.ctx.on('workspace/session-stop',({sessionId})=>{assert.ok(h.registry.archivedSessionIds.includes(sessionId));stops++;throw new Error('fixture stop failed')});h.ctx.on('workspace/session-stop',()=>{stops++})
 await assert.rejects(h.registry.archiveSession('session',{stopActivity:true}),error=>error.code==='WORKSPACE_ARCHIVE_DRAIN_FAILED'&&error.errors.some(cause=>cause.message==='fixture stop failed'))
 assert.equal(stops,2);assert.deepEqual(h.registry.pinnedSessionIds,[]);assert.deepEqual(h.registry.archivedSessionIds,['session'])
 await assert.rejects(h.registry.archiveSession('session',{stopActivity:true}),{code:'WORKSPACE_ARCHIVE_DRAIN_FAILED'});assert.equal(stops,2)
 await assert.rejects(h.registry.pinSession('session'),error=>error.name==='WorkspaceArchivedSessionPinError');await assert.rejects(h.registry.archiveSession('unknown'),error=>error.name==='WorkspaceUnknownSessionError')
})
test('native workspace does not publish an uncommitted registration through path lookup',async t=>{const entered=gate(),release=gate();let block=false;const h=await fixture(t,{beforeCommit:async change=>{if(block&&change.table===''&&change.value?.pendingMutation?.operation==='create'){entered.resolve();await release.promise}}}),path=await h.directory('project');block=true;const pending=h.registry.create(path);await entered.promise;assert.equal(await h.registry.resolveByPath(path),undefined);assert.deepEqual(h.registry.list(),[]);release.resolve();const entity=await pending;assert.equal(await h.registry.resolveByPath(path),entity)})
test('known pending mutations recover only their named row and unexplained corruption remains intact',async t=>{const h=await fixture(t),path=await h.directory('project');await h.ctx.fiber.dispose();const filename=join(h.root,'storage','workspace.json'),saved=JSON.parse(await readFile(filename,'utf8'));saved.tables.workspaces.pending={path,title:'pending',sessionIds:[],createdAt:'2026-01-01',updatedAt:'2026-01-01'};saved.global.pendingMutation={operation:'create',workspaceId:'pending'};await writeFile(filename,JSON.stringify(saved));const restored=await fixture(t,{root:h.root});assert.deepEqual(restored.registry.list(),[]);assert.equal(restored.registry.table.get('pending'),undefined);assert.equal(restored.registry.state.pendingMutation,undefined);await restored.ctx.fiber.dispose();const corrupt=JSON.parse(await readFile(filename,'utf8'));corrupt.tables.workspaces.orphan={path,title:'orphan',sessionIds:[],createdAt:'2026-01-01',updatedAt:'2026-01-01'};await writeFile(filename,JSON.stringify(corrupt));const before=await readFile(filename,'utf8');await assert.rejects(fixture(t,{root:h.root}),/unexplained unordered/);assert.equal(await readFile(filename,'utf8'),before)})
test('failed history listing cannot commit an empty initialized workspace registry',async t=>{const root=await mkdtemp(join(tmpdir(),'night-workspace-unavailable-'));t.after(()=>rm(root,{recursive:true,force:true}));await assert.rejects(fixture(t,{root,list:async()=>{throw new Error('header listing unavailable')}}),/header listing unavailable/);await assert.rejects(readFile(join(root,'storage','workspace.json')),e=>e.code==='ENOENT')})
test('active workspace creation drains before its shared storage facility closes',async t=>{const entered=gate(),release=gate();let block=false;const h=await fixture(t,{beforeCommit:async change=>{if(block&&change.table===''&&change.value?.pendingMutation?.operation==='create'){entered.resolve();await release.promise}}}),path=await h.directory('project');block=true;const creating=h.registry.create(path);await entered.promise;const closing=h.ctx.fiber.dispose();release.resolve();await creating;await closing;await assert.rejects(h.registry.create(path),/disposed/)})
test('a workspace resolver can close its owner without deadlocking or creating a directory after shutdown',async t=>{const h=await fixture(t),path=join(h.root,'must-not-create');await assert.rejects(h.registry.initializeDefault(async()=>{await h.ctx.fiber.dispose();return path}),/disposed/);await assert.rejects(stat(path),e=>e.code==='ENOENT')})
test('archive stop providers can close the owner after durable archival without waiting on their own operation',async t=>{const h=await fixture(t);h.live.set('session',{header:{id:'session',createdAt:1,cwd:await h.directory('project')}});h.ctx.on('workspace/session-stop',async()=>{await h.ctx.fiber.dispose()});await h.registry.archiveSession('session',{stopActivity:true});assert.deepEqual(h.registry.archivedSessionIds,['session'])})
test('workspace entities retain the registry owner after their creating caller scope is disposed',async t=>{const h=await fixture(t),{createScope}=await import('../src/native-scope.js'),scope=createScope(h.ctx,{}),path=await h.directory('project'),entity=await scope.ctx.get('workspaceRegistry').create(path);await scope.dispose();h.live.set('session',{header:{id:'session',createdAt:1,cwd:path}});await entity.attachSession('session');assert.deepEqual(entity.sessionIds,['session']);assert.throws(()=>{entity.id='forged'},TypeError)})
test('explicit valid rebinding prunes a stale raw account so restart cannot acquire duplicate session owners',async t=>{const h=await fixture(t),a=await h.directory('a'),b=await h.directory('b'),alias=join(h.root,'session-cwd');await symlink(a,alias,'dir');h.live.set('session',{header:{id:'session',createdAt:1,cwd:alias}});const old=await h.registry.create(a),next=await h.registry.create(b);await old.attachSession('session');await rm(alias);await symlink(b,alias,'dir');await next.attachSession('session');assert.deepEqual(old.sessionIds,[]);assert.deepEqual(next.sessionIds,['session']);assert.deepEqual(h.registry.table.get(old.id).sessionIds,[]);h.registry.validateStoredState()})
test('workspace record/order failures roll back without exposing a partial registration and failed rollback stays recoverable',async t=>{let mode='none';const h=await fixture(t,{beforeCommit:async change=>{if(mode==='record'&&change.table==='workspaces'&&change.operation==='put'){mode='none';throw new Error('fixture record failure')}if((mode==='order'||mode==='order-delete')&&change.table===''&&!change.value.pendingMutation&&change.value.workspaceIds.length){mode=mode==='order-delete'?'delete':'none';throw new Error('fixture order failure')}if(mode==='delete'&&change.table==='workspaces'&&change.operation==='deleted'){mode='none';throw new Error('fixture rollback failure')}}}),path=await h.directory('project');for(const failure of ['record','order']){mode=failure;await assert.rejects(h.registry.create(path),/fixture/);assert.deepEqual(h.registry.list(),[]);assert.equal(h.registry.table.size,0);assert.equal(h.registry.state.pendingMutation,undefined)}mode='order-delete';await assert.rejects(h.registry.create(path),e=>e instanceof AggregateError);assert.equal(h.registry.state.pendingMutation.operation,'create');assert.equal(h.registry.table.size,1);assert.deepEqual(h.registry.list(),[]);const recovered=await h.registry.create(path);assert.equal(h.registry.table.size,1);assert.equal(h.registry.list()[0],recovered);h.registry.validateStoredState()})
test('failed workspace record deletion restores the durable order and published entity',async t=>{let fail=false;const h=await fixture(t,{beforeCommit:async change=>{if(fail&&change.table==='workspaces'&&change.operation==='deleted'){fail=false;throw new Error('fixture deletion failure')}}}),path=await h.directory('project'),entity=await h.registry.create(path);fail=true;await assert.rejects(h.registry.delete(entity.id),/fixture deletion failure/);assert.equal(h.registry.list()[0],entity);assert.equal(h.registry.get(entity.id),entity);assert.equal(h.registry.state.pendingMutation,undefined);assert.equal(await h.registry.delete(entity.id),true);assert.equal((await stat(path)).isDirectory(),true)})
test('asynchronous commit observers always see a coherent published workspace order',async t=>{let registry;const failures=[];const h=await fixture(t,{onChange:change=>{if(registry&&change.table==='')void Promise.resolve().then(()=>Promise.resolve()).then(()=>registry.list()).catch(e=>failures.push(e))}});registry=h.registry;const path=await h.directory('project'),entity=await registry.create(path);await registry.delete(entity.id);await new Promise(r=>setImmediate(r));assert.deepEqual(failures,[])})

test('archived admission follows exact official owners and trusted cached headers, stops at forks and rejects cycles',async t=>{
 const f=await officialToolsFixture(t,()=>{});new NativeAgents(f.ctx)
 const actors=new Map(),detach=new Map()
 const create=async(id,metadata={},owner)=>{
  const manager=SessionManager.inMemory(f.root);manager.newSession({id})
  const {session}=await createAgentSession({cwd:f.root,agentDir:f.agentDir,modelRuntime:f.runtime,model:f.model,settingsManager:f.settings,resourceLoader:f.loader,sessionManager:manager,noTools:'all'})
  const actor={id,ctx:f.ctx,piSession:session,metadata:Object.freeze({id,createdAt:1,cwd:f.root,...metadata})}
  const off=f.ctx.agents.enter(actor,owner);actors.set(id,actor);detach.set(id,off);f.deferCleanup(()=>{off();session.dispose()});return actor
 }
 const root=await create('root'),child=await create('child',{origin:'subagent',parentSession:'root'},root),grandchild=await create('grandchild',{origin:'subagent',parentSession:'child'},child),fork=await create('fork',{origin:'fork',parentSession:'root'},root)
 assert.equal(underArchivedSession(f.ctx,grandchild,['root']),true)
 const cached=new Map([['root',root.metadata],['child',child.metadata]])
 detach.get('child')();assert.equal(underArchivedSession(f.ctx,grandchild,['root'],cached),true)
 assert.equal(underArchivedSession(f.ctx,fork,['root']),false);assert.equal(underArchivedSession(f.ctx,fork,['fork']),true)
 assert.equal(underArchivedSession(f.ctx,grandchild,[],cached),false)
 assert.throws(()=>underArchivedSession(f.ctx,{...grandchild},['root'],cached),{code:'WORKSPACE_ACTOR_UNBOUND'})
 cached.set('child',Object.freeze({id:'child',origin:'subagent',parentSession:'grandchild'}));cached.set('grandchild',grandchild.metadata)
 assert.throws(()=>underArchivedSession(f.ctx,grandchild,[],cached),{code:'WORKSPACE_LINEAGE_UNPROVEN'})
})

test('workspace startup enumerates persisted metadata once and rechecks shared cwd on each new index',async t=>{
 const root=await mkdtemp(join(tmpdir(),'night-workspace-once-')),cwd=join(root,'shared');await mkdir(cwd)
 const headers=[{id:'one',cwd,createdAt:1},{id:'two',cwd,createdAt:2}];let listings=0
 const list=async()=>{listings++;return headers.map(header=>({header}))}
 const h=await fixture(t,{root,headers,list});assert.equal(listings,1);assert.deepEqual(h.registry.list()[0].sessionIds,['two','one'])
 await h.ctx.fiber.dispose();listings=0
 const cold=await fixture(t,{root,headers,list});assert.equal(listings,1);assert.equal(cold.registry.sessionPaths.size,2)
 await rm(cwd,{recursive:true});await cold.registry.indexHeaders(headers)
 assert.equal(cold.registry.sessionPaths.size,0);assert.equal(cold.registry.invalidSessionPaths.size,2)
})

test('workspace restores an existing raw slot with one validated header and no detach/rewrite',async t=>{
 const h=await fixture(t),cwd=await h.directory('bound'),other=await h.directory('other')
 const header={id:'bound-session',cwd,createdAt:1}
 h.live.set(header.id,{header})
 const workspace=await h.registry.create(cwd)
 await workspace.attachSession(header.id)
 const before=h.registry.table.get(workspace.id)
 h.registry.sessionPaths.delete(header.id)
 assert.deepEqual(workspace.sessionIds,[])
 let reads=0
 const original=h.ctx.sessionCatalog.header.bind(h.ctx.sessionCatalog)
 h.ctx.sessionCatalog.header=async (...args)=>{reads++;return original(...args)}
 await workspace.attachSession(header.id)
 await workspace.attachSession(header.id)
 assert.equal(reads,1)
 assert.deepEqual(workspace.sessionIds,[header.id])
 assert.deepEqual(h.registry.table.get(workspace.id),before)
 h.registry.sessionPaths.delete(header.id)
 h.live.set(header.id,{header:{...header,cwd:other}})
 await assert.rejects(workspace.attachSession(header.id),/does not match/)
 assert.deepEqual(workspace.sessionIds,[])
 assert.deepEqual(h.registry.table.get(workspace.id),before)
})
