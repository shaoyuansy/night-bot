import {validateAuditPathBindings} from './pi-business-path-bindings.js'
import {createHash} from 'node:crypto'

const digest = value => createHash('sha256').update(value).digest('hex')
const failure = code => Object.assign(new Error(code), {code})
export function piJournalFilename(id) {
  if (typeof id !== 'string' || !id) throw failure('PI_SESSION_ID_INVALID')
  return digest(id) + '.pi.jsonl'
}

/** Decode the exact bytes used by both live persistence and offline evidence.
 * Live readers may observe a torn final batch; offline proofs require the whole
 * physical file to be committed. Neither mode repairs or discards evidence.
 */
export function decodePiJournal(bytes, id, {codec, requireComplete = false} = {}) {
  let text
  try { text = new TextDecoder('utf-8', {fatal:true,ignoreBOM:true}).decode(bytes) }
  catch { throw failure('PI_SESSION_JOURNAL_CORRUPT') }
  let offset=0, committedBytes=0, committedCount=0, header, previousCommit=null, batch=[], auditCount=0
  const entries=[], seen=new Set()
  for (let start=0,end; (end=text.indexOf('\n',start))!==-1; start=end+1) {
    const raw=text.slice(start,end)
    let entry
    try { entry=JSON.parse(raw) } catch { throw failure('PI_SESSION_JOURNAL_CORRUPT') }
    offset+=Buffer.byteLength(raw)+1
    if (!header) {
      if (entry?.type!=='session'||entry.version!==3||entry.id!==id) throw failure('PI_SESSION_FORMAT_UNSUPPORTED')
      header=entry;continue
    }
    validatePiJournalEntry(entry,seen,entries.length===0)
    if(entry.type==='custom'&&entry.customType==='night.audit')auditCount++
    entries.push(entry);seen.add(entry.id)
    if (entry.type==='custom'&&entry.customType==='night.commit') {
      const hash=digest((previousCommit===null?JSON.stringify(header)+'\n':'')+batch.map(e=>JSON.stringify(e)).join('\n'))
      if((entry.data?.version!==2||entry.data.entryCount!==entries.length-1||entry.data.auditCount!==auditCount))throw failure('PI_SESSION_COMMIT_INVALID')
      if (entry.data?.previousCommit!==previousCommit||entry.data?.entriesHash!==hash) throw failure('PI_SESSION_CHECKSUM_MISMATCH')
      committedCount=entries.length;committedBytes=offset;previousCommit=entry.id;batch=[]
    } else batch.push(entry)
  }
  if (!header||!committedCount) throw failure('PI_SESSION_COMMIT_REQUIRED')
  if (requireComplete&&committedBytes!==bytes.length) throw failure('PI_SESSION_UNCOMMITTED_TAIL')
  // Keep one verified prefix instead of copying it at every commit marker.
  entries.length=committedCount
  const headers=entries.filter(e=>e.type==='custom'&&e.customType==='night.header')
  const metadata=headers[0]?.data
  if (headers.length!==1||metadata?.header?.id!==id) throw failure('PI_SESSION_IDENTITY_MISMATCH')
  if (metadata.importedFrom!==undefined) throw failure('PI_SESSION_IMPORT_UNSUPPORTED')
  const logicalHeader=codec?.readHeader(metadata.header)??metadata.header
  const audit=entries.filter(e=>e.type==='custom'&&e.customType==='night.audit').map(e=>codec?.readAuditReceipt?.(e.data,{sourceHeader:metadata.header,logicalHeader})??e.data)
  return {format:'pi-native-v1',header:logicalHeader,audit,entries,piHeader:header,committedBytes,totalBytes:bytes.length}

}

export function validatePiJournalEntry(entry,seen,first) {
  if (!entry || typeof entry.id!=='string' || !entry.id || seen.has(entry.id) || entry.parentId!==null&&!seen.has(entry.parentId)) throw failure('PI_SESSION_TREE_CORRUPT')
  if(entry.type==='custom'&&entry.customType==='night.header'){
    if(!first||entry.data?.storage?.engine!=='pi-native'||entry.data.storage.version!==1)throw failure('PI_SESSION_FORMAT_UNSUPPORTED')
  }
  if(typeof entry.type!=='string'||typeof entry.timestamp!=='string')throw failure('PI_SESSION_ENTRY_INVALID')
  if(entry.type==='custom'&&entry.customType==='night.audit'){validateNativeAudit(entry.data);validateAuditPathBindings(entry.data)}
  if(entry.type==='custom'&&entry.customType==='night.event')throw failure('PI_SESSION_NATIVE_HOST_EVENT_FORBIDDEN')
}

/** Business envelopes only; Pi owns all conversation and context entry semantics. */
export function validateNativeAudit(value) {
  if(!value||value.version!==1||typeof value.domain!=='string'||!value.domain||typeof value.kind!=='string'||!value.kind||!value.payload||typeof value.payload!=='object'||Array.isArray(value.payload)||['user','assistant','toolResult','message','event'].includes(value.kind))throw failure('PI_SESSION_AUDIT_INVALID')
  validateAuditPathBindings(value,{original:false})
  return value
}
