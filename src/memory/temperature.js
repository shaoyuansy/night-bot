import {join,dirname} from 'node:path'
import {lstat} from 'node:fs/promises'
import {atomicWrite,readRegular} from '../runtime/files.js'
import {hash} from './format.js'
import {memoryScope} from './scope.js'
import {installedSkills,skillIdentity} from './skill-inventory.js'
import {readUsage} from './evolution.js'
import {queryEvolutionUsage} from './evolution-journal-usage.js'

export const HOT_PERIOD_MS=15*24*60*60*1000
export const memoryTemperatureId=id=>'memory:'+hash(id)
export const learnedTemperatureId=key=>'learned:'+hash(key)
export const installedTemperatureId=id=>'installed:'+id
const scope=memoryScope({actorId:'host'})
const snapshots=new WeakMap()
const file=store=>join(store.directory(scope),'temperature.json')
const millis=value=>typeof value==='string'?Date.parse(value):typeof value==='number'?value:NaN
const maxTime=(...values)=>Math.max(0,...values.map(millis).filter(Number.isFinite))
export const resourceTemperature=(snapshot,id,dates,now=Date.now())=>{
 const last=maxTime(...dates,snapshot?.lastUsed?.[id],id.startsWith('installed:')&&snapshot?.skillUseByHash?.[hash(id)])
 const clock=snapshot?.checkedAt??now
 return last&&last>=clock-HOT_PERIOD_MS?'hot':'cold'
}
export function readTemperature(store){
 if(!snapshots.has(store))snapshots.set(store,readSnapshot(store))
 return snapshots.get(store)
}
async function readSnapshot(store){
 let value
 try{value=JSON.parse(await readRegular(file(store))??'null')}catch{return null}
 return value?.version===1&&Number.isSafeInteger(value.checkedAt)&&value.lastUsed&&typeof value.lastUsed==='object'?value:null
}
export async function skillTemperature(snapshot,skill,filePath,paths,learnedState){
 if(skill.provider==='learned'){
  const key=skill.name.replace(/^learned-/,'')
  const record=learnedState?.skills?.[key]
  return resourceTemperature(snapshot,learnedTemperatureId(key),[record?.createdAt,record?.updatedAt,snapshot?.modified?.[learnedTemperatureId(key)]])
 }
 const info=await lstat(filePath).catch(()=>null)
 return resourceTemperature(snapshot,installedTemperatureId(skillIdentity({name:skill.name,provider:'filesystem',path:filePath,installRoot:paths?.installRoot})),[info?.mtimeMs,info?.birthtimeMs])
}

export async function refreshTemperature(owner,checkedAt){
 const memory=owner.host.memory,store=memory.store,prior=await readTemperature(store)
 if(prior?.checkedAt>=checkedAt)return prior
 const [index,state,recorded]=await Promise.all([store.index(scope),owner.state(scope),readUsage(store,scope).catch(()=>null)])
 const scopeToken=scope.kind+'/'+scope.id
 const modified={},lastUsed={},skillResources=[]
 const remember=(id,...times)=>{const last=maxTime(prior?.lastUsed?.[id],...times);if(last)lastUsed[id]=last}
 const memoryResources=index.entries.map(entry=>{
  const id=memoryTemperatureId(entry.id)
  remember(id,recorded?.entries?.[hash(entry.id)]?.lastAccess?.at)
  return {itemId:id,scopeToken,storageId:entry.id}
 })
 for(const [key,skill]of Object.entries(state.skills)){
  const id=learnedTemperatureId(key)
  modified[id]=maxTime(skill.createdAt,skill.updatedAt)
  remember(id,recorded?.skillEntries?.[hash(key)]?.lastUsedAt)
  skillResources.push({itemId:id,name:'learned-'+key,provider:'learned',scopeToken})
 }
 const paths=owner.host.runtimePaths
 if(paths)await installedSkills(paths,memory.config?.skillDirs??[],{onContent:(item,loaded)=>{
  const id=installedTemperatureId(item.id)
  remember(id,recorded?.skillEntries?.[hash(id)]?.lastUsedAt)
  skillResources.push({itemId:id,name:item.name,provider:'filesystem',path:loaded.path,resourceBasePath:dirname(loaded.path),contentVersion:item.contentVersion})
 }})
 const channels=owner.host.get('channels'),source=owner.sources.values().next().value
 const application=owner.host.get('application')??(source?{tasks:{store:source.store}}:undefined)
 const channelSessions=[...(channels?.contexts??[])].map(([sessionId,row])=>({sessionId,type:row.type,channelId:row.channelId,conversationId:row.conversationId,senderId:row.type==='chat'?Object.values(row.participants??{})[0]:undefined}))
 const usage=await queryEvolutionUsage({application,sessionPersistence:owner.host.get('sessionPersistence'),allowedScopeTokens:[scopeToken],memoryResources,skillResources,channelSessions})
 for(const [id,row]of Object.entries(usage.items))remember(id,lastUsed[id],row.lastUsedAt,row.memoryUse?.lastAccess?.at)
 const skillUseByHash=Object.fromEntries(Object.entries(recorded?.skillEntries??{}).map(([key,row])=>[key,row.lastUsedAt]))
 const result={version:1,checkedAt,lastUsed,modified,skillUseByHash}
 await atomicWrite(file(store),JSON.stringify(result)+'\n')
 snapshots.set(store,Promise.resolve(result))
 return result
}
