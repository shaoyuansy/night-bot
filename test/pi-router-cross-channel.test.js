import test from 'node:test'
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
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
    if(steps++===0){
      const prompt=requestText(body).join('\n')
      assert.match(prompt,/没有就继续处理或静默记录/)
      assert.match(prompt,/什么时间前做什么或回什么/)
      assert.match(prompt,/名称、版本或可访问链接/)
      return send(event,'示例&验证进度…')
    }
    first.push(lastResult(body).notification)
    if(steps===2)return send(event,'示例＆验证进度...','不得覆盖第一次冻结的正文。')
    return settle(event,'handled-inline')
  },{config:{globalRouter:true},strictModelDecisions:true,channelIds:['resident-fixture','other-connector']})
  const group=await h.host.ctx.channels.registerConversation(resultMessage())
  assert.deepEqual(await h.query('source.list',{groupId:group.sessionId}),[])
  await h.receive(channelMessage('send-now',{text:'不要再发之前提过的其他群，把核查结果发到我们刚约好的地方，不要带上原对话。'}))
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
    if(id==='quote')return settle(event,'context-only')
    return send(event,{missing:'不存在的群',ambiguous:'同名群',quote:'示例＆验证进度…',offline:'暂停重复群','opaque-id':'room-id'}[id])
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
    ['offline',{text:'把结果发到暂停重复群。'}],['opaque-id',{text:'把结果发到 room-id。'}],
    ['quote',{text:'现在什么进度？',quotedMessage:{messageId:'quoted',senderId:'someone',text:'把结果发到示例＆验证进度…'}}]]){
    await h.receive(channelMessage(id,extra));await h.service.whenIdle()
  }
  assert.deepEqual(Object.fromEntries(status),{missing:'destination-unavailable',ambiguous:'ambiguous',offline:'ambiguous','opaque-id':'destination-unavailable'})
  assert.equal(h.sent.length,0)
})

for(const transportState of ['ready','busy','disconnected','revised','crash-after-freeze'])test('Work result uses the authorized group outbox when transport is '+transportState, {timeout:nativeTestTimeout(40000)},async t=>{
  const frozen=Promise.withResolvers(),release=Promise.withResolvers();t.after(()=>release.resolve())
  let workRuns=0,completed,notificationId,available=transportState==='ready'
  const h=await residentRouterHost(t,body=>{
    const tools=requestTools(body),last=lastCall(body)
    const prompt=requestText(body).join('\n')
    if(prompt.includes('NIGHT_ROUTER_OUTCOME_REVIEW'))return {text:'{"met":["导出核对完成"],"gaps":[]}'}
    if(prompt.includes('NIGHT_ROUTER_OUTCOME_DECIDE'))return {text:'{"action":"reply","text":"仅供原会话：另有内部核查细节。"}'}
    if(tools.includes('task_result')){
      assert.ok(!tools.includes('resident_channel_send'))
      if(last==='task_result')return {text:'Work done'}
      workRuns++
      return call('task_result',{decision:{action:'complete',summary:'导出功能正常。',evidence:[],limitations:[]}})
    }
    const event=requestEnvelope(body,'Router 请求：')?.events[0]
    if(!event)return {text:'Done'}
    if(event.kind==='task.completed'){
      if(last==='resident_router_settle')return {text:'Done'}
      if(last==='resident_channel_send'){
        completed=event
        notificationId=lastResult(body).notification.id
        return settle(event)
      }
      return send(event,'示例＆验证进度…',workRuns>1?'已按新要求复核。':'导出功能正常。')
    }
    if(last==='resident_router_settle')return {text:'Done'}
    if(event.kind==='source.message'&&last!=='resident_task_plan')return call('resident_task_plan',{
      operationId:'check-export',sourceId:event.sourceId,messageVersion:event.messageVersion,
      tasks:[{taskId:'check-export',title:'Check export',objective:'Check export',requirements:[],handoff:'Check export in the fixture.'}],dependencies:[]
    })
    return settle(event)
  },{config:{globalRouter:true,asyncOutcomeAssessment:true},strictModelDecisions:true,wrapStore:transportState==='crash-after-freeze'?store=>({...store,async command(request){
    const receipt=await store.command(request)
    if(request.kind==='notification.prepare'&&request.args.kind==='cross-channel-reply'&&request.args.assessmentRef){
      frozen.resolve({ref:request.args.assessmentRef,id:receipt.result.notification.id})
      await release.promise
    }
    return receipt
  }}):undefined,canSend:notification=>notification.kind!=='cross-channel-reply'||available,channelIds:['resident-fixture','other-connector']})
  await h.host.ctx.channels.registerConversation(resultMessage())
  if(transportState==='disconnected')h.host.ctx.channels.transports.delete('other-connector')
  const message=channelMessage('work',{text:'验证导出功能，结果请发到「示例＆验证进度…」。'})
  await h.receive(message)
  if(transportState==='crash-after-freeze'){
    const {ref,id}=await frozen.promise
    const agent=h.host.ctx.agents.get('router-global-v1')
    const closing=h.close()
    try{await eventually(()=>agent.lifecycle.signal.aborted,'Router stopped before the settle tool')}
    finally{release.resolve();await closing}
    available=true;await h.restart();await h.service.whenIdle()
    const [result]=await h.query('router.batch-events',{conversationId:ref.conversationId,eventIds:[ref.eventId]})
    assert.equal((await h.query('notification.get',{notificationId:id})).state,'delivered')
    assert.equal(result.state,'consumed')
    assert.equal(result.outcomeDisposition.notificationId,id)
    assert.equal(workRuns,1)
    assert.deepEqual(h.sent.map(x=>[x.conversationId,x.text]),[['target-room','导出功能正常。']])
    return
  }
  await eventually(()=>notificationId,'Router freezes Work result for the target')
  await h.service.whenIdle()
  assert.equal(workRuns,1)
  if(transportState!=='ready'){
    assert.equal(h.sent.length,0)
    const [pending]=await h.query('notification.list')
    assert.equal(pending.id,notificationId);assert.equal(pending.state,'prepared')
    assert.equal(pending.sendAttemptCount??0,0)
    if(transportState==='revised'){
      const oldId=notificationId, oldTask=await h.query('task.get',{taskId:'check-export'})
      await h.store.command({id:'reopen-export-fixture',kind:'task.reopen',args:{
        taskId:oldTask.taskId,expectedRequirementRevision:oldTask.requirementRevision,expectedControlRevision:oldTask.controlRevision,
        objective:'Recheck corrected export scope',requirements:['New requirement']}})
      available=true
      await h.service.recover()
      await eventually(()=>notificationId!==oldId,'new task result uses a new notification ID')
      await h.service.whenIdle()
      const old=await h.query('notification.get',{notificationId:oldId})
      assert.equal(old.state,'superseded')
      assert.equal(old.reason,'stale_assessment')
      assert.equal(old.sendAttemptCount??0,0)
      assert.deepEqual(h.sent.map(x=>[x.conversationId,x.text]),[['target-room','已按新要求复核。']])
      return
    }
    available=true
    if(transportState==='disconnected')await h.restart()
    else await h.service.recover()
    await h.service.whenIdle()
  }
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
        assert.equal(result.status,'request-unavailable')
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

for(const variant of ['origin','renamed-group','directory','attachments','delayed-file','silent'])test('a reopened teammate invalidates an unsent reply across restart: '+variant, {timeout:nativeTestTimeout(45000)},async t=>{
  const delayed=variant==='delayed-file',directory=variant==='directory',cross=variant==='renamed-group'||directory,files=variant==='attachments'||delayed,silent=variant==='silent',filesSent=[]
  const releasePeer=Promise.withResolvers();t.after(()=>releasePeer.resolve())
  let available=false,peerRuns=0,finalRuns=0,original,reviews=0
  let h,replacementId
  h=await residentRouterHost(t,async body=>{
    const tools=requestTools(body),last=lastCall(body),prompt=requestText(body).join('\n')
    if(prompt.includes('NIGHT_ROUTER_OUTCOME_REVIEW')){
      const input=JSON.parse(body.messages.at(-1).content)
      const peer=input.team.members.find(member=>member.taskId==='verify-export')
      reviews++
      return {text:JSON.stringify(peer.status==='active'?{met:[],gaps:[{item:'复核尚在进行',nextStep:''}]}
        :{met:[peer.result.summary],gaps:[]})}
    }
    if(tools.includes('task_result')){
      if(last==='task_result')return {text:'Work done'}
      const peer=prompt.includes('Independent export verification.')
      if(peer){if(++peerRuns>1)await releasePeer.promise}
      else if(files&&last!=='write')return call('write',{path:'work/report.md',content:'Synthetic export audit.'})
      else finalRuns++
      return call('task_result',{decision:{action:'complete',summary:peer&&peerRuns>1?'复核后发现导出有问题。':'导出功能正常。',evidence:[],limitations:[],...files&&!peer?{artifacts:['work/report.md'],deliveryFiles:[{path:'work/report.md',caption:'导出报告'}]}:{}}})
    }
    const event=requestEnvelope(body,'Router 请求：')?.events[0]
    if(!event||last==='resident_router_settle')return {text:'Done'}
    if(event.kind==='source.message'&&last!=='resident_task_plan'){
      original=event
      return call('resident_task_plan',{operationId:'check-export-team',sourceId:event.sourceId,messageVersion:event.messageVersion,tasks:[
        {taskId:'verify-export',title:'Verify',objective:'Cross-check export',requirements:[],handoff:'Independent export verification.',workRole:'verification',reportsFinal:false},
        {taskId:'report-export',title:'Report',objective:'Summarize export result',requirements:[],handoff:'Summarize export result.',workRole:'general',reportsFinal:true}
      ],dependencies:[]})
    }
    if(last==='resident_task_outcome_review')return {text:'Review accepted'}
    if(event.kind==='task.completed'&&!event.suppressChannelOutcome&&!event.outcomeAssessment)return call('resident_task_outcome_review',{eventId:event.id})
    if(event.outcomeAssessment){
      if(['resident_router_reply','resident_channel_send'].includes(last)&&!String(body.messages.at(-1).content).includes('ROUTER_OUTCOME_ASSESSMENT_STALE'))return settle(event)
      if(event.replaceUnsentReply)replacementId=event.id
      if(silent&&event.replaceUnsentReply)return settle(event)
      if(event.replaceUnsentReply)assert.deepEqual(event.replaceUnsentReply,cross?{destinationName:'示例＆验证进度…',tool:'resident_channel_send'}:{tool:'resident_router_reply',...delayed?{textAlreadyDelivered:true}:{}})
      if(cross){
        const reply=send(event,'示例＆验证进度…',event.outcomeAssessment.review.met[0]??'复核后发现导出有问题。')
        if(directory&&!event.replaceUnsentReply)Object.assign(reply.args,{destinationType:'chat-room',destinationBy:'name'})
        return reply
      }
      const withFile=files&&!(delayed&&event.replaceUnsentReply)
      const task=withFile?await h.query('task.get',{taskId:event.taskId}):null
      return call('resident_router_reply',{operationId:'report-export',sourceId:original.sourceId,messageVersion:original.messageVersion,
        text:event.outcomeAssessment.review.met[0]??'复核后发现导出有问题。',...withFile?{completionEventId:event.taskEventId,taskDelivery:{
          taskId:event.taskId,requirementRevision:task.requirementRevision,artifactIds:task.completion.result.artifactFiles.map(file=>file.artifact.artifactId)
        }}:{outcomeEventId:event.taskEventId}})
    }
    return settle(event)
  },{config:{globalRouter:true,asyncOutcomeAssessment:true,maxConcurrentTasks:1},strictModelDecisions:true,
    canSend:row=>available||delayed&&!row.payload.artifact,...directory?{correctionTransport:{async resolveRecipient({by,target}){
      if(available)assert.deepEqual([by,target],['id','target-room'])
      return {accountId:'fixture-account',conversationId:'target-room'}
    }}}:{},...files?{transportCapabilities:{files:['chat-room']},async sendFile(envelope){
      filesSent.push(envelope);return {messageId:'synthetic-file'}
    },async readbackFile(){return {visible:true,messageId:'synthetic-file'}}}:{},channelIds:['resident-fixture','other-connector']})
  if(cross&&!directory)await h.host.ctx.channels.registerConversation(resultMessage())
  const message=channelMessage('work',{text:'验证导出功能，'+(cross?'结果发到「示例＆验证进度…」。':'结果回复到这里。')})
  await h.receive(message);await h.service.whenIdle()
  let old,oldFile
  await eventually(async()=>{
    const rows=await h.query('notification.list')
    old=rows.find(row=>!row.payload.artifact)
    oldFile=rows.find(row=>row.payload.artifact&&row.payload.deliveryId===old?.id)
    return old?.state===(delayed?'delivered':'prepared')&&(!files||oldFile?.state==='prepared')
  },'old attachment queued, with or without the parent already sent')
  await h.service.whenIdle()
  assert.equal(old.payload.text,'导出功能正常。')
  const peer=await h.query('task.get',{taskId:'verify-export'})
  assert.equal(peer.status,'completed')
  await h.store.command({id:'reopen-peer-assessment',kind:'task.reopen',args:{taskId:peer.taskId,expectedRequirementRevision:peer.requirementRevision,
    expectedControlRevision:peer.controlRevision,objective:'Verify revised export scope',requirements:['Check the discrepancies']}})
  if(cross&&!directory){
    await h.host.ctx.channels.registerConversation({...resultMessage(),messageId:'renamed',conversationName:'新导出验证群'})
    await h.host.ctx.channels.registerConversation({...resultMessage(),messageId:'namesake',conversationId:'namesake-room'})
  }
  available=true
  await h.restart()
  if(delayed)assert.equal((await h.query('notification.get',{notificationId:old.id})).state,'delivered')
  let retired
  await eventually(async()=>{retired=await h.query('notification.get',{notificationId:delayed?oldFile.id:old.id});return retired.state==='superseded'},'outbox rejects old team evidence')
  assert.equal(retired.sendAttemptCount??0,0)
  assert.equal(h.sent.length,delayed?1:0)
  assert.equal(filesSent.length,0)
  releasePeer.resolve()
  const origin=h.host.ctx.channels.identity(message).sessionId
  if(silent)await eventually(async()=>replacementId&&(await h.query('router.batch-events',{conversationId:origin,eventIds:[replacementId]}))[0]?.state==='consumed','Router decides not to resend')
  else await eventually(()=>h.sent.length===(delayed?2:1)&&(!files||filesSent.length===(delayed?0:1)),'send only the replacement reply').catch(async error=>{t.diagnostic(JSON.stringify({sent:h.sent.map(row=>row.text),filesSent:filesSent.length,alerts:h.service.listAlerts(),results:h.results.map(row=>[row.name,row.result.content?.[0]?.text?.slice(0,450)]),notices:(await h.query('notification.list')).map(row=>[row.id,row.state]),replacementId}));throw error})
  await h.service.whenIdle()
  assert.equal(finalRuns,1);assert.equal(peerRuns,2);assert.ok(reviews>=2)
  assert.deepEqual(h.sent.map(({text})=>text),silent?[]:[...delayed?['导出功能正常。']:[],'复核后发现导出有问题。'])
  if(cross)assert.equal(h.sent[0].conversationId,'target-room')
  const notices=await h.query('notification.list')
  assert.equal(notices.filter(notice=>notice.state==='delivered').length,silent?0:files?2:1)
  if(!silent)assert.equal(notices.find(notice=>notice.state==='delivered').payload.conversationId,old.payload.conversationId)
  if(files){
    const oldFile=notices.find(notice=>notice.payload.artifact&&notice.payload.deliveryId===old.id)
    assert.equal(oldFile.state,'superseded')
    assert.equal(oldFile.sendAttemptCount??0,0)
  }
  await h.restart();await h.service.whenIdle()
  assert.equal(h.sent.length,silent?0:delayed?2:1)
  assert.equal(filesSent.length,files&&!delayed?1:0)
})


test('contextual sends keep private identity, group mentions and quotes in the selected target',{timeout:nativeTestTimeout(35000)},async t=>{
  let targetScope
  const h=await residentRouterHost(t,body=>{
    const event=requestEnvelope(body,'Router 请求：')?.events[0],last=lastCall(body)
    if(!event||last==='resident_router_settle')return {text:'Done'}
    if(last==='resident_channel_send'){
      if(event.source?.messageId==='mixed-quote'&&lastResult(body).status==='unsupported-recipient-delivery'){
        assert.match(lastResult(body).reason,/保留 replyToMessageId.*省略 destinationType 和 destinationBy/)
        return call('resident_channel_send',{eventId:event.id,destination:targetScope,text:'群里核查结果。',replyToMessageId:'fixture-target'})
      }
      return settle(event,event.source?.messageId==='bad-quote'?'context-only':'handled-inline')
    }
    const id=event.source?.messageId
    if(id==='mixed-quote')return call('resident_channel_send',{eventId:event.id,destination:targetScope,destinationType:'chat-room',destinationBy:'id',text:'群里核查结果。',replyToMessageId:'fixture-target'})
    if(id==='private-target')return send(event,'已接入私聊','单独核查结果。')
    assert.match(requestText(body).join('\n'),/目标和引用 ID 已明确时由 Router 直接发送，不再预查/)
    return call('resident_channel_send',{eventId:event.id,destination:targetScope,text:'群里核查结果。',
      recipientNames:['测试组员'],replyToMessageId:id==='bad-quote'?id:'fixture-target'})
  },{config:{globalRouter:true},strictModelDecisions:true,channelIds:['resident-fixture','other-connector'],
    transportCapabilities:{conversationTypes:['chat','chat-room'],quotedReplies:['chat','chat-room']}})
  targetScope=(await h.host.ctx.channels.registerConversation({...resultMessage(),senderName:'测试组员'})).sessionId
  await h.host.ctx.channels.registerConversation({...resultMessage(),type:'chat',conversationId:'private-fixture',conversationName:'已接入私聊',senderId:'private-peer'})
  for(const [id,text] of [['private-target','把核查结果单独发给之前约定的人。'],['group-target','发到目标会话 '+targetScope+'，引用 fixture-target 并提及负责人。'],['mixed-quote','发到指定群，引用已提供的原消息。'],['bad-quote','发到刚刚的群，引用这条。']]){
    await h.receive(channelMessage(id,{text}));await h.service.whenIdle()
  }
  assert.deepEqual(h.sent.map(x=>[x.type,x.conversationId,x.senderId,x.replyToMessageId,x.recipientIds]),[
    ['chat','private-fixture','private-peer',undefined,[]],
    ['chat-room','target-room',undefined,'fixture-target',['fixture-destination-member']],
    ['chat-room','target-room',undefined,'fixture-target',[]]
  ])
  assert.ok(!h.results.some(row=>row.name==='resident_source_query'),'a known target quote needs no origin history lookup')
  assert.match(JSON.stringify(h.results.at(-2)?.result),/CHANNEL_TARGET_QUOTE_INVALID/)
})

for(const oversized of [false,true])test(oversized?'oversized cross-channel file is retained and only its corrected text is sent':'cross-channel file uses the frozen task manifest and is delivered after its text only once',{timeout:nativeTestTimeout(35000)},async t=>{
  let h,planned=false,delivered
  const order=[]
  h=await residentRouterHost(t,async body=>{
    const last=lastCall(body)
    if(requestTools(body).includes('task_result')){
      if(last==='write')return call('task_result',{decision:{action:'complete',summary:'报告已生成。',artifacts:['work/cross.txt'],
        deliveryFiles:[{path:'work/cross.txt',caption:'报告'}],evidence:[],limitations:[]}})
      return call('write',{path:'work/cross.txt',content:'exact frozen cross-channel report'})
    }
    const event=requestEnvelope(body,'Router 请求：')?.events[0]
    if(!event||last==='resident_router_settle')return {text:'Done'}
    if(event.kind==='task.completed'){
      if(last==='resident_channel_send'||delivered)return settle(event)
      const task=await h.query('task.get',{taskId:'cross-output'})
      delivered=true
      return call('resident_channel_send',{eventId:event.id,destination:'target-room',text:'报告见附件。',taskDelivery:{
        taskId:task.taskId,requirementRevision:task.requirementRevision,artifactIds:task.completion.result.artifactFiles.map(f=>f.artifact.artifactId)}})
    }
    if(!planned&&event.source){planned=true;return call('resident_task_plan',{operationId:'cross-file-plan',sourceId:event.sourceId,messageVersion:event.messageVersion,
      tasks:[{taskId:'cross-output',title:'核查报告',objective:'生成报告',requirements:[],handoff:'生成并冻结工作报告。'}],dependencies:[]})}
    return settle(event)
  },{config:{globalRouter:true},strictModelDecisions:true,channelIds:['resident-fixture','other-connector'],
    transportCapabilities:{files:['chat-room'],...oversized?{maxAttachmentSendBytes:10}:{}},async send(envelope){order.push([envelope.conversationId,'text']);return {messageId:'cross-text'}},
    async sendFile(envelope,_notification,file){order.push([envelope.conversationId,await readFile(file.path,'utf8')]);return {messageId:'cross-file'}},
    async readbackFile(envelope,notification){const a=notification.payload.artifact;return {messageId:'cross-file',
      conversationId:envelope.conversationId,artifactId:a.artifactId,sha256:a.sha256,size:a.size}}})
  await h.host.ctx.channels.registerConversation(resultMessage())
  await h.receive(channelMessage('cross-task',{text:'生成报告后把原件和说明发到刚约好的地方。'}))
  await h.service.whenIdle()
  assert.deepEqual(order,[['target-room','text'],...oversized?[]:[['target-room','exact frozen cross-channel report']]])
  if(oversized){
    const rows=await h.query('notification.list')
    const [text,file]=[rows.find(row=>row.kind==='cross-channel-reply'&&!row.payload.artifact),rows.find(row=>row.kind==='cross-channel-reply'&&row.payload.artifact)]
    assert.match(text.payload.text,/已保留，未作为附件发送/)
    assert.doesNotMatch(text.payload.text,/见附件/)
    assert.equal(file.deliveryError.code,'CHANNEL_FILE_DELIVERY_TOO_LARGE')
    assert.equal(file.sendPermit,undefined)
    const replyTool=h.results.find(row=>row.name==='resident_channel_send')
    assert.deepEqual(replyTool?.result.value?.notification?.attachments,{status:'oversized-not-sent',maxBytes:10,omittedCount:1})
  }
  await h.restart();await h.service.whenIdle()
  assert.equal(order.length,oversized?1:2)
})


test('Router same-group coordination uses collaboration guidance without changing ordinary reply guidance',{timeout:nativeTestTimeout(25000)},async t=>{
 const text='发布前需要复核测试日志，目前缺回归日志。请在 12 月 2 日 17:00 前回复：能否把日志发到这里？如果还没拿到，请告诉我预计何时能发。'
 const h=await residentRouterHost(t,body=>{
  const event=requestEnvelope(body,'Router 请求：')?.events[0],last=lastCall(body)
  if(!event||last==='resident_router_settle')return {text:'Done'}
  const systemText=requestText({messages:body.messages.filter(message=>message.role==='system')}).join('\n')
  assert.match(systemText,/群聊普通答复只写结论和下一步/)
  assert.match(systemText,/在原群回复请人协助[^\n]+不受普通答复只写结论和下一步的限制[^\n]+在什么时间前反馈、确认或提供什么/)
  if(last==='resident_router_reply')return settle(event,'handled-inline')
  return call('resident_router_reply',{operationId:'coordinate-in-origin',sourceId:event.sourceId,messageVersion:event.messageVersion,text})
 },{config:{globalRouter:true},strictModelDecisions:true})
 const input=channelMessage('coordinate-in-origin',{text:'发布前需要复核测试日志，缺回归日志。请在本群帮忙问，请能提供日志的人在 12 月 2 日 17:00 前回复。'})
 await h.receive(input);await h.service.whenIdle()
 assert.deepEqual(h.sent.map(row=>[row.conversationId,row.text]),[[input.conversationId,text]])
})

for(const type of ['chat','chat-room'])test('blocked Work reports internally and Router notifies a directory '+type,{timeout:nativeTestTimeout(40000)},async t=>{
 const assistantName='协助方',targetId='directory-target',targetConversation='unsubscribed-target',text='发布前需要复核测试日志，目前缺回归日志。请在 12 月 3 日 17:00 前回复：能否补发回归日志？'
 const sends=[],searches=[],resolutions=[]
 let taskEvent
 const h=await residentRouterHost(t,body=>{
  const names=requestTools(body),last=lastCall(body)
  if(names.includes('task_result')){
   assert.ok(!names.includes('resident_channel_search')&&!names.includes('resident_channel_send'))
   assert.doesNotMatch(requestText({messages:body.messages.filter(message=>message.role==='system')}).join('\n'),/对方能访问的背景、现状或任务链接/)
   return last==='task_result'?{text:'Reported internally'}:call('task_result',{decision:{action:'blocked',summary:'缺测试日志。',evidence:['项目分工表指向协助方。'],limitations:['缺回归日志。']}})
  }
  const event=requestEnvelope(body,'Router 请求：')?.events[0]
  if(!event||last==='resident_router_settle')return {text:'Done'}
  if(event.sourceId){
   if(last==='resident_task_plan')return settle(event)
   return call('resident_task_plan',{operationId:'plan-blocker',sourceId:event.sourceId,messageVersion:event.messageVersion,
    tasks:[{taskId:'blocked-work',title:'复核日志',objective:'复核日志',requirements:[],handoff:'复核日志；缺日志时只向 Router 报告。'}],dependencies:[]})
  }
  if(event.taskEvent?.result?.action!=='blocked')return settle(event)
  const systemText=requestText({messages:body.messages.filter(message=>message.role==='system')}).join('\n')
  assert.match(systemText,/确需外部协助时[^\n]+resident_channel_search[^\n]+resident_channel_send/)
  assert.match(systemText,/任务背景和当前进展或卡点[^\n]+不限制句数[^\n]+明确写对方要在什么时间前反馈、确认或提供什么[^\n]+没有时按紧急程度和后续安排提出合理的回复时间[^\n]+回复时限和任务完成时间是两回事/)
  assert.match(systemText,/对方能访问的背景、现状或任务链接[^\n]+随正文附上[^\n]+在对方能看到的渠道记录、当前上下文中已有的信息不重复/)
  taskEvent=event
  if(last==='resident_channel_send'){
   sends.push(lastResult(body))
   if(sends.length===1&&sends[0]?.notification)return type==='chat'
     ?call('resident_channel_send',{eventId:event.id,destination:targetId,destinationType:type,destinationBy:'id',text:'不同的通知正文。'})
     :send(event,targetConversation,text)
   return settle(event)
  }
  if(last==='resident_channel_search'){
   const {candidates}=lastResult(body)
   assert.deepEqual(candidates,[{id:targetId,name:assistantName}])
   return call('resident_channel_send',{eventId:event.id,destination:candidates[0].id,destinationType:type,destinationBy:'id',text})
  }
  return call('resident_channel_search',{type,query:assistantName})
 },{config:{globalRouter:true,asyncOutcomeAssessment:true},strictModelDecisions:true})
 Object.assign(h.host.ctx.channels.transports.get('resident-fixture'),{
  searchRecipients:async args=>{searches.push(args);return [{id:targetId,name:assistantName}]},
  resolveRecipient:async args=>{resolutions.push(args);return {accountId:'test-account',conversationId:targetConversation,...type==='chat'?{peerId:targetId}:{}}},
  canSend:()=>true,
 })
 if(type==='chat-room')await h.host.ctx.channels.registerConversation(channelMessage('alias',{conversationId:targetConversation,conversationName:assistantName}))
 const source=channelMessage('verify-blocker',{text:'发布前请复核测试日志。如果缺回归日志，请通知协助方补发，并在 12 月 3 日 17:00 前回复，不用在这里重复发。'})
 await h.receive(source);await h.service.whenIdle()
 assert.ok(taskEvent,'Router received the committed blocked decision')
 assert.deepEqual(searches,[{type,query:assistantName}])
 assert.ok(sends[0]?.notification,JSON.stringify(sends))
 const id=sends[0].notification.id, notice=await h.query('notification.get',{notificationId:id})
 assert.equal(sends.length,2)
 assert.equal(resolutions.length,type==='chat'?2:1)
 assert.ok(resolutions.every(call=>call.type===type&&call.by==='id'&&call.target===targetId))
 if(type==='chat'){
   assert.equal(sends[1]?.status,'delivery-conflict')
   assert.equal(sends[1].existingNotificationId,id)
 }else assert.equal(sends[1]?.notification?.id,id)
 assert.equal(notice.assessmentDelivery.taskEventId,taskEvent.taskEventId)
 assert.equal(notice.state,'delivered');assert.equal(notice.receipt.messageId,'visible-1')
 assert.deepEqual(h.sent.map(row=>[row.type,row.conversationId,row.text]),[[type,targetConversation,text]])
 await h.restart();await h.service.whenIdle()
 assert.equal(h.sent.length,1)
})

for (const type of ['chat','chat-room']) test('directory sends to an unsubscribed '+type+' exactly once and records the receipt',{timeout:nativeTestTimeout(25000)},async t=>{
 const receipts=[]
 const recipient={accountId:'router-account',conversationId:'unregistered-target',...type==='chat'?{peerId:'peer-user'}:{}}
 const h=await residentRouterHost(t,body=>{
  const event=requestEnvelope(body,'Router 请求：')?.events[0]
  if(!event||lastCall(body)==='resident_router_settle')return {text:'Done'}
  if(lastCall(body)==='resident_channel_send'){
   receipts.push(lastResult(body).notification)
   if(receipts.length===2)return settle(event,'handled-inline')
  }
  return call('resident_channel_send',{eventId:event.id,destination:receipts.length?'target-id':'目标',destinationType:type,
    destinationBy:receipts.length?'id':'name',text:'目录通知'})
 },{config:{globalRouter:true},strictModelDecisions:true})
 const channels=h.host.ctx.channels
 Object.assign(channels.transports.get('resident-fixture'),{resolveRecipient:async()=>recipient,canSend:()=>true})
 await h.receive(channelMessage('send-once',{text:'发一条目录通知给目标。'}))
 await h.service.whenIdle()
 assert.equal(receipts.length,2)
 assert.equal(receipts[0].id,receipts[1].id)
 const notice=await h.query('notification.get',{notificationId:receipts[0].id})
 assert.equal(notice.state,'delivered')
 assert.equal(h.residentStore.getGroup(notice.payload.conversationId),undefined)
 assert.deepEqual(h.sent.map(({type,conversationId,text,directRecipient})=>({type,conversationId,text,directRecipient})),
  [{type,conversationId:recipient.conversationId,text:'目录通知',
    directRecipient:{accountId:recipient.accountId,...recipient.peerId?{peerId:recipient.peerId}:{}}}])
 await h.restart();await h.service.whenIdle()
 assert.equal(h.sent.length,1)
 assert.equal((await h.query('notification.get',{notificationId:notice.id})).state,'delivered')
})

for(const directoryFirst of [false,true])test('one outbox receipt for a registered group and its directory ID, '+(directoryFirst?'directory first':'registered first'),{timeout:nativeTestTimeout(35000)},async t=>{
 const receipts=[]
 const h=await residentRouterHost(t,body=>{
  const event=requestEnvelope(body,'Router 请求：')?.events[0]
  if(!event||lastCall(body)==='resident_router_settle')return {text:'Done'}
  if(lastCall(body)==='resident_channel_send')receipts.push(lastResult(body).notification)
  if(receipts.length===2)return settle(event,'handled-inline')
  const directory=receipts.length===0?directoryFirst:!directoryFirst
  return directory?call('resident_channel_send',{eventId:event.id,destination:'target-room',destinationType:'chat-room',destinationBy:'id',text:'同一条通知'})
   :send(event,'目标群','同一条通知')
 },{config:{globalRouter:true},strictModelDecisions:true})
 const channels=h.host.ctx.channels
 Object.assign(channels.transports.get('resident-fixture'),{resolveRecipient:async()=>({accountId:'router-account',conversationId:'target-room'}),canSend:()=>true})
 await channels.registerConversation(channelMessage('dest',{conversationId:'target-room',conversationName:'目标群'}))
 await h.receive(channelMessage('send-once',{text:'把同一条通知发到目标群。'}))
 await h.service.whenIdle()
 assert.equal(receipts.length,2)
 assert.equal(receipts[0].id,receipts[1].id)
 assert.equal((await h.query('notification.get',{notificationId:receipts[0].id})).state,'delivered')
 assert.deepEqual(h.sent.map(row=>[row.channelId,row.conversationId,row.text]),[['resident-fixture','target-room','同一条通知']])
 await h.restart();await h.service.whenIdle()
 assert.equal(h.sent.length,1)
})

for(const [order,targetAccount] of [[false,'platform:org:account'],[true,'platform:org:account'],
 [false,'platform:org:other-account'],[false,'other-platform:org:account']]){
 const directoryAccount='platform:org:account',sameAccount=targetAccount===directoryAccount
 test('directory and registered delivery across bindings: '+(sameAccount?(order?'directory first':'registered first'):targetAccount),{timeout:nativeTestTimeout(35000)},async t=>{
  const receipts=[]
  const h=await residentRouterHost(t,body=>{
   const event=requestEnvelope(body,'Router 请求：')?.events[0]
   if(!event||lastCall(body)==='resident_router_settle')return {text:'Done'}
   if(lastCall(body)==='resident_channel_send')receipts.push(lastResult(body).notification)
   if(receipts.length===2)return settle(event,'handled-inline')
   return (receipts.length===0?order:!order)
    ?call('resident_channel_send',{eventId:event.id,destination:'target-room',destinationType:'chat-room',destinationBy:'id',text:'同一条通知'})
    :send(event,'目标群','同一条通知')
  },{config:{globalRouter:true},strictModelDecisions:true,channelIds:['resident-fixture','other-connector']})
  const channels=h.host.ctx.channels
  Object.assign(channels.transports.get('resident-fixture'),{resolveRecipient:async()=>({accountId:'account',accountKey:directoryAccount,conversationId:'target-room'}),canSend:()=>true})
  Object.assign(channels.transports.get('other-connector'),{outboundAccountKey:()=>targetAccount})
  await channels.registerConversation(channelMessage('target',{channelId:'other-connector',conversationId:'target-room',conversationName:'目标群'}))
  await h.receive(channelMessage('binding-send',{text:'把同一条通知发到目标群。'}));await h.service.whenIdle()
  assert.equal(receipts.length,2)
  assert.equal(new Set(receipts.map(r=>r.id)).size,sameAccount?1:2)
  assert.equal(h.sent.length,sameAccount?1:2)
  assert.ok(h.sent.every(row=>row.conversationId==='target-room'))
  await h.restart();await h.service.whenIdle()
  assert.equal(h.sent.length,sameAccount?1:2)
 })
}


test('a directory text receipt reports that a later explicit attachment was not queued', {timeout:nativeTestTimeout(35000)},async t=>{
  let h,planned=false,step=0,artifactIds;const receipts=[]
  const order=[]
  h=await residentRouterHost(t,async body=>{
    const last=lastCall(body)
    if(requestTools(body).includes('task_result')){
      if(last==='write')return call('task_result',{decision:{action:'complete',summary:'报告已生成。',artifacts:['work/cross.txt'],
        deliveryFiles:[{path:'work/cross.txt',caption:'报告'}],evidence:[],limitations:[]}})
      return call('write',{path:'work/cross.txt',content:'exact frozen cross-channel report'})
    }
    const event=requestEnvelope(body,'Router 请求：')?.events[0]
    if(!event||last==='resident_router_settle')return {text:'Done'}
    if(event.kind==='task.completed'){
      if(last==='resident_channel_send')receipts.push(lastResult(body))
      if(step++===0)return call('resident_channel_send',{eventId:event.id,destination:'target-room',destinationType:'chat-room',destinationBy:'id',text:'报告已生成。'})
      if(step===2||step===4)return send(event,'target-room','报告已生成。')
      if(step>4)return settle(event)
      const task=await h.query('task.get',{taskId:'cross-output'})
      artifactIds=task.completion.result.artifactFiles.map(f=>f.artifact.artifactId)
      return call('resident_channel_send',{eventId:event.id,destination:'target-room',text:'报告见附件。',taskDelivery:{
        taskId:task.taskId,requirementRevision:task.requirementRevision,artifactIds}})
    }
    if(!planned&&event.source){planned=true;return call('resident_task_plan',{operationId:'cross-file-plan',sourceId:event.sourceId,messageVersion:event.messageVersion,
      tasks:[{taskId:'cross-output',title:'核查报告',objective:'生成报告',requirements:[],handoff:'生成并冻结工作报告。'}],dependencies:[]})}
    return settle(event)
  },{config:{globalRouter:true},strictModelDecisions:true,channelIds:['resident-fixture','other-connector'],
    transportCapabilities:{files:['chat-room']},async send(envelope){order.push([envelope.conversationId,'text']);return {messageId:'cross-text'}},
    async sendFile(envelope,_notification,file){order.push([envelope.conversationId,await readFile(file.path,'utf8')]);return {messageId:'cross-file'}},
    async readbackFile(envelope,notification){const a=notification.payload.artifact;return {messageId:'cross-file',
      conversationId:envelope.conversationId,artifactId:a.artifactId,sha256:a.sha256,size:a.size}}})
  const channels=h.host.ctx.channels
  Object.assign(channels.transports.get('resident-fixture'),{resolveRecipient:async()=>({accountId:'account',accountKey:'platform:org:account',conversationId:'target-room'}),canSend:()=>true})
  Object.assign(channels.transports.get('other-connector'),{outboundAccountKey:()=> 'platform:org:account'})
  await channels.registerConversation(resultMessage())
  await h.receive(channelMessage('cross-task',{text:'生成报告后把原件和说明发到刚约好的地方。'}))
  await h.service.whenIdle()
  assert.equal(receipts.length,4)
  assert.equal(receipts[1].notification.id,receipts[0].notification.id)
  assert.equal(receipts[2].status,'delivery-conflict')
  assert.equal(receipts[2].existingNotificationId,receipts[0].notification.id)
  assert.deepEqual(receipts[2].differences,['text','attachments'])
  assert.deepEqual(receipts[2].unqueuedArtifactIds,artifactIds)
  assert.equal(receipts[2].notification,undefined)
  assert.equal(receipts[3].notification.id,receipts[0].notification.id)
  assert.deepEqual(order,[['target-room','text']])
  assert.equal((await h.query('notification.list')).filter(r=>r.kind==='cross-channel-reply').length,1)
})
