import {ROUTER_TOOL_SEARCH} from '../runtime/pi-router-tool-loadout.js'
import {routerCallNotStarted} from '../runtime/router-preexecution-proof.js'

const readOnly=new Set([ROUTER_TOOL_SEARCH,'resident_task_query','resident_task_lookup_context','resident_source_query','resident_source_get','resident_inbox_query','resident_reply_query','platform_task_query','platform_config_query','platform_schedule_list','communication_guidance_read','resident_self_check_tasks','resident_external_progress_readers','resident_external_progress_query'])
function committedRouterTurn(native,{conversationId,generation,eventId,packetId}){
  const entries=native.entries
  const inputs=entries.filter(entry=>entry.type==='custom_message'&&entry.customType==='night.business-input'
    &&entry.details?.source?.kind==='conversation-router'&&entry.details.source.conversationId===conversationId
    &&entry.details.source.generation===generation&&entry.details.source.eventIds?.includes(eventId)
    &&(!packetId||entry.details.packetId===packetId))
  if(inputs.length!==1)return
  const input=inputs[0],id=input.details.packetId
  const receipts=native.audit.filter(item=>item.domain==='admission'&&item.kind==='admitted'&&item.payload?.id===id)
  if(receipts.length!==1||receipts[0].payload.entryId!==input.id)return
  // Later channels can advance the shared journal; their calls cannot
  // establish anything about this exact admitted turn.
  const suffix=entries.slice(entries.indexOf(input)+1)
  const end=suffix.findIndex(entry=>entry.type==='custom_message'&&entry.customType==='night.business-input')
  return {id,eventIds:input.details.source.eventIds,entries:end<0?suffix:suffix.slice(0,end)}
}
export function noEffectRouterPacket(native,scope,{staleReminderTaskId,requireInterrupted=false}={}){
  const turn=committedRouterTurn(native,scope)
  if(!turn)return
  const calls=new Map(),seen=new Set()
  const lastMessage=turn.entries.findLast(entry=>entry.type==='message'&&entry.message.role!=='system')
  if(requireInterrupted&&!(lastMessage?.message.role==='assistant'&&['error','aborted'].includes(lastMessage.message.stopReason)))return
  for(const entry of turn.entries){
    if(entry.type==='custom'&&entry.customType==='night.audit'&&['task','job'].includes(entry.data?.domain))return
    if(entry.type!=='message')continue
    const message=entry.message
    if(message.role==='assistant'){
      if(entry===lastMessage&&message.stopReason==='aborted')continue
      for(const call of message.content.filter(block=>block.type==='toolCall')){
        if(seen.has(call.id))return
        seen.add(call.id)
        if(!readOnly.has(call.name))calls.set(call.id,{assistant:entry,call})
      }
    }else if(message.role==='toolResult'){
      const pending=calls.get(message.toolCallId)
      if(pending||!readOnly.has(message.toolName)){
        // Pi uses the same name for other readers. Only a matching successful
        // native memory result proves this invocation was an observation.
        const memoryRead=pending?.call.name==='read'&&message.toolName==='read'&&message.isError===false
          &&message.details?.nativeResult?.value?.kind==='night-router-memory-file'
        const receipt=message.details?.nativeResult?.value
        const staleReminderCheck=turn.eventIds.length===1&&typeof staleReminderTaskId==='string'&&pending?.call.name==='resident_self_check_review'
          &&message.toolName===pending.call.name&&message.isError===false
          &&pending.call.arguments?.eventId===scope.eventId&&pending.call.arguments.taskIds?.length===1
          &&pending.call.arguments.taskIds[0]===staleReminderTaskId
          &&receipt?.status==='stale-task-reminder'&&receipt.eventId===scope.eventId&&receipt.taskId===staleReminderTaskId&&receipt.readOnly===true
        if(!memoryRead&&!staleReminderCheck&&(!pending||!native.header?.id||!routerCallNotStarted(turn.entries,{sessionId:native.header.id,packetId:turn.id,...pending,result:entry})))return
        calls.delete(message.toolCallId)
      }
    }
  }
  if(!calls.size)return turn.id
}

// These tools synchronously return the durable action/outbox receipt or
// accept a separately durable background review. A successful receipt is
// not evidence that the background review, task or send itself is complete.
const selfCheckActionReceipts=new Set(['resident_self_check_review','resident_task_action','resident_progress_follow_up','resident_external_progress_put','resident_external_progress_remove','resident_external_progress_check',
  'resident_historical_review_record','resident_task_plan','resident_task_close','resident_task_delivered','resident_dependency_evaluate','resident_router_reply','resident_router_settle'])
export function settledSelfCheckPacket(native,scope){
  const turn=committedRouterTurn(native,scope)
  if(!turn)return
  const calls=new Map()
  const seen=new Set()
  const lastMessage=turn.entries.findLast(entry=>entry.type==='message'&&entry.message.role!=='system')
  let effect=false
  for(const entry of turn.entries){
    if(entry.type==='custom'&&entry.customType==='night.audit'&&['task','job'].includes(entry.data?.domain))return
    if(entry.type!=='message')continue
    const message=entry.message
    if(message.role==='assistant'){
      // Pi never dispatches calls from terminal aborted generation.
      if(entry===lastMessage&&message.stopReason==='aborted')continue
      for(const call of message.content.filter(block=>block.type==='toolCall')){
        if(seen.has(call.id)||!readOnly.has(call.name)&&!selfCheckActionReceipts.has(call.name))return
        seen.add(call.id)
        calls.set(call.id,call.name)
      }
    }else if(message.role==='toolResult'){
      const name=calls.get(message.toolCallId)
      if(!name||name!==message.toolName||message.isError&&!readOnly.has(name))return
      calls.delete(message.toolCallId)
      if(selfCheckActionReceipts.has(name))effect=true
    }else if(message.role==='user')return
  }
  // Complete native tool receipts prove the turn may yield. They don't say
  // which receipt is handled: only Router may settle those events.
  if(effect&&calls.size===0)return turn.id
}
