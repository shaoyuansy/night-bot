
import {DatabaseSync} from 'node:sqlite'
import {resolve,join,basename} from 'node:path'
import {mkdir,open,lstat,link,unlink} from 'node:fs/promises'
import {createHash,randomUUID} from 'node:crypto'
import {createReadStream} from 'node:fs'
import {MATERIAL_TEXT_LIMIT} from './previous.js'
import {hash,containsSecret,label,isStructuredMemory} from './format.js'
import {MarkdownMemoryStore} from './store.js'
import {entryPath} from './layered-format.js'
import {acquireLock,failure} from '../runtime/files.js'

const fail=code=>{throw failure('KNOWLEDGE_MIGRATION_'+code)}
const scope={kind:'bot',id:hash('bot:shared'),actor:hash('knowledge-migration')}
const identifier=/^[a-f0-9-]{36}$/
const hex=/^[a-f0-9]{64}$/
const suffix=name=>(/\.[a-z0-9]{1,9}$/i.exec(name)?.[0]??'.bin').toLowerCase()
const string=value=>typeof value==='string'
const line=(value,limit)=>String(value).replace(/\s+/gu,' ').trim().slice(0,limit)
const tag=value=>line(value,70).replace(/[^\p{L}\p{N}_. -]/gu,'-').replace(/^[^\p{L}\p{N}]+/u,'')
const destination=value=>value.topic??value.indexPath?.[0]
const mainCategory=value=>label(tag(destination(value)??''))?tag(destination(value)):'参考资料'
function record(row){
 const value=JSON.parse(row.body)
 if(value.id!==row.id||value.kind!==row.kind||value.version!==row.version||!identifier.test(value.id)||!Number.isSafeInteger(value.version)||value.version<1||!string(value.name)||containsSecret(value.name))fail('SOURCE_INVALID')
 if(value.kind==='file'){
  if(!string(value.fileName)||basename(value.fileName)!==value.fileName||/[\\/\0]/u.test(value.fileName)||containsSecret(value.fileName)||!hex.test(value.sha256)||!Number.isSafeInteger(value.size)||value.size<0)fail('FILE_INVALID')
 }else if(value.kind!=='knowledge'||!string(value.body)||!value.body.trim()||/<!--\s*\/?memory:|\0/.test(value.body)||containsSecret(value.body)||!Array.isArray(value.links)||!Array.isArray(value.indexPath))fail('SOURCE_INVALID')
 return value
}
const pathFor=file=>'materials/'+file.sha256+suffix(file.fileName)
const markdownName=value=>value.replace(/[[\]\\]/g,'\\$&')
function publishedSources(db,taskDb){
 const candidates=new Map()
 for(const row of db.prepare("SELECT source,result FROM shared_audit WHERE action IN ('publish','update','import','publish-import-file','publish-import-knowledge') ORDER BY sequence DESC").iterate()){
  const result=JSON.parse(row.result),source=JSON.parse(row.source)
  for(const ref of [result,result.file,result.knowledge]){
   if(!ref?.id||!Number.isSafeInteger(ref.version))continue
   const key=ref.id+':'+ref.version
   if(!candidates.has(key))candidates.set(key,source)
  }
 }
 return value=>{
  const source=candidates.get(value.id+':'+value.version)
  if(!source)return false
  if(!source.sourceId)return !['channel','message'].includes(source.kind)
  if(!taskDb)return false
  const row=taskDb.prepare("SELECT body FROM dynamic_sources WHERE id=?").get(source.sourceId)
  if(!row)return false
  const current=JSON.parse(row.body)
  if(current.retracted||current.authorizationRevoked||current.archiveRestoreHold||current.triageHold||current.version!==source.version)return false
  const latest=taskDb.prepare("SELECT max(json_extract(body,'$.version')) AS latest FROM dynamic_sources WHERE json_extract(body,'$.groupId')=? AND json_extract(body,'$.messageId')=?").get(current.groupId,current.messageId)
  return latest.latest===current.version
 }
}
function plan(db,taskDb){
 const stillCurrent=publishedSources(db,taskDb)
 const rows=db.prepare('SELECT i.id,i.version,i.kind,v.body FROM shared_items i LEFT JOIN shared_versions v ON v.id=i.id AND v.version=i.version WHERE i.withdrawn=0 ORDER BY i.kind,i.id').all()
 const all=rows.map(record),current=all.filter(stillCurrent),withheld=all.filter(row=>!current.includes(row)).map(row=>[row.id,row.version]),knowledge=current.filter(row=>row.kind==='knowledge'),files=new Map(current.filter(row=>row.kind==='file').map(row=>[row.id+':'+row.version,row]))
 const withdrawnLinks=new Set(all.filter(row=>row.kind==='knowledge'&&!current.includes(row)).flatMap(row=>row.links.map(ref=>ref?.id+':'+ref?.version)))
 const linked=new Set()
 for(const entry of knowledge)for(const ref of entry.links){
  if(!identifier.test(ref.id)||!Number.isSafeInteger(ref.version)||ref.version<1)fail('FILE_LINK_INVALID')
  const key=ref.id+':'+ref.version
  if(files.has(key)){linked.add(key);continue}
  const row=db.prepare("SELECT i.id,v.version,i.kind,v.body FROM shared_items i JOIN shared_versions v ON v.id=i.id AND v.version=? WHERE i.id=? AND i.kind='file' AND i.withdrawn=0").get(ref.version,ref.id)
  if(!row)fail('FILE_LINK_UNAVAILABLE')
  const file=record(row)
  if(!stillCurrent(file))fail('FILE_SOURCE_WITHHELD')
  files.set(key,file);linked.add(key)
 }
 for(const key of withdrawnLinks)if(!linked.has(key))files.delete(key)
 const items=knowledge.map(entry=>{
  const refs=entry.links.map(ref=>files.get(ref.id+':'+ref.version))
  const description=entry.indexPath.slice(1).map(tag).filter(Boolean).join(' / ')
  const origin='旧知识条目 '+entry.id+'，版本 '+entry.version+'，正文 SHA-256 '+hash(entry.body)
  // Retain exact source text rather than paraphrase; old catalog sections
  // become separate memory categories. References below do not copy bytes.
  const text=entry.body+'\n\n'+(description?'原分类：'+description+'\n\n':'')
    +refs.map(file=>'- ['+markdownName(file.fileName)+'](../../../'+pathFor(file)+')').join('\n')
    +(refs.length?'\n\n':'')+'来源：'+origin
  return {source:entry,topic:mainCategory(entry),text,bodyHash:hash(entry.body),materials:refs.map(pathFor)}
 })
 for(const [key,file] of files)if(!linked.has(key))items.push({source:file,topic:label(tag(destination(file)??''))?mainCategory(file):'参考资料',
  text:'原始资料：['+markdownName(file.fileName)+'](../../../'+pathFor(file)+')\n\n来源：旧资料 '+file.id+'，版本 '+file.version+'，SHA-256 '+file.sha256,bodyHash:file.sha256})
 const sourceDigest=hash(JSON.stringify([withheld,items.map(({source,topic,bodyHash,text})=>[source.id,source.version,topic,bodyHash,hash(text)]),[...files.values()].map(file=>[file.id,file.version,file.sha256,file.size])]))
 const history=db.prepare('SELECT count(*) AS count FROM shared_versions').get().count-rows.length
 return {items,files:[...files.values()],sourceDigest,knowledge:knowledge.length,currentFiles:current.length-knowledge.length,history,withheld:withheld.length}
}
function* bytes(db,file){
 const id=db.prepare('SELECT payload_id FROM shared_file_payloads WHERE id=? AND version=?').get(file.id,file.version)?.payload_id
 if(id){
  let sequence=0
  for(const row of db.prepare('SELECT sequence,bytes FROM shared_file_chunks WHERE payload_id=? ORDER BY sequence').iterate(id)){
   if(row.sequence!==sequence++||!row.bytes.length)fail('FILE_INTEGRITY')
   yield row.bytes
  }
 }else{
  const size=db.prepare('SELECT length(bytes) AS size FROM shared_versions WHERE id=? AND version=?').get(file.id,file.version)?.size
  if(size!==file.size)fail('FILE_INTEGRITY')
  const chunk=1024*1024,read=db.prepare('SELECT substr(bytes,?,?) AS bytes FROM shared_versions WHERE id=? AND version=?')
  for(let offset=0;offset<size;offset+=chunk)yield read.get(offset+1,chunk,file.id,file.version).bytes
 }
}
async function ensureAttachment(db,dir,file,{apply,replay}){
 // Only retire a source after the same native read path can open its originals.
 if(!/\.(?:md|markdown|txt|csv|tsv|json|xml|ya?ml|ini|log|toml)$/iu.test(file.fileName)||file.size>MATERIAL_TEXT_LIMIT)fail('FILE_NATIVE_READ_UNSUPPORTED')
 const target=join(dir,pathFor(file)),parts=createHash('sha256'),decoder=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true})
 let size=0,tail=''
 function text(part,stream){
  let decoded
  try{decoded=decoder.decode(part,{stream})}catch{fail('FILE_NATIVE_READ_UNSUPPORTED')}
  if(/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(decoded))fail('FILE_NATIVE_READ_UNSUPPORTED')
  if(containsSecret(tail+decoded))fail('FILE_SECRET_REFUSED')
  tail=(tail+decoded).slice(-512)
 }
 for(const chunk of bytes(db,file)){
  size+=chunk.byteLength;parts.update(chunk);text(chunk,true)
 }
 text(undefined,false)
 if(size!==file.size||parts.digest('hex')!==file.sha256)fail('FILE_INTEGRITY')
 if(!apply&&!replay)return
 const materials=join(dir,'materials')
 if(apply)await mkdir(materials,{recursive:true,mode:0o700})
 const parent=await lstat(materials)
 if(!parent.isDirectory()||parent.isSymbolicLink())fail('FILE_TARGET_INVALID')
 const previous=await lstat(target).catch(error=>{if(error.code==='ENOENT')return null;throw error})
 if(!previous){
  if(!apply)fail('FILE_TARGET_INVALID')
  const temp=join(materials,'.tmp-knowledge-'+randomUUID())
  const handle=await open(temp,'wx',0o600)
  try{
   try{for(const chunk of bytes(db,file))await handle.writeFile(chunk);await handle.sync()}finally{await handle.close()}
   await link(temp,target).catch(error=>{if(error.code!=='EEXIST')throw error})
  }finally{await unlink(temp)}
 }
 if(process.platform!=='win32'){const directory=await open(materials,'r');try{await directory.sync()}finally{await directory.close()}}
 const stored=await lstat(target)
 if(!stored.isFile()||stored.isSymbolicLink()||stored.nlink!==1||stored.size!==file.size)fail('FILE_TARGET_INVALID')
 const check=createHash('sha256')
 for await(const chunk of createReadStream(target))check.update(chunk)
 if(check.digest('hex')!==file.sha256)fail('FILE_TARGET_CHANGED')
}
const legacyGuidance='\n\n**Why:** Imported from an existing knowledge record; no extra factual inference.\n\n**How to apply:** Use within the original subject and scope. Check the current authoritative source before applying time-sensitive information.'
function legacyStructuredImport(text){
 if(isStructuredMemory(text))return text
 const guidance=legacyGuidance
 const rendered='Summary: '+text+guidance
 if(isStructuredMemory(rendered))return rendered
 // Keep literal Markdown readable, but disambiguate headings belonging to the old record.
 return 'Summary: Original knowledge record.\n\n'+text.split('\n').map(line=>'> '+line).join('\n')+guidance
}

function structuredImport(text){
 const originMarker='\n\n来源：'
 const originAt=text.lastIndexOf(originMarker)
 if(originAt<0)fail('MEMORY_IMPORT_SOURCE_MISSING')
 const original=text.slice(0,originAt)
 const origin=text.slice(originAt+originMarker.length)
 const body=/^\s*(?:Summary:|\*\*(?:Why|How to apply|Source):\*\*)/mu.test(original)||original.trimStart()!==original
  ?'Summary: Original knowledge record.\n\n'+original.split('\n').map(line=>'> '+line).join('\n')
  :'Summary: '+original
 const rendered=body+'\n\n**Source:** '+origin
 if(!isStructuredMemory(rendered))fail('MEMORY_IMPORT_SOURCE_MISSING')
 return rendered
}
function matchesImport(text,item){
 return [item.text,structuredImport(item.text),legacyStructuredImport(item.text)].includes(text)
}

// Repair only the old knowledge import format; preserve text, evidence and links.
export async function normalizeImportedKnowledge(store,{apply=false,expectedDigest}={}){
 return store.transaction(scope,state=>{
  const updates=[]
  for(const {entries} of state.topics.values())for(const entry of entries){
   if(entry.migration?.kind!=='instance-knowledge'||isStructuredMemory(entry.text))continue
   updates.push({entry,text:structuredImport(entry.text)})
  }
  const digest=hash(JSON.stringify(updates.map(({entry})=>[entry.id,entry.revision,hash(entry.text)]).sort(([a],[b])=>a.localeCompare(b))))
  if(apply&&digest!==expectedDigest)fail('MEMORY_FORMAT_CHANGED')
  if(apply&&updates.length){
   const at=new Date(store.now()).toISOString()
   for(const {entry,text} of updates)Object.assign(entry,{text,revision:entry.revision+1,updatedAt:at})
   state.mark()
  }
  return {count:updates.length,digest}
 })
}

export async function migrateKnowledgeToMemory(installRoot,{apply=false,expectedDigest}={}){
 const root=resolve(installRoot)
 const run=async()=>{
  const path=join(root,'data/state/shared-resources.sqlite')
  const info=await lstat(path).catch(error=>{if(error.code==='ENOENT')return null;throw error})
  if(!info)return {status:'absent',ready:true,knowledge:0,files:0}
  if(!info.isFile()||info.isSymbolicLink()||info.nlink!==1)fail('SOURCE_INVALID')
  const db=new DatabaseSync(path,{readOnly:true})
  let taskDb
  try{
   db.exec('BEGIN')
   const taskPath=join(root,'data/state/tasks.sqlite'),taskInfo=await lstat(taskPath).catch(error=>{if(error.code==='ENOENT')return null;throw error})
   if(taskInfo){
    if(!taskInfo.isFile()||taskInfo.isSymbolicLink()||taskInfo.nlink!==1)fail('TASK_SOURCE_INVALID')
    taskDb=new DatabaseSync(taskPath,{readOnly:true});taskDb.exec('BEGIN')
   }
   const proposed=plan(db,taskDb)
   if(apply&&(!hex.test(expectedDigest??'')||expectedDigest!==proposed.sourceDigest))fail('SOURCE_CHANGED')
   const store=new MarkdownMemoryStore(join(root,'data/memory')),dir=store.directory(scope)
   const keyFor=item=>'kb-'+item.source.id+'-v'+item.source.version
   const targets=new Set(proposed.items.map(item=>entryPath(item.topic,keyFor(item))))
   function version(meta){
    const receipt=meta.knowledgeImport
    if(receipt!==undefined){
     if(receipt.version!==1||receipt.sourceDigest!==proposed.sourceDigest)fail('SOURCE_CHANGED_AFTER_MIGRATION')
     return true
    }
    // Images which originally imported without a receipt may only adopt it
    // for the exact catalog they published, not mix old and new versions.
    if(meta.entryDescriptors?.some(row=>/^kb-[a-f0-9-]{36}-v[1-9]\d*$/.test(row.key)&&!targets.has(row.path)))fail('SOURCE_CHANGED_AFTER_MIGRATION')
    return false
   }
   const replay=version(JSON.parse(await store.file(dir,'scope.json')??'{}'))
   // Check every source record before writing a single material.
   for(const item of proposed.items)structuredImport(item.text)
   for(const file of proposed.files)await ensureAttachment(db,dir,file,{apply:false,replay:apply&&replay})
   if(apply)await store.index(scope,{headersOnly:true})
   const result={status:apply?'applied':'ready',ready:true,sourceDigest:proposed.sourceDigest,knowledge:proposed.knowledge,files:proposed.currentFiles,
    referencedAndCurrentFiles:proposed.files.length,memoryEntries:proposed.items.length,retainedHistoricalVersions:proposed.history,withheldSourceVersions:proposed.withheld}
   if(!apply||replay){await store.close();return result}
   for(const file of proposed.files)await ensureAttachment(db,dir,file,{apply:true,replay:false})
   await store.transaction(scope,state=>{
    if(version(state.meta))return
    for(const item of proposed.items){
     const key=keyFor(item),current=state.topics.get(item.topic)??{topic:item.topic,entries:[]}
     const existing=current.entries.find(row=>row.key===key)||[...state.topics.entries()].flatMap(([,topic])=>topic.entries).find(row=>row.key===key)
     if(existing){
      if(!matchesImport(existing.text,item)||!current.entries.includes(existing))fail('MEMORY_CONFLICT')
      continue
     }
     const at=item.source.provenance?.recordedAt??'1970-01-01T00:00:00.000Z',id=randomUUID()
     current.entries.push({id,key,text:structuredImport(item.text),revision:1,scope:scope.kind,createdAt:at,updatedAt:at,
      source:{sessionId:'knowledge-migration',messageId:item.source.id+':'+item.source.version,observedAt:at,actor:scope.actor},
      migration:{kind:'instance-knowledge',id:item.source.id,version:item.source.version,bodySha256:item.bodyHash,...item.materials.length?{materials:item.materials}:{}}})
     state.indexEntries.push({id,path:entryPath(item.topic,key),title:line(item.source.name,120),summary:line(item.source.body??item.source.fileName,200)})
     state.topics.set(item.topic,current)
     state.mark()
    }
    state.meta.knowledgeImport={version:1,sourceDigest:proposed.sourceDigest}
    state.mark()
   })
   for(const item of proposed.items){
    const found=await store.read(scope,{path:entryPath(item.topic,keyFor(item))})
    if(found.entries.length!==1||!matchesImport(found.entries[0].text,item)||found.entries[0].migration?.bodySha256!==item.bodyHash)fail('MEMORY_READBACK')
   }
   await store.close()
   return result
  }finally{taskDb?.close();db.close()}
 }
 if(!apply)return run()
 const release=await acquireLock(join(root,'data/runtime/.host.lock'),{timeoutMs:0})
 try{return await run()}finally{await release()}
}
