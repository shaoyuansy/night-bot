import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {createServer} from 'node:http'
import {appendFile,readFile,stat} from 'node:fs/promises'
import {join} from 'node:path'
import * as application from '../src/application.js'
import ApplicationSessionCatalog from '../src/application-session-catalog.js'
import {memoryHost} from './fixtures/memory-host.js'
import {piJournalFilename} from '../src/runtime/pi-journal.js'

const digest=text=>createHash('sha256').update(text).digest('hex')
const journal=(paths,id)=>join(paths.state,'sessions',piJournalFilename(id))
async function appendHistory(path,mib){
 const lines=(await readFile(path,'utf8')).trimEnd().split('\n'),previous=JSON.parse(lines.at(-1))
 const timestamp='2026-01-01T00:00:00.000Z'
 let parentId=previous.id
 for(let i=0;i<mib;i++){
  const message={id:'bulk-entry-'+i,type:'custom',customType:'fixture.cold-history',data:{text:'z'.repeat(1024*1024)},timestamp,parentId}
  const line=JSON.stringify(message),commit={id:'bulk-commit-'+i,type:'custom',customType:'night.commit',timestamp,parentId:message.id,
   data:{version:2,entryCount:lines.length+i*2,auditCount:previous.data.auditCount,previousCommit:parentId,entriesHash:digest(line)}}
  await appendFile(path,line+'\n'+JSON.stringify(commit)+'\n')
  parentId=commit.id
 }
}
test('actual resident cold-start serves new work without validating unrelated history bodies', {timeout:120000},async t=>{
 const fixture=await memoryHost(t),ctx=fixture.host.ctx,paths=ctx.runtimePaths
 const workspace=await ctx.workspaceRegistry.create(paths.workspaces,'Durable workspace')
 const ids=[],count=Number(process.env.NIGHT_COLD_BENCH_FILES??2),mib=Number(process.env.NIGHT_COLD_BENCH_MIB??1)
 let journalBytes=0
 for(let i=0;i<count;i++){
  const id='old-session-'+i,handle=await fixture.agent(id)
  await workspace.attachSession(id);await handle.dispose()
  const path=journal(paths,id);await appendHistory(path,mib);journalBytes+=(await stat(path)).size;ids.push(id)
 }
 const reserve=createServer();await new Promise(resolve=>reserve.listen(0,'127.0.0.1',resolve))
 const port=reserve.address().port;await new Promise(resolve=>reserve.close(resolve))
 let counter=0
 const config={...fixture.config,resident:{host:'127.0.0.1',port,taskSessions:{initialize:true,instanceId:'startup-fixture',ownerActorId:'owner',webActorId:'owner',ingressEpoch:'2026-01-01T00:00:00.000Z',recoveryIntervalMs:600000}}}
 const mount=async ()=>{
  await fixture.boot()
  await fixture.host.ctx.plugin(application,{...config,resident:{...config.resident,taskSessions:{...config.resident.taskSessions,initialize:counter++===0}}})
  assert.equal((await fetch('http://127.0.0.1:'+port+'/health')).status,200)
  assert.equal((await fetch('http://127.0.0.1:'+port+'/state/tasks')).status,200)
 }
 await fixture.close()
 await mount();await fixture.close()
 let baseline
 if(process.env.NIGHT_COLD_BENCH_FILES){
  const restore=ApplicationSessionCatalog.prototype.workspaceHeaders
  try{
   ApplicationSessionCatalog.prototype.workspaceHeaders=undefined
   const start=performance.now();await mount();baseline=performance.now()-start
  }finally{ApplicationSessionCatalog.prototype.workspaceHeaders=restore;await fixture.close()}
 }
 const corrupt=journal(paths,ids[0]);await appendFile(corrupt,'damaged old tail\n')
 const start=performance.now();await mount();const coldMs=performance.now()-start
 assert.deepEqual(new Set(fixture.host.ctx.workspaceRegistry.get(workspace.id).sessionIds),new Set(ids))
 const coldCtx=fixture.host.ctx,priorCalls=fixture.requests.length
 await assert.rejects(coldCtx.agents.resume({resumeSessionId:ids[0],agentOptions:config.model}),{code:'PI_SESSION_JOURNAL_CORRUPT'})
 assert.equal(coldCtx.agents.get(ids[0]),undefined);assert.equal(fixture.requests.length,priorCalls)
 const ordinary=await fixture.agent('ordinary-live-after-restart')
 await fixture.say(ordinary.agent,'Fresh user request after restarting Night Bot')
 assert.ok(fixture.requests.length>priorCalls)
 await ordinary.dispose()
 t.diagnostic(JSON.stringify({files:count,journalBytes,metadataReadUpperBound:count*64*1024,baselineMs:baseline&&Math.round(baseline),coldMs:Math.round(coldMs)}))
})


test('workspace metadata fallback validates an oversized first commit and rejects a forged creation checksum',async t=>{
 const {host,config}=await memoryHost(t),ctx=host.ctx,paths=ctx.runtimePaths
 const id='oversized-genesis',header={id,cwd:paths.workspaces,createdAt:1}
 const writer=await ctx.sessionPersistence.createNative(header)
 writer.manager.appendCustomEntry('fixture.oversized-genesis',{text:'x'.repeat(128*1024)})
 await writer.close()
 const file=journal(paths,id),bytes=await readFile(file,'utf8')
 assert.ok(bytes.length>64*1024)
 assert.deepEqual(await ctx.sessionPersistence.workspaceHeader(id),header)
 const {writeFile}=await import('node:fs/promises')
 const lines=bytes.trimEnd().split('\n'),commit=JSON.parse(lines.at(-1));commit.data.entriesHash='0'.repeat(64)
 await writeFile(file,lines.slice(0,-1).join('\n')+'\n'+JSON.stringify(commit)+'\n')
 await assert.rejects(ctx.sessionPersistence.workspaceHeader(id),{code:'PI_SESSION_CHECKSUM_MISMATCH'})
 await assert.rejects(ctx.agents.resume({resumeSessionId:id,agentOptions:config.model}),{code:'PI_SESSION_CHECKSUM_MISMATCH'})
})
