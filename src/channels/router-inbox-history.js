import {normalizeDeliveryDestination} from './router-task-context.js'

const accountMatches=(fact,transport,account)=>transport?.outboundAccountKey
 ?!!account&&fact.inboxAccountKey===account:!fact.inboxAccountKey
const matches=(actual,input)=>!!actual&&normalizeDeliveryDestination(actual)===normalizeDeliveryDestination(input)

function inboxAuthority(channels,scopeId,conversationId,requester){
 const target=channels.groupContext(conversationId),origin=channels.groupContext(scopeId)
 const originTransport=channels.transports.get(origin?.channelId),targetTransport=channels.transports.get(target?.channelId)
 const originAccount=originTransport?.outboundAccountKey?.(),targetAccount=targetTransport?.outboundAccountKey?.()
 const sameAccount=scopeId===conversationId||!!originAccount&&originAccount===targetAccount
 const ready=()=>{
  if(!sameAccount||!origin||!target||!originTransport||!targetTransport||channels.transports.get(origin.channelId)!==originTransport
    ||channels.transports.get(target.channelId)!==targetTransport
    ||originTransport.outboundAccountKey&&(!originAccount||originTransport.outboundAccountKey()!==originAccount)
    ||targetTransport.outboundAccountKey&&(!targetAccount||targetTransport.outboundAccountKey()!==targetAccount))return false
  const fact=channels.groupContext(conversationId)?.messageFacts?.[requester.messageId]
  if(!fact||fact.retracted||fact.actorId!==requester.actorId||fact.version!==requester.version||!accountMatches(fact,targetTransport,targetAccount))return false
  try{channels.assertGroupTarget(scopeId);channels.assertGroupTarget(conversationId);return true}catch{return false}
 }
 // Separate proof of receipt from permission to project the original body.
 // A verified private peer can read their own messages; other same-account
 // audiences can get a receipt without the body or linked task details.
 const peer=target?.type==='chat'&&channels.privateScopeActor(target,conversationId)===requester.actorId
   ?target.participants?.[requester.actorId]:undefined
 const authorActor=origin&&peer&&sameAccount?channels.identity({type:origin.type,channelId:origin.channelId,
  conversationId:origin.conversationId,senderId:peer,messageId:'inbox-identity',text:'identify'}).principal:null
 return {scopeId,accountKey:originAccount??null,actorId:scopeId===conversationId?undefined:authorActor??null,ready,proof:(row,allowRetracted=false)=>{
  const fact=channels.groupContext(scopeId)?.messageFacts?.[row.messageId]
  return fact&&accountMatches(fact,originTransport,originAccount)&&fact.actorId===row.actorId&&fact.version===row.version&&(allowRetracted||!fact.retracted)
 }}
}

export async function readRouterInbox({channels,query,conversationId,requester,args,excludeSourceIds=[]}){
 const {conversation,channel,author,after,before,keyword,cursor,progressCursor,limit,sourceId,messageVersion,textOffset=0}=args
 const authorities=new Map()
 const options=[]
 for(const scopeId of channels.contexts.keys()){
  const authority=inboxAuthority(channels,scopeId,conversationId,requester)
  if(!authority.ready())continue
  const row=channels.routerOrigin(scopeId)
  if((conversation&&!matches(row.conversationName,conversation)&&row.scopeId!==conversation&&row.conversationId!==conversation)
    ||(channel&&row.channelId!==channel&&!matches(row.channelName,channel)))continue
  authorities.set(scopeId,authority);options.push(row)
 }
 if(conversation&&options.length!==1)return {status:options.length?'ambiguous-conversation':'conversation-not-found',
   ...options.length?{conversations:options.slice(0,10).map(conversationView)}:{}}
 const specific=conversation&&authorities.values().next().value
 const unavailableResult=()=>sourceId?{status:'unavailable'}:{status:'unavailable',sources:[],nextCursor:null,backgroundOnly:true}
 if(specific&&!specific.ready())return unavailableResult()
 const scopes=!specific?[...authorities.values()].filter(item=>item.actorId!==null&&item.ready()).map(({scopeId,actorId,accountKey})=>({scopeId,actorId:actorId??null,accountKey})):undefined
 if(!specific&&!scopes.length)return unavailableResult()
 const {scopeId,actorId,accountKey}=specific||{}
 const result=await query('router.inbox-history',{...specific?{scopeId,actorId,accountKey,requestConversationId:conversationId,includeReceipts:!keyword}:{scopes},...author?{author}:{},...after?{after}:{},
  ...before?{before}:{},...keyword?{keyword}:{},...cursor?{cursor}:{},...limit?{limit}:{},...sourceId?{sourceId,messageVersion,progressCursor}:{excludeSourceIds}})
 if(specific&&!specific.ready())return unavailableResult()
 if(sourceId){
  if(result.status==='retracted'&&!specific.proof(result.identity,true)||result.status==='found'&&!specific.proof(result.source))return unavailableResult()
  if(result.status==='retracted')return {status:'retracted'}
  if(result.status!=='found')return result
  if(!result.bodyAvailable&&textOffset)return unavailableResult()
  return {status:'found',source:result.bodyAvailable?visibleSource(result.source,result.taskIds,4000,textOffset):receiptSource(result.source),...result.shareableProgress?.length?{shareableProgress:result.shareableProgress}:{},...result.nextProgressCursor?{nextProgressCursor:result.nextProgressCursor}:{},backgroundOnly:true}
 }
 const {rows,nextCursor,restricted}=result
 const sources=[]
 let withdrawn=0,unavailable=false
 for(const row of rows){
  const authority=authorities.get(row.groupId)
  if(!authority?.ready()){unavailable=true;continue}
  if(row.retracted&&authority.proof(row,true)){withdrawn++;continue}
  if(!authority.proof(row)||row.authorizationRevoked||row.triageHold||row.archiveRestoreHold){unavailable=true;continue}
  sources.push({...row.bodyAvailable?visibleSource(row,row.taskIds,500):receiptSource(row),...!specific?{conversation:conversationView(channels.routerOrigin(row.groupId))}:{}})
 }
 return {status:sources.length?'found':restricted||unavailable?'unavailable':withdrawn?'retracted':nextCursor!==null?'more':'not-found',
  sources,nextCursor,...keyword?{readableOnly:true}:{},...restricted||unavailable?{unavailable:true}:{},...withdrawn?{withdrawn}:{},backgroundOnly:true}
}

function conversationView({scopeId,channelName,conversationName}){
 return {scopeId,channelName,...conversationName?{conversationName}:{}}
}

function receiptSource({sourceId,version,senderName,timestamp}){
 return {sourceId,messageVersion:version,senderName:senderName??'',timestamp,bodyAvailable:false}
}

function visibleSource(row,taskIds,length,offset=0){
 let end=Math.min(offset+length,row.text.length)
 if(end>offset&&end<row.text.length&&/[\uD800-\uDBFF]/u.test(row.text[end-1]))end--
 const nextTextOffset=end<row.text.length?end:null
 return {sourceId:row.sourceId,messageVersion:row.version,messageId:row.messageId,actorId:row.actorId,senderName:row.senderName??'',
  timestamp:row.timestamp,text:row.text.slice(offset,end),truncated:nextTextOffset!==null,nextTextOffset,hasAttachments:!!row.resources?.length,taskIds}
}
