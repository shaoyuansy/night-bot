import {open,lstat} from 'node:fs/promises'
import {parentPort,workerData} from 'node:worker_threads'
import {decodePiJournal} from '../runtime/pi-journal.js'
import {GLOBAL_ROUTER_SESSION,residentOperationId,routerScheduleId,routerScheduleRequestDigest} from './router-identity.js'

export function scheduleOriginEvents(native,scheduleId,requestDigest){
  const entries=new Map(native.entries.map(entry=>[entry.id,entry]))
  const admitted=new Map(native.audit.filter(row=>row.domain==='admission'&&row.kind==='admitted').map(({payload})=>[payload.entryId,payload.id]))
  const matchesFound=[]
  const matches=(ids,args)=>Array.isArray(ids)&&ids.length>0&&
    routerScheduleId(residentOperationId(GLOBAL_ROUTER_SESSION,JSON.stringify([ids,args.operationId])))===scheduleId
  for(const entry of native.entries){
    const m=entry.message,receipt=m?.details?.nativeResult?.value
    if(m?.role!=='toolResult'||m.toolName!=='platform_schedule_submit'||m.isError!==false||receipt?.scheduleId!==scheduleId)continue
    let args,ref,ids
    // Older receipts do not carry event IDs. Reconstruct a batch from the
    // admitted inputs (including steers) and require the exact operation ID.
    const admittedIds=[]
    for(let p=entries.get(entry.parentId);p;p=entries.get(p.parentId)){
      if(p.message?.role==='assistant')args??=p.message.content.find(c=>c.type==='toolCall'&&c.name===m.toolName&&c.id===m.toolCallId)?.arguments
      if(p.customType!=='night.business-input')continue
      const source=p.details?.source
      if(!args||routerScheduleRequestDigest(args)!==requestDigest
        ||admitted.get(p.id)!==p.details?.packetId||source?.kind!=='conversation-router'||!Array.isArray(source.eventIds)
        ||ref&&(source.conversationId!==ref.conversationId||source.generation!==ref.generation))break
      ref??=source
      if(matches(receipt.creationEventIds,args)){ids=receipt.creationEventIds;break}
      admittedIds.unshift(...source.eventIds)
      const unique=[...new Set(admittedIds)]
      if(matches(unique,args)){ids=unique;break}
    }
    if(!ids)continue
    matchesFound.push({conversationId:ref.conversationId,eventIds:ids,sourceId:args.sourceId,messageVersion:args.messageVersion})
  }
  return matchesFound
}

if(parentPort&&workerData?.routerScheduleOrigin){
  const {path,scheduleId,requestDigest,device,inode}=workerData
  const assertFile=info=>{
    if(!info.isFile()||info.isSymbolicLink()||info.nlink!==1||info.dev!==device||info.ino!==inode)
      throw Object.assign(Error('PI_SESSION_PATH_UNSAFE'),{code:'PI_SESSION_PATH_UNSAFE'})
  }
  try{
    const handle=await open(path,'r')
    let bytes
    try{
      assertFile(await handle.stat())
      bytes=await handle.readFile()
      assertFile(await lstat(path))
    }finally{await handle.close()}
    // The verified committed prefix is sufficient even if a new Router message
    // is being appended. Never use an uncommitted creation receipt.
    const native=decodePiJournal(bytes,GLOBAL_ROUTER_SESSION)
    parentPort.postMessage({events:scheduleOriginEvents(native,scheduleId,requestDigest)})
  }catch(error){parentPort.postMessage({error:error.code??'PI_SCHEDULE_ORIGIN_READ_FAILED'})}
}
