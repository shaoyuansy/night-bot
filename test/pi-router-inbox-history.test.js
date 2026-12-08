import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {residentRouterHost,channelMessage,requestEnvelope,requestText,requestTools,eventually} from './fixtures/resident-router-host.js'
import {nativeTestTimeout} from './fixtures/native-lifecycle.js'

const call=(tool,args)=>({tool,args})
const lastTool=body=>body.messages.at(-1)?.role==='tool'?body.messages.findLast(row=>row.role==='assistant')?.tool_calls?.at(-1)?.function?.name:undefined
const settle=(batch,extra)=>call('resident_router_settle',{eventIds:batch.events.map(e=>e.id),operationId:'settle:'+batch.events.map(e=>e.id).join(','),noTaskDispositions:batch.events.filter(e=>e.source).map(e=>({eventId:e.id,outcome:'context-only',sourceQuote:e.source.text,reason:'Synthetic fixture observation'})),...extra})

test('Router distinguishes a cross-group receipt from body access and resolves names within the account', {timeout:nativeTestTimeout(65000)},async t=>{
 const text='发布清单：PROJ-41、PROJ-42（内部备注 PRIVATE_RELEASE_MARKER）。'
 const at='2026-12-01T08:00:00+08:00', filters={conversation:'发布群',author:'李甲',after:'2026-12-01T00:00:00+08:00',before:'2026-12-02T00:00:00+08:00'}
 const statusPages=[]
 let first, second, workRuns=0, knownRef, positive=false, foreign=false, groupReceipt=false, noTombstoneMatch=false, unavailable=false, retracted=false, missing=false, ambiguity=false, broad=false, contextOnly=false, broadRows=[], linked
 const h=await residentRouterHost(t,async body=>{
  const tools=requestTools(body),last=lastTool(body)
  if(tools.includes('task_result')){
   if(last==='task_result')return {text:'已登记'}
   workRuns++
   return call('task_result',{decision:{action:'complete',summary:'PROJ-41 已验证；PROJ-42 仍待验收。',evidence:[],limitations:[]}})
  }
  const batch=requestEnvelope(body,'Router 请求：')
  if(!batch||last==='resident_router_settle')return {text:'已处理'}
  const row=batch.events.find(e=>e.source)
  if(!row)return settle(batch)
  const source=row.source, id=source.messageId
  if(id==='checklist'){
   if(last==='resident_task_plan')return settle(batch)
   first=source
   return call('resident_task_plan',{operationId:'create',sourceId:source.sourceId,messageVersion:source.version,tasks:[
    {taskId:'release-review',title:'核对发布',objective:'核对 PROJ-41 和 PROJ-42 的进展',requirements:['逐项核对'],handoff:'核对 PROJ-41 和 PROJ-42。'}, {taskId:'second-release-review',title:'核对第二项',objective:'验证第二项进展',requirements:[],handoff:'核对 PROJ-42。'}],dependencies:[]})
  }
  if(!['question','status-second','foreign','foreign-org','group-b','group-no-grant','withdrawn','withdrawn-keyword','missing','ambiguous','unavailable','search-broad','context-has-list'].includes(id))return settle(batch)
  const asks={requestSourceId:source.sourceId,requestMessageVersion:source.version}
  if(!last){
   assert.ok(tools.includes('resident_inbox_query'),JSON.stringify({id,tools}))
   assert.ok(requestText(body).some(value=>value.includes('「已完成」「已中断」是执行轮次的事实，不是任务状态')))
   assert.ok(requestText(body).some(value=>value.includes('权限变化、补文件或让重新查看同一交付物，是原任务的进展')))
   assert.ok(requestText(body).some(value=>value.includes('有就直接用，不重新搜')))
   assert.ok(requestText(body).some(value=>value.includes('本会话找不到就用已获准的 resident_inbox_query')))
   assert.ok(requestText(body).some(value=>value.includes('明确点名别人负责的下一步，不当成 Bot 获得执行授权')))
   assert.ok(requestText(body).some(value=>value.includes('产品反馈的用户使用问题修复后，用户场景复验由已明确的产品负责人接续')))
   assert.ok(requestText(body).some(value=>value.includes('撤掉 Bot 代做计划，不标记复验通过')))
   if(id==='context-has-list'){
    assert.match(source.text,/PROJ-41.*PROJ-42/u)
    contextOnly=true
    return settle(batch)
   }
   if(id==='status-second'){
    assert.ok(requestText(body).some(value=>value.includes('必须先查再追问')))
    assert.ok(requestText(body).some(value=>value.includes('本会话索引为空不是结束条件')))
    assert.ok(requestText(body).some(value=>value.includes('不把别处的记录带给无权受众')))
    return call('resident_task_lookup_context',{kind:'search',keywords:['发布']})
   }
   if(id==='search-broad')return call('resident_inbox_query',{...asks,author:'李甲',keyword:'发布清单',limit:1})
   return call('resident_inbox_query',{...asks,...filters,...id.startsWith('foreign')?{keyword:'PRIVATE_RELEASE_MARKER'}:{},
    ...id==='withdrawn-keyword'?{keyword:'unrelated-keyword'}:{},
    ...id==='missing'?{after:'2026-12-02T00:00:00+08:00',before:'2026-12-03T00:00:00+08:00'}:{},
    ...id==='unavailable'?{sourceId:knownRef.sourceId,messageVersion:knownRef.messageVersion}:{} })
  }
  if(last==='resident_task_lookup_context'&&id==='status-second'){
   assert.deepEqual(JSON.parse(body.messages.at(-1).content).tasks,[])
   return call('resident_inbox_query',{...asks,author:'李甲',keyword:'发布清单',limit:3})
  }
  if(last==='resident_router_reply'&&id==='status-second')return settle(batch)
  if(last==='resident_router_reply'&&id==='group-b'){groupReceipt=true;return settle(batch)}
  if(last==='resident_inbox_query'){
   assert.ok(body.messages.at(-1).content.startsWith('{'),body.messages.at(-1).content)
   const result=JSON.parse(body.messages.at(-1).content)
   if(id==='status-second'){
    const origin=result.source??result.sources?.find(item=>item.taskIds?.includes('second-release-review'))
    if(!origin&&result.nextCursor!=null)return call('resident_inbox_query',{...asks,author:'李甲',keyword:'发布清单',limit:3,cursor:result.nextCursor})
    if(origin&&!result.source)return call('resident_inbox_query',{...asks,conversation:origin.conversation.scopeId,sourceId:origin.sourceId,messageVersion:origin.messageVersion})
    assert.ok(origin && origin.bodyAvailable!==false,JSON.stringify(result))
    assert.match(origin.text,/PROJ-41、PROJ-42/u)
    return call('resident_inbox_link_task',{operationId:'status-second-ref',sourceId:source.sourceId,messageVersion:source.version,
     originalSourceId:origin.sourceId,originalMessageVersion:origin.messageVersion,taskId:'second-release-review',relation:'reference'})
   }
   if(id.startsWith('foreign')){
    assert.equal(result.status,id==='foreign-org'?'conversation-not-found':'not-found')
    assert.deepEqual(result.sources??[],[])
    assert.ok(!JSON.stringify(result).includes('PRIVATE_RELEASE_MARKER'));foreign=true;return settle(batch)
   }
   if(id==='group-b'||id==='group-no-grant'){
    assert.equal(result.status,'found')
    assert.ok(!JSON.stringify(result).includes('PRIVATE_RELEASE_MARKER'))
    const receipt=result.source??result.sources[0]
    assert.deepEqual(receipt,{sourceId:first.sourceId,messageVersion:first.version,senderName:'李甲',timestamp:new Date(at).toISOString(),bodyAvailable:false})
    if(!result.source)return call('resident_inbox_query',{...asks,...filters,sourceId:receipt.sourceId,messageVersion:receipt.messageVersion,limit:1})
    if(id==='group-no-grant'){assert.equal(result.shareableProgress,undefined);return settle(batch)}
    statusPages.push(...result.shareableProgress.map(({taskId,status})=>({taskId,status})))
    if(result.nextProgressCursor)return call('resident_inbox_query',{...asks,...filters,sourceId:receipt.sourceId,messageVersion:receipt.messageVersion,limit:1,progressCursor:result.nextProgressCursor})
    assert.deepEqual(statusPages,[
     {taskId:'release-review',status:'completed'},{taskId:'second-release-review',status:'completed'}])
    return call('resident_router_reply',{operationId:'reply-group-b',sourceId:source.sourceId,messageVersion:source.version,text:'PROJ-41、PROJ-42 的核查均已完成。'})
   }
   if(id==='withdrawn-keyword'){assert.equal(result.status,'not-found');assert.equal(result.withdrawn,undefined);noTombstoneMatch=true;return settle(batch)}
   if(id==='withdrawn'){assert.equal(result.status,'retracted');assert.equal(result.sources.length,0);retracted=true;return settle(batch)}
   if(id==='missing'){assert.equal(result.status,'not-found');missing=true;return settle(batch)}
   if(id==='search-broad'){
    assert.equal(result.status,'found')
    assert.equal(result.sources.length,1)
    broadRows.push(result.sources[0].conversation.conversationName)
    if(result.nextCursor!==null)return call('resident_inbox_query',{...asks,author:'李甲',keyword:'发布清单',limit:1,cursor:result.nextCursor})
    assert.deepEqual(broadRows,['另一个群','发布群'])
    broad=true;return settle(batch)
   }
   if(id==='ambiguous'){assert.equal(result.status,'ambiguous-conversation');assert.equal(result.conversations.length,2);assert.ok(!JSON.stringify(result).includes('org-b-namesake'));ambiguity=true;return settle(batch)}
   if(id==='unavailable'){assert.equal(result.status,'unavailable');assert.ok(!requestText(body).some(value=>value.includes('PRIVATE_RELEASE_MARKER')));unavailable=true;return settle(batch)}
   assert.equal(result.status,'found')
   if(result.sources){
    assert.equal(result.sources.length,1)
    knownRef=result.sources[0]
    assert.equal(knownRef.text,text)
    assert.deepEqual(knownRef.taskIds,['release-review','second-release-review'])
    return call('resident_inbox_query',{...asks,...filters,sourceId:knownRef.sourceId,messageVersion:knownRef.messageVersion})
   }
   assert.equal(result.source.text,text)
   second=source
   return call('resident_inbox_link_task',{operationId:'link',sourceId:source.sourceId,messageVersion:source.version,
    originalSourceId:result.source.sourceId,originalMessageVersion:result.source.messageVersion,taskId:'release-review',relation:'reference'})
  }
  if(last==='resident_inbox_link_task'){
   const receipt=JSON.parse(body.messages.at(-1).content)
   assert.equal(receipt.status,'linked')
   if(id==='status-second'){
    assert.equal(receipt.taskId,'second-release-review')
    assert.match(receipt.summary,/PROJ-42 仍待验收/u)
    return call('resident_router_reply',{operationId:'status-second-answer',sourceId:source.sourceId,messageVersion:source.version,text:'还没通过。发布清单第二项 PROJ-42 仍待验收。'})
   }
   if(!linked){
    linked=receipt
    return call('resident_inbox_link_task',{operationId:'link-second',sourceId:source.sourceId,messageVersion:source.version,
     originalSourceId:knownRef.sourceId,originalMessageVersion:knownRef.messageVersion,taskId:'second-release-review',relation:'reference'})
   }
   assert.equal(receipt.taskId,'second-release-review')
   return call('resident_router_reply',{operationId:'release-progress',sourceId:source.sourceId,messageVersion:source.version,text:linked.summary})
  }
  if(last==='resident_router_reply'){positive=true;return settle(batch)}
  throw Error('Unexpected tool '+last)
 },{config:{globalRouter:true},channelIds:['resident-fixture','other-channel','separate-org'],channelAccountKey:id=>id==='separate-org'?'organization-B':'organization-A',strictModelDecisions:true})
 const send=async(id,extras)=>{await h.receive(channelMessage(id,extras));await h.service.whenIdle()}
 const a={conversationId:'release-a',conversationName:'发布群',senderName:'李甲',sentAt:at}
 const b={type:'chat',channelId:'other-channel',conversationId:'direct-b',senderName:'李甲',sentAt:at}
 await send('checklist',{...a,text})
 await send('foreign',{conversationId:'unrelated-group',conversationName:'会话B',senderId:'bob',sentAt:at,text:'查发布群李甲12月1日收到的清单'})
 await send('foreign-org',{...b,channelId:'separate-org',text:'查发布群李甲12月1日收到的清单'})
 await send('foreign-namesake',{...a,channelId:'separate-org',conversationId:'org-b-namesake',text:'其他账号的同名群'})
 // A previously consented audience has independent, version-bound
 // permission to see the two task statuses, not the original checklist.
 const bGroup={conversationId:'unrelated-group',conversationName:'会话B',senderId:'bob'}
 await send('group-no-grant',{...bGroup,text:'查发布群李甲12月1日收到的清单'})
 const watch=await h.receive(channelMessage('authorized-watch',{...bGroup,text:'跟进公开项 PROJ-41 和 PROJ-42 的核查状态'}))
 await h.service.whenIdle()
 const accepted=await h.query('source.get',{sourceId:watch.sourceId})
 const db=new DatabaseSync(h.store.info.dbPath)
 try{
  for(const taskId of ['release-review','second-release-review']){
   const task=await h.query('task.get',{taskId})
   const grant={id:'fixture-audience:'+taskId,taskId,conversationId:accepted.groupId,sourceId:accepted.sourceId,messageVersion:accepted.version,
    actorId:accepted.actorId,requirementRevision:task.requirementRevision,contextRevision:task.contextRevision??0}
   db.prepare('INSERT INTO dynamic_reuse_audiences(id,body) VALUES (?,?)').run(grant.id,JSON.stringify(grant))
  }
 }finally{db.close()}
 await send('group-b',{conversationId:'unrelated-group',conversationName:'会话B',senderId:'bob',sentAt:at,text:'查发布群李甲12月1日收到的清单'})
 await send('question',{...b,text:'查发布群李甲12月1日收到的清单上各项的进展'})
 await send('missing',{...b,text:'查发布群李甲12月2日的清单'})
 assert.equal(workRuns,2)
 assert.equal(h.sent[0].conversationId,'unrelated-group')
 assert.equal(h.sent[0].text,'PROJ-41、PROJ-42 的核查均已完成。')
 await send('broad-list',{...a,conversationId:'third-room',conversationName:'另一个群',text:'发布清单：PROJ-900。'})
 await send('search-broad',{...b,text:'帮我找李甲的发布清单'})
 await send('context-has-list',{...b,text:'这份发布清单是 PROJ-41、PROJ-42，只记下背景。'})
 assert.equal(positive,true)
 assert.equal(broad,true)
 assert.equal(contextOnly,true)
 assert.equal(foreign,true)
 assert.equal(groupReceipt,true)
 assert.equal(missing,true)
 assert.equal(h.sent.length,2)
 assert.equal(h.sent[1].text,'PROJ-41 已验证；PROJ-42 仍待验收。')
 assert.equal(h.sent[1].conversationId,'direct-b')
 assert.notEqual(first.sourceId,second.sourceId)
 const priorTask=await h.query('task.get',{taskId:'second-release-review'})
 await send('status-second',{...b,text:'发布清单的第二项，现在通过验收了吗？'})
 assert.equal(h.sent.at(-1).text,'还没通过。发布清单第二项 PROJ-42 仍待验收。')
 assert.equal(h.sent.at(-1).conversationId,'direct-b')
 assert.equal(workRuns,2)
 assert.deepEqual(await h.query('task.get',{taskId:'second-release-review'}),priorTask)
 await send('checklist',{...a,messageVersion:2,text:'消息已撤回',platformFlags:{retracted:true}})
 await send('unavailable',{...b,text:'按旧版再找原文'})
 await send('withdrawn',{...b,text:'查当前版本'})
 await send('withdrawn-keyword',{...b,text:'关键词不匹配已撤回消息'})
 assert.equal(noTombstoneMatch,true)
 assert.equal(unavailable,true)
 assert.equal(retracted,true)
 await send('other-list',{...a,conversationId:'namesake-group',text:'另一份清单'})
 await send('ambiguous',{...b,text:'再查发布群'})
 assert.equal(ambiguity,true)
 assert.equal(h.sent.length,3)
})

for(const mode of ['stopped','running','closed'])test('same-author supplement advances original Work: '+mode, {timeout:nativeTestTimeout(65000)},async t=>{
 const live=mode==='running',closed=mode==='closed'
 const entered=Promise.withResolvers(),release=Promise.withResolvers();t.after(()=>release.resolve())
 let rounds=0, sessionId, origin, linked, firstLease
 const h=await residentRouterHost(t,async body=>{
  const names=requestTools(body),last=lastTool(body)
  if(names.includes('task_result')){
   if(last==='task_result')return {text:'已登记'}
   const input=requestText(body).map(text=>{try{return JSON.parse(text)}catch{return null}}).findLast(x=>x?.task?.taskId)
   assert.equal(input.task.taskId,'work-a')
   sessionId??=input.task.sessionId
   assert.equal(input.task.sessionId,sessionId)
   rounds++
   if(rounds===1){
    if(!live)return call('task_result',{decision:{action:'wait',summary:'缺验收记录',evidence:[],limitations:[]}})
    entered.resolve();await release.promise
    return call('read',{path:'work/synthetic-fixture.txt'})
   }
   assert.ok(requestText(body).some(text=>text.includes('核对记录 R-7')))
   return call('task_result',{decision:{action:'complete',summary:'已经核对 R-7',evidence:[],limitations:[]}})
  }
  const batch=requestEnvelope(body,'Router 请求：')
  if(!batch||last==='resident_router_settle')return {text:'已处理'}
  const event=batch.events.find(e=>e.source),s=event?.source
  if(!s)return settle(batch,{noReplyOutcomeEventIds:batch.events.filter(e=>e.trackOutcome).map(e=>e.id)})
  if(s.messageId==='start'){
   origin=s
   if(last==='resident_task_plan')return settle(batch)
   return call('resident_task_plan',{operationId:'start',sourceId:s.sourceId,messageVersion:s.version,tasks:[
    {taskId:'work-a',title:'核对验收记录',objective:'核对验收记录',requirements:['验证收到的记录'],handoff:'核对已验证的验收记录。'}],dependencies:[]})
  }
  if(last==='resident_inbox_link_task'){assert.ok(body.messages.at(-1).content.startsWith('{'),body.messages.at(-1).content);linked=JSON.parse(body.messages.at(-1).content);return settle(batch)}
  const task=await h.query('task.get',{taskId:'work-a'})
  assert.equal(task.drained,!live)
  return call('resident_inbox_link_task',{operationId:'new-record',sourceId:s.sourceId,messageVersion:s.version,
   originalSourceId:origin.sourceId,originalMessageVersion:origin.version,taskId:'work-a',relation:closed||task.status==='completed'?'reopen':'supplement',handoff:'核对记录 R-7。',
   expectedRequirementRevision:task.requirementRevision,expectedControlRevision:task.controlRevision,expectedContextRevision:task.contextRevision??0})
 },{config:{globalRouter:true},channelAccountKey:()=> 'test-account',strictModelDecisions:true})
 await h.receive(channelMessage('start',{conversationId:'room-a',conversationName:'发布群'}))
 if(live)await entered.promise
 else await h.service.whenIdle()
 firstLease=(await h.query('task.get',{taskId:'work-a'})).leaseEpoch
 assert.equal(rounds,1)
 if(closed){
  const task=await h.query('task.get',{taskId:'work-a'})
  const conversationId=await h.query('router.work-scope',{taskId:'work-a'})
  const db=new DatabaseSync(h.store.info.dbPath)
  try{
   db.prepare(`UPDATE dynamic_tasks SET body=json_set(body,'$.status','closed','$.control','cancelled',
     '$.closeKind','not-pursuing','$.closeReason','缺验收记录','$.controlRevision',?) WHERE id=?`)
     .run(task.controlRevision+1,'work-a')
  }finally{db.close()}
  assert.equal((await h.query('task.get',{taskId:'work-a'})).status,'closed')
  assert.ok(conversationId)
 }
 await h.receive(channelMessage('supplement',{type:'chat',conversationId:'direct-b',text:'发布群的任务继续，验收记录是 R-7。'}))
 if(live){
  await eventually(async()=> (await h.query('task.get',{taskId:'work-a'})).contextRevision===1,'supplement committed before live inference returns')
  await eventually(()=>linked,'Router received the durable supplement receipt')
  release.resolve()
 }
 await h.service.whenIdle()
 assert.ok(['reopened','supplemented'].includes(linked.status))
 assert.equal(rounds,2)
 const task=await h.query('task.get',{taskId:'work-a'})
 assert.equal(task.status,'completed')
 assert.equal(task.sourceRefs.length,1,'the supplement does not become attachment or reply authority in the original group')
 assert.equal(task.metadata.routerHandoffs.length,2)
 if(live){assert.equal(task.leaseEpoch,firstLease);assert.equal(task.liveSupplements?.[0]?.state,'admitted')}
 assert.equal(h.sent.length,0)
})

test('unattributed legacy receipts recover only on exact authenticated replay',{timeout:nativeTestTimeout(25000)},async t=>{
 let account,checked=false,recovered=false,oldProcessed=0
 const h=await residentRouterHost(t,body=>{
  const batch=requestEnvelope(body,'Router 请求：'),last=lastTool(body),source=batch?.events.find(e=>e.source)?.source
  if(!source||last==='resident_router_settle')return {text:'Done'}
  if(source.messageId==='old-record')oldProcessed++
  if(['query','after-replay','after-switch'].includes(source.messageId)){
   if(last==='resident_inbox_query'){
    const result=JSON.parse(body.messages.at(-1).content)
    if(source.messageId!=='after-replay'){
     assert.equal(result.status,'unavailable')
     assert.deepEqual(result.sources,[])
     checked=true
    }else{
     assert.equal(result.status,'found')
     assert.equal(result.sources[0].text,'合成历史记录')
     recovered=true
    }
    return settle(batch)
   }
   return call('resident_inbox_query',{conversation:'来源组',author:'甲',requestSourceId:source.sourceId,requestMessageVersion:source.version})
  }
  return settle(batch)
 },{config:{globalRouter:true},channelAccountKey:()=>account,strictModelDecisions:true})
 const old=channelMessage('old-record',{conversationId:'old-room',conversationName:'来源组',senderName:'甲',text:'合成历史记录'})
 await h.receive(old)
 await h.service.whenIdle()
 account='current-account'
 await h.receive(channelMessage('query',{type:'chat',conversationId:'private-room',senderName:'甲',text:'核对来源组的原消息'}))
 await h.service.whenIdle()
 assert.equal(checked,true)
 assert.equal(recovered,false)
 await assert.rejects(h.receive({...old,text:'内容不匹配'}),{code:'CHANNEL_MESSAGE_ID_CONFLICT'})
 await h.receive(old)
 await h.service.whenIdle()
 await h.receive(channelMessage('after-replay',{type:'chat',conversationId:'private-room',senderName:'甲',text:'再核对来源组的原消息'}))
 await h.service.whenIdle()
 assert.equal(recovered,true)
 account='different-account'
 await h.receive(channelMessage('after-switch',{type:'chat',conversationId:'private-room',senderName:'甲',text:'新账号再核对来源组'}))
 await h.service.whenIdle()
 assert.equal(oldProcessed,1)
 assert.equal(h.sent.length,0)
})


test('inbox keyword finds a current readable original by its linked task title, not a foreign or archived one',async()=>{
 const {queryRouterInboxHistory,sourceHistorySchema}=await import('../src/channels/source-history.js')
 const db=new DatabaseSync(':memory:')
 try{
  for(const table of ['dynamic_sources','dynamic_source_links','dynamic_tasks','dynamic_reuse_audiences'])
   db.exec(`CREATE TABLE ${table}(id TEXT PRIMARY KEY,body TEXT NOT NULL)`)
  db.exec(sourceHistorySchema)
  const put=(table,id,body)=>db.prepare(`INSERT OR REPLACE INTO ${table}(id,body) VALUES (?,?)`).run(id,JSON.stringify(body))
  const source={sourceId:'original',groupId:'origin-group',messageId:'original',actorId:'alice',version:1,channel:'chat-room',inboxAccountKey:'account',routed:true,text:'都学习一下'}
  const task={title:'学习矩阵计算讲解',status:'completed',sourceRefs:['original']}
  put('dynamic_sources','original',source)
  put('dynamic_source_links','original-link',{conversationId:'origin-group',sourceId:'original',messageVersion:1,taskId:'matrix-original'})
  put('dynamic_tasks','matrix-original',task)
  const find=(options={})=>queryRouterInboxHistory(db,{scopeId:'origin-group',actorId:'alice',accountKey:'account',keyword:'矩阵计算讲解',...options}).rows
  assert.deepEqual(find().map(row=>[row.sourceId,row.taskIds]),[['original',['matrix-original']]])
  assert.deepEqual(find({actorId:'bob',includeReceipts:true}),[])
  assert.deepEqual(find({accountKey:'another-bot'}),[])
  put('dynamic_tasks','matrix-original',{...task,archivedAt:'2026-12-08T04:00:00Z'})
  assert.deepEqual(find(),[])
  put('dynamic_tasks','matrix-original',task)
  put('dynamic_sources','original-v2',{...source,sourceId:'original-v2',version:2,retracted:true})
  assert.deepEqual(find(),[])
 }finally{db.close()}
})

test('shareable progress filters before paging, even after twenty private items',async()=>{
 const {queryRouterInboxHistory,sourceHistorySchema}=await import('../src/channels/source-history.js')
 const db=new DatabaseSync(':memory:')
 try{
  for(const table of ['dynamic_sources','dynamic_source_links','dynamic_tasks','dynamic_reuse_audiences']){
   db.exec(`CREATE TABLE ${table}(id TEXT PRIMARY KEY,body TEXT NOT NULL)`)
  }
  db.exec(sourceHistorySchema)
  const put=(table,id,body)=>db.prepare(`INSERT INTO ${table}(id,body) VALUES (?,?)`).run(id,JSON.stringify(body))
  const groupA='group-a',groupB='group-b',account='account-a'
  const original={sourceId:'list',groupId:groupA,messageId:'list',actorId:'alice',version:1,channel:'chat-room',inboxAccountKey:account,routed:true,text:'group A only'}
  put('dynamic_sources','list',original)
  put('dynamic_sources','watch',{groupId:groupB,messageId:'watch',actorId:'bob',version:1,channel:'chat-room',inboxAccountKey:account,routed:true})
  for(let number=0;number<42;number++){
   const taskId='item-'+String(number).padStart(2,'0')
   put('dynamic_source_links',taskId,{conversationId:groupA,sourceId:'list',messageVersion:1,taskId})
   put('dynamic_tasks',taskId,{status:'active',requirementRevision:1,contextRevision:0})
   if(number>=21)put('dynamic_reuse_audiences',taskId,{taskId,conversationId:groupB,sourceId:'watch',messageVersion:1,actorId:'bob',requirementRevision:1,contextRevision:0})
  }
  const args={scopeId:groupA,actorId:null,accountKey:account,requestConversationId:groupB,includeReceipts:true,sourceId:'list',messageVersion:1,limit:20}
  const page=queryRouterInboxHistory(db,args)
  assert.equal(page.bodyAvailable,false)
  assert.equal(page.source.text,undefined)
  assert.equal(page.shareableProgress.length,20)
  assert.equal(page.shareableProgress[0].taskId,'item-21')
  assert.equal(page.nextProgressCursor,'item-40')
  const next=queryRouterInboxHistory(db,{...args,progressCursor:page.nextProgressCursor})
  assert.deepEqual(next.shareableProgress.map(item=>item.taskId),['item-41'])
  assert.equal(next.nextProgressCursor,undefined)
  put('dynamic_sources','watch-edit',{groupId:groupB,messageId:'watch',actorId:'bob',version:2,channel:'chat-room',inboxAccountKey:account,routed:true})
  assert.deepEqual(queryRouterInboxHistory(db,{...args,progressCursor:page.nextProgressCursor}).shareableProgress,[])
 }finally{db.close()}
})

test('A single inbox filter stays in the request conversation instead of failing or widening scope', {timeout:nativeTestTimeout(35000)},async t=>{
 let matched=false
 const h=await residentRouterHost(t,body=>{
  const batch=requestEnvelope(body,'Router 请求：')
  if(!batch||lastTool(body)==='resident_router_settle')return {text:'Done'}
  const source=batch.events.find(e=>e.source)?.source
  if(source?.messageId!=='scope-search')return settle(batch)
  if(lastTool(body)==='resident_inbox_query'){
   const result=JSON.parse(body.messages.at(-1).content)
   assert.equal(result.status,'found')
   assert.deepEqual(result.sources.map(row=>row.messageId),['current-checklist'])
   assert.match(requestText(body).join('\n'),/参数错误不是零命中/)
   matched=true
   return settle(batch)
  }
  return call('resident_inbox_query',{requestSourceId:source.sourceId,requestMessageVersion:source.version,keyword:'背景清单'})
 },{config:{globalRouter:true},strictModelDecisions:true})
 for(const [id,conversationId,text] of [['current-checklist','current-room','背景清单：当前会话已知版本。'],['outside-checklist','other-room','背景清单：另一会话版本。'],['scope-search','current-room','只按关键词查一下原记录。']]){
  await h.receive(channelMessage(id,{conversationId,text}))
  await h.service.whenIdle()
 }
 assert.equal(matched,true)
 assert.equal(h.sent.length,0)
})
