import {isIP} from 'node:net'
import {progressTaskView} from './conversation-context.js'
import {LOOKUP_LINK_EVIDENCE_BYTES} from './router-lookup-constants.js'
import {containsSecret} from '../memory/format.js'

const fail=code=>{throw Object.assign(new Error(code),{code})}
const sameRun=(binding,task)=>binding?.taskId===task.taskId&&binding.sessionId===task.sessionId&&binding.requirementRevision===task.requirementRevision&&binding.controlRevision===task.controlRevision&&binding.leaseEpoch===task.leaseEpoch
const text=content=>typeof content==='string'?content:(content??[]).filter(part=>part.type==='text').map(part=>part.text).join('\n')
const previewLength=1200
const historyPreviewLength=512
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
function evidenceCursor(cursor){
 if(!cursor.startsWith('['))return [cursor,0]
 let position
 try{position=JSON.parse(cursor)}catch{fail('ROUTER_PROGRESS_CURSOR_STALE')}
 if(!Array.isArray(position)||position.length!==2||typeof position[0]!=='string'||!Number.isSafeInteger(position[1])||position[1]<1)fail('ROUTER_PROGRESS_CURSOR_STALE')
 return position
}
function evidenceWindow(body,offset,width){
 if(offset&&offset>=body.length)fail('ROUTER_PROGRESS_CURSOR_STALE')
 let end=Math.min(body.length,offset+width)
 if(end<body.length&&/[\uD800-\uDBFF]/.test(body[end-1])&&/[\uDC00-\uDFFF]/.test(body[end]))end--
 return end
}
const entryContinuation=(entry,end)=>JSON.stringify([entry.sourceEntry.id,end])
function evidenceSlice(entries,cursor){
 let index=entries.length-1,offset=0
 if(cursor!==undefined){
  let id
  ;[id,offset]=evidenceCursor(cursor)
  index=entries.findIndex(entry=>entry.sourceEntry.id===id)
  if(index<0)fail('ROUTER_PROGRESS_CURSOR_STALE')
  if(!offset)index--
 }
 if(index<0)return {activities:[],hasMore:false,nextCursor:null}
 const entry=entries[index],body=text(entry.messages.at(-1)?.content)
 // Check the whole recorded entry before splitting, so a chunk boundary cannot bypass redaction.
 if(containsSecret(body))fail('ROUTER_SELF_CHECK_INPUT_SENSITIVE')
 const end=evidenceWindow(body,offset,previewLength),moreInEntry=end<body.length
 const nextCursor=moreInEntry?entryContinuation(entry,end):index>0?entry.sourceEntry.id:null
 return {activities:[{...activity(entry,body.slice(offset,end),moreInEntry),textOffset:offset}],
  hasMore:nextCursor!==null,nextCursor}
}
// Minimal structured request facts; commands, payloads, URLs and arbitrary arguments never enter this view.
const receiptFields=['sourceEnvironment','targetEnvironment','fromEnvironment','toEnvironment','sourceEnv','targetEnv','environment','requestId']
export function recordedReceiptTarget(args){
 if(!args||typeof args!=='object'||Array.isArray(args))return {}
 return Object.fromEntries(receiptFields.flatMap(key=>{
  const value=Object.hasOwn(args,key)?args[key]:undefined
  return typeof value==='string'&&/^[a-z0-9][a-z0-9_.:-]{0,95}$/iu.test(value)&&!containsSecret(value)?[[key,value]]:[]
 }))
}
function historicalActivities(native,task,acceptTimestamp){
 // Model context is compacted; evidence is the committed Pi branch. Read
 // original entries, but never recover content deliberately edited out.
 const byId=new Map(native.entries.map(entry=>[entry.id,entry]))
 const branch=[]
 for(let entry=native.entries.at(-1);entry;entry=byId.get(entry.parentId))branch.push(entry)
 branch.reverse()
 const edited=new Set(branch.filter(entry=>entry.type==='context_edit').map(entry=>entry.targetId))
 const calls=new Map(),entries=[]
 let run,hasRun=false
 for(const sourceEntry of branch){
  if(sourceEntry.type==='custom_message'&&sourceEntry.customType==='night.business-input'){
   const source=sourceEntry.details?.source,binding=source?.taskSession
   if(source?.kind==='task-input')run=binding?.taskId===task.taskId&&binding.sessionId===task.sessionId
     ?{requirementRevision:binding.requirementRevision,controlRevision:binding.controlRevision,leaseEpoch:binding.leaseEpoch}:undefined
   if(run)hasRun=true
  }
  const message=sourceEntry.message
  if(!run||sourceEntry.type!=='message'||edited.has(sourceEntry.id)||!['assistant','toolResult'].includes(message?.role))continue
  const key=id=>JSON.stringify([run.requirementRevision,run.controlRevision,run.leaseEpoch,id])
  if(message.role==='assistant')for(const call of Array.isArray(message.content)?message.content:[]){
   if(call.type==='toolCall'&&typeof call.id==='string'){
    const id=key(call.id)
    calls.set(id,calls.has(id)?null:{name:call.name,fields:recordedReceiptTarget(call.arguments)})
   }
  }
  if(!acceptTimestamp(sourceEntry.timestamp))continue
  const paired=message.role==='toolResult'&&calls.get(key(message.toolCallId))
  entries.push({sourceEntry,messages:[message],run,...paired&&paired.name===message.toolName&&Object.keys(paired.fields).length?{requestFacts:paired.fields}:{}})
 }
 return hasRun?entries:undefined
}

/** Strict committed Pi history, never a progress mirror. */
export async function routerTaskProgress(task,{persistence,cursor,limit=10,evidencePage=false,linkEvidence=false,history=false,acceptTimestamp=()=>true}={}){
 if(!Number.isSafeInteger(limit)||limit<1||limit>100)fail('ROUTER_CONTEXT_PAGE_INVALID')
 const base=progressTaskView(task)
 if(!persistence||!await persistence.stat(task.sessionId))return {...base,coverage:'unavailable',reason:'TASK_NATIVE_HISTORY_UNAVAILABLE',activities:[]}
 const native=await persistence.readNative(task.sessionId,{requireComplete:true})
 if(!native.audit.some(row=>row.domain==='task'&&row.kind==='identity'&&row.payload.taskId===task.taskId&&row.payload.sessionId===task.sessionId))fail('ROUTER_TASK_NATIVE_IDENTITY_INVALID')
 const branch=native.entries,projection=native.context.projection
 const boundary=branch.findIndex(entry=>entry.type==='custom_message'&&entry.customType==='night.business-input'&&entry.details?.source?.kind==='task-input'&&sameRun(entry.details.source.taskSession,task))
 if(boundary<0&&!history)return {...base,coverage:'unavailable',reason:'TASK_CURRENT_RUN_HISTORY_UNAVAILABLE',activities:[]}
 const positions=new Map(branch.map((entry,index)=>[entry.id,index]))
 const entries=history?historicalActivities(native,task,acceptTimestamp):projection.entries.filter(entry=>positions.get(entry.sourceEntry.id)>=boundary&&entry.sourceEntry.type==='message'&&['assistant','toolResult'].includes(entry.sourceEntry.message.role)&&entry.messages.length&&acceptTimestamp(entry.sourceEntry.timestamp))
 if(!entries)return {...base,coverage:'unavailable',reason:'TASK_HISTORY_UNAVAILABLE',activities:[]}
 if(evidencePage)return {...base,coverage:'committed-current-run',...evidenceSlice(entries,cursor)}
 let before=entries.length,offset=0
 if(cursor!==undefined){
  const [id,start]=history?evidenceCursor(cursor):[cursor,0]
  const index=entries.findIndex(entry=>entry.sourceEntry.id===id)
  if(index<0)fail('ROUTER_PROGRESS_CURSOR_STALE')
  before=index+(start?1:0)
  offset=start
 }
 const selected=[],activities=[]
 let nextCursor=null
 for(let i=before-1;i>=0&&selected.length<limit;i--){
  const entry=entries[i],body=text(entry.messages.at(-1)?.content)
  const sensitive=history&&containsSecret(body)
  const end=sensitive?0:evidenceWindow(body,offset,history?historyPreviewLength:previewLength)
  const truncated=sensitive||end<body.length
  selected.push(entry)
  activities.push({...activity(entry,sensitive?'[敏感回执正文已省略]':body.slice(offset,end),truncated),
    ...history?{textOffset:offset}:{},...entry.run?{run:entry.run}:{},...entry.requestFacts?{requestFacts:entry.requestFacts}:{}})
  if(history&&!sensitive&&truncated){nextCursor=entryContinuation(entry,end);break}
  nextCursor=i>0?entry.sourceEntry.id:null
  offset=0
 }
 return {...base,coverage:history?'committed-task-history':'committed-current-run',activities,hasMore:nextCursor!==null,nextCursor,
  ...linkEvidence?recordedLinks(history?selected:entries,task.taskId):{}}
}
