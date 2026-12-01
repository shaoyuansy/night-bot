import {nativeTestTimeout} from './fixtures/native-lifecycle.js'
import {symlink} from './fixtures/filesystem-link.js'
import {tmpdir} from 'node:os'
import test from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {mkdtemp,readFile,readdir,writeFile,rm,cp} from 'node:fs/promises'
import {memoryHost} from './fixtures/memory-host.js'
import {apply as applyApplication,inject} from '../src/application.js'
import {createHost} from '../src/host.js'
import {backupTask,restoreTask,validateTaskArchive,inspectTaskArchive,rebuildTaskIndex,recoverTaskRestore,acknowledgeTaskRestore,adoptTaskArchive,archiveHash} from '../src/tasks/archive.js'
import {openDynamicTaskStore} from '../packages/dingtalk-core/dynamic-task-store.js'
import {initializeTaskDirectories} from '../packages/dingtalk-core/session-workspaces.js'
// 低层归档夹具也须兑现真实 Host 的工作区创建事务，不能直接 claim pending 任务。
async function initializeWorkspace(store,workspaceRoot,taskId){
 const task=await store.query({kind:'task.get',taskId});if(!task.workspaceInitialization)return
 const {creationCommandId,sessionId}=task.workspaceInitialization,binding={taskId,creationCommandId,sessionId}
 const begin=await store.command({id:creationCommandId+':workspace-begin',kind:'task.workspace.begin',args:binding})
 const observation=await initializeTaskDirectories(workspaceRoot,begin.result.task)
 await store.command({id:creationCommandId+':workspace-finish',kind:'task.workspace.finish',args:{...binding,state:'ready',observation:observation.native}})
}

const completed={tool:'task_result',args:{decision:{action:'complete',summary:'verified local artifact',evidence:['work/proof.txt'],limitations:[],artifacts:['work/proof.txt'],deliveryFiles:[{path:'work/proof.txt',caption:'proof'}]}}}
const content=body=>body.messages.filter(message=>message.role==='user').map(message=>message.content).findLast(value=>{try{const object=JSON.parse(asText(value));return !!(object.task||object.facts)}catch{return false}})
const asText=value=>typeof value==='string'?value:value?.map(part=>part.text??'').join('')
async function fixture(t){
  const calls=new Map();let reviews=0
  const f=await memoryHost(t,body=>{
    if(JSON.stringify(body).includes('NIGHT_BOT_TASK_REFLECTION')){reviews++;const input=JSON.parse(asText(content(body)));return {text:JSON.stringify({lessons:[{key:'verify-local-artifact',summary:'A local artifact was produced',evidenceIds:[input.eventId],why:'The completion includes a retained local artifact',howToApply:'Read the local evidence before delivery',skill:{steps:['Inspect the current artifact before delivery'],reason:'Preserves evidence',applicability:'Local file delivery tasks',evidenceBacked:true}}]})}}
    if(!body.tools?.some(tool=>tool.function.name==='task_result'))return
    const input=JSON.parse(asText(content(body))),id=input.task.taskId,n=calls.get(id)??0;calls.set(id,n+1)
    if(n===0)return {tool:'write',args:{path:'work/proof.txt',content:'PROOF:'+id}}
    return completed
  })
  f.config.resident={port:0,taskSessions:{instanceId:'task-archives',ownerActorId:'owner',webActorId:'owner',initialize:true,reasoningMode:'inherit',ingressEpoch:new Date().toISOString()}}
  await f.host.ctx.plugin({inject,apply:ctx=>applyApplication(ctx,f.config)});const app=f.host.ctx.get('application')
  return {...f,get host(){return f.host},app,config:f.config,get reviews(){return reviews},close:async()=>{await app.close();await f.close()},boot:f.boot}
}
async function newRoot(t){const root=await mkdtemp(join(tmpdir(),'night-task-archive-restored-'));t.after(()=>rm(root,{recursive:true,force:true}));return root}

test('default application archives two isolated tasks with local sessions, immutable outputs and review destinations; offline single-task backup restores at a new root without the shared collections',{timeout:nativeTestTimeout(30000)},async t=>{
  const f=await fixture(t),tasks=await Promise.all(['alpha','beta'].map(requestId=>f.app.tasks.createTask({requestId,objective:'Create a local proof '+requestId})))
  await f.app.tasks.whenIdle();await f.host.ctx.reflection.whenIdle();await f.app.tasks.whenIdle()
  for(const task of tasks){const row=await f.app.tasks.store.query({kind:'task.get',taskId:task.taskId}),root=join(f.root,'data/workspaces/tasks',task.taskId);assert.equal(row.status,'completed');assert.equal(await readFile(join(root,'work/proof.txt'),'utf8'),'PROOF:'+task.taskId);const file=row.completion.result.artifactFiles[0].artifact;assert.equal(await readFile(join(root,'outputs',task.taskId,file.artifactId,'proof.txt'),'utf8'),'PROOF:'+task.taskId);assert.ok(f.host.ctx.sessionPersistence.path(row.sessionId).startsWith(join(root,'sessions')));assert.equal((await readdir(join(root,'sessions'))).filter(name=>name.endsWith('.pi.jsonl')).length,1);const review=JSON.parse(await readFile(join(root,'reviews',(await readdir(join(root,'reviews')))[0]),'utf8'));assert.equal(review.taskId,task.taskId);assert.equal(review.destinations[0].memory.topic,'experience');assert.equal(review.destinations[0].memory.key,review.lessons[0].memoryKey);assert.match(review.destinations[0].memory.key,/^verify-local-artifact(?:-2)?$/);assert.ok(review.destinations[0].skill);assert.equal(f.app.tasks.taskArchiveStatus(task.taskId).error,null)}
  const page=await f.app.tasks.boardTasks({limit:20,archived:'all'});assert.ok(page.items.every(task=>task.session.logPath.startsWith(join(f.root,'data/workspaces/tasks',task.taskId,'sessions'))))
  await assert.rejects(backupTask(f.config,tasks[0].taskId,join(f.root,'backups','busy')),error=>error.code==='NIGHT_DATA_IN_USE')
  await f.close();const source=join(f.root,'data/workspaces/tasks',tasks[0].taskId)
  for(const task of tasks){const root=join(f.root,'data/workspaces/tasks',task.taskId);assert.equal(JSON.parse(await readFile(join(root,'task.json'),'utf8')).consistency,'live-projection');await assert.rejects(readFile(join(root,'archive.manifest.json')),error=>error.code==='ENOENT')}
  const destination=join(f.root,'backups','one-task');await backupTask(f.config,tasks[0].taskId,destination);await inspectTaskArchive(f.config,tasks[0].taskId)
  const configFile=join(f.root,'config.json');await writeFile(configFile,JSON.stringify(f.config));const {spawn}=await import('node:child_process');const cli=await new Promise(resolve=>{const child=spawn(process.execPath,['bin/night-bot-task.js',configFile,'validate',tasks[0].taskId],{stdio:['ignore','pipe','pipe']});let out='',error='';child.stdout.on('data',chunk=>out+=chunk);child.stderr.on('data',chunk=>error+=chunk);child.on('exit',code=>resolve({code,out,error}))});assert.equal(cli.code,0,cli.error);assert.equal(JSON.parse(cli.out).taskId,tasks[0].taskId)
  const other=await newRoot(t),next={...f.config,installRoot:other},attempts=await Promise.allSettled([restoreTask(next,destination),restoreTask(next,destination)]);assert.equal(attempts.filter(row=>row.status==='fulfilled').length,1);const restored=attempts.find(row=>row.status==='fulfilled').value;assert.equal(restored.paused,true);assert.equal(restored.memoryAndSkillsRestored,false)
  const host=await createHost(next,{environmentOptions:{inherited:{MEMORY_FIXTURE_KEY:'local-fixture'}}});try{const rows=await host.ctx.sessionPersistence.list();assert.equal(rows.length,1);assert.equal(rows[0].header.cwd,join(other,'data/workspaces/tasks',tasks[0].taskId));const native=await host.ctx.sessionPersistence.readNative(rows[0].header.id,{requireComplete:true});assert.equal(native.format,'pi-native-v1');assert.ok(native.audit.some(receipt=>receipt.domain==='task'&&receipt.kind==='effect-result'))}finally{await host.close()}
  const store=await openDynamicTaskStore({...next.resident.taskSessions,dbPath:join(other,'data/state/tasks.sqlite')});try{const rows=await store.query({kind:'task.list',archived:'all'});assert.equal(rows.length,1);assert.equal(rows[0].control,'paused');assert.equal(rows[0].archiveRestore.reviewRequired,true);await assert.rejects(store.command({id:'unreviewed-claim',kind:'task.claim',args:{taskId:tasks[0].taskId}}),/RESTORE_REVIEW_REQUIRED/);assert.equal(await store.query({kind:'task.get',taskId:tasks[1].taskId}),null)}finally{await store.close()}
  assert.equal((await acknowledgeTaskRestore(next,tasks[0].taskId,'Operator reviewed effects, scope and dependencies; keep paused')).control,'paused');await inspectTaskArchive(next,tasks[0].taskId);assert.equal(f.reviews,2);await assert.rejects(restoreTask(next,destination),/DESTINATION_EXISTS|TASK_EXISTS/)
  const resumedStore=await openDynamicTaskStore({...next.resident.taskSessions,dbPath:join(other,'data/state/tasks.sqlite')});try{await resumedStore.command({id:'explicit-reopen-after-review',kind:'task.reopen',args:{taskId:tasks[0].taskId,expectedRequirementRevision:1,objective:'Read and deliver the retained proof without replaying its write'}})}finally{await resumedStore.close()}
  const resumedHost=await createHost(next,{environmentOptions:{inherited:{MEMORY_FIXTURE_KEY:'local-fixture'}}});try{await resumedHost.ctx.plugin({inject,apply:ctx=>applyApplication(ctx,next)});const app=resumedHost.ctx.get('application');await app.tasks.whenIdle();await resumedHost.ctx.reflection.whenIdle();const row=await app.tasks.store.query({kind:'task.get',taskId:tasks[0].taskId});assert.equal(row.status,'completed');assert.equal(row.requirementRevision,2);assert.equal(row.sessionId,tasks[0].session.sessionId);assert.equal(f.reviews,3);const history=await resumedHost.ctx.sessionPersistence.readNative(row.sessionId,{requireComplete:true});assert.equal(history.audit.filter(receipt=>receipt.domain==='task'&&receipt.kind==='effect-intent'&&receipt.payload.name==='write').length,1);await app.close()}finally{await resumedHost.close()}

})

test('sealed archives reject corrupt bytes and symlinks; lost shared index is rebuilt explicitly with tasks paused and no task rerun',{timeout:nativeTestTimeout(20000)},async t=>{
  const f=await fixture(t),task=await f.app.tasks.createTask({requestId:'rebuild',objective:'Create the reconstruction proof'});await f.app.tasks.whenIdle();await f.host.ctx.reflection.whenIdle();await f.close()
  const source=join(f.root,'data/workspaces/tasks',task.taskId),root=await newRoot(t),copy=join(root,'data/workspaces/tasks',task.taskId);await backupTask(f.config,task.taskId,join(f.root,'backups','rebuild-source'));await cp(source,copy,{recursive:true});const config={...f.config,installRoot:root}
  const manifest=await validateTaskArchive(copy);assert.ok(manifest.manifest.files.every(file=>!file.path.startsWith('tmp/')))
  const corrupt=join(root,'corrupt');await cp(source,corrupt,{recursive:true});await writeFile(join(corrupt,'work/proof.txt'),'corrupt');await assert.rejects(validateTaskArchive(corrupt),/HASH_MISMATCH/)
  await rm(join(corrupt,'work/proof.txt'));await symlink(process.platform==='win32'?join(source,'work'):join(source,'work/proof.txt'),join(corrupt,'work/proof.txt'),process.platform==='win32'?'junction':'file');await assert.rejects(validateTaskArchive(corrupt),/UNSAFE/)
  await (await import('node:fs/promises')).mkdir(join(root,'data/state'),{recursive:true});await cp(join(f.root,'data/state/tasks.sqlite.initialized'),join(root,'data/state/tasks.sqlite.initialized'));const rebuilt=await rebuildTaskIndex(config);assert.deepEqual(rebuilt.reindexed,[task.taskId]);await inspectTaskArchive(config,task.taskId);await assert.rejects(rebuildTaskIndex(config),/DATABASE_EXISTS/);assert.equal(f.reviews,1);const marker=join(root,'data/runtime/task-restore.pending.json'),stage=join(root,'data/state/.task-index-abc123.sqlite'),fs=await import('node:fs/promises');await fs.rename(join(root,'data/state/tasks.sqlite.initialized'),stage+'.initialized');await cp(join(f.root,'data/state/tasks.sqlite.initialized'),join(root,'data/state/tasks.sqlite.initialized'));await writeFile(marker,JSON.stringify({version:1,kind:'index',phase:'prepared',stage,taskIds:[task.taskId]}));await assert.rejects(createHost(config),/TASK_ARCHIVE_RESTORE_INCOMPLETE/);assert.equal((await recoverTaskRestore(config)).recovered,true);await inspectTaskArchive(config,task.taskId)
})

test('task-required attachment bytes are local and independently restored without the original attachment store',{timeout:nativeTestTimeout(20000)},async t=>{
  const f=await fixture(t),ref=await f.host.ctx.attachments.saveFile({name:'required.txt',data:new TextEncoder().encode('TASK_ATTACHMENT_PROOF')})
  await f.app.tasks.store.command({id:'attachment-source',kind:'source.acceptHistory',args:{sourceId:'attachment-source',groupId:'fixture-room',messageId:'original',actorId:'owner',text:'Use the attached file',resources:[ref],timestamp:new Date().toISOString(),authorizationRef:'message-retry:fixture-room:original:1'}})
  await f.app.tasks.store.command({id:'attachment-create',kind:'task.create',args:{taskId:'task-attachment',ownerActorId:'owner',request:'Create local proof using supplied source',sourceRefs:['attachment-source']}})
  await initializeWorkspace(f.app.tasks.store,join(f.root,'data/workspaces'),'task-attachment')
  await f.app.tasks.recover();await f.app.tasks.whenIdle();await f.host.ctx.reflection.whenIdle();await f.close()
  const backup=join(f.root,'backups','attachment');await backupTask(f.config,'task-attachment',backup)
  const root=join(f.root,'data/workspaces/tasks/task-attachment'),archive=await validateTaskArchive(root);assert.equal(archive.snapshot.attachments.length,1);assert.equal(await readFile(join(root,archive.snapshot.attachments[0].path),'utf8'),'TASK_ATTACHMENT_PROOF')
  await rm(join(f.root,'data/attachments'),{recursive:true})
  const other=await newRoot(t),config={...f.config,installRoot:other};await restoreTask(config,backup);const host=await createHost(config,{environmentOptions:{inherited:{MEMORY_FIXTURE_KEY:'local-fixture'}}});try{const chunks=[];for await(const chunk of host.ctx.attachments.readFileStream(ref))chunks.push(chunk);assert.equal(Buffer.concat(chunks).toString(),'TASK_ATTACHMENT_PROOF')}finally{await host.close()}
})

test('a committed restore marker blocks startup, can be finalized idempotently, and does not resume work',{timeout:nativeTestTimeout(20000)},async t=>{
  const f=await fixture(t),task=await f.app.tasks.createTask({requestId:'recovery',objective:'Create a local recovery proof'});await f.app.tasks.whenIdle();await f.host.ctx.reflection.whenIdle();await f.close();const backup=join(f.root,'backups','recovery');await backupTask(f.config,task.taskId,backup)
  const other=await newRoot(t),config={...f.config,installRoot:other};await restoreTask(config,backup);const original=(await validateTaskArchive(backup)).snapshot,root=join(other,'data/workspaces/tasks',task.taskId),marker=join(other,'data/runtime/task-restore.pending.json')
  await writeFile(marker,JSON.stringify({version:1,taskId:task.taskId,root,source:backup,stage:root+'.unused',sourceDigest:original.ledger.digest,phase:'committed',snapshot:original,rebuild:false}))
  await assert.rejects(createHost(config),/TASK_ARCHIVE_RESTORE_INCOMPLETE/);assert.equal((await recoverTaskRestore(config)).recovered,true);assert.equal((await recoverTaskRestore(config)).pending,false);await inspectTaskArchive(config,task.taskId)
})

test('task file tools edit business files but leave archive originals unchanged',{timeout:nativeTestTimeout(15000)},async t=>{
  const hostOwned=['task.json','materials/original.txt','outputs/frozen.txt','sessions/journal.txt','reviews/report.txt']
  let step=0,peerWork;const f=await memoryHost(t,body=>{
    if(!body.tools?.some(tool=>tool.function.name==='task_result'))return
    const path=[...hostOwned,'work/proof.txt',peerWork][step++]
    return path?{tool:'write',args:{path,content:'updated business file'}}:completed
  })
  const peer=join(f.root,'data/workspaces/tasks/peer')
  const {mkdir}=await import('node:fs/promises')
  await mkdir(join(peer,'work'),{recursive:true})
  peerWork=join(peer,'work/proof.txt')
  await writeFile(peerWork,'original business file')
  f.config.resident={port:0,taskSessions:{instanceId:'archive-file-boundary',ownerActorId:'owner',webActorId:'owner',initialize:true,reasoningMode:'inherit',ingressEpoch:new Date().toISOString()}}
  await f.host.ctx.plugin({inject,apply:ctx=>applyApplication(ctx,f.config)})
  const app=f.host.ctx.get('application')
  const task=await app.tasks.createTask({requestId:'file-fence',objective:'Edit business files while preserving the task archive'})
  await app.tasks.whenIdle()
  const row=await app.tasks.store.query({kind:'task.get',taskId:task.taskId})
  assert.equal(row.status,'completed')
  const history=await f.host.ctx.sessionPersistence.readNative(row.sessionId,{requireComplete:true})
  const writes=history.context.piMessages.filter(message=>message.role==='toolResult'&&message.toolName==='write')
  assert.deepEqual(writes.map(result=>result.isError),[...hostOwned.map(()=>true),false,true])
  const workspace=task.session.workspaceDir
  assert.equal(JSON.parse(await readFile(join(workspace,'task.json'),'utf8')).consistency,'live-projection')
  for(const path of hostOwned.slice(1))
    await assert.rejects(readFile(join(workspace,path)),{code:'ENOENT'})
  assert.equal(await readFile(join(workspace,'work/proof.txt'),'utf8'),'updated business file')
  assert.equal(await readFile(peerWork,'utf8'),'original business file')
  await app.close()
})

test('explicit offline packing preserves Night Bot own Pi bytes and frozen artifacts without importing plugin journals',{timeout:nativeTestTimeout(15000)},async t=>{
  const f=await fixture(t),task=await f.app.tasks.createTask({requestId:'owned-layout',objective:'Create a proof for owned data packing'});await f.app.tasks.whenIdle();await f.host.ctx.reflection.whenIdle();const row=await f.app.tasks.store.query({kind:'task.get',taskId:task.taskId});await f.close()
  const fs=await import('node:fs/promises'),root=join(f.root,'data/workspaces/tasks',task.taskId),session=join(root,'sessions',archiveHash(row.sessionId)+'.pi.jsonl'),original=await readFile(session),central=join(f.root,'data/state/sessions',archiveHash(row.sessionId)+'.pi.jsonl');await fs.rename(session,central)
  await fs.mkdir(join(f.root,'data/workspaces/delivery-files'),{recursive:true});await fs.rename(join(root,'outputs',task.taskId),join(f.root,'data/workspaces/delivery-files',task.taskId));for(const name of ['.task-session.json','task.json'])await rm(join(root,name));await rm(join(root,'reviews'),{recursive:true})
  const result=await adoptTaskArchive(f.config,task.taskId);assert.equal(result.existingNightBotOnly,true);assert.deepEqual(await readFile(session),original);await assert.rejects(readFile(central),error=>error.code==='ENOENT');const archived=await validateTaskArchive(root);assert.equal(archived.snapshot.reviewCoverage[0].status,'done');assert.equal((await readdir(join(root,'reviews'))).length,1)
})

test('restored historical sources, Topic facts and notifications cannot re-enter live routing or send preparation',{timeout:nativeTestTimeout(15000)},async t=>{
  const f=await fixture(t),task=await f.app.tasks.createTask({requestId:'held-facts',objective:'Create the held-facts proof'});await f.app.tasks.whenIdle();await f.host.ctx.reflection.whenIdle();const snapshot=await f.app.tasks.store.exportTaskArchive(task.taskId);await f.close()
  const {ledgerDigest}=await import('../src/tasks/ledger-archive.js')
  snapshot.version=1
  for(const name of ['source_links','dependencies','completion_evaluations','historical_topic_facts'])delete snapshot.tables[name]
  snapshot.tables.tasks[0].body.sourceRefs=['restored-source'];snapshot.tables.sources=[{id:'restored-source',body:{id:'restored-source',sourceId:'restored-source',groupId:'same-room',messageId:'same-message',actorId:'owner',text:'historical source',resources:[],version:1,routed:false}}];snapshot.tables.topic_facts=[{id:'held-topic-fact',body:{id:'held-topic-fact',taskId:task.taskId,groupId:'same-room',topicId:'same-topic',taskTitle:'proof',kind:'completed',state:'pending',sourceIds:['restored-source'],result:{summary:'historical completion',evidence:[],limitations:[]}}}];snapshot.tables.notifications=[{id:'held-notification',body:{id:'held-notification',taskId:task.taskId,state:'prepared',payload:{text:'historical delivery'}}}];snapshot.digest=ledgerDigest({version:snapshot.version,taskId:snapshot.taskId,tables:snapshot.tables})
  const root=await newRoot(t),fs=await import('node:fs/promises');await fs.mkdir(join(root,'data/state'),{recursive:true});const store=await openDynamicTaskStore({...f.config.resident.taskSessions,dbPath:join(root,'data/state/tasks.sqlite'),initialize:true});try{await store.importTaskArchive(snapshot);assert.deepEqual(await store.query({kind:'topic.fact.pending',groupId:'same-room',topicId:'same-topic'}),[]);assert.deepEqual(await store.query({kind:'topic.fact.groups'}),[]);assert.equal(await store.query({kind:'topic.fact.unsettled',groupId:'same-room'}),false);assert.deepEqual(await store.query({kind:'source.list',unrouted:true}),[]);assert.equal((await store.query({kind:'source.get',sourceId:'restored-source'})).text,'historical source');await assert.rejects(store.command({id:'must-not-prepare',kind:'topic.fact.accept',args:{factIds:['held-topic-fact'],groupId:'same-room',topicId:'same-topic'}}),/TOPIC_FACT_STALE/);await assert.rejects(store.command({id:'must-not-send',kind:'notification.start',args:{notificationId:'held-notification'}}),/RESTORE_REVIEW_REQUIRED/)}finally{await store.close()}
})

test('an archive filesystem failure after a committed completion reports maintenance without reversing task state',{timeout:nativeTestTimeout(15000)},async t=>{
  const entered=Promise.withResolvers(),release=Promise.withResolvers();let first=true;const f=await memoryHost(t,async body=>{if(JSON.stringify(body).includes('NIGHT_BOT_TASK_REFLECTION'))return {text:'{"lessons":[]}'};if(body.tools?.some(tool=>tool.function.name==='task_result')){if(first){first=false;entered.resolve();await release.promise}return {tool:'task_result',args:{decision:{action:'complete',summary:'durably completed despite archive maintenance',evidence:[],limitations:[]}}}}})
  f.config.resident={port:0,taskSessions:{instanceId:'archive-failure',ownerActorId:'owner',webActorId:'owner',initialize:true,reasoningMode:'inherit',ingressEpoch:new Date().toISOString()}};await f.host.ctx.plugin({inject,apply:ctx=>applyApplication(ctx,f.config)});const app=f.host.ctx.get('application'),task=await app.tasks.createTask({requestId:'archive-failure',objective:'Return a literal local completion'})
  await entered.promise;for(let n=0;n<100&&app.tasks.taskArchiveStatus(task.taskId).pending;n++)await new Promise(resolve=>setTimeout(resolve,10));const root=task.session.workspaceDir;await rm(join(root,'task.json'),{force:true});await (await import('node:fs/promises')).mkdir(join(root,'task.json'));release.resolve();await app.tasks.whenIdle();await f.host.ctx.reflection.whenIdle();const row=await app.tasks.store.query({kind:'task.get',taskId:task.taskId});assert.equal(row.status,'completed');assert.equal(row.completion.summary,'durably completed despite archive maintenance');assert.ok(app.tasks.taskArchiveStatus(task.taskId).error);await rm(join(root,'task.json'),{recursive:true});await app.tasks.recover();await app.tasks.whenIdle();assert.equal(app.tasks.taskArchiveStatus(task.taskId).error,null);await f.close();await backupTask(f.config,task.taskId,join(f.root,'backups','maintenance'));await validateTaskArchive(root)
})

test('task index restoration preserves decision chronology independently of command-id lexical order',async t=>{
  const root=await newRoot(t),fs=await import('node:fs/promises');await fs.mkdir(join(root,'a'),{recursive:true});await fs.mkdir(join(root,'b'),{recursive:true});const config={instanceId:'archive-order',initialize:true,webActorId:'owner'},first=await openDynamicTaskStore({...config,dbPath:join(root,'a/tasks.sqlite')}),second=await openDynamicTaskStore({...config,dbPath:join(root,'b/tasks.sqlite')})
  try{await first.command({id:'create-order',kind:'task.create',args:{taskId:'ordered-task',request:'preserve causal order',ownerActorId:'owner'}});await initializeWorkspace(first,join(root,'a/workspaces'),'ordered-task');const binding=(await first.command({id:'claim-first',kind:'task.claim',args:{taskId:'ordered-task'}})).result.binding;await first.command({id:'z-first-decision',kind:'task.wait',args:{binding,summary:'first decision'}});await first.command({id:'drain-first',kind:'task.drained',args:{binding}});await first.command({id:'revise-for-second',kind:'task.revise',args:{taskId:'ordered-task',expectedRequirementRevision:1,request:'second decision'}});const next=(await first.command({id:'claim-second',kind:'task.claim',args:{taskId:'ordered-task'}})).result.binding;await first.command({id:'a-second-decision',kind:'task.complete',args:{binding:next,summary:'second decision'}});await first.command({id:'drain-second',kind:'task.drained',args:{binding:next}});const before=await first.query({kind:'task.decisions',taskId:'ordered-task'});assert.deepEqual(before.decisions.map(row=>row.id),['a-second-decision','z-first-decision']);await second.importTaskArchive(await first.exportTaskArchive('ordered-task'));const after=await second.query({kind:'task.decisions',taskId:'ordered-task'});assert.deepEqual(after.decisions.map(row=>row.id),before.decisions.map(row=>row.id))}finally{await first.close();await second.close()}
})
