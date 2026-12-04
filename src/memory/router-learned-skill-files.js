import {createReadTool,createWriteTool,createEditTool} from '@earendil-works/pi-coding-agent'
import {parseSkillFrontmatter} from '../native-skill-filesystem.js'
import {failure} from '../runtime/files.js'
import {reportToolEffect,reportedToolEffect} from '../runtime/tool-effect-feedback.js'
import {checkedText,checkedTextWithLimit,containsSecret,hash} from './format.js'
import {CONTENT_LIMIT} from './previous.js'

const PREFIX='skills/learned/',ROOT=PREFIX+'index.md',PAGE=16
const PATH=/^skills\/learned\/([a-z0-9]+(?:-[a-z0-9]+)*)\/SKILL\.md$/
const factories={read:createReadTool,write:createWriteTool,edit:createEditTool}
const safeLine=text=>String(text).replace(/[\r\n]+/g,' ').replace(/[\\[\]<>]/g,'\\$&')
const fail=code=>failure('LEARNED_SKILL_FILE_'+code)
const body=value=>String(value.body??value.guidance??value.steps?.map((text,i)=>(i+1)+'. '+text).join('\n')??'').trim()
const document=(name,description,text)=>['---','name: '+name,'description: '+JSON.stringify(description),'---','',text,''].join('\n')

/** Plain file syntax for already-authorized learned Skills. JSON and the
 * reflection service still own publication, dependency and revocation rules.
 */
export function routerLearnedSkillFiles(memory,persist){
 const matches=path=>typeof path==='string'&&path.startsWith(PREFIX)
 const run=kind=>async(args,exec)=>{
  const {path,offset,limit}=args,index=path===ROOT&&kind==='read',key=PATH.exec(path)?.[1]
  if(!index&&!key)throw fail('PATH_INVALID')
  const token='router-learned-skill-'+hash(path).slice(0,24)+'.md'
  const signal=exec.signal,reflection=memory.host.get('reflection')
  if(!reflection)throw fail('UNAVAILABLE')
  signal?.throwIfAborted()
  const rows=await reflection.authorizedSkills(exec.agent,{signal})
  signal?.throwIfAborted()
  let current,scope,prior,marker,text
  if(index){
   if(offset!==undefined&&(!Number.isSafeInteger(offset)||offset<1)||limit!==undefined&&(!Number.isSafeInteger(limit)||limit<1))throw fail('PAGE_INVALID')
   const sorted=rows.filter(({candidate})=>PATH.test(PREFIX+candidate.locator.key+'/SKILL.md')).sort((a,b)=>a.candidate.name.localeCompare(b.candidate.name))
   const first=(offset??1)-1,page=sorted.slice(first,first+Math.min(limit??PAGE,PAGE))
   text='# Learned Skill files\n\n'+page.map(({candidate})=>'- ['+safeLine(candidate.name)+']('+PREFIX+candidate.locator.key+'/SKILL.md) — '+safeLine(candidate.description)).join('\n')
   if(first+page.length<sorted.length)text+='\n\nNext page: read('+ROOT+', offset='+(first+page.length+1)+')'
  }else{
   const row=rows.find(({candidate})=>candidate.locator.key===key)
   if(!row)throw fail('NOT_FOUND')
   ;({candidate:current,value:prior}=row);scope=current.locator.scope
   // The same authenticated source scope must remain bound for mutations.
   if(kind!=='read'){const selected=await memory.scope(exec.agent);if(scope.kind!==selected.kind||scope.id!==selected.id)throw fail('SCOPE_CHANGED')}
   marker=reflection.skillMarker(scope,key,prior)
   text=document(current.name,prior.applicability,body(prior))
   if(Buffer.byteLength(text)>CONTENT_LIMIT||containsSecret(text))throw fail('CONTENT_INVALID')
  }
  const check=async()=>signal?.throwIfAborted()
  let changed=false,writePending
  const writeFile=(_target,input)=>writePending=(async()=>{
   await check()
   if(typeof input!=='string'||Buffer.byteLength(input)>CONTENT_LIMIT||containsSecret(input))throw fail('CONTENT_INVALID')
   // Native read shows a revocation marker outside the editable document.
   const clean=input.trimEnd().endsWith('<!-- '+marker+' -->')?input.trimEnd().slice(0,-('<!-- '+marker+' -->').length).trimEnd():input
   let next;try{next=parseSkillFrontmatter(clean)}catch{}
   if(!next||next.name!==current.name||/NIGHT_LEARNED_SCOPE=/.test(next.content))throw fail('FRONTMATTER_INVALID')
   const desired=checkedTextWithLimit(next.content,24000),description=checkedText(next.description)
   const patch={...desired!==body(prior)?{body:desired}:{},...description!==prior.applicability?{description}:{}}
   if(!Object.keys(patch).length)return
   const result=await persist({action:'upsert',key,expectedRevision:prior.revision,...patch,operationId:'learned-skill-file:'+hash(JSON.stringify([exec.callId,scope.kind,scope.id,key]))},exec)
   if(result?.ok!==true||result.persisted!==true){
    const error=Object.assign(failure(result?.code??'LEARNED_SKILL_FILE_WRITE_UNCONFIRMED'),result?.committed?{committed:true}:{})
    const effect=result&&reportedToolEffect(result)
    throw effect?reportToolEffect(error,effect):error
   }
   changed=true
  })()
  const operations=kind==='read'?{access:check,readFile:async()=>Buffer.from(text),detectImageMimeType:async()=>undefined}:kind==='edit'?{access:check,readFile:async()=>Buffer.from(text),writeFile}:{mkdir:check,writeFile}
  const nativeArgs=index?{path:token}:{...args,path:token}
  let result
  try{
   try{result=await factories[kind](process.cwd(),{operations}).execute(exec.callId,nativeArgs,signal,undefined,{cwd:process.cwd(),model:exec.agent?.piSession?.model})}
   finally{if(writePending)await Promise.allSettled([writePending])}
  }catch(error){if(changed&&error instanceof Error)throw reportToolEffect(error,'confirmed');throw error}
  const rendered=result.content.filter(block=>block.type==='text').map(block=>block.text.replaceAll(token,path)).join('\n')
  if(kind==='read')return {kind:'night-router-skill-file',text:rendered+(marker?'\n\n<!-- '+marker+' -->':''),view:{entries:[]}}
  return changed?reportToolEffect({text:rendered},'confirmed'):{text:'No change: '+path+' already has that content.'}
 }
 return {matches,read:run('read'),write:run('write'),edit:run('edit')}
}
