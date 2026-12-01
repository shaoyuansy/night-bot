import {createHash,randomUUID} from 'node:crypto'
import {DatabaseSync} from 'node:sqlite'
import {containsSecret} from '../memory/format.js'

import {SHARED_FILE_CHUNK_BYTES} from './file-input.js'
const INLINE_RETURN_BYTES=8*1024*1024
const text=(value,max=240)=>typeof value==='string'&&value.trim()===value&&value.length>0&&value.length<=max&&!/[\u0000-\u001f\u007f]/u.test(value)
const actions=new Set(['index','search','read','publish','import','update','withdraw','forward','audit'])
const refPattern=/^[a-f0-9-]{36}$/u
const identity=value=>text(value,1024)
const fail=code=>{throw Object.assign(Error('SHARED_'+code),{code:'SHARED_'+code})}
const check=(condition,code='INVALID')=>{if(!condition)fail(code)}
const key=value=>value.normalize('NFKC').toLowerCase()
const hex=value=>createHash('sha256').update(value).digest('hex')
const versionOf=value=>Number.isSafeInteger(value)&&value>0
const onlyKeys=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).every(field=>keys.includes(field))
const safeFilename=name=>text(name,180)&&!/[/\\<>:"|?*]/u.test(name)&&!/[. ]$/u.test(name)&&! /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(name)
const validIndexPath=value=>Array.isArray(value)&&value.length<=8&&value.every(segment=>text(segment,80)&&!/[\\/]/u.test(segment)&&!['.','..'].includes(segment)&&!containsSecret(segment))
export function validSharedFilename(name){return safeFilename(name)}
export function parseSharedDirective(text){
 if(typeof text!=='string'||!text.startsWith('/shared ')||text.length>48000)return null
 try{
  const input=JSON.parse(text.slice(8))
  return ['publish','update','withdraw','forward'].includes(input?.action)?input:null
 }catch{return null}
}
const instanceSharingDenied=source=>/(?:仅|只)(?:在|给)?本群|只在本会话|不要共享|不公开|private only|only in this chat/iu.test(source)
// Work can import only a file named in the authenticated request. Intent
// and condition handling belong to the model, not to a preferred clause order.
export function sharedImportRequested(source,path){
 if(typeof source!=='string'||typeof path!=='string'||!path.startsWith('work/'))return false
 const input=source.trim()
 if(/^\s*(?:[>「『“"《]|\x60\x60\x60|(?:请(?:帮我)?\s*)?(?:翻译|改写|复述|引用|假如|假设)|(?:please\s+)?(?:translate|quote|rewrite)\b)/iu.test(input)
  ||/(?:仅作示例|只是示例|只做翻译|仅翻译|不执行|不做迁入|(?:不要|先别|请勿|不用)(?:把[^。！？\n]{0,900}?)?(?:执行|迁入|导入|入库)|\b(?:do not|don't|never)\s+(?:import|execute)\b)/iu.test(input))return false
 const direct=input.replace(/^[\t ]*>.*$/gmu,' ').replace(/(?:“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*")/gu,' ')
 if(!/(?:知识库|knowledge[- ]base)/iu.test(direct)||instanceSharingDenied(direct))return false
 const named=[...new Set([...direct.matchAll(/(?:^|[\s`（(：:])(work\/[^\s`，,。；;）)！？]+)(?=$|[\s`，,。；;）)！？])/gu)].map(match=>match[1]))]
 return named.length===1&&named[0]===path
}

// The Router interprets ordinary-language intent. These guards reject
// clear non-instructions without requiring a canonical sentence structure.
const quotedRequest=source=>/^\s*(?:[>「『“"《]|\x60\x60\x60)|(?:示例|例句|引用|翻译|改写|复述|假如|假设|如果|是否可以|能不能说)|\b(?:translate|rewrite|rephrase|quote|example|hypothetical|suppose|what if)\b/iu.test(source)
const deniedRequest=source=>/(?:^|[，。；;\n])\s*(?:(?:请|先)\s*)?(?:不要|不用|不必|请勿|禁止|别|不能|不得)/u.test(source)||/(?:不要|不用|不必|请勿|禁止|先别|别|不能|不得)\s*(?:(?:把|将|帮我|给我|直接)\s*)?(?:发|转|传|入库|保存|发布|共享|存入|存到|执行|收录|记录|写入)|\b(?:do not|don't|never|not to)\s+(?:send|forward|attach|publish|save|store|execute)\b/iu.test(source)
const unquotedRequest=source=>source.replace(/^[\t ]*>.*$/gmu,' ').replace(/(?:“[^”]*”|「[^」]*」|『[^』]*』|《[^》]*》|"[^"]*"|`[^`]*`)/gu,' ')
export function sharedForwardRequested(source){
 if(typeof source!=='string'||source.length>4096)return false
 const scope=unquotedRequest(source).trim()
 if(quotedRequest(scope)||deniedRequest(scope))return false
 return /(?:发送|转发|发给我|发(?:一下|一份|这|那|到)|发来|把.+发(?:过来|给我|一下|来|到这里|到本群|[。.!！?？]?\s*$)|传给我|传到这里)|\b(?:send|forward|attach)\b/iu.test(scope)
  &&!/(?:发|转|传)(?:送|发)?(?:给|到)\s*(?!(?:我(?:\s|[。.!！?？;；，,]|$)|这里|本群|本会话|当前会话|这[里个群]))[\p{L}\p{N}@]|\b(?:send|forward|attach)\b[^\n]*\bto\s+(?!me\b|this\s+(?:chat|conversation|group)\b)[\p{L}@]/iu.test(scope)
}
export function sharedKnowledgePublicationRequested(source,name,body){
 if(typeof source!=='string'||Buffer.byteLength(source)>34000||!text(name)||typeof body!=='string'||!body.trim()||body.trim()!==body||Buffer.byteLength(body)>32768||containsSecret(name)||containsSecret(body))return false
 const bodyAt=source.indexOf(body)
 if(bodyAt<0)return false
 // Evaluate intent/visibility outside the exact user-supplied text. Explicit
 // trailing revocation still wins if a tool tried to include it in the body.
 const originalCommand=source.slice(0,bodyAt)+' '+source.slice(bodyAt+body.length)
 const command=unquotedRequest(originalCommand)
 if(/^\s*(?:[>「『“"《]|\x60\x60\x60)/u.test(source)||quotedRequest(command)||deniedRequest(command)||/(?:^|[。；;\n])\s*(?:不要(?:入库|保存|执行|共享)|不用(?:入库|保存)|先别(?:入库|保存))\s*[。！？.!?]?\s*$/u.test(body)||instanceSharingDenied(command))return false
 // The literal body and named destination ground the write; the Router
 // interprets whether the current message asks for it.
 return /(?:知识库|knowledge[- ]base)/iu.test(command)
}
function statedForwardVersion(source){
 const matches=[...source.matchAll(/(?:第\s*([1-9]\d*)\s*版|版本\s*([1-9]\d*)|\b(?:version\s+|v)([1-9]\d*)\b)/giu)]
 const versions=[...new Set(matches.map(match=>Number(match[1]??match[2]??match[3])))]
 check(versions.length<2&&versions.every(versionOf),'FORWARD_AMBIGUOUS')
 return versions[0]
}
function forwardNameMentioned(source,name){
 const match=key(name)
 if(!match)return false
 let i=source.indexOf(match)
 while(i!==-1){
  const first=match[0],last=match.at(-1),before=source[i-1],after=source[i+match.length]
  if(!(/[a-z0-9]/i.test(first)&&before&&/[a-z0-9._-]/i.test(before))&&!(/[a-z0-9]/i.test(last)&&after&&/[a-z0-9._-]/i.test(after)))return true
  i=source.indexOf(match,i+1)
 }
 return false
}

/** Host-only, instance-bound repository. No task or channel path is a lookup
 * key. Records are shared inside the instance; even old versions honor withdrawal. */
export function openSharedResources({dbPath,instanceId}){
 check(identity(instanceId),'INSTANCE_INVALID')
 const db=new DatabaseSync(dbPath)
 db.exec(`
   PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL;
   CREATE TABLE IF NOT EXISTS shared_instance(instance_id TEXT PRIMARY KEY) STRICT;
   CREATE TABLE IF NOT EXISTS shared_items(id TEXT PRIMARY KEY,kind TEXT NOT NULL,version INTEGER NOT NULL,
     name_key TEXT NOT NULL,withdrawn INTEGER NOT NULL DEFAULT 0,
     owner TEXT NOT NULL,scope TEXT NOT NULL,acl TEXT NOT NULL) STRICT;
   CREATE UNIQUE INDEX IF NOT EXISTS shared_current_names ON shared_items(kind,name_key) WHERE withdrawn=0;
   CREATE TABLE IF NOT EXISTS shared_versions(id TEXT NOT NULL,version INTEGER NOT NULL,body TEXT NOT NULL,bytes BLOB,
     PRIMARY KEY(id,version),FOREIGN KEY(id) REFERENCES shared_items(id)) STRICT;
   CREATE TABLE IF NOT EXISTS shared_file_payloads(id TEXT NOT NULL,version INTEGER NOT NULL,payload_id TEXT NOT NULL,
     PRIMARY KEY(id,version),FOREIGN KEY(id,version) REFERENCES shared_versions(id,version)) STRICT;
   CREATE TABLE IF NOT EXISTS shared_file_chunks(payload_id TEXT NOT NULL,sequence INTEGER NOT NULL,bytes BLOB NOT NULL,
     PRIMARY KEY(payload_id,sequence)) STRICT;
   CREATE TABLE IF NOT EXISTS shared_audit(sequence INTEGER PRIMARY KEY,operation TEXT UNIQUE,
     action TEXT NOT NULL,request_hash TEXT NOT NULL,resource_id TEXT,actor TEXT NOT NULL,scope TEXT NOT NULL,
     source TEXT NOT NULL,at TEXT NOT NULL,result TEXT NOT NULL) STRICT;
 `)
 const known=db.prepare('SELECT instance_id FROM shared_instance').all()
 if(known.length&&!(known.length===1&&known[0].instance_id===instanceId)){db.close();fail('INSTANCE_MISMATCH')}
 if(!known.length)db.prepare('INSERT INTO shared_instance VALUES (?)').run(instanceId)
 const item=id=>db.prepare('SELECT * FROM shared_items WHERE id=?').get(id)
 const version=(id,n)=>db.prepare('SELECT body FROM shared_versions WHERE id=? AND version=?').get(id,n)
 // Preserve the old owner/scope/acl columns for existing databases; access no longer depends on them.
 const inspect=(id,n)=>{
  check(typeof id==='string'&&refPattern.test(id)&&(n===undefined||versionOf(n)))
  const row=item(id);if(!row)fail('NOT_FOUND')
  check(row.withdrawn===0,'WITHDRAWN')
  const entry=version(id,n??row.version);if(!entry)fail('NOT_FOUND')
  return {row,entry:JSON.parse(entry.body)}
 }
 function current(id,expected){
  check(versionOf(expected))
  const {row}=inspect(id)
  check(row.version===expected,'VERSION_CONFLICT')
  return row
 }
 function normalizeLinks(links){
  check(Array.isArray(links)&&links.length<=12)
  return links.map(link=>{
   check(onlyKeys(link,['id','version'])&&versionOf(link.version))
   const {row}=inspect(link.id,link.version)
   check(row.kind==='file')
   return {id:link.id,version:link.version}
  })
 }
 const payloadId=(id,version)=>db.prepare('SELECT payload_id FROM shared_file_payloads WHERE id=? AND version=?').get(id,version)?.payload_id
 const attachPayload=(id,version,payload)=>db.prepare('INSERT INTO shared_file_payloads VALUES(?,?,?)').run(id,version,payload.id)
 function stagePayload(file,persist=true){
  check(Number.isSafeInteger(file.size)&&file.size>=0&&typeof file.chunks==='function')
  const id=persist?randomUUID():undefined,digest=createHash('sha256')
  const add=persist?db.prepare('INSERT INTO shared_file_chunks VALUES(?,?,?)'):undefined
  let size=0,sequence=0
  for(const chunk of file.chunks()){
   check(chunk instanceof Uint8Array&&chunk.length>0&&chunk.length<=SHARED_FILE_CHUNK_BYTES&&size+chunk.length<=file.size,'INTEGRITY')
   size+=chunk.length;digest.update(chunk);add?.run(id,sequence++,chunk)
  }
  check(size===file.size,'INTEGRITY')
  return {id,size,sha256:digest.digest('hex')}
 }
 function* fileChunks(entry){
  const payload=payloadId(entry.id,entry.version)
  if(payload){
   const read=db.prepare('SELECT bytes FROM shared_file_chunks WHERE payload_id=? AND sequence=?')
   for(let sequence=0;;sequence++){
    const row=read.get(payload,sequence)
    if(!row)break
    yield row.bytes
   }
  }else{
   // Legacy versions used a single SQLite BLOB. Read slices without pulling
   // that whole value through the JS boundary.
   const read=db.prepare('SELECT substr(bytes,?,?) AS bytes FROM shared_versions WHERE id=? AND version=?')
   check(db.prepare('SELECT length(bytes) AS size FROM shared_versions WHERE id=? AND version=?').get(entry.id,entry.version)?.size===entry.size,'INTEGRITY')
   for(let offset=0;offset<entry.size;offset+=SHARED_FILE_CHUNK_BYTES)yield read.get(offset+1,SHARED_FILE_CHUNK_BYTES,entry.id,entry.version).bytes
  }
 }
 function verifyFile(entry){
  const hash=createHash('sha256')
  let size=0
  for(const chunk of fileChunks(entry)){check(chunk instanceof Uint8Array&&chunk.length>0,'INTEGRITY');size+=chunk.length;hash.update(chunk)}
  check(size===entry.size&&hash.digest('hex')===entry.sha256,'INTEGRITY')
 }
 function sliceFile(entry,offset,length){
  check(Number.isSafeInteger(offset)&&offset>=0&&offset<=entry.size&&Number.isSafeInteger(length)&&length>=0)
  const out=Buffer.alloc(Math.min(length,entry.size-offset))
  let size=0
  for(const chunk of fileChunks(entry)){
   const end=size+chunk.length
   if(end>offset&&size<offset+out.length)Buffer.from(chunk.buffer,chunk.byteOffset,chunk.byteLength)
    .copy(out,Math.max(0,size-offset),Math.max(0,offset-size),Math.min(chunk.length,offset+out.length-size))
   size=end
   if(size>=offset+out.length)break
  }
  return out
 }
 function content(args,file,kind,id,n,source){
  const {name,topic,keywords=[],indexPath=[],body,links=[],fileName}=args
  check(text(name)&&!containsSecret(name))
  check(topic===undefined||text(topic)&&!containsSecret(topic))
  check(Array.isArray(keywords)&&keywords.length<=16&&keywords.every(word=>text(word,100)&&!containsSecret(word)))
  check(Array.isArray(links))
  check(validIndexPath(indexPath))
  if(kind==='file'){
   check(file&&safeFilename(fileName)&&!containsSecret(fileName))
   check(body===undefined&&links.length===0)
  }else{
   check(kind==='knowledge'&&file===undefined&&fileName===undefined&&typeof body==='string'&&body.trim()&&Buffer.byteLength(body)<=32768&&!containsSecret(body))
  }
  return {id,version:n,kind,name,...topic===undefined?{}:{topic},keywords,indexPath,
   ...(kind==='file'?{fileName,size:file.size,sha256:file.sha256}:{body,links:normalizeLinks(links)}),
   provenance:{recordedAt:new Date().toISOString(),publicationRef:hex(JSON.stringify(source))}}
 }
 function audit(principal,action,record,source,operation,requestHash){
  db.prepare('INSERT INTO shared_audit(operation, action, request_hash, resource_id, actor, scope, source, at, result) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(operation??null,action,requestHash,record.id??null,principal.actorId,principal.conversationId,JSON.stringify(source),new Date().toISOString(),JSON.stringify(record))
 }
 const metadata=({body,links,...rest})=>rest
 function* transaction(principal,args,{source,operation,bytes,file,patchExisting=false,streamFile=false}={}){
  check(identity(principal?.actorId)&&identity(principal?.conversationId),'AUTHORITY_REQUIRED')
  check(args&&actions.has(args.action)&&source&&typeof source==='object','INVALID')
  check(source&&Buffer.byteLength(JSON.stringify(source))<=8192,'INVALID')
  const {action,id}=args
  if(['publish','import','update','withdraw','forward'].includes(action))check(identity(operation),'OPERATION_REQUIRED')
  check(bytes===undefined||Buffer.isBuffer(bytes)&&file===undefined)
  check(file===undefined||['publish','update','import'].includes(action))
  if(bytes!==undefined){
   check(['publish','update','import'].includes(action))
   file={size:bytes.length,*chunks(){
    for(let offset=0;offset<bytes.length;offset+=SHARED_FILE_CHUNK_BYTES)yield bytes.subarray(offset,offset+SHARED_FILE_CHUNK_BYTES)
   }}
  }
  db.exec('BEGIN IMMEDIATE')
  try{
   const previous=operation&&db.prepare('SELECT request_hash,result,resource_id,action FROM shared_audit WHERE operation=?').get(operation)
   const staged=file===undefined?undefined:stagePayload(file,!previous)
   const requestHash=hex(JSON.stringify([principal.actorId,principal.conversationId,args,staged?.sha256??null,...patchExisting?[true]:[]]))
   let payload=staged
   const save=(entry)=>{
    db.prepare('INSERT INTO shared_versions VALUES(?,?,?,NULL)').run(entry.id,entry.version,JSON.stringify(entry))
    if(payload?.id)attachPayload(entry.id,entry.version,payload)
   }

   let result,returnedBytes,returnedFile
   if(previous){
    check(previous.request_hash===requestHash&&previous.action===action,'OPERATION_CONFLICT')
    if(action==='forward')inspect(id,args.version)
    result=JSON.parse(previous.result)
   }else if(action==='audit'){
    check(principal.operator===true,'FORBIDDEN')
    check(onlyKeys(args,['action','id','after'])&&typeof id==='string'&&refPattern.test(id)&&Number.isSafeInteger(args.after??0)&&(args.after??0)>=0)
    result={records:db.prepare('SELECT sequence,action,actor,scope,source,at FROM shared_audit WHERE resource_id=? AND sequence>? ORDER BY sequence LIMIT 100').all(id,args.after??0).map(row=>({...row,source:JSON.parse(row.source)}))}
   }else if(action==='index'){
    const {indexPath=[],offset=0,limit=20}=args
    check(onlyKeys(args,['action','indexPath','offset','limit'])&&validIndexPath(indexPath))
    check(Number.isSafeInteger(offset)&&offset>=0&&Number.isSafeInteger(limit)&&limit>0&&limit<=50)
    const rows=db.prepare("SELECT r.*,v.body FROM shared_items r JOIN shared_versions v ON v.id=r.id AND v.version=r.version WHERE r.withdrawn=0 AND (r.kind='knowledge' OR json_array_length(v.body,'$.indexPath')>0) ORDER BY r.name_key,r.id").iterate()
    const wanted=indexPath.map(key),branches=new Map(),entries=[]
    for(const row of rows){
     const entry=JSON.parse(row.body),path=entry.indexPath??[]
     if(path.length<wanted.length||!wanted.every((segment,i)=>segment===key(path[i])))continue
     if(path.length===wanted.length)entries.push({type:entry.kind==='file'?'file':'entry',...metadata(entry)})
     else if(!branches.has(key(path[wanted.length])))branches.set(key(path[wanted.length]),{type:'index',name:path[wanted.length],indexPath:path.slice(0,wanted.length+1)})
    }
    const nodes=[...[...branches.values()].sort((a,b)=>a.name.localeCompare(b.name)),...entries],page=nodes.slice(offset,offset+limit)
    result={status:page.length?'found':'not-found',indexPath,nodes:page,nextOffset:offset+page.length<nodes.length?offset+page.length:null}
   }else if(action==='search'){
    check(onlyKeys(args,['action','query','kind','offset','limit'])&&text(args.query)&&!containsSecret(args.query))
    check(args.kind===undefined||['file','knowledge'].includes(args.kind))
    const offset=args.offset??0,limit=args.limit??20
    check(Number.isSafeInteger(offset)&&offset>=0&&Number.isSafeInteger(limit)&&limit>0&&limit<=50)
    const rows=db.prepare('SELECT r.*,v.body FROM shared_items r JOIN shared_versions v ON v.id=r.id AND v.version=r.version WHERE r.withdrawn=0 AND (? IS NULL OR r.kind=?) ORDER BY r.name_key,r.id').iterate(args.kind??null,args.kind??null)
    const query=key(args.query),matches=[];let skipped=0,hasMore=false
    for(const row of rows){
     const entry=JSON.parse(row.body)
     if(![entry.name,entry.topic??'',...entry.keywords,...entry.indexPath??[]].some(field=>key(field).includes(query)))continue
     if(skipped++<offset)continue
     if(matches.length===limit){hasMore=true;break}
     matches.push(metadata(entry))
    }
    result={status:matches.length?'found':'not-found',matches,hasMore,nextOffset:hasMore?offset+matches.length:null}
   }else if(action==='read'||action==='forward'){
    check(onlyKeys(args,['action','id','version'])&&(action==='read'||versionOf(args.version)))
    const {row,entry}=inspect(id,args.version)
    check(action!=='forward'||row.kind==='file')
    if(action==='read'&&row.kind==='knowledge'){
     const links=entry.links.map(link=>{try{return {...link,...metadata(inspect(link.id,link.version).entry)}}catch(error){if(!['SHARED_NOT_FOUND','SHARED_WITHDRAWN'].includes(error.code))throw error;return {status:'unavailable'}}})
     result={...entry,links,status:'read'}
    }else result={...metadata(entry),status:action==='read'?'read':'forward-authorized'}
   }else if(action==='import'){
    check(onlyKeys(args,['action','name','indexPath','fileName'])&&text(args.name))
    const fileId=randomUUID(),entryId=randomUUID()
    const file=content({name:args.name+' · 原文件',fileName:args.fileName},payload,'file',fileId,1,source)
    for(const [kind,name] of [['file',file.name],['knowledge',args.name]]){
     check(text(name)&&!db.prepare('SELECT 1 FROM shared_items WHERE kind=? AND name_key=? AND withdrawn=0').get(kind,key(name)),'NAME_CONFLICT')
    }
    db.prepare('INSERT INTO shared_items VALUES(?,?,?,?,0,?,?,?)').run(fileId,'file',1,key(file.name),principal.actorId,principal.conversationId,'[]')
    save(file)
    const entry=content({name:args.name,indexPath:args.indexPath,body:'核验范围与名单记录以引用的原文件为准。',links:[{id:fileId,version:1}]},undefined,'knowledge',entryId,1,source)
    db.prepare('INSERT INTO shared_items VALUES(?,?,?,?,0,?,?,?)').run(entryId,'knowledge',1,key(entry.name),principal.actorId,principal.conversationId,'[]')
    db.prepare('INSERT INTO shared_versions VALUES(?,?,?,NULL)').run(entryId,1,JSON.stringify(entry))
    result={status:'imported',id:entryId,version:1,name:entry.name,indexPath:entry.indexPath,file:{id:fileId,version:1,sha256:file.sha256}}
    audit(principal,'publish-import-file',metadata(file),source,null,requestHash)
   }else if(action==='publish'||action==='update'){
    check(onlyKeys(args,['action','id','expectedVersion','kind','name','topic','keywords','indexPath','body','links','fileName','knowledge']))
    const creating=action==='publish'
    check(!creating||id===undefined&&args.expectedVersion===undefined)
    const row=creating?null:current(id,args.expectedVersion)
    const kind=row?.kind??args.kind,resourceId=row?.id??randomUUID(),n=(row?.version??0)+1
    check(args.kind===undefined||args.kind===kind)
    let value
    if(patchExisting){
     check(!creating)
     const {entry}=inspect(id,args.expectedVersion)
     const {name,topic,keywords,indexPath,body,links,fileName}=entry
     if(kind==='file'&&!payload){
      verifyFile(entry)
      const id=payloadId(entry.id,entry.version)
      payload=id?{id,size:entry.size,sha256:entry.sha256}:stagePayload({size:entry.size,chunks:()=>fileChunks(entry)})
     }
     value=content({name,topic,keywords,indexPath,body,links,fileName,...args},payload,kind,resourceId,n,source)
    }else value=content(args,payload,kind,resourceId,n,source)
    let knowledge
    if(args.knowledge!==undefined){
     check(!creating&&kind==='file'&&onlyKeys(args.knowledge,['id','expectedVersion']))
     const revision=args.knowledge.expectedVersion,reference=args.knowledge.id
     const kb=current(reference,revision)
     check(kb.kind==='knowledge')
     const {entry}=inspect(reference,revision)
     check(entry.links.filter(link=>link.id===id).length===1&&entry.links.some(link=>link.id===id&&link.version===args.expectedVersion),'VERSION_CONFLICT')
     knowledge={...entry,version:revision+1,provenance:value.provenance,links:entry.links.map(link=>link.id===id?{id,version:n}:link)}
    }
    const conflict=db.prepare('SELECT id FROM shared_items WHERE kind=? AND name_key=? AND withdrawn=0 AND id<>?').get(kind,key(value.name),resourceId)
    check(!conflict,'NAME_CONFLICT')
    if(creating)db.prepare('INSERT INTO shared_items VALUES(?,?,?,?,0,?,?,?)').run(resourceId,kind,n,key(value.name),principal.actorId,principal.conversationId,'[]')
    else db.prepare('UPDATE shared_items SET version=?,name_key=? WHERE id=?').run(n,key(value.name),id)
    save(value)
    if(knowledge){
     db.prepare('UPDATE shared_items SET version=? WHERE id=?').run(knowledge.version,knowledge.id)
     db.prepare('INSERT INTO shared_versions VALUES(?,?,?,NULL)').run(knowledge.id,knowledge.version,JSON.stringify(knowledge))
     audit(principal,'update-linked-knowledge',metadata(knowledge),source,null,requestHash)
    }
    result={...metadata(value),status:creating?'published':'updated',...(knowledge?{knowledge:{id:knowledge.id,version:knowledge.version}}:{})}
   }else if(action==='withdraw'){
    check(onlyKeys(args,['action','id','expectedVersion']))
    const row=current(id,args.expectedVersion)
    db.prepare('UPDATE shared_items SET withdrawn=1 WHERE id=?').run(id)
    result={id,version:row.version,status:'withdrawn'}
   }
   if(['read','forward'].includes(action)&&result.kind==='file'){
    verifyFile(result)
    if(!streamFile&&result.size<=INLINE_RETURN_BYTES)returnedBytes=sliceFile(result,0,result.size)
    else returnedFile={size:result.size,sha256:result.sha256,chunks:()=>fileChunks(result),slice:(offset,length)=>sliceFile(result,offset,length)}
   }
   if(!previous&&action!=='audit')audit(principal,action,metadata(result),source,operation,requestHash)
   yield
   db.exec('COMMIT')
   return {result,...previous?{duplicate:true}:{},...returnedBytes?{bytes:returnedBytes}:{},...returnedFile?{file:returnedFile}:{}}
  }catch(error){db.exec('ROLLBACK');throw error}
 }
 function execute(...args){
  const effect=transaction(...args)
  effect.next()
  return effect.next().value
 }
 async function executeGuarded(principal,args,options,validate){
  const effect=transaction(principal,args,options)
  effect.next()
  try{await validate()}catch(error){return effect.throw(error).value}
  return effect.next().value
 }
 function fileSnapshot({id,version,size,sha256}){
  // Called only by the host worker with a previously verified immutable version.
  const entry={id,version,size,sha256}
  return {chunks:()=>fileChunks(entry),slice:(offset,length)=>sliceFile(entry,offset,length)}
 }
 function resolveNaturalForward(input,selection,{operation,source}){
  check(sharedForwardRequested(input),'FORWARD_REQUEST_REQUIRED')
  const previous=db.prepare("SELECT source,result FROM shared_audit WHERE operation=? AND action='forward'").get(operation)
  if(previous){
   const origin=JSON.parse(previous.source)
   check(origin.sourceId===source.sourceId&&origin.version===source.version,'FORBIDDEN')
   const file=JSON.parse(previous.result)
   check(selection.id===file.id&&selection.version===file.version,'OPERATION_CONFLICT')
   return {action:'forward',id:file.id,version:file.version}
  }
  const wanted=key(input),requested=statedForwardVersion(unquotedRequest(input)),results=new Map()
  const add=(id,version)=>results.set(id+':'+version,{action:'forward',id,version})
  for(const row of db.prepare('SELECT r.kind,v.body FROM shared_items r JOIN shared_versions v ON v.id=r.id AND v.version=COALESCE(?,r.version) WHERE r.withdrawn=0').iterate(requested??null)){
   const candidate=JSON.parse(row.body),matches=fields=>fields.some(field=>forwardNameMentioned(wanted,field))
   if(row.kind==='file'&&matches([candidate.name,candidate.fileName,candidate.id]))add(candidate.id,candidate.version)
   if(row.kind==='knowledge'&&matches([candidate.name,candidate.id])){
    check(candidate.links.length===1,'FORWARD_AMBIGUOUS')
    const link=candidate.links[0],{entry}=inspect(link.id,link.version)
    check(entry.kind==='file')
    add(entry.id,entry.version)
   }
  }
  check(results.size!==0,'NOT_FOUND')
  check(results.size===1,'FORWARD_AMBIGUOUS')
  const resolved=results.values().next().value
  check(selection.id===resolved.id&&selection.version===resolved.version,'FORWARD_SELECTION_MISMATCH')
  return resolved
 }
 function verifyForwardReceipt(operation,{conversationId,sourceId,version:sourceVersion,sha256}){
  const receipt=db.prepare("SELECT actor,scope,source,result FROM shared_audit WHERE operation=? AND action='forward'").get(operation)
  check(receipt&&receipt.scope===conversationId,'FORBIDDEN')
  const source=JSON.parse(receipt.source),file=JSON.parse(receipt.result)
  check(source.sourceId===sourceId&&source.version===sourceVersion&&file.sha256===sha256,'FORBIDDEN')
  inspect(file.id,file.version)
  return receipt.actor
 }
 function metadataForUpdate(id,expectedVersion){
  current(id,expectedVersion)
  return metadata(inspect(id,expectedVersion).entry)
 }
 function verifyImport(result){
  const article=inspect(result.id,result.version).entry
  const file=inspect(result.file.id,result.file.version).entry
  verifyFile(file)
  check(article.links.length===1&&article.links[0].id===file.id&&article.links[0].version===file.version&&
   file.sha256===result.file.sha256,'INTEGRITY')
  return {...result,verified:true,visibility:'bot-instance',originalDisposition:'retained'}
 }
 return {execute,executeGuarded,fileSnapshot,resolveNaturalForward,verifyForwardReceipt,metadataForUpdate,verifyImport,close:()=>db.close()}
}
