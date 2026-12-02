import {routerCallNotStarted} from './router-preexecution-proof.js'

// Read-only model projection: no journal mutation and no synthetic toolResult.
// A fresh Pi prompt never executes these historical calls. Their unknown state
// remains explicit data so the Router can inspect the original Host receipts.
export function unresolvedRouterCalls(messages){
 const calls=new Map()
 for(const message of messages){
  if(message.role==='assistant'&&message.stopReason!=='aborted')for(const block of message.content??[])if(block.type==='toolCall')calls.set(block.id,block)
  if(message.role==='toolResult'&&calls.get(message.toolCallId)?.name===message.toolName)calls.delete(message.toolCallId)
 }
 return [...calls.values()]
}
export function projectInterruptedRouterCalls(messages){
 const results=new Set(messages.filter(message=>message.role==='toolResult').map(message=>JSON.stringify([message.toolCallId,message.toolName])))
 return messages.map(message=>{
  if(message.role!=='assistant'||!message.content?.some(block=>block.type==='toolCall'&&!results.has(JSON.stringify([block.id,block.name]))))return message
  return {...message,content:message.content.map(block=>block.type==='toolCall'&&!results.has(JSON.stringify([block.id,block.name]))?{type:'text',text:JSON.stringify({kind:'interrupted-tool-call',status:'unknown',callId:block.id,toolName:block.name,arguments:block.arguments})}:block)}
 })
}

const folded=value=>typeof value==='string'&&value.trim()===value&&value?value.normalize('NFKC').toUpperCase():null
const workPath=value=>{
 const path=folded(value)
 return path?.startsWith('WORK/')&&!/[\\:<>"|?*~\u0000-\u001f]/u.test(path)&&path.split('/').every(part=>part&&part!=='.'&&part!=='..'&&!/[. ]$/u.test(part))?path:null
}
function disjointFileSelection(importing,prior,args){
 if(importing){
  const oldPath=workPath(prior.path),newPath=workPath(args.path),oldName=folded(prior.name),newName=folded(args.name)
  // Path and destination name must both be distinct. Missing or ambiguous
  // arguments on an old call cannot prove independence.
  return !!(oldPath&&newPath&&oldName&&newName&&oldPath!==newPath&&oldName!==newName)
 }
 const paths=selection=>!selection?.artifactIds&&Array.isArray(selection?.reportedFiles)&&selection.reportedFiles.length
  ?selection.reportedFiles.map(file=>workPath(file?.path)):null
 const oldPaths=paths(prior.taskDelivery),newPaths=paths(args.taskDelivery)
 return !!(oldPaths?.every(Boolean)&&newPaths?.every(Boolean)&&oldPaths.every(path=>!newPaths.includes(path)))
}
export function disjointRouterFileCall(name,prior,args,{sameSource=false}={}){
 const importing=name==='resident_router_shared_import'
 const sourceBound=call=>typeof call?.sourceId==='string'&&call.sourceId.length>0&&Number.isSafeInteger(call.messageVersion)&&call.messageVersion>0
 return (importing||name==='resident_router_reply')&&sourceBound(prior)&&sourceBound(args)
  &&(sameSource&&!importing||prior.sourceId!==args.sourceId||prior.messageVersion!==args.messageVersion)
  &&disjointFileSelection(importing,prior,args)
}

/** Read only a fully committed, detached legacy Router journal. */
export async function independentlyVerifiedRouterFileEffect({agents,persistence,assertOpen,logger},conversationId,rotation,name,args,signal){
 if(rotation.state!=='published'||rotation.conversationId!==conversationId||agents.get(rotation.oldSessionId))return false
 let native
 try{native=await persistence.readNative(rotation.oldSessionId,{requireComplete:true,signal})}
 catch(error){signal?.throwIfAborted();logger?.warn?.(`router file recovery evidence unavailable: ${error.code??error.name}`);return false}
 assertOpen();signal?.throwIfAborted()
 if(agents.get(rotation.oldSessionId)||native.header.id!==rotation.oldSessionId||native.header.runtimeOwner!=='conversation-router'
  ||native.header.conversationId!==conversationId||native.header.generation!==rotation.oldGeneration)return false
 return independentRouterFileEffect(native,{name,args})
}

/** The rotation scope identifies candidates, not proven effects. */
export function independentRouterFileEffect({header,entries},{name,args}){
 const importing=name==='resident_router_shared_import'
 const taskId=importing?args.taskId:args.taskDelivery?.taskId
 if(!taskId||!args.sourceId)return false
 const byId=new Map(entries.map(e=>[e.id,e])),results=new Map(),admissions=new Map()
 for(const entry of entries){
  if(entry.type==='custom'&&entry.customType==='night.audit'&&entry.data?.domain==='admission'&&entry.data.kind==='admitted'){
   const p=entry.data.payload
   if(admissions.has(p.entryId))return false
   admissions.set(p.entryId,p)
  }
  if(entry.type==='message'&&entry.message.role==='toolResult'){
   const {toolName,toolCallId}=entry.message,key=JSON.stringify([toolName,toolCallId])
   if(!results.has(key))results.set(key,[])
   results.get(key).push(entry)
  }
 }
 const parent=(entry,predicate)=>{
  for(let current=byId.get(entry.parentId);current;current=byId.get(current.parentId))if(predicate(current))return current
 }
 for(const assistant of entries){
  if(assistant.type!=='message'||assistant.message.role!=='assistant')continue
  for(const call of assistant.message.content??[]){
   if(call.type!=='toolCall'||call.name!==name||!importing&&!call.arguments?.taskDelivery)continue
   const prior=call.arguments??{},otherTask=importing?prior.taskId:prior.taskDelivery.taskId
   if(otherTask&&otherTask!==taskId)continue
   if(!otherTask||prior.sourceId===args.sourceId&&prior.messageVersion===args.messageVersion)return false
   if(disjointRouterFileCall(name,prior,args))continue
   const paired=(results.get(JSON.stringify([name,call.id]))??[]).filter(e=>parent(e,p=>p.type==='message'&&p.message.role==='assistant')===assistant)
   if(paired.length!==1)return false
   const [result]=paired
   // A verified import is committed. A successful reply may only be queued.
   if(importing&&!result.message.isError&&result.message.details?.nativeResult?.value?.verified===true)continue
   const input=parent(assistant,e=>e.type==='custom_message'&&e.customType==='night.business-input'),packet=input&&admissions.get(input.id)
   if(!packet||packet.id!==input.details?.packetId||!routerCallNotStarted(entries,{sessionId:header.id,packetId:packet.id,assistant,call,result}))return false
  }
 }
 return true
}
