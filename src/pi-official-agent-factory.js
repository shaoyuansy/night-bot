import {GLOBAL_ROUTER_SESSION,isGlobalRouter} from './channels/router-identity.js'
import {routerCallNotStarted} from './runtime/router-preexecution-proof.js'
import {sessionNameAuditKinds} from './pi-session-names.js'
import {effectReconciliationAuditKinds} from './tasks/effect-reconciliation.js'
import {installSessionSkillRefresh,skillObservationAuditKinds} from '../packages/dingtalk-core/session-skill-refresh.js'
import {AsyncLocalStorage} from 'node:async_hooks'
import {isDeepStrictEqual} from 'node:util'
import {createScope,scopeTarget} from './native-scope.js'
import {deepFreeze} from './native-values.js'
import {createNightOfficialSession} from './runtime/pi-official-session.js'
import {createBusinessAdmission,admissionAuditKinds} from './runtime/pi-business-admission.js'
import {createNativeBusinessState,nativeBusinessAuditKinds} from './runtime/pi-business-state.js'
import {jobReceiptKinds,unresolvedNativeJobReceipts} from './runtime/job-ledger.js'
import {todoAuditKinds} from './native-tool-todo.js'
import {bindBusinessInputAuthority} from './runtime/pi-business-inputs.js'
import {bindBusinessNotices} from './runtime/pi-business-notices.js'
import {assertPlatformScheduleSource} from './runtime/pi-platform-source.js'
import {bindPiAgentObservation,createAgentPhaseTimer} from './runtime/pi-agent-observation.js'
import {officialRetrySettings} from './runtime/pi-official-settings.js'
import {isTaskSubagent} from './runtime/task-subagent-scope.js'

const fail=code=>Object.assign(new Error(code),{code})
const mergeKinds=(...sources)=>{
 const result={}
 for(const source of sources)for(const [key,value] of Object.entries(source??{})){
  if(Object.hasOwn(result,key)&&result[key]!==value)throw fail('PI_AUDIT_KIND_CONFLICT')
  result[key]=value
 }
 return result
}
/** Application ownership and lifecycle only. Pi owns messages, queues, retries
 * and inference. No model/history loop or legacy Session facade is installed. */
export class OfficialAgentFactory {
 constructor(ctx,ports={}){
  this.ctx=ctx;this.ports=ports;this.startups=new Set();this.startupCleanupFailures=new Set();this.handles=new Set();this.lifetime=new AbortController();this.closing=undefined;this.startContext=new AsyncLocalStorage();this.executionContext=new AsyncLocalStorage()
  ctx.effect(()=>()=>this.close(),'official agent factory ownership')
 }
 get parallelReadLimit(){return this.ports.maxParallelToolCalls??1}
 close(){
  if(this.startContext.getStore()===this||this.executionContext.getStore())return Promise.reject(fail('PI_OFFICIAL_FACTORY_CLOSE_REENTRANT'))
  if(this.closing)return this.closing
  this.lifetime.abort(fail('PI_OFFICIAL_FACTORY_CLOSED'))
  return this.closing=(async()=>{
   const stopping=Promise.allSettled([...this.handles].map(handle=>handle.dispose()))
   const starts=await Promise.allSettled([...this.startups])
   const outcomes=[...await stopping,...await Promise.allSettled([...this.handles].map(handle=>handle.dispose()))]
   const errors=outcomes.filter(item=>item.status==='rejected').map(item=>item.reason)
   // Failed construction reports any cleanup failure rather than losing the
   // still-owned lease behind an expected startup cancellation.
   for(const item of starts)if(item.status==='rejected'&&item.reason?.cleanupFailure)errors.push(item.reason.cleanupFailure)
   errors.push(...this.startupCleanupFailures)
   if(errors.length)throw new AggregateError([...new Set(errors)],'Official factory shutdown failed; ownership retained')
  })()
 }
 createAgent(ownerCtx,options){return this.open(ownerCtx,options,'create')}
 resume(ownerCtx,options){return this.open(ownerCtx,options,'resume')}
 open(ownerCtx,options={},mode){
  if(this.lifetime.signal.aborted)return Promise.reject(fail('PI_OFFICIAL_FACTORY_CLOSED'))
  const ownerLifetime=new AbortController()
  let operation,handle
  ownerCtx.effect(()=>async()=>{
   ownerLifetime.abort(fail('PI_OFFICIAL_OWNER_CLOSED'))
   if(this.startContext.getStore()===this)throw fail('PI_OFFICIAL_OWNER_CLOSE_REENTRANT')
   if(operation){try{handle=await operation}catch(error){if(error?.cleanupFailure)throw error.cleanupFailure;return}await handle.dispose()}
  },'official actor ownership')
  const signal=AbortSignal.any([this.lifetime.signal,ownerLifetime.signal,...options.signal?[options.signal]:[]])
  operation=this.startContext.run(this,()=>this.openOwned(ownerCtx,{...options,signal},mode))
  this.startups.add(operation)
  void operation.catch(error=>{if(error?.cleanupFailure)this.startupCleanupFailures.add(error.cleanupFailure)}).finally(()=>this.startups.delete(operation)).catch(()=>{})
  return operation
 }
 async openOwned(ownerCtx,options={},mode){
  options.signal.throwIfAborted()
  const phaseBuffer=[]
  let phaseActor
  const emitPhase=record=>{
   if(!phaseActor||ownerCtx.agents.get(phaseActor.id)!==phaseActor){phaseBuffer.push(record);return}
   return Promise.all([...phaseBuffer.splice(0),record].map(event=>phaseActor.ctx.emit(scopeTarget(phaseActor,phaseActor),'night/agent-observation',phaseActor,event)))
  }
  const measurePhase=options.measurePhase??createAgentPhaseTimer({ownerId:options.resumeSessionId??options.sessionId,emit:emitPhase,runId:()=>phaseActor?.admission?.current()?.id??'host-lifecycle',onError:()=>ownerCtx.logger.warn('Native phase observation could not be recorded')})
  const ports=this.ports,backend=ports.store??ownerCtx.get('sessionPersistence')
  const authorize=options.authorizeInput??ports.authorizeInput,drainBusiness=ports.drainBusiness
  if(typeof authorize!=='function'||typeof drainBusiness!=='function'||typeof ports.resolveResources!=='function')throw fail('PI_OFFICIAL_FACTORY_CAPABILITIES_REQUIRED')
  for(const key of ['history','messages','events','seed'])if(Object.hasOwn(options,key))throw fail('PI_OFFICIAL_FACTORY_HISTORY_UNSUPPORTED')
  if(options.parentAgent&&(ownerCtx.agents.get(options.parentAgent.id)!==options.parentAgent||!options.parentAgent.piSession||options.parentAgent.lifecycle?.isLive()!==true||options.parentAgent.lifecycle.signal.aborted))throw fail('PI_OFFICIAL_PARENT_NOT_LIVE')
  const id=mode==='resume'?(options.resumeSessionId??options.sessionId):options.sessionId
  if(typeof id!=='string'||!id)throw fail('PI_OFFICIAL_FACTORY_ID_REQUIRED')
  const auditKinds=mergeKinds(nativeBusinessAuditKinds,admissionAuditKinds,jobReceiptKinds,todoAuditKinds,skillObservationAuditKinds,effectReconciliationAuditKinds,sessionNameAuditKinds,ports.auditKinds,options.auditKinds)
  const metadata=mode==='resume'?undefined:(await ports.createMetadata?.(options.meta??{},options)??options.meta)
  if(options.resourceLoading!==undefined&&options.resourceLoading!=='eager'&&options.resourceLoading!=='before-run')throw fail('PI_OFFICIAL_RESOURCE_LOADING_INVALID')
  if(options.resourceLoading==='before-run'&&(mode==='resume'||metadata?.runtimeOwner!=='channel-triage'))throw fail('PI_OFFICIAL_RESOURCE_LOADING_INVALID')
  const store=await measurePhase('session-store-open',()=>mode==='resume'?backend.openNative(id,{auditKinds,signal:options.signal}):backend.createNative({...metadata,version:4,id,createdAt:Date.now(),isSeeded:false},{auditKinds,signal:options.signal}))
  let actor,bundle,scope,unbind,unbindInputs,unbindNotices,observer,skillRefresh,detach,published=false,disposed=false,closing=false,cancelled=false,closePromise,interruptPromise,maintenance=Promise.resolve(),maintenanceCount=0,maintenanceRestore=false,maintenanceFailed=false,maintenanceReleases=[],routerFrozen=false,routerContinuing=false,routerResumeCheck
  const cancellationError=fail('PI_OFFICIAL_ACTOR_NOT_LIVE')
  const lifecycle=new AbortController(),deliveryContext=new AsyncLocalStorage(),pending=new Set()
  const requestGuards=new Set()
  const live=()=>!!scope&&!disposed&&(!published||ownerCtx.agents.get(id)===actor)
  const check=()=>{const error=bundle?.durability.failure??bundle?.durability.requestFailure??bundle?.requestImageFailure??bundle?.bridge.policyFailure;if(error)throw error}
  const active=()=>{if(bundle?.durability.failure)throw bundle.durability.failure;if(cancelled)throw cancellationError;if(closing||disposed||!published||!live())throw fail('PI_OFFICIAL_ACTOR_NOT_LIVE')}
  const drain=async(phase)=>{
   // These are actual public SDK and tool-lease joins, independent of a
   // request's business outcome. Failed joins never produce an attestation.
   await bundle.session.agent.waitForIdle();await bundle.tools.drain()
   if(bundle.session.isStreaming||bundle.session.agent.state.isStreaming)throw fail('PI_OFFICIAL_MODEL_DRAIN_UNPROVEN')
   const proof=await drainBusiness(actor,{phase})
   if(!proof||!(proof.processes===0&&proof.jobs===0))throw Object.assign(fail('execution_process_drain_failed'),{executionDrained:false})
   await options.drainBusiness?.(actor,{phase,proof:Object.freeze({...proof,modelIdle:true,toolsIdle:true})})
   return proof
  }
  try{
   if(mode==='resume')await options.validateResumeHeader?.(store.header)
   if(mode==='resume'&&options.initialReceipts?.length)throw fail('PI_OFFICIAL_RESUME_INITIAL_RECEIPTS_UNSUPPORTED')
   for(const receipt of options.initialReceipts??[])store.appendAudit(receipt)
   if(options.routerHandoff){
    if(mode!=='create'||options.routerHandoff.conversationId!==options.meta?.conversationId)throw fail('PI_ROUTER_HANDOFF_SCOPE')
    store.manager.appendCustomMessageEntry('night.router-handoff',JSON.stringify(options.routerHandoff),false,{handoffId:options.routerHandoff.handoffId,conversationId:options.routerHandoff.conversationId})
   }
   await measurePhase('session-store-commit',()=>store.commit())
   let publishInternal
   const admission=await measurePhase('session-admission-restore',()=>createBusinessAdmission({store,measurePhase,authorize:packet=>authorize(packet,actor),authorizeSkillCommand:async(packet,name)=>{
    const authorizeCommand=options.authorizeSkillCommand??ports.authorizeSkillCommand
    if(typeof authorizeCommand!=='function')return false
    await bundle.bridge.refreshResources();await bundle.bridge.reloadResources()
    return await authorizeCommand(packet,name,actor)===true
   },bindInternal:publish=>{publishInternal=(...args)=>{if(bundle?.durability.failure)throw bundle.durability.failure;return publish(...args)}}}))
   const state=await measurePhase('session-state-restore',()=>createNativeBusinessState(store,{readOnly:options.readOnly===true}))
   bundle=await createNightOfficialSession({ctx:ownerCtx,store,admission,deferResources:true,measurePhase,filterContext:options.filterContext,requestBusinessInput:options.requestBusinessInput,compactedWorkRecall:options.compactedWorkRecall,
    prepareActor:async value=>{
     actor=value;phaseActor=actor;Object.defineProperty(actor,'measurePhase',{value:measurePhase});scope=createScope(ownerCtx,actor,{parent:options.parentAgent});actor.ctx=scope.ctx
     Object.defineProperty(actor,'metadata',{value:deepFreeze(structuredClone(store.header)),enumerable:true});actor.options=deepFreeze(Object.fromEntries(['provider','model','reasoningEffort','maxTokens','temperature'].filter(key=>options.agentOptions?.[key]!==undefined).map(key=>[key,options.agentOptions[key]])))
     actor.lifecycle=Object.freeze({signal:AbortSignal.any([lifecycle.signal,options.signal]),isLive:live})
     actor.requestPolicy=Object.freeze({addBeforeRequest(guard){if(typeof guard!=='function')throw new TypeError('Business request guard required');requestGuards.add(guard);return()=>requestGuards.delete(guard)}})
     actor.receipts=Object.freeze({append:receipt=>store.appendAudit(receipt),read:()=>store.readAudit(),readEntries:()=>store.readAuditEntries(),commit:()=>store.commit()})
     unbind=state.bindActor(actor,{isLive:live,admitNotice:async change=>{
      const entry=store.manager.getEntries().findLast(entry=>entry.type==='custom'&&entry.customType==='night.audit'&&entry.data?.domain==='directory'&&entry.data.kind==='changed')
      if(!entry)throw fail('PI_DIRECTORY_NOTICE_RECEIPT_REQUIRED')
      await publishInternal({id:`directory:${entry.id}`,source:{kind:'directory-change'},content:`Working directory changed to ${change.cwd}`})
     }})
     actor.ctx.get('tools')?.guard(()=>published&&live()&&!closing&&!cancelled&&!routerFrozen&&!admission.paused?undefined:'Agent is not admitting effects')
     await ports.mount?.(actor.ctx,actor,options)
     await options.setup?.(actor.ctx,actor)
     await ports.prepareTools?.(actor.ctx,actor,options)
     await ownerCtx.serial(scopeTarget(actor,actor),'night/agent-prepare',{agent:actor,signal:options.signal})
     await ports.validatePreparedActor?.(actor,{options,mode})
    },
    resolveResources:async()=>{
     const resources=await ports.resolveResources({actor,options,header:store.header,store,ownerCtx,mode})
     const expected=officialRetrySettings(resources?.resolved?.retrySettings).retry,settings=resources?.settingsManager
     const {provider,...retry}=expected
     if(!settings||!isDeepStrictEqual(settings.getRetrySettings(),retry)||!isDeepStrictEqual(Object.fromEntries(Object.entries(settings.getProviderRetrySettings()).filter(([,value])=>value!==undefined)),provider))throw fail('PI_OFFICIAL_RETRY_SETTINGS_MISMATCH')
     return resources
    },
    createAudit:()=>state.audit({isLive:()=>published&&live(),isTurnOpen:()=>!!actor.piSession?.isStreaming}),
    beforeRequest:async()=>{
     active();await admission.beforeRequest();assertPlatformScheduleSource(actor)
     await routerResumeCheck?.()
     await options.beforeRequest?.(actor)
     for(const guard of requestGuards)await guard({actor,signal:lifecycle.signal})
    },
    beforeStoreClose:async()=>{await ownerCtx.get('sessionNames')?.closeActor(actor);await skillRefresh?.close();if(published)await drain('dispose');await admission.close()},
   })
   actor.options=deepFreeze({...actor.options,...bundle.session.model?{provider:bundle.session.model.provider,model:bundle.session.model.id}:{},reasoningEffort:bundle.session.thinkingLevel})
   Object.defineProperty(actor,'status',{enumerable:true,get:()=>bundle.session.isStreaming?'running':'idle'})
   admission.bindSession(bundle.session,{signal:actor.lifecycle.signal})
   unbindInputs=bindBusinessInputAuthority(actor,{lookupPacket:admission.lookupPacket,lookupCommandEntry:admission.lookupCommandEntry,pending:admission.pending,isLive:live})
   unbindNotices=bindBusinessNotices(actor,{enqueue:publishInternal,isLive:live,finishTaskRun:()=>admission.finishTaskRun(bundle.session)})
   options.signal.throwIfAborted();await measurePhase('session-publish',async()=>{await store.commit();detach=ownerCtx.agents.enter(actor,options.parentAgent);published=true})
   // This owner has already validated and committed the journal; title binding need not reopen it.
   await measurePhase('session-bind-names',()=>ownerCtx.get('sessionNames')?.bind(actor,{automatic:false,...options.sessionNaming},store.readCommittedSessionName))
   if(!isTaskSubagent(actor))skillRefresh=await measurePhase('session-skills-bind',()=>installSessionSkillRefresh(actor.ctx,actor,{cwd:actor.metadata.cwd,signal:actor.lifecycle.signal}))
   // One-shot triage has no interactive loader consumer before its custom input.
   // Keep memory registration; defer only resource reads. Other owners stay eager.
   if(options.resourceLoading==='before-run')await bundle.bridge.bindActor()
   else await measurePhase('resources-create',async()=>{await bundle.bridge.refreshResources();await bundle.bridge.reloadResources()})
   observer=bindPiAgentObservation({actor,emit:(owner,record)=>owner.ctx.emit(scopeTarget(owner,owner),'night/agent-observation',owner,record),onError:()=>ownerCtx.logger.warn('Native agent observation could not be recorded')})
   let settled
   const unsubscribe=bundle.session.subscribe(event=>{if(event.type==='agent_start')settled??=Promise.withResolvers();if(event.type==='agent_settled'){settled?.resolve();settled=undefined;void ownerCtx.get('sessionNames')?.settled(actor).catch(()=>ownerCtx.logger.warn('Session name generation failed'))}})
   const whenIdle=async()=>{
    for(;;){await Promise.allSettled([...pending]);await bundle.session.agent.waitForIdle();if(settled)await settled.promise;await bundle.tools.drain();if(!pending.size&&!bundle.session.isStreaming&&!settled)break}
    // Business request rejection remains recorded and is returned by delivery.
    // Explicit cancellation can still truthfully join resources; storage poison
    // is never converted into a successful drain.
    if(cancelled){if(bundle.durability.failure)throw bundle.durability.failure}else check()
   }
   // 正常关停只中断当前推理；耐久待投递输入及 owner 留给原关闭链。
   const interrupt=()=>interruptPromise??=(async()=>{
    if(closing)return closePromise
    cancelled=true;lifecycle.abort(cancellationError);const errors=[]
    try{admission.pause(cancellationError)}catch(error){errors.push(error)}
    try{await bundle.session.abort()}catch(error){errors.push(error)}
    try{await whenIdle()}catch(error){errors.push(error)}
    if(errors.length===1)throw errors[0]
    if(errors.length)throw new AggregateError(errors,'Official actor interruption failed')
   })()
   const cancel=async cause=>{
    cancelled=true;lifecycle.abort();admission.pause();const errors=[]
    try{await bundle.session.abort()}catch(error){errors.push(error)}
    try{await whenIdle()}catch(error){if(error!==cancellationError)errors.push(error)}
    try{await admission.cancelPending(typeof cause?.kind==='string'?cause.kind:'user')}catch(error){errors.push(error)}
    try{await ownerCtx.get('schedule')?.cancelAccepted?.(actor)}catch(error){errors.push(error)}
    try{await drain('cancel')}catch(error){errors.push(error)}
    if(errors.length===1)throw errors[0]
    if(errors.length)throw new AggregateError(errors,'Official actor cancellation failed')
   }
   const thisFactory=this
   const routerInputCheckpoint=packet=>{
    active();check()
    if(store.header.runtimeOwner!=='conversation-router'||packet.source.kind!=='conversation-router'||(!isGlobalRouter(store.header)&&(packet.source.conversationId!==store.header.conversationId||packet.source.generation!==store.header.generation)))throw fail('PI_ROUTER_RESUME_SCOPE')
    if(!bundle.session.isIdle||bundle.session.pendingMessageCount||bundle.session.isRetrying||bundle.session.agent.state.isStreaming)throw fail('PI_ROUTER_RESUME_BUSY')
    if(admission.status(packet.id)!=='admitted'||admission.pending().length||!isDeepStrictEqual(admission.lookupPacket(packet.id),packet))throw fail('PI_ROUTER_RESUME_INPUT_INVALID')
    const entries=store.manager.getEntries(),branch=store.manager.getBranch(),messages=branch.filter(entry=>['message','custom_message'].includes(entry.type))
    const inputs=entries.filter(entry=>entry.type==='custom_message'&&entry.customType==='night.business-input'&&entry.details?.packetId===packet.id),input=inputs[0]
    if(inputs.length!==1||!isDeepStrictEqual(input.details,{packetId:packet.id,source:packet.source})||!isDeepStrictEqual(input.content,packet.content)||branch.findLast(entry=>entry.type==='custom_message'&&entry.customType==='night.business-input')?.id!==input.id)throw fail('PI_ROUTER_RESUME_INPUT_INVALID')
    return {entries,branch,messages,input}
   }
   const routerCheckpoint=(packet,failedEntryId,claim,wakeOnly=false,isolationOnly=false,isolateUnpairedReplies=false)=>{
    const {entries,branch,messages,input}=routerInputCheckpoint(packet)
    const failure=branch.find(entry=>entry.id===failedEntryId),claims=entries.filter(entry=>entry.type==='custom_message'&&entry.customType==='night.router-resume-claim'&&entry.details?.failedEntryId===failedEntryId)
    if(claim===undefined&&claims.length)throw fail('PI_ROUTER_RESUME_CHECKPOINT_USED')
    const snapshot=store.snapshot(),tail=claim===undefined?-1:-2
    if(claim!==undefined&&(claims.length!==1||!isDeepStrictEqual(claims[0].details,claim)||messages.at(-1)?.id!==claims[0].id||entries.length!==snapshot.nativeEntryCount))throw fail('PI_ROUTER_RESUME_CHECKPOINT_INVALID')
    const identity={conversationId:packet.source.conversationId,generation:packet.source.generation,sessionId:id,packetId:packet.id,inputEntryId:input.id,failedEntryId}
    if(claim!==undefined&&Object.entries(identity).some(([key,value])=>claim[key]!==value))throw fail('PI_ROUTER_RESUME_SCOPE')
    const inputOnly=failure?.id===input.id&&failure.type==='custom_message'
    if((failure?.type!=='message'&&!inputOnly)||messages.at(tail)?.id!==failedEntryId||branch.indexOf(input)>branch.indexOf(failure))throw fail('PI_ROUTER_RESUME_CHECKPOINT_INVALID')
    const terminal=failure.message
    if(inputOnly){
     // Cold death before the first response: the durable input is the checkpoint,
     // never a fabricated aborted assistant message or a replayed business input.
     if(entries.length!==snapshot.nativeEntryCount||branch.at(-1)?.id!==entries.at(-1)?.id)throw fail('PI_ROUTER_RESUME_CHECKPOINT_INVALID')
    }else if(wakeOnly||isolationOnly){
     // Waking inference is not a proof of effect completion. Original calls stay
     // in the journal; only the read-only provider view removes unmatched calls.
     if(entries.length!==snapshot.nativeEntryCount||branch.at(-1)?.id!==entries.at(-1)?.id)throw fail('PI_ROUTER_RESUME_CHECKPOINT_INVALID')
    }else if(terminal.role==='toolResult'){
     // 只在已提交的只读调用批次之后开启新轮；内存尾部不能成为检查点。
     if(entries.length!==snapshot.nativeEntryCount||branch.at(-1)?.id!==entries.at(-1)?.id)throw fail('PI_ROUTER_RESUME_CHECKPOINT_INVALID')
     const through=messages.slice(0,claim===undefined?messages.length:-1)
     const callerIndex=through.findLastIndex(entry=>entry.type!=='message'||entry.message.role!=='toolResult')
     const caller=through[callerIndex],results=through.slice(callerIndex+1)
     if(caller?.message?.role!=='assistant'||caller.message.stopReason!=='toolUse')throw fail('PI_ROUTER_RESUME_CHECKPOINT_INVALID')
     const queries=caller.message.content.filter(block=>block.type==='toolCall')
     const queryIds=new Set(queries.map(call=>call.id)),resultIds=new Set(results.map(entry=>entry.message.toolCallId))
     if(queries.length!==results.length||queryIds.size!==queries.length||resultIds.size!==results.length||queries.some(call=>!resultIds.has(call.id))||results.some(result=>{const call=queries.find(call=>call.id===result.message.toolCallId);return result.message.isError?!routerCallNotStarted(entries,{sessionId:id,packetId:packet.id,assistant:caller,call,result}):result.message.toolName!=='resident_task_query'||call.name!=='resident_task_query'}))throw fail('PI_ROUTER_RESUME_EFFECT_UNRESOLVED')
    }else if(terminal.role!=='assistant'||!['error','aborted','stop'].includes(terminal.stopReason))throw fail('PI_ROUTER_RESUME_CHECKPOINT_INVALID')
    // 未配对或错误工具结果不能凭 idle 推断外部效果已结算。
    const suffix=branch.slice(branch.indexOf(input)+1),calls=new Map(),unknownCalls=[]
    for(const entry of suffix){
     if(entry.type==='message'&&entry.message.role==='user')throw fail('PI_ROUTER_RESUME_INPUT_INVALID')
     if(entry.type==='custom_message'&&entry.customType!=='night.tool-context'&&(!['night.router-resume-claim','night.router-resume-turn'].includes(entry.customType)||entry.details?.packetId!==packet.id||entry.details.inputEntryId!==input.id||entry.details.conversationId!==packet.source.conversationId||entry.details.generation!==packet.source.generation||entry.details.sessionId!==id))throw fail('PI_ROUTER_RESUME_INPUT_INVALID')
    }
    for(const entry of suffix)if(entry.type==='message'){
     const message=entry.message
     // Pi 1.5.0 在 aborted 生成后直接结束，未派发的调用不冒充未知效果；此前调用仍须真实结果。
     if(message.role==='assistant'&&!(entry.id===failedEntryId&&message.stopReason==='aborted'))for(const block of message.content)if(block.type==='toolCall'){if(calls.has(block.id))throw fail('PI_ROUTER_RESUME_EFFECT_UNRESOLVED');calls.set(block.id,{call:block,assistant:entry})}
     if(message.role==='toolResult'){if(!calls.has(message.toolCallId)||calls.get(message.toolCallId).call.name!==message.toolName||message.isError&&!wakeOnly&&!isolationOnly&&!routerCallNotStarted(entries,{sessionId:id,packetId:packet.id,...calls.get(message.toolCallId),result:entry}))throw fail('PI_ROUTER_RESUME_EFFECT_UNRESOLVED');if(isolationOnly&&message.isError){const bound=calls.get(message.toolCallId);if(!routerCallNotStarted(entries,{sessionId:id,packetId:packet.id,...bound,result:entry}))unknownCalls.push(bound.call)}calls.delete(message.toolCallId)}
    }
    const receipts=entries.filter(entry=>entry.type==='custom'&&entry.customType==='night.audit').map(entry=>entry.data)
    // This opt-in proof only identifies an effect to quarantine; it never
    // satisfies the normal application continuation or settlement checks.
    const unpairedReplies=isolationOnly&&isolateUnpairedReplies?[...calls.values()].map(({call})=>call):undefined
    if(unpairedReplies&&(!unpairedReplies.length||unknownCalls.length||unpairedReplies.some(call=>call.name!=='resident_router_reply'||typeof call.arguments?.sourceId!=='string'||!Number.isSafeInteger(call.arguments?.messageVersion))))throw fail('PI_ROUTER_RESUME_EFFECT_UNRESOLVED')
    if(!wakeOnly&&(calls.size&&!unpairedReplies||unresolvedNativeJobReceipts(receipts,id).length||receipts.some(receipt=>receipt.domain==='task'&&receipt.kind==='effect-intent')))throw fail('PI_ROUTER_RESUME_EFFECT_UNRESOLVED')
    if(isolationOnly){
     const eventIds=new Set(packet.source.eventIds)
     const canIsolate=({name,arguments:args})=>{
      if(['resident_task_action','resident_router_reply','resident_task_query'].includes(name))return true
      if(name==='platform_schedule_list')return isDeepStrictEqual(args,{})
      // Settlement touches only the local ledger. Keep the paired failure in the
      // old journal; never turn it into a receipt or widen the frozen batch.
      return name==='resident_router_settle'&&Array.isArray(args?.eventIds)&&args.eventIds.length>0
        &&args.eventIds.every(eventId=>eventIds.has(eventId))
        &&(args.inspectionReviews===undefined||isDeepStrictEqual(args.inspectionReviews,[]))
     }
     if(unknownCalls.some(call=>!canIsolate(call)))throw fail('PI_ROUTER_RESUME_EFFECT_UNRESOLVED')
    }
    return {...identity,checkpointRevision:store.snapshot().revision,...isolationOnly?{unknownTaskIds:[...new Set(unknownCalls.map(call=>call.arguments?.taskId??call.arguments?.taskDelivery?.taskId).filter(id=>typeof id==='string'))],unknownSourceIds:[...new Set(unknownCalls.map(call=>call.arguments?.sourceId).filter(id=>typeof id==='string'))]}:{},...unpairedReplies?{unpairedReplies:unpairedReplies.map(call=>({sourceId:call.arguments.sourceId,messageVersion:call.arguments.messageVersion,taskId:call.arguments.taskDelivery?.taskId}))}:{}}
   }
   const handle={actor,agent:actor,session:bundle.session,
    async retireTriagePending(){
     active();check()
     if(store.header.runtimeOwner!=='channel-triage'||ownerCtx.agents.currentInitiator?.()!==undefined)throw fail('PI_TRIAGE_RECOVERY_HOST_ONLY')
     if(pending.size||!bundle.session.isIdle)throw fail('PI_TRIAGE_RECOVERY_BUSY')
     return admission.cancelPending('triage-batch-refreshed')
    },
    retireGlobalRouterPending(packetId){
     active()
     if(!isGlobalRouter(store.header)||ownerCtx.agents.currentInitiator?.()!==undefined)throw fail('PI_ROUTER_RESUME_HOST_ONLY')
     if(admission.lookupPacket(packetId)?.source?.kind!=='conversation-router'||!isDeepStrictEqual(admission.pending(),[packetId])||pending.size||!bundle.session.isIdle)throw fail('PI_ROUTER_RESUME_INPUT_INVALID')
     return admission.cancelPending('global-router-stale-queued-input')
    },
    retireHeldReview(packetId){
     active();check()
     if(store.header.runtimeOwner!=='conversation-router'||ownerCtx.agents.currentInitiator?.()!==undefined)throw fail('PI_ROUTER_RESUME_HOST_ONLY')
     const packet=admission.lookupPacket(packetId)
     if(packet?.source.kind!=='conversation-router-held-review'||!isDeepStrictEqual(admission.pending(),[packetId])||pending.size||!bundle.session.isIdle)throw fail('PI_ROUTER_RESUME_INPUT_INVALID')
     return admission.cancelPending('router-held-review-stale')
    },
    enqueue:packet=>{active();if(routerFrozen||routerContinuing&&!(isGlobalRouter(store.header)&&options.requestBusinessInput&&!routerResumeCheck&&bundle.session.isStreaming&&packet.source.kind==='conversation-router'))throw fail('PI_ROUTER_FROZEN');return admission.enqueue(packet)},
    deliver:(packetId,deliveryOptions)=>{
     active();if(routerFrozen||routerContinuing&&!(isGlobalRouter(store.header)&&options.requestBusinessInput&&!routerResumeCheck&&bundle.session.isStreaming&&deliveryOptions?.onlyWhileStreaming&&admission.lookupPacket(packetId)?.source.kind==='conversation-router'))throw fail('PI_ROUTER_FROZEN');const operation=deliveryContext.run(actor,()=>thisFactory.executionContext.run(actor,()=>bundle.deliver(packetId,deliveryOptions)));pending.add(operation);void operation.finally(()=>pending.delete(operation)).catch(()=>{});return operation
    },whenIdle,interrupt,cancel,
    checkRouterBatch({packet,failedEntryId,isolationOnly=false,isolateUnpairedReplies=false,resumeClaim}){
     active();check()
     if(ownerCtx.agents.currentInitiator?.()!==undefined)throw fail('PI_ROUTER_RESUME_HOST_ONLY')
     if(routerContinuing||routerFrozen||maintenanceCount||admission.paused||pending.size)throw fail('PI_ROUTER_RESUME_BUSY')
     return routerCheckpoint(packet,failedEntryId,resumeClaim,false,isolationOnly,isolateUnpairedReplies)
    },
    resumeRouterBatch({packet,failedEntryId,supplements=[],wakeOnly=false,resumeClaim},validate){
     active();check()
     if(ownerCtx.agents.currentInitiator?.()!==undefined)throw fail('PI_ROUTER_RESUME_HOST_ONLY')
     if(routerContinuing||routerFrozen||maintenanceCount||admission.paused||pending.size||!bundle.session.isIdle)throw fail('PI_ROUTER_RESUME_BUSY')
     if(typeof validate!=='function')throw new TypeError('Router Host validation required')
     if(resumeClaim&&(id!==GLOBAL_ROUTER_SESSION||supplements.length||wakeOnly))throw fail('PI_ROUTER_RESUME_SCOPE')
     packet=deepFreeze(structuredClone(packet));supplements=deepFreeze(structuredClone(supplements))
     const eventIds=new Set(packet.source.eventIds)
     for(const next of supplements){
      if(next.source.kind!=='conversation-router'||next.source.conversationId!==packet.source.conversationId||next.source.generation!==packet.source.generation||next.id===packet.id||!next.source.eventIds?.length)throw fail('PI_ROUTER_RESUME_SCOPE')
      for(const id of next.source.eventIds){if(eventIds.has(id))throw fail('PI_ROUTER_RESUME_INPUT_INVALID');eventIds.add(id)}
     }
     routerCheckpoint(packet,failedEntryId,resumeClaim,wakeOnly)
     routerContinuing=true
     const authorizeResume=async()=>{active();check();await validate();active();for(const input of [packet,...supplements])if(await authorize(input,actor)!==true)throw fail('PI_BUSINESS_ADMISSION_DENIED');active()}
     const operation=deliveryContext.run(actor,()=>thisFactory.executionContext.run(actor,async()=>{
      await authorizeResume();routerCheckpoint(packet,failedEntryId,resumeClaim,wakeOnly)
      routerFrozen=true;admission.pause()
      const hold=await drain('maintenance')
      active();await hold.resume?.();active();check();admission.resume();routerFrozen=false
      routerResumeCheck=async()=>{await authorizeResume();routerResumeCheck=undefined}
      return bundle.resumeRouterBatch(packet,async()=>{
       await store.commit();await authorizeResume()
       const proof=routerCheckpoint(packet,failedEntryId,resumeClaim,wakeOnly)
       return resumeClaim??proof
      },async proof=>{routerCheckpoint(packet,failedEntryId,proof,wakeOnly);await authorizeResume()},supplements,resumeClaim)
     }))
     pending.add(operation)
     void operation.finally(()=>{routerResumeCheck=undefined;routerContinuing=false;pending.delete(operation)}).catch(()=>{})
     return operation
    },
    recoverRouterSettlement({packet},settle){
     active();check()
     if(ownerCtx.agents.currentInitiator?.()!==undefined)throw fail('PI_ROUTER_RESUME_HOST_ONLY')
     if(routerContinuing||routerFrozen||maintenanceCount||admission.paused||pending.size)throw fail('PI_ROUTER_RESUME_BUSY')
     const last=store.manager.getBranch().findLast(entry=>entry.type==='message')
     if(last?.message.role!=='assistant'||last.message.stopReason!=='toolUse')return false
     packet=deepFreeze(structuredClone(packet))
     const {entries,branch,input}=routerInputCheckpoint(packet),calls=new Map()
     for(const entry of branch.slice(branch.indexOf(input)+1)){
      if(entry.type==='message'){
       const message=entry.message
       if(message.role==='user')throw fail('PI_ROUTER_RESUME_INPUT_INVALID')
       if(message.role==='assistant')for(const block of message.content)if(block.type==='toolCall'){
        if(calls.has(block.id))throw fail('PI_ROUTER_RESUME_EFFECT_UNRESOLVED')
        calls.set(block.id,{call:block,entryId:entry.id})
       }
       if(message.role==='toolResult'){
        if(calls.get(message.toolCallId)?.call.name!==message.toolName||message.isError)throw fail('PI_ROUTER_RESUME_EFFECT_UNRESOLVED')
        calls.delete(message.toolCallId)
       }
      }else if(entry.type==='custom_message'&&entry.customType!=='night.tool-context')throw fail('PI_ROUTER_RESUME_INPUT_INVALID')
     }
     if(calls.size!==1)return false
     const {call,entryId}=calls.values().next().value
     if(call.name!=='resident_router_settle'||entryId!==last.id)return false
     const args=call.arguments
     if(!args||Array.isArray(args)||typeof args.operationId!=='string'||!args.operationId||Object.keys(args).some(key=>!['eventIds','operationId','noTaskDispositions','peerRequestDecisions'].includes(key))||!isDeepStrictEqual(args.eventIds,packet.source.eventIds))throw fail('PI_ROUTER_RESUME_INPUT_INVALID')
     const receipts=entries.filter(entry=>entry.type==='custom'&&entry.customType==='night.audit').map(entry=>entry.data)
     if(unresolvedNativeJobReceipts(receipts,id).length||receipts.some(receipt=>receipt.domain==='task'&&receipt.kind==='effect-intent'))throw fail('PI_ROUTER_RESUME_EFFECT_UNRESOLVED')
     if(typeof settle!=='function')throw new TypeError('Router Host settlement required')
     routerContinuing=true;routerFrozen=true;admission.pause()
     // 仅补完原幂等账本事务；不通过模型或通用工具派发重放未知效果。
     const operation=(async()=>{
      active();check()
      const receipt=await settle(deepFreeze(structuredClone(args)),{callId:call.id,callEntryId:entryId})
      active();check()
      if(receipt?.dispatchEligible!==false)throw fail('PI_ROUTER_SETTLEMENT_RECEIPT_INVALID')
      store.manager.appendMessage({role:'toolResult',toolCallId:call.id,toolName:call.name,content:[{type:'text',text:JSON.stringify(receipt)}],details:{hostReconciliation:{version:1,packetId:packet.id,callEntryId:entryId,externalEffectsExecuted:false}},isError:false,timestamp:Date.now()})
      await store.commit();active();check()
      return true
     })()
     pending.add(operation)
     void operation.finally(()=>{routerContinuing=false;pending.delete(operation)}).catch(()=>{})
     // 调用方须关闭旧 handle，再由 Pi 从已提交历史重建同一会话。
     return operation
    },
    async routerCommitProof(){
     active();await whenIdle();active();await store.commit();active()
     const entries=store.manager.getEntries(),commit=entries.at(-1)
     if(commit?.type!=='custom'||commit.customType!=='night.commit')throw fail('PI_ROUTER_COMMIT_REQUIRED')
     return {sessionId:id,commitId:commit.id,revision:store.snapshot().revision,nativeEntryCount:entries.length}
    },
    async routerRecoveryProof(handoffId){
     active();routerFrozen=true
     await whenIdle();active();const recoveryHold=await drain('maintenance');active()
     if(bundle.session.pendingMessageCount||bundle.session.isRetrying)throw fail('PI_ROUTER_INPUT_PENDING')
     for(const packetId of admission.pending()){
      active();const packet=admission.lookupPacket(packetId)
      if(packet?.source.kind!=='router-handoff'||packet.source.handoffId!==handoffId)throw fail('PI_ROUTER_RECOVERY_INPUT_UNRESOLVED')
      await admission.cancelInternal(packetId,'router-handoff-recovery')
     }
     active();check();await store.commit();active();await recoveryHold.resume?.();active();routerFrozen=false
     return handle.routerCommitProof()
    },
    async runToolFreeHandoff(packet,validate,{signal,onPrepared}={}){
     active();if(routerContinuing||routerFrozen||maintenanceCount||admission.paused)throw fail('PI_ROUTER_HANDOFF_BUSY')
     routerFrozen=true
     await whenIdle();active();const handoffHold=await drain('maintenance');active();await handoffHold.resume?.();active()
     if(admission.pending().length||bundle.session.pendingMessageCount||bundle.session.isRetrying||bundle.session.isStreaming||bundle.session.agent.state.isStreaming)throw fail('PI_ROUTER_INPUT_PENDING')
     routerFrozen=true
     const tools=bundle.session.getActiveToolNames();bundle.session.setActiveToolsByName([])
     const aborts=[],nativeAbortReasons=new Set()
     const abortRun=()=>{
      const nativeSignal=bundle.session.agent.signal
      // AgentSession may have honoured our earlier preflight abort before
      // our agent_start subscriber runs. Retain that exact run signal identity.
      const collect=()=>{if(signal?.aborted&&nativeSignal?.aborted)nativeAbortReasons.add(nativeSignal.reason)}
      const operation=Promise.resolve(bundle.session.abort()).finally(collect)
      collect()
      aborts.push(operation);void operation.catch(()=>{})
     }
     const unsubscribeAbort=bundle.session.agent.subscribe(event=>{if(event.type==='agent_start'&&signal?.aborted)abortRun()})
     signal?.addEventListener('abort',abortRun,{once:true})
     try{
      signal?.throwIfAborted()
      await publishInternal(packet);active();signal?.throwIfAborted()
      await bundle.deliver(packet.id)
      await whenIdle();active();signal?.throwIfAborted()
      const last=bundle.session.messages.findLast(message=>message.role==='assistant')
      if(last?.stopReason!=='stop'||last.content?.some(item=>item.type==='toolCall'))throw fail('PI_ROUTER_HANDOFF_INCOMPLETE')
      const text=last.content.filter(item=>item.type==='text').map(item=>item.text).join('\n')
      const handoff=await validate(text);active();signal?.throwIfAborted()
      await store.commit();active();signal?.throwIfAborted()
      const commitProof=await handle.routerCommitProof();signal?.throwIfAborted()
      onPrepared?.()
      return {handoff,commitProof}
     }catch(cause){
      // Only our exact SDK cancellation may request strict journal reopening.
      // Never erase request/policy/storage fences, or infer cancellation by name.
      const fences=()=>[bundle.durability.requestFailure,bundle.requestImageFailure,bundle.bridge.policyFailure].filter(Boolean)
      const expected=value=>value===signal?.reason||nativeAbortReasons.has(value)
      let error=cause
      const joined=await Promise.allSettled(aborts)
      const joinsSafe=joined.every(item=>item.status==='fulfilled'||expected(item.reason))
      if(signal?.aborted&&expected(cause)&&joinsSafe&&!bundle.durability.failure&&fences().every(expected))error=signal.reason
      try{
       await whenIdle();check();active()
       if(admission.pending().includes(packet.id))await admission.cancelInternal(packet.id,'router-handoff-preempted')
       const hold=await drain('maintenance');active();await hold.resume?.();active()
       bundle.session.setActiveToolsByName(tools);routerFrozen=false;error.routerSafeToResume=true
      }catch(recoveryError){
       if(signal?.aborted&&error===signal.reason&&expected(recoveryError)&&joinsSafe&&!bundle.durability.failure&&fences().every(expected))error.routerHandoffRecoveryRequired=true
      }
      throw error
     }finally{signal?.removeEventListener('abort',abortRun);unsubscribeAbort()}
    },
    routerResumeAfterHandoffFailure(){active();check();if(maintenanceFailed||admission.paused)throw fail('PI_ROUTER_RECOVERY_BLOCKED');routerFrozen=false},
    runMaintenance(action){
     active()
     if(deliveryContext.getStore()===actor)return Promise.reject(fail('PI_MAINTENANCE_REENTRANT'))
     if(routerContinuing)return Promise.reject(fail('PI_ROUTER_RESUME_BUSY'))
     if(typeof action!=='function')return Promise.reject(new TypeError('Maintenance callback required'))
     if(!maintenanceCount){maintenanceRestore=!admission.paused;maintenanceFailed=false;maintenanceReleases=[]}maintenanceCount++;admission.pause()
     const operation=maintenance.then(async()=>{active();await bundle.session.abort();await whenIdle();active();const proof=await drain('maintenance');if(proof.resume)maintenanceReleases.push(proof.resume);active();const result=await thisFactory.executionContext.run(actor,()=>action(actor));active();await store.commit();active();return result})
     maintenance=operation.catch(()=>{});
     return operation.then(async result=>{maintenanceCount--;if(!maintenanceCount&&!maintenanceFailed&&!closing&&!cancelled){for(const release of maintenanceReleases){active();await release()}active();maintenanceReleases=[];if(maintenanceRestore)admission.resume()}return result},error=>{maintenanceFailed=true;maintenanceCount--;throw error})
    },
    dispose(){if(deliveryContext.getStore()===actor||thisFactory.executionContext.getStore()===actor)return Promise.reject(fail('PI_OFFICIAL_DISPOSE_REENTRANT'));return closePromise??=(async()=>{closing=true;cancelled=true;lifecycle.abort();admission.pause();await maintenance;await bundle.close();await observer?.close();await scope.dispose();unbindNotices?.();unbindInputs?.();unbind?.();disposed=true;detach?.();unsubscribe();deliveryContext.disable();thisFactory.handles.delete(handle)})()},
   }
   this.handles.add(handle)
   actor.input=Object.freeze({enqueue:handle.enqueue,deliver:handle.deliver})
   actor.whenIdle=whenIdle;actor.cancel=cancel;actor.runMaintenance=handle.runMaintenance;actor.dispose=handle.dispose
   options.signal.throwIfAborted()
   await ownerCtx.agents.announce(actor,mode==='resume'?'resume':'startup',options.signal)
   return handle
  }catch(cause){
   if(bundle){closing=true;cancelled=true;lifecycle.abort();try{await bundle.close();await observer?.close();await scope.dispose();unbindNotices?.();unbindInputs?.();unbind?.();disposed=true;detach?.();for(const handle of this.handles)if(handle.actor===actor)this.handles.delete(handle)}catch(cleanupFailure){cause=Object.assign(new AggregateError([cause,cleanupFailure],'Official startup cleanup failed'),{cleanupFailure})}}
   else{try{await scope?.dispose();unbind?.();await store.close()}catch(cleanupFailure){cause=Object.assign(new AggregateError([cause,cleanupFailure],'Official startup cleanup failed'),{cleanupFailure})}}
   throw cause
  }
 }
}
export default OfficialAgentFactory
