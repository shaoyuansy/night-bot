import {createSkillCommandInput,skillCommand,skillCommandAuditKinds} from './pi-skill-command-input.js'
import {z} from 'zod'
import {isDeepStrictEqual} from 'node:util'
import {snapshotJsonValue,deepFreeze} from '../native-values.js'

const text=z.strictObject({type:z.literal('text'),text:z.string()})
const image=z.strictObject({type:z.literal('image'),data:z.string(),mimeType:z.string().min(1)})
const packetSchema=z.strictObject({id:z.string().min(1),source:z.looseObject({kind:z.string().min(1)}),content:z.union([z.string(),z.array(z.union([text,image]))])})
const admittedSchema=z.strictObject({id:z.string().min(1),entryId:z.string().min(1)})
const cancelledSchema=z.strictObject({id:z.string().min(1),reason:z.string().min(1)})
export const admissionAuditKinds=Object.freeze({
 ...skillCommandAuditKinds,
 'admission/enqueued':value=>packetSchema.safeParse(value).success,
 'admission/enqueued-internal':value=>packetSchema.safeParse(value).success,
 'admission/admitted':value=>admittedSchema.safeParse(value).success,
 'admission/cancelled':value=>cancelledSchema.safeParse(value).success,
})
const fail=code=>Object.assign(new Error(code),{code})

/** A durable application delivery outbox, not an agent inbox or conversation.
 * Pi's public sendCustomMessage/steer/followUp own all model scheduling. Recovery
 * restores delivery facts only and never invokes a model or repeats an effect.
 */
export async function createBusinessAdmission({store,authorize,bindInternal,authorizeSkillCommand,measurePhase=(_phase,run)=>run()}) {
 if(store?.kind!=='pi-native'||typeof authorize!=='function')throw new TypeError('Native store and explicit admission authority required')
 const packets=new Map(),admitted=new Map(),inflight=new Set(),internalPackets=new Set(),cancelled=new Set()
 let tail=Promise.resolve(),failure,paused=false,pauseReason,current,closed=false,taskFinished=false
 const currentSteers=new Set()
 const healthy=()=>{if(failure)throw failure;if(closed)throw fail('PI_BUSINESS_ADMISSION_CLOSED')}
 const append=(kind,payload)=>store.appendAudit({version:1,domain:'admission',kind,payload})
 function restore(receipt){
  if(receipt.domain!=='admission')return
  if(receipt.kind==='enqueued'||receipt.kind==='enqueued-internal'){
   const packet=deepFreeze(packetSchema.parse(receipt.payload)),prior=packets.get(packet.id)
   if(prior&&!isDeepStrictEqual(prior,packet))throw fail('PI_BUSINESS_ADMISSION_ID_CONFLICT')
   packets.set(packet.id,packet)
   if(receipt.kind==='enqueued-internal')internalPackets.add(packet.id)
  }else if(receipt.kind==='admitted'){
   const ack=admittedSchema.parse(receipt.payload)
   if(!packets.has(ack.id)||admitted.has(ack.id))throw fail('PI_BUSINESS_ADMISSION_ACK_INVALID')
   admitted.set(ack.id,ack.entryId)
  }else if(receipt.kind==='cancelled'){
   const ack=cancelledSchema.parse(receipt.payload)
   if(!packets.has(ack.id)||admitted.has(ack.id)||cancelled.has(ack.id))throw fail('PI_BUSINESS_ADMISSION_ACK_INVALID')
   cancelled.add(ack.id)
  }
 }
 for(const receipt of await store.readAudit())restore(receipt)
 const commands=await createSkillCommandInput({store,lookupPacket:id=>packets.get(id),authorize:async(packet,name)=>!internalPackets.has(packet.id)&&await authorize(packet)===true&&typeof authorizeSkillCommand==='function'&&await authorizeSkillCommand(packet,name)===true})
 for(const id of packets.keys())if(commands.has(id)&&(admitted.has(id)||cancelled.has(id)))throw fail('PI_BUSINESS_ADMISSION_ACK_INVALID')
 const serialize=action=>{const operation=tail.then(()=>{healthy();return action()});tail=operation.catch(()=>{});return operation}
 const commit=async()=>{try{await store.commit()}catch(cause){failure??=cause;throw failure}}
 const indexInputs=()=>{
  const byId=new Map()
  for(const entry of store.manager.getEntries()){
   if(entry.type!=='custom_message'||entry.customType!=='night.business-input')continue
   const id=entry.details?.packetId
   byId.set(id,byId.has(id)?null:entry)
  }
  return byId
 }
 const findEntry=(byId,packet)=>{
  const entry=byId.get(packet.id)
  if(entry===null)throw fail('PI_BUSINESS_ADMISSION_DUPLICATE_ENTRY')
  if(entry&&(!isDeepStrictEqual(entry.details,{packetId:packet.id,source:packet.source})||!isDeepStrictEqual(entry.content,packet.content)))throw fail('PI_BUSINESS_ADMISSION_ENTRY_CONFLICT')
  return entry
 }
 if(admitted.size){
  const byId=indexInputs()
  for(const [id,entryId]of admitted){if(findEntry(byId,packets.get(id))?.id!==entryId)throw fail('PI_BUSINESS_ADMISSION_ACK_INVALID')}
 }
 const acknowledge=()=>measurePhase('input-acknowledge',async()=>{
  healthy();const acknowledgements=[]
  let byId
  for(const packet of packets.values())if(!admitted.has(packet.id)&&!cancelled.has(packet.id)){
   const entry=findEntry(byId??=indexInputs(),packet)
   if(entry){const ack={id:packet.id,entryId:entry.id};append('admitted',ack);acknowledgements.push(ack)}
  }
  await commit()
  for(const ack of acknowledgements){
   admitted.set(ack.id,ack.entryId)
   if(currentSteers.delete(ack.id))current.messages.push(packets.get(ack.id))
  }
 })
 async function enqueue(input,internal=false){
   const packet=deepFreeze(packetSchema.parse(snapshotJsonValue(input)))
   return serialize(async()=>{
    if(!internal&&await authorize(packet)!==true)throw fail('PI_BUSINESS_ADMISSION_DENIED')
    const previous=packets.get(packet.id)
    if(previous){if(!isDeepStrictEqual(previous,packet))throw fail('PI_BUSINESS_ADMISSION_ID_CONFLICT');return {id:packet.id,duplicate:true,admitted:admitted.has(packet.id)||commands.status(packet.id)==='admitted'}}
    append(internal?'enqueued-internal':'enqueued',packet)
    const retire=taskFinished&&internal&&packet.source.kind==='job-completion'
    if(retire)append('cancelled',{id:packet.id,reason:taskStopReason})
    await commit();packets.set(packet.id,packet);if(internal)internalPackets.add(packet.id);if(retire)cancelled.add(packet.id)
    return {id:packet.id,duplicate:false,admitted:false}
   })
 }
 // This constructor callback receives the producer capability. It is never
 // exposed on the actor's public outbox, nor selected by self-reported source.
 if(bindInternal!==undefined){if(typeof bindInternal!=='function')throw new TypeError('Internal publisher receiver required');bindInternal(input=>enqueue(input,true))}
 const taskStopReason='task-result-committed'
 const finishTaskRun=session=>{
   healthy();taskFinished=true;paused=true;session.clearQueue()
   return serialize(async()=>{
    await acknowledge()
    const ids=[...internalPackets].filter(id=>packets.get(id).source.kind==='job-completion'&&!admitted.has(id)&&!cancelled.has(id))
    for(const id of ids)append('cancelled',{id,reason:taskStopReason})
    await commit();for(const id of ids)cancelled.add(id)
    return ids
   })
 }
 return {
  enqueue:input=>enqueue(input),
  has:id=>packets.has(id),
  status:id=>commands.status(id)??(admitted.has(id)?'admitted':cancelled.has(id)?'cancelled':packets.has(id)?'pending':undefined),
  bindSession:(session,options)=>commands.bindSession(session,options),
  lookupCommandEntry:entryId=>commands.lookupEntry(entryId),
  lookupPacket:id=>packets.has(id)?structuredClone(packets.get(id)):undefined,
  pending:()=>[...packets.keys()].filter(id=>!admitted.has(id)&&!cancelled.has(id)&&commands.status(id)!=='admitted'),
  current:()=>current===undefined?undefined:structuredClone(current),
  pause(reason){healthy();paused=true;pauseReason=reason},
  resume(){healthy();paused=false;pauseReason=undefined},
  get paused(){return paused},
  beforeRequest:()=>serialize(async()=>{if(paused)throw pauseReason??fail('PI_BUSINESS_ADMISSION_PAUSED');await acknowledge();await commands.beforeRequest()}),
  // Host-only task result boundary. Pi's terminate ends a tool turn, but its
  // AgentSession otherwise restarts queued follow-ups after agent_end. Clear
  // that ephemeral queue before returning the result, retaining all business
  // inputs and terminal job facts in the durable ledger. Only authenticated
  // internal job notices are retired; user supplements remain pending.
  finishTaskRun,
  cancelPending(reason='user'){
   return serialize(async()=>{
    if(typeof reason!=='string'||!reason)throw new TypeError('Cancellation reason required')
    await acknowledge()
    const ids=[...packets.keys()].filter(id=>!admitted.has(id)&&!cancelled.has(id)&&!commands.has(id))
    for(const id of ids)append('cancelled',{id,reason})
    await commit();for(const id of ids)cancelled.add(id)
    return ids
   })
  },
  cancelInternal(id,reason){
   return serialize(async()=>{
    if(!internalPackets.has(id)||inflight.has(id))throw fail('PI_INTERNAL_CANCEL_DENIED')
    await acknowledge()
    if(admitted.has(id)||cancelled.has(id))return
    append('cancelled',{id,reason});await commit();cancelled.add(id)
   })
  },
  async deliver(session,id,{deliverAs='steer',beforeDeliver,onlyWhileStreaming=false,appendToCurrent=false}={}){
   healthy();if(taskFinished&&internalPackets.has(id)&&packets.get(id)?.source.kind==='job-completion')return {id,retired:true};if(paused)throw pauseReason??fail('PI_BUSINESS_ADMISSION_PAUSED')
   if(!['steer','followUp'].includes(deliverAs))throw fail('PI_BUSINESS_ADMISSION_MODE_INVALID')
   const packet=packets.get(id);if(!packet)throw fail('PI_BUSINESS_ADMISSION_MISSING')
   if(cancelled.has(id))throw fail('PI_BUSINESS_INPUT_CANCELLED')
   // A previous process may have committed the SDK entry before its caller saw
   // the acknowledgment. Repair only the business receipt, never redeliver it.
   await serialize(acknowledge)
   if(admitted.has(id)||inflight.has(id))return {id,duplicate:true}
   if(!internalPackets.has(id)&&await authorize(packet)!==true)throw fail('PI_BUSINESS_ADMISSION_DENIED')
   healthy();if(taskFinished&&internalPackets.has(id)&&packets.get(id)?.source.kind==='job-completion')return {id,retired:true};if(paused)throw pauseReason??fail('PI_BUSINESS_ADMISSION_PAUSED')
   if(admitted.has(id)||inflight.has(id))return {id,duplicate:true}
   if(commands.status(id)==='admitted')return {id,duplicate:true,admitted:true}
   if(commands.has(id))throw fail('PI_SKILL_COMMAND_UNCERTAIN')
   inflight.add(id)
   try{
    await beforeDeliver?.(structuredClone(packet))
    if(beforeDeliver&&!internalPackets.has(id)&&await authorize(packet)!==true)throw fail('PI_BUSINESS_ADMISSION_DENIED')
    healthy();if(paused)throw pauseReason??fail('PI_BUSINESS_ADMISSION_PAUSED')
    if(cancelled.has(id))throw fail('PI_BUSINESS_INPUT_CANCELLED')
    const command=!internalPackets.has(id)?skillCommand(packet):undefined
    if(onlyWhileStreaming&&!session.isStreaming)return {id,deferred:true}
    if(!onlyWhileStreaming){currentSteers.clear();current={id,messages:[structuredClone(packet)]}}
    if(appendToCurrent&&(!onlyWhileStreaming||!current||command))throw fail('PI_BUSINESS_ADMISSION_MODE_INVALID')
    if(command){
     if(typeof authorizeSkillCommand!=='function')throw fail('PI_SKILL_COMMAND_DENIED')
     commands.bindSession(session)
     return await commands.deliver(packet,command,{deliverAs})
    }
    if(appendToCurrent)currentSteers.add(id)
    await session.sendCustomMessage({customType:'night.business-input',content:packet.content,display:false,details:{packetId:id,source:packet.source}},{triggerTurn:true,deliverAs})
    await serialize(acknowledge)
    return {id,duplicate:false,admitted:admitted.has(id)}
   }finally{inflight.delete(id)}
  },
  async close(){paused=true;await commands.close();await tail;closed=true},
 }
}
