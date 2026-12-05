import {STANDING_TOPIC} from './standing-instructions.js'
import {isDeepStrictEqual} from 'node:util'
import {hash,checkedText,checkedMemoryContent,isStructuredMemory} from './format.js'
import {memoryScope} from './scope.js'
import {failure} from '../runtime/files.js'

export async function reconcileCompletion(memory,agent,proof,args,validate){
 if(args.topic===STANDING_TOPIC)throw failure('MEMORY_TASK_REVIEW_SCOPE_INVALID')
 const {task,event}=proof
 const reason=checkedText(args.reason),channel=memory.host.get('channels')?.groupContext(task.groupId)
 const binding=structuredClone(channel?.memoryBinding)
 const check=async()=>{
  await validate()
  const ports=memory.officialActors.get(agent)
  if(!ports||!ports.isLive(agent)||!await memory.binding(agent)||await ports.authorizeWrite?.(agent,args)!==true)throw failure('MEMORY_READ_ONLY')
  for(const source of proof.sources)memory.channelSourceContext(source)
  if(!binding||!isDeepStrictEqual(binding,memory.host.get('channels')?.groupContext(task.groupId)?.memoryBinding))throw failure('MEMORY_CHANNEL_SOURCE_INVALID')
 }
 await check()
 const scope=memoryScope({...binding,actorId:memory.actorId(agent)},{},true)
 const reconciliation={id:hash(JSON.stringify([task.sessionId??task.taskId,event.id,args.topic,args.key])),inputHash:hash(JSON.stringify({taskId:args.taskId,completionEventId:args.completionEventId,topic:args.topic,key:args.key,expectedRevision:args.expectedRevision,decision:args.decision,reason,content:args.content?{summary:args.content.summary,why:args.content.why,howToApply:args.content.howToApply,clues:args.content.clues}:null,title:args.title,indexSummary:args.indexSummary}))}
 const source=args.decision==='keep'?undefined:{sessionId:task.sessionId??task.taskId,messageId:event.id,quoteSha256:hash(JSON.stringify(event.result??null)),observedAt:event.recordedAt}
 const provenance=args.decision==='keep'?undefined:{...memory.provenance({task}),memoryReview:{kind:'task-completion',completionEventId:event.id,requirementRevision:task.requirementRevision,controlRevision:task.controlRevision,sourceRefs:proof.sources.map(source=>({sourceId:source.sourceId,messageVersion:source.version})),resultSha256:hash(JSON.stringify(event.result??null)),reason}}
 return reconcileMemory(memory,scope,args,{check,reconciliation,source,provenance})
}

export async function reconcileMemory(memory,scope,args,{check,reconciliation,source,provenance,router=false,sharedOnly=false}){
 if(!['keep','update','delete'].includes(args.decision)||!Number.isSafeInteger(args.expectedRevision)||args.expectedRevision<(router&&args.decision==='update'&&args.content?0:1))throw failure('MEMORY_RECONCILIATION_INVALID')
 const editingIndex=args.title!==undefined||args.indexSummary!==undefined
 if((editingIndex||args.content!==undefined)&&args.decision!=='update'||args.decision==='update'&&!editingIndex&&args.content===undefined)throw failure('MEMORY_RECONCILIATION_INVALID')
 const receipt=await memory.store.reconciliationReceipt(scope,reconciliation.id)
 if(receipt&&receipt.inputHash!==reconciliation.inputHash)throw failure('MEMORY_RECONCILIATION_CONFLICT')
 const prior=(await memory.store.read(scope,{topic:args.topic,key:args.key,includeSources:true})).entries[0]
 if(sharedOnly&&(prior?.instructionScope||prior?.context?.subject?.kind==='actor'))throw failure('MEMORY_WORK_SHARED_ONLY')
 if(!prior&&!receipt&&args.expectedRevision!==0)throw failure('MEMORY_NOT_FOUND')
 if(!receipt&&(prior?.revision??0)!==args.expectedRevision)throw failure('MEMORY_REVISION_CONFLICT')
 // Keep is a semantic decision retained in the official Pi tool journal, not a
 // new version or a claim that any memory was written.
 if(args.decision==='keep'){await check();const latest=(await memory.store.read(scope,{topic:args.topic,key:args.key})).entries[0];if(latest?.revision!==prior.revision)throw failure('MEMORY_REVISION_CONFLICT');return {ok:true,persisted:false,decision:'keep',revision:prior.revision}}
 let result,text,context
 if(args.decision==='update'){
  if(args.content){
   text=checkedMemoryContent(args.content)
   // Completion evidence must not masquerade as a human quote or widen scope.
   const priorContext=prior?.context
   const content={summary:args.content.summary,why:args.content.why,howToApply:args.content.howToApply,...args.content.clues===undefined?{}:{clues:args.content.clues}}
   context=priorContext?.version===3||router&&priorContext?.version===2
    ?{version:3,subject:priorContext.subject,evidence:priorContext.evidence,...content}
    :router?priorContext:undefined
   if(!router&&priorContext&&priorContext.version!==3)throw failure('MEMORY_RECONCILIATION_CONTEXT_UNSUPPORTED')
  }
  if(!receipt&&!args.content&&!isStructuredMemory(prior.text))throw failure('MEMORY_STRUCTURE_REQUIRED')
  if(!receipt)result=await memory.store.remember(scope,{topic:args.topic,key:args.key,title:args.title,indexSummary:args.indexSummary,expectedRevision:args.expectedRevision,text,content:args.content,context,source,originSource:prior?.originSource??prior?.source,provenance,...prior?.expiresAt?{expiresAt:prior.expiresAt}:{},validate:check,reconciliation})
 }else if(!receipt)result=await memory.store.forget(scope,{topic:args.topic,key:args.key,expectedRevision:args.expectedRevision,source,validate:check,reconciliation,...router?{provenance}:{}})
 try{
  await check()
  const read=await memory.store.read(scope,{topic:args.topic,key:args.key,includeSources:true}),saved=read.entries[0]
  if(args.decision==='delete'?!!saved:!saved||saved.revision!==args.expectedRevision+1||saved.source.messageId!==source.messageId||args.content&&(saved.text!==text||!isDeepStrictEqual(saved.context,context)))throw failure('MEMORY_WRITE_UNCONFIRMED')
  let row
  if(editingIndex){
   const index=await memory.store.index(scope,{topic:args.topic})
   row=index.entries.find(row=>row.id===saved.id)
   if(read.revision!==index.revision||!row||args.title!==undefined&&row.title!==args.title.trim()||args.indexSummary!==undefined&&row.summary!==args.indexSummary.trim())throw failure('MEMORY_WRITE_UNCONFIRMED')
  }
  if(args.topic==='experience'&&(args.decision==='delete'||args.content))await memory.host.get('reflection')?.forget(scope,args.key)
  return {...result,...receipt?{duplicate:true}:{},ok:true,persisted:true,decision:args.decision,...saved?{entry:row?{...saved,title:row.title,indexSummary:row.summary,path:row.path}:saved}:{}}
 }catch(cause){throw Object.assign(failure('MEMORY_WRITE_UNCONFIRMED'),{committed:true,cause})}
}
