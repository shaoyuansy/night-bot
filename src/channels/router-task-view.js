import {progressGoalKey} from './router-external-progress.js'
import {projectTaskClosure} from '../tasks/lifecycle-status.js'
// Model-facing projection only. Durable tasks and command receipts remain complete.
// A summary is never evidence for dependency acceptance or a replacement for the
// source/task version fences enforced by the host.
const pick=(value,keys)=>Object.fromEntries(keys.filter(key=>value?.[key]!==undefined).map(key=>[key,structuredClone(value[key])]))
const identity=['taskId','groupId','conversationId','sessionId','ownerActorId','status','control','drained','dependenciesReady','restartRecoveryEligible','requirementRevision','controlRevision','contextRevision','arrangementRevision','runSequence','leaseEpoch','createdAt','updatedAt','archivedAt']
export function routerTaskSummary(task){
  if(!task)return task
  task=projectTaskClosure(task)
  const value=pick(task,[...identity,'closeKind','closedAt']),truncated=[]
  const preview=(text,path,max=512)=>{if(typeof text!=='string')return text;if(text.length<=max)return text;truncated.push(path);return text.slice(0,max)+'…'}
  const list=(items,path,map=x=>x,limit=5)=>{if(!Array.isArray(items))return undefined;if(items.length>limit)truncated.push(path);return items.slice(0,limit).map(map)}
  for(const key of ['title','objective'])if(task[key]!==undefined)value[key]=preview(task[key],key)
  if(task.requirements!==undefined)value.requirements=list(task.requirements,'requirements',(x)=>preview(x,'requirements[]',256))
  if(task.sourceRefs!==undefined){value.sourceRefs=list(task.sourceRefs,'sourceRefs');value.sourceCount=task.sourceRefs.length}
  if(task.completion===null)value.completion=null
  else if(task.completion){
    value.completion={...pick(task.completion,['at','goalDeliveredAt','internalSettledAt','commandId','runSequence','requirementRevision','controlRevision','contextRevision','leaseEpoch']),summary:preview(task.completion.summary,'completion.summary'),
      resultAvailable:!!task.completion.result}
  }
  if(task.lastRouterContinuation?.goalKey===progressGoalKey(task))value.lastRouterContinuation=pick(task.lastRouterContinuation,['stepId','at','runSequence'])
  if(task.internalReviewEvidence?.length)value.internalReviewEvidence=task.internalReviewEvidence.slice(-5)
  if(task.lastDecision)value.lastDecision={...pick(task.lastDecision,['action','at','requirementRevision','controlRevision']),summary:preview(task.lastDecision.summary,'lastDecision.summary')}
  if(task.inspection)value.inspection=pick(task.inspection,['pending','reason','at','leaseEpoch','resolvedAt','resolvedOperationId','waitingSince','nextCheckAt','review'])
  if(task.technicalFailure)value.technicalFailure=pick(task.technicalFailure,['code','phase','stopReason','providerReason'])
  if(task.closeReason)value.closeReason=preview(task.closeReason,'closeReason')
  if(task.providerRecovery)value.providerRecovery={...pick(task.providerRecovery,['attempts','requirementRevision','controlRevision','nextAttemptAt','exhausted']),failure:pick(task.providerRecovery.failure,['code','kind'])}
  if(task.archiveRestore)value.archiveRestore=pick(task.archiveRestore,['reviewRequired'])
  if(task.restartRecoveryOperations){value.restartRecoveryOperations=list(task.restartRecoveryOperations,'restartRecoveryOperations');value.restartRecoveryOperationCount=task.restartRecoveryOperations.length}
  if(task.humanRequests){const pending=task.humanRequests.filter(row=>row.status==='waiting-reply');value.pendingQuestions=list(pending,'pendingQuestions',row=>({...pick(row,['requestId','status','requirementRevision','contextRevision','controlRevision']),question:preview(row.question,'pendingQuestions[].question')}));value.pendingQuestionCount=pending.length}
  return {...value,projection:'summary',detailAvailable:true,...truncated.length?{truncatedFields:[...new Set(truncated)]}:{}}
}
// This is a recorded claim for the current task version, not a fresh
// liveness probe or evidence that the current caller acquired the claim.
export function currentTaskClaim(task){
  if(!task||task.drained!==false||task.recovering||task.archivedAt||task.status!=='active'||task.control!=='active'
    ||!Number.isSafeInteger(task.leaseEpoch)||task.leaseEpoch<1||!task.leaseClaimedAt
    ||task.claimRequirementRevision!==task.requirementRevision||task.claimControlRevision!==task.controlRevision
    ||task.claimContextRevision!==(task.contextRevision??0))return null
  return pick(task,['runSequence','leaseEpoch','leaseClaimedAt','requirementRevision','controlRevision','contextRevision'])
}
export function observeContinuationClaim(receipt,task){
  const prior=receipt?.result?.task
  if(!prior||!(receipt.replayed===true||receipt.result.status==='already-continued')
    ||!prior.sessionId||task?.taskId!==prior.taskId||task.sessionId!==prior.sessionId
    ||progressGoalKey(task)!==progressGoalKey(prior))return receipt
  const claim=currentTaskClaim(task)
  return claim?{...receipt,observedContinuationClaim:claim}:receipt
}
export function routerTaskReceipt(receipt,{continuation=false}={}){
  if(!receipt?.result)return receipt
  const {observedContinuationClaim,...base}=receipt
  const result={...receipt.result}
  if(continuation&&result.task){
    // A stored Router operation can return through a new command ID without replayed=true.
    // No authoritative replay marker only proves a recorded receipt, not a fresh action.
    const existing=receipt.replayed===true||result.status==='already-continued'
    result.continuationEvidence={receipt:existing?'existing':'recorded',
      ...typeof result.wakeId==='string'?{recordedWakeId:result.wakeId}:{},
      ...existing&&observedContinuationClaim?{taskClaimBeforeAction:observedContinuationClaim}:{}}
  }
  if(result.task)result.task=routerTaskSummary(result.task)
  if(Array.isArray(result.tasks))result.tasks=result.tasks.map(routerTaskSummary)
  return {...base,result}
}
