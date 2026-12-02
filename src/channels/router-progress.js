import {isIP} from 'node:net'
import {progressTaskView} from './conversation-context.js'
import {LOOKUP_LINK_EVIDENCE_BYTES} from './router-lookup-constants.js'
import {containsSecret} from '../memory/format.js'

const fail=code=>{throw Object.assign(new Error(code),{code})}
const sameRun=(binding,task)=>binding?.taskId===task.taskId&&binding.sessionId===task.sessionId&&binding.requirementRevision===task.requirementRevision&&binding.controlRevision===task.controlRevision&&binding.leaseEpoch===task.leaseEpoch
const text=content=>typeof content==='string'?content:(content??[]).filter(part=>part.type==='text').map(part=>part.text).join('\n')
const previewLength=1200
const shellTools=new Set(['bash','pwsh'])
function successfulOutput(message){
 const receipt=message.details?.nativeResult,value=receipt?.value
 if(message.isError!==false||receipt?.isError===true||!value)return
 if(shellTools.has(message.toolName)&&value.kind==='foreground'&&value.exitCode===0&&!value.signal&&!value.timedOut&&!value.aborted&&!value.sandbox?.denied&&value.stdout?.truncated===false)return value.stdout.text
 if(message.toolName==='job_output'&&shellTools.has(value.job?.kind)&&value.job.status==='completed'&&value.job.detail==='exit code: 0'&&typeof value.text==='string'
   &&!value.text.includes('[some output was dropped from memory;')&&!value.text.includes('[retained terminal output truncated]'))return value.text.split('\n[stderr]\n',1)[0]
}

function recordedLinks(entries,taskId){
 const calls=new Map(),outputs=[]
 for(const {sourceEntry:{id,message}} of entries){
  if(message.role==='assistant'){
   for(const call of message.content??[])if(call.type==='toolCall')calls.set(call.id,call.name)
  }else if(message.role==='toolResult'&&calls.get(message.toolCallId)===message.toolName){
   calls.delete(message.toolCallId)
   const body=successfulOutput(message)
   if(typeof body==='string'&&!containsSecret(body))outputs.push({entryId:id,toolName:message.toolName,body})
  }
 }
 const links=new Map();let bytes=2,truncated=false
 for(const {entryId,toolName,body} of outputs.reverse()){
  // A matched pair of parentheses is framing, not part of the URL. Keep any
  // query / credential characters inside it for the subsequent full check.
  for(const match of body.matchAll(/\((https:\/\/[^\s<>"'`()　-〿＀-￯]+)\)|(?<![\w+./:@-])https:\/\/[^\s<>"'`　-〿＀-￯]+/gu)){
   let url=match[1]??match[0]
   // Treat an unwrapped final full stop in prose as sentence punctuation,
   // not as a URL rewrite for machine output or explicitly framed URLs.
   if(!match[1]&&url.endsWith('.')&&/^\p{L}.*\s$/u.test(body.slice(body.lastIndexOf('\n',match.index-1)+1,match.index)))url=url.slice(0,-1)
   if(links.has(url)||!/^https:\/\/[A-Za-z0-9.\-\/_~#]+$/u.test(url)||containsSecret(url))continue
   const parsed=URL.parse(url)
   if(!parsed||parsed.href!==url||!parsed.hostname.includes('.')||isIP(parsed.hostname)||/\.(?:localhost|local|internal)\.?$/iu.test(parsed.hostname))continue
   const item={taskId,entryId,toolName,url},size=Buffer.byteLength(JSON.stringify(item))+1
   if(bytes+size<=LOOKUP_LINK_EVIDENCE_BYTES){links.set(url,item);bytes+=size}
   else truncated=true
  }
 }
 return {linkEvidence:[...links.values()],...truncated?{linkEvidenceTruncated:true}:{}}
}
function activity({sourceEntry,messages},textPreview,truncated){
 const message=messages.at(-1),calls=Array.isArray(message?.content)?message.content.filter(part=>part.type==='toolCall').map(part=>({callId:part.id,name:part.name})):[]
 return {entryId:sourceEntry.id,at:sourceEntry.timestamp,kind:message.role,...Object.fromEntries(['toolName','toolCallId','isError'].filter(key=>message[key]!==undefined).map(key=>[key,message[key]])),textPreview,truncated,toolCalls:calls,verification:message.role==='toolResult'?'recorded-tool-result':'model-statement-not-independent-evidence'}
}
function evidenceSlice(entries,cursor){
 let index=entries.length-1,offset=0
 if(cursor!==undefined){
  let id=cursor
  if(cursor.startsWith('[')){
   let position
   try{position=JSON.parse(cursor)}catch{fail('ROUTER_PROGRESS_CURSOR_STALE')}
   if(!Array.isArray(position)||position.length!==2||typeof position[0]!=='string'||!Number.isSafeInteger(position[1])||position[1]<1)fail('ROUTER_PROGRESS_CURSOR_STALE')
   ;[id,offset]=position
  }
  index=entries.findIndex(entry=>entry.sourceEntry.id===id)
  if(index<0)fail('ROUTER_PROGRESS_CURSOR_STALE')
  if(!offset)index--
 }
 if(index<0)return {activities:[],hasMore:false,nextCursor:null}
 const entry=entries[index],body=text(entry.messages.at(-1)?.content)
 if(offset&&offset>=body.length)fail('ROUTER_PROGRESS_CURSOR_STALE')
 // Check the whole recorded entry before splitting, so a chunk boundary cannot bypass redaction.
 if(containsSecret(body))fail('ROUTER_SELF_CHECK_INPUT_SENSITIVE')
 let end=Math.min(body.length,offset+previewLength)
 if(end<body.length&&/[\uD800-\uDBFF]/.test(body[end-1])&&/[\uDC00-\uDFFF]/.test(body[end]))end--
 const moreInEntry=end<body.length
 const nextCursor=moreInEntry?JSON.stringify([entry.sourceEntry.id,end]):index>0?entry.sourceEntry.id:null
 return {activities:[{...activity(entry,body.slice(offset,end),moreInEntry),textOffset:offset}],
  hasMore:nextCursor!==null,nextCursor}
}
/** Strict committed Pi history, projected by Pi itself, never a progress mirror. */
export async function routerTaskProgress(task,{persistence,cursor,limit=10,evidencePage=false,linkEvidence=false,acceptTimestamp=()=>true}={}){
 if(!Number.isSafeInteger(limit)||limit<1||limit>100)fail('ROUTER_CONTEXT_PAGE_INVALID')
 const base=progressTaskView(task)
 if(!persistence||!await persistence.stat(task.sessionId))return {...base,coverage:'unavailable',reason:'TASK_NATIVE_HISTORY_UNAVAILABLE',activities:[]}
 const native=await persistence.readNative(task.sessionId,{requireComplete:true})
 if(!native.audit.some(row=>row.domain==='task'&&row.kind==='identity'&&row.payload.taskId===task.taskId&&row.payload.sessionId===task.sessionId))fail('ROUTER_TASK_NATIVE_IDENTITY_INVALID')
 const branch=native.entries,projection=native.context.projection
 const boundary=branch.findIndex(entry=>entry.type==='custom_message'&&entry.customType==='night.business-input'&&entry.details?.source?.kind==='task-input'&&sameRun(entry.details.source.taskSession,task))
 if(boundary<0)return {...base,coverage:'unavailable',reason:'TASK_CURRENT_RUN_HISTORY_UNAVAILABLE',activities:[]}
 const positions=new Map(branch.map((entry,index)=>[entry.id,index]))
 const entries=projection.entries.filter(entry=>positions.get(entry.sourceEntry.id)>=boundary&&entry.sourceEntry.type==='message'&&['assistant','toolResult'].includes(entry.sourceEntry.message.role)&&entry.messages.length&&acceptTimestamp(entry.sourceEntry.timestamp))
 if(evidencePage)return {...base,coverage:'committed-current-run',...evidenceSlice(entries,cursor)}
 let before=entries.length
 if(cursor!==undefined){before=entries.findIndex(entry=>entry.sourceEntry.id===cursor);if(before<0)fail('ROUTER_PROGRESS_CURSOR_STALE')}
 const selected=entries.slice(Math.max(0,before-limit),before).reverse(),activities=selected.map(entry=>{
  const body=text(entry.messages.at(-1)?.content)
  return activity(entry,body.slice(0,previewLength),body.length>previewLength)
 })
 return {...base,coverage:'committed-current-run',activities,hasMore:before>limit,nextCursor:before>limit?selected.at(-1).sourceEntry.id:null,
  ...linkEvidence?recordedLinks(entries,task.taskId):{}}
}
