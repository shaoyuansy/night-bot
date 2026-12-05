import {createReadTool} from '@earendil-works/pi-coding-agent'
import {categoryPath} from './layered-format.js'
import {renderMemoryIndex} from './tools.js'
import {reportToolEffect} from '../runtime/tool-effect-feedback.js'

const ROOT='memory/index.md',PAGE=16
const link=path=>path.split('/').map(encodeURIComponent).join('/')
const line=text=>String(text??'').replace(/[\r\n]+/g,' ').replace(/[\\\[\]<>]/g,'\\$&')
const bad=()=>reportToolEffect(Object.assign(new Error('Use a current link from memory/index.md and valid positive offsets and limits.'),{code:'MEMORY_INDEX_LINK_INVALID'}),'not-executed')

export function routerMemoryRead(memory){
 const parameters=JSON.parse(JSON.stringify(createReadTool(process.cwd()).parameters))
 return {
  name:'read',description:'Read a linked memory Markdown file with Pi. Start at memory/index.md only when the current links are insufficient. The root links to category indexes and categories link directly to memory bodies. For index files offset selects the first item (1-based); read only the needed page.',
  parameters,isConcurrencySafe:()=>true,
  output:{schema:{type:'object',required:['kind','text','view'],additionalProperties:false,properties:{kind:{type:'string'},text:{type:'string'},view:{type:'object',additionalProperties:true}}},render:(_args,value)=>[{type:'text',text:value.text}]},
  async execute({path,offset,limit},exec){
   if(offset!==undefined&&(!Number.isSafeInteger(offset)||offset<1)||limit!==undefined&&(!Number.isSafeInteger(limit)||limit<1))throw bad()
   let decoded
   try{decoded=decodeURIComponent(path)}catch{throw bad()}
   if(!decoded.startsWith('memory/')||decoded.includes('\\')||decoded.split('/').some(part=>part==='..'||part==='.'||!part))throw bad()
   const inner=decoded.slice('memory/'.length),category=/^categories\/[^/]+\/index\.md$/u.test(inner)
   const index=decoded===ROOT||category
   const material=/^materials\/([a-f0-9]{64})\.[a-z0-9]{1,9}$/.exec(inner)
   if(!index&&!material&&!/^categories\/[^/]+\/entries\/[^/]+\.md$/u.test(inner))throw bad()
   let markdown,view
   if(index){
    const scope=await memory.scope(exec.agent)
    const all=await memory.store.index(scope,{renderMarkdown:false,headersOnly:decoded===ROOT,category:category?inner:undefined})
    const start=(offset??1)-1,size=Math.min(limit??PAGE,PAGE)
    if(decoded===ROOT){
     const rows=all.topics.slice(start,start+size)
     markdown='# 记忆总索引\n\n'+rows.map(row=>'- ['+line(row.topic)+']('+link('memory/'+categoryPath(row.topic))+')，'+row.count+' 条').join('\n')
     if(start+rows.length<all.topics.length)markdown+='\n\n下一页：read('+ROOT+', offset='+ (start+rows.length+1)+')'
     view={revision:all.revision,scopeToken:scope.kind+'/'+scope.id,entries:[]}
    }else{
     const topic=all.topics.find(row=>categoryPath(row.topic)===inner)?.topic
     if(!topic)throw bad()
     const rows=all.entries.filter(row=>row.topic===topic),page=rows.slice(start,start+size)
     view={...await memory.recallResult(exec.agent,{revision:all.revision,entries:page}),scopeToken:scope.kind+'/'+scope.id}
     markdown=renderMemoryIndex({...view,entries:view.entries.map(row=>({...row,path:'memory/'+row.path}))})
     if(start+page.length<rows.length)markdown+='\n下一页：read('+path+', offset='+(start+page.length+1)+')'
    }
   }else if(material){
    const scope=await memory.scope(exec.agent),value=await memory.store.readMaterial(scope,inner)
    markdown=value.text;view={scopeToken:scope.kind+'/'+scope.id,revision:value.revision,entries:value.entries}
   }else{
    // Direct path resolution and content read share the same current index lease.
    view=await memory.read(exec.agent,{path:link(inner)},{deferUsage:true})
    const entry=view.entries[0],status=entry.applicability?.status
    markdown=(status==='reference-only'?'此个人偏好不适用于当前发言人，仅供参考。\n\n':status==='context-dependent'?'仅在描述的场景和边界匹配时使用。\n\n':'')+entry.text.replace(/\]\(\.\.\/\.\.\/\.\.\/(materials\/[a-f0-9]{64}\.[a-z0-9]{1,9})\)/g,'](memory/$1)')
   }
   view={revision:view.revision,scopeToken:view.scopeToken,entries:view.entries.map(({id,subject,context,instructionScope,applicability})=>({...id?{id}:{},...subject?{subject}:{},...context?.subject?{context:{subject:context.subject}}:{},...instructionScope?{instructionScope}:{},...applicability?{applicability}:{}}))}
   const reader=createReadTool(process.cwd(),{operations:{access:async()=>{},readFile:async()=>Buffer.from(markdown),detectImageMimeType:async()=>undefined}})
   const result=await reader.execute(exec.callId,{path:'memory.md',...index?{}:{...offset===undefined?{}:{offset},...limit===undefined?{}:{limit}}},exec.signal,undefined,{cwd:process.cwd(),model:exec.agent.piSession.model})
   return {kind:'night-router-memory-file',text:result.content.filter(block=>block.type==='text').map(block=>block.text.replaceAll('memory.md',path)).join('\n'),view}
  }
 }
}
