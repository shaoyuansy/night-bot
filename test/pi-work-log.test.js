import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,readFile,writeFile,mkdir,readdir,symlink,link,rm} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {DailyWorkLog} from '../src/work-log/runner.js'
import {localStamp,lastDueDay,inDay,dayCutoff,shiftDay} from '../src/work-log/calendar.js'
import {collectRouterDay} from '../src/work-log/router-evidence.js'
import {reflectionInput} from '../src/memory/reflection-input.js'
import {GLOBAL_ROUTER_SESSION,GLOBAL_ROUTER_SCOPE} from '../src/channels/router-identity.js'
import {collectWorkLogEvidence,renderWorkLog} from '../src/work-log/evidence.js'
import {summaryInput,fitSummaryInput,parseSummary,summarizeWorkLog} from '../src/work-log/summary.js'
import {workLogText,workLogSecrets} from '../src/work-log/redaction.js'
import {backupData,restoreData} from '../src/runtime/backup.js'
import {createLaunchEnvironmentSnapshot} from '../src/native-environment.js'
import {memoryHost} from './fixtures/memory-host.js'
const empty=()=>({active:false,messages:[],progress:[],plans:[],blockers:[],notes:[]})
const active=()=>({...empty(),active:true,messages:[{id:'source-1',text:'核对部署进度'}]})
async function fixture(t,{now,collect=async()=>active(),config={}}={}){
 const root=await mkdtemp(join(tmpdir(),'night-work-log-'));t.after(()=>rm(root,{recursive:true,force:true}))
 const paths={state:join(root,'data/state'),data:join(root,'data'),workLogs:join(root,'data/work-logs')};let time=Date.parse(now??'2026-11-11T00:00:00Z')
 const runner=new DailyWorkLog({paths,config:{enabled:true,time:'00:00',timezone:'UTC',...config},collect,clock:()=>time});t.after(()=>runner.close())
 if(now===undefined){
  await mkdir(join(paths.state,'work-log'),{recursive:true})
  const checkpoint={version:1,nextDay:'2026-11-10'}
  await writeFile(join(paths.state,'work-log','scheduler.json'),JSON.stringify(checkpoint))
  await writeFile(join(paths.state,'work-log','curation.json'),JSON.stringify({...checkpoint,firstReviewDay:checkpoint.nextDay}))
 }
 return {root,paths,runner,setTime:value=>{time=Date.parse(value)},file:day=>join(paths.workLogs,day.slice(0,4),day.slice(5,7),day+'.md')}
}

test('local dates respect midnight, DST gaps and repeated hours',()=>{
 assert.equal(localStamp('2026-11-10T16:00:00Z','Asia/Shanghai').day,'2026-11-11')
 assert.equal(lastDueDay(Date.parse('2026-03-08T07:00:00Z'),{timezone:'America/New_York',time:'02:30'}),'2026-03-07')
 for(const at of ['2026-11-01T05:31:00Z','2026-11-01T06:31:00Z'])assert.equal(lastDueDay(Date.parse(at),{timezone:'America/New_York',time:'01:30'}),'2026-10-31')
 const schedule={timezone:'Asia/Shanghai',time:'08:00'}
 assert.equal(lastDueDay(Date.parse('2026-12-01T07:59:59+08:00'),schedule),'2026-11-29')
 assert.equal(lastDueDay(Date.parse('2026-12-01T08:00:00+08:00'),schedule),'2026-11-30')
 assert.equal(inDay('2026-11-10T16:00:00Z','2026-11-10','Asia/Shanghai',Date.parse('2026-11-11T00:00Z')),false)
})
test('existing directory ancestry including the volume root remains usable',async t=>{
 const f=await fixture(t)
 await mkdir(f.paths.state,{recursive:true})
 await mkdir(join(f.paths.workLogs,'2026/11'),{recursive:true})
 const rows=await f.runner.tick()
 assert.equal(f.runner.lastError,null)
 assert.deepEqual(rows.map(row=>[row.day,row.status]),[['2026-11-10','written']])
 assert.ok((await readFile(f.file('2026-11-10'),'utf8')).length>0)
})
test('first activation waits until configured time and skips empty Markdown, restart catches missed dates',async t=>{
 const calls=[],f=await fixture(t,{now:'2026-11-10T10:00:00Z',collect:async({day})=>{calls.push(day);return day==='2026-11-10'?empty():active()}})
 await f.runner.tick();assert.deepEqual(calls,[])
 f.setTime('2026-11-12T00:00:00Z');const rows=await f.runner.tick()
 assert.deepEqual(rows.map(row=>[row.day,row.status]),[['2026-11-10','empty'],['2026-11-11','written']])
 await assert.rejects(readFile(f.file('2026-11-10')),{code:'ENOENT'});assert.match(await readFile(f.file('2026-11-11'),'utf8'),/当天工作进展/)
 assert.deepEqual(await f.runner.tick(),[])
})
test('concurrent runners, restart and changing run time cannot duplicate or replace a day',async t=>{
 let calls=0;const f=await fixture(t,{collect:async()=>{calls++;return active()}})
 const other=new DailyWorkLog({paths:f.paths,config:{enabled:true,time:'00:00',timezone:'UTC'},collect:async()=>{calls++;return active()},clock:()=>Date.parse('2026-11-11T00:00Z')});t.after(()=>other.close())
 await Promise.all([f.runner.tick(),other.tick()]);assert.equal(calls,1)
 const body=await readFile(f.file('2026-11-10'),'utf8');await writeFile(join(f.paths.state,'work-log/scheduler.json'),JSON.stringify({version:1,nextDay:'2026-11-10'}))
 assert.equal((await other.tick())[0].status,'existing');assert.equal(calls,1);assert.equal(await readFile(f.file('2026-11-10'),'utf8'),body)
})
test('collection failures remain retryable and shutdown joins in-flight work without publishing after close',async t=>{
 let fail=true;const f=await fixture(t,{collect:async()=>{if(fail)throw Object.assign(Error('secret diagnostic'),{code:'SOURCE_UNAVAILABLE'});return active()}})
 await f.runner.tick();assert.equal(f.runner.lastError,'SOURCE_UNAVAILABLE');await assert.rejects(readFile(f.file('2026-11-10')),{code:'ENOENT'})
 fail=false;await f.runner.tick();assert.equal(f.runner.lastError,null)
 const entered=Promise.withResolvers(),release=Promise.withResolvers(),g=await fixture(t,{collect:async()=>{entered.resolve();await release.promise;return active()}})
 const work=g.runner.tick();await entered.promise;const closing=g.runner.close();release.resolve();await Promise.all([work,closing]);await assert.rejects(readFile(g.file('2026-11-10')),{code:'ENOENT'})
})
test('pre-existing files are preserved and unsafe output links fail closed',async t=>{
 const f=await fixture(t);await mkdir(join(f.paths.workLogs,'2026/11'),{recursive:true});await writeFile(f.file('2026-11-10'),'user-authored diary')
 await f.runner.tick();assert.equal(await readFile(f.file('2026-11-10'),'utf8'),'user-authored diary')
 const g=await fixture(t),outside=join(g.root,'outside');await mkdir(outside);await mkdir(g.paths.workLogs,{recursive:true});await symlink(outside,join(g.paths.workLogs,'2026'),process.platform==='win32'?'junction':'dir')
 await g.runner.tick();assert.equal(g.runner.lastError,'WORK_LOG_PATH_UNSAFE');assert.deepEqual(await readdir(outside),[])
 const h=await fixture(t);await mkdir(join(h.paths.workLogs,'2026/11'),{recursive:true});await writeFile(join(h.root,'original'),'do not overwrite');await link(join(h.root,'original'),h.file('2026-11-10'));await h.runner.tick();assert.equal(h.runner.lastError,'WORK_LOG_PATH_UNSAFE')
})
const scheduleWrite=(id,timestamp,toolName,receipt,isError=false)=>({id,timestamp,type:'message',
 message:{role:'toolResult',toolName,isError,content:[{type:'text',text:JSON.stringify(receipt)}]}})
function storeFixture({sources=[],tasks=[],decisions=[],events=[]}={}){return {query:async query=>{if(query.kind==='source.list')return sources;if(query.kind==='task.list')return tasks;if(query.kind==='task.decisions')return {decisions:decisions.filter(row=>row.taskId===query.taskId),nextBefore:null};if(query.kind==='task.events')return {events,nextCursor:events.length,hasMore:false};throw Error(query.kind)}}}
test('factual report includes exact-day progress, registered next-day plans and blockers without inventing commitments',async()=>{
 const day='2026-11-10',at=day+'T12:00:00Z',cutoff=Date.parse(day+'T23:59:00Z')
 const store=storeFixture({sources:[{sourceId:'a',text:'先核验',receivedAt:at},{sourceId:'late',text:'tomorrow',receivedAt:'2026-11-11T00:00Z'}],tasks:[{taskId:'task',title:'部署核验',createdAt:at}],decisions:[{taskId:'task',id:'decision',recordedAt:at,decision:{action:'wait',summary:'核验已开始',question:'等待确认环境'}}],events:[]})
 const header={id:GLOBAL_ROUTER_SESSION,conversationId:GLOBAL_ROUTER_SCOPE,generation:1,runtimeOwner:'conversation-router'}
 const entries=[
  scheduleWrite('plan',at,'platform_schedule_submit',{scheduleId:'original',status:'scheduled',at:'2026-11-11T09:00Z',prompt:'private internal framing'}),
  scheduleWrite('later',at,'platform_schedule_submit',{scheduleId:'later',status:'scheduled',at:'2026-11-12T09:00Z'}),
  scheduleWrite('cancelled-entry',at,'platform_schedule_submit',{scheduleId:'cancelled',status:'scheduled',at:'2026-11-11T09:00Z'}),
  scheduleWrite('cancel',day+'T13:00Z','platform_schedule_delete',{scheduleId:'cancelled',status:'cancelled'}),
  scheduleWrite('error',day+'T14:00Z','platform_schedule_submit',{scheduleId:'error',status:'scheduled',at:'2026-11-11T09:00Z'},true),
  scheduleWrite('new-plan','2026-11-11T00:00Z','platform_schedule_update',{scheduleId:'original',status:'updated',at:'2026-11-11T10:00Z'})]
 const persistence={list:async()=>[],stat:async()=>({header}),readNative:async()=>({header,entries})}
 const evidence=await collectWorkLogEvidence({store,persistence,day,timezone:'UTC',cutoff,observedAt:Date.parse('2026-11-11T00:00Z')})
 assert.equal(evidence.messages.length,1);assert.equal(evidence.plans.length,1);assert.equal(evidence.blockers.length,1)
 assert.deepEqual(evidence.plans,[{id:'plan',at,text:'已登记排期 original（计划执行：2026-11-11 09:00）'}])
 const body=renderWorkLog({day,timezone:'UTC',cutoff,evidence});assert.match(body,/进展来源：decision/);assert.match(body,/排期来源：plan/);assert.doesNotMatch(body,/核验已开始|private internal framing|new-plan|cancelled-entry/)
 const historical=await collectWorkLogEvidence({store,persistence,day,timezone:'UTC',cutoff,observedAt:Date.parse('2026-11-12T12:00Z')});assert.deepEqual(historical.plans,evidence.plans);assert.equal(historical.blockers[0].historical,true)
})
test('redaction removes known credentials, secret fields, private keys and executable Markdown',async()=>{
 const value='opaque-provider-key password: not-save\nBearer abcdef\nhttps://name:pass@site.test/?token=secret\n![remote](https://site.test/x) <script>x</script>\n-----BEGIN PRIVATE KEY-----\nprivate\n-----END PRIVATE KEY-----'
 const text=workLogText(value,['opaque-provider-key']);for(const secret of ['opaque-provider-key','not-save','abcdef','name:pass','token=secret','\nprivate\n'])assert.ok(!text.includes(secret),secret)
 assert.ok(!text.includes('<script>'));assert.ok(!text.includes('![remote]'))
 assert.deepEqual(await workLogSecrets({providers:{x:{apiKeyEnv:'KEY'}}},{resolve:async()=>({value:'configured-secret'}),listRecords:async()=>[{key:'oauth'}],readRecord:async()=>({accessToken:'record-secret'})},{KEY:'env-secret'}),['configured-secret','env-secret','record-secret'])
})
test('default Host service summarizes committed ordinary Pi conversation with one tool-free summary call and explicit invalid-output fallback',async t=>{
 const f=await memoryHost(t,()=>({text:'已核对测试范围'}),{hostConfig:{workLog:{time:'00:00',timezone:'UTC'}}})
 const handle=await f.agent('daily-work-log-user');await f.say(handle.agent,'请核对测试范围');await handle.dispose()
 const calls=f.requests.length,service=f.host.ctx.get('workLog');assert.ok(service)
 const curated=[]
 await service.attach({tasks:{store:storeFixture(),curateDailyReview:async options=>{curated.push(options);return []}}})
 const day=localStamp(Date.now(),'UTC').day
 service.runner.clock=()=>Date.parse(shiftDay(day)+'T00:00Z')
 await service.runner.tick();await service.runner.tickCuration()
 assert.equal(curated.length,1);assert.equal(curated[0].timezone,'UTC');assert.ok(curated[0].signal instanceof AbortSignal)
 assert.equal(service.runner.lastError,null);assert.equal(f.requests.length,calls+1)
 const path=join(f.host.ctx.runtimePaths.workLogs,day.slice(0,4),day.slice(5,7),day+'.md')
 const body=await readFile(path,'utf8');assert.doesNotMatch(body,/请核对测试范围|已核对测试范围/);assert.match(body,/来源：/);assert.doesNotMatch(body,/local-fixture/);assert.match(body,/未完成语义总结/)
 await service.close();assert.equal(service.runner.timer,undefined)
})


test('publication-link crash is recovered without duplicate collection or overwriting committed Markdown',async t=>{
 let calls=0;const f=await fixture(t,{collect:async()=>{calls++;return active()}}),file=f.file('2026-11-10')
 await mkdir(join(f.paths.workLogs,'2026/11'),{recursive:true})
 const temp=join(f.paths.workLogs,'2026/11/.write-2026-11-10.md-12345678-1234-1234-1234-123456789abc')
 await writeFile(temp,'committed before crash');await link(temp,file)
 assert.equal((await f.runner.tick())[0].status,'existing');assert.equal(calls,0);assert.equal(await readFile(file,'utf8'),'committed before crash');await assert.rejects(readFile(temp),{code:'ENOENT'})
})
test('portable backup preserves daily work logs as business records rather than excluding them as diagnostic logs',async t=>{
 const f=await fixture(t);await f.runner.tick()
 const config={installRoot:f.root,model:{provider:'fixture',model:'m'},providers:{fixture:{apiKeyEnv:'FIXTURE_KEY'}}},backup=join(f.root,'backups/daily-log')
 await backupData(config,backup);const manifest=JSON.parse(await readFile(join(backup,'manifest.json'),'utf8'))
 assert.ok(manifest.files.some(file=>file.path==='work-logs/2026/11/2026-11-10.md'))
 const restored=await mkdtemp(join(tmpdir(),'night-diary-restore-'));t.after(()=>rm(restored,{recursive:true,force:true}));await restoreData({...config,installRoot:restored},backup)
 assert.equal(await readFile(join(restored,'data/work-logs/2026/11/2026-11-10.md'),'utf8'),await readFile(f.file('2026-11-10'),'utf8'))
})


test('arrangement and change events are never reported as completed work',async()=>{
 const events=['task.arranged','task.changed','task.completed'].map((kind,index)=>({id:'event-'+index,kind,taskId:'t',recordedAt:'2026-11-10T12:00Z',result:{summary:kind}}))
 const evidence=await collectWorkLogEvidence({store:storeFixture({events}),day:'2026-11-10',timezone:'UTC',cutoff:Date.parse('2026-11-10T23:59Z')})
 assert.deepEqual(evidence.progress.map(row=>row.kind),['arranged','changed','completed'])
 const body=renderWorkLog({day:'2026-11-10',timezone:'UTC',cutoff:Date.parse('2026-11-10T23:59Z'),evidence});assert.match(body,/进展来源：/);assert.doesNotMatch(body,/已调整安排|事项已更新/)
})
test('captured environment and unreferenced saved credential refs are scrubbed without exporting them',async()=>{
 const env=createLaunchEnvironmentSnapshot([{source:'process',values:{GITHUB_TOKEN:'opaque-env-no-prefix',SESSION_COOKIE:'opaque-cookie',AUTHORIZATION:'opaque-auth',PRIVATE_KEY:'opaque-private-key',PASSWD:'opaque-passwd',NORMAL_VALUE:'normal'}}])
 const credentials={redactionValues:()=>['opaque-saved-no-prefix'],listRecords:async()=>[]}
 const secrets=await workLogSecrets({},credentials,env),text=workLogText('opaque-env-no-prefix opaque-saved-no-prefix opaque-cookie opaque-auth opaque-private-key opaque-passwd normal',secrets)
 for(const value of ['opaque-cookie','opaque-auth','opaque-private-key','opaque-passwd'])assert.ok(!text.includes(value))
 assert.ok(!text.includes('opaque-env-no-prefix'));assert.ok(!text.includes('opaque-saved-no-prefix'));assert.match(text,/normal/)
})


test('restore-held task records stay out of the diary and reminder activity can create an otherwise quiet day',async()=>{
 const store=storeFixture({tasks:[{taskId:'held',title:'held material',createdAt:'2026-11-10T10:00Z',sessionId:'held-session',archiveRestore:{reviewRequired:true}}],events:[{id:'held-completion',taskId:'held',kind:'task.completed',recordedAt:'2026-11-10T10:00Z'}]})
 const persistence={list:async()=>[],stat:async id=>{if(id!==GLOBAL_ROUTER_SESSION)throw Error('held session must not be read')}}
 const schedule={catalog:async()=>[{id:'reminder',title:'已授权提醒',prompt:'PRIVATE_INTERNAL_FRAMING',status:'inactive',lastDelivery:{deliveredAt:'2026-11-10T12:00Z'}}]}
 const evidence=await collectWorkLogEvidence({store,persistence,schedule,day:'2026-11-10',timezone:'UTC',cutoff:Date.parse('2026-11-10T23:59Z')})
 assert.equal(evidence.active,true);assert.equal(evidence.progress.length,1);assert.equal(evidence.progress[0].kind,'scheduled');assert.ok(!JSON.stringify(evidence).includes('held material'));assert.ok(!JSON.stringify(evidence).includes('PRIVATE_INTERNAL_FRAMING'))
})


test('disabled startup records no diary and re-enabling does not backfill the disabled period',async t=>{
 let calls=0;const f=await fixture(t,{collect:async()=>{calls++;return active()}})
 await f.runner.tick()
 const disabled=new DailyWorkLog({paths:f.paths,config:{enabled:false,time:'23:59',timezone:'UTC'},collect:async()=>{throw Error('disabled must not collect')},clock:()=>Date.parse('2026-11-11T12:00Z')});await disabled.start();await disabled.close()
 let clock=Date.parse('2026-11-13T23:59Z')
 const enabled=new DailyWorkLog({paths:f.paths,config:{enabled:true,time:'00:00',timezone:'UTC'},collect:async()=>{calls++;return active()},clock:()=>clock});t.after(()=>enabled.close())
 assert.deepEqual(await enabled.tick(),[]);clock=Date.parse('2026-11-14T00:00Z')
 assert.deepEqual((await enabled.tick()).map(row=>row.day),['2026-11-13']);assert.equal(calls,2)
 await assert.rejects(readFile(f.file('2026-11-12')),{code:'ENOENT'})
})


test('rendered diary states local cutoff, immutable snapshot and historical blocker boundaries',async()=>{
 const cutoff=Date.parse('2026-11-10T15:59:00Z'),day='2026-11-10',timezone='Asia/Shanghai'
 const evidence=await collectWorkLogEvidence({store:storeFixture({sources:[{sourceId:'on-time',receivedAt:'2026-11-10T15:58:00Z',text:'核验部署'},{sourceId:'after-cutoff',receivedAt:'2026-11-10T15:59:30Z',text:'不应入本次快照'}],tasks:[{taskId:'task',title:'部署核验',createdAt:'2026-11-10T12:00Z'}],decisions:[{taskId:'task',id:'decision',recordedAt:'2026-11-10T13:00Z',decision:{action:'wait',summary:'测试已通过，等待批准部署',question:'等待发布批准'}}]}),day,timezone,cutoff})
 const body=renderWorkLog({day,timezone,cutoff,evidence})
 assert.match(body,/当地时间 2026-11-10 23:59/);assert.match(body,/UTC：2026-11-10T15:59:00.000Z/)
 assert.doesNotMatch(body,/测试已通过，等待批准部署|等待发布批准/);assert.match(body,/不代表当前仍受阻/);assert.match(body,/截止时间后的活动不追加/)
 assert.doesNotMatch(body,/不应入本次快照/)
})


test('tool-free semantic recap covers explicit chat plans and issues, redacts both directions and does not repeat after restart',async t=>{
 const f=await memoryHost(t,body=>body.messages.some(row=>JSON.stringify(row.content).includes('NIGHT_BOT_DAILY_WORK_LOG'))?{text:JSON.stringify({progress:[{text:'排查登录问题，测试已通过',evidenceIds:['e0'],basis:'recorded'}],plans:[{text:'用户提出明天复查登录',evidenceIds:['e0'],basis:'recorded'}],blockers:[{text:'仍需用户确认发布窗口 local-fixture',evidenceIds:['e0'],basis:'inferred'}]})}:{text:'已记录排查进展'},{hostConfig:{workLog:{time:'00:00',timezone:'UTC'}}})
 const handle=await f.agent('work-log-summary');await f.say(handle.agent,'登录测试已通过；明天复查登录。发布窗口待确认。local-fixture');await handle.dispose()
 const calls=f.requests.length,service=f.host.ctx.get('workLog');await service.attach({tasks:{store:storeFixture()}})
 const day=localStamp(Date.now(),'UTC').day,clock=()=>Date.parse(shiftDay(day)+'T00:00Z')
 service.runner.clock=clock;await service.runner.tick()
 assert.equal(f.requests.length,calls+1)
 const request=f.requests.at(-1);assert.ok(!request.tools?.length);assert.ok(!JSON.stringify(request).includes('local-fixture'))
 const file=join(f.host.ctx.runtimePaths.workLogs,day.slice(0,4),day.slice(5,7),day+'.md'),body=await readFile(file,'utf8')
 assert.match(body,/用户提出明天复查登录/);assert.match(body,/【推断，待核实】/);assert.match(JSON.stringify(request),/NIGHT_CONTEXT_RETENTION/);assert.doesNotMatch(body,/登录测试已通过；明天复查登录/);assert.match(body,/工作复盘总结/);assert.doesNotMatch(body,/local-fixture/)
 await service.runner.tick();assert.equal(f.requests.length,calls+1)
 await service.close();const restart=new DailyWorkLog({paths:f.host.ctx.runtimePaths,config:{enabled:true,time:'00:00',timezone:'UTC'},clock,collect:async()=>{throw Error('must not resummarize')}});await restart.tick();assert.equal(restart.lastError,null);await restart.close()
})
test('summary inputs are bounded per category, scrubbed and references validated; unavailability visibly falls back',async()=>{
 const evidence={...active(),messages:Array.from({length:31},(_,i)=>({id:String(i),text:'opaque-secret'})),plans:[{id:'p',text:'明天复查'}]}
 const input=summaryInput(evidence,['opaque-secret']);assert.equal(input.omitted,1);assert.equal(input.facts.length,31);assert.equal(input.facts.at(-1).kind,'plans');assert.ok(!JSON.stringify(input).includes('opaque-secret'))
 assert.throws(()=>parseSummary(JSON.stringify({progress:[{text:'made up',evidenceIds:['unknown'],basis:'recorded'}],plans:[],blockers:[]}),input))
 assert.throws(()=>parseSummary(JSON.stringify({progress:[{text:'made up',evidenceIds:['e0'],basis:'certain'}],plans:[],blockers:[]}),input))
 const result=await summarizeWorkLog({evidence,day:'2026-11-10',timezone:'UTC',cutoff:Date.now(),secrets:[],resolve:async()=>{throw Error('secret-provider-error')}})
 assert.equal(result.status,'fallback');assert.ok(!JSON.stringify(result).includes('secret-provider-error'))
 await assert.rejects(summarizeWorkLog({evidence,secrets:[],signal:AbortSignal.abort(),resolve:()=>assert.fail('should not resolve')}),{name:'AbortError'})
})


test('shutdown during secret loading cannot publish a completed summary',async t=>{
 const f=await fixture(t),entered=Promise.withResolvers(),release=Promise.withResolvers()
 f.runner.secrets=async()=>{entered.resolve();await release.promise;return []}
 const run=f.runner.tick();await entered.promise;const closing=f.runner.close();release.resolve();await Promise.all([run,closing])
 await assert.rejects(readFile(f.file('2026-11-10')),{code:'ENOENT'})
})
test('diary falls back on model resolution timeout without waiting for shared initialization',async t=>{
 const timeout=new AbortController(),entered=Promise.withResolvers(),pending=Promise.withResolvers()
 t.mock.method(AbortSignal,'timeout',ms=>{assert.equal(ms,30000);return timeout.signal})
 const summary=summarizeWorkLog({evidence:active(),secrets:[],resolve:signal=>{assert.equal(signal,timeout.signal);entered.resolve();return pending.promise}})
 await entered.promise
 timeout.abort(new DOMException('elapsed','TimeoutError'))
 let timer
 try{
  const result=await Promise.race([summary,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('still waiting for model initialization')),500)})])
  assert.equal(result.status,'fallback')
  assert.equal(result.stage,'resolve')
  assert.equal(result.code,'WORK_LOG_MODEL_TIMEOUT')
 }finally{clearTimeout(timer);pending.reject(new Error('late shared initialization failure'))}
})

test('Pi recap distinguishes truncation, invalid JSON and invalid references, and accepts a complete fenced result',async t=>{
 const valid=JSON.stringify({progress:[{text:'登录验证通过',evidenceIds:['e0'],basis:'recorded'}],plans:[],blockers:[]})
 const responses=[{text:valid,finishReason:'length'},{text:'PRIVATE_INCOMPLETE_JSON'},
  {text:valid.replace('e0','invented')},{text:'```json\n'+valid+'\n```'}]
 const f=await memoryHost(t,()=>responses.shift()),official=f.host.ctx.get('nativePiProvider').official
 const run=()=>summarizeWorkLog({evidence:active(),day:'2026-11-10',timezone:'UTC',cutoff:Date.now(),secrets:[],resolve:signal=>official.resolve({...f.config.model,signal})})
 for(const expected of ['WORK_LOG_SUMMARY_TRUNCATED','WORK_LOG_SUMMARY_JSON_INVALID','WORK_LOG_SUMMARY_INVALID']){
  const failed=await run();assert.equal(failed.status,'fallback');assert.equal(failed.code,expected)
  assert.doesNotMatch(JSON.stringify(failed),/PRIVATE_INCOMPLETE_JSON|invented/)
 }
 assert.equal((await run()).sections.progress[0].text,'登录验证通过')
 assert.equal(f.requests.length,4);assert.ok(f.requests.every(row=>!row.tools?.length))
})

test('tool-call response from recap is rejected without executing tools',async t=>{
 const f=await memoryHost(t,()=>({tool:'bash',args:{command:'never execute'}}))
 const official=f.host.ctx.get('nativePiProvider').official
 const result=await summarizeWorkLog({evidence:active(),day:'2026-11-10',timezone:'UTC',cutoff:Date.now(),secrets:[],signal:AbortSignal.timeout(5000),resolve:signal=>official.resolve({...f.config.model,signal})})
 assert.equal(result.status,'fallback');assert.equal(f.requests.length,1);assert.ok(!f.requests[0].tools?.length)
})


test('busy days retain actual completion and ordinary conversation sources',()=>{
 const evidence={...empty(),progress:[...Array.from({length:70},(_,i)=>({id:'activity-'+i,kind:'activity'})),{id:'complete',kind:'completed'},{id:'decision',kind:'wait',sourceType:'decision'}],
  messages:[...Array.from({length:70},(_,i)=>({id:'channel-'+i,sourceType:'channel'})),{id:'ordinary',sourceType:'session'}]}
 const chosen=new Set(fitSummaryInput(summaryInput(evidence),4000).facts.map(row=>row.source))
 for(const id of ['complete','decision','ordinary'])assert.ok(chosen.has(id),id)
})

test('semantic input uses a serialized byte budget and preserves category opportunities',()=>{
 const evidence={...empty(),messages:Array.from({length:30},(_,i)=>({id:'m'+i,text:'繁忙日[密集]'.repeat(200)})),plans:[{id:'p',text:'明天复查'}],blockers:[{id:'b',text:'等待确认'}]}
 const full=summaryInput(evidence),small=fitSummaryInput(full,4000)
 assert.ok(Buffer.byteLength(JSON.stringify(small))<4000);assert.ok(small.omitted>0);assert.ok(small.facts.some(row=>row.kind==='plans'));assert.ok(small.facts.some(row=>row.kind==='blockers'))
 assert.equal(fitSummaryInput(full,0).facts.length,0)
})

test('derived diary retains evidence pointers without raw copies in success or fallback and leaves evidence intact',()=>{
 const evidence={...active(),messages:[{id:'source-pointer',at:'2026-11-10T12:00Z',text:'PRIVATE_RAW_CHAT'}],progress:[{id:'receipt-pointer',at:'2026-11-10T12:01Z',text:'TEMPORARY_TOOL_OUTPUT',title:'PRIVATE_TITLE'}]};
 const before=JSON.stringify(evidence),input=summaryInput(evidence);
 for(const summary of [{status:'fallback',reason:'未完成语义总结'},{status:'summarized',sections:{progress:[{text:'已核验的接续决定',basis:'recorded',evidenceIds:['e0']}],plans:[],blockers:[]},facts:input.facts,omitted:0}]){
  const body=renderWorkLog({day:'2026-11-10',timezone:'UTC',cutoff:Date.parse('2026-11-10T23:59Z'),evidence:{...evidence,summary}});
  assert.match(body,/source-pointer/);assert.match(body,/receipt-pointer/);
  assert.doesNotMatch(body,/PRIVATE_RAW_CHAT|TEMPORARY_TOOL_OUTPUT|PRIVATE_TITLE/);
  if(summary.status==='summarized')assert.match(body,/已核验的接续决定/);
 }
 assert.equal(JSON.stringify(evidence),before,'derived publication never rewrites source evidence');
 for(const kind of ['progress','plans'])assert.throws(()=>parseSummary(JSON.stringify({progress:[],plans:[],blockers:[],[kind]:[{text:'unsupported inference',basis:'inferred',evidenceIds:['e0']}]}),input),{code:'WORK_LOG_SUMMARY_INVALID'});
 assert.equal(parseSummary(JSON.stringify({progress:[],plans:[],blockers:[{text:'未验证：需回查原来源再确认阻塞是否解除',basis:'inferred',evidenceIds:['e0']}]}),input).blockers.length,1);
});

test('daily curation survives a restart, runs even without Markdown, and keeps a continuous cutoff',async t=>{
 const f=await fixture(t,{now:'2026-11-10T23:58:59Z',collect:async()=>empty()})
 const windows=[]
 f.runner.curate=async options=>{windows.push(options);throw Object.assign(new Error('interrupted'),{code:'CURATION_INTERRUPTED'})}
 await f.runner.tick();await f.runner.tickCuration();assert.deepEqual(windows,[])
 f.setTime('2026-11-11T00:00:00Z')
 const diary=f.runner.tick(),curation=f.runner.curating
 await Promise.all([diary,curation]);assert.equal(f.runner.lastCurationError,'CURATION_INTERRUPTED');assert.equal(f.runner.lastError,null)
 assert.equal(windows.length,1)
 await assert.rejects(readFile(f.file('2026-11-10')),{code:'ENOENT'})
 await f.runner.close()
 let clock=Date.parse('2026-11-11T00:03Z')
 const other=new DailyWorkLog({paths:f.paths,config:f.runner.config,collect:async()=>empty(),
  clock:()=>clock,curate:async options=>{windows.push(options)}})
 t.after(()=>other.close())
 await other.tickCuration();assert.deepEqual(windows[0],windows[1])
 await other.tickCuration();assert.equal(windows.length,2)
 clock=Date.parse('2026-11-12T00:00Z')
 await other.tickCuration()
 assert.equal(windows[2].day,'2026-11-11')
 assert.equal(windows[2].after,undefined)
})

test('catch-up curates missed dates separately with a new cutoff per day',async t=>{
 const windows=[],f=await fixture(t,{now:'2026-11-10T12:00Z',collect:async()=>empty()})
 f.runner.curate=async options=>{windows.push(options)}
 await f.runner.tick();await f.runner.tickCuration();assert.equal(windows.length,0)
 f.setTime('2026-11-14T00:00Z')
 assert.equal((await f.runner.tick()).length,4)
 await f.runner.curating
 for(let i=0;i<4;i++)await f.runner.tickCuration()
 assert.deepEqual(windows.map(row=>row.day),['2026-11-10','2026-11-11','2026-11-12','2026-11-13'])
 assert.deepEqual(windows.map(row=>new Date(row.cutoff).toISOString()),[
  '2026-11-10T23:59:59.999Z','2026-11-11T23:59:59.999Z','2026-11-12T23:59:59.999Z','2026-11-13T23:59:59.999Z'])
})


test('a failed or still-running curation never blocks later diaries',async t=>{
 const f=await fixture(t),entered=Promise.withResolvers(),release=Promise.withResolvers(),reviewed=[]
 f.runner.curate=async({day})=>{
  reviewed.push(day)
  if(reviewed.length===1){entered.resolve();await release.promise}
  throw Object.assign(new Error('review unavailable'),{code:'CURATION_UNAVAILABLE'})
 }
 try{
  await f.runner.tick();await entered.promise
  f.setTime('2026-11-12T00:00Z')
  assert.deepEqual((await f.runner.tick()).map(row=>row.day),['2026-11-11'])
  assert.ok(await readFile(f.file('2026-11-11'),'utf8'))
 }finally{const curation=f.runner.curating;release.resolve();await curation}
 assert.equal(f.runner.lastCurationError,'CURATION_UNAVAILABLE')
 f.setTime('2026-11-13T00:00Z')
 const later=f.runner.tick(),curation=f.runner.curating
 assert.deepEqual((await later).map(row=>row.day),['2026-11-12'])
 await curation
 assert.deepEqual(reviewed,['2026-11-10','2026-11-10'])
})

test('slow task review does not block two dates of maintenance or lose newly queued completions',async t=>{
 const f=await fixture(t,{collect:async()=>empty()}),entered=Promise.withResolvers(),release=Promise.withResolvers()
 const maintained=[],attempted=[],file=join(f.paths.state,'work-log','curation.json')
 const state=async()=>JSON.parse(await readFile(file,'utf8'))
 f.runner.listCompletions=async({day,timezone,cutoff})=>Array.from({length:day.endsWith('10')?239:1},(_,i)=>({taskId:'task-'+i,commandId:`${day}-${i}`,day,timezone,cutoff}))
 f.runner.curate=async({day})=>{maintained.push(day)}
 f.runner.reviewTasks=async batch=>{
  if(!attempted.length){entered.resolve();await release.promise}
  attempted.push(...batch)
  return batch.filter(item=>item.commandId==='2026-11-10-0')
 }
 try{
  await Promise.all([f.runner.tickCuration(),f.runner.tickTaskRegistration()]);await entered.promise
  assert.equal((await state()).pendingTasks.length,239)
  f.setTime('2026-11-12T00:00Z');await Promise.all([f.runner.tickCuration(),f.runner.tickTaskRegistration()])
  assert.deepEqual(maintained,['2026-11-10','2026-11-11'])
  const saved=await state();assert.equal(saved.nextDay,'2026-11-12');assert.equal(saved.pendingTasks.length,240)
 }finally{release.resolve()}
 await f.runner.reviewing
 const remaining=(await state()).pendingTasks
 assert.ok(remaining.some(item=>item.commandId==='2026-11-10-0'),'undrained entry survives several committed batches')
 await f.runner.tickTaskReviews()
 assert.equal(new Set(attempted.map(item=>item.commandId)).size,240)
 assert.deepEqual((await state()).pendingTasks.map(item=>item.commandId),['2026-11-10-0'])
})

test('task registration and review advance across midnight while Router curation remains blocked',async t=>{
 const f=await fixture(t,{collect:async()=>empty()})
 const entered=Promise.withResolvers(),release=Promise.withResolvers(),registered=[],reviewed=[]
 const state=async()=>JSON.parse(await readFile(join(f.paths.state,'work-log','curation.json'),'utf8'))
 f.runner.curate=async({day})=>{assert.equal(day,'2026-11-10');entered.resolve();await release.promise;throw Object.assign(new Error(),{code:'REFLECTION_REVISION_CONFLICT'})}
 f.runner.listCompletions=async({day,timezone,cutoff})=>{
  registered.push(day)
  assert.equal(cutoff,Date.parse(day+'T23:59:59.999Z'))
  return [{taskId:day,commandId:'completion-'+day,day,timezone,cutoff}]
 }
 f.runner.reviewTasks=async batch=>{reviewed.push(...batch.map(item=>item.day));return []}
 const holding=f.runner.tickCuration()
 try{
  await entered.promise
  for(const day of ['2026-11-11','2026-11-12','2026-11-13']){
   f.setTime(day+'T00:00:00Z')
   await f.runner.tickTaskRegistration()
   await f.runner.reviewing
  }
  assert.deepEqual(registered,['2026-11-10','2026-11-11','2026-11-12'])
  assert.deepEqual(reviewed,registered)
  assert.equal((await state()).registrationNextDay,'2026-11-13')
  assert.equal((await state()).occurrence.day,'2026-11-10')
 }finally{release.resolve();await holding}
 assert.equal(f.runner.lastCurationError,'REFLECTION_REVISION_CONFLICT')
 await f.runner.close()
 const restored=new DailyWorkLog({paths:f.paths,config:f.runner.config,collect:async()=>empty(),
  clock:()=>Date.parse('2026-11-14T00:00:00Z'),listCompletions:f.runner.listCompletions})
 t.after(()=>restored.close())
 await restored.tickTaskRegistration()
 assert.deepEqual(registered,['2026-11-10','2026-11-11','2026-11-12','2026-11-13'])
 assert.deepEqual((await state()).pendingTasks.map(item=>item.day),['2026-11-13'])
})

test('upgrade resumes a frozen unregistered day but does not rescan an already registered one',async t=>{
 for(const enqueued of [false,true]){
  const f=await fixture(t,{collect:async()=>empty()})
  const file=join(f.paths.state,'work-log','curation.json'),day='2026-11-10'
  const cutoff=Date.parse('2026-11-10T16:59:59.999Z'),resumeAfter=cutoff-1000
  const occurrence={day,cutoff,timezone:'Asia/Bangkok',firstReviewDay:day,resumeAfter,...enqueued?{enqueued:true}:{}}
  await writeFile(file,JSON.stringify({version:1,nextDay:day,firstReviewDay:day,occurrence}))
  const scans=[]
  f.runner.listCompletions=async window=>{scans.push(window);return []}
  await f.runner.tickTaskRegistration()
  assert.deepEqual(scans,enqueued?[]:[{day,cutoff,timezone:'Asia/Bangkok',firstReviewDay:day,after:resumeAfter}])
  assert.equal(JSON.parse(await readFile(file,'utf8')).registrationNextDay,'2026-11-11')
 }
})

test('pending completion identities survive restart and retry outside the original window',async t=>{
 const f=await fixture(t,{collect:async()=>empty()})
 const file=join(f.paths.state,'work-log','curation.json'),cutoff=Date.parse('2026-11-10T23:59:59.999Z')
 const legacy={taskId:'task',commandId:'completed-1'}
 await writeFile(file,JSON.stringify({version:1,nextDay:'2026-11-11',firstReviewDay:'2026-11-10',lastDay:'2026-11-10',cutoff,pendingTasks:[legacy]}))
 const reviews=[]
 const next=new DailyWorkLog({paths:f.paths,config:f.runner.config,collect:async()=>empty(),
  clock:()=>Date.parse('2026-11-11T00:01Z'),curate:async()=>assert.fail('no due window'),reviewTasks:async batch=>{reviews.push(...batch);return []}})
 t.after(()=>next.close())
 await next.tickTaskRegistration();await next.reviewing;await next.tickTaskRegistration();await next.reviewing
 assert.deepEqual(reviews,[{...legacy,day:'2026-11-10',timezone:'UTC',cutoff}])
 assert.deepEqual(JSON.parse(await readFile(file,'utf8')).pendingTasks,[])
})

test('pausing daily work keeps a pending completion without backfilling paused dates',async t=>{
 const f=await fixture(t,{collect:async()=>empty()}),calls=[],reviews=[]
 const pending={taskId:'task',commandId:'completed-1',day:'2026-11-10',timezone:'UTC',cutoff:Date.parse('2026-11-10T23:59:59.999Z')}
 f.runner.curate=async()=>{};f.runner.listCompletions=async()=>[pending]
 await Promise.all([f.runner.tickCuration(),f.runner.tickTaskRegistration()]);await f.runner.close()
 const disabled=new DailyWorkLog({paths:f.paths,config:{...f.runner.config,enabled:false},
  collect:async()=>empty(),curate:async()=>assert.fail('disabled runs no curation'),clock:()=>Date.parse('2026-11-11T12:00Z')})
 await disabled.start();await disabled.close()
 let now=Date.parse('2026-11-13T12:00Z')
 const resumed=new DailyWorkLog({paths:f.paths,config:f.runner.config,collect:async()=>empty(),
  curate:async options=>{calls.push(options)},reviewTasks:async batch=>{reviews.push(...batch);return []},clock:()=>now})
 t.after(()=>resumed.close())
 await resumed.tickCuration();await resumed.tickTaskReviews()
 assert.deepEqual(reviews,[pending]);assert.deepEqual(calls,[])
 now=Date.parse('2026-11-14T00:00Z')
 await resumed.tickCuration()
 assert.deepEqual(calls.map(x=>x.day),['2026-11-13'])
 assert.equal(calls[0].after,Date.parse('2026-11-13T12:00Z'),'earlier completions on the resume day are not backfilled')
})

test('pausing and resuming preserves the original floor of an in-progress window',async t=>{
 const f=await fixture(t,{collect:async()=>empty()}),calls=[]
 f.runner.curate=async()=>{throw Error('interrupted')}
 await Promise.all([f.runner.tickCuration(),f.runner.tickTaskRegistration()]);await f.runner.close()
 const disabled=new DailyWorkLog({paths:f.paths,config:{...f.runner.config,enabled:false},
  collect:async()=>empty(),curate:async()=>assert.fail('disabled runs no curation'),clock:()=>Date.parse('2026-11-11T12:00Z')})
 await disabled.start();await disabled.close()
 let now=Date.parse('2026-11-13T12:00Z')
 const resumed=new DailyWorkLog({paths:f.paths,config:f.runner.config,collect:async()=>empty(),
  curate:async o=>{calls.push(o);return []},clock:()=>now})
 t.after(()=>resumed.close())
 await resumed.tickCuration();assert.equal(calls[0].after,undefined)
 now=Date.parse('2026-11-14T00:00Z');await resumed.tickCuration()
 assert.deepEqual(calls.map(o=>[o.day,o.firstReviewDay]),[['2026-11-10','2026-11-10'],['2026-11-13','2026-11-13']])
})

test('a transient real maintenance read failure is retried in the same daily window',async t=>{
 const host=await memoryHost(t,()=>({text:'{"groups":[],"deferred":[]}'}))
 const reflection=host.host.ctx.reflection,maintenance=reflection.maintenance
 const read=reflection.state.bind(reflection)
 let first=true
 reflection.state=async scope=>{
  if(first){first=false;throw Object.assign(Error('temporarily unavailable'),{code:'FIXTURE_MAINTENANCE_READ_FAILED'})}
  return read(scope)
 }
 const f=await fixture(t)
 f.runner.curate=async({cutoff})=>{
  await maintenance.scheduleDailyReview(cutoff,cutoff+86400000)
  return []
 }
 await f.runner.tickCuration()
 assert.equal(f.runner.lastCurationError,'FIXTURE_MAINTENANCE_READ_FAILED')
 const file=join(f.paths.state,'work-log','curation.json')
 const failed=JSON.parse(await readFile(file,'utf8'))
 assert.equal(failed.nextDay,'2026-11-10')
 assert.ok(failed.occurrence)
 assert.deepEqual((await f.runner.tick()).map(row=>row.status),['written'])
 await f.runner.curating
 assert.equal(f.runner.lastCurationError,null)
 const saved=JSON.parse(await readFile(file,'utf8'))
 assert.equal(saved.nextDay,'2026-11-11')
 assert.equal(saved.cutoff,failed.occurrence.cutoff)
 assert.equal((await maintenance.state()).lastDailyReviewAt,failed.occurrence.cutoff)
})

test('a transient read failure during apply retries the same window from a fresh snapshot',async t=>{
 const inputs=[]
 const host=await memoryHost(t,body=>{
  const request=JSON.stringify(body.messages)
  if(request.includes('NIGHT_BOT_MEMORY_MAINTENANCE_INDEX'))inputs.push(request)
  return {text:'{"groups":[],"deferred":[]}'}
 })
 const reflection=host.host.ctx.reflection,maintenance=reflection.maintenance
 const scope=maintenance.scope,store=host.host.ctx.memory.store
 const source={sessionId:'fixture-session',messageId:'fixture-source'}
 const content=summary=>'Summary: '+summary+'\n\n**Why:** Fixture evidence.\n\n**How to apply:** Recheck the input.'
 await store.remember(scope,{topic:'facts',key:'retry-apply',text:content('Before retry.'),source})
 const read=reflection.state.bind(reflection)
 let reads=0
 reflection.state=async (...args)=>{
  if(++reads===2)throw Object.assign(Error('temporarily unavailable during apply'),{code:'EAGAIN'})
  return read(...args)
 }
 const f=await fixture(t)
 let attempts=0
 f.runner.curate=async({cutoff})=>{
  attempts++
  await maintenance.scheduleDailyReview(cutoff,cutoff+86400000)
  return []
 }
 await f.runner.tickCuration()
 assert.equal(f.runner.lastCurationError,'EAGAIN')
 const file=join(f.paths.state,'work-log','curation.json')
 const failed=JSON.parse(await readFile(file,'utf8'))
 assert.ok(failed.occurrence)
 const report=await maintenance.state()
 assert.equal(report.status,'retryable')
 assert.equal(report.lastDailyReviewAt,undefined)
 assert.equal(inputs.length,1)
 await store.remember(scope,{topic:'facts',key:'retry-apply',expectedRevision:1,text:content('After retry.'),source:{...source,messageId:'fixture-new-source'}})
 const diary=f.runner.tick(),retry=f.runner.curating
 assert.deepEqual((await diary).map(row=>row.status),['written'])
 await retry
 assert.equal(f.runner.lastCurationError,null)
 assert.equal(attempts,2)
 assert.equal(inputs.length,2,'retry generates a new plan')
 assert.match(inputs[0],/Before retry/)
 assert.match(inputs[1],/After retry/)
 assert.equal((await maintenance.state()).lastDailyReviewAt,failed.occurrence.cutoff)
 await f.runner.tickCuration()
 assert.equal(attempts,2,'durably completed window is not run again')
})

test('cross-midnight reports and Router evidence keep only the named local day',async()=>{
 const day='2026-11-30',timezone='Asia/Shanghai',observedAt=Date.parse('2026-12-01T01:00:00+08:00')
 const cutoff=dayCutoff(observedAt,day,timezone)
 assert.equal(new Date(cutoff).toISOString(),'2026-11-30T15:59:59.999Z')
 const header={id:GLOBAL_ROUTER_SESSION,conversationId:GLOBAL_ROUTER_SCOPE,generation:1,runtimeOwner:'conversation-router'}
 const routerResult=(id,timestamp)=>({id,timestamp,type:'message',message:{role:'toolResult',
  toolName:'resident_task_plan',isError:true,content:'raw argument must not escape'}})
 const persistence={list:async()=>[{header}],stat:async id=>id===GLOBAL_ROUTER_SESSION?{header}:null,
  readNative:async()=>({header,entries:[routerResult('router-30','2026-11-30T15:59:59.999Z'),routerResult('router-01','2026-11-30T16:00:00Z')]})}
 const events=[{id:'task-30',kind:'task.completed',taskId:'regular',recordedAt:'2026-11-30T15:59:59Z'},
  {id:'task-01',kind:'task.completed',taskId:'regular',recordedAt:'2026-11-30T16:00:00Z'}]
 const store=storeFixture({events,tasks:[{taskId:'regular',title:'Fixture',humanRequests:[
  {status:'waiting-reply',id:'new-blocker',createdAt:'2026-11-30T16:00:00Z'}]}]})
 const options={persistence,day,timezone,cutoff}
 assert.deepEqual((await collectRouterDay(options)).map(row=>row.id),['router-30'])
 const evidence=await collectWorkLogEvidence({...options,store,observedAt})
 assert.deepEqual(evidence.progress.map(row=>row.id),['router-30','task-30'])
 assert.equal(evidence.blockers.length,0)
 const report=renderWorkLog({day,timezone,cutoff,evidence})
 assert.match(report,/router-30/)
 assert.doesNotMatch(report,/router-01|task-01|new-blocker|raw argument/)
 assert.equal(new Date(dayCutoff(Date.parse('2026-03-09T12:00:00Z'),'2026-03-08','America/New_York')).toISOString(),'2026-03-09T03:59:59.999Z')
})

test('both daily jobs wait for the day to close and include its last minute, not the next day',async t=>{
 const day='2026-11-30',timezone='Asia/Shanghai',nextDay='2026-12-01'
 const late='2026-11-30T23:59:30+08:00',midnight='2026-12-01T00:00:00+08:00'
 const events=[],header={id:GLOBAL_ROUTER_SESSION,conversationId:GLOBAL_ROUTER_SCOPE,generation:1,runtimeOwner:'conversation-router'}
 const routerRows=[],persistence={list:async()=>[],stat:async id=>id===GLOBAL_ROUTER_SESSION?{header}:null,readNative:async()=>({header,entries:routerRows})}
 const store=storeFixture({events})
 const diary=[],review=[],release=Promise.withResolvers(),entered=Promise.withResolvers()
 const take=async options=>{
  const evidence=await collectWorkLogEvidence({...options,store,persistence})
  return {evidence,ids:evidence.progress.map(row=>row.id)}
 }
 const f=await fixture(t,{now:'2026-11-30T23:59:00+08:00',config:{timezone},collect:async options=>{
  entered.resolve();await release.promise
  const {evidence,ids}=await take(options);diary.push([options.day,ids]);return evidence
 }})
 f.runner.curate=async options=>{await release.promise;const {ids}=await take(options);review.push([options.day,options.cutoff,ids]);return []}
 t.after(()=>release.resolve())
 assert.deepEqual(await f.runner.tick(),[]);await f.runner.tickCuration()
 assert.deepEqual(diary,[]);assert.deepEqual(review,[])
 for(const [suffix,at] of [['30',late],['01',midnight]]){
  events.push({id:'task-'+suffix,kind:'task.completed',taskId:'task',recordedAt:at})
  routerRows.push({id:'router-'+suffix,timestamp:at,type:'message',message:{role:'toolResult',toolName:'resident_task_plan'}})
 }
 f.setTime(midnight)
 const writing=f.runner.tick(),curating=f.runner.curating
 try{await entered.promise;f.setTime(nextDay+'T00:03:00+08:00')}finally{release.resolve()}
 assert.deepEqual((await writing).map(row=>row.day),[day]);await curating
 assert.deepEqual(diary,[[day,['router-30','task-30']]])
 assert.deepEqual(review,[[day,Date.parse(midnight)-1,['router-30','task-30']]])
 const body=await readFile(f.file(day),'utf8');assert.match(body,/task-30/);assert.doesNotMatch(body,/task-01|router-01/)
 assert.deepEqual(await f.runner.tick(),[]);await f.runner.tickCuration();assert.equal(review.length,1)
})

test('report model receives a task ID instead of a next-day rename on a creation record',async()=>{
 const day='2026-11-30',timezone='Asia/Shanghai',observedAt=Date.parse('2026-12-01T01:00:00+08:00')
 const store=storeFixture({tasks:[
  {taskId:'renamed-task',title:'Next-day renamed title',createdAt:'2026-11-30T10:00:00+08:00',updatedAt:'2026-12-01T00:00:30+08:00'},
  {taskId:'untouched-task',title:'Same-day title',createdAt:'2026-11-30T13:00:00+08:00'}]})
 const evidence=await collectWorkLogEvidence({day,timezone,cutoff:dayCutoff(observedAt,day,timezone),observedAt,store})
 const input=summaryInput(evidence)
 assert.deepEqual(input.facts.map(row=>[row.source,row.title]),[['renamed-task','renamed-task'],['untouched-task','Same-day title']])
 assert.doesNotMatch(JSON.stringify(input),/Next-day renamed title/)
})

test('daily task evidence excludes tool results, execution and user amendments from other dates',()=>{
 const day='2026-11-30',timezone='UTC',today='2026-11-30T23:59:59.999Z',tomorrow='2026-12-01T00:00:00.000Z'
 const guard=at=>inDay(at,day,timezone,Date.parse(today))
 const version={requirementRevision:1,controlRevision:1,contextRevision:2,runSequence:1}
 const task={...version,taskId:'t',createdAt:'2026-11-29T12:00Z',objective:'Yesterday task objective',
  currentInput:{text:'Next day user input',createdAt:tomorrow},
  supplements:[{id:'from-30',text:'Today correction',recordedAt:today,requirementRevision:1,contextRevision:1},
   {id:'from-01',text:'Next day correction',recordedAt:tomorrow,requirementRevision:1,contextRevision:2}]}
 const event={...version,id:'complete',result:{summary:'Today completion'}}
 const execution=at=>({executionId:at,updatedAt:at,status:'succeeded'})
 const operation=at=>({operationId:'op-'+at,recordedAt:at,state:'completed'})
 const tool=at=>({entryId:'tool-'+at,at,kind:'toolResult',verification:'recorded-tool-result',isError:true,textPreview:'Fixture error'})
 const result=reflectionInput(task,event,[execution(today),execution(tomorrow)],[operation(today),operation(tomorrow)],
  {activities:[tool(today),tool(tomorrow)]},guard)
 assert.deepEqual(result.facts.map(row=>row.id),['complete',today,'op-'+today,'supplement:from-30','native:tool-'+today])
 assert.doesNotMatch(JSON.stringify(result),/Yesterday task objective|Next day/)
})

test('daily curation records cited Router observations even when no memory items exist',async t=>{
 const requests=[]
 const host=await memoryHost(t,body=>{
  requests.push(JSON.parse(body.messages.findLast(row=>row.role==='user').content))
  return {text:JSON.stringify({groups:[],deferred:[],routerFindings:[{text:'Router 记录了一次工具错误。',evidenceIds:['router-30']}]})}
 })
 const m=host.host.ctx.reflection.maintenance,day='2026-11-30',cutoff=Date.parse(day+'T23:59Z')
 await m.scheduleDailyReview(cutoff,cutoff+86400000,undefined,{day,routerFacts:[
  {id:'router-30',at:day+'T20:00Z',title:'Router',kind:'router-tool-error',text:'Router 工具报告错误：resident_task_plan'}]})
 const state=await m.state()
 const report=JSON.parse(await readFile(join(m.directory,'maintenance',state.lastRunId+'.json'),'utf8'))
 assert.equal(requests[0].day,day)
 assert.deepEqual(requests[0].items,[])
 assert.deepEqual(report.routerReview,{day,findings:[{text:'Router 记录了一次工具错误。',evidenceIds:['router-30']}]})
 assert.equal(report.changes.length,0)
})

test('knowledge curation checkpoints a page, retries the same day after restart, and does not block the diary',async t=>{
 const f=await fixture(t,{now:'2026-12-01T16:20:00Z'})
 let now=Date.parse('2026-12-01T16:20:00Z'),calls=0,resume
 const hold=Promise.withResolvers()
 t.after(()=>hold.resolve())
 const cursor={at:'2026-12-01T12:00:00.000Z',id:9}
 const options={paths:f.paths,config:{enabled:true,time:'00:00',timezone:'UTC'},collect:async()=>active(),clock:()=>now}
 const first=new DailyWorkLog({...options,curateKnowledge:async occurrence=>{
  calls++
  assert.equal(occurrence.day,'2026-12-01')
  assert.equal(occurrence.sourceAfter,null)
  await occurrence.checkpoint(cursor)
  await hold.promise
  throw Object.assign(Error('temporary fixture'),{code:'FIXTURE_TIMEOUT'})
 }})
 t.after(()=>first.close())
 await first.tick()
 await first.knowledge
 now=Date.parse('2026-12-02T00:00:00.000Z')
 try{
  const published=await first.tick()
  assert.equal(published[0].status,'written')
  assert.match(await readFile(f.file('2026-12-01'),'utf8'),/当天工作进展/)
 }finally{hold.resolve();await first.knowledge}
 assert.equal(first.lastKnowledgeError,'FIXTURE_TIMEOUT')
 await first.tickKnowledge();assert.equal(calls,1)
 const stateFile=join(f.paths.state,'work-log/knowledge.json')
 const saved=JSON.parse(await readFile(stateFile,'utf8'))
 assert.equal(saved.nextDay,'2026-12-01')
 assert.deepEqual(saved.sourceAfter,cursor)
 await first.close()
 const restarted=new DailyWorkLog({...options,curateKnowledge:async occurrence=>{resume=occurrence}})
 t.after(()=>restarted.close())
 await restarted.tickKnowledge()
 assert.equal(resume.day,'2026-12-01')
 assert.equal(resume.cutoff,Date.parse('2026-12-01T23:59:59.999Z'))
 assert.deepEqual(resume.sourceAfter,cursor)
 assert.equal(JSON.parse(await readFile(stateFile,'utf8')).nextDay,'2026-12-02')
})
