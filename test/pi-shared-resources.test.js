import test from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {mkdir,mkdtemp,readFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {createServer} from 'node:http'
import {openSharedResources,sharedImportRequested,sharedForwardRequested,sharedKnowledgePublicationRequested} from '../src/shared-resources/store.js'
import {createSharedOperatorAuth,createSharedOperatorHttp,readSharedOperatorToken,SHARED_OPERATOR_ROUTE,SHARED_UPLOAD_METADATA} from '../src/shared-resources/operator.js'
import {residentRouterHost,channelMessage,requestEnvelope,requestTools} from './fixtures/resident-router-host.js'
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

test('Router uses native memory and no longer exposes legacy knowledge tools',{timeout:nativeTestTimeout(35000)},async t=>{
 let names
 const h=await residentRouterHost(t,body=>{
  const tools=requestTools(body)
  if(!tools.includes('resident_router_settle'))return {text:'Idle'}
  names=tools
  const packet=requestEnvelope(body,'Router 请求：'),event=packet.events.find(row=>row.source)
  if(!event)return {text:'Idle'}
  if(body.messages.at(-1)?.role==='tool')return {text:'Settled'}
  return {tool:'resident_router_settle',args:{operationId:'retire-fixture-settle',eventIds:[event.id],
   noTaskDispositions:[{eventId:event.id,outcome:'context-only',reason:'No work assigned.',sourceQuote:event.source.text}]}}
 },{strictModelDecisions:true,config:{globalRouter:true}})
 await h.receive(channelMessage('knowledge-retirement',{text:'Just a note, no action needed.'}))
 await h.service.whenIdle()
 assert.equal(h.service.sharedOperator,undefined)
 assert.ok(names?.includes('read'))
 assert.ok(!names.some(name=>/^(resident_knowledge_|resident_router_shared_|shared_resource_)/.test(name)))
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
