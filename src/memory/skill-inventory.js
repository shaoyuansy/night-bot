import {boundedRead} from './previous.js'
import {lstat,readdir,rename} from 'node:fs/promises'
import {join,resolve,relative,dirname,basename} from 'node:path'
import {parseFrontmatter} from '@earendil-works/pi-coding-agent'
import {atomicWrite,failure,readRegular,withLock} from '../runtime/files.js'
import {inside} from '../runtime/paths.js'
import {parseSkillFrontmatter} from '../native-skill-filesystem.js'
import {checkedText,checkedTextWithLimit,containsSecret,hash} from './format.js'
import {parseDocument} from 'yaml'
export const contentVersion=(content,provider)=>{let body=provider==='learned'?content.replace(/^NIGHT_LEARNED_SCOPE=[^\n]*\n?/gm,''):content;try{body=parseFrontmatter(body).body}catch{}return hash(body.replaceAll('\r\n','\n').trim())}
export const skillIdentity=({name,provider,path,installRoot})=>hash(JSON.stringify([provider,name,path&&installRoot&&inside(installRoot,path)?'install:'+relative(installRoot,path).split('\\').join('/'):path??null]))
export function botSkillRoots(paths,extra=[]){return [...new Set([paths.skills,paths.agentsHome&&join(paths.agentsHome,'skills'),paths.harnessHome&&join(paths.harnessHome,'skills'),...extra.map(path=>resolve(paths.installRoot,path))].filter(Boolean))]}
export function commonSkillPath(paths,path){const owned=[paths.skills,paths.agentsHome&&join(paths.agentsHome,'skills'),paths.harnessHome&&join(paths.harnessHome,'skills')].filter(Boolean);return owned.some(root=>inside(root,path))||![paths.state,paths.memory,paths.secrets,paths.workspaces,paths.cache,paths.logs,paths.runtime,paths.temp,paths.attachments].filter(Boolean).some(root=>inside(root,path))}
export async function pathSafe(path,root,installRoot=root){if(!inside(root,path)||!inside(installRoot,root))throw failure('SKILL_INVENTORY_PATH_UNSAFE');let at=resolve(path);for(;;){const info=await lstat(at).catch(error=>{if(error.code==='ENOENT')return;throw error});if(info?.isSymbolicLink()||info?.isFile()&&info.nlink!==1)throw failure('SKILL_INVENTORY_PATH_UNSAFE');if(at===installRoot||dirname(at)===at)break;at=dirname(at)}}
// File inventory is not a model use. Metadata/body hashing never increments calls.
export async function installedSkills(paths,extra=[],{onContent}={}){
 const roots=botSkillRoots(paths,extra),items=[],issues=[],selected=new Set(),files=new Map();let visited=0
 for(const root of roots){
  if(paths.installRoot&&!inside(paths.installRoot,root)){issues.push('配置目录不属于当前安装');continue}
  const walk=async(path,depth)=>{
   if(!commonSkillPath(paths,path)){issues.push('已跳过非公共技能的私有数据目录');return}
   if(++visited>10000||depth>24){issues.push('目录盘点超过安全上限');return}
   try{await pathSafe(path,root,paths.installRoot??root);const entries=await readdir(path,{withFileTypes:true}).catch(error=>{if(error.code==='ENOENT')return [];throw error})
    for(const entry of entries.sort((a,b)=>a.name.localeCompare(b.name))){const file=join(path,entry.name)
     if(entry.isSymbolicLink()){issues.push('已跳过符号链接资源');continue}
     if(entry.isDirectory()){await walk(file,depth+1);continue}
     if(!entry.isFile()||!(entry.name==='SKILL.md'||depth===0&&entry.name.endsWith('.md')))continue
     if(++visited>10000){issues.push('目录盘点超过安全上限');break}
     try{await pathSafe(file,root,paths.installRoot??root);const loaded=await boundedRead(file,undefined,{root:paths.installRoot??root});if(!loaded)continue;const raw=loaded.text,info=await lstat(file);let parsed;try{parsed=parseSkillFrontmatter(raw)}catch{}
     const priorFile=files.get(file);if(priorFile?.discovered||priorFile&&!((depth===0&&entry.name.endsWith('.md'))||(depth===1&&entry.name==='SKILL.md')))continue
     const registeredRoot=paths.mode!=='legacy'||extra.map(value=>resolve(paths.installRoot,value)).includes(root)||root===join(paths.agentsHome,'skills')
     const name=parsed?.name??(entry.name==='SKILL.md'?basename(path):entry.name),discoverable=registeredRoot&&(depth===0&&entry.name.endsWith('.md')||depth===1&&entry.name==='SKILL.md'),duplicate=parsed&&selected.has(parsed.name)
     const available=!!parsed&&discoverable&&!duplicate&&(parsed.invocation.modelInvocable||parsed.invocation.userInvocable)
     if(parsed&&discoverable&&!duplicate)selected.add(parsed.name)
     const item={id:skillIdentity({name,provider:'filesystem',path:file,installRoot:paths.installRoot}),kind:'skill',scope:'bot',origin:'installed',name,location:relative(paths.installRoot??root,file).split('\\').join('/'),status:available?'applied':!parsed?'invalid':duplicate?'shadowed':!discoverable?'undiscovered':'disabled',revision:hash(raw),contentVersion:parsed?contentVersion(parsed.content):null,updatedAt:info.mtime.toISOString(),createdAt:info.birthtimeMs>0?info.birthtime.toISOString():null,modelInvocable:parsed?.invocation.modelInvocable??false,userInvocable:parsed?.invocation.userInvocable??false};if(priorFile)Object.assign(priorFile.item,item);else items.push(item);files.set(file,{item:priorFile?.item??item,discovered:discoverable});await onContent?.(item,{...loaded,path:file})
     }catch{issues.push('部分技能文件不可安全读取')}
    }
   }catch{issues.push('部分技能目录或文件不可安全读取')}
  }
  await walk(root,0)
 }
 return {items,issues:[...new Set(issues)],complete:issues.length===0}
}

export const ownedSkillRoots=paths=>paths.mode==='portable'?botSkillRoots(paths).filter(root=>inside(paths.config,root)):[]
export async function inspectRouterSkills(paths,extra,key){
 const rows=new Map(),owned=ownedSkillRoots(paths)
 const {items,complete}=await installedSkills(paths,extra,{onContent:(item,file)=>{
  if(key===item.name&&!containsSecret(file.text)){const parsed=parseSkillFrontmatter(file.text);if(parsed)rows.set(item.id,{body:parsed.content,description:parsed.description})}
 }})
 return {complete,items:items.filter(item=>!key||item.name===key).map(({location,...item})=>({...item,...rows.get(item.id),...owned.some(root=>inside(root,resolve(paths.installRoot,location)))&&item.status!=='invalid'?{editable:true,filePath:'skills/'+location.split('/').map(encodeURIComponent).join('/')}:{editable:false}}))}
}

export async function maintainInstalledSkill(host,args,proof,validate){
 const {installedId:id,expectedSha256,action,operationId}=args,paths=host.runtimePaths
 if(!/^[a-f0-9]{64}$/.test(id)||!/^[a-f0-9]{64}$/.test(expectedSha256)||!['upsert','delete'].includes(action)
  ||[args.key,args.expectedRevision,args.newKey,args.steps,args.reason,args.applicability].some(value=>value!==undefined)
  ||(action==='upsert')!==(args.body!==undefined||args.description!==undefined))throw failure('SKILL_MAINTENANCE_INVALID')
 const description=args.description===undefined?undefined:checkedText(args.description)
 const body=args.body===undefined?undefined:checkedTextWithLimit(args.body,24000)
 if(body&&(/^---(?:\r?\n|$)/.test(body)||/NIGHT_LEARNED_SCOPE=/.test(body)))throw failure('SKILL_MAINTENANCE_INVALID')
 const directory=join(paths.state,'router-skill-maintenance'),receiptPath=join(directory,id+'.json'),operation=hash(operationId)
 const input=hash(JSON.stringify([action,expectedSha256,description,body]))
 return withLock(join(directory,id+'.lock'),async()=>{
  await validate()
  const records=JSON.parse(await readRegular(receiptPath)??'{}'),known=records[operation]
  if(known?.input!==undefined&&known.input!==input)throw failure('SKILL_MAINTENANCE_OPERATION_CONFLICT')
  if(known?.result)return {...known.result,duplicate:true}
  const roots=ownedSkillRoots(paths)
  let selected
  await installedSkills(paths,[],{onContent:(item,file)=>{if(item.id===id&&item.status!=='invalid')selected={item,file}}})
  const target=selected?.file.path??(known&&resolve(paths.installRoot,known.location)),root=target&&roots.find(root=>inside(root,target))
  if(!root)throw failure('SKILL_MAINTENANCE_NOT_OWNED')
  const read=async path=>{await pathSafe(path,root,paths.installRoot);return (await boundedRead(path,undefined,{root:paths.installRoot}))?.text}
  const withdrawn=target+'.withdrawn-'+operation,original=await read(target)
  let next,revision=known?.revision
  if(!known){
   if(original===undefined||hash(original)!==expectedSha256)throw failure('SKILL_MAINTENANCE_REVISION_CONFLICT')
   if(Object.values(records).some(record=>!record.result))throw failure('SKILL_MAINTENANCE_UNCONFIRMED')
   if(containsSecret(original))throw failure('MEMORY_SECRET_REFUSED')
   if(action==='upsert'){
    const match=/^(---\r?\n)([\s\S]*?)(\r?\n---\r?\n)([\s\S]*)$/.exec(original)
    if(!match)throw failure('SKILL_MAINTENANCE_INVALID')
    let header=match[2]
    if(description!==undefined){const doc=parseDocument(header);if(doc.errors.length)throw failure('SKILL_MAINTENANCE_INVALID');doc.set('description',description);header=doc.toString().trimEnd()}
    next=match[1]+header+match[3]+(body===undefined?match[4]:body+String.fromCharCode(10))
    if(parseSkillFrontmatter(next)?.name!==selected.item.name)throw failure('SKILL_MAINTENANCE_INVALID')
    revision=hash(next)
   }else if(await read(withdrawn)!==undefined)throw failure('SKILL_MAINTENANCE_UNCONFIRMED')
   records[operation]={input,proof,location:selected.item.location,revision}
   await atomicWrite(receiptPath,JSON.stringify(records))
   await validate()
   if(await read(target)!==original)throw failure('SKILL_MAINTENANCE_REVISION_CONFLICT')
   if(action==='delete')await rename(target,withdrawn)
   else await atomicWrite(target,next)
  }
  const saved=await read(target)
  if(action==='delete'?saved!==undefined||hash(await read(withdrawn)??'')!==expectedSha256:saved===undefined||hash(saved)!==revision)throw Object.assign(failure('SKILL_MAINTENANCE_UNCONFIRMED'),{committed:true})
  host.get('skills').invalidateCache()
  const result={ok:true,persisted:true,action,installedId:id,active:action!=='delete',...revision?{revision}:{}}
  records[operation].result=result
  try{await atomicWrite(receiptPath,JSON.stringify(records))}catch(cause){throw Object.assign(failure('SKILL_MAINTENANCE_UNCONFIRMED'),{cause,committed:true})}
  return result
 })
}
