import test from 'node:test'
import assert from 'node:assert/strict'
import Memory from '../src/memory/service.js'
import {apply} from '../src/memory/tools.js'
import {reflectionInput} from '../src/memory/reflection-input.js'

const fixture=()=>{
 const memory=Object.create(Memory.prototype),scope={kind:'bot',id:'test'}
 memory.scope=async()=>scope;memory.binding=async()=>({actorId:'alice'});memory.recallSources=new WeakMap();memory.contexts=new WeakMap();memory.provenance=()=>null
 const calls=[],actor={};memory.recordUsage=async(...args)=>calls.push(['usage',...args])
 const entry={id:'one',key:'style',subject:{kind:'context'},context:{subject:{kind:'context'},evidence:[{quote:'SOURCE_ONLY'}],background:{quote:'SOURCE_ONLY',messageId:'original'}},origins:[{taskId:'original'}],originSource:{messageId:'original'},text:'BODY_ONLY'}
 memory.store={index:async(_scope,args)=>{calls.push(['index',args]);return {revision:1,entries:[{id:entry.id,key:entry.key,title:'Reports',path:'categories/preferences/entries/style.md',summary:'When writing reports, use concise text.',subject:entry.subject}]}},read:async(_scope,args)=>{calls.push(['read',args]);return {revision:1,entries:[entry]}}}
 const tools=new Map();apply({memory,tools:{register:tool=>tools.set(tool.name,tool)}})
 return {memory,calls,actor,tools}
}
test('public recall loads root, topic descriptors, exact entry, then explicitly saved sources',async()=>{
 const {tools,actor,calls}=fixture(),read=tools.get('memory_read')
 const root=await read.execute({},{agent:actor});assert.equal(root.stage,'root-index');assert.equal(calls.length,1);assert.match(root.markdown,/\[Reports\]\(categories\/preferences\/entries\/style.md\)/);assert.doesNotMatch(root.markdown,/scopeToken|revision|BODY_ONLY/);assert.equal(read.output.render({},root)[0].text,root.markdown)
 const index=await read.execute({topic:'preferences'},{agent:actor});assert.equal(index.stage,'filtered-index');assert.equal(index.entries[0].applicability.status,'context-dependent');assert.doesNotMatch(JSON.stringify(index),/BODY_ONLY|SOURCE_ONLY/);assert.equal(calls.length,2)
 const detail=await read.execute({topic:'preferences',key:'style'},{agent:actor});assert.equal(detail.entries[0].text,'BODY_ONLY');assert.doesNotMatch(JSON.stringify(detail),/SOURCE_ONLY|origins|originSource/);assert.equal(calls[2][1].includeSources,false)
 const sources=await read.execute({topic:'preferences',key:'style',includeSources:true},{agent:actor});assert.match(JSON.stringify(sources),/SOURCE_ONLY/);assert.equal(sources.includeSources,true)
})
test('reflection preserves completion evidence and limits with original event ID and excludes changed task context',()=>{
 const event={id:'completion',result:{summary:'Done',evidence:['Verified test'],limitations:['No live delivery']},requirementRevision:1,controlRevision:1,contextRevision:0,runSequence:1}
 const task={taskId:'task',request:'Original request',objective:'Bounded objective',requirementRevision:1,controlRevision:1,contextRevision:0,runSequence:1}
 const input=reflectionInput(task,event)
 assert.deepEqual(input.facts[0].evidence,['Verified test']);assert.deepEqual(input.facts[0].limitations,['No live delivery']);assert.equal(input.facts[0].id,event.id);assert.equal(input.facts[0].request,task.request)
 const changed=reflectionInput({...task,requirementRevision:2,request:'Later request'},event);assert.equal(changed.facts[0].request,undefined);assert.equal(changed.coverage.taskContext,'unavailable-version-mismatch')
 const legacy=reflectionInput({...task,completion:{commandId:'later',result:{summary:'Wrong result'}}},{id:'old',commandId:'old'})
 assert.equal(legacy.facts[0].summary,'completed')
})
test('reflection marks truncation and rejects source secrets beyond the displayed prefix',()=>{
 const input=reflectionInput({taskId:'t'},{id:'e',result:{summary:'x'.repeat(2500),evidence:Array(10).fill('Observed'),limitations:['Bounded']}})
 assert.ok(input.coverage.truncatedFields.includes('completion.summary'));assert.equal(input.coverage.omittedCounts['completion.evidence'],2)
 assert.throws(()=>reflectionInput({taskId:'t'},{id:'e',result:{summary:'x'.repeat(2500)+' password: hidden'}}),{code:'MEMORY_SECRET_REFUSED'})
})

test('index descriptor applicability is reprojected for the current actor without opening a body',async()=>{
 const {memory,actor}=fixture()
 let subjects=[{actor:'alice-hash',messageId:'alice-source'}]
 memory.bindRecallSources(actor,async()=>subjects)
 const result={entries:[{key:'preference',subject:{kind:'actor',actor:'alice-hash'}}]}
 const own=await memory.recallResult(actor,result);assert.equal(own.entries[0].applicability.status,'matching-subject');assert.deepEqual(own.entries[0].applicability.sourceMessageIds,['alice-source'])
 subjects=[{actor:'bob-hash',messageId:'bob-source'}]
 const other=await memory.recallResult(actor,own);assert.equal(other.entries[0].applicability.status,'reference-only');assert.deepEqual(other.entries[0].applicability.sourceMessageIds,[])
})


test('public explicit literal-index search maps to descriptor lookup, not body scanning',async()=>{
 const {memory,actor,tools}=fixture();let options
 memory.store.search=async(_scope,args)=>{options=args;return {revision:1,mode:'literal-index',entries:[]}}
 const result=await tools.get('memory_search').execute({query:'test',mode:'literal-index'},{agent:actor})
 assert.equal(result.mode,'literal-index');assert.equal(options.mode,'index')
})

test('public progressive recall opens only the requested Markdown layers',async t=>{
 const {mkdtemp,rm}=await import('node:fs/promises'),{tmpdir}=await import('node:os'),{join}=await import('node:path')
 const {MarkdownMemoryStore}=await import('../src/memory/store.js'),{memoryScope}=await import('../src/memory/scope.js'),{buildMemoryContext}=await import('../src/memory/format.js')
 const root=await mkdtemp(join(tmpdir(),'progressive-recall-')),reads=[],store=new MarkdownMemoryStore(root,{onRead:name=>reads.push(name)}),scope=memoryScope({actorId:'alice'})
 t.after(async()=>{await store.close();await rm(root,{recursive:true,force:true})})
 const context=buildMemoryContext({scenario:'When writing reports',boundaries:['Only the requesting actor'],background:{source:'message',quote:'SOURCE_ONLY'}},{actor:scope.actor,message:{id:'original',content:'SOURCE_ONLY'}})
 await store.remember(scope,{topic:'preferences',key:'reports',text:'Concise reports',context,source:{sessionId:'s',messageId:'original'}})
 await store.remember(scope,{topic:'facts',key:'unrelated',text:'Unrelated fact',source:{sessionId:'s',messageId:'other'}})
 const {memory,actor,tools}=fixture();memory.scope=async()=>scope;memory.store=store
 const read=tools.get('memory_read'),{routerMemoryRead}=await import('../src/memory/router-read.js'),nativeRead=routerMemoryRead(memory)
 const exec={agent:{piSession:{model:{input:['text']}}},callId:'fixture'}
 reads.length=0
 await nativeRead.execute({path:'memory/index.md'},exec);assert.ok(reads.includes('index.md'));assert.ok(!reads.some(name=>name.startsWith('categories/')||name.startsWith('sources/')||name==='candidates.md'))
 reads.length=0;await nativeRead.execute({path:'memory/categories/preferences/index.md'},exec);assert.deepEqual(reads.filter(name=>name.startsWith('categories/')),['categories/preferences/index.md']);assert.ok(!reads.some(name=>name.startsWith('sources/')))
 reads.length=0;const detail=await read.execute({topic:'preferences',key:'reports'},{agent:actor});assert.equal(detail.entries[0].text,'Concise reports');assert.deepEqual(reads.filter(name=>name.includes('/entries/')),['categories/preferences/entries/reports.md']);assert.ok(!reads.some(name=>name.startsWith('sources/')));assert.doesNotMatch(JSON.stringify(detail),/SOURCE_ONLY/)
 reads.length=0;const source=await read.execute({topic:'preferences',key:'reports',includeSources:true},{agent:actor});assert.equal(source.entries[0].context.background.quote,'SOURCE_ONLY');assert.equal(reads.filter(name=>name.startsWith('sources/')).length,1)
})

test('matching completed context includes effective requirements and latest instruction, not supplement history',()=>{
 const task={taskId:'t',requirementRevision:2,controlRevision:1,contextRevision:3,runSequence:1,request:'Current brief',requirements:['Current requirement'],currentInput:{text:'Latest scoped change'},supplements:[{text:'Obsolete scope'}]}
 const event={id:'done',requirementRevision:2,controlRevision:1,contextRevision:3,runSequence:1,result:{summary:'Done'}}
 const input=reflectionInput(task,event)
 assert.deepEqual(input.facts[0].requirements,['Current requirement']);assert.equal(input.facts[0].latestInstruction,'Latest scoped change');assert.doesNotMatch(JSON.stringify(input),/Obsolete scope/)
 const stale=reflectionInput({...task,requirementRevision:3},event);assert.equal(stale.facts[0].latestInstruction,undefined);assert.equal(stale.facts[0].requirements,undefined)
})

test('model search ranks the useful descriptor beyond its result limit without opening bodies',async t=>{
 const {mkdtemp,rm}=await import('node:fs/promises'),{tmpdir}=await import('node:os'),{join}=await import('node:path')
 const {MarkdownMemoryStore}=await import('../src/memory/store.js'),{memoryScope}=await import('../src/memory/scope.js')
 const root=await mkdtemp(join(tmpdir(),'ranked-memory-')),reads=[],store=new MarkdownMemoryStore(root,{onRead:name=>reads.push(name)}),scope=memoryScope({actorId:'alice'})
 t.after(async()=>{await store.close();await rm(root,{recursive:true,force:true})})
 const remember=(topic,key,title,indexSummary)=>store.remember(scope,{topic,key,title,indexSummary,expectedRevision:0,text:'BODY_ONLY',source:{sessionId:'s',messageId:key}})
 for(let i=0;i<21;i++)await remember('a-notes','note-'+i,'Release notes','SQL 工单 was mentioned.')
 await remember('workflows','change-ticket','SQL 工单','Verified route and acceptance.')
 await remember('workflows','helix','Helix','Continue from the stored receipt.')
 const {memory,actor,tools}=fixture();memory.scope=async()=>scope;memory.store=store
 const search=tools.get('memory_search');reads.length=0
 const strict=await search.execute({query:'SQL 工单',limit:20,mode:'literal-index'},{agent:actor})
 assert.equal(strict.entries.length,20);assert.ok(strict.entries.every(entry=>entry.key!=='change-ticket'))
 const ranked=await search.execute({query:'ＳＱＬ 工单',limit:1},{agent:actor})
 assert.equal(ranked.mode,'relevant-index');assert.equal(ranked.entries[0].key,'change-ticket');assert.doesNotMatch(JSON.stringify(ranked),/BODY_ONLY/)
 const partial=await search.execute({query:'Helix 找回',topic:'workflows'},{agent:actor})
 assert.deepEqual(partial.entries.map(entry=>entry.key),['helix'])
 const missing=await search.execute({query:'not-found'},{agent:actor});assert.deepEqual(missing.entries,[])
 assert.ok(!reads.some(name=>name.includes('/entries/')||name.startsWith('sources/')))
 reads.length=0
 const detail=await tools.get('memory_read').execute({path:ranked.entries[0].path},{agent:actor})
 assert.equal(detail.entries[0].text,'BODY_ONLY')
 assert.equal(reads.filter(name=>name==='index.md').length,0,'an exact link reads from checked metadata without reopening either index')
 assert.deepEqual(reads.filter(name=>name.includes('/entries/')),['categories/workflows/entries/change-ticket.md'])
})

test('Router prompt stays small as hot experiences grow and keeps matching preference hints',async ()=>{
 const {memory,actor,tools,calls}=fixture(),createdAt=new Date().toISOString()
 const unrelated=Array.from({length:300},(_,i)=>({id:'note-'+i,key:'note-'+i,topic:'experience',title:'HOT_EXPERIENCE_'+i,summary:'Unrelated action detail.',path:'experience/'+i+'.md',createdAt}))
 const pref={id:'pref',key:'pref',topic:'preferences',title:'CURRENT_PREFERENCE',summary:'Use concise text.',path:'preferences/pref.md',createdAt,subject:{kind:'actor',actor:'alice-hash'}}
 const other={...pref,id:'other',key:'other',title:'OTHER_PREFERENCE',subject:{kind:'actor',actor:'bob-hash'}}
 memory.store={directory:()=>'.',now:Date.now,index:async()=>({revision:1,entries:[pref,other,...unrelated]}),search:async()=>({revision:1,mode:'relevant-index',entries:[unrelated[299]]})}
 memory.notices=new Map();memory.actorId=()=> 'actor';memory.bindRecallSources(actor,async()=>[{actor:'alice-hash',messageId:'here'}])
 actor.piSession={sessionManager:{getEntries:()=>[{customType:'night.header',data:{header:{runtimeOwner:'conversation-router'}}}]}}
 await memory.prepareRun(actor,[],1)
 const prompt=memory.contexts.get(actor).prompt
 assert.match(prompt,/CURRENT_PREFERENCE/);assert.doesNotMatch(prompt,/OTHER_PREFERENCE|HOT_EXPERIENCE_/);assert.equal(calls.length,0)
 const result=await tools.get('memory_search').execute({query:'HOT_EXPERIENCE_299'},{agent:actor})
 assert.equal(result.entries[0].key,'note-299')
})


test('Router sees relevant shared links in the first request and does not search before opening them',async t=>{
 const {residentRouterHost,channelMessage,requestEnvelope,requestTools,requestText,eventually}=await import('./fixtures/resident-router-host.js')
 const {memoryScope}=await import('../src/memory/scope.js')
 const {nativeTestTimeout}=await import('./fixtures/native-lifecycle.js')
 const seed=[
  ['change-ticket','数据库变更单 SQL 工单','Bytebase 挂单；DONE 不是实际执行，先回查执行回执。','CHANGE_TICKET_BODY'],
  ['reuse-identity','编辑器验收身份和角色','复用测试账号；核对目标租户、角色和实际功能。','REUSE_IDENTITY_BODY'],
  ['resume-result','原任务接续和送达回执','文件发送结果未知，使用原任务的回执；内部阶段不等于交付。','RESUME_RESULT_BODY']
 ]
 const input='请只答如何核对：数据库变更单 DONE 但只要求挂单；编辑器验收身份已能登录，本次换目标租户和角色；原任务接续，内部核查结束但文件发送结果未知。'
 let h,firstQuestionRequests=0,initialIndexBytes
 h=await residentRouterHost(t,async body=>{
  if(!requestTools(body).includes('resident_router_settle'))return {text:'No work'}
  assert.ok(requestTools(body).includes('read'));assert.ok(!requestTools(body).some(name=>name.startsWith('memory_')))
  const envelope=requestEnvelope(body,'Router 请求：'),row=envelope.events.find(e=>e.source)
  if(!row)return {text:'Done'}
  const source=row.source,history=body.messages.at(-1),last=body.messages.findLast(m=>m.tool_calls)?.tool_calls?.at(-1)?.function?.name
  if(history?.role==='tool'&&last==='resident_router_settle')return {text:'Done'}
  if(history?.role==='tool'&&last==='resident_router_reply')return {tool:'resident_router_settle',args:{operationId:'settle-'+source.messageId,eventIds:[row.id],noTaskDispositions:[{eventId:row.id,outcome:'handled-inline',reason:'Answered directly',sourceQuote:source.text}]}}
  if(source.text!==input){
   assert.doesNotMatch(body.messages.filter(m=>m.role==='system').map(m=>m.content).join('\n'),/categories\/experience\/entries\/(?:change-ticket|reuse-identity|resume-result)\.md/)
   return {tool:'resident_router_reply',args:{operationId:'plain-reply',sourceId:row.sourceId,messageVersion:row.messageVersion,text:'你好。'}}
  }
  firstQuestionRequests++
  if(history?.role==='tool'&&last==='read'){
   const texts=requestText(body).join('\n')
   for(const [,,,marker] of seed)assert.match(texts,new RegExp(marker))
   return {tool:'resident_router_reply',args:{operationId:'compact-reply',sourceId:row.sourceId,messageVersion:row.messageVersion,text:'分别核实真实执行、当前租户角色权限，以及原事项的实际送达。'}}
  }
  const system=body.messages.filter(m=>m.role==='system').map(m=>m.content).join('\n')
  const hints=system.split('\n').filter(line=>line.includes('categories/experience/entries/'))
  initialIndexBytes=Buffer.byteLength(hints.join('\n'))
  assert.equal(hints.length,3)
  assert.ok(initialIndexBytes<1200)
  for(const [key,,,marker] of seed){
   assert.match(system,new RegExp('categories/experience/entries/'+key+'\\.md'))
   assert.doesNotMatch(system,new RegExp(marker))
  }
  return {toolBatch:seed.map(([key])=>({tool:'read',args:{path:'memory/categories/experience/entries/'+key+'.md'}}))}
 },{strictModelDecisions:true,config:{globalRouter:true}})
 const store=h.host.ctx.memory.store,scope=memoryScope({actorId:'system-fixture'})
 for(const [key,title,indexSummary,text] of seed)
  await store.remember(scope,{topic:'experience',key,title,indexSummary,text,expectedRevision:0,source:{sessionId:'fixture',messageId:key}})
 await store.remember(scope,{topic:'experience',key:'unrelated',title:'天气晴朗',indexSummary:'周末出游。',text:'UNRELATED_BODY',expectedRevision:0,source:{sessionId:'fixture',messageId:'unrelated'}})
 await h.receive(channelMessage('memory-first-look',{text:input}))
 await eventually(async()=>h.sent.some(x=>x.text?.includes('当前租户角色权限')),'direct-read response',AbortSignal.timeout(nativeTestTimeout(25000)))
 await h.service.whenIdle()
 assert.equal(firstQuestionRequests,2,'one request to read the three entries in parallel and one to reply')
 assert.equal(h.results.filter(x=>x.name==='memory_search').length,0)
 assert.equal(h.results.filter(x=>x.name==='read'&&!x.result.isError).length,3)
 t.diagnostic('First-request shared hints: '+initialIndexBytes+' bytes; 0 searches; 3 reads in one tool round.')
 await h.receive(channelMessage('memory-unrelated',{text:'你好。'}))
 await h.service.whenIdle()
})

test('memory read has two bounded index layers and does not open off-index files',async()=>{
 const {routerMemoryRead}=await import('../src/memory/router-read.js')
 const entries=Array.from({length:200},(_,i)=>({topic:'experience',key:'note-'+i,path:'categories/experience/entries/note-'+i+'.md',title:'Note '+i,summary:'Short summary.'}))
 const queries=[],memory={
  scope:async()=>({kind:'bot',id:'test'}),store:{index:async(_scope,args)=>{assert.equal(args.renderMarkdown,false);return {revision:2,entries,topics:[{topic:'experience',count:entries.length}]}}},
  recallResult:async(_agent,result)=>result,
  read:async(_agent,{path})=>{queries.push(path);assert.equal(path,entries[16].path);return {revision:2,scopeToken:'bot/test',entries:[{text:'Only the selected body.'}]}}
 }
 const read=routerMemoryRead(memory),exec={agent:{piSession:{model:{input:['text']}}},callId:'fixture'}
 const root=await read.execute({path:'memory/index.md'},exec)
 assert.match(root.text,/\(memory\/categories\/experience\/index\.md\)/)
 assert.doesNotMatch(root.text,/entries\/|Note 0/)
 const page=await read.execute({path:'memory/categories/experience/index.md',offset:17},exec)
 assert.equal((page.text.match(/entries\/note-/g)??[]).length,16)
 assert.match(page.text,/Note 16/)
 assert.doesNotMatch(page.text,/Note 15\]|Note 32\]|Only the selected body/)
 assert.match(page.text,/offset=33/)
 assert.equal(queries.length,0)
 const body=await read.execute({path:'memory/'+entries[16].path},exec)
 assert.equal(body.text,'Only the selected body.')
 assert.doesNotMatch(JSON.stringify(body.view),/Only the selected body/)
 await assert.rejects(read.execute({path:'memory/categories/experience/sub/index.md'},exec),{code:'MEMORY_INDEX_LINK_INVALID'})
 await assert.rejects(read.execute({path:'memory/../secrets/access-token'},exec),{code:'MEMORY_INDEX_LINK_INVALID'})
 await assert.rejects(read.execute({path:'memory/categories/experience/index.md',offset:0},exec),{code:'MEMORY_INDEX_LINK_INVALID'})
})

test('a Router memory read does not wait for delayed usage bookkeeping',async t=>{
 const {memory,actor}=fixture()
 memory.background=new Set()
 let flushed
 memory.recordUsage=()=>new Promise(resolve=>{flushed=resolve})
 t.after(()=>flushed?.())
 const signal=AbortSignal.timeout(1000)
 const returned=await Promise.race([
  memory.read(actor,{path:'categories/preferences/entries/style.md'},{deferUsage:true}),
  new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true})),
 ])
 assert.equal(returned.entries[0].text,'BODY_ONLY')
 assert.equal(memory.background.size,1)
 flushed()
 await memory.whenIdle()
 assert.equal(memory.background.size,0)
})

test('resumed Work uses the admitted Router continuation when the compact packet omits the goal text',async()=>{
 const {memory,actor}=fixture(),createdAt=new Date().toISOString()
 const wanted={id:'fresh',key:'fresh',topic:'experience',title:'Dual-entry import verification',
   summary:'Check isolated non-empty samples for both entrances with a clean retry.',path:'categories/experience/entries/fresh.md',createdAt}
 const distractor={...wanted,id:'other',key:'other',title:'Coordinate dictionary reports',
   summary:'Write a note for the recipient.',path:'categories/experience/entries/other.md'}
 memory.notices=new Map();memory.actorId=()=> 'actor'
 memory.provenance=({task})=>({taskId:task.taskId})
 memory.store={directory:()=>'.',now:Date.now,index:async()=>({revision:1,entries:[wanted,distractor]})}
 actor.piSession={sessionManager:{getEntries:()=>[{customType:'night.header',data:{header:{agentPreset:'night-bot-task'}}}]}}
 const run=async(taskId,routerContinuation)=>{
  const data={task:{taskId,inputPolicy:'faithful-handoff-v1',contextRevision:3},handoffs:[],updates:[],sources:[],
    routerContinuation:[{eventId:'resume-3',text:routerContinuation}]}
  await memory.prepareRun(actor,[{id:'work',source:{kind:'task-input',taskSession:{taskId:'same-work'}},content:[{type:'text',text:JSON.stringify(data)}]}],taskId,{executeCommands:false})
  return memory.contexts.get(actor).prompt
 }
 const matching=await run('same-work','Continue the same goal: dual-entry import verification with a non-empty sample.')
 assert.match(matching,/memory\/categories\/experience\/entries\/fresh\.md/)
 assert.doesNotMatch(matching,/experience\/entries\/other|Continue the same goal/)
 const noMatch=await run('same-work','Continue glyph whispering among comet showers.')
 assert.match(noMatch,/memory\/index\.md/)
 assert.doesNotMatch(noMatch,/experience\/entries\//)
 const wrongTask=await run('another-task','Continue dual-entry import verification.')
 assert.doesNotMatch(wrongTask,/experience\/entries\//)
})

test('Router promotes only an exact imported link, never its legacy excerpt',async()=>{
 const {memory,actor}=fixture()
 const wanted={id:'company',key:'company',topic:'reference',title:'Company contact directory',summary:'PRIVATE_LEGACY_EXCERPT',path:'categories/reference/entries/company.md',migration:{kind:'instance-knowledge'},createdAt:new Date().toISOString()}
 const other={...wanted,id:'group',key:'group',title:'Group contact directory',path:'categories/reference/entries/group.md'}
 memory.notices=new Map();memory.actorId=()=> 'actor'
 memory.store={directory:()=>'.',now:Date.now,index:async()=>({revision:1,entries:[wanted,other]})}
 actor.piSession={sessionManager:{getEntries:()=>[{customType:'night.header',data:{header:{runtimeOwner:'conversation-router'}}}]}}
 for(const [text,matched] of [['Please open the company contact directory.','company'],['Please open the group contact directory.','group'],['Is there a contact directory?',null]]){
  memory.recallSubjects=async()=>[{text}]
  await memory.prepareRun(actor,[],'router',{executeCommands:false})
  const prompt=memory.contexts.get(actor).prompt
  assert.doesNotMatch(prompt,/PRIVATE_LEGACY_EXCERPT/)
  for(const key of ['company','group'])assert.equal(prompt.includes('entries/'+key+'.md'),key===matched)
 }
})

test('memory index excerpts are short and non-redundant without changing the source',async()=>{
 const {entrySummary,compactMemoryIndexSummary,renderIndex}=await import('../src/memory/layered-format.js')
 const {renderMemoryIndex}=await import('../src/memory/tools.js')
 const summary='查应用部署。查应用部署！查数据库入口。核对当前权限。不要把历史权限当现状。'
 const row={title:'联调环境',path:'entries/guide.md',summary}
 assert.equal(compactMemoryIndexSummary(summary),'查应用部署。 查数据库入口。 核对当前权限。')
 assert.equal(entrySummary({text:'Summary: '+summary+'\n\n**Why:** 正文细节'}),'查应用部署。 查数据库入口。 核对当前权限。')
 assert.match(renderIndex([row]),/不要把历史权限当现状/,'older canonical index metadata stays readable')
 assert.doesNotMatch(renderIndex([row],{compact:true}),/不要把历史权限当现状/)
 assert.equal(row.summary,summary)
 assert.equal(Array.from(compactMemoryIndexSummary('很'.repeat(200))).length,160)
 assert.match(compactMemoryIndexSummary('Version 1.5 is current. Read the lookup guide.'),/Version 1\.5/)
 const restricted={...row,applicability:{status:'reference-only'}}
 const rendered=renderMemoryIndex({entries:[restricted]})
 assert.doesNotMatch(rendered,/核对当前权限/)
 assert.match(rendered,/仅供参考/)
 assert.match(renderMemoryIndex({entries:[restricted]},{legacy:true}),/不要把历史权限当现状/)
})

test('background memory review sees the exact original user source separately from observed results',()=>{
 const source={sourceId:'source-a',version:3,receivedAt:'2026-12-05T15:21:00Z',text:'Use UAT2 by default. The four environments share data services, per the requester.'}
 const version={requirementRevision:3,controlRevision:1,contextRevision:0,runSequence:3}
 const task={taskId:'work',...version,currentInput:{sourceId:source.sourceId,messageVersion:3,text:'Test the admin API.'}}
 const event={id:'event',...version,result:{summary:'Inspected UAT2 only.',evidence:['The role association persisted.','The server reported success but the saved identifier differed.'],limitations:['Other environments and end-user enforcement were not tested.']}}
 const read=(candidate,overrides={})=>reflectionInput({...task,...overrides},event,[],[],undefined,at=>Date.parse(at)<=Date.parse('2026-12-05T15:34:00Z'),candidate)
 const [result,report]=read(source).facts
 assert.equal(result.evidence.length,2)
 assert.equal(result.limitations.length,1)
 assert.deepEqual(report,{id:'source:source-a',kind:'recorded-task-source',summary:source.text,verification:'recorded-user-input-not-independent-verification'})
 for(const invalid of [{...source,version:4},{...source,sourceId:'unrelated'},{...source,receivedAt:'2026-12-05T15:35:00Z'},{...source,text:'password: hidden'}])assert.equal(read(invalid).facts.length,1)
 assert.equal(read(source,{requirementRevision:4}).facts.length,1)
})
