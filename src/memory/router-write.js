import {createEditTool,createWriteTool} from '@earendil-works/pi-coding-agent'
import {entryPath} from './layered-format.js'
import {checkedMemoryContent,hash,label} from './format.js'
import {failure} from '../runtime/files.js'
import {reportToolEffect,reportedToolEffect} from '../runtime/tool-effect-feedback.js'

import {CONTENT_LIMIT} from './previous.js'

const personalMarker='<!-- memory: personal -->',forgetMarker='<!-- memory: forget -->'
const shape=/^categories\/([^/]+)\/entries\/([^/]+)\.md$/u

function leaf(path){
 let inner
 try{if(path.startsWith('memory/'))inner=decodeURIComponent(path.slice('memory/'.length))}catch{}
 const match=shape.exec(inner??'')
 if(!match||inner.includes('\\')||[match[1],match[2]].some(value=>value==='.'||value==='..'))throw failure('MEMORY_INDEX_LINK_INVALID')
 return {inner,...tryNewEntry(inner,match)}
}

function tryNewEntry(inner,match){
 let topic,key
 try{[,topic,key]=match.map(decodeURIComponent)}catch{return {}}
 return label(topic)&&label(key)&&entryPath(topic,key)===inner?{topic,key}:{}
}

function parseBody(input){
 const text=String(input).replace(/\r\n/g,'\n').trim()
 const sections=text.match(/^Summary:\s+([\s\S]+?)\n\n\*\*Why:\*\*\s+([\s\S]+?)\n\n\*\*How to apply:\*\*\s+([\s\S]+?)(?:\n\n\*\*Clues:\*\*\s+([\s\S]+))?$/u)
 if(!sections)throw Object.assign(failure('MEMORY_STRUCTURE_INVALID'),{message:'Keep the three existing Markdown sections: Summary:, **Why:** and **How to apply:**; **Clues:** is optional.'})
 const [,summary,why,howToApply,clues]=sections
 const content={summary,why,howToApply,...clues===undefined?{}:{clues}}
 return {content,text:checkedMemoryContent(content)}
}

/** Caller must first resolve and revalidate one authenticated current user source. */
export function explicitPersonalMemoryArgs(original,args){
 const quote=original?.text?.trim()
 if(!quote||!original.actorId||!original.sourceId||!Number.isSafeInteger(original.version)||original.version<1)throw failure('MEMORY_CHANNEL_SOURCE_INVALID')
 const {summary,why,howToApply,clues}=args.content
 return {operationId:args.operationId,topic:args.topic,key:args.key,expectedRevision:0,sourceId:original.sourceId,messageVersion:original.version,sourceQuote:quote,
  memory:{summary,why,howToApply,...clues===undefined?{}:{clues},appliesTo:{kind:'actor',description:summary},evidence:[{id:'current',source:'message',sourceId:original.sourceId,messageVersion:original.version,quote}]}}
}

/** Native Pi edit matching and write syntax; the canonical store owns the atomic
 * body/index update and authenticated provenance. This never opens an OS path.
 */
export function routerMemoryMutations(memory,persist,{sharedOnly=false}={}){
 const make=(name,factory)=>({
  name,description:sharedOnly?(name==='write'?'Save verified shared experience under memory/categories/<topic>/entries/<key>.md using Summary:, **Why:** and **How to apply:**, optionally followed by **Clues:** for where to find or verify details. The index updates automatically.':'Use exact text edits to update the same linked shared memory; the index updates automatically.'):name==='write'
   ?'Write the Markdown body of a memory, preserving Summary:, **Why:** and **How to apply:**, with optional final **Clues:** for source links, identifiers or search terms. Use a linked path when updating and memory/categories/<topic>/entries/<key>.md for a new shared entry. Start a new personal entry with <!-- memory: personal --> on its own first line; it binds to the current speaker. Indexes update automatically.'
   :'Edit a linked memory Markdown body by exact text replacement. Use normal Pi edits; the catalog and original source are retained. To forget an entry, append <!-- memory: forget --> as its own final paragraph without changing its body.',
  parameters:JSON.parse(JSON.stringify(factory(process.cwd()).parameters)),
  output:{schema:{type:'object',required:['text'],properties:{text:{type:'string'}},additionalProperties:false},render:(_args,value)=>[{type:'text',text:value.text}]},
  async execute(args,exec){
   let attempted=false
   try{
    const target=leaf(args.path),scope=await memory.scope(exec.agent)
    let prior,targetTopic=target.topic,targetKey=target.key
    if(target.topic!==undefined){
     prior=(await memory.store.read(scope,{topic:targetTopic,key:targetKey,includeSources:false})).entries[0]
    }else{
     // Encoded labels that were shortened with a hash cannot be decoded back
     // to a topic/key. Resolve their exact descriptor, then take the body CAS.
     const {entries}=await memory.store.index(scope,{renderMarkdown:false})
     const row=entries.find(value=>value.path===target.inner)
     if(!row)throw failure('MEMORY_INDEX_LINK_INVALID')
     targetTopic=row.topic;targetKey=row.key
     prior=(await memory.store.read(scope,{path:target.inner,includeSources:false})).entries[0]
    }
    if(!targetTopic||!targetKey||!prior&&(name==='edit'||target.topic===undefined))throw failure('MEMORY_NOT_FOUND')
    const token='night-memory-body.md'
    let changed=false,forgotten=false
    const operations={
     mkdir:async()=>exec.signal.throwIfAborted(),
     access:async()=>exec.signal.throwIfAborted(),
     readFile:async()=>Buffer.from(prior.text),
     writeFile:async(_file,body)=>{
      exec.signal.throwIfAborted()
      if(Buffer.byteLength(body)>CONTENT_LIMIT+128)throw failure('MEMORY_TEXT_INVALID')
      const markdown=String(body).replace(/\r\n/g,'\n').trim(),deleteSuffix='\n\n'+forgetMarker
      const forget=markdown.endsWith(deleteSuffix),personal=markdown.startsWith(personalMarker+'\n')
      if(forget&&(name!=='edit'||!prior||markdown.slice(0,-deleteSuffix.length)!==prior.text.trim()))throw failure('MEMORY_FORGET_MARKER_INVALID')
      if(personal&&(prior||name!=='write'||forget))throw failure('MEMORY_PERSONAL_SCOPE_CHANGE_INVALID')
      const content=forget?undefined:parseBody(personal?markdown.slice(personalMarker.length).trimStart():markdown)
      if(!forget&&prior?.text===content.text)return
      attempted=true
      const result=await persist({topic:targetTopic,key:targetKey,expectedRevision:prior?.revision??0,decision:forget?'delete':'update',...content?{content:content.content}:{},...personal?{personal:true}:{},operationId:'memory-file:'+hash(JSON.stringify([exec.callId,target.inner]))},exec)
      if(result?.ok!==true||result.persisted!==true){
       const error=Object.assign(failure(result?.code??'MEMORY_WRITE_UNCONFIRMED'),{...result?.committed?{committed:result.committed}:{}})
       const effect=result&&reportedToolEffect(result)
       throw effect?reportToolEffect(error,effect):result?.committed===true?reportToolEffect(error,'confirmed'):error
      }
      changed=true;forgotten=forget
     }
    }
    let result
    try{result=await factory(process.cwd(),{operations}).execute(exec.callId,{...args,path:token},exec.signal,undefined,{cwd:process.cwd(),model:exec.agent.piSession.model})}
    catch(cause){
     if(changed)throw reportToolEffect(Object.assign(failure('MEMORY_WRITE_UNCONFIRMED'),{cause,committed:true}),'confirmed')
     throw cause
    }
    const text=result.content.filter(block=>block.type==='text').map(block=>block.text.replaceAll(token,args.path)).join('\n')
    return changed?reportToolEffect({text:forgotten?'Forgot '+args.path+'.':text},'confirmed'):{text:'No change: '+args.path+' already has that content.'}
   }catch(error){
    if(error instanceof Error&&(!attempted||sharedOnly&&(!error.committed&&['MEMORY_REVISION_CONFLICT','MEMORY_WORK_SHARED_ONLY','MEMORY_READ_ONLY','TASK_SESSION_STALE','TASK_CONTEXT_NOT_CONSUMED'].includes(error.code)))){
     if(error.code==='MEMORY_REVISION_CONFLICT')error.message='Memory changed in another session. Read the same entry and apply only the new evidence.'
     if(error.code==='MEMORY_WORK_SHARED_ONLY')error.message='Work can save or update shared experience. Let Router handle any change to a user preference or a request to forget an entry.'
     throw reportToolEffect(error,'not-executed')
    }
    throw error
   }
  }
 })
 return [make('write',createWriteTool),make('edit',createEditTool)]
}
