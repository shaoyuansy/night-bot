import test from 'node:test'
import assert from 'node:assert/strict'
import {registerResidentRouterTools} from '../src/channels/resident-router-business.js'
import {completionReplyId,outcomeReplyScope,outcomeReplySourcePage} from '../src/channels/router-task-context.js'
import {officialToolsFixture} from './fixtures/pi-official-tools.js'
import {createScope} from '../src/native-scope.js'
for(const variant of ['both-completions','only-a','explicit-mismatch','retained-mismatch','explicit-retained-mismatch'])test('attachment task B and completion binding: '+variant,async t=>{
 const source={sourceId:'shared',groupId:'g',conversationId:'g',messageId:'original',version:1,actorId:'requester',channel:'im',text:'Synthetic common source'}
 const task=id=>({taskId:id,groupId:'g',conversationId:'g',ownerActorId:id==='a'?'alice':'bob',sourceRefs:['shared'],status:'completed',control:'active',requirementRevision:1,controlRevision:1,completion:{commandId:'completed-'+id,requirementRevision:1,controlRevision:1,result:{summary:'Synthetic '+id}}})
 const event=id=>({id:'inbox-'+id,kind:'task.completed',state:'pending',taskId:id,taskEventId:'event-'+id,taskEvent:{id:'event-'+id,kind:'task.completed',taskId:id,commandId:'completed-'+id,requirementRevision:1,controlRevision:1}})
 const events=variant==='both-completions'?[event('a'),event('b')]:[event('a')],selection={taskId:'b',requirementRevision:1,artifactIds:['b-file']}
 const binding={eventId:'event-a',taskId:'a',commandId:'completed-a',requirementRevision:1,controlRevision:1}
 const id=completionReplyId('g','event-a','shared',1),frozen={id,kind:'status',payload:{sourceId:'shared',taskDelivery:selection,completionBinding:binding,text:'Synthetic frozen legacy reply'},requestDigest:'UNCHANGED'}
 let scope;const calls=[]
 const f=await officialToolsFixture(t,({ctx,owner})=>{
  scope=createScope(ctx,owner);owner.ctx=scope.ctx
  registerResidentRouterTools(scope.ctx,{conversationId:'g',generation:1,sessionId:owner.id},{responsibilityFor:()=>'',query:async(kind,args)=>{
   if(kind==='router.get')return {generation:1,phase:'active'}
   if(kind==='source.get'||kind==='router.source-current')return source
   if(kind==='router.source-latest')return true
   if(kind==='router.batch-events')return events.filter(event=>args.eventIds.includes(event.id))
   if(kind==='task.get')return task(args.taskId)
   if(kind==='router.reply-history')return {replies:[]}
   if(kind==='notification.get')return variant.includes('retained-mismatch')&&args.notificationId===id?frozen:null
   return []
  },prepareReply:async args=>{calls.push(args);return {notification:variant.includes('retained-mismatch')?frozen:{id:args.outboundId,payload:{completionBinding:args.completionBinding,taskDelivery:args.taskDelivery}}}}})
 });f.deferCleanup(()=>scope.dispose());f.owner.admission={current:()=>({messages:[{source:{kind:'conversation-router',conversationId:'g',generation:1,modelViewVersion:2,eventIds:events.map(e=>e.id)}}]})}
 const before=structuredClone(frozen),args={operationId:'delivery-b',sourceId:'shared',messageVersion:1,text:'Synthetic delivery',taskDelivery:selection,...variant.startsWith('explicit-')?{completionEventId:'event-a'}:{}}
 if(variant==='explicit-mismatch'){
  await assert.rejects(f.ctx.tools.get('resident_router_reply',f.owner).execute(args,{agent:f.owner}),{code:'TASK_DELIVERY_COMPLETION_MISMATCH'});assert.equal(calls.length,0);return
 }
 const result=await f.ctx.tools.get('resident_router_reply',f.owner).execute(args,{agent:f.owner})
 assert.equal(calls.length,1)
 if(variant==='both-completions')assert.equal(calls[0].completionBinding.taskId,'b')
 if(variant==='only-a')assert.equal(calls[0].completionBinding,undefined,'B attachment must never auto-bind A')
 if(variant.includes('retained-mismatch')){assert.equal(calls[0].outboundId,id);assert.deepEqual(result.notification,before);assert.deepEqual(frozen,before)}
})


test('closeout scope only contains current exact sources applied to that completion',async()=>{
 const original={sourceId:'original',version:1,text:'整理测试清单，然后回发。'}
 const realUpdates={reopen:{version:1,text:'请再补一项检查。'},cancelSend:{version:2,text:'整理好就行，不用再发。'}}
 const invalidUpdates={future:{version:1,text:'下轮的不同请求。'},prior:{version:1,text:'已经被替换的要求。'},edit:{version:2,text:'尚未接纳的编辑。'},foreign:{version:1,conversationId:'foreign',text:'跨会话正文。'},revoked:{version:1,authorizationRevoked:true,text:'已撤权的正文。'}}
 const sources={...realUpdates,...invalidUpdates},refs=[...Object.keys(sources),'unlinked']
 const handoffs=refs.map(sourceId=>({sourceId,messageVersion:sourceId==='cancelSend'?2:1,requirementRevision:sourceId==='prior'?1:2,contextRevision:sourceId==='future'?3:sourceId==='reopen'?0:1,text:'Router 改写的交接文字'}))
 const task={sourceRefs:[original.sourceId,...Object.keys(sources)],metadata:{routerHandoffs:handoffs}}
 const proof={id:'done',requirementRevision:2,contextRevision:2},reads=[]
 const scope=await outcomeReplyScope(async(kind,{conversationId,sourceId})=>{
  assert.equal(kind,'router.source-current');assert.equal(conversationId,'here');reads.push(sourceId)
  return {sourceId,conversationId,...sources[sourceId]}
 },'here',task,proof,original)
 assert.deepEqual(scope,{outcomeEventId:'done',sourceId:'original',messageVersion:1,text:original.text,updates:Object.entries(realUpdates).map(([sourceId,{version,text}])=>({sourceId,messageVersion:version,text}))})
 assert.deepEqual(reads,['reopen','cancelSend','edit','foreign','revoked'])
})

test('closeout preserves same-goal reporting constraints after repeated continuation and keeps newer wording last',async()=>{
 const original={sourceId:'origin',version:1,text:'核查可用性。'}
 const messages={
  previousGoal:{sourceId:'previousGoal',version:1,text:'已替换目标的内容'},
  notifyWhenReady:{sourceId:'notifyWhenReady',version:1,text:'准备好或确实需要我介入才说。'},
  edited:{sourceId:'edited',version:2,text:'改动后尚未接纳'},
  latest:{sourceId:'latest',version:1,text:'验收后先发文字，不发附件。'},
 }
 const rows=[[1,'previousGoal'],[2,'notifyWhenReady'],[3,'edited'],[4,'latest']]
 const task={sourceRefs:['origin',...Object.keys(messages)],metadata:{routerReplyScopeSince:2,routerHandoffs:rows.map(([requirementRevision,sourceId])=>({requirementRevision,sourceId,messageVersion:1,contextRevision:1}))}}
 const scope=await outcomeReplyScope(async(_kind,{conversationId,sourceId})=>({...messages[sourceId],conversationId}),'here',task,{id:'done',requirementRevision:4,contextRevision:2},original)
 assert.deepEqual(scope.updates.map(({sourceId,text})=>[sourceId,text]),[['notifyWhenReady',messages.notifyWhenReady.text],['latest',messages.latest.text]])
})

test('long same-goal closeout is bounded, preserves chronological source references and pages older evidence',async()=>{
 const supplemental='这是合成的任务补充。'.repeat(400)
 const refs=Array.from({length:80},(_,i)=>({sourceId:'s-'+i,messageVersion:1,requirementRevision:i+1,contextRevision:i+1}))
 const task={sourceRefs:refs.map(row=>row.sourceId),metadata:{routerReplyScopeSince:1,routerHandoffs:refs},contextRevision:80}
 const outcome={id:'completion',requirementRevision:80,contextRevision:80}
 const original={sourceId:'original',version:1,text:'首次原话'+supplemental+'仍有效的结尾'}
 let reads=0
 const query=async(_,{sourceId,conversationId})=>{
  reads++
  return {sourceId,conversationId,version:1,text:'开头'+supplemental+'结尾',retracted:sourceId==='s-20'}
 }
 const scope=await outcomeReplyScope(query,'same',task,outcome,original)
 assert.equal(reads,4)
 assert.ok(Buffer.byteLength(JSON.stringify(scope))<6500)
 assert.equal(scope.textTruncated,true)
 assert.match(scope.text,/仍有效的结尾$/u)
 assert.deepEqual(scope.sourceHistory,{totalRefs:80,nextOffset:0})
 assert.deepEqual(scope.updates.map(row=>row.sourceId),['s-0','s-77','s-78','s-79'])
 assert.ok(scope.updates.every(row=>row.textTruncated&&Buffer.byteLength(row.text)<=1024&&!row.text.includes('�')))
 const inspected=[]
 let offset=0
 do{
   const page=await outcomeReplySourcePage(query,'same',task,outcome,original,{offset,limit:12})
   inspected.push(...page.items.map(row=>row.sourceId))
   offset=page.nextOffset
 }while(offset!==null)
 assert.deepEqual(inspected,refs.map(row=>row.sourceId).filter(id=>id!=='s-20'))
})
