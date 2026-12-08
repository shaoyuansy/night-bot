import test from 'node:test'
import assert from 'node:assert/strict'
import {channelMessage,eventually,requestEnvelope,requestText,requestTools,residentRouterHost} from './fixtures/resident-router-host.js'
import {nativeTestTimeout} from './fixtures/native-lifecycle.js'

const call=(tool,args)=>({tool,args})
const lastCall=body=>body.messages.at(-1)?.role==='tool'?body.messages.findLast(m=>m.role==='assistant')?.tool_calls?.at(-1)?.function?.name:undefined
const workInput=body=>requestText(body).flatMap(text=>{try{const value=JSON.parse(text);return value?.task?.taskId?[value]:[]}catch{return []}}).at(-1)

test('ordinary blocked Work receives and executes the verified follow-up only after current outcome admission',{timeout:nativeTestTimeout(45000)},async t=>{
 const taskId='work-outcome-follow-up',path='work/cached-catalog.txt',proof='catalog record 444: verified'
 const note='Only read the cached catalog record at work/cached-catalog.txt; no change to the original goal.'
 const workSessions=new Set()
 let readAttempt=false,readVerified=false,completed=false,failed=0,receivedNote,firstOutcome,original,scope
 const h=await residentRouterHost(t,async body=>{
   const last=lastCall(body),tools=requestTools(body)
   if(tools.includes('task_result')){
     const input=workInput(body)
     if(!input||last==='task_result')return {text:'Done'}
     workSessions.add(input.task.sessionId)
     if(!input.routerContinuation?.length){
       if(!last)return call('write',{path,content:proof})
       assert.equal(last,'write')
       return call('task_result',{decision:{action:'blocked',summary:'External service is unavailable.',evidence:[],limitations:['Online result unverified']}})
     }
     receivedNote=input.routerContinuation[0]
     assert.equal(receivedNote.text,note)
     if(!last){readAttempt=true;return call('read',{path})}
     assert.equal(last,'read')
     assert.match(JSON.stringify(body.messages.at(-1).content),/catalog record 444: verified/)
     readVerified=true
     return call('task_result',{decision:{action:'complete',summary:'Verified the retained catalog record.',evidence:[proof],limitations:[]}})
   }
   const events=requestEnvelope(body,'Router 请求：')?.events
   const event=events?.[0]
   if(!event||last==='resident_router_settle')return {text:'Done'}
   const settle=()=>call('resident_router_settle',{operationId:'settle:'+event.id,eventIds:[event.id]})
   if(event.kind==='source.message'){
     original=event
     scope=requestEnvelope(body,'Router 请求：').conversationId
     if(last)return settle()
     return call('resident_task_plan',{operationId:'plan',sourceId:event.sourceId,messageVersion:event.messageVersion,dependencies:[],
       tasks:[{taskId,title:'Verify catalog record',objective:'Verify catalog record',requirements:[],handoff:'Verify the catalog record.'}]})
   }
   if(!['task.completed','task.blocked'].includes(event.kind)||event.taskId!==taskId)return settle()
   if(event.taskEvent.result.action!=='blocked'){
     assert.ok(readVerified)
     assert.equal(receivedNote.eventId,firstOutcome.id)
     const task=await h.query('task.get',{taskId})
     const generation=(await h.query('router.get',{conversationId:scope})).generation
     await assert.rejects(h.store.command({id:'try-previous-outcome-with-current-versions',kind:'router.task-action',args:{
       conversationId:scope,generation,operationId:'old-result-new-versions',kind:'task.reopen',sameGoal:true,inputSource:false,
       sourceId:original.sourceId,messageVersion:original.messageVersion,
       action:{taskId,expectedRequirementRevision:task.requirementRevision,expectedControlRevision:task.controlRevision},
       continuation:{eventId:firstOutcome.id,text:note}}}),/ROUTER_OUTCOME_CONTINUATION_STALE/)
     completed=true
     return settle()
   }
   const args={kind:'reopen',sameGoal:true,taskId,expectedRequirementRevision:event.taskEvent.requirementRevision,
      expectedControlRevision:event.taskEvent.controlRevision}
   const continuation={continuationOutcomeId:event.id,continuation:note}
   if(!last){
     firstOutcome=event
     return call('resident_task_action',{...args,...continuation,operationId:'wrong-result',continuationOutcomeId:'another-outcome'})
   }
   const result=JSON.stringify(body.messages.at(-1).content)
   if(failed===0){
     assert.match(result,/Not executed: Error: ROUTER_OUTCOME_CONTINUATION_SCOPE/)
     assert.match(result,/Choose the current result for the same task/)
     assert.doesNotMatch(result,/earlier attempt is unresolved/)
     failed++
     return call('resident_task_action',{...args,...continuation,operationId:'wrong-task',taskId:'related-task'})
   }
   if(failed===1){
     assert.match(result,/Not executed: Error: ROUTER_OUTCOME_CONTINUATION_SCOPE/)
     assert.match(result,/only the Work task named by that result/)
     assert.doesNotMatch(result,/earlier attempt is unresolved/)
     assert.equal((await h.query('task.get',{taskId})).runSequence,1)
     assert.equal(readAttempt,false)
     failed++
     return call('resident_task_action',{...args,...continuation,operationId:'old-version',expectedControlRevision:args.expectedControlRevision+1})
   }
   if(failed===2){
     assert.match(result,/DYNAMIC_TASK_REVISION_STALE/)
     failed++
     return call('resident_task_action',{...args,operationId:'bare-reopen'})
   }
   if(failed===3){
     assert.match(result,/ROUTER_OUTCOME_CONTINUATION_REQUIRED/)
     assert.equal((await h.query('task.get',{taskId})).runSequence,1)
     assert.equal(readAttempt,false)
     failed++
     return call('resident_task_action',{...args,operationId:'reuse-old-source',sourceId:original.sourceId,messageVersion:original.messageVersion,
       handoff:'Verify the catalog record.'})
   }
   if(failed===4){
     assert.match(result,/ROUTER_OUTCOME_CONTINUATION_REQUIRED/)
     assert.equal((await h.query('task.get',{taskId})).runSequence,1)
     failed++
     const {sameGoal,...current}=args
     return call('resident_task_action',{...current,kind:'supplement',operationId:'supplement-old-source',sourceId:original.sourceId,
       messageVersion:original.messageVersion,handoff:'Verify the catalog record.'})
   }
   if(failed===5){
     assert.match(result,/ROUTER_OUTCOME_CONTINUATION_REQUIRED/)
     assert.equal((await h.query('task.get',{taskId})).runSequence,1)
     failed++
     return call('resident_task_action',{...args,...continuation,operationId:'current-result'})
   }
   assert.doesNotMatch(result,/ROUTER_OUTCOME_CONTINUATION|DYNAMIC_TASK_REVISION_STALE/)
   return settle()
 },{config:{globalRouter:true},strictModelDecisions:true})
 await h.receive(channelMessage('work-444',{text:'Verify the catalog record without changing external data.'}))
 await eventually(()=>completed,'same Work completed the follow-up read')
 await h.service.whenIdle()
 assert.equal(failed,6)
 assert.ok(readAttempt&&readVerified)
 assert.equal(workSessions.size,1)
 assert.equal((await h.query('task.get',{taskId})).runSequence,2)
 assert.equal(h.sent.length,0)
})
