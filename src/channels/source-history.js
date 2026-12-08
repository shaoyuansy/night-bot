import {conversationSource} from './message-safety.js'

export const sourceHistorySchema=`CREATE INDEX IF NOT EXISTS dynamic_source_history_conversation ON dynamic_sources(json_extract(body,'$.groupId'));
CREATE INDEX IF NOT EXISTS dynamic_source_history_version ON dynamic_sources(json_extract(body,'$.groupId'),json_extract(body,'$.messageId'),json_extract(body,'$.version'));`

const string={type:'string'}
export const sourceHistoryParameters={type:'object',additionalProperties:false,properties:{keyword:{type:'string',maxLength:200},author:{type:'string',maxLength:200},before:string,after:string,cursor:{type:'integer',minimum:1},anchorSourceId:string,limit:{type:'integer',minimum:1,maximum:20}}}
export const workSourceHistoryParameters={...sourceHistoryParameters,properties:{...sourceHistoryParameters.properties,conversationId:string,direction:{enum:['received','sent']}}}
export const currentSourceParameters={type:'object',additionalProperties:false,required:['sourceId'],properties:{sourceId:string}}

export const workCurrentSourceParameters={type:'object',additionalProperties:false,properties:{sourceId:string,notificationId:string}}

const fail=()=>{throw Object.assign(new Error('ROUTER_SOURCE_HISTORY_INVALID'),{code:'ROUTER_SOURCE_HISTORY_INVALID'})}
const clip=(value,limit)=>typeof value==='string'?value.slice(0,limit):undefined

export function sourceHasNewerVersion(db,{groupId,messageId,messageVersion}){
  // Match source.list visibility: restore-held rows are not delivery candidates.
  return db.prepare(`SELECT 1 FROM dynamic_sources INDEXED BY dynamic_source_history_version
    WHERE json_extract(body,'$.groupId')=? AND json_extract(body,'$.messageId')=?
      AND json_extract(body,'$.version')>? AND coalesce(json_extract(body,'$.archiveRestoreHold'),0) IN (0,'')
    LIMIT 1`).get(groupId,messageId,messageVersion)!==undefined
}

/** Read-only keyset page over the existing source ledger. No new history store. */
export function querySourceHistory(db,{conversationId,keyword,author,before,after,cursor,anchorSourceId,limit=10},allConversations=false) {
  const scoped=conversationId!==undefined
  if((!allConversations||scoped)&&(typeof conversationId!=='string'||!conversationId)||!Number.isSafeInteger(limit)||limit<1||limit>20)fail()
  if(keyword!==undefined&&(typeof keyword!=='string'||keyword.length>200))fail()
  if(author!==undefined&&(typeof author!=='string'||!author.trim()||author.length>200))fail()
  if(cursor!==undefined&&(!Number.isSafeInteger(cursor)||cursor<1))fail()
  const clauses=["coalesce(json_extract(s.body,'$.channel'),'')!='internal'",
    "NOT EXISTS (SELECT 1 FROM dynamic_sources newer WHERE json_extract(newer.body,'$.groupId')=json_extract(s.body,'$.groupId') AND json_extract(newer.body,'$.messageId')=json_extract(s.body,'$.messageId') AND json_extract(newer.body,'$.version')>json_extract(s.body,'$.version'))"], args=[]
  if(scoped){clauses.unshift("json_extract(s.body,'$.groupId')=?");args.push(conversationId)}
  if(allConversations)clauses.push("coalesce(json_extract(s.body,'$.retracted'),0)!=1")
  // Never revive a previous version when the latest is revoked/held.
  for(const flag of ['authorizationRevoked','triageHold','archiveRestoreHold'])clauses.push(`coalesce(json_extract(s.body,'$.${flag}'),0)!=1`)
  if(cursor!==undefined){clauses.push('s.rowid<?');args.push(cursor)}
  if(anchorSourceId!==undefined){
    const anchor=scoped
      ?db.prepare("SELECT rowid FROM dynamic_sources WHERE id=? AND json_extract(body,'$.groupId')=?").get(anchorSourceId,conversationId)
      :db.prepare("SELECT rowid FROM dynamic_sources WHERE id=?").get(anchorSourceId)
    if(!anchor)fail()
    clauses.push('s.rowid<?');args.push(anchor.rowid)
  }
  for(const [key,op,value] of [['before','<=',before],['after','>=',after]])if(value!==undefined){
    if(typeof value!=='string'||!Number.isFinite(Date.parse(value)))fail()
    clauses.push(`julianday(json_extract(s.body,'$.timestamp'))${op}julianday(?)`);args.push(new Date(value).toISOString())
  }
  if(before!==undefined&&after!==undefined&&Date.parse(after)>Date.parse(before))fail()
  if(author){clauses.push("(json_extract(s.body,'$.actorId')=? OR lower(coalesce(json_extract(s.body,'$.senderName'),''))=lower(?))");args.push(author.trim(),author.trim())}
  if(keyword){clauses.push("instr(lower(coalesce(json_extract(s.body,'$.text'),'')),lower(?))>0");args.push(keyword)}
  const rows=db.prepare(`SELECT s.rowid,s.body FROM dynamic_sources s ${scoped?'INDEXED BY dynamic_source_history_conversation':''} WHERE ${clauses.join(' AND ')} ORDER BY s.rowid DESC LIMIT ?`).all(...args,limit+1)
  const selected=rows.slice(0,limit)
  return {sources:selected.map(row=>sourceHistoryPreview(withCurrentQuote(db,JSON.parse(row.body)))),hasMore:rows.length>limit,nextCursor:rows.length>limit?selected.at(-1).rowid:null,order:'received-desc',backgroundOnly:true}
}

export function sourceHistoryPreview(source){
  const value=conversationSource(source),text=clip(value.text,1200)??''
  return {sourceId:value.sourceId,messageId:value.messageId,messageVersion:value.version,conversationId:value.conversationId,
    actorId:value.actorId,senderName:clip(value.senderName,200),timestamp:value.timestamp,text,truncated:text!==value.text,
    quote:value.quote&&(!value.quote.conversationId||value.quote.conversationId===value.conversationId)?{...value.quote,text:clip(value.quote.text,400)}:undefined,
    hasAttachments:Array.isArray(value.resources)&&value.resources.length>0}
}

const sentMessageId="coalesce(json_extract(n.body,'$.receipt.messageId'),json_extract(n.body,'$.ack.messageId'))"
const sentConversationId="json_extract(n.body,'$.payload.conversationId')"
const sentChannelConversationId="coalesce(json_extract(n.body,'$.receipt.conversationId'),json_extract(n.body,'$.payload.channelDestination.conversationId'))"
const sentAt="coalesce(json_extract(n.body,'$.deliveredAt'),json_extract(n.body,'$.updatedAt'))"
const sentText="json_extract(n.body,'$.payload.text')"

function queryWorkSentHistory(db,{conversationId,keyword,before,after,cursor,anchorSourceId,author,limit=10,notificationId}){
 if(!Number.isSafeInteger(limit)||limit<1||limit>20||cursor!==undefined&&(!Number.isSafeInteger(cursor)||cursor<1)||anchorSourceId!==undefined||author!==undefined)fail()
 if(conversationId!==undefined&&(typeof conversationId!=='string'||!conversationId)||keyword!==undefined&&(typeof keyword!=='string'||keyword.length>200))fail()
 if(notificationId!==undefined&&(typeof notificationId!=='string'||!notificationId))fail()
 const clauses=["json_extract(n.body,'$.state')='delivered'",sentMessageId+" IS NOT NULL",sentText+" IS NOT NULL",
   "coalesce(json_extract(n.body,'$.payload.audience'),'')!='operator'",
   "NOT EXISTS(SELECT 1 FROM dynamic_sources r WHERE (json_extract(r.body,'$.groupId')="+sentConversationId+" OR json_extract(r.body,'$.groupId')="+sentChannelConversationId+") AND json_extract(r.body,'$.messageId')="+sentMessageId+" AND json_extract(r.body,'$.retracted')=1)"],args=[]
 if(conversationId!==undefined){clauses.push("("+sentConversationId+"=? OR "+sentChannelConversationId+"=?)");args.push(conversationId,conversationId)}
 if(keyword){clauses.push("instr(lower("+sentText+"),lower(?))>0");args.push(keyword)}
 if(cursor!==undefined){clauses.push('n.rowid<?');args.push(cursor)}
 if(notificationId!==undefined){clauses.push('n.id=?');args.push(notificationId)}
 for(const [op,value] of [['<=',before],['>=',after]])if(value!==undefined){
  if(typeof value!=='string'||!Number.isFinite(Date.parse(value)))fail()
  clauses.push("julianday("+sentAt+")"+op+"julianday(?)");args.push(new Date(value).toISOString())
 }
 if(before!==undefined&&after!==undefined&&Date.parse(after)>Date.parse(before))fail()
 const rows=db.prepare("SELECT n.id,n.rowid,"+sentConversationId+" AS conversationId,"+sentChannelConversationId+" AS channelConversationId,"+sentMessageId+" AS messageId,"+sentAt+" AS timestamp,substr("+sentText+",1,?) AS text,length("+sentText+") AS textLength FROM dynamic_notifications n WHERE "+clauses.join(' AND ')+" ORDER BY n.rowid DESC LIMIT ?").all(notificationId===undefined?1200:32000,...args,limit+1)
 const selected=rows.slice(0,limit)
 const sources=selected.map(({id,rowid,textLength,...row})=>({notificationId:id,...row,truncated:Array.from(row.text).length<textLength,direction:'sent',historicalSnapshot:true}))
 if(notificationId!==undefined)return sources[0]??{status:'unavailable'}
 return {sources,hasMore:rows.length>limit,nextCursor:rows.length>limit?selected.at(-1).rowid:null,order:'recorded-desc',backgroundOnly:true}
}

export function queryWorkSourceHistory(db,args){
 return args.direction==='sent'?queryWorkSentHistory(db,args):querySourceHistory(db,args,true)
}

export function queryWorkCurrentSource(db,{sourceId,notificationId}){
  if((sourceId===undefined)===(notificationId===undefined))fail()
  if(notificationId!==undefined)return queryWorkSentHistory(db,{notificationId})
  const row=db.prepare("SELECT json_extract(body,'$.groupId') AS conversationId FROM dynamic_sources WHERE id=?").get(sourceId)
  if(!row?.conversationId)return {status:'unavailable'}
  const source=queryCurrentSource(db,{sourceId,conversationId:row.conversationId})
  return source.retracted?{status:'retracted',sourceId,messageVersion:source.version}:source
}

/** Frozen per-triage background, not new messages or model write authority. */
export async function recentSourceBackground(query,conversationId,messages){
  if(!query||!messages.length)return {backgroundOnly:true,sources:[]}
  const result=await query('router.source-history',{conversationId,anchorSourceId:messages[0].sourceId,limit:5})
  const current=new Set(messages.map(source=>source.messageId))
  return {...result,sources:result.sources.filter(source=>!current.has(source.messageId)).map(source=>({...source,text:source.text.slice(0,600),truncated:source.truncated||source.text.length>600,quote:source.quote?{...source.quote,text:source.quote.text?.slice(0,200)}:undefined}))}
}

export function queryCurrentSource(db,{conversationId,sourceId,includeTaskIds=false,includeTaskQuote=false}){
  const row=db.prepare("SELECT body FROM dynamic_sources WHERE id=? AND json_extract(body,'$.groupId')=?").get(sourceId,conversationId)
  if(!row)return {status:'unavailable'}
  const source=JSON.parse(row.body)
  const latest=JSON.parse(db.prepare("SELECT body FROM dynamic_sources WHERE json_extract(body,'$.groupId')=? AND json_extract(body,'$.messageId')=? ORDER BY json_extract(body,'$.version') DESC LIMIT 1").get(conversationId,source.messageId).body)
  if([source,latest].some(row=>row.authorizationRevoked||row.triageHold||row.archiveRestoreHold||row.channel==='internal'))return {status:'unavailable'}
  if(source.version!==latest.version)return {sourceId:source.sourceId,messageVersion:source.version,status:'superseded',latestSourceId:latest.sourceId,latestMessageVersion:latest.version}
  const value=conversationSource(withCurrentQuote(db,source))
  // A reply to a Bot message may quote the transport receipt rather than an
  // inbound source. Project the exact task reference before or after closure, never a wake.
  if(includeTaskQuote&&!source.retracted&&value.quote?.messageId&&['current','unverified'].includes(value.quote.status)){
    const quoted=db.prepare(`SELECT body FROM dynamic_notifications WHERE json_extract(body,'$.payload.conversationId')=?
      AND json_extract(body,'$.receipt.messageId')=? AND json_extract(body,'$.state')='delivered' LIMIT 2`).all(conversationId,value.quote.messageId)
    if(quoted.length===1){
      const n=JSON.parse(quoted[0].body),p=n.payload??{}
      const ids=[...new Set([n.taskId,p.blockedBinding?.taskId,p.completionBinding?.taskId,...(p.taskIds??[])].filter(id=>typeof id==='string'&&id))]
      if(ids.length===1){
        const rows=db.prepare(`SELECT t.id FROM dynamic_tasks t JOIN json_each(?) ids ON t.id=ids.value
          WHERE coalesce((SELECT json_extract(r.body,'$.conversationId') FROM dynamic_router_work_routes r WHERE r.id=t.id),
             json_extract(t.body,'$.groupId'))=?
           AND json_extract(t.body,'$.archiveRestoreHold') IS NOT 1 AND json_extract(t.body,'$.archiveRestore.reviewRequired') IS NOT 1
           ORDER BY t.id`).all(JSON.stringify(ids),conversationId)
        if(rows.length)value.quote.taskIds=rows.map(row=>row.id)
      }
    }
  }
  if(!includeTaskIds||source.retracted)return value
  const taskIds=db.prepare(`SELECT DISTINCT json_extract(body,'$.taskId') AS taskId
    FROM dynamic_source_links WHERE json_extract(body,'$.conversationId')=?
      AND json_extract(body,'$.sourceId')=? AND json_extract(body,'$.messageVersion')=? ORDER BY taskId`).all(conversationId,sourceId,source.version)
  return {...value,taskIds:taskIds.map(row=>row.taskId)}
}

// An embedded quote is evidence of what was quoted, not current message authority.
function withCurrentQuote(db,source){
 const value=conversationSource(source),q=value.quote
 if(!q)return value
 if(q.conversationId&&q.conversationId!==value.conversationId)return {...value,quote:undefined}
 const row=q.messageId?db.prepare("SELECT body FROM dynamic_sources WHERE json_extract(body,'$.groupId')=? AND json_extract(body,'$.messageId')=? ORDER BY json_extract(body,'$.version') DESC LIMIT 1").get(value.conversationId,q.messageId):null
 const current=row?JSON.parse(row.body):null
 const quote={messageId:q.messageId,actorId:q.actorId,snapshot:true,status:'unverified'}
 if(current){
  if(current.retracted||current.authorizationRevoked||current.triageHold||current.archiveRestoreHold||current.channel==='internal')quote.status='unavailable'
  else {quote.currentSourceId=current.sourceId;quote.currentMessageVersion=current.version;quote.status=current.text===q.text?'current':'superseded';if(quote.status==='current')quote.text=q.text}
 }else quote.text=q.text
 return {...value,quote}
}

/** Exact known scope, keyset pages, latest revisions only. The transport revalidates ingress identities before projection. */
export function queryRouterInboxHistory(db,{scopeId,scopes,actorId,accountKey=null,requestConversationId,author,after,before,keyword,cursor,progressCursor,limit=10,sourceId,messageVersion,excludeSourceIds=[],includeReceipts=false}){
 if(!Number.isSafeInteger(limit)||limit<1||limit>20||cursor!==undefined&&(!Number.isSafeInteger(cursor)||cursor<1)
  ||progressCursor!==undefined&&(!sourceId||typeof progressCursor!=='string'||!progressCursor))fail()
 const scope="json_extract(s.body,'$.groupId')=? AND json_extract(s.body,'$.channel') IN ('im','chat','chat-room')"
 const newest="NOT EXISTS(SELECT 1 FROM dynamic_sources n WHERE json_extract(n.body,'$.groupId')=json_extract(s.body,'$.groupId') AND json_extract(n.body,'$.messageId')=json_extract(s.body,'$.messageId') AND json_extract(n.body,'$.version')>json_extract(s.body,'$.version'))"
 const tasks=(row)=>db.prepare(`SELECT DISTINCT json_extract(body,'$.taskId') AS taskId FROM dynamic_source_links
  WHERE json_extract(body,'$.conversationId')=? AND json_extract(body,'$.sourceId')=? AND json_extract(body,'$.messageVersion')=? ORDER BY taskId LIMIT 20`)
  .all(row.groupId,row.sourceId,row.version).map(link=>link.taskId)
 // Only give the asking scope progress for work it independently subscribed
 // to at these exact revisions. A receipt does not create an audience grant.
 const shareableProgress=row=>{
  if(!requestConversationId||!accountKey)return {}
  const rows=db.prepare(`SELECT DISTINCT t.id AS taskId,json_extract(t.body,'$.status') AS status,
    json_extract(t.body,'$.control') AS control,json_extract(t.body,'$.updatedAt') AS observedAt
   FROM dynamic_source_links l JOIN dynamic_tasks t ON t.id=json_extract(l.body,'$.taskId')
   JOIN dynamic_reuse_audiences a ON json_extract(a.body,'$.taskId')=t.id
   JOIN dynamic_sources b ON b.id=json_extract(a.body,'$.sourceId')
   WHERE json_extract(l.body,'$.conversationId')=? AND json_extract(l.body,'$.sourceId')=? AND json_extract(l.body,'$.messageVersion')=?
    AND (? IS NULL OR t.id>?)
    AND json_extract(a.body,'$.conversationId')=? AND json_extract(b.body,'$.groupId')=?
    AND json_extract(b.body,'$.inboxAccountKey')=? AND json_extract(b.body,'$.routed')=1
    AND json_extract(b.body,'$.actorId')=json_extract(a.body,'$.actorId')
    AND json_extract(b.body,'$.version')=json_extract(a.body,'$.messageVersion')
    AND json_extract(a.body,'$.requirementRevision')=json_extract(t.body,'$.requirementRevision')
    AND json_extract(a.body,'$.contextRevision')=coalesce(json_extract(t.body,'$.contextRevision'),0)
    AND json_extract(t.body,'$.archivedAt') IS NULL AND coalesce(json_extract(t.body,'$.archiveRestoreHold'),0)=0
    AND coalesce(json_extract(t.body,'$.archiveRestore.reviewRequired'),0)=0
    AND json_extract(b.body,'$.channel') IN ('im','chat','chat-room')
    AND coalesce(json_extract(b.body,'$.retracted'),0)=0 AND coalesce(json_extract(b.body,'$.authorizationRevoked'),0)=0
    AND coalesce(json_extract(b.body,'$.triageHold'),0)=0 AND coalesce(json_extract(b.body,'$.archiveRestoreHold'),0)=0
    AND NOT EXISTS(SELECT 1 FROM dynamic_sources n WHERE json_extract(n.body,'$.groupId')=json_extract(b.body,'$.groupId')
      AND json_extract(n.body,'$.messageId')=json_extract(b.body,'$.messageId')
      AND json_extract(n.body,'$.version')>json_extract(b.body,'$.version'))
    ORDER BY t.id LIMIT ?`).all(row.groupId,row.sourceId,row.version,progressCursor??null,progressCursor??null,
      requestConversationId,requestConversationId,accountKey,limit+1)
  const shareableProgress=rows.slice(0,limit)
  return {shareableProgress,...rows.length>limit?{nextProgressCursor:shareableProgress.at(-1).taskId}:{}}
 }
 const received=(row)=>row.routed===true||row.retracted===true
 const canReadBody=row=>scopes||actorId===undefined||actorId===row.actorId
 const receiptRow=({sourceId,messageId,version,groupId,actorId,senderName,timestamp,retracted,authorizationRevoked,triageHold,archiveRestoreHold})=>
  ({sourceId,messageId,version,groupId,actorId,senderName,timestamp,retracted,authorizationRevoked,triageHold,archiveRestoreHold,bodyAvailable:false})
 if(sourceId){
  const record=db.prepare(`SELECT s.body FROM dynamic_sources s WHERE s.id=? AND ${scope} AND ${newest}`).get(sourceId,scopeId)
  if(!record)return {status:'unavailable'}
  const row=JSON.parse(record.body)
  if(!received(row)||row.version!==messageVersion||(row.inboxAccountKey??null)!==accountKey||!includeReceipts&&!canReadBody(row))return {status:'unavailable'}
  const {messageId,actorId:sourceActor,version}=row
  if(row.retracted)return {status:'retracted',identity:{messageId,actorId:sourceActor,version}}
  if(row.authorizationRevoked||row.triageHold||row.archiveRestoreHold)return {status:'unavailable'}
  if(!canReadBody(row))return {status:'found',source:receiptRow(row),bodyAvailable:false,...shareableProgress(row)}
  return {status:'found',source:row,bodyAvailable:true,taskIds:tasks(row)}
 }
 const from=scopes?'json_each(?) AS permitted JOIN dynamic_sources s INDEXED BY dynamic_source_history_conversation ON json_extract(s.body,\'$.groupId\')=json_extract(permitted.value,\'$.scopeId\')':'dynamic_sources s INDEXED BY dynamic_source_history_conversation'
 const account="json_extract(s.body,'$.inboxAccountKey')"
 const access=scopes?"json_extract(s.body,'$.channel') IN ('im','chat','chat-room') AND (json_extract(permitted.value,'$.actorId') IS NULL OR json_extract(s.body,'$.actorId')=json_extract(permitted.value,'$.actorId')) AND "+account+" IS json_extract(permitted.value,'$.accountKey')":scope
 const clauses=[access,newest,"(json_extract(s.body,'$.routed')=1 OR json_extract(s.body,'$.retracted')=1)"],values=[scopes?JSON.stringify(scopes):scopeId]
 if(author){clauses.push("(lower(coalesce(json_extract(s.body,'$.senderName'),''))=lower(?) OR json_extract(s.body,'$.actorId')=?)");values.push(author,author)}
 for(const [key,op] of [[after,'>='],[before,'<']])if(key!==undefined){
  if(!Number.isFinite(Date.parse(key)))fail()
  clauses.push(`julianday(json_extract(s.body,'$.timestamp'))${op}julianday(?)`);values.push(new Date(key).toISOString())
 }
 if(after&&before&&Date.parse(after)>=Date.parse(before))fail()
 if(cursor!==undefined){clauses.push('s.rowid<?');values.push(cursor)}
 if(excludeSourceIds.length){clauses.push('s.id NOT IN (SELECT value FROM json_each(?))');values.push(JSON.stringify(excludeSourceIds))}
 const select=(where,fields='s.rowid,s.body')=>`SELECT ${fields} FROM ${from} WHERE ${where.join(' AND ')}`
 // First scope by authenticated account; protected bodies are never tested
 // against the keyword, including withdrawn/held rows.
 const restricted=!scopes&&!!db.prepare(select([...clauses,account+" IS NOT ?"],'1')+' LIMIT 1').get(...values,accountKey)
 if(!scopes){clauses.push(account+" IS ?");values.push(accountKey)}
 if(actorId!==undefined&&!includeReceipts){clauses.push("json_extract(s.body,'$.actorId')=?");values.push(actorId)}
 if(keyword){
  const canSearchLinkedTask=scopes||actorId===undefined?'1':"json_extract(s.body,'$.actorId')=?"
  const linkedTitle=`EXISTS (SELECT 1 FROM dynamic_source_links l JOIN dynamic_tasks t ON t.id=json_extract(l.body,'$.taskId')
   WHERE json_extract(l.body,'$.conversationId')=json_extract(s.body,'$.groupId')
    AND json_extract(l.body,'$.sourceId')=s.id AND json_extract(l.body,'$.messageVersion')=json_extract(s.body,'$.version')
    AND coalesce(json_extract(t.body,'$.metadata.authorizationSourceId'),json_extract(t.body,'$.sourceRefs[0]'))=s.id
    AND json_extract(t.body,'$.archivedAt') IS NULL
    AND coalesce(json_extract(t.body,'$.archiveRestoreHold'),0)=0 AND coalesce(json_extract(t.body,'$.archiveRestore.reviewRequired'),0)=0
    AND instr(lower(coalesce(json_extract(t.body,'$.title'),'')),lower(?))>0)`
  clauses.push(`CASE WHEN json_extract(s.body,'$.retracted')=1 OR json_extract(s.body,'$.authorizationRevoked')=1
   OR json_extract(s.body,'$.triageHold')=1 OR json_extract(s.body,'$.archiveRestoreHold')=1 THEN 0
   ELSE instr(lower(coalesce(json_extract(s.body,'$.text'),'')),lower(?))>0 OR (${canSearchLinkedTask} AND ${linkedTitle}) END`)
  values.push(keyword,...(scopes||actorId===undefined?[]:[actorId]),keyword)
 }
 const raw=db.prepare(select(clauses)+' ORDER BY s.rowid DESC LIMIT ?').all(...values,limit+1),page=raw.slice(0,limit)
 return {rows:page.map(({body})=>{const row=JSON.parse(body)
  if(!canReadBody(row)||row.retracted||row.authorizationRevoked||row.triageHold||row.archiveRestoreHold)return receiptRow(row)
  return {...row,bodyAvailable:true,taskIds:tasks(row)}
 }),restricted,nextCursor:raw.length>limit?page.at(-1).rowid:null}
}
