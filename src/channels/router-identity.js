import {createHash} from 'node:crypto'
export const GLOBAL_ROUTER_SCOPE='night-bot-global-router'
export const GLOBAL_ROUTER_SESSION='router-global-v1'
export const isGlobalRouter=header=>header?.id===GLOBAL_ROUTER_SESSION&&header.conversationId===GLOBAL_ROUTER_SCOPE
  &&header.generation===1&&header.runtimeOwner==='conversation-router'

export const residentOperationId=(conversationId,key)=>'router-operation:'+createHash('sha256').update(JSON.stringify([conversationId,key])).digest('hex')
export const routerScheduleId=operationId=>'schedule-'+createHash('sha256').update(operationId).digest('hex')
export const routerScheduleRequestDigest=({title,prompt,at,every_seconds})=>createHash('sha256').update(JSON.stringify([title,prompt,at,every_seconds])).digest('hex')
