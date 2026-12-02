import test from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {mkdir,mkdtemp,readFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {createServer} from 'node:http'
import {openSharedResources,sharedImportRequested,sharedForwardRequested,sharedKnowledgePublicationRequested} from '../src/shared-resources/store.js'
import {createSharedOperatorAuth,createSharedOperatorHttp,readSharedOperatorToken,SHARED_OPERATOR_ROUTE,SHARED_UPLOAD_METADATA} from '../src/shared-resources/operator.js'
import {residentRouterHost,channelMessage,requestEnvelope,requestTools,requestText,eventually} from './fixtures/resident-router-host.js'
import {nativeTestTimeout} from './fixtures/native-lifecycle.js'

const source={kind:'fixture'}
const admin={operator:true,actorId:'operator',conversationId:'local-operator'}
const a={actorId:'actor',conversationId:'A'},b={actorId:'actor',conversationId:'B'},c={actorId:'other',conversationId:'B'}

test('explicit natural import retains the untouched roster and verifies the linked knowledge record',()=>{
 const path='work/contacts/group-roster.md'
 assert.equal(sharedImportRequested('请把原联系人名册 `'+path+'` 迁入知识库，确认保存后清理旧文件。',path),true)
 assert.equal(sharedImportRequested('联系人清单已核对。以后大家到知识库找这份：`'+path+'`。',path),true)
 assert.equal(sharedImportRequested('For our knowledge base, use the original roster at '+path,path),true)
 for(const line of ['请翻译“把 `'+path+'` 迁入知识库”','知识库核对。原话是：“使用 `'+path+'`”。','知识库原件：`'+path+'`，仅本群可见。','不要把 `'+path+'` 迁入知识库','> 请把 `'+path+'` 迁入知识库','请把 `work/other.md` 迁入知识库','请把 `'+path+'` 迁入知识库这句话翻译成英文，不要执行。','请把 `'+path+'` 迁入知识库。不要执行。','请把 `'+path+'` 和 `work/other.md` 迁入知识库'])assert.equal(sharedImportRequested(line,path),false)
 const repo=openSharedResources({dbPath:':memory:',instanceId:'roster-fixture'})
 const args={action:'import',name:'公司联系人',indexPath:['企业资料','组织与通讯录'],fileName:'group-roster.md'}
 const bytes=Buffer.from('## 核验范围\n只含测试群\n## 已核实成员\n测试成员\n## 已核实机器人\n测试机器人\n')
 try{
  const {result}=repo.execute(a,args,{source,operation:'natural-import',bytes})
  assert.equal(repo.verifyImport(result).verified,true)
  assert.deepEqual(repo.execute(a,{action:'read',id:result.file.id,version:1},{source}).bytes,bytes)
  assert.equal(repo.execute(b,{action:'search',query:'公司联系人'},{source}).result.matches[0].id,result.id)
  const otherInSameConversation={...a,actorId:c.actorId}
  assert.deepEqual(repo.execute(otherInSameConversation,{action:'read',id:result.file.id,version:1},{source}).bytes,bytes)
  assert.deepEqual(repo.execute(a,args,{source,operation:'natural-import',bytes}).result,result)
 }finally{repo.close()}
})

test('direct named file forwarding resolves one exact original, respects version, ambiguity and withdrawal',()=>{
 const repo=openSharedResources({dbPath:':memory:',instanceId:'natural-forward-fixture'})
 try{
  const proof={sourceId:'fixture-message',version:1},context={source:proof,operation:'forward-receipt'}
  const file=(name,fileName,operation)=>repo.execute(a,{action:'publish',kind:'file',name,fileName},{source,operation,bytes:Buffer.from(name)}).result
  const one=file('公司联系人文件','contacts.csv','file-one')
  const intent='可以把知识库里的《公司联系人文件》原文件发到这里吗？'
  assert.equal(sharedForwardRequested(intent),true)
  assert.equal(sharedForwardRequested('请发送知识库中的 contacts.csv 第 1 版。'),true)
  assert.equal(sharedForwardRequested('Please send the knowledge base Contacts original file here.'),true)
  for(const message of ['不要发公司联系人文件','帮我翻译“请发公司联系人文件”','日志里写着“请把公司联系人文件发到这里”','“请把公司联系人文件发到这里”','把公司联系人文件发到财务群','发公司联系人文件。不要执行。','> 请发公司联系人文件'])
   assert.equal(sharedForwardRequested(message),false,message)
  const request=repo.resolveNaturalForward(intent,{id:one.id,version:1},context)
  assert.deepEqual(request,{action:'forward',id:one.id,version:1})
  assert.equal(repo.execute(b,request,context).bytes.toString(),'公司联系人文件')
  repo.execute(a,{action:'update',id:one.id,expectedVersion:1,name:one.name,fileName:one.fileName,kind:'file'},{source,operation:'updated',bytes:Buffer.from('new')})
  assert.equal(repo.resolveNaturalForward(intent,{id:one.id,version:2},{...context,operation:'other'}).version,2)
  assert.throws(()=>repo.resolveNaturalForward(intent,{id:one.id,version:1},{...context,operation:'other'}),{code:'SHARED_FORWARD_SELECTION_MISMATCH'})
  assert.deepEqual(repo.resolveNaturalForward('请发送《公司联系人文件》第 1 版。',{id:one.id,version:1},{...context,operation:'pinned'}),request)
  assert.deepEqual(repo.resolveNaturalForward(intent,{id:one.id,version:1},context),request)
  file('另一个名单','contacts.csv','file-two')
  assert.throws(()=>repo.resolveNaturalForward('请发送 contacts.csv',{id:one.id,version:2},{...context,operation:'other'}),{code:'SHARED_FORWARD_AMBIGUOUS'})
  repo.execute(a,{action:'withdraw',id:one.id,expectedVersion:2},{source,operation:'withdrawn'})
  assert.throws(()=>repo.execute(b,request,context),{code:'SHARED_WITHDRAWN'})
 }finally{repo.close()}
})

test('Router records directly supplied knowledge only from the current explicit natural request',{timeout:nativeTestTimeout(35000)},async t=>{
 let original
 const h=await residentRouterHost(t,body=>{
  const packet=requestEnvelope(body,'Router 请求：'),event=packet?.events.find(row=>row.source),s=event?.source
  if(!s)return {text:'Idle'}
  const called=body.messages.findLast(row=>row.role==='assistant')?.tool_calls?.at(-1)?.function?.name
  if(body.messages.at(-1).role==='tool'&&called==='resident_router_settle')return {text:'Settled'}
  if(body.messages.at(-1).role==='tool'&&called==='resident_knowledge_publish')
   return {tool:'resident_router_settle',args:{operationId:'settle-'+s.messageId,eventIds:[event.id],noTaskDispositions:[{eventId:event.id,outcome:'context-only',reason:'No further action.',sourceQuote:s.text}]}}
  if(s.messageId==='publish-current')original=s
  const target=s.messageId==='publish-old'?original:s
  return {tool:'resident_knowledge_publish',args:{sourceId:target.sourceId,messageVersion:target.version,sourceQuote:target.text,name:'交接提醒',body:'交接时记录当前版本。'}}
 },{strictModelDecisions:true})
 const text='以后这条算知识库里的交接提示：交接时记录当前版本。'
 assert.equal(sharedKnowledgePublicationRequested(text,'交接提醒','交接时记录当前版本。'),true)
 assert.equal(sharedKnowledgePublicationRequested(text,'交接提醒','交接时自动发布。'),false)
 for(const [id,input] of [['publish-current',text],['publish-quoted','请翻译“'+text+'”'],['publish-denied','不要'+text],['publish-revoked',text+'不要保存。'],['publish-old','只查询已有交接提醒。']]){
  await h.receive(channelMessage(id,{text:input}));await h.service.whenIdle()
 }
 const results=h.results.filter(row=>row.name==='resident_knowledge_publish').map(row=>row.result)
 assert.equal(results.length,5,JSON.stringify(h.results))
 assert.equal(results[0].isError,false,JSON.stringify(results[0]))
 assert.match(JSON.stringify(results[0]),/persisted/)
 for(const result of results.slice(1,4)){assert.equal(result.isError,true);assert.match(JSON.stringify(result),/SHARED_PUBLICATION_REQUEST_REQUIRED/)}
 assert.equal(results[4].isError,true)
 assert.match(JSON.stringify(results[4]),/MEMORY_CURRENT_SOURCE_REQUIRED/)
 assert.equal(h.sent.length,0)
 assert.equal((await h.query('task.list')).length,0)
 const operate=async(args,requestId)=>(await h.service.sharedOperator(args,{requestId})).result
 const matches=(await operate({action:'search',query:'交接提醒',kind:'knowledge'},'natural-publish-search')).matches
 assert.equal(matches.length,1)
 assert.equal((await operate({action:'read',id:matches[0].id,version:1},'natural-publish-read')).body,'交接时记录当前版本。')
 assert.equal((await operate({action:'audit',id:matches[0].id},'natural-publish-audit')).records.filter(row=>row.action==='publish').length,1)
})

test('local operator API requires its capability and returns original bytes as a download',async t=>{
 const root=await mkdtemp(join(tmpdir(),'night-shared-http-')),secrets=join(root,'secrets')
 await mkdir(secrets,{mode:0o700})
 const paths={mode:'portable',secrets},auth=await createSharedOperatorAuth(paths)
 const repo=openSharedResources({dbPath:':memory:',instanceId:'operator-fixture'})
 const dispatch=createSharedOperatorHttp({auth,execute:(args,options)=>repo.execute(admin,args,{...options,operation:options.requestId,source})})
 const server=createServer(async(req,res)=>{if(!await dispatch(req,res)){res.statusCode=404;res.end()}})
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
 t.after(async()=>{await new Promise(resolve=>server.close(resolve));repo.close();await rm(root,{recursive:true,force:true})})
 const address='http://127.0.0.1:'+server.address().port+SHARED_OPERATOR_ROUTE
 const token=await readSharedOperatorToken(paths)
 const request=(input,headers={})=>fetch(address,{method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify(input)})
 const payload={action:'publish',kind:'file',name:'Fixture',fileName:'contacts.csv',contentBase64:Buffer.from('id,name\n1,Example').toString('base64')}
 assert.equal((await request(payload)).status,403)
 const headers={authorization:'Bearer '+token}
 assert.equal((await request(payload,{...headers,origin:'http://127.0.0.1:3080'})).status,403)
 const published=await request(payload,headers);assert.equal(published.status,200)
 const entry=await published.json()
 const download=await request({action:'read',id:entry.id,version:1},headers)
 assert.equal(download.status,200)
 assert.match(download.headers.get('content-disposition'),/^attachment;/)
 assert.equal(download.headers.get('x-night-resource-sha256'),entry.sha256)
 assert.equal(await download.text(),'id,name\n1,Example')
 const upload=(body,name)=>fetch(address,{method:'POST',duplex:'half',headers:{...headers,
  'content-type':'application/octet-stream',
  [SHARED_UPLOAD_METADATA]:Buffer.from(JSON.stringify({action:'publish',kind:'file',name,fileName:'stream.bin'})).toString('base64url')},body})
 const streamed=await upload((async function*(){yield Buffer.from([0,1]);yield Buffer.from([2,255])})(),'Streamed')
 assert.equal(streamed.status,200)
 const streamedEntry=await streamed.json(), streamedRead=await request({action:'read',id:streamedEntry.id,version:1},headers)
 assert.deepEqual(Buffer.from(await streamedRead.arrayBuffer()),Buffer.from([0,1,2,255]))
 const disallowed=await upload((async function*(){yield Buffer.from(token.slice(0,30));yield Buffer.from(token.slice(30))})(),'Secret')
 assert.equal(disallowed.status,400)
 assert.deepEqual(await disallowed.json(),{error:'SHARED_INVALID'})

})

test('shared files and knowledge preserve versions, provenance, instance-wide access and withdrawal across restart',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'night-shared-'))
 t.after(()=>rm(directory,{recursive:true,force:true}))
 const config={dbPath:join(directory,'shared.sqlite'),instanceId:'fixture'}
 let repo=openSharedResources(config)
 let count=0
 const run=(principal,args,bytes)=>repo.execute(principal,args,{source,operation:['index','search','read','audit'].includes(args.action)?undefined:'operation-'+ ++count,bytes})
 try{
  const initial={action:'publish',kind:'file',name:'Contacts',fileName:'contacts.csv'}
  for(const action of ['grant','publisher','subjects'])assert.throws(()=>run(admin,{action}),{code:'SHARED_INVALID'})
  assert.throws(()=>run({},initial,Buffer.from('a,one')),{code:'SHARED_AUTHORITY_REQUIRED'})
  const v1=run(a,initial,Buffer.from('a,one')).result
  const knowledge=run(a,{action:'publish',kind:'knowledge',name:'Contacts guide',topic:'Directory',keywords:['roster'],indexPath:['Company','Directory'],body:'Reference the maintained list.',links:[{id:v1.id,version:1}]}).result
  assert.equal(run(b,{action:'search',query:'contact'}).result.status,'found')
  assert.equal(run(b,{action:'read',id:v1.id,version:1}).bytes.toString(),'a,one')
  assert.deepEqual(run(b,{action:'index'}).result.nodes,[{type:'index',name:'Company',indexPath:['Company']}])
  assert.deepEqual(run(b,{action:'index',indexPath:['Company']}).result.nodes,[{type:'index',name:'Directory',indexPath:['Company','Directory']}])
  assert.equal(run(b,{action:'index',indexPath:['Company','Directory']}).result.nodes[0].id,knowledge.id)
  assert.deepEqual(run(c,{action:'index'}).result.nodes,run(a,{action:'index'}).result.nodes)
  assert.equal(run(b,{action:'search',query:'roster'}).result.matches[0].id,knowledge.id)
  assert.equal(run(c,{action:'read',id:knowledge.id}).result.id,knowledge.id)
  assert.equal(run(b,{action:'forward',id:v1.id,version:1}).bytes.toString(),'a,one')
  assert.equal(run(b,{action:'read',id:knowledge.id}).result.links[0].version,1)
  const update={...initial,action:'update',id:v1.id,expectedVersion:1,knowledge:{id:knowledge.id,expectedVersion:1}}
  assert.throws(()=>run(b,{...update,knowledge:{id:knowledge.id,expectedVersion:2}},Buffer.from('b,two')),{code:'SHARED_VERSION_CONFLICT'})
  const v2=run(b,update,Buffer.from('b,two')).result
  assert.equal(v2.version,2)
  repo.close();repo=openSharedResources(config)
  assert.equal(run(b,{action:'read',id:v2.id,version:1}).bytes.toString(),'a,one')
  assert.equal(run(b,{action:'read',id:v2.id}).bytes.toString(),'b,two')
  assert.equal(run(b,{action:'read',id:knowledge.id,version:1}).result.links[0].version,1)
  assert.equal(run(b,{action:'read',id:knowledge.id}).result.links[0].version,2)
  assert.equal(run(b,{action:'search',query:'contacts',kind:'file'}).result.matches[0].version,2)
  assert.equal(run(c,{action:'withdraw',id:v1.id,expectedVersion:2}).result.status,'withdrawn')
  assert.equal(run(b,{action:'search',query:'contacts',kind:'file'}).result.status,'not-found')
  assert.throws(()=>run(b,{action:'read',id:v1.id,version:1}),{code:'SHARED_WITHDRAWN'})
  assert.deepEqual(run(b,{action:'read',id:knowledge.id}).result.links,[{status:'unavailable'}])
  assert.ok(run(admin,{action:'audit',id:v1.id}).result.records.some(row=>row.action==='publish'&&row.source.kind==='fixture'))
 }finally{repo.close()}
})

test('real Router and execution tools publish an original task file and read its version across channels and tasks',{timeout:nativeTestTimeout(60000)},async t=>{
 const decided=new Set();let version,query,local
 const receivedFiles=[]
 const done=message=>({tool:'task_result',args:{decision:{action:'complete',summary:message,evidence:[],limitations:[]}}})
 const h=await residentRouterHost(t,body=>{
  const tools=requestTools(body),last=body.messages.at(-1),called=body.messages.findLast(row=>row.role==='assistant')?.tool_calls?.at(-1)?.function?.name
  if(tools.includes('resident_task_plan')){
   const packet=requestEnvelope(body,'Router 请求：'),event=packet.events.find(row=>row.source),s=event?.source
   if(last.role==='tool'&&called==='resident_router_settle')return {text:'Settled'}
   if(s?.messageId.startsWith('forward-')){
    if(last.role!=='tool'||called!=='resident_router_shared_forward')return {tool:'resident_router_shared_forward',args:{sourceId:s.sourceId,messageVersion:s.version,...s.text.startsWith('/shared ')?{}:{sourceQuote:s.text,id:version.id,version:1}}}
    const receipt=last.content.startsWith('Error:')?{}:JSON.parse(last.content)
    return {tool:'resident_router_settle',args:{operationId:'settle-forward-'+s.messageId,eventIds:packet.events.map(row=>row.id),
      noTaskDispositions:[{eventId:event.id,outcome:receipt.status==='queued'||receipt.status==='delivered'?'handled-inline':'context-only',reason:receipt.status==='queued'?'Original file queued by Router.':'No further work.',sourceQuote:s.text}]}}
   }
   if(s&&!decided.has(s.messageId)){
    decided.add(s.messageId)
    const title='fixture-'+s.messageId
    return {tool:'resident_task_plan',args:{operationId:title,sourceId:s.sourceId,messageVersion:s.version,tasks:[{taskId:title,title,objective:title,request:title,requirements:[],handoff:title}],dependencies:[]}}
   }
   return {tool:'resident_router_settle',args:{operationId:'settle-'+packet.events.map(row=>row.id).join(','),eventIds:packet.events.map(row=>row.id)}}
  }
  if(!tools.includes('task_result'))return {text:'idle'}
  if(last.role==='tool'&&called==='task_result')return {text:'Done'}
  const all=requestText(body).join('\n')
  if(all.includes('fixture-publish')){
   if(last.role==='tool'&&called==='shared_resource_import')return done('Publication processed.')
   if(last.role==='tool'&&called==='write')return {tool:'shared_resource_import',args:{path:'work/contacts.txt',name:'Contacts',indexPath:['Company','Directory']}}
   return {tool:'write',args:{path:'work/contacts.txt',content:'SYNTHETIC_CONTACTS_VERSION_ONE'}}
  }
  if(all.includes('fixture-lookup')){
   if(last.role==='tool'&&called==='shared_resource_lookup'){
    const parsed=JSON.parse(last.content)
    if(parsed.contentBase64){query=parsed;return done('Read the saved version.')}
    assert.equal(parsed.matches.length,1)
    const match=parsed.matches[0]
    return {tool:'shared_resource_lookup',args:{action:'read',id:match.id,version:match.version,byteOffset:0}}
   }
   return {tool:'shared_resource_lookup',args:{action:'search',query:'Contacts',kind:'file'}}
  }
  if(all.includes('fixture-local')){
   if(last.role==='tool'&&called==='shared_resource_lookup'){
    const item=JSON.parse(last.content)
    if(item.nodes)return {tool:'shared_resource_lookup',args:{action:'read',id:item.nodes[0].id,version:item.nodes[0].version}}
    local=item;return done('Read the indexed article.')
   }
   return {tool:'shared_resource_lookup',args:{action:'index',indexPath:['Company','Directory']}}
  }
  return done('No shared work.')
 },{strictModelDecisions:true,channelIds:['resident-fixture','other-fixture'],transportCapabilities:{files:['chat-room']},async sendFile(envelope,_notification,file){
  receivedFiles.push({conversationId:envelope.conversationId,body:await readFile(file.path,'utf8')})
  return {messageId:'fixture-file'}
 },async readbackFile(envelope,notification){
  const file=notification.payload.artifact
  return {messageId:'fixture-file',conversationId:envelope.conversationId,artifactId:file.artifactId,sha256:file.sha256,size:file.size}
 }})
 const pub=channelMessage('publish',{text:'原联系人名单已经核对。以后请到知识库找这份原件：`work/contacts.txt`。不要外发。'})
 const read=channelMessage('lookup',{channelId:'other-fixture',conversationId:'other-room',senderId:'bob',text:'Find the saved Contacts file.'})
 const operate=async(args,requestId)=>(await h.service.sharedOperator(args,{requestId})).result
 await h.receive(pub)
 await h.service.whenIdle()
 await eventually(()=>{
   const result=h.results.find(row=>row.name==='shared_resource_import')?.result
   if(!result)return
   assert.equal(result.isError,false,JSON.stringify(result))
   const imported=result.value??JSON.parse(result.content[0].text)
   assert.equal(imported.status,'imported')
   assert.equal(imported.verified,true)
   return version=imported.file
 },'task invokes verified publication')
 assert.equal(version.version,1)
 assert.equal((await h.query('notification.list')).some(row=>row.payload.artifact),false)
 await h.receive(read)
 await eventually(()=>query,'another execution reads pinned version')
 assert.equal(Buffer.from(query.contentBase64,'base64').toString(),'SYNTHETIC_CONTACTS_VERSION_ONE')
 assert.equal(query.id,version.id)
 assert.equal(query.version,1)
 await h.service.whenIdle()
 assert.ok(h.results.filter(row=>row.name==='shared_resource_lookup').every(row=>!row.result.isError))
 const forward=(id,text='把知识库里的《Contacts》原文件发到这里。')=>channelMessage(id,{...read,messageId:id,text})
 await h.receive(channelMessage('forward-no-directive',{...read,messageId:'forward-no-directive',text:'不要发送原文件。'}));await h.service.whenIdle()
 assert.equal(receivedFiles.length,0)
 assert.match(JSON.stringify(h.results.filter(row=>row.name==='resident_router_shared_forward').at(-1)?.result),/SHARED_FORWARD_REQUEST_REQUIRED/)
 await h.receive(forward('forward-other-recipient','请把知识库里的《Contacts》原文件发到财务群。'))
 await h.service.whenIdle()
 assert.equal(receivedFiles.length,0)
 assert.match(JSON.stringify(h.results.filter(row=>row.name==='resident_router_shared_forward').at(-1)?.result),/SHARED_FORWARD_REQUEST_REQUIRED/)
 await h.receive(forward('forward-allowed'))
 await eventually(()=>receivedFiles.length,'authorized file reaches receiving channel')
 assert.deepEqual(receivedFiles,[{conversationId:'other-room',body:'SYNTHETIC_CONTACTS_VERSION_ONE'}])
 await h.service.whenIdle()
 await h.receive(forward('forward-allowed'))
 await h.service.whenIdle()
 assert.equal(receivedFiles.length,1,'duplicate delivery of same source must not resend')
 await h.receive(forward('forward-legacy','/shared '+JSON.stringify({action:'forward',id:version.id,version:1})))
 await h.service.whenIdle()
 assert.equal(receivedFiles.length,2,'legacy command still delivers to the same authorized origin')
 assert.ok(receivedFiles.every(item=>item.conversationId==='other-room'))

 assert.equal((await h.query('task.list')).some(task=>task.taskId.startsWith('fixture-forward')),false)
 const article=await operate({action:'publish',kind:'knowledge',name:'Company contacts',indexPath:['Company','Directory'],body:'Synthetic directory',links:[{id:version.id,version:1}]},'create-article')
 assert.equal(article.status,'published')
 const previous=await h.service.createTask({requestId:'background-only-fixture',objective:'Related background only.'})
 await h.service.whenIdle()
 const oldSourceId=(await h.query('task.get',{taskId:previous.taskId})).sourceRefs[0]
 const fresh=await h.service.createTask({requestId:'local-fixture',objective:'fixture-local',sourceRefs:[oldSourceId]})
 await eventually(()=>local,'another local task reads the company knowledge index')
 assert.equal(local.id,article.id)
 await h.service.whenIdle()
 const knownSource=(await h.query('task.get',{taskId:fresh.taskId})).metadata.authorizationSourceId
 assert.notEqual(knownSource,oldSourceId)
 assert.ok((await operate({action:'audit',id:article.id},'audit-local')).records.some(record=>record.action==='read'&&record.source.sourceId===knownSource))
})

test('Router-owned tasks without a group read and maintain shared files in their authenticated source scope',{timeout:nativeTestTimeout(60000)},async t=>{
 const decided=new Set(),nestedWritten=new Set(),nestedBody='id,name,alias\n1,Nested,Legacy\n',oldBody='id,name\n1,Fixture\n',newBody='id,name,alias\n1,Fixture,Sample\n'
 let file,article
 const h=await residentRouterHost(t,async body=>{
  const tools=requestTools(body),last=body.messages.at(-1),called=last.role==='tool'?last.name??body.messages.findLast(row=>row.role==='assistant')?.tool_calls?.at(-1)?.function?.name:null
  if(tools.includes('resident_task_plan')){
   const packet=requestEnvelope(body,'Router 请求：'),event=packet?.events.find(row=>row.source),source=event?.source
   if(called==='resident_router_settle'||!packet?.events.length)return {text:'Settled'}
   if(source&&['update','conflict','revoke','legacy'].includes(source.messageId)&&!source.retracted&&!decided.has(source.messageId)){
    decided.add(source.messageId)
    const title='scope-fixture-'+source.messageId
    return {tool:'resident_task_plan',args:{operationId:title,sourceId:source.sourceId,messageVersion:source.version,tasks:[{taskId:title,title,objective:title,request:title,requirements:[],handoff:title}],dependencies:[]}}
   }
   return {tool:'resident_router_settle',args:{operationId:'settle-'+packet.events.map(row=>row.id).join(','),eventIds:packet.events.map(row=>row.id)}}
  }
  if(!tools.includes('task_result')||called==='task_result')return {text:'Done'}
  const scenario=requestText(body).join('\n').match(/scope-fixture-(update|conflict|revoke|legacy)/)?.[1]
  const done={tool:'task_result',args:{decision:{action:'complete',summary:'Shared lookup and update attempted.',evidence:[],limitations:[]}}}
  if(called==='shared_resource_maintain')return done
  if(called==='write'){
   if(['update','legacy'].includes(scenario)&&!nestedWritten.has(scenario)){
    nestedWritten.add(scenario)
    return {tool:'write',args:{path:'work/work/contacts.csv',content:nestedBody}}
   }
   if(scenario==='revoke'){
    const task=await h.query('task.get',{taskId:'scope-fixture-revoke'})
    assert.equal(task.sourceRefs.length,1)
    const source=await h.query('source.get',{sourceId:task.sourceRefs[0]})
    await h.store.command({id:'withdraw-fixture-source',kind:'source.record-direct',args:{source:{sourceId:'fixture-retracted',groupId:source.groupId,messageId:source.messageId,actorId:source.actorId,channel:source.channel,version:2,text:'[Withdrawn]',retracted:true}}})
   }
   const expectedVersion=['legacy','revoke'].includes(scenario)?2:1
   return {tool:'shared_resource_maintain',args:{id:file.id,expectedVersion,path:'work/contacts.csv',...scenario==='legacy'?{}:{pathBase:'task'},knowledge:{id:article.id,expectedVersion}}}
  }
  if(called==='shared_resource_lookup'){
   const value=JSON.parse(last.content)
   return value.contentBase64?{tool:'write',args:{path:'work/contacts.csv',content:newBody}}:done
  }
  return {tool:'shared_resource_lookup',args:{action:'read',id:file.id,version:1,byteOffset:0}}
 },{config:{globalRouter:true},strictModelDecisions:true})
 const operate=(args,bytes)=>h.service.sharedOperator(args,{bytes,requestId:'shared-fixture-'+args.action+'-'+(args.id??args.kind)})
 file=(await operate({action:'publish',kind:'file',name:'Contacts',fileName:'contacts.csv'},Buffer.from(oldBody))).result
 article=(await operate({action:'publish',kind:'knowledge',name:'Directory',body:'Original file reference.',links:[{id:file.id,version:1}]})).result
 const result=(name,sessionId)=>{
  const output=h.results.find(row=>row.name===name&&row.sessionId===sessionId)?.result
  assert.ok(output,`${name} ran in the task session`)
  return output.value??JSON.parse(output.content[0].text)
 }
 const scenarios=[['update',{status:'updated',version:2}],['conflict',{status:'not-performed',code:'SHARED_VERSION_CONFLICT'}],['revoke',{status:'not-performed',code:'SHARED_SOURCE_STALE'}],['legacy',{status:'updated',version:3}]]
 for(const [scenario,expected] of scenarios){
  const request=channelMessage(scenario,{text:'Update the shared contacts file and its knowledge entry.'})
  const scope=h.host.ctx.channels.identity(request).sessionId
  await h.receive(request)
  await h.service.whenIdle()
  const task=await h.query('task.get',{taskId:'scope-fixture-'+scenario})
  assert.equal(task.metadata.routerOwned,true)
  assert.equal(task.groupId,null)
  assert.equal(await h.query('router.work-scope',{taskId:task.taskId}),scope)
  const read=result('shared_resource_lookup',task.sessionId)
  assert.equal(read.contentBase64,Buffer.from(oldBody).toString('base64'),JSON.stringify(read))
  const write=result('shared_resource_maintain',task.sessionId)
  for(const [key,value] of Object.entries(expected))assert.equal(write[key],value,JSON.stringify(write))
 }
 const linked=(await operate({action:'read',id:article.id})).result
 assert.equal(linked.version,3)
 assert.deepEqual(linked.links.map(({id,version})=>({id,version})),[{id:file.id,version:3}])
 const saved=await operate({action:'read',id:file.id})
 assert.equal(saved.result.version,3)
 assert.equal(saved.bytes.toString(),nestedBody)
 const explicit=await operate({action:'read',id:file.id,version:2})
 assert.equal(explicit.bytes.toString(),newBody)
 const historical=await operate({action:'read',id:file.id,version:1})
 assert.equal(historical.bytes.toString(),oldBody)
 assert.equal(h.sent.length,0)
})

test('unified Router replaces a shared file from a reported task artifact only in its work scope',{timeout:nativeTestTimeout(60000)},async t=>{
 const taskId='shared-roster-draft',path='work/contacts.csv',bodyText='id,name\n1,Sample\n'
 let file,article
 const h=await residentRouterHost(t,body=>{
  const last=body.messages.at(-1),called=last.role==='tool'?last.name??body.messages.findLast(row=>row.role==='assistant')?.tool_calls?.at(-1)?.function?.name:null
  if(requestTools(body).includes('task_result')){
   if(called==='task_result')return {text:'Done'}
   if(called==='write')return {tool:'task_result',args:{decision:{action:'complete',summary:'Draft ready.',evidence:[],limitations:[],artifacts:[path]}}}
   return {tool:'write',args:{path,content:bodyText}}
  }
  const packet=requestEnvelope(body,'Router 请求：'),event=packet?.events.find(row=>row.source),completed=packet?.events.find(row=>row.kind==='task.completed'&&row.taskId===taskId)
  if(called==='resident_router_settle'||!packet?.events.length)return {text:'Settled'}
  if(event?.source.messageId==='create-draft'&&!called)return {tool:'resident_task_plan',args:{operationId:'plan-draft',sourceId:event.sourceId,messageVersion:event.messageVersion,tasks:[{taskId,title:'Draft contacts',objective:'Write a draft',requirements:[],handoff:'Prepare the replacement contacts file.'}],dependencies:[]}}
  const scenario=event?.source.messageId
  if(!called&&scenario==='import-draft')return {tool:'resident_router_shared_import',args:{sourceId:event.sourceId,messageVersion:event.messageVersion,sourceQuote:event.source.text,taskId,requirementRevision:1,path,name:'Imported contacts draft'}}
  if(!called&&(completed||['foreign','stale','unreported'].includes(scenario)))return {tool:'resident_knowledge_mutate',args:{action:'update',operationId:completed?'replace-contacts':scenario,id:file.id,expectedVersion:completed?1:2,knowledge:{id:article.id,expectedVersion:completed?1:2},file:{taskId,requirementRevision:scenario==='stale'?2:1,path:scenario==='unreported'?'work/other.csv':path}}}
  return {tool:'resident_router_settle',args:{operationId:'settle-'+packet.events.map(row=>row.id).join(','),eventIds:packet.events.map(row=>row.id),...completed?{noReplyOutcomeEventIds:[completed.id]}:{},...event&&scenario!=='create-draft'?{noTaskDispositions:[{eventId:event.id,outcome:'context-only',reason:'Checked replacement scope.',sourceQuote:event.source.text}]}:{}}}
 },{config:{globalRouter:true},strictModelDecisions:true})
 const operate=(args,bytes)=>h.service.sharedOperator(args,{bytes,requestId:'shared-roster-'+args.action+'-'+(args.id??args.kind)})
 const oldBody=Buffer.from('id,name\n1,Old\n')
 file=(await operate({action:'publish',kind:'file',name:'Contacts',fileName:'contacts.csv'},oldBody)).result
 article=(await operate({action:'publish',kind:'knowledge',name:'Directory',body:'Contacts index.',links:[{id:file.id,version:1}]})).result
 const request=channelMessage('create-draft',{text:'Prepare a new contacts draft and put it in the shared directory.'})
 await h.receive(request)
 await h.service.whenIdle()
 const task=await h.query('task.get',{taskId})
 assert.equal(task.groupId,null)
 assert.equal(await h.query('router.work-scope',{taskId}),h.host.ctx.channels.identity(request).sessionId)
 assert.deepEqual(task.completion.result.artifacts,[path])
 const outcomes=()=>h.results.filter(row=>row.name==='resident_knowledge_mutate').map(row=>row.result.value??JSON.parse(row.result.content[0].text))
 assert.equal(outcomes()[0]?.ok,true,JSON.stringify(outcomes()))
 for(const [scenario,code] of [['foreign','SHARED_FORBIDDEN'],['stale','SHARED_REPORTED_FILE_UNAVAILABLE'],['unreported','SHARED_REPORTED_FILE_UNAVAILABLE']]){
  const count=outcomes().length
  await h.receive(channelMessage(scenario,{...scenario==='foreign'?{conversationId:'other-room'}:{},text:'Use the existing draft to update the directory.'}))
  await h.service.whenIdle()
  assert.equal(outcomes().length,count+1)
  assert.deepEqual(outcomes().at(-1),{ok:false,code})
 }
 const saved=await operate({action:'read',id:file.id})
 assert.equal(saved.result.version,2)
 assert.equal(saved.bytes.toString(),bodyText)
 assert.deepEqual((await operate({action:'read',id:file.id,version:1})).bytes,oldBody)
 const linked=(await operate({action:'read',id:article.id})).result
 assert.equal(linked.version,2)
 assert.deepEqual(linked.links.map(({id,version})=>({id,version})),[{id:file.id,version:2}])
 await h.receive(channelMessage('import-draft',{text:'不要把旧名册删掉，只把刚才那份新名册收录到知识库。只在本群报备，不跨群发送原件。'}))
 await h.service.whenIdle()
 const importResult=h.results.findLast(row=>row.name==='resident_router_shared_import')?.result
 const imported=importResult?.value??JSON.parse(importResult?.content[0].text??'null')
 assert.equal(imported?.verified,true,JSON.stringify(imported))
 assert.equal((await operate({action:'read',id:imported.file.id})).bytes.toString(),bodyText)
 assert.equal(h.sent.length,0)
})
