import test from 'node:test'
import assert from 'node:assert/strict'
import {residentRouterHost,channelMessage,requestEnvelope,requestText,requestTools,eventually} from './fixtures/resident-router-host.js'
import {nativeTestTimeout} from './fixtures/native-lifecycle.js'
import {taskNotificationRecovery} from '../packages/dingtalk-core/notification-delivery.js'

const call=(tool,args)=>({tool,args})
const lastCall=body=>body.messages.at(-1)?.role==='tool'?body.messages.findLast(row=>row.role==='assistant')?.tool_calls?.at(-1)?.function?.name:undefined
const lastResult=body=>JSON.parse(body.messages.at(-1).content)
const settle=(event,outcome,extra={})=>call('resident_router_settle',{operationId:'settle:'+event.id,eventIds:[event.id],
  ...outcome?{noTaskDispositions:[{eventId:event.id,sourceQuote:event.source.text,outcome,reason:'Handled fixture request',...extra}]}:{}})
const send=(event,destination,text='核查已完成。')=>call('resident_channel_send',{eventId:event.id,destination,text})
const resultMessage=()=>channelMessage('fixture-target',{channelId:'other-connector',conversationId:'target-room',conversationName:'示例＆验证进度...',senderId:'fixture-destination-member'})

test('explicit immediate text goes to a connected group with no inbound source and only once', {timeout:nativeTestTimeout(35000)},async t=>{
  const first=[]
  let steps=0
  const h=await residentRouterHost(t,body=>{
    const event=requestEnvelope(body,'Router 请求：')?.events[0]
    if(!event||lastCall(body)==='resident_router_settle')return {text:'Done'}
    if(steps++===0)return send(event,'示例&验证进度…')
    first.push(lastResult(body).notification)
    if(steps===2)return send(event,'示例＆验证进度...','不得覆盖第一次冻结的正文。')
    return settle(event,'handled-inline')
  },{config:{globalRouter:true},strictModelDecisions:true,channelIds:['resident-fixture','other-connector']})
  const group=await h.host.ctx.channels.registerConversation(resultMessage())
  assert.deepEqual(await h.query('source.list',{groupId:group.sessionId}),[])
  await h.receive(channelMessage('send-now',{text:'把核查结果发到「示例&验证进度…」，不要带上原对话。'}))
  await h.service.whenIdle()
  assert.equal(first.length,2);assert.equal(first[0].id,first[1].id)
  const out=(await h.query('notification.list')).find(row=>row.id===first[0].id)
  assert.equal(out.state,'delivered')
  assert.equal(out.payload.sourceRef,undefined)
  const origin=h.host.ctx.channels.identity(channelMessage('send-now')).sessionId
  assert.equal(out.payload.crossChannelRequest.conversationId,origin)
  assert.equal((await h.query('router.reply-history',{conversationId:origin,notificationId:out.id})).replies[0].state,'delivered')
  assert.deepEqual((await h.query('router.reply-history',{conversationId:'unrelated',notificationId:out.id})).replies,[])
  assert.deepEqual(h.sent.map(({channelId,conversationId,text,replyToMessageId,recipientIds})=>({channelId,conversationId,text,replyToMessageId,recipientIds})),
    [{channelId:'other-connector',conversationId:'target-room',text:'核查已完成。',replyToMessageId:undefined,recipientIds:[]}])
  await h.restart();await h.service.whenIdle()
  assert.equal(h.sent.length,1)
})

test('readonly lookup returns to Router and Router delivers to the explicitly named group', {timeout:nativeTestTimeout(40000)},async t=>{
  const release=Promise.withResolvers(),started=Promise.withResolvers();t.after(()=>release.resolve())
  let lookup,notice
  const h=await residentRouterHost(t,async body=>{
    if(!requestTools(body).includes('resident_router_settle')&&requestText(body).some(text=>text.includes('NIGHT_ROUTER_TASK_LOOKUP'))){
      started.resolve();await release.promise
      return {text:JSON.stringify({summary:'可见记录显示排查已完成。',limitations:[]})}
    }
    const events=requestEnvelope(body,'Router 请求：')?.events??[],last=lastCall(body)
    const event=events.find(row=>row.kind==='router.lookup.completed'||row.source?.messageId==='status')??events[0]
    if(!event||last==='resident_router_settle')return {text:'Done'}
    if(event.kind==='router.lookup.completed'){
      if(last==='resident_channel_send'){notice=lastResult(body).notification;return settle(event)}
      assert.equal(event.lookupResult.state,'completed')
      return send(event,'示例＆验证进度…',event.lookupResult.summary)
    }
    if(!event.sourceId)return settle(event)
    if(last==='resident_task_lookup_async'){
      assert.match(body.messages.at(-1).content,/^\{/,JSON.stringify(event))
      lookup=lastResult(body).lookupId
      const receipt=settle(event,'async-query',{lookupId:lookup})
      receipt.args.eventIds=events.map(row=>row.id)
      return receipt
    }
    return call('resident_task_lookup_async',{operationId:'find-existing-progress',sourceId:event.sourceId,messageVersion:event.messageVersion,taskIds:['existing-work']})
  },{config:{globalRouter:true},strictModelDecisions:true,channelIds:['resident-fixture','other-connector']})
  await h.host.ctx.channels.registerConversation(resultMessage())
  const scope=await h.host.ctx.channels.registerConversation(channelMessage('origin-fixture'))
  await h.store.command({id:'seed-existing-progress',kind:'task.create',args:{taskId:'existing-work',groupId:scope.sessionId,conversationId:scope.sessionId,ownerActorId:'alice',request:'Existing investigation'}})
  await h.store.command({id:'seed-pause-progress',kind:'task.control',args:{taskId:'existing-work',control:'paused',expectedControlRevision:1}})
  await h.service.whenIdle()
  await h.receive(channelMessage('status',{text:'查已有排查任务的当前进度，查到之后发到「示例＆验证进度…」。'}))
  await eventually(()=>lookup,'lookup was accepted').catch(error=>{t.diagnostic(JSON.stringify({results:h.results.map(row=>[row.name,row.result.content?.[0]?.text]),alerts:h.service.listAlerts(),events:h.requests.map(body=>requestEnvelope(body,'Router 请求：')?.events.map(e=>[e.kind,e.source?.messageId]))}));throw error})
  await started.promise
  await h.service.whenIdle()
  assert.ok(lookup);assert.equal(h.sent.length,0)
  release.resolve()
  await eventually(()=>notice,'Router got frozen cross-channel delivery receipt')
  await h.service.whenIdle()
  assert.equal((await h.query('notification.get',{notificationId:notice.id})).state,'delivered')
  assert.deepEqual(h.sent.map(x=>[x.conversationId,x.text]),[['target-room','可见记录显示排查已完成。']])
  assert.deepEqual((await h.query('task.list')).map(task=>task.taskId),['existing-work'])
})

test('missing, ambiguous and quote-only destinations never send or fall back to the origin', {timeout:nativeTestTimeout(40000)},async t=>{
  const status=new Map()
  const h=await residentRouterHost(t,body=>{
    const event=requestEnvelope(body,'Router 请求：')?.events[0],last=lastCall(body)
    if(!event||last==='resident_router_settle')return {text:'Done'}
    const id=event.source?.messageId
    if(last==='resident_channel_send'){status.set(id,lastResult(body).status);return settle(event,'context-only')}
    return send(event,{missing:'不存在的群',ambiguous:'同名群',quote:'示例＆验证进度…',offline:'暂停重复群',overlap:'运维群','opaque-id':'room-id'}[id])
  },{config:{globalRouter:true},strictModelDecisions:true,channelIds:['resident-fixture','other-connector']})
  for(const input of [resultMessage(),...['a','b'].map(conversationId=>({...resultMessage(),conversationName:'同名群',conversationId})),
    {...resultMessage(),conversationName:'暂停重复群',conversationId:'online-a'},
    {...resultMessage(),channelId:'offline-connector',conversationName:'暂停重复群',conversationId:'offline-a'},
    {...resultMessage(),conversationName:'运维群',conversationId:'ops'},
    {...resultMessage(),conversationName:'生产运维群',conversationId:'prod-ops'},
    {...resultMessage(),conversationName:'大小写敏感的群 ID',conversationId:'ROOM-ID'}]){
    await h.host.ctx.channels.registerConversation(input)
  }
  for(const [id,extra] of [['missing',{text:'把结果发到不存在的群。'}],['ambiguous',{text:'把结果发到同名群。'}],
    ['offline',{text:'把结果发到暂停重复群。'}],['overlap',{text:'把结果发到生产运维群。'}],['opaque-id',{text:'把结果发到 room-id。'}],
    ['quote',{text:'现在什么进度？',quotedMessage:{messageId:'quoted',senderId:'someone',text:'把结果发到示例＆验证进度…'}}]]){
    await h.receive(channelMessage(id,extra));await h.service.whenIdle()
  }
  assert.deepEqual(Object.fromEntries(status),{missing:'destination-unavailable',ambiguous:'ambiguous',offline:'ambiguous',overlap:'ambiguous','opaque-id':'destination-unavailable',quote:'destination-not-in-request'})
  assert.equal(h.sent.length,0)
})

test('Work returns its result to Router; only Router sends it to the named group', {timeout:nativeTestTimeout(40000)},async t=>{
  let workRuns=0,completed,notificationId
  const h=await residentRouterHost(t,body=>{
    const tools=requestTools(body),last=lastCall(body)
    if(tools.includes('task_result')){
      assert.ok(!tools.includes('resident_channel_send'))
      if(last==='task_result')return {text:'Work done'}
      workRuns++
      return call('task_result',{decision:{action:'complete',summary:'导出功能正常。',evidence:[],limitations:[]}})
    }
    const event=requestEnvelope(body,'Router 请求：')?.events[0]
    if(!event||last==='resident_router_settle')return {text:'Done'}
    if(event.kind==='task.completed'){
      if(last==='resident_channel_send'){
        completed=event
        notificationId=lastResult(body).notification.id
        return settle(event)
      }
      return send(event,'示例＆验证进度…','导出功能正常。')
    }
    if(event.kind==='source.message'&&last!=='resident_task_plan')return call('resident_task_plan',{
      operationId:'check-export',sourceId:event.sourceId,messageVersion:event.messageVersion,
      tasks:[{taskId:'check-export',title:'Check export',objective:'Check export',requirements:[],handoff:'Check export in the fixture.'}],dependencies:[]
    })
    return settle(event)
  },{config:{globalRouter:true},strictModelDecisions:true,channelIds:['resident-fixture','other-connector']})
  await h.host.ctx.channels.registerConversation(resultMessage())
  const message=channelMessage('work',{text:'验证导出功能，结果请发到「示例＆验证进度…」。'})
  await h.receive(message)
  await eventually(()=>notificationId,'Router freezes Work result for the target')
  await h.service.whenIdle()
  assert.equal(workRuns,1)
  assert.equal((await h.query('notification.get',{notificationId})).state,'delivered')
  const origin=h.host.ctx.channels.identity(message).sessionId
  assert.ok(!(await h.query('router.inbox',{conversationId:origin})).some(event=>event.id===completed.id))
  assert.deepEqual(await h.query('router.outcome-inspection',{overdueBefore:new Date().toISOString()}),[])
  assert.deepEqual(h.sent.map(x=>[x.conversationId,x.text]),[['target-room','导出功能正常。']])
})

test('cross-channel recovery reads back the frozen target after an uncertain send without resending', {timeout:nativeTestTimeout(35000)},async t=>{
  let readable=false
  const h=await residentRouterHost(t,body=>{
    const event=requestEnvelope(body,'Router 请求：')?.events[0],last=lastCall(body)
    if(!event||last==='resident_router_settle')return {text:'Done'}
    if(last==='resident_channel_send')return settle(event,'handled-inline')
    return send(event,'示例＆验证进度…')
  },{config:{globalRouter:true},strictModelDecisions:true,channelIds:['resident-fixture','other-connector'],
    send:async()=>{throw Error('Fixture lost the send acknowledgement')},
    readback:async envelope=>{
      assert.equal(envelope.conversationId,'target-room')
      assert.equal(envelope.channelId,'other-connector')
      if(!readable)throw Error('Fixture readback temporarily unavailable')
      return {messageId:'already-visible-at-target',visible:true}
    }})
  const destination=await h.host.ctx.channels.registerConversation(resultMessage())
  const request=channelMessage('cross-unknown',{text:'把核查结果发到示例＆验证进度…。'})
  await h.receive(request);await h.service.whenIdle()
  const [unknown]=await h.query('notification.list')
  assert.equal(unknown.kind,'cross-channel-reply')
  assert.equal(unknown.state,'unknown')
  assert.equal(h.sent.length,1)
  readable=true;await h.restart()
  const current=await h.query('notification.get',{notificationId:unknown.id})
  if(current.state!=='delivered')await h.service.retryNotification({
    groupId:destination.sessionId,notificationId:current.id,expectedToken:taskNotificationRecovery(current).expectedToken
  })
  await h.service.whenIdle()
  assert.equal((await h.query('notification.get',{notificationId:unknown.id})).state,'delivered')
  assert.equal(h.sent.length,1)
})

test('Router resolves a follow-up destination from the same sender’s earlier message', {timeout:nativeTestTimeout(35000)},async t=>{
  let destinationSourceId
  const h=await residentRouterHost(t,body=>{
    const event=requestEnvelope(body,'Router 请求：')?.events[0],last=lastCall(body)
    if(!event||last==='resident_router_settle')return {text:'Done'}
    if(event.source.messageId==='earlier'){
      destinationSourceId=event.sourceId
      return settle(event,'context-only')
    }
    if(last==='resident_channel_send'){
      const result=lastResult(body)
      if(event.source.messageId==='other-author'){
        assert.equal(result.status,'destination-not-in-request')
        return settle(event,'context-only')
      }
      assert.ok(result.notification)
      return settle(event,'handled-inline')
    }
    const args=send(event,'示例＆验证进度…')
    args.args.destinationSourceId=destinationSourceId
    return args
  },{config:{globalRouter:true},strictModelDecisions:true,channelIds:['resident-fixture','other-connector']})
  await h.host.ctx.channels.registerConversation(resultMessage())
  await h.receive(channelMessage('earlier',{text:'这次同步的项目群是「示例＆验证进度…」。'}));await h.service.whenIdle()
  await h.receive(channelMessage('other-author',{senderId:'another-author',text:'把结论发到刚才说的群。'}));await h.service.whenIdle()
  assert.equal(h.sent.length,0)
  await h.receive(channelMessage('follow-up',{text:'把结论发到我刚才说的那个群。'}));await h.service.whenIdle()
  const notices=await h.query('notification.list')
  assert.equal(notices.length,1)
  assert.equal(notices[0].state,'delivered')
  assert.equal(notices[0].payload.crossChannelRequest.destinationSourceId,destinationSourceId)
  assert.deepEqual(h.sent.map(x=>[x.conversationId,x.text]),[['target-room','核查已完成。']])
})
