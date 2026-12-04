import {createReadTool,createWriteTool,createEditTool} from '@earendil-works/pi-coding-agent'
import {join,resolve,relative,isAbsolute,sep} from 'node:path'
import {atomicWrite,failure,withLock} from '../runtime/files.js'
import {inside} from '../runtime/paths.js'
import {reportToolEffect} from '../runtime/tool-effect-feedback.js'
import {parseSkillFrontmatter} from '../native-skill-filesystem.js'
import {boundedRead,CONTENT_LIMIT} from './previous.js'
import {containsSecret,hash} from './format.js'
import {ownedSkillRoots,pathSafe,skillIdentity} from './skill-inventory.js'

const PREFIX='skills/'
const factories={read:createReadTool,write:createWriteTool,edit:createEditTool}
const fail=code=>failure('SKILL_FILE_'+code)
function targetFor(paths,path){
 if(typeof path!=='string'||!path.startsWith(PREFIX))throw fail('PATH_REQUIRED')
 let parts;try{parts=path.slice(PREFIX.length).split('/').map(decodeURIComponent)}catch{throw fail('PATH_INVALID')}
 if(parts.some(part=>!part||part==='.'||part==='..'||/[\\/:\u0000-\u001f]/u.test(part)||/[ .]$/.test(part)))throw fail('PATH_INVALID')
 const target=resolve(paths.installRoot,...parts)
 const root=ownedSkillRoots(paths).find(item=>inside(item,target))
 if(!root)throw fail('NOT_OWNED')
 const within=relative(root,target)
 if(!within||isAbsolute(within))throw fail('PATH_INVALID')
 const segments=within.split(sep)
 if(segments.length===1&&segments[0].endsWith('.md')&&segments[0].length>3)return {root,target}
 if(segments.length>=2&&segments.at(-1)==='SKILL.md')return {root,target}
 throw fail('PATH_INVALID')
}
function parse(text){
 try{const skill=parseSkillFrontmatter(text);if(skill)return skill}catch{}
 throw fail('FRONTMATTER_INVALID')
}

export function routerSkillFiles(host){
 const paths=host.runtimePaths
 if(!paths?.installRoot||!paths.state)return undefined
 const matches=path=>typeof path==='string'&&path.startsWith(PREFIX)
 const execute=kind=>async(args,exec,validate=async()=>{})=>{
  const {path}=args,{root,target}=targetFor(paths,path)
  const pathLock=hash(process.platform==='win32'?target.toLowerCase():target),pathToken='router-skill-'+pathLock.slice(0,24)+'.md'
  const check=async()=>{exec.signal?.throwIfAborted();await pathSafe(target,root,paths.installRoot)}
  const read=async()=>{
   await check()
   const file=await boundedRead(target,undefined,{root:paths.installRoot})
   exec.signal?.throwIfAborted()
   if(file&&containsSecret(file.text))throw fail('SENSITIVE_CONTENT')
   return file?.text
  }
  const initial=await read()
  if(kind!=='write'&&initial===undefined)throw fail('NOT_FOUND')
  const factory=factories[kind]
  let committed=false,writePending
  const run=async()=>{
   const writeFile=(_target,text)=>writePending=(async()=>{
    await check()
    if(typeof text!=='string'||Buffer.byteLength(text)>CONTENT_LIMIT||containsSecret(text)||/\x00/.test(text))throw fail('CONTENT_INVALID')
    const next=parse(text)
    // Editing a skill's description or procedure must not silently overwrite the identity.
    if(initial!==undefined&&next.name!==parse(initial).name)throw fail('NAME_CHANGED')
    await validate()
    await check()
    if(await read()!==initial)throw fail('CHANGED')
    exec.signal?.throwIfAborted()
    try{await atomicWrite(target,text);committed=true}catch(error){if(error?.committed)host.get('skills')?.invalidateCache();throw error}
    host.get('skills')?.invalidateCache()
    if(await read()!==text)throw Object.assign(fail('WRITE_UNCONFIRMED'),{committed:true})
   })()
   const operations=kind==='read'?{access:check,readFile:async()=>Buffer.from(initial),detectImageMimeType:async()=>undefined}:kind==='edit'?{access:check,readFile:async()=>Buffer.from(initial),writeFile}:{mkdir:check,writeFile}
   const model=exec.agent?.piSession?.model
   let result
   try{result=await factory(paths.installRoot,{operations}).execute(exec.callId,{...args,path:pathToken},exec.signal,undefined,{cwd:paths.installRoot,model})}finally{if(writePending)await Promise.allSettled([writePending])}
   const text=result.content.filter(block=>block.type==='text').map(block=>block.text.replaceAll(pathToken,path)).join('\n')
   return kind==='read'?{kind:'night-router-skill-file',text,view:{entries:[]}}:reportToolEffect({text},'confirmed')
  }
  if(kind==='read')return run()
  const locks=join(paths.state,'router-skill-maintenance')
  try{return await withLock(join(locks,'path-'+pathLock+'.lock'),async()=>{
   if(await read()!==initial)throw fail('CHANGED')
   if(initial===undefined)return run()
   const name=parse(initial).name,id=skillIdentity({name,provider:'filesystem',path:target,installRoot:paths.installRoot})
   // Coordinate with the old installed-Skill mutation endpoint during transition.
   return withLock(join(locks,id+'.lock'),run)
  })}catch(error){
   if(!(error instanceof Error))throw error
   throw reportToolEffect(error,committed?'confirmed':error.committed?'unknown':'not-executed')
  }
 }
 return {matches,read:execute('read'),write:execute('write'),edit:execute('edit')}
}
