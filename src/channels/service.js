import {Service} from '@deepseek-ai/cordis'
import {z} from 'zod'
import {join} from 'node:path'
import {hash} from '../memory/format.js'
import {normalizeDeliveryDestination} from './router-task-context.js'
import {notificationAudience} from '../../packages/dingtalk-core/group-notification.js'
import {isDeepStrictEqual} from 'node:util'
import {failure,privateDirectory,readRegular,atomicWrite,withLock} from '../runtime/files.js'
const envelopeSchema=z.object({type:z.enum(['chat','chat-room']),channelId:z.string().min(1).max(128),conversationId:z.string().min(1).max(256),senderId:z.string().min(1).max(256),senderName:z.string().trim().min(1).max(256).optional(),conversationName:z.string().trim().min(1).max(256).optional(),messageId:z.string().min(1).max(256),messageVersion:z.number().int().positive().optional(),text:z.string().min(1).max(32000),sentAt:z.string().optional(),mentionedAgent:z.boolean().optional(),mentions:z.array(z.string().min(1).max(256)).max(256).optional(),platformFlags:z.record(z.string(),z.union([z.string(),z.boolean(),z.number()])).optional(),resourceRefs:z.array(z.record(z.string(),z.unknown())).max(32).optional(),quotedMessage:z.object({messageId:z.string(),senderId:z.string().optional(),text:z.string().optional()}).strict().optional()}).strict()
const channelActor=(channelId,senderId)=>'channel-actor-'+hash(JSON.stringify([channelId,senderId]))
const conversationKey=({type,channelId,conversationId},peer)=>hash(JSON.stringify([type,channelId,conversationId,...type==='chat'?[peer]:[]]))
/** 仅解析可信插件配置；职责不来自入站消息。 */
export function channelGroupResponsibilities(groups=[],responsibility){
  if(!Array.isArray(groups)||responsibility!==undefined&&typeof responsibility!=='string')throw failure('CHANNEL_GROUP_CONFIGURATION_INVALID')
  const responsibilities=new Map()
  for(const group of groups){
    const object=group!==null&&typeof group==='object'&&!Array.isArray(group),groupId=typeof group==='string'?group:object?group.groupId:undefined
    if(typeof groupId!=='string'||!groupId.trim()||responsibilities.has(groupId)||object&&group.responsibility!==undefined&&typeof group.responsibility!=='string')throw failure('CHANNEL_GROUP_CONFIGURATION_INVALID')
    responsibilities.set(groupId,object&&group.responsibility!==undefined?group.responsibility:responsibility)
  }
  return responsibilities
}
/** Trusted adapter ingress, not an unauthenticated network endpoint. */
export default class Channels extends Service {
  static inject=['agents','sessionPersistence','agentPresets','agentDefaultModel','memory','runtimePaths']
  constructor(ctx){super(ctx,'channels');this.host=ctx;this.tails=new Map();this.handles=new Map();this.closed=false;this.contexts=new Map();this.targetHolds=new Map();this.activeTargets=new Map();this.targetInputs=new Set();this.transports=new Map();this.progressReaders=new Map();this.plugins=new Map();this.observers=new Map();this.ready=this.loadContexts();ctx.effect(()=>async()=>{this.closed=true;const pending=await Promise.allSettled([...this.tails.values()]);const disposed=await Promise.allSettled([...this.handles.values()].map(handle=>handle.dispose()));const errors=[...pending,...disposed].filter(result=>result.status==='rejected').map(result=>result.reason);if(errors.length)throw new AggregateError(errors,'Channel drain failed')},'channel drain')}
  async [Service.init](){await this.ready}
  async loadContexts(){for(const [key,value]of Object.entries(JSON.parse(await readRegular(join(this.host.runtimePaths.state,'channels','contexts.json'))??'{}')))this.contexts.set(key,value)}
  groupContext(id){const context=this.contexts.get(id);if(!context)return;const plugin=this.plugins.get(context.channelId),conversationName=plugin?.conversationDisplayName?.(context);return {...context,...conversationName?{conversationName}:{}}}
  routerOrigin(id){
    const context=this.groupContext(id)
    if(!context)return {scopeId:id}
    const name=this.plugins.get(context.channelId)?.channelDisplayName
    return {scopeId:id,channelId:context.channelId,channelName:typeof name==='string'&&name.trim()?name.trim().slice(0,256):context.channelId,
      conversationId:context.conversationId,conversationType:context.type,...context.conversationName?{conversationName:context.conversationName}:{}}
  }
  routerDeliveryTarget(id,{allowDisconnected=false}={}){
    const context=this.groupContext(id)
    if(!context||!allowDisconnected&&!this.transports.has(context.channelId))return
    try{this.assertGroupTarget(id)}catch{return}
    const actorId=context.type==='chat'?this.privateScopeActor(context,id):undefined
    if(context.type==='chat'&&!actorId)return
    const {channelId,conversationId,type}=context
    return {scheduleDestination:{channelId,conversationId,type},...actorId?{actorId}:{}}
  }
  outboundTargetKey({channelId,type,conversationId,accountKey=this.transports.get(channelId)?.outboundAccountKey?.()}){
    if(typeof accountKey==='string'&&accountKey)return hash(JSON.stringify([accountKey,type,conversationId]))
  }
  // Only trusted, locally installed modules can be loaded by the reader process.
  registerExternalProgressReader(id,reader){
    if(!/^[a-z][a-z0-9-]{0,63}$/.test(id)||id==='channel-message'||this.progressReaders.has(id)
      ||typeof reader?.module!=='string'||!URL.canParse(reader.module)||new URL(reader.module).protocol!=='file:'
      ||reader.concurrency!==undefined&&(!Number.isSafeInteger(reader.concurrency)||reader.concurrency<1))
      throw failure('CHANNEL_PROGRESS_READER_INVALID')
    const {module,concurrency,target}=reader
    const entry=Object.freeze({module,concurrency,target,options:reader.options===undefined?undefined:JSON.parse(JSON.stringify(reader.options))})
    this.progressReaders.set(id,entry)
    return ()=>{if(this.progressReaders.get(id)===entry)this.progressReaders.delete(id)}
  }
  externalProgressReader(id,scope){
    if(id!=='channel-message')return this.progressReaders.get(id)
    const channel=this.groupContext(scope)
    if(!channel)return
    try{this.assertGroupTarget(scope);this.assertLifecycle(channel.channelId,{read:true})}catch{return}
    return this.transports.get(channel.channelId)?.progressMessageReader?.(channel)
  }
  externalProgressReaders(scope){
    return [...this.externalProgressReader('channel-message',scope)?[{id:'channel-message',target:'当前会话中的精确消息 ID'}]:[],
      ...[...this.progressReaders].map(([id,reader])=>({id,target:typeof reader.target==='string'?reader.target.slice(0,200):'适配器的精确对象标识'}))]
  }
  async readChannelProgress(scope,reader,read){
    const channel=this.groupContext(scope)
    if(!channel||this.externalProgressReader('channel-message',scope)!==reader)throw failure('CHANNEL_RESOURCE_READER_UNAVAILABLE')
    const {channelId,conversationId,type}=channel
    return this.trackChannelCall(channelId,()=>{
      if(this.externalProgressReader('channel-message',scope)!==reader)throw failure('CHANNEL_RESOURCE_READER_UNAVAILABLE')
      return read({channelId,conversationId,type})
    })
  }
  async searchRouterRecipients(scopeId,args,signal){
     const context=this.groupContext(scopeId),id=context?.channelId,transport=this.transports.get(id)
     if(!transport?.searchRecipients)return {status:'unsupported'}
     this.assertGroupTarget(scopeId);this.assertLifecycle(id,{read:true});signal?.throwIfAborted()
     const candidates=await this.trackChannelCall(id,()=>transport.searchRecipients(args))
     signal?.throwIfAborted();return {status:'ok',candidates}
   }
   async resolveRouterRecipient(scopeId,args,signal){
    const id=this.groupContext(scopeId)?.channelId,transport=this.transports.get(id)
    if(!transport?.resolveRecipient)return
    this.assertGroupTarget(scopeId);this.assertLifecycle(id,{read:true});signal.throwIfAborted()
    const recipient=await this.trackChannelCall(id,()=>transport.resolveRecipient(args))
    signal.throwIfAborted();return {channelId:id,...recipient}
  }
  routerDeliveryTargets(){
    return [...this.contexts.keys()].filter(id=>this.routerDeliveryTarget(id)).map(id=>this.routerOrigin(id))
  }
  resolveRouterDestination(name,{allowDisconnected=false}={}){
    const match=normalizeDeliveryDestination(name)
    if(!match)return {status:'destination-unavailable'}
    // Resolve before checking connectivity: a disabled or paused namesake must
    // not silently turn another group into an unambiguous destination.
    const targets=[...this.contexts.keys()].map(id=>this.routerOrigin(id))
    const scopes=targets.filter(item=>normalizeDeliveryDestination(item.conversationName)===match
      ||(item.conversationId===name||item.scopeId===name))
    if(scopes.length!==1)return {status:scopes.length?'ambiguous':'destination-unavailable'}
    const candidate=scopes[0]
    return this.routerDeliveryTarget(candidate.scopeId,{allowDisconnected})?{scopeId:candidate.scopeId}:{status:'destination-unavailable'}
  }
  routerTargetAudience(id,{recipientActorIds=[],recipientNames=[],replyToMessageId,atAll}={}){
    const context=this.groupContext(id)
    if(!context||!Array.isArray(recipientActorIds)||!Array.isArray(recipientNames)
      ||recipientActorIds.some(actor=>!Object.hasOwn(context.participants??{},actor))
      ||context.type==='chat'&&(recipientActorIds.length||recipientNames.length||atAll)
      ||atAll&&(recipientActorIds.length||recipientNames.length||replyToMessageId))throw failure('CHANNEL_TARGET_AUDIENCE_INVALID')
    const namedActors=recipientNames.map(name=>{
      const match=normalizeDeliveryDestination(name)
      const actors=Object.entries(context.participantNames??{}).filter(([actor,display])=>
        match&&normalizeDeliveryDestination(display)===match&&Object.hasOwn(context.participants??{},actor)).map(([actor])=>actor)
      if(actors.length!==1)throw failure(actors.length?'CHANNEL_TARGET_RECIPIENT_AMBIGUOUS':'CHANNEL_TARGET_RECIPIENT_UNAVAILABLE')
      return actors[0]
    })
    recipientActorIds=[...new Set([...recipientActorIds,...namedActors])]
    if(recipientActorIds.length>30)throw failure('CHANNEL_TARGET_AUDIENCE_INVALID')
    if(replyToMessageId===undefined)return {recipientActorIds,...atAll?{atAll:true}:{}}
    const fact=Object.hasOwn(context.messageFacts??{},replyToMessageId)?context.messageFacts[replyToMessageId]:null
    if(!this.transports.get(context.channelId)?.capabilities?.quotedReplies?.includes(context.type)
      ||!fact||fact.retracted||!Object.hasOwn(context.participants??{},fact.actorId))throw failure('CHANNEL_TARGET_QUOTE_INVALID')
    return {recipientActorIds,replyToMessageId,replyToActorId:fact.actorId,crossChannelQuoteVersion:fact.version}
  }
  responsibility(){return undefined}
  replySurface(id){return this.transports.get(this.contexts.get(id)?.channelId)?.capabilities?.replySurface}
  boundPrivatePeer(input){return input.type==='chat'?this.transports.get(input.channelId)?.privatePeer?.(input):undefined}
  privateScopeActor(context,id){
    const participants=context.participants??{}
    const matches=(actorId,senderId)=>typeof senderId==='string'&&senderId.length>0
      &&actorId===channelActor(context.channelId,senderId)&&id==='conversation-'+conversationKey(context,senderId)
    // 早期上下文未保存记忆绑定；只认能还原原会话身份的参与者。
    if(context.memoryBinding===undefined)return Object.entries(participants).find(([actorId,senderId])=>matches(actorId,senderId))?.[0]
    const actorId=context.memoryBinding?.actorId
    return Object.hasOwn(participants,actorId)&&matches(actorId,participants[actorId])?actorId:undefined
  }
  privateFileRecipient(source){
    if(source.channel!=='im')return
    const context=this.contexts.get(source.groupId),fact=context?.messageFacts?.[source.messageId]
    if(context?.type!=='chat'||!fact||fact.actorId!==source.actorId||fact.version!==source.version||fact.retracted)return
    const senderId=context.participants?.[source.actorId]
    if(!senderId||channelActor(context.channelId,senderId)!==source.actorId)return
    const input={...context,senderId},peer=this.boundPrivatePeer(input)
    if(!peer)return
    this.assertInputTarget(input)
    const actorId=this.privateScopeActor(context,source.groupId)
    if(actorId===channelActor(context.channelId,peer))return actorId
  }
  targetMatches(context,target){
    if(context.type!==target.type||context.conversationId!==target.conversationId)return false
    if(target.type!=='chat')return true
    if(typeof target.peerId!=='string'||!target.peerId)return false
    const peer=this.boundPrivatePeer(context)??context.participants?.[context.memoryBinding?.actorId]??context.senderId
    return peer===undefined?Object.values(context.participants??{}).includes(target.peerId):peer===target.peerId
  }
  assertInputTarget(input){
    this.assertLifecycle(input.channelId)
    const hold=this.targetHolds.get(input.channelId),active=this.activeTargets.get(input.channelId)
    if(hold&&(hold.includeAllScopes||!this.targetMatches(input,hold.target))||active&&!this.targetMatches(input,active))throw failure('DINGTALK_CHANNEL_SWITCH_BLOCKED')
  }
  assertGroupTarget(groupId){const context=this.contexts.get(groupId);if(context)this.assertInputTarget(context)}
  withInputTarget(input,work){
    this.assertInputTarget(input)
    const flight={...input};this.targetInputs.add(flight)
    return Promise.resolve().then(()=>{this.assertInputTarget(input);return work()}).finally(()=>this.targetInputs.delete(flight))
  }
  holdChannelTarget(channelId,target,{includeAllScopes=false}={}){
    if(this.targetHolds.has(channelId))throw failure('DINGTALK_CHANNEL_SWITCH_BLOCKED')
    const hold={target,includeAllScopes};this.targetHolds.set(channelId,hold)
    const groups=[...this.contexts].filter(([,context])=>context.channelId===channelId&&(includeAllScopes||!this.targetMatches(context,target))).map(([id])=>id)
    return {groups,hasInflight:()=>[...this.targetInputs].some(input=>input.channelId===channelId&&(includeAllScopes||!this.targetMatches(input,target))),
      activate:()=>{if(this.targetHolds.get(channelId)!==hold)throw failure('DINGTALK_CHANNEL_SWITCH_BLOCKED');this.activeTargets.set(channelId,target)},
      release:()=>{if(this.targetHolds.get(channelId)===hold)this.targetHolds.delete(channelId)}}
  }
  registerConversation(input){const identity=this.identity(input);return this.withInputTarget(identity.envelope,async()=>{await this.ready;this.assertInputTarget(input);const e=identity.envelope,path=join(this.host.runtimePaths.state,'channels','contexts.json');await withLock(path+'.lock',async()=>{this.assertInputTarget(input);const saved=JSON.parse(await readRegular(path)??'{}'),prior=saved[identity.sessionId],payloadHash=hash(JSON.stringify([identity.principal,e.text,e.resourceRefs??[],e.quotedMessage??null,e.mentionedAgent??null,e.mentions??[],e.platformFlags??{}])),priorMessage=prior?.messageFacts?.[e.messageId];const version=e.messageVersion??1;if(priorMessage&&(priorMessage.version??1)>version)throw failure('CHANNEL_MESSAGE_VERSION_STALE');if(priorMessage&&(priorMessage.version??1)===version&&priorMessage.payloadHash!==payloadHash)throw failure('CHANNEL_MESSAGE_ID_CONFLICT');const inboxAccountKey=this.transports.get(e.channelId)?.outboundAccountKey?.();const fact=priorMessage&&(priorMessage.version??1)===version?{...priorMessage,...inboxAccountKey&&!priorMessage.inboxAccountKey?{inboxAccountKey}:{}}:{...inboxAccountKey?{inboxAccountKey}:{},payloadHash,version,actorId:identity.principal,occurredAt:e.sentAt??new Date().toISOString(),...e.senderName?{senderName:e.senderName}:{},...e.platformFlags?.automated===true?{automated:true}:{},...e.platformFlags?.retracted===true?{retracted:true,retraction:e.platformFlags}:{}};saved[identity.sessionId]={type:e.type,channelId:e.channelId,conversationId:e.conversationId,...(e.conversationName??prior?.conversationName)?{conversationName:e.conversationName??prior.conversationName}:{},participantNames:{...prior?.participantNames,...e.senderName?{[identity.principal]:e.senderName}:{}},updatedAt:fact.occurredAt>=(prior?.updatedAt??'')?fact.occurredAt:prior.updatedAt,memoryBinding:identity.binding,...identity.binding.groupId?{memoryGroupId:identity.binding.groupId}:{},messageFacts:{...prior?.messageFacts,[e.messageId]:fact},participants:{...prior?.participants,...identity.boundParticipants,[identity.principal]:e.senderId}};await atomicWrite(path,JSON.stringify(saved,null,2)+'\n');this.contexts.set(identity.sessionId,saved[identity.sessionId])});return identity})}
  attachIngress(handler){this.ingress=handler;return ()=>{if(this.ingress===handler)this.ingress=undefined}}
  assertLifecycle(channelId,{read=false}={}){const hold=this.lifecycleHolds?.get(channelId);if(hold&&(!read||hold.sealReads))throw Object.assign(failure('CHANNEL_RECONFIGURING'),{knownNotSent:true})}
  trackChannelCall(channelId,work){
    this.channelCalls??=new Map()
    let calls=this.channelCalls.get(channelId)
    if(!calls)this.channelCalls.set(channelId,calls=new Set())
    const call=Promise.resolve().then(work);calls.add(call)
    call.finally(()=>{calls.delete(call);if(!calls.size&&this.channelCalls.get(channelId)===calls)this.channelCalls.delete(channelId)}).catch(()=>{})
    return call
  }
  holdLifecycle(channelId){
    this.lifecycleHolds??=new Map()
    if(this.lifecycleHolds.has(channelId))throw failure('CHANNEL_RECONFIGURING')
    const token={};this.lifecycleHolds.set(channelId,token)
    return {
      sealReads:()=>{if(this.lifecycleHolds.get(channelId)===token)token.sealReads=true},
      drain:async()=>{
        const errors=[]
        while(this.channelCalls?.get(channelId)?.size){
          const results=await Promise.allSettled([...this.channelCalls.get(channelId)])
          errors.push(...results.filter(result=>result.status==='rejected').map(result=>result.reason))
        }
        if(errors.length)throw new AggregateError(errors,'Channel transport drain failed')
      },
      release:()=>{if(this.lifecycleHolds.get(channelId)===token)this.lifecycleHolds.delete(channelId)},
    }
  }
  observerDrain(channelId){return Promise.all([...(this.observerHubs??[])].map(hub=>hub.drain(channelId)))}
  registerOperationObserver(id,factory){
    if(this.observers.has(id))throw failure('CHANNEL_OBSERVER_EXISTS')
    this.observers.set(id,factory)
    for(const hub of this.observerHubs??[])hub.add(id,factory)
    let removal
    return ()=>{
      if(removal)return removal
      if(this.observers.get(id)===factory)this.observers.delete(id)
      removal=Promise.all([...(this.observerHubs??[])].map(hub=>hub.remove(id,factory)))
      removal.catch(()=>{})
      return removal
    }
  }
  operationCommands(name,args){return [...this.observers.values()].flatMap(factory=>factory.commands?.(name,args)??[])}
  operationObservation(event,commands){return Object.assign({},...[...this.observers.values()].map(factory=>factory.observation?.(event,commands)??{}))}
  createOperationObserver(options){
    // Keep operation ownership pinned to its original observer generation. A
    // replacement must never interpret the old generation's uncertain effects.
    const active=new Map(),entries=new Set(),operations=new Map()
    let closed=false,closing
    const handled=promise=>{promise.catch(()=>{});return promise}
    const invoke=(entry,method,args)=>{
      if(entry.disposed||entry.stopping)return Promise.resolve()
      const call=handled(entry.ready.then(()=>entry.observer[method]?.(...args)))
      entry.calls.add(call)
      call.finally(()=>entry.calls.delete(call)).catch(()=>{})
      return call
    }
    const finishEntry=entry=>entry.closing??=handled((async()=>{
      entry.stopping=true
      const results=await Promise.allSettled([entry.ready,...entry.calls])
      try{await entry.observer?.close?.()}catch(error){results.push({status:'rejected',reason:error})}
      entry.disposed=true
      const errors=results.filter(result=>result.status==='rejected').map(result=>result.reason)
      if(errors.length)throw new AggregateError([...new Set(errors)],'Channel observer drain failed')
      entries.delete(entry)
    })())
    const hub={
      add(id,factory){
        if(closed)return
        const entry={id,factory,calls:new Set(),leases:new Set(),disposed:false}
        entries.add(entry);active.set(id,entry)
        entry.ready=handled(Promise.resolve().then(()=>{entry.observer=factory.createObserver(options);return entry.observer.recover?.()}))
      },
      drain(id){return Promise.all([...entries].filter(entry=>entry.id===id).map(entry=>entry.removing??entry.closing??Promise.all([entry.ready,...entry.calls])))},
      remove(id,factory){
        const entry=active.get(id)
        if(!entry||entry.factory!==factory)return Promise.resolve()
        active.delete(id)
        // Existing operation finish calls still reach the retired entry.
        return entry.removing=handled((async()=>{await Promise.all([...entry.leases].map(lease=>lease.promise));return finishEntry(entry)})())
      },
    }
    this.observerHubs??=new Set();this.observerHubs.add(hub)
    for(const [id,factory]of this.observers)hub.add(id,factory)
    const invokeAll=(method,args,selected=[...active.values()])=>handled(Promise.all(selected.map(entry=>invoke(entry,method,args))))
    return {
      recover:()=>handled(Promise.all([...active.values()].map(entry=>entry.ready))),
      beforeIngress:(id,ingress)=>invokeAll('beforeIngress',ingress?[id,ingress]:[id]),
      notificationChanged:notification=>invokeAll('notificationChanged',[notification]),
      start:(id,...args)=>{
        if(closed)return Promise.resolve()
        if(operations.has(id))return Promise.resolve()
        const owners=[...active.values()],lease=Promise.withResolvers()
        for(const entry of owners)entry.leases.add(lease)
        operations.set(id,{owners,lease})
        return invokeAll('start',[id,...args],owners)
      },
      // No owner means finished, recovered, or never admitted here. Never
      // reinterpret such a result using a replacement observer generation.
      // Durable startup evidence is handled by each observer's recover method.
      observe:(operation,...args)=>invokeAll('observe',[operation,...args],operations.get(operation?.id??operation?.operationId)?.owners??[]),
      finish:(id,...args)=>{
        const owned=operations.get(id)
        if(!owned)return Promise.resolve()
        if(owned.finishing)return owned.finishing
        const call=owned.finishing=invokeAll('finish',[id,...args],owned.owners)
        call.finally(()=>{for(const entry of owned.owners)entry.leases.delete(owned.lease);owned.lease.resolve();if(operations.get(id)===owned)operations.delete(id)}).catch(()=>{})
        return call
      },
      close:()=>closing??=handled((async()=>{
        closed=true;active.clear();this.observerHubs.delete(hub)
        const results=await Promise.allSettled([...entries].map(finishEntry))
        for(const owned of operations.values())owned.lease.resolve()
        const errors=results.filter(result=>result.status==='rejected').map(result=>result.reason)
        if(errors.length)throw new AggregateError(errors,'Channel observers close failed')
      })()),
    }
  }
  registerOperatorNotifications(id,notifications){if(this.operatorNotifications)throw failure('CHANNEL_OPERATOR_TRANSPORT_EXISTS');this.operatorNotifications=notifications;return ()=>{if(this.operatorNotifications===notifications)this.operatorNotifications=undefined}}
  registerPlugin(channelId,plugin){if(this.plugins.has(channelId))throw failure('CHANNEL_PLUGIN_EXISTS');this.plugins.set(channelId,plugin);return ()=>this.plugins.delete(channelId)}
  registerTransport(channelId,transport){if(!transport||typeof transport.send!=='function'||typeof transport.readback!=='function'||this.transports.has(channelId))throw failure('CHANNEL_TRANSPORT_INVALID');this.transports.set(channelId,transport);return ()=>this.transports.delete(channelId)}
  deliveryEnvelope(notification){
    const payload=notification.payload??notification,context=this.groupContext(payload.conversationId)
    if(notification.kind==='cross-channel-reply'&&payload.directRecipient){
      const d=payload.channelDestination
      return {type:d.type,channelId:d.channelId,conversationId:d.conversationId,text:payload.text,recipientIds:[],directRecipient:payload.directRecipient}
    }
    if(!context)return undefined
    if(['schedule-reply','cross-channel-reply'].includes(notification.kind)){
      const d=payload.scheduleDestination??payload.channelDestination
      if(!d||context.channelId!==d.channelId||context.conversationId!==d.conversationId||context.type!==d.type
        ||context.type==='chat'&&this.privateScopeActor(context,payload.conversationId)!==payload.actorId)return undefined
    }
    if(notification.kind==='cross-channel-reply'&&payload.replyToMessageId&&!['starting','unknown'].includes(notification.state)){
      const fact=Object.hasOwn(context.messageFacts??{},payload.replyToMessageId)?context.messageFacts[payload.replyToMessageId]:null
      if(!fact||fact.retracted||fact.actorId!==payload.replyToActorId||fact.version!==payload.crossChannelQuoteVersion)return undefined
    }
    const audience=notificationAudience(payload),recipientActorIds=audience.recipientActorIds??[]
    const unknownRecipient=recipientActorIds.find(id=>context.participants[id]===undefined)
    if(unknownRecipient!==undefined)throw failure('CHANNEL_RECIPIENT_NOT_IN_CONVERSATION')
    const replyToParticipantId=audience.replyToActorId===undefined?undefined:context.participants[audience.replyToActorId]
    if(audience.replyToActorId!==undefined&&replyToParticipantId===undefined)throw failure('CHANNEL_REPLY_ACTOR_NOT_IN_CONVERSATION')
    // Host 冻结来源只用于单聊对端归属，不补引用或提及。
    const actorId=payload.actorId===undefined&&context.type==='chat'?payload.sourceRef?.actorId:payload.actorId
    const senderId=actorId===undefined?undefined:context.participants[actorId]
    if(actorId!==undefined&&senderId===undefined)throw failure('CHANNEL_ACTOR_NOT_IN_CONVERSATION')
    return {type:context.type,channelId:context.channelId,conversationId:context.conversationId,deliveryKey:notification.id,text:payload.text,replyToMessageId:audience.replyToMessageId??payload.sourceMessageId,senderId,recipientIds:context.type==='chat'?[]:recipientActorIds.map(id=>context.participants[id]),...replyToParticipantId!==undefined?{replyToParticipantId}:{},...(audience.atAll?{atAll:true}:{})}
  }
  async readResource(method,groupId,messageId,resource,{signal,saveFile}={}){
    signal?.throwIfAborted()
    const context=this.groupContext(groupId),transport=context&&this.transports.get(context.channelId)
    if(!transport||typeof transport[method]!=='function')throw failure('CHANNEL_RESOURCE_READER_UNAVAILABLE')
    if(method==='readMentioned'&&typeof messageId==='object'){resource={occurredAt:messageId.occurredAt};messageId=messageId.messageId}
    this.assertLifecycle(context.channelId,{read:true})
    const value=await this.trackChannelCall(context.channelId,()=>{this.assertLifecycle(context.channelId,{read:true});return transport[method]({type:context.type,channelId:context.channelId,conversationId:context.conversationId,messageId,resource,...signal?{signal}:{},...method==='readResource'&&saveFile?{saveFile}:{}})})
    if(method!=='readMessage')return value
    const remoteConversation=value?.conversationId??value?.groupId
    if(value?.messageId!==messageId||remoteConversation&&remoteConversation!==context.conversationId)throw failure('CHANNEL_RESOURCE_SCOPE_MISMATCH')
    const principal=sender=>'channel-actor-'+hash(JSON.stringify([context.channelId,sender]))
    const senderActor=value.actorId??((value.senderId??value.senderOpenDingTalkId)===undefined?undefined:principal(value.senderId??value.senderOpenDingTalkId)),quote=value.quotedMessage
    const quoteActor=quote?.actorId??((quote?.senderId??quote?.senderOpenDingTalkId)===undefined?undefined:principal(quote.senderId??quote.senderOpenDingTalkId))
    const {senderId:_senderId,senderOpenDingTalkId:_senderOpenDingTalkId,actorId:_actorId,conversationId:_conversationId,groupId:_groupId,quotedMessage:_quotedMessage,...rest}=value
    const quoteView=quote?(({senderId:_quoteSenderId,senderOpenDingTalkId:_quoteSenderOpenDingTalkId,actorId:_quoteActorId,content,text,groupId:_quoteGroupId,conversationId:_quoteConversationId,...quoteRest})=>({...quoteRest,text:text??content??'',conversationId:groupId,...quoteActor!==undefined?{actorId:quoteActor}: {}}))(quote):undefined
    return {...rest,conversationId:groupId,...senderActor!==undefined?{actorId:senderActor}:{},...quoteView?{quotedMessage:quoteView}: {}}
  }

  fileDeliveryUnsupported(conversationId){const context=this.groupContext(conversationId),transport=context&&this.transports.get(context.channelId);return !!transport&&(typeof transport.sendFile!=='function'||!!transport.capabilities?.files&&!transport.capabilities.files.includes(context.type))}
  attachmentSendLimit(conversationId){
    const channelId=this.groupContext(conversationId)?.channelId
    const max=this.transports.get(channelId)?.capabilities?.maxAttachmentSendBytes
    return Number.isSafeInteger(max)&&max>0?max:undefined
  }
  canDeliver(notification){
    const p=notification.payload,context=this.groupContext(p?.conversationId)
    if(p?.directRecipient){
      const id=p.channelDestination.channelId,transport=this.transports.get(id)
      return !this.lifecycleHolds?.has(id)&&!!transport?.resolveRecipient&&(['unknown','starting'].includes(notification.state)||transport.canSend(notification))
    }
    if(!context)return true
    if(this.lifecycleHolds?.has(context.channelId))return false
    const transport=this.transports.get(context.channelId)
    if(!transport||transport.capabilities?.conversationTypes&&!transport.capabilities.conversationTypes.includes(context.type))return false
    if(['unknown','starting'].includes(notification.state))return !p?.artifact||typeof transport.readbackFile==='function'
    const max=this.attachmentSendLimit(p?.conversationId)
    if(p?.artifact&&(this.fileDeliveryUnsupported(p.conversationId)||p.artifact.size>max))return false
    if(notification.state==='failed'&&!notification.attachmentSizeNotice&&p?.artifactFiles?.some(file=>file.artifact.size>max))return false
    return !transport.canSend||transport.canSend(notification)
  }
  async transportCall(method,notification,...args){const envelope=this.deliveryEnvelope(notification),transport=envelope&&this.transports.get(envelope.channelId);if(!transport)throw failure('CHANNEL_TRANSPORT_UNAVAILABLE');if(typeof transport[method]!=='function')throw failure('CHANNEL_CAPABILITY_UNAVAILABLE');if(method==='sendFile'&&args[0]?.size>this.attachmentSendLimit(notification.payload.conversationId))throw failure('CHANNEL_FILE_DELIVERY_TOO_LARGE');this.assertLifecycle(envelope.channelId,{read:!['send','sendFile','correctMessage'].includes(method)});return this.trackChannelCall(envelope.channelId,()=>{this.assertLifecycle(envelope.channelId,{read:!['send','sendFile','correctMessage'].includes(method)});return transport[method](envelope,notification,...args)})}
  identity(input){
    const e=envelopeSchema.parse(input)
    // A trusted adapter can anchor both authors of a direct chat to the existing peer scope.
    const peer=this.boundPrivatePeer(e),principal=channelActor(e.channelId,e.senderId),scopeActor=peer===undefined?principal:channelActor(e.channelId,peer)
    const conversation=conversationKey(e,peer??e.senderId)
    return {envelope:e,sessionId:'conversation-'+conversation,workspace:join(this.host.runtimePaths.workspaces,'conversations',conversation),binding:{actorId:e.type==='chat'?scopeActor:'channel-room-actor-'+hash(JSON.stringify([e.channelId,e.conversationId])),...e.type==='chat-room'?{groupId:'channel-room-'+hash(JSON.stringify([e.channelId,e.conversationId])),groupWrite:true}:{}},principal,...peer===undefined?{}:{boundParticipants:{[scopeActor]:peer}}}
  }
  receive(input,admission){
    if(this.closed)throw failure('CHANNELS_CLOSED')
    this.assertInputTarget(input)
    if(this.ingress)return this.ingress(input,admission)
    const identity=this.identity(input),previous=this.tails.get(identity.sessionId)??Promise.resolve(),work=previous.catch(()=>{}).then(async()=>{await this.registerConversation(identity.envelope);return this.deliver(identity)});this.tails.set(identity.sessionId,work);work.finally(()=>{if(this.tails.get(identity.sessionId)===work)this.tails.delete(identity.sessionId)}).catch(()=>{});return work
  }
  async deliver({envelope,sessionId,workspace,binding,principal}){
    await privateDirectory(join(this.host.runtimePaths.workspaces,'conversations'));await privateDirectory(workspace);await this.host.memory.bindSession(sessionId,binding)
    const senderName=this.contexts.get(sessionId)?.messageFacts?.[envelope.messageId]?.senderName
    const source={...senderName?{senderName}:{},kind:'user',channelType:envelope.type,channelId:envelope.channelId,conversationId:envelope.conversationId,senderId:envelope.senderId,channelMessageId:envelope.messageId,messageVersion:envelope.messageVersion??1,principal,...Object.fromEntries(['mentionedAgent','mentions','platformFlags','quotedMessage','resourceRefs'].filter(key=>envelope[key]!==undefined).map(key=>[key,envelope[key]]))}
    const messageKey=hash(JSON.stringify([envelope.channelId,envelope.conversationId,envelope.messageId,envelope.messageVersion??1]))
    source.channelMessageKey=messageKey
    const packet={id:'channel:'+messageKey,source,content:[{type:'text',text:envelope.text}]}
    let handle=this.handles.get(sessionId)
    if(!handle){
      const authorizeInput=async(candidate,actor)=>{
        try{
          const src=candidate.source,entry={type:src.channelType,channelId:src.channelId,conversationId:src.conversationId,senderId:src.senderId,messageId:src.channelMessageId,messageVersion:src.messageVersion??1,text:candidate.content?.[0]?.text,...Object.fromEntries(['mentionedAgent','mentions','platformFlags','quotedMessage','resourceRefs'].filter(key=>src[key]!==undefined).map(key=>[key,src[key]]))}
          const identity=this.identity(entry),saved=this.contexts.get(identity.sessionId),fact=saved?.messageFacts?.[entry.messageId]
          const payloadHash=hash(JSON.stringify([identity.principal,entry.text,entry.resourceRefs??[],entry.quotedMessage??null,entry.mentionedAgent??null,entry.mentions??[],entry.platformFlags??{}]))
          return actor.id===sessionId&&identity.sessionId===sessionId&&!!fact&&(fact.version??1)===(entry.messageVersion??1)&&fact.payloadHash===payloadHash&&src.kind==='user'&&src.senderName===fact.senderName&&src.principal===identity.principal&&candidate.id==='channel:'+hash(JSON.stringify([entry.channelId,entry.conversationId,entry.messageId,entry.messageVersion??1]))&&isDeepStrictEqual(candidate.content,[{type:'text',text:entry.text}])
        }catch{return false}
      }
      const existing=await this.host.sessionPersistence.stat(sessionId)
      const auditKinds={'channel/delivery':value=>value!==null&&typeof value==='object'&&Object.keys(value).length===2&&typeof value.messageKey==='string'&&/^[a-f0-9]{64}$/.test(value.messageKey)&&typeof value.ok==='boolean'}
      const options={agentOptions:this.host.agentDefaultModel.currentSelection(),authorizeInput,auditKinds,
        // Only authenticated direct chat installs the explicit user-command
        // capability. Room/task/schedule intake retains its business routing.
        ...envelope.type==='chat'?{authorizeSkillCommand:async(candidate,name,actor)=>{
          if(!await authorizeInput(candidate,actor))return false
          const skills=actor.ctx.get('skills');if(!skills)return false
          const skill=await this.host.agents.withInitiator(actor,()=>skills.get(name,{scope:actor,cwd:actor.ctx.get('workingDirectory')?.get(actor)??actor.metadata.cwd,signal:actor.lifecycle.signal}))
          return skill?.invocation?.userInvocable===true
        }}:{},setup:async ctx=>{
          await this.host.agentPresets.mount(ctx,'night-bot')
        }}
      handle=existing?await this.host.agents.resume({...options,resumeSessionId:sessionId}):await this.host.agents.create({...options,sessionId,meta:{cwd:workspace,agentPreset:'night-bot'}})
      this.handles.set(sessionId,handle)
    }
    const actor=handle.agent,prior=actor.admission.lookupPacket(packet.id)
    if(prior){
      if(!isDeepStrictEqual(prior,packet))throw failure('CHANNEL_MESSAGE_ID_CONFLICT')
      const receipt=(await actor.receipts.read()).find(r=>r.domain==='channel'&&r.kind==='delivery'&&r.payload.messageKey===messageKey)
      return {ok:receipt?.payload.ok===true,duplicate:true,sessionId,...!receipt?{code:'CHANNEL_DELIVERY_UNCERTAIN'}:{}}
    }
    await actor.input.enqueue(packet)
    await actor.input.deliver(packet.id)
    await actor.whenIdle()
    const last=actor.piSession.messages.findLast(message=>message.role==='assistant'),ok=last?.stopReason==='stop'
    actor.receipts.append({domain:'channel',kind:'delivery',version:1,payload:{messageKey,ok}})
    await actor.receipts.commit()
    return {ok,...!ok?{code:'CHANNEL_TURN_INCOMPLETE'}:{},sessionId,channelType:envelope.type,conversationId:envelope.conversationId,senderId:envelope.senderId,taskSource:{actorId:principal,...envelope.type==='chat-room'?{groupId:binding.groupId}:{},channelType:envelope.type,channelId:envelope.channelId,conversationId:envelope.conversationId}}
  }
}
