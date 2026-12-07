import {isDeepStrictEqual} from 'node:util'
import {conversationSource} from '../channels/message-safety.js'
import {ROUTER_HANDOFF_POLICY} from '../channels/router-handoff.js'
// Model view only. SQL and Pi retain the original source/actions/effect receipts.
// In particular, never copy audit histories and mutable scheduling queues here.
const fields=['taskId','sessionId','ownerActorId','groupId','conversationId','title','objective','request','requirements','requirementRevision','contextRevision','controlRevision','leaseEpoch','status','control','sourceRefs','dependencies','archiveRestore','milestone']
export const sourceOnlyTaskInput=task=>task?.metadata?.routerInputPolicy==='source-only-v1'
export const routerHandoffTaskInput=task=>task?.metadata?.routerInputPolicy===ROUTER_HANDOFF_POLICY
const routerHandoffSourceFields=['sourceId','messageId','version','actorId','actorRole','senderId','senderName','channelId','channelType','groupId','conversationId','channel','timestamp','authorizationRevoked','archiveRestoreHold']
const verifiedSourceFields=['sourceId','messageId','version','actorId','actorRole','senderId','senderName','channelId','channelType','mentionedAgent','mentions','groupId','conversationId','channel','text','timestamp','resources','quote','authorizationRevoked','triageHold','archiveRestoreHold','platformFlags']
const project=(value,keys)=>Object.fromEntries(keys.filter(key=>value[key]!==undefined).map(key=>[key,value[key]]))

const dependencyArtifact=({evaluation,state})=>{
 const material=evaluation?.materialReview
 return state==='satisfied'&&evaluation?.decision==='satisfied'&&typeof material?.path==='string'
  &&/^[a-f0-9]{64}$/.test(material.sha256)?{path:material.path,sha256:material.sha256}:undefined
}
const peerMessages=input=>(input.wakes??[]).filter(item=>item.kind==='task.peer.message'&&item.payload.targetRequirementRevision===input.task.requirementRevision).map(item=>project(item.payload,['senderTaskId','senderRole','messageId','text']))
const peerRequestDecisions=input=>(input.wakes??[]).filter(item=>item.kind==='task.peer.decision'
  &&item.payload.targetRequirementRevision===input.task.requirementRevision&&item.payload.targetControlRevision===input.task.controlRevision)
  .map(item=>project(item.payload,['requestId','eventId','kind','peerTaskId','reason']))
const jobReconciliations=audit=>audit.filter(row=>row.domain==='job'&&row.kind==='reconciled').map(({payload:p})=>({jobId:p.jobId,toolCall:p.toolCall,outcome:p.outcome,exitStatus:p.exitStatus,producerObservation:p.producerObservation,partialEffectsPossible:true,noReplay:true,evidence:p.evidence}))
export function executionTaskBrief(task){
 if(!task)return task
 const brief=Object.fromEntries(fields.filter(key=>task[key]!==undefined).map(key=>[key,task[key]]))
 if(sourceOnlyTaskInput(task)||routerHandoffTaskInput(task)){
  for(const key of ['title','objective','request','requirements'])delete brief[key]
  brief.inputPolicy=task.metadata.routerInputPolicy
  if(sourceOnlyTaskInput(task)&&task.metadata.routerSourceSelection)brief.sourceSelection=task.metadata.routerSourceSelection
  if(brief.dependencies)brief.dependencies=brief.dependencies.map(edge=>{
   const {condition,evaluation,...facts}=edge,verifiedArtifact=dependencyArtifact(edge)
   return verifiedArtifact?{...facts,verifiedArtifact}:facts
  })
 }
 if(task.metadata?.routerOwned){
  for(const key of ['groupId','conversationId','ownerActorId','sourceRefs'])delete brief[key]
  if(brief.dependencies)brief.dependencies=brief.dependencies.map(({conversationId,authorization,authorizationSourceId,authorizationSourceVersion,...facts})=>facts)
 }
 if(task.metadata?.work)brief.work=project(task.metadata.work,['id','role','reportsFinal'])
 return brief
}
export function executionContext(input,audit=[]){
 const admitted=new Set(audit.filter(row=>row.domain==='admission'&&row.kind==='admitted').map(row=>row.payload.id))
 const prior=[]
 for(const row of audit){
  if(row.domain!=='admission'||!['enqueued','enqueued-internal'].includes(row.kind)||!admitted.has(row.payload.id)||row.payload.source?.kind!=='task-input')continue
  try{prior.push(JSON.parse(row.payload.content[0].text))}catch{}
 }
 const projectSource=source=>{
  if(routerHandoffTaskInput(input.task)){
   const modelSource=project(source,routerHandoffSourceFields)
   // Already accepted historical Web/private answers have no Router handoff.
   if(!source.authorizationRevoked&&!source.archiveRestoreHold&&['web','private'].includes(source.channel)
     &&input.task.humanRequests?.some(reply=>reply.status==='answered'&&reply.replyChannel===source.channel&&reply.sourceId===source.sourceId
       &&reply.actorId===source.actorId&&reply.reply===source.text&&reply.requirementRevision===input.task.requirementRevision&&reply.controlRevision===input.task.controlRevision))modelSource.text=source.text
   return conversationSource(modelSource)
  }
  return sourceOnlyTaskInput(input.task)?conversationSource(project(source,verifiedSourceFields)):conversationSource(source)
 }
 const seenSources=new Map(prior.flatMap(body=>(body.sources??[]).map(source=>[source.sourceId,source.version])))
 const sources=(input.sources??[]).filter(source=>!seenSources.has(source.sourceId)||seenSources.get(source.sourceId)!==source.version).map(({stages,...source})=>projectSource(source))
 // Review inputs must retain the exact original candidates even when previously seen.
 const selected=input.humanReview||input.dialogue?(input.sources??[]).map(({stages,...source})=>projectSource(source)):sources
 const ids=new Set(selected.map(source=>source.sourceId))
 const last=prior.at(-1),revision=last?.task?.contextRevision??-1
 const updates=(input.task?.supplements??[]).filter(item=>item.contextRevision>revision&&(item.requirementRevision===undefined||item.requirementRevision===input.task.requirementRevision)).map(({id,text,contextRevision})=>({id,text,contextRevision}))
 if(input.task?.currentInput&&!updates.some(row=>row.id===input.task.currentInput.id)&&!prior.some(body=>body.currentInput?.id===input.task.currentInput.id||body.supplement?.messageId===input.task.currentInput.id||body.updates?.some(row=>row.id===input.task.currentInput.id)))updates.push(input.task.currentInput)
 const usesHandoff=routerHandoffTaskInput(input.task)
 const admittedHandoffs=new Set(prior.flatMap(body=>(body.handoffs??[]).map(item=>item.id)))
 const handoffs=usesHandoff?(input.task.metadata.routerHandoffs??[]).filter(row=>!admittedHandoffs.has(row.id)
   &&row.requirementRevision===input.task.requirementRevision&&row.contextRevision<=(input.task.contextRevision??0))
   .map(row=>project(row,['id','sourceId','messageVersion','requirementRevision','contextRevision','text'])):[]
 const directInput=input.task?.currentInput
 const directSource=usesHandoff&&directInput&&(input.sources??[]).find(source=>source.channel==='web'&&source.sourceId===directInput.sourceId
   &&source.version===directInput.messageVersion&&source.requestIdentity?.action)
 const admittedUpdates=new Set(prior.flatMap(body=>(body.updates??[]).map(row=>row.id)))
 const directUpdates=usesHandoff?(input.task.supplements??[]).flatMap(row=>{
   const origin=row.webTaskInput
   if(!origin||admittedUpdates.has(row.id)||row.requirementRevision!==input.task.requirementRevision||origin.controlRevision!==input.task.controlRevision)return []
   const source=(input.sources??[]).find(source=>source.channel==='web'&&source.sourceId===origin.sourceId&&source.version===origin.messageVersion
     &&source.text===row.text&&!source.authorizationRevoked&&!source.archiveRestoreHold&&source.requestIdentity?.kind==='task-input'&&source.requestIdentity.action?.taskId===input.task.taskId)
   return source?[{id:row.id,text:row.text,sourceId:origin.sourceId,messageVersion:origin.messageVersion}]:[]
 }):[]
 if(directSource&&updates.some(row=>row.id===directInput.id)&&!directUpdates.some(row=>row.id===directInput.id))directUpdates.push(project(directInput,['id','sourceId','messageVersion','text']))
 const continuationNotes=(input.wakes??[]).flatMap(({kind,payload})=>
  ['task.reopen','router.self-check.resume','router.schedule.resume'].includes(kind)&&payload?.routerContinuation
    &&payload.requirementRevision===input.task.requirementRevision&&payload.controlRevision===input.task.controlRevision
    &&payload.contextRevision===(input.task.contextRevision??0)
    ?[payload.routerContinuation]:[])
 const continuation=continuationNotes.length?{routerContinuation:continuationNotes}:{}
 const peers=input.peers===undefined?{}:{peers:input.peers}
 const materials=input.materials?.filter(item=>ids.has(item.sourceId)).map(item=>usesHandoff
   ? {...project(item,['taskId','sourceId','messageId','version','actorId']),
     resources:item.resources?.map(({value,...resource})=>({...resource,...value?.file?{file:value.file}:{}}))}
   : conversationSource(item))
 if(input.task.metadata?.routerOwned&&!input.humanReview&&!input.dialogue){
  return {task:executionTaskBrief(input.task),sources:[],materials:(materials??[]).flatMap(item=>item.resources??[]).map(
   ({resource,...item})=>({...project(item,['status','reason','path','bytes','sha256','file']),...resource?project(resource,['type','name','fileName','mediaType']):{}})),
   updates:directUpdates.map(({sourceId,messageVersion,...value})=>value),
   handoffs:handoffs.map(({sourceId,messageVersion,...value})=>value),
   ...continuation,...peers,peerMessages:peerMessages(input),peerRequestDecisions:peerRequestDecisions(input),blockers:input.blockers,jobReconciliations:jobReconciliations(audit)}
 }
 return {task:executionTaskBrief(input.task),sources:selected,materials,updates:usesHandoff?directUpdates:sourceOnlyTaskInput(input.task)?[]:updates,
  ...(usesHandoff?{handoffs}:{}),...continuation,...peers,...(input.task.metadata?.work?{peerMessages:peerMessages(input),peerRequestDecisions:peerRequestDecisions(input)}:{}),dialogue:input.dialogue,humanReview:input.humanReview,blockers:input.blockers,
  jobReconciliations:jobReconciliations(audit)}
}

/** The journal is the authority for an already enqueued packet, even if the
 * current projection/formatter/material descriptors have since changed. */
export function retainExecutionPacket(packet,retained){
 if(!retained)return packet
 if(retained.id!==packet.id||retained.source?.kind!=='task-input'||!isDeepStrictEqual(retained.source.taskSession,packet.source.taskSession))throw Object.assign(new Error('TASK_LIVE_SUPPLEMENT_ENTRY_CONFLICT'),{code:'TASK_LIVE_SUPPLEMENT_ENTRY_CONFLICT'})
 packet.source=structuredClone(retained.source);packet.content=structuredClone(retained.content)
 return packet
}
