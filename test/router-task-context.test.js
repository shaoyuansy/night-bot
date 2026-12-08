import test from 'node:test'
import assert from 'node:assert/strict'
import {conversationContext} from '../src/channels/conversation-context.js'
import {routerTaskContext,completionReplyId} from '../src/channels/router-task-context.js'
import {routerPacketViews,sameRouterPacket} from '../src/channels/router-lifecycle.js'
const task={taskId:'task',groupId:'room',conversationId:'room',sessionId:'original-session',request:'Read only; no deployment',requirements:['Preserve the original scope'],sourceRefs:['source'],status:'completed',requirementRevision:2,controlRevision:3,completion:{commandId:'complete-command',requirementRevision:2,controlRevision:3,summary:'Verified fixture',result:{summary:'Verified fixture',evidence:['proof:fixture'],limitations:['No live check']}}}
const event={id:'inbox',kind:'task.completed',taskId:'task',taskEventId:'event',taskEvent:{id:'event',kind:'task.completed',taskId:'task',commandId:'complete-command',requirementRevision:2,controlRevision:3,result:task.completion.result}}
const fixture=({links=[{sourceId:'source',messageVersion:1,taskId:'task',conversationId:'room'}],patch={}}={})=>async(kind,args)=>{
 if(kind==='router.source-links')return links
 if(kind==='router.task-index')return {tasks:[task],total:1}
 if(kind==='task.get')return {...structuredClone(task),...patch}
 if(kind==='router.dependencies')return []
 if(kind==='router.source-current')return {sourceId:args.sourceId,conversationId:'room',version:1,messageId:'message',actorId:'actor'}
 if(kind==='router.reply-history')return {replies:[],hasMore:false,nextCursor:null}
 throw Error(kind)
}
test('current unique source bindings project original continuation evidence; absent/ambiguous/stale bindings never guess',async()=>{
 const args={router:true,sources:[{sourceId:'source',version:1}]}
 const current=await conversationContext(fixture(),'room',args)
 assert.equal(current.taskMatches[0].status,'matched');assert.equal(current.taskHandoffs[0].task.sessionId,'original-session');assert.equal(current.taskHandoffs[0].request,task.request)
 for(const [links,status] of [[[],'unmatched'],[[{sourceId:'source',messageVersion:2,taskId:'task',conversationId:'room'}],'unmatched'],[[{sourceId:'source',messageVersion:1,taskId:'task',conversationId:'room'},{sourceId:'source',messageVersion:1,taskId:'other',conversationId:'room'}],'ambiguous']]){
  const context=await conversationContext(fixture({links}),'room',args);assert.equal(context.taskMatches[0].status,status);assert.deepEqual(context.taskHandoffs,[])
 }
 const forbidden=await routerTaskContext(fixture({patch:{groupId:'other'}}),'room','task');assert.equal(forbidden.status,'unavailable');assert.equal(forbidden.request,undefined)
 const truncated=await routerTaskContext(fixture({patch:{request:'x'.repeat(5000)}}),'room','task');assert.equal(truncated.request.length,2048);assert.equal(truncated.requiresFullRead,true)
})
test('completion evidence binds exact current command and versions, exposes limits and exact source receipt selector',async()=>{
 const view=await routerTaskContext(fixture(),'room','task',{completionEvent:event})
 assert.equal(view.completion.status,'current');assert.deepEqual(view.completion.result.limitations,['No live check'])
 assert.equal(view.completion.sources[0].completionReply.notificationId,completionReplyId('room','event','source',1))
 for(const patch of [{groupId:'other'},{status:'active'},{archiveRestoreHold:true},{archivedAt:'fixture-archive'},{requirementRevision:3},{controlRevision:4},{completion:{...task.completion,commandId:'another'}}]){
  const invalid=await routerTaskContext(fixture({patch}),'room','task',{completionEvent:event});assert.notEqual(invalid.completion?.status,'current')
 }
})
test('new completion packets are bounded projections; old v1 remains reconstructible and hidden-field mutation stays fenced',()=>{
 const original=structuredClone(event);original.taskEvent.result={...original.taskEvent.result,evidence:Array.from({length:100},(_,i)=>'ref:'+i+'x'.repeat(1000)),privateExtra:'not-needed'.repeat(1000)}
 const views=routerPacketViews({id:'room',generation:1},[original])
 assert.equal(views.length,4);assert.equal(views[0].source.modelViewVersion,2);assert.equal(views[1].source.modelViewVersion,1)
 assert.ok(Buffer.byteLength(views[0].content[0].text)<10000);assert.ok(views[0].content[0].text.includes('truncated'))
 assert.ok(views[1].content[0].text.includes('privateExtra'),'retained v1 packet is reconstructible, never rewritten')
 const changed=structuredClone(original);changed.taskEvent.result.privateExtra='different'
 assert.equal(sameRouterPacket(views[0],routerPacketViews({id:'room',generation:1},[changed])[0]),false)
 assert.deepEqual(event.taskEvent.result,task.completion.result)
})

test('silent incomplete review receives verified scope correction without granting a reply',async()=>{
 const original='原稿：按旧稿验收位置导入导出。'
 const correction='没有这两种逐位置权限设计，只按现有功能权限，继续验证事务回滚。'
 const handoff='排除逐条查看和仅披露编码，保持原任务继续。'
 const taskWithUpdates={...task,contextRevision:4,sourceRefs:['source','correct','obsolete','foreign','retracted','version-changed'],
  metadata:{routerReplyScopeSince:2,routerHandoffs:[
   {sourceId:'obsolete',messageVersion:1,requirementRevision:1,contextRevision:0,text:'旧任务范围'},
   {sourceId:'correct',messageVersion:2,requirementRevision:2,contextRevision:3,text:handoff},
   {sourceId:'unbound',messageVersion:1,requirementRevision:2,contextRevision:3,text:'未绑定的要求'},
   {sourceId:'foreign',messageVersion:1,requirementRevision:2,contextRevision:4,text:'不属于本会话'},
   {sourceId:'version-changed',messageVersion:1,requirementRevision:2,contextRevision:4,text:'外部已编辑版本'},
   {sourceId:'retracted',messageVersion:1,requirementRevision:2,contextRevision:5,text:'尚未进入该轮的消息'},
  ]}}
 const table={source:{version:1,text:original},correct:{version:2,text:correction},obsolete:{version:1,text:'旧目标'},
  foreign:{conversationId:'elsewhere',version:1,text:'另一受众的材料'},
  'version-changed':{version:2,text:'未接纳的新版本'},retracted:{version:1,retracted:true,text:'已撤回的内容'}}
 const read=fixture({patch:taskWithUpdates}),query=async(kind,args)=>{
  if(kind==='router.source-current')return {sourceId:args.sourceId,conversationId:'room',...table[args.sourceId]}
  return read(kind,args)
 }
 const input={...event,state:'pending',suppressChannelOutcome:true,taskEvent:{...event.taskEvent,contextRevision:4,result:{action:'blocked',workConclusion:'not-achieved',summary:'旧稿的逐位置权限缺失'}}}
 const inContext=await conversationContext(query,'room',{router:true,events:[input]})
 assert.deepEqual(inContext.completionContexts[0].completion.requirementUpdates,[
  {sourceId:'correct',messageVersion:2,text:correction,requirementRevision:2,acceptedHandoff:{text:handoff}},
 ])
 const keep=JSON.stringify(inContext.completionContexts[0].completion.requirementUpdates)
 for(const disallowed of ['另一受众','未接纳','已撤回','未绑定','旧目标'])assert.ok(!keep.includes(disallowed))
 assert.equal(inContext.taskOutcomeReplies,undefined)
 const stale=await routerTaskContext(query,'room','task',{completionEvent:{...input,taskEvent:{...input.taskEvent,commandId:'not-current'}}})
 assert.equal(stale.completion.status,'stale');assert.equal(stale.completion.requirementUpdates,undefined)
 const achieved=await routerTaskContext(query,'room','task',{completionEvent:{...input,taskEvent:{...input.taskEvent,result:{action:'complete',workConclusion:'achieved'}}}})
 assert.equal(achieved.completion.requirementUpdates,undefined)
})

test('achieved completion distinguishes suppressed or unsent from an exact receipt',async()=>{
 const achieved={...event,taskEvent:{...event.taskEvent,result:{action:'complete',workConclusion:'achieved'}}}
 const notificationId=completionReplyId('room','event','source',1)
 const make=({receiptState,receiptEvent='event',sourceUnavailable=false}={})=>async(kind,args)=>{
  if(kind==='router.source-current'&&sourceUnavailable)return null
  if(kind==='router.reply-history'&&args.notificationId&&receiptState)return {
   replies:[{notificationId,sourceId:'source',messageVersion:1,completionEventId:receiptEvent,state:receiptState}],hasMore:false,nextCursor:null,
  }
  return fixture()(kind,args)
 }
 for(const [opts,result] of [
  [{},{status:'not-queued'}],
  [{sourceUnavailable:true},{status:'origin-unavailable'}],
  [{receiptState:'unknown',receiptEvent:'different-event'},{status:'not-queued'}],
  [{receiptState:'prepared'},{status:'receipt-recorded',notificationId,receiptState:'prepared'}],
  [{receiptState:'unknown'},{status:'receipt-recorded',notificationId,receiptState:'unknown'}],
  [{receiptState:'delivered'},{status:'receipt-recorded',notificationId,receiptState:'delivered'}],
 ]){
  const q=await routerTaskContext(make(opts),'room','task',{completionEvent:achieved})
  assert.deepEqual(q.completion.channelDelivery,result)
 }
 const silent=await routerTaskContext(make(),'room','task',{completionEvent:{...achieved,suppressChannelOutcome:true}})
 assert.deepEqual(silent.completion.channelDelivery,{status:'suppressed'})
})
