import assert from 'node:assert/strict'
import {routerDeferredTool} from '../../src/runtime/pi-router-tool-loadout.js'
import {residentRouterHost as baseRouterHost,requestEnvelope,requestTools} from './resident-router-host.js'

// These test scripts express semantic tool choices; ask the real Pi discovery
// tool to declare any chosen cold schema before simulating that model choice.
export function residentRouterHost(t,decide,options){
 const pending=new Map()
 return baseRouterHost(t,async body=>{
  const names=requestTools(body)
  if(!names.includes('tool_search'))return decide(body)
  const envelope=requestEnvelope(body,'Router 请求：')
  const key=envelope?.events.map(event=>event.id).join('/')
  const last=body.messages.at(-1)?.role==='tool'?body.messages.findLast(message=>message.role==='assistant')?.tool_calls?.at(-1)?.function?.name:undefined
  const deferred=key&&last==='tool_search'&&pending.get(key)
  const next=deferred?.decision||await decide(body)
  if(!key||!next)return next
  const missing=(next.toolBatch??[next]).find(call=>routerDeferredTool(call.tool)&&!names.includes(call.tool))
  if(!missing){if(deferred)pending.delete(key);return next}
  if(deferred)assert.notEqual(missing.tool,deferred.requested,'Pi discovery declared '+missing.tool)
  pending.set(key,{decision:next,requested:missing.tool})
  return {tool:'tool_search',args:{query:missing.tool,limit:1}}
 },options)
}
