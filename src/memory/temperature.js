import {join} from 'node:path'
import {lstat} from 'node:fs/promises'
import {atomicWrite,readRegular,withLock,failure} from '../runtime/files.js'
import {hash} from './format.js'
import {memoryScope} from './scope.js'
import {installedSkills,skillIdentity} from './skill-inventory.js'

export const HOT_PERIOD_MS=15*24*60*60*1000
export const memoryTemperatureId=id=>'memory:'+hash(id)
export const learnedTemperatureId=(key,value)=>'learned:'+hash(value?.temperatureKey??key)
export const installedTemperatureId=id=>'installed:'+id
const scope=memoryScope({actorId:'host'})
const snapshots=new WeakMap()
const file=store=>join(store.directory(scope),'temperature.json')
const maxTime=(...values)=>Math.max(0,...values.map(value=>typeof value==='string'?Date.parse(value):value).filter(Number.isFinite))
export const resourceTemperature=(snapshot,id,dates,now=Date.now(),bodyUpdatedAt)=>{
 const initial=snapshot?.initial?.[id]??maxTime(...dates)
 const manual=snapshot?.manual?.[id],reactivated=snapshot?.reactivated?.[id]
 if(manual?.state==='cold'&&manual.at>=maxTime(initial,reactivated))return 'cold'
 const last=maxTime(initial,bodyUpdatedAt,reactivated,manual?.state==='hot'?manual.at:undefined)
 const clock=snapshot?.checkedAt??now
 return last&&last>=clock-HOT_PERIOD_MS?'hot':'cold'
}
export const memoryTemperature=(snapshot,entry,now)=>resourceTemperature(snapshot,memoryTemperatureId(entry.id),[entry.createdAt],now,entry.bodyUpdatedAt)
export const learnedCreation=entry=>entry?.createdAt??entry?.updatedAt
export function readTemperature(store){
 if(!snapshots.has(store))snapshots.set(store,readSnapshot(store))
 return snapshots.get(store)
}
async function readSnapshot(store){
 let value
 try{value=JSON.parse(await readRegular(file(store))??'null')}catch{return null}
 return value?.version===2&&Number.isSafeInteger(value.checkedAt)?value:null
}
async function changeSnapshot(store,change){
 return withLock(file(store)+'.lock',async()=>{
  const prior=await readSnapshot(store)
  const next=await change(prior)
  if(next!==prior)await atomicWrite(file(store),JSON.stringify(next)+'\n')
  snapshots.set(store,Promise.resolve(next))
  return next
 })
}
export async function skillTemperature(snapshot,skill,filePath,paths,learnedCreatedAt,temperatureKey){
 if(skill.provider==='learned')return resourceTemperature(snapshot,learnedTemperatureId(skill.name,{temperatureKey}),[learnedCreatedAt])
 const info=await lstat(filePath).catch(()=>null)
 return resourceTemperature(snapshot,installedTemperatureId(skillIdentity({name:skill.name,provider:'filesystem',path:filePath,installRoot:paths?.installRoot})),[info?.birthtimeMs])
}

export async function refreshTemperature(owner,checkedAt){
 const memory=owner.host.memory,store=memory.store
 return changeSnapshot(store,async prior=>{
  if(prior?.checkedAt>=checkedAt)return prior
  const installed=owner.host.runtimePaths?await installedSkills(owner.host.runtimePaths,memory.config?.skillDirs??[]):{items:[],complete:false}
  const initial={...prior?.initial}
  for(const item of installed.items){const id=installedTemperatureId(item.id);initial[id]??=maxTime(item.createdAt)}
  return {...prior,version:2,checkedAt,initial,reactivated:{...prior?.reactivated}}
 })
}

// Call only with identities checked by a successful evidence review. Replays
// carry the original review timestamp rather than extending the hot window.
export async function reactivateTemperature(store,ids,at){
 if(!ids.length)return
 return changeSnapshot(store,prior=>{
  const reactivated={...prior?.reactivated}
  for(const id of ids)reactivated[id]=maxTime(reactivated[id],at)
  return {...prior,version:2,checkedAt:prior?.checkedAt??at,initial:{...prior?.initial},reactivated}
 })
}

export async function setResourceTemperature(store,id,state,operationId,validate){
 if(!['hot','cold'].includes(state))throw failure('RESOURCE_TEMPERATURE_INVALID')
 let duplicate=false
 const snapshot=await changeSnapshot(store,async prior=>{
  await validate()
  const receipt=prior?.manualOperations?.[operationId]
  if(receipt){
   if(receipt.id!==id||receipt.state!==state)throw failure('RESOURCE_TEMPERATURE_OPERATION_CONFLICT')
   duplicate=true;return prior
  }
  const at=Date.now()
  return {...prior,version:2,checkedAt:prior?.checkedAt??at,
   manual:{...prior?.manual,[id]:{state,at}},
   manualOperations:{...prior?.manualOperations,[operationId]:{id,state}}}
 })
 return {ok:true,temperature:resourceTemperature(snapshot,id,[]),...duplicate?{duplicate:true}:{}}
}
