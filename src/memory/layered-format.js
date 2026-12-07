import {STANDING_TOPIC,checkedInstructionScope} from './standing-instructions.js'
import {hash,label,checkedMemoryContext,renderRouterMemory,encodeTopic} from './format.js'
import {failure} from '../runtime/files.js'
import {mapIndependentReads} from '../runtime/parallel-read.js'

export const LAYOUT_VERSION=5
// Portable even on case-insensitive filesystems and Windows reserved basenames.
const encode=value=>{let part=Array.from(value,char=>/[a-z0-9_-]/.test(char)?char:char.codePointAt(0)<128?'%'+char.charCodeAt(0).toString(16).toUpperCase():encodeURIComponent(char)).join('');if(/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(part))part='%'+part.charCodeAt(0).toString(16).toUpperCase()+part.slice(1);if(part.length>120)part=part.slice(0,120).replace(/%(?:[0-9A-F])?$/,'')+'--'+hash(value).slice(0,24);return part}
export const categoryPath=topic=>'categories/'+encode(topic)+'/index.md'
export const entryPath=(topic,key)=>'categories/'+encode(topic)+'/entries/'+encode(key)+'.md'
export const sourcePath=id=>'sources/'+id+'.md'
const scopeValue=scope=>({kind:scope.kind,id:scope.id})
const sameScope=(a,b)=>a?.kind===b?.kind&&a?.id===b?.id
const escape=value=>String(value).replace(/[\\\[\]<>]/g,'\\$&').replace(/[\r\n]+/g,' ')
const linkPath=value=>value.split('/').map(encodeURIComponent).join('/')
const line=value=>String(value??'').replace(/\s+/g,' ').trim()
const indexSentences=new Intl.Segmenter('zh',{granularity:'sentence'})
/** Keep index cues scannable; canonical memory bodies are never shortened. */
export function compactMemoryIndexSummary(value,maxSentences=3){
  const seen=new Set(),parts=[]
  for(const {segment} of indexSentences.segment(line(value))){
    const text=segment.trim(),key=text.normalize('NFKC').replace(/[\p{P}\p{Z}]/gu,'').toLowerCase()
    if(!key||seen.has(key))continue
    if(parts.length===maxSentences)break
    seen.add(key);parts.push(text)
  }
  const limit=160
  while(parts.length>1&&Array.from(parts.join(' ')).length>limit)parts.pop()
  const chars=Array.from(parts.join(' '))
  return chars.length>limit?chars.slice(0,limit-1).join('')+'…':chars.join('')
}
export const entrySummary=entry=>{const conclusion=entry.context?.summary??entry.text.replace(/^Summary:\s*/,'').split(/\n\s*\n/)[0],scenario=entry.context?.subject?.description??entry.context?.interpretation?.scenario;return compactMemoryIndexSummary(scenario&&!conclusion.includes(scenario)?scenario+'：'+conclusion:conclusion)}
const envelope=(meta,body)=>'---\n'+JSON.stringify({...meta,metadataSha256:hash(JSON.stringify(meta)),bodySha256:hash(body)},null,2)+'\n---\n\n'+body
function decodeEnvelope(text,format){
  const match=/^---\n([\s\S]*?)\n---\n\n([\s\S]*)$/.exec(text??'')
  if(!match)throw failure('MEMORY_MARKDOWN_INVALID')
  let meta;try{meta=JSON.parse(match[1])}catch{throw failure('MEMORY_MARKDOWN_INVALID')}
  const {metadataSha256,bodySha256,...fields}=meta
  if(meta.format!==format||bodySha256!==hash(match[2])||metadataSha256!==hash(JSON.stringify(fields)))throw failure('MEMORY_CONTENT_CHANGED')
  return {meta,body:match[2]}
}
function checkScope(meta,scope){if(scope&&!sameScope(meta.scope,scope))throw failure('MEMORY_SCOPE_INVALID')}
const validRevision=value=>Number.isSafeInteger(value)&&value>=0
const validHash=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value)
const validId=value=>typeof value==='string'&&/^[a-f0-9-]{36}$/.test(value)
const validExpiry=value=>value===undefined||typeof value==='string'&&Number.isFinite(Date.parse(value))

export function decodeLegacyRootIndex(text,scope){
  const {meta}=decodeEnvelope(text,'night-bot-memory-index-v3');checkScope(meta,scope)
  if(!validRevision(meta.revision)||!Array.isArray(meta.topics)||!Number.isSafeInteger(meta.candidateCount)||meta.candidateCount<0||!Array.isArray(meta.candidateExpiries))throw failure('MEMORY_INDEX_INVALID')
  const names=new Set()
  for(const row of meta.topics){
    if(!label(row.topic)||names.has(row.topic)||row.path!==categoryPath(row.topic)||!validHash(row.sha256)||!Number.isSafeInteger(row.count)||row.count<0||!Array.isArray(row.expiries)||row.expiries.length>row.count||typeof row.summary!=='string'||row.expiries.some(value=>!validExpiry(value)))throw failure('MEMORY_INDEX_INVALID')
    names.add(row.topic)
  }
  if(meta.candidateExpiries.length>meta.candidateCount||meta.candidateExpiries.some(value=>!validExpiry(value)))throw failure('MEMORY_INDEX_INVALID')
  return meta
}
export function decodeCategoryIndex(text,scope,topic){
  const {meta}=decodeEnvelope(text,'night-bot-memory-category-v3');checkScope(meta,scope)
  if(!label(meta.topic)||topic!==undefined&&meta.topic!==topic||!validRevision(meta.revision)||!Array.isArray(meta.entries))throw failure('MEMORY_INDEX_INVALID')
  const keys=new Set(),ids=new Set()
  for(const row of meta.entries){
    if(!label(row.key)||row.topic!==meta.topic||keys.has(row.key)||!validId(row.id)||ids.has(row.id)||row.path!=='entries/'+encode(row.key)+'.md'||!validHash(row.sha256)||!validRevision(row.revision)||!validExpiry(row.expiresAt)||typeof row.title!=='string'||typeof row.summary!=='string')throw failure('MEMORY_INDEX_INVALID')
    keys.add(row.key);ids.add(row.id)
  }
  return meta
}
/** The visible index is Markdown, never a JSON envelope. Transaction metadata
 * is joined by canonical path from scope.json; titles and summaries live only here. */
export function renderIndex(entries,{compact=false}={}){
  return '# Memory index\n\n'+entries.map(row=>`- [${escape(row.title)}](${linkPath(row.path)}) — ${escape(compact?compactMemoryIndexSummary(row.summary):row.summary)}`).join('\n')+'\n'
}
function decodeFlatIndex(text,scope,meta){
  if(typeof text!=='string'||text.startsWith('---')||!meta||![4,LAYOUT_VERSION].includes(meta.layoutVersion)||!Array.isArray(meta.entryDescriptors))throw failure('MEMORY_INDEX_INVALID')
  const descriptors=new Map(),entries=[],seen=new Set()
  for(const row of meta.entryDescriptors){
    if(!label(row.topic)||!label(row.key)||row.path!==entryPath(row.topic,row.key)||!validId(row.id)||!validHash(row.sha256)||!validRevision(row.revision)||!validExpiry(row.expiresAt)||descriptors.has(row.path))throw failure('MEMORY_INDEX_INVALID')
    descriptors.set(row.path,row)
  }
  const unescape=value=>value.replace(/\\([\\\[\]<>])/g,'$1')
  for(const line of text.split(/\r?\n/)){
    if(!line.trim()||/^#{1,6} /.test(line))continue
    const match=/^- \[((?:\\.|[^\]\\])*)\]\(([^\s)]+)\) — (.*)$/.exec(line)
    if(!match)throw failure('MEMORY_INDEX_INVALID')
    let path;try{path=match[2].split('/').map(decodeURIComponent).join('/')}catch{throw failure('MEMORY_INDEX_INVALID')}
    const descriptor=descriptors.get(path)
    if(!descriptor||seen.has(path)||linkPath(path)!==match[2])throw failure('MEMORY_INDEX_INVALID')
    seen.add(path);entries.push({...descriptor,title:unescape(match[1]),summary:unescape(match[3])})
  }
  if(seen.size!==descriptors.size)throw failure('MEMORY_INDEX_CHANGED')
  if(!Number.isSafeInteger(meta.candidateCount)||meta.candidateCount<0||!Array.isArray(meta.candidateExpiries)||meta.candidateExpiries.length>meta.candidateCount||meta.candidateExpiries.some(value=>!validExpiry(value)))throw failure('MEMORY_INDEX_INVALID')
  const topics=[],byTopic=new Map()
  for(const entry of entries){let topic=byTopic.get(entry.topic);if(!topic){topic={topic:entry.topic,count:0,expiries:[]};byTopic.set(entry.topic,topic);topics.push(topic)}topic.count++;if(entry.expiresAt)topic.expiries.push(entry.expiresAt)}
  return {scope:scopeValue(scope),revision:meta.revision,entries,topics,candidateCount:meta.candidateCount,candidateExpiries:meta.candidateExpiries,markdown:renderIndex(entries)}
}
function splitSources(entry){
  const copy=structuredClone(entry),sources={}
  if(copy.context?.evidence){sources.evidence=copy.context.evidence;delete copy.context.evidence}
  if(copy.context?.background?.quote!==undefined){sources.background=copy.context.background;copy.context.background={status:'source-excerpt',messageId:sources.background.messageId,source:sources.background.source,quoteSha256:sources.background.quoteSha256}}
  return {entry:copy,sources:Object.keys(sources).length?sources:undefined}
}
export function encodeEntry(topic,entry,scope){
  const split=splitSources(entry),{text,...fields}=split.entry
  const sourceText=split.sources?envelope({format:'night-bot-memory-sources-v3',scope:scopeValue(scope),id:entry.id,sources:split.sources},'# Sources\n\n'+(split.sources.evidence??[split.sources.background]).map(item=>item.quote).join('\n\n')+'\n'):undefined
  const sources=sourceText?{path:sourcePath(entry.id),sha256:hash(sourceText)}:undefined
  const body='# '+entry.key+'\n\n'+text+'\n'
  return {text:envelope({format:'night-bot-memory-entry-v3',scope:scopeValue(scope),topic,entry:fields,textSha256:hash(text),...sources?{sources}:{}},body),sourceText}
}
export function decodeEntry(text,{scope,topic,key,sourceText,includeSources=false,includePrevious=true}={}){
  const {meta,body}=decodeEnvelope(text,'night-bot-memory-entry-v3');checkScope(meta,scope)
  const entry=structuredClone(meta.entry),prefix='# '+entry?.key+'\n\n'
  if(!label(meta.topic)||topic!==undefined&&meta.topic!==topic||!entry||!validId(entry.id)||!label(entry.key)||key!==undefined&&entry.key!==key||!validRevision(entry.revision)||!entry.source?.messageId||!body.startsWith(prefix)||!body.endsWith('\n'))throw failure('MEMORY_MARKDOWN_INVALID')
  if(meta.topic===STANDING_TOPIC)entry.instructionScope=checkedInstructionScope(entry.instructionScope)
  entry.text=body.slice(prefix.length,-1)
  if(hash(entry.text)!==meta.textSha256)throw failure('MEMORY_CONTENT_CHANGED')
  if(meta.sources){
    if(meta.sources.path!==sourcePath(entry.id)||!validHash(meta.sources.sha256))throw failure('MEMORY_SOURCE_INVALID')
    if(includeSources){
      if(hash(sourceText??'')!==meta.sources.sha256)throw failure('MEMORY_SOURCE_CHANGED')
      const {meta:original}=decodeEnvelope(sourceText,'night-bot-memory-sources-v3');checkScope(original,meta.scope)
      if(original.id!==entry.id||!original.sources||!entry.context)throw failure('MEMORY_SOURCE_INVALID')
      if(original.sources.evidence)entry.context.evidence=original.sources.evidence
      if(original.sources.background)entry.context.background=original.sources.background
    }else entry.sourcesAvailable=true
  }
  if(entry.context&&(!meta.sources||includeSources)){
    entry.context=checkedMemoryContext(entry.context)
    if([2,3].includes(entry.context.version)&&entry.text!==renderRouterMemory(entry.context))throw failure('MEMORY_CONTEXT_CONTENT_CHANGED')
  }
  if(!includePrevious)delete entry.previous
  return entry
}
export function entrySourceReference(text){return decodeEnvelope(text,'night-bot-memory-entry-v3').meta.sources}

/** One Markdown library. Indices are derived only from canonical records; no Web
 * catalog, database or duplicate fact body is part of the storage contract. */
export function buildLayeredWrites(scope,{meta,topics,candidates,indexEntries=[]},now=Date.now()){
  const writes=new Map(),rows=[],previousByPath=new Map(indexEntries.map(row=>[row.path,row]))
  for(const [topic,value]of [...topics].sort(([a],[b])=>a.localeCompare(b))){
    if(!label(topic))throw failure('MEMORY_RECORD_INVALID')
    for(const entry of value.entries)rows.push(writeLayeredEntry(writes,scope,topic,entry,previousByPath.get(entryPath(topic,entry.key))))
  }
  return writeLayeredIndex(writes,scope,meta,rows,candidates)
}

export function writeLayeredEntry(writes,scope,topic,entry,existing){
  const path=entryPath(topic,entry.key),encoded=encodeEntry(topic,entry,scope)
  writes.set(path,encoded.text)
  if(encoded.sourceText)writes.set(sourcePath(entry.id),encoded.sourceText)
  const {id,key,revision,createdAt,updatedAt,bodyUpdatedAt,expiresAt,provenance,origins,migration,source,instructionScope}=entry
  const prior=existing?.id===id?existing:undefined
  return {id,key,topic,title:prior?.title??key,summary:prior?.summary??entrySummary(entry),...prior?.customSummary===true?{customSummary:true}:{},path,sha256:hash(encoded.text),revision,createdAt,updatedAt,...bodyUpdatedAt?{bodyUpdatedAt}:{},...expiresAt?{expiresAt}:{},...entry.context?.subject?{subject:entry.context.subject}:{},...instructionScope?{instructionScope:checkedInstructionScope(instructionScope)}:{},...source?.actor?{sourceActor:source.actor}:{},...provenance?{provenance}:{},...origins?{origins}:{},...migration?{migration}:{}}
}

export function renderCategoryRoot(topics){
  return '# Memory index\n\n'+topics.map(row=>`- [${escape(row.topic)}](${linkPath(categoryPath(row.topic))}) — ${row.count}`).join('\n')+'\n'
}
const categoryRows=rows=>{
  const groups=new Map()
  for(const row of rows){let items=groups.get(row.topic);if(!items){items=[];groups.set(row.topic,items)}items.push(row)}
  return groups
}
const categoryMarkdown=rows=>renderIndex(rows.map(row=>({...row,path:row.path.split('/').slice(2).join('/')})))
export function decodeRootIndex(text,scope,meta){
  const legacy=meta?.layoutVersion===4
  if(legacy&&meta.categoryIndexes===undefined)return decodeFlatIndex(text,scope,meta)
  const categories=legacy?meta.categoryIndexes:meta?.categoryDescriptors
  if(!legacy&&meta?.layoutVersion!==LAYOUT_VERSION||!Array.isArray(meta.entryDescriptors)||!Array.isArray(categories))throw failure('MEMORY_INDEX_INVALID')
  const groups=categoryRows(meta.entryDescriptors),seen=new Set()
  const topics=categories.map(({topic,sha256,count,path})=>{
    const rows=groups.get(topic)
    if(!label(topic)||seen.has(topic)||!rows?.length||!validHash(sha256)||legacy&&(count!==rows.length||path!==categoryPath(topic)))throw failure('MEMORY_INDEX_INVALID')
    seen.add(topic)
    return {topic,path:categoryPath(topic),sha256,count:rows.length,expiries:rows.flatMap(row=>row.expiresAt?[row.expiresAt]:[])}
  })
  const root=legacy?renderCategoryRoot(topics).replace(/^(.* — \d+)$/gm,'$1 entries'):renderCategoryRoot(topics)
  if(groups.size!==topics.length||text!==root)throw failure('MEMORY_INDEX_CHANGED')
  return {scope:scopeValue(scope),revision:meta.revision,topics,candidateCount:meta.candidateCount,candidateExpiries:meta.candidateExpiries,markdown:text}
}
export function decodeCategoryMarkdown(text,scope,meta,descriptor){
  if(hash(text??'')!==descriptor.sha256)throw failure('MEMORY_INDEX_CHANGED')
  const rows=meta.entryDescriptors.filter(row=>row.topic===descriptor.topic)
  const lines=text.split('\n').map(line=>line.replace(/^(\- \[(?:\\.|[^\]\\])*\]\()entries\//, (_all,open)=>open+linkPath(categoryPath(descriptor.topic).slice(0,-8))+'entries/'))
  return decodeFlatIndex(lines.join('\n'),scope,{...meta,entryDescriptors:rows}).entries
}
function metadataDocument(meta,entryDescriptors,categoryDescriptors,candidates){
  const {categoryIndexes,...fields}=meta
  return JSON.stringify({...fields,layoutVersion:LAYOUT_VERSION,categoryDescriptors,entryDescriptors,candidateCount:candidates.length,candidateExpiries:candidates.filter(row=>row.expiresAt).map(row=>row.expiresAt)},null,2)+'\n'
}
const entryDescriptor=({title,summary,...row})=>row

/** Update only the selected category. Untouched category files and titles are
 * immutable inputs to this transaction and do not need to be opened. */
export function writeLayeredCategory(writes,scope,meta,topic,rows,candidates){
  const categoryDescriptors=(meta.categoryDescriptors??[]).filter(row=>row.topic!==topic)
  const entryDescriptors=(meta.entryDescriptors??[]).filter(row=>row.topic!==topic)
  if(rows.length){
    const text=categoryMarkdown(rows)
    writes.set(categoryPath(topic),text)
    categoryDescriptors.push({topic,sha256:hash(text)})
    entryDescriptors.push(...rows.map(entryDescriptor))
  }
  categoryDescriptors.sort((a,b)=>a.topic.localeCompare(b.topic))
  const groups=categoryRows(entryDescriptors)
  writes.set('index.md',renderCategoryRoot(categoryDescriptors.map(row=>({...row,count:groups.get(row.topic).length}))))
  writes.set('scope.json',metadataDocument(meta,entryDescriptors,categoryDescriptors,candidates))
  if(candidates.length)writes.set('candidates.md',encodeTopic('candidates',meta.revision,candidates,scopeValue(scope)))
  return writes
}
export function writeLayeredIndex(writes,scope,meta,rows,candidates){
  const categoryDescriptors=[],topics=[]
  for(const [topic,items] of categoryRows(rows)){
    const text=categoryMarkdown(items)
    writes.set(categoryPath(topic),text)
    categoryDescriptors.push({topic,sha256:hash(text)})
    topics.push({topic,count:items.length})
  }
  writes.set('index.md',renderCategoryRoot(topics))
  // No duplicate titles, summaries or body text in machine transaction state.
  writes.set('scope.json',metadataDocument(meta,rows.map(entryDescriptor),categoryDescriptors,candidates))
  if(candidates.length)writes.set('candidates.md',encodeTopic('candidates',meta.revision,candidates,scopeValue(scope)))
  return writes
}

// A complete metadata-only projection for consumers such as Web inventory.
export async function loadMemoryIndex(text,scope,meta,read){
  const index=decodeRootIndex(text,scope,meta)
  if(index.entries)return index
  const categories=await mapIndependentReads(index.topics,4,async descriptor=>decodeCategoryMarkdown(await read(descriptor.path),scope,meta,descriptor))
  return {...index,entries:categories.flat()}
}
