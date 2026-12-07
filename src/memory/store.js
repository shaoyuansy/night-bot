import {STANDING_TOPIC,checkedInstructionScope} from './standing-instructions.js'
import {contentSnapshot,CONTENT_LIMIT,MATERIAL_TEXT_LIMIT,boundedRead,verifiedLegacyBodyUpdatedAt,bodyTimestampAfterWrite} from './previous.js'
import {memoryDirectory} from './scope.js'
import {join,dirname,resolve} from 'node:path'
import {readdir,unlink,lstat} from 'node:fs/promises'
import {randomUUID} from 'node:crypto'
import {privateDirectory,atomicWrite,withLock,failure} from '../runtime/files.js'
import {mapIndependentReads} from '../runtime/parallel-read.js'
import {measuredMemoryLock} from './lock-observation.js'
import {hash,label,checkedText,checkedTextWithLimit,encodeTopic,decodeTopic,checkedMemoryContext,memoryContextText,renderRouterMemory,checkedMemoryContent,isStructuredMemory,memoryTextDigests} from './format.js'
import {LAYOUT_VERSION,buildLayeredWrites,writeLayeredEntry,writeLayeredCategory,decodeRootIndex,decodeCategoryMarkdown,decodeLegacyRootIndex,decodeCategoryIndex,renderIndex,renderCategoryRoot,decodeEntry,entrySourceReference,categoryPath,entryPath,sourcePath,entrySummary} from './layered-format.js'

const withoutPrevious=({previous,...entry})=>entry
const empty=()=>({version:1,revision:0,forgotten:[],seen:[]})
const active=(entry,now)=>!entry.expiresAt||Date.parse(entry.expiresAt)>now
const FILE_LIMIT=64*1024*1024
async function safeAncestors(path){for(let current=dirname(resolve(path));;current=dirname(current)){const info=await lstat(current).catch(error=>{if(error.code==='ENOENT')return;throw error});if(info&&(!info.isDirectory()||info.isSymbolicLink()))throw failure('NIGHT_PATH_UNSAFE');if(dirname(current)===current)break}}
async function safeRead(dir,name){
  const path=join(dir,name),info=await lstat(path).catch(error=>{if(error.code==='ENOENT')return;throw error});if(!info)return
  if(!info.isFile()||info.isSymbolicLink()||info.nlink!==1)throw failure('NIGHT_PATH_UNSAFE')
  if(info.size>FILE_LIMIT)throw failure('MEMORY_FILE_TOO_LARGE')
  try{return (await boundedRead(path,Math.max(1,info.size),{root:dir}))?.text}
  catch(error){if(error.code==='EVOLUTION_BODY_FORBIDDEN')throw failure('NIGHT_PATH_UNSAFE');if(error.code==='EVOLUTION_VERSION_STALE'||error.code==='EVOLUTION_CONTENT_TOO_LARGE')throw failure('NIGHT_PATH_CHANGED');throw error}
}
function metadata(raw){let value;try{value=JSON.parse(raw??JSON.stringify(empty()))}catch{throw failure('MEMORY_METADATA_INVALID')}if(value.version!==1||!Number.isSafeInteger(value.revision)||value.revision<0||!Array.isArray(value.forgotten)||!Array.isArray(value.seen))throw failure('MEMORY_METADATA_INVALID');return value}
const scopeEqual=(a,b)=>a?.id===b?.id&&a?.kind===b?.kind
const scopedTopic=(raw,scope)=>{const value=decodeTopic(raw);if(!scopeEqual(value.scope,scope))throw failure('MEMORY_TOPIC_FILE_INVALID');return value}
/** Strict old-layout decoder used only by explicit offline migration and retained
 * v1 copy/import. It neither repairs pending transactions nor changes originals. */
export async function readLegacySnapshot(directory,scope){
  await safeAncestors(join(directory,'topics','.check'))
  if(await safeRead(directory,'pending.json'))throw failure('MEMORY_MIGRATION_RECOVERY_REQUIRED')
  const meta=metadata(await safeRead(directory,'scope.json'))
  if(meta.layoutVersion!==undefined)throw failure('MEMORY_MIGRATION_LAYOUT_INVALID')
  const topics=new Map()
  for(const name of await readdir(join(directory,'topics')).catch(error=>{if(error.code==='ENOENT')return [];throw error})){
    if(!/^[a-f0-9]{64}\.md$/.test(name))throw failure('MEMORY_TOPIC_FILE_INVALID')
    const value=scopedTopic(await safeRead(directory,'topics/'+name),scope)
    if(name!==hash(value.topic)+'.md'||topics.has(value.topic))throw failure('MEMORY_TOPIC_FILE_INVALID')
    topics.set(value.topic,value)
  }
  const raw=await safeRead(directory,'candidates.md'),candidates=raw?scopedTopic(raw,scope).entries:[]
  return {meta,topics,candidates}
}
/** Explicit offline v3 reader. Never repairs or writes source data. */
export async function readV3Snapshot(directory,scope){
  await safeAncestors(join(directory,'categories','.check'))
  if(await safeRead(directory,'pending.json'))throw failure('MEMORY_MIGRATION_RECOVERY_REQUIRED')
  const meta=metadata(await safeRead(directory,'scope.json'))
  if(meta.layoutVersion!==3)throw failure('MEMORY_MIGRATION_LAYOUT_INVALID')
  const root=decodeLegacyRootIndex(await safeRead(directory,'index.md'),scope),topics=new Map(),indexEntries=[],files=new Set(['index.md','scope.json','candidates.md'])
  if(root.revision!==meta.revision)throw failure('MEMORY_INDEX_STALE')
  for(const descriptor of root.topics){
    const path=categoryPath(descriptor.topic),raw=await safeRead(directory,path)
    if(hash(raw??'')!==descriptor.sha256)throw failure('MEMORY_INDEX_CHANGED')
    const category=decodeCategoryIndex(raw,scope,descriptor.topic),entries=[];files.add(path)
    if(category.revision!==meta.revision)throw failure('MEMORY_INDEX_STALE')
    for(const row of category.entries){
      const path=entryPath(row.topic,row.key),raw=await safeRead(directory,path);files.add(path);indexEntries.push({...row,path})
      if(hash(raw??'')!==row.sha256)throw failure('MEMORY_CONTENT_CHANGED')
      const reference=entrySourceReference(raw)
      if(reference&&(reference.path!==sourcePath(row.id)||!/^[a-f0-9]{64}$/.test(reference.sha256)))throw failure('MEMORY_SOURCE_INVALID')
      if(reference)files.add(reference.path)
      const entry=decodeEntry(raw,{scope,topic:row.topic,key:row.key,includeSources:true,includePrevious:true,sourceText:reference?await safeRead(directory,reference.path):undefined})
      if(entry.id!==row.id||entry.revision!==row.revision)throw failure('MEMORY_INDEX_CHANGED')
      entries.push(entry)
    }
    topics.set(descriptor.topic,{topic:descriptor.topic,entries})
  }
  const candidateText=await safeRead(directory,'candidates.md')
  return {meta,topics,candidates:candidateText?scopedTopic(candidateText,scope).entries:[],files,indexEntries}
}
// Strict offline v4 decoder used when upgrading the flat memory directory.
export async function readV4Snapshot(directory,scope){
  const store=new MarkdownMemoryStore(directory)
  await safeAncestors(join(directory,'categories','.check'))
  if(await safeRead(directory,'pending.json'))throw failure('MEMORY_MIGRATION_RECOVERY_REQUIRED')
  const meta=metadata(await safeRead(directory,'scope.json'))
  if(meta.layoutVersion!==4)throw failure('MEMORY_MIGRATION_LAYOUT_INVALID')
  return store.snapshot(directory,scope,meta)
}
const evolutionWrite=name=>['evolution/state.json','evolution/maintenance.json'].includes(name)||/^evolution\/reviews\/[a-f0-9]{64}\.json$/.test(name)||/^evolution\/maintenance\/[a-f0-9-]{36}\.json$/.test(name)||/^evolution\/skills\/[a-z0-9]+(?:-[a-z0-9]+)*\/SKILL\.md$/.test(name)
function allowedWrite(name){
  if(evolutionWrite(name))return true
  if(['candidates.md','index.md','scope.json'].includes(name)||/^topics\/[a-f0-9]{64}\.md$/.test(name)||/^sources\/[a-f0-9-]{36}\.md$/.test(name))return true
  const match=/^categories\/([^/]+)\/(?:index\.md|entries\/([^/]+)\.md)$/.exec(name)
  if(!match)return false
  // Logical labels live in checked indices. Bounded hashed path components need
  // not decode back to a label, but must be canonical relative ASCII segments.
  return [match[1],match[2]].filter(Boolean).every(part=>part.length<=146&&/^(?:[a-z0-9_-]|%[0-9A-F]{2})+$/.test(part))
}
/** All readers use the same cross-process lease and recover a committed redo
 * before observing an index. Normal recall opens only selected Markdown layers. */
export class MarkdownMemoryStore {
  constructor(root,{now=Date.now,beforeApply,onRead}={}){this.root=root;this.now=now;this.beforeApply=beforeApply;this.onRead=onRead;this.lastRoot=undefined;this.pending=new Set();this.closed=false}
  directory(scope){return memoryDirectory(this.root,scope)}
  async file(dir,name){this.onRead?.(name);return safeRead(dir,name)}
  async close(){this.closed=true;await Promise.allSettled([...this.pending])}
  async locked(scope,work){
    if(this.closed)throw failure('MEMORY_STORE_CLOSED')
    const operation=(async()=>{const dir=this.directory(scope);await safeAncestors(join(dir,'.lock'));await privateDirectory(dir);return measuredMemoryLock((acquire,onTiming)=>withLock(join(dir,'.lock'),async()=>{
      acquire()
      if(await this.file(dir,'layout-migration.pending.json'))throw failure('MEMORY_LAYOUT_MIGRATION_PENDING')
      await this.recover(dir)
      const raw=await this.file(dir,'scope.json'),meta=metadata(raw)
      if(scope.kind==='bot'&&meta.layoutVersion!==LAYOUT_VERSION){
        const oldIndex=await this.file(dir,'index.md'),oldTopics=await readdir(join(dir,'topics')).catch(error=>{if(error.code==='ENOENT')return [];throw error})
        if(raw||oldIndex||oldTopics.length||await this.file(dir,'candidates.md'))throw failure('MEMORY_LAYOUT_MIGRATION_REQUIRED')
      }
      return work(dir,meta)
    },{onTiming,atomicOwner:true}))})()
    this.pending.add(operation);try{return await operation}finally{this.pending.delete(operation)}
  }
  async recover(dir){
    const raw=await this.file(dir,'pending.json');if(!raw)return
    let pending;try{pending=JSON.parse(raw)}catch{throw failure('MEMORY_JOURNAL_INVALID')}
    if(pending.version!==1||!Array.isArray(pending.writes)||pending.writes.some(row=>!Array.isArray(row)||row.length!==2||!allowedWrite(row[0])||row[1]!==null&&typeof row[1]!=='string'))throw failure('MEMORY_JOURNAL_INVALID')
    for(const [name]of pending.writes){const path=join(dir,name);await safeAncestors(path);const info=await lstat(path).catch(error=>{if(error.code==='ENOENT')return;throw error});if(info&&(!info.isFile()||info.isSymbolicLink()||info.nlink!==1))throw failure('NIGHT_PATH_UNSAFE')}
    for(const [name,text]of pending.writes){const path=join(dir,name);await safeAncestors(path);if(text===null)await unlink(path).catch(error=>{if(error.code!=='ENOENT')throw error});else await atomicWrite(path,text)}
    await unlink(join(dir,'pending.json'))
  }
  async rootIndex(dir,scope,meta,{headersOnly=false,categoryPath:onlyCategory}={}){
    const raw=await this.file(dir,'index.md')
    if(!raw){if(meta.layoutVersion===LAYOUT_VERSION)throw failure('MEMORY_INDEX_MISSING');return {revision:meta.revision,topics:[],entries:[],markdown:renderIndex([]),candidateCount:0,candidateExpiries:[]}}
    // Keep one small decoded catalog, never another durable index or a large raw copy.
    const cacheable=raw.length<=8*1024*1024
    const digest=cacheable?hash(raw):undefined,cached=this.lastRoot
    if(cacheable&&cached?.dir===dir&&cached.revision===meta.revision&&cached.digest===digest)return cached.index
    const index=decodeRootIndex(raw,scope,meta)
    if(index.entries===undefined){
      if(headersOnly&&!onlyCategory)return {...index,entries:[]}
      const selected=onlyCategory?index.topics.filter(row=>row.path===onlyCategory):index.topics
      index.entries=(await mapIndependentReads(selected,4,async descriptor=>decodeCategoryMarkdown(await this.file(dir,descriptor.path),scope,meta,descriptor))).flat()
    }
    if(index.revision!==meta.revision)throw failure('MEMORY_INDEX_STALE')
    const byPath=new Map(),byTopic=new Map()
    for(const row of index.entries){
      byPath.set(row.path,row)
      const group=byTopic.get(row.topic)
      if(group)group.push(row)
      else byTopic.set(row.topic,[row])
    }
    Object.defineProperties(index,{byPath:{value:byPath},byTopic:{value:byTopic}})
    if(!onlyCategory)this.lastRoot=cacheable?{dir,revision:meta.revision,digest,index}:undefined
    return index
  }
  async categoryIndex(dir,scope,root,topic){
    if(!label(topic))throw failure('MEMORY_RECORD_INVALID')
    return {revision:root.revision,topic,entries:root.byTopic?.get(topic)??[]}
  }

  async entry(dir,scope,row,{includeSources=true,includePrevious=false,fileHashes}={}){
    const raw=await this.file(dir,entryPath(row.topic,row.key))
    if(hash(raw??'')!==row.sha256)throw failure('MEMORY_CONTENT_CHANGED')
    const reference=entrySourceReference(raw)
    if(reference&&(reference.path!==sourcePath(row.id)||!/^[a-f0-9]{64}$/.test(reference.sha256)))throw failure('MEMORY_SOURCE_INVALID')
    const sourceText=includeSources&&reference?await this.file(dir,reference.path):undefined
    const entry=decodeEntry(raw,{scope,topic:row.topic,key:row.key,sourceText,includeSources,includePrevious})
    if(entry.id!==row.id||entry.revision!==row.revision)throw failure('MEMORY_INDEX_CHANGED')
    if(fileHashes){
      fileHashes.set(entryPath(row.topic,row.key),row.sha256)
      if(typeof sourceText==='string')fileHashes.set(reference.path,hash(sourceText))
    }
    return entry
  }
  async candidates(dir,scope){const raw=await this.file(dir,'candidates.md');return raw?scopedTopic(raw,scope).entries:[]}
  async snapshot(dir,scope,meta){
    if(scope.kind!=='bot')return readLegacySnapshot(dir,scope)
    const root=await this.rootIndex(dir,scope,meta),topics=new Map(),files=new Set(['index.md','scope.json','candidates.md']),fileHashes=new Map()
    for(const descriptor of root.topics){
      const category=await this.categoryIndex(dir,scope,root,descriptor.topic),entries=[]
      if(descriptor.path){files.add(descriptor.path);fileHashes.set(descriptor.path,descriptor.sha256)}
      for(const row of category.entries){const entry=await this.entry(dir,scope,row,{includePrevious:true,fileHashes});entries.push(entry);files.add(entryPath(row.topic,row.key));if(entry.context?.evidence||entry.context?.background?.quote!==undefined)files.add(sourcePath(entry.id))}
      topics.set(descriptor.topic,{topic:descriptor.topic,entries})
    }
    return {meta,topics,candidates:await this.candidates(dir,scope),files,fileHashes,indexEntries:root.entries}
  }
  // Keep the same lease, revision and redo protocol, but load only the fact
  // being changed. Other validated index descriptors are carried forward;
  // their Markdown and sources are validated when those facts are read.
  async singleSnapshot(dir,scope,meta,{topic,key,keys=[key],bodyTimestampRepair=false}){
    const root=await this.rootIndex(dir,scope,meta,{categoryPath:categoryPath(topic)})
    const fileHashes=new Map(),entries=[],selected=[]
    for(const key of keys){
      const row=root.byPath?.get(entryPath(topic,key))
      if(!row)continue
      if(row.topic!==topic||row.key!==key)throw failure('MEMORY_INDEX_CHANGED')
      entries.push(await this.entry(dir,scope,row,{includePrevious:true,fileHashes}))
      selected.push(row)
    }
    return {meta,topics:new Map([[topic,{topic,entries}]]),candidates:bodyTimestampRepair?undefined:await this.candidates(dir,scope),
      files:new Set(bodyTimestampRepair?[]:['candidates.md',...fileHashes.keys(),...root.topics.filter(item=>item.topic===topic&&item.path).map(item=>item.path)]),fileHashes:new Map([...fileHashes,...root.topics.filter(item=>item.path).map(item=>[item.path,item.sha256])]),indexEntries:selected,rows:root.entries}
  }
  singleWrites(scope,state,{topic,key,keys=[key],bodyTimestampRepair=false}){
    const writes=new Map(),updated=state.topics.get(topic).entries
    const prior=new Map(state.indexEntries.map(row=>[row.id,row]))
    if(bodyTimestampRepair){
      // Timestamp repair does not change any Markdown listing/candidate/count.
      // Re-encode just repaired entries, then update their machine descriptors.
      const changed=new Map()
      for(const entry of updated)if(state.bodyTimestampRepairs.has(entry.id)){
        const row=writeLayeredEntry(writes,scope,topic,entry,prior.get(entry.id))
        changed.set(entry.id,{sha256:row.sha256,bodyUpdatedAt:row.bodyUpdatedAt})
      }
      const entryDescriptors=state.meta.entryDescriptors.map(row=>changed.has(row.id)?{...row,...changed.get(row.id)}:row)
      writes.set('scope.json',JSON.stringify({...state.meta,entryDescriptors},null,2)+'\n')
      return writes
    }
    const selectedPaths=new Set(keys.map(key=>entryPath(topic,key)))
    const rows=state.rows.filter(row=>row.topic===topic&&!selectedPaths.has(row.path))
    for(const entry of updated)rows.push(writeLayeredEntry(writes,scope,topic,entry,prior.get(entry.id)))
    return writeLayeredCategory(writes,scope,state.meta,topic,rows,state.candidates)
  }
  async transaction(scope,work){return this.runTransaction(scope,work)}
  // Local operator repair with exact body evidence and the same lock/journal
  // as an ordinary fact update. Preview opens only the selected category/bodies.
  async reconcileLegacyBodyUpdatedAt(scope,{topic,key,expectedRevision,expectedDigest}){
    const receipt=await this.reconcileLegacyBodyUpdatedAtBatch(scope,{topic,entries:[{key,expectedRevision}],expectedDigest})
    return {...receipt.entries[0],...receipt.digest?{digest:receipt.digest}:{},
      ...receipt.scopeRevision!==undefined?{scopeRevision:receipt.scopeRevision}:{}}
  }
  async reconcileLegacyBodyUpdatedAtBatch(scope,{topic,entries,expectedDigest}){
    if(scope.kind!=='bot'||!label(topic)||!Array.isArray(entries)||!entries.length||entries.length>100
      ||entries.some(row=>!label(row?.key)||!Number.isSafeInteger(row?.expectedRevision)||row.expectedRevision<2)
      ||new Set(entries.map(row=>row.key)).size!==entries.length
      ||expectedDigest!==undefined&&!/^[a-f0-9]{64}$/.test(expectedDigest))throw failure('MEMORY_BODY_TIMESTAMP_REPAIR_INVALID')
    const selections=[...entries].sort((a,b)=>a.key.localeCompare(b.key))
    return this.runTransaction(scope,s=>{
      const found=new Map(s.topics.get(topic).entries.map(entry=>[entry.key,entry]))
      const rows=new Map(s.indexEntries.map(row=>[row.id,row])),now=this.now()
      const staged=selections.map(({key,expectedRevision})=>{
        const entry=found.get(key)
        if(!entry||entry.revision!==expectedRevision)throw failure('MEMORY_BODY_TIMESTAMP_REPAIR_STALE')
        const view={topic,key,id:entry.id,revision:entry.revision,updatedAt:entry.updatedAt}
        const bodyUpdatedAt=entry.bodyUpdatedAt??(active(entry,now)&&verifiedLegacyBodyUpdatedAt(entry,now))
        const status=entry.bodyUpdatedAt!==undefined?'already-timestamped':bodyUpdatedAt?'eligible':'not-proven'
        return {entry,view:{status,...view,...bodyUpdatedAt?{bodyUpdatedAt}:{}},sha256:rows.get(entry.id).sha256}
      })
      const updated=staged.filter(x=>x.view.status==='eligible')
      const unsafe=staged.some(x=>x.view.status==='not-proven')
      const digest=hash(JSON.stringify(['legacy-body-time-v1',scope.id,topic,staged.map(({view,sha256})=>[view,sha256])]))
      const view=()=>staged.map(x=>x.view)
      if(expectedDigest===undefined)return {entries:view(),eligible:updated.length,...!unsafe&&updated.length?{digest}:{}}
      if(unsafe)throw failure('MEMORY_BODY_TIMESTAMP_REPAIR_STALE')
      if(!updated.length)return {entries:view(),updated:0}
      if(expectedDigest!==digest)throw failure('MEMORY_BODY_TIMESTAMP_REPAIR_STALE')
      for(const row of updated){row.entry.bodyUpdatedAt=row.view.bodyUpdatedAt;row.view.status='updated'}
      s.bodyTimestampRepairs=new Set(updated.map(({entry})=>entry.id))
      s.mark()
      return ()=>({entries:view(),updated:updated.length,scopeRevision:s.meta.revision})
    },{topic,keys:selections.map(row=>row.key),bodyTimestampRepair:true})
  }
  async runTransaction(scope,work,selection){return this.locked(scope,async(dir,meta)=>{
    const snapshot=selection?await this.singleSnapshot(dir,scope,meta,selection):await this.snapshot(dir,scope,meta);let changed=false
    const state={...snapshot,writes:[],mark:()=>changed=true},result=await work(state)
    if(state.writes.some(row=>!Array.isArray(row)||row.length!==2||!evolutionWrite(row[0])||typeof row[1]!=='string'))throw failure('MEMORY_JOURNAL_INVALID')
    const writes=[]
    if(changed){
      state.meta.revision++;state.meta.seen=state.meta.seen.slice(-1024);state.meta.forgotten=state.meta.forgotten.slice(-2048)
      let files
      if(selection)files=this.singleWrites(scope,state,selection)
      else if(scope.kind==='bot')files=buildLayeredWrites(scope,state,this.now())
      else{
        files=new Map();for(const [topic,value]of state.topics)if(value.entries.length)files.set('topics/'+hash(topic)+'.md',encodeTopic(topic,state.meta.revision,value.entries,{kind:scope.kind,id:scope.id}))
        if(state.candidates.length)files.set('candidates.md',encodeTopic('candidates',state.meta.revision,state.candidates,{kind:scope.kind,id:scope.id}))
        files.set('scope.json',JSON.stringify(state.meta,null,2)+'\n');files.set('index.md','# Memory index\n')
        snapshot.files=new Set(['index.md','scope.json','candidates.md',...(await readdir(join(dir,'topics')).catch(error=>{if(error.code==='ENOENT')return [];throw error})).map(name=>'topics/'+name)])
      }
      // A validated snapshot already proved the bytes of unchanged entries and
      // sources. Never put those files in the redo journal or rewrite them.
      for(const [name,text]of files)if(name!=='scope.json'){
        const priorHash=snapshot.fileHashes?.get(name)
        if(!priorHash||priorHash!==hash(text))writes.push([name,text])
      }
      for(const name of snapshot.files??[])if(!files.has(name))writes.push([name,null])
      writes.push(['scope.json',files.get('scope.json')])
    }
    writes.push(...state.writes)
    if(writes.length){
      const journal=JSON.stringify({version:1,writes});if(Buffer.byteLength(journal)>FILE_LIMIT||writes.some(([,text])=>text!==null&&Buffer.byteLength(text)>FILE_LIMIT))throw failure('MEMORY_FILE_TOO_LARGE')
      await atomicWrite(join(dir,'pending.json'),journal)
      try{await this.beforeApply?.();await this.recover(dir)}catch(cause){throw Object.assign(failure('MEMORY_COMMIT_UNCERTAIN'),{cause,committed:'uncertain'})}
    }
    return structuredClone(typeof result==='function'?result():result)
  })}
  async index(scope,{topic,includeExpired=false,renderMarkdown=true,headersOnly=false,category}={}){
    if(scope.kind!=='bot')return this.transaction(scope,s=>({revision:s.meta.revision,topics:[...s.topics].map(([topic,v])=>({topic,count:v.entries.filter(e=>active(e,this.now())).length})),candidateCount:s.candidates.filter(e=>active(e,this.now())).length}))
    return this.locked(scope,async(dir,meta)=>{
      const root=await this.rootIndex(dir,scope,meta,{headersOnly,categoryPath:category??(topic?categoryPath(topic):undefined)}),now=this.now(),unexpired=(count,expiries)=>count-expiries.filter(at=>Date.parse(at)<=now).length
      const result={revision:root.revision,topics:root.topics.map(row=>({...row,count:unexpired(row.count,row.expiries)})).filter(row=>row.count),candidateCount:unexpired(root.candidateCount,root.candidateExpiries)}
      result.entries=(topic===undefined?root.entries:root.byTopic?.get(topic)??[]).filter(entry=>includeExpired||active(entry,now)).map(entry=>renderMarkdown?structuredClone(entry):{...entry})
      if(topic!==undefined){if(!label(topic))throw failure('MEMORY_RECORD_INVALID');result.topic=topic}
      if(renderMarkdown)result.markdown=topic===undefined?renderCategoryRoot(result.topics):renderIndex(result.entries)
      return result
    })
  }
  // One committed view for Web history, without holding the lease during a skill directory scan.
  async readHistoryBatch(scope, selectors,{includeSkillState=false}={}){
    return this.locked(scope,async(dir,meta)=>{
      const root=await this.rootIndex(dir,scope,meta),now=this.now()
      const facts=new Map(),selected=[],unique=new Map()
      const byPath=selectors.length?new Map(root.entries.map(row=>[row.path,row])):null
      for(const [id,{row,path,topic}] of selectors){
        const descriptor=byPath.get(path??entryPath(topic,row.key))
        if(!descriptor||descriptor.id!==row.id||descriptor.key!==row.key||descriptor.revision!==row.revision||!active(descriptor,now))continue
        selected.push([id,descriptor]);unique.set(descriptor.path,descriptor)
      }
      // Join bounded, independent reads before releasing the scope lease.
      const loaded=new Map(await mapIndependentReads([...unique.values()],4,async descriptor=>[
        descriptor.path,await this.entry(dir,scope,descriptor,{includeSources:false}).catch(()=>null)
      ]))
      // Select the latest atomic skill state after the fact reads. The index
      // and its supporting records cannot change while we hold the scope lease.
      const skillState=includeSkillState?await this.file(dir,'evolution/state.json').then(raw=>JSON.parse(raw??'null')).catch(()=>null):undefined
      const checkedAt=this.now(),entries=root.entries.filter(row=>active(row,checkedAt))
      for(const [id,descriptor] of selected){
        const fact=loaded.get(descriptor.path)
        if(fact&&active(descriptor,checkedAt))facts.set(id,{descriptor,text:fact.text})
      }
      return {revision:root.revision,entries,facts,skillState}
    })
  }
  async read(scope,{topic,key,path,candidates=false,includeSources=true,includePrevious=false}={}){
    if(path!==undefined&&(scope.kind!=='bot'||typeof path!=='string'||topic!==undefined||key!==undefined||candidates))throw failure('MEMORY_INDEX_LINK_INVALID')
    if(key!==undefined&&!label(key))throw failure('MEMORY_RECORD_INVALID')
    if(scope.kind!=='bot')return this.transaction(scope,s=>({revision:s.meta.revision,entries:(candidates?s.candidates:s.topics.get(topic)?.entries??[]).filter(e=>(!key||e.key===key)&&active(e,this.now())).slice(0,50).map(e=>includePrevious?e:withoutPrevious(e))}))
    return this.locked(scope,async(dir,meta)=>{
      if(path!==undefined){
        // A previously obtained exact link goes straight to the described body.
        // Scope metadata and the body digest are checked under the same lease.
        const row=meta.entryDescriptors?.find(row=>row.path===path&&entryPath(row.topic,row.key)===path)

        if(!row||!active(row,this.now()))throw failure('MEMORY_INDEX_LINK_INVALID')
        return {revision:meta.revision,entries:[await this.entry(dir,scope,row,{includeSources,includePrevious})]}
      }
      if(candidates)return {revision:meta.revision,entries:(await this.candidates(dir,scope)).filter(e=>(!topic||e.topic===topic)&&(!key||e.key===key)&&active(e,this.now())).slice(0,50).map(e=>includePrevious?e:withoutPrevious(e))}
      const root=await this.rootIndex(dir,scope,meta,{categoryPath:topic?categoryPath(topic):undefined})
      const category=await this.categoryIndex(dir,scope,root,topic),rows=category.entries.filter(e=>(!key||e.key===key)&&active(e,this.now())).slice(0,50),entries=[]
      for(const row of rows)entries.push(await this.entry(dir,scope,row,{includeSources,includePrevious}))
      return {revision:root.revision,entries}
    })
  }
  async readMaterial(scope,path){
    const expected=/^materials\/([a-f0-9]{64})\.[a-z0-9]{1,9}$/.exec(path)
    if(scope.kind!=='bot'||!expected)throw failure('MEMORY_INDEX_LINK_INVALID')
    return this.locked(scope,async(dir,meta)=>{
      const entry=meta.entryDescriptors?.find(row=>row.migration?.kind==='instance-knowledge'&&row.migration?.materials?.includes(path)&&active(row,this.now()))
      if(!entry)throw failure('MEMORY_INDEX_LINK_INVALID')
      const value=await boundedRead(join(dir,path),MATERIAL_TEXT_LIMIT,{root:dir,verifySha256:expected[1]})
      if(!value)throw failure('MEMORY_INDEX_LINK_INVALID')
      return {text:value.text,revision:meta.revision,entries:[{id:entry.id}]}
    })
  }
  async search(scope,{query,limit=10,mode='index',topic,includeSources=false}={}){
    if(typeof query!=='string'||!query.trim()||query.length>200||!Number.isSafeInteger(limit)||limit<1||limit>20||!['index','relevant-index','fulltext'].includes(mode)||topic!==undefined&&!label(topic))throw failure('MEMORY_QUERY_INVALID')
    const terms=query.toLocaleLowerCase().split(/\s+/).filter(Boolean),matches=text=>terms.every(term=>text.toLocaleLowerCase().includes(term))
    const relevant=mode==='relevant-index',normalize=value=>String(value??'').normalize('NFKC').toLocaleLowerCase().trim().replace(/\s+/g,' ')
    const phrase=normalize(query),clues=[...new Set(phrase.split(' '))]
    return this.locked(scope,async(dir,meta)=>{
      const root=await this.rootIndex(dir,scope,meta),entries=[]
      for(const categoryRow of root.topics){
        if(topic!==undefined&&categoryRow.topic!==topic)continue
        const category=await this.categoryIndex(dir,scope,root,categoryRow.topic)
        for(const row of category.entries){
          if(!active(row,this.now()))continue
          if(relevant){
            const title=normalize(row.title),key=normalize(row.key),summary=normalize(row.summary)
            const descriptor=[title,key,summary,normalize(row.topic),normalize(row.subject?.description)].join(' ')
            const coverage=clues.filter(clue=>descriptor.includes(clue)).length
            if(coverage)entries.push({row,coverage,exact:Number(title.includes(phrase)||key.includes(phrase)),titleHits:clues.filter(clue=>title.includes(clue)||key.includes(clue)).length,summaryPhrase:Number(summary.includes(phrase))})
          }
          else if(mode==='index'){if(matches(row.topic+' '+row.key+' '+row.title+' '+row.summary+' '+(row.subject?.description??'')))entries.push(row)}
          else{const entry=await this.entry(dir,scope,row,{includeSources}),contextText=includeSources?memoryContextText(entry.context):[entry.context?.subject?.description,entry.context?.interpretation?.scenario,...entry.context?.interpretation?.boundaries??[]].filter(Boolean).join(' ');if(matches(row.topic+' '+entry.key+' '+entry.text+' '+contextText))entries.push({topic:row.topic,...entry})}
          if(!relevant&&entries.length>=limit)return {revision:root.revision,mode:mode==='index'?'literal-index':'literal-fulltext',entries}
        }
      }
      if(relevant){
        const exact=entries.filter(hit=>hit.coverage===clues.length)
        const candidates=exact.length?exact:entries
        candidates.sort((a,b)=>b.coverage-a.coverage||b.exact-a.exact||b.titleHits-a.titleHits||b.summaryPhrase-a.summaryPhrase)
        return {revision:root.revision,mode,entries:candidates.slice(0,limit).map(hit=>hit.row)}
      }
      return {revision:root.revision,mode:mode==='index'?'literal-index':'literal-fulltext',entries}
    })
  }
  async reconciliationReceipt(scope,id){return this.locked(scope,async(_dir,meta)=>structuredClone(meta.reconciliations?.[id]))}
  async remember(scope,{topic,key,title,indexSummary,text,source,originSource,provenance,context,content,instructionScope,expectedRevision,expiresAt,candidate=false,scopeRevision,validate,reconciliation}={}){
    if(!label(topic)||!label(key)||!source?.messageId||!source?.sessionId)throw failure('MEMORY_RECORD_INVALID')
    const editingIndex=title!==undefined||indexSummary!==undefined
    if(editingIndex){
      if(scope.kind!=='bot'||candidate||!Number.isSafeInteger(expectedRevision)||expectedRevision<0)throw failure('MEMORY_INDEX_EDIT_INVALID')
      const indexLine=(value,limit)=>{if(typeof value!=='string'||/[\r\n]/.test(value))throw failure('MEMORY_INDEX_EDIT_INVALID');return checkedTextWithLimit(value,limit)}
      if(title!==undefined)title=indexLine(title,120)
      if(indexSummary!==undefined)indexSummary=indexLine(indexSummary,240)
    }
    const preserveBody=text===undefined
    if(preserveBody&&(!editingIndex||expectedRevision===0||context!==undefined||content!==undefined))throw failure('MEMORY_TEXT_INVALID')
    if(instructionScope!==undefined){if(topic!==STANDING_TOPIC||candidate)throw failure('MEMORY_INSTRUCTION_SCOPE_INVALID');instructionScope=checkedInstructionScope(instructionScope)}
    if(context!==undefined)context=checkedMemoryContext(context)
    const structured=context?.version===2||context?.version===3||content!==undefined||typeof text==='string'&&isStructuredMemory(text)
    if(content!==undefined&&text!==checkedMemoryContent(content))throw failure('MEMORY_CONTEXT_CONTENT_CHANGED')
    if(!preserveBody){
      text=structured?checkedTextWithLimit(text,CONTENT_LIMIT):checkedText(text)
      if(structured&&Buffer.byteLength(text)>CONTENT_LIMIT)throw failure('MEMORY_TEXT_INVALID')
      if((context?.version===2||context?.version===3)&&text!==renderRouterMemory(context))throw failure('MEMORY_CONTEXT_CONTENT_CHANGED')
    }
    checkedText(topic);checkedText(key)
    if(expiresAt!==undefined&&(!Number.isFinite(Date.parse(expiresAt))||Date.parse(expiresAt)<=this.now()||!/(Z|[+-]\d\d:\d\d)$/.test(expiresAt)))throw failure('MEMORY_EXPIRY_INVALID')
    return this.runTransaction(scope,async s=>{
      await validate?.()
      if(reconciliation&&s.meta.reconciliations?.[reconciliation.id]&&s.meta.reconciliations[reconciliation.id].inputHash!==reconciliation.inputHash)throw failure('MEMORY_RECONCILIATION_CONFLICT')
      if(scopeRevision!==undefined&&s.meta.revision!==scopeRevision)throw failure('MEMORY_SCOPE_CHANGED')
      const seen=hash(source.sessionId+':'+source.messageId+':'+topic+':'+key+':'+candidate+(editingIndex?':index:'+expectedRevision:''))
      if(s.meta.seen.includes(seen))return {ok:true,duplicate:true,revision:s.meta.revision}
      const topicState=s.topics.get(topic)??{topic,entries:[]},entries=candidate?s.candidates:topicState.entries,prior=entries.find(e=>e.key===key&&(candidate?e.topic===topic:true))
      if(topic===STANDING_TOPIC&&(!Number.isSafeInteger(expectedRevision)||expectedRevision<0))throw failure('MEMORY_REVISION_REQUIRED')
      // Retain the authenticated applicability of pre-upgrade records.
      if(topic===STANDING_TOPIC&&(candidate||!prior&&!instructionScope))throw failure('MEMORY_TOPIC_RETIRED')
      const effectiveInstructionScope=topic===STANDING_TOPIC?(prior?.instructionScope??instructionScope):undefined
      if(expectedRevision!==undefined&&(prior?.revision??0)!==expectedRevision)throw failure('MEMORY_REVISION_CONFLICT')
      if(preserveBody&&(!prior||!active(prior,this.now())))throw failure('MEMORY_NOT_FOUND')
      if(preserveBody){text=prior.text;context=prior.context}
      if(candidate&&(memoryTextDigests(text).some(value=>s.meta.forgotten.includes(value))||topicState.entries.some(e=>e.key===key)))return {ok:false,code:'MEMORY_CANDIDATE_SUPPRESSED'}
      const expiry=expiresAt??(prior&&active(prior,this.now())?prior.expiresAt:undefined)
      const now=new Date(this.now()).toISOString(),entry={id:prior?.id??randomUUID(),key,...candidate?{topic}: {},text,...context?{context}:{},...effectiveInstructionScope?{instructionScope:effectiveInstructionScope}:{},revision:(prior?.revision??0)+1,scope:scope.kind,createdAt:prior?.createdAt??now,updatedAt:now,source:{sessionId:source.sessionId,messageId:source.messageId,observedAt:source.observedAt??now,...source.quoteSha256?{quoteSha256:source.quoteSha256}:{},actor:scope.actor},...(provenance?{provenance:structuredClone(provenance)}:{}),origins:[...new Map([...(prior?.origins??[]),...prior?.provenance?[prior.provenance]:[],...provenance?[provenance]:[]].map(value=>[JSON.stringify(value),value])).values()].slice(-32),...expiry?{expiresAt:expiry}:{}}
      if(prior?.migration?.kind==='instance-knowledge'){
        const {materials,...migration}=prior.migration
        const retained=materials?.filter(path=>text.includes(path))
        entry.migration={...migration,...retained?.length?{materials:retained}:{}}
      }
      if(prior){
        const date=bodyTimestampAfterWrite(prior,text,now)
        if(date)entry.bodyUpdatedAt=date
        entry.previous=preserveBody?prior.previous:contentSnapshot(prior.text,prior.revision,prior.updatedAt)
      }
      originSource??=prior?.originSource??(editingIndex||topic===STANDING_TOPIC?prior?.source:undefined)
      if(originSource)entry.originSource={sessionId:originSource.sessionId,messageId:originSource.messageId,observedAt:originSource.observedAt,quoteSha256:originSource.quoteSha256,actor:originSource.actor}
      if(prior){entries.splice(entries.indexOf(prior),1);if(prior.text!==text)s.meta.forgotten.push(...memoryTextDigests(prior.text))}
      entries.push(entry)
      if(!candidate){
        s.topics.set(topic,topicState);s.candidates=s.candidates.filter(e=>e.topic!==topic||e.key!==key);const current=memoryTextDigests(text);s.meta.forgotten=s.meta.forgotten.filter(value=>!current.includes(value))
        if(s.indexEntries){
          const path=entryPath(topic,key),row=prior&&s.indexEntries.find(r=>r.id===prior.id)
          const customSummary=indexSummary!==undefined||row?.customSummary===true||!!(row&&row.summary!==entrySummary(prior))
          const index={id:entry.id,path,title:title??row?.title??key,summary:indexSummary??(customSummary?row.summary:entrySummary(entry)),...customSummary?{customSummary:true}:{}}
          s.indexEntries=s.indexEntries.filter(r=>r.id!==entry.id).concat(index)
        }
      }
      if(reconciliation){s.meta.reconciliations??={};s.meta.reconciliations[reconciliation.id]={inputHash:reconciliation.inputHash,revision:entry.revision};}
      s.meta.seen.push(seen);s.mark()
      return ()=>({ok:true,entry:withoutPrevious(entry),revision:s.meta.revision,candidate})
    },scope.kind==='bot'&&!candidate?{topic,key}:undefined)
  }
  async forget(scope,{topic,key,expectedRevision,source,validate,reconciliation,provenance}={}){
    if(!label(topic)||!label(key))throw failure('MEMORY_RECORD_INVALID')
    return this.runTransaction(scope,async s=>{
      await validate?.()
      if(reconciliation&&s.meta.reconciliations?.[reconciliation.id]&&s.meta.reconciliations[reconciliation.id].inputHash!==reconciliation.inputHash)throw failure('MEMORY_RECONCILIATION_CONFLICT')
      const seen=source?.messageId?hash(source.sessionId+':'+source.messageId+':forget:'+topic+':'+key):undefined
      if(seen&&s.meta.seen.includes(seen))return {ok:true,duplicate:true,revision:s.meta.revision}
      const entries=s.topics.get(topic)?.entries??[],prior=entries.find(e=>e.key===key)
      if(topic===STANDING_TOPIC&&(!Number.isSafeInteger(expectedRevision)||expectedRevision<0))throw failure('MEMORY_REVISION_REQUIRED')
      if(expectedRevision!==undefined&&(prior?.revision??0)!==expectedRevision)throw failure('MEMORY_REVISION_CONFLICT')
      for(const entry of [...entries,...s.candidates])if(entry.key===key&&(!entry.topic||entry.topic===topic))s.meta.forgotten.push(...memoryTextDigests(entry.text))
      if(prior)entries.splice(entries.indexOf(prior),1)
      s.candidates=s.candidates.filter(e=>e.topic!==topic||e.key!==key)
      if(reconciliation){s.meta.reconciliations??={};s.meta.reconciliations[reconciliation.id]={inputHash:reconciliation.inputHash,revision:prior?.revision,...provenance?{source,provenance}:{}};}
      if(seen)s.meta.seen.push(seen)
      // Even a missing entry invalidates outstanding extraction generations.
      s.mark();return ()=>({ok:true,forgotten:!!prior,revision:s.meta.revision})
    },scope.kind==='bot'?{topic,key}:undefined)
  }
}
