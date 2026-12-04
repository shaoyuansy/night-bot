import {createBackgroundCompaction} from './pi-background-compaction.js'
import {observeAdoptedPiCompaction} from './pi-agent-observation.js'
import {compactPiCandidate,snapshotPiCompaction} from './pi-background-candidate.js'
import {bindPiLiveOutput} from './pi-live-output.js'
import {skillCommand} from './pi-skill-command-input.js'
import {bindPiToolCallBatchGuard} from './pi-tool-call-batch.js'
import {bindPiRequestImageBudget} from './pi-request-image-budget.js'
import {createAgentSession} from '@earendil-works/pi-coding-agent'
import {createPiOfficialTools,createOfficialToolContextDelivery} from './pi-official-tools.js'
import {createNightOfficialContext} from './pi-official-context.js'
import {bindOfficialDurability} from './pi-official-durability.js'
import {bindApprovalAudit} from '../native-approval.js'
import {isGlobalRouter} from '../channels/router-identity.js'
import {ROUTER_TOOL_SEARCH,routerDeferredTool,routerTurnToolNames} from './pi-router-tool-loadout.js'

/** Assemble official SDK components with explicit application capabilities.
 * No global/home resources, alternate message model or model loop is installed.
 * The application must durably admit work before calling session.prompt/steer.
 */
export async function createNightOfficialSession({ctx,store,resolved,agentDir,registry,maxParallelToolCalls,admission,createAudit,settingsManager,context={},beforeRequest,filterContext,requestBusinessInput,compactedWorkRecall,prepareActor,beforeStoreClose,resolveResources,deferResources=false,measurePhase=(_phase,run)=>run()}) {
 if(store?.kind!=='pi-native'||!admission||typeof createAudit!=='function')throw new TypeError('Explicit native store and business admission required')
 let resumedInput
 const actorAdmission=Object.fromEntries(['enqueue','has','status','lookupPacket','pending','current'].filter(key=>typeof admission[key]==='function').map(key=>[key,admission[key].bind(admission)]))
 const current=actorAdmission.current
 if(current)actorAdmission.current=()=>requestBusinessInput?.()??(resumedInput===undefined?current():structuredClone(resumedInput))
 Object.defineProperty(actorAdmission,'paused',{enumerable:true,get:()=>admission.paused});Object.freeze(actorAdmission)
 const actor={id:store.id,ctx,admission:actorAdmission,piSession:undefined}
 Object.defineProperty(actor,'id',{value:store.id,enumerable:true,writable:false,configurable:false})
 const sourceAudit=createAudit(actor)
 if(typeof sourceAudit?.flush!=='function')throw new TypeError('Durable business audit capability required')
 let durability,tools,failure
 const fence=cause=>{failure??=cause;tools?.fence(failure);durability?.fence(failure);return failure}
 // Fix the wrapper before approval captures it. NativeTools converts failures
 // into result messages, so the fence must happen here before that conversion.
 const methods={}
 for(const key of ['isLive','isTurnOpen','approvalPolicy','append']){if(typeof sourceAudit[key]!=='function')throw new TypeError('Business audit requires '+key);methods[key]=(...args)=>Reflect.apply(sourceAudit[key],sourceAudit,args)}
 const audit=Object.freeze({...methods,flush:async()=>{if(failure)throw failure;try{await sourceAudit.flush()}catch(cause){throw fence(cause)}}})
 actor.audit=audit
 const unbindApproval=ctx.get('approval')?bindApprovalAudit(actor,audit):()=>{}
 let session,imageBudget,toolBatchGuard,liveOutput,background
 try {
  // Initial permission selection in application setup must see its exact
  // approval capability, before any scoped resource is resolved or tool copied.
  await measurePhase('session-prepare-actor',()=>prepareActor?.(actor))
  if(resolveResources){
   const resources=await measurePhase('session-resolve-resources',()=>resolveResources(actor))
   if(!resources||typeof resources!=='object')throw new TypeError('Explicit official resources required')
   ;({resolved,agentDir,registry,maxParallelToolCalls,settingsManager,context={}}=resources)
  }
  if(!resolved?.modelRuntime||!agentDir||!registry||!settingsManager)throw new TypeError('Explicit model, settings, resources and registry required')
  tools=createPiOfficialTools({registry,owner:actor,businessAudit:audit,maxParallelToolCalls})
  const compactionRole=store.header.runtimeOwner??(store.header.agentPreset==='night-bot-task'?'task':undefined)
  const deferRouterTools=isGlobalRouter(store.header)
  const customTools=tools.customTools.map(tool=>deferRouterTools&&routerDeferredTool(tool.name)?{...tool,exposure:'deferred',defaultActive:false}:tool)
  const names=customTools.map(tool=>tool.name)
  const sdkNames=deferRouterTools?[...names,ROUTER_TOOL_SEARCH]:names
  const bridge=createNightOfficialContext({...context,cwd:store.header.cwd,agentDir,getActor:()=>actor,settingsManager,measurePhase,compactionRole,compactedWorkRecall,hasTools:()=>tools.customTools.length>0,
   ...deferRouterTools?{routerToolSelection:routerTurnToolNames}:{}})
  await bridge.reloadResources()
  await measurePhase('session-sdk-create',async()=>{
   ;({session}=await createAgentSession({cwd:store.header.cwd,agentDir,modelRuntime:resolved.modelRuntime,model:resolved.model,thinkingLevel:resolved.thinkingLevel,settingsManager,resourceLoader:bridge.resourceLoader,sessionManager:store.manager,noTools:'builtin',tools:sdkNames,customTools}))
  })
  actor.piSession=session
  session.agent.toolExecution='parallel'
  if(filterContext){
   const previous=session.agent.transformContext
   session.agent.transformContext=async(messages,signal)=>filterContext(previous?await previous(messages,signal):messages,signal)
  }
  toolBatchGuard=bindPiToolCallBatchGuard(session)
  if(resolved.requestImageLimitsFor)imageBudget=bindPiRequestImageBudget({session,getLimits:resolved.requestImageLimitsFor})
  const stream=session.agent.streamFunction
  session.agent.streamFunction=(model,request,options)=>{
   const configured=resolved.requestOptions??{}
   // Pi clamps output to its remaining context budget before dispatch. A lower
   // application cap may reduce that value, but must never increase it again.
   const maxTokens=configured.maxTokens===undefined?options?.maxTokens:Math.min(configured.maxTokens,options?.maxTokens??configured.maxTokens)
   return stream(model,request,{...options,...configured,...maxTokens===undefined?{}:{maxTokens}})
  }
  durability=bindOfficialDurability({session,store,tools,measurePhase,beforeStoreClose:()=>beforeStoreClose?.(actor),beforeRequest:async(...args)=>{if(failure)throw failure;await beforeRequest?.(actor,...args);if(imageBudget?.failure)throw imageBudget.failure
    if(bridge.policyFailure)throw bridge.policyFailure}})
  liveOutput=bindPiLiveOutput(actor)
  tools.bindContextDelivery(createOfficialToolContextDelivery({session,actor,fence}))
  if(!deferResources){await bridge.refreshResources();await bridge.reloadResources()}
  if(['channel-triage','conversation-router'].includes(store.header.runtimeOwner))background=createBackgroundCompaction({session,store,admission,signal:actor.lifecycle?.signal,commit:()=>durability.commit(),measurePhase,outputReserveTokens:resolved.requestOptions?.maxTokens,getInitialPromptTokens:()=>bridge.estimateInputPromptTokens(),
   onAdopted:(entryId,elapsedMs)=>observeAdoptedPiCompaction(actor,entryId,elapsedMs),
   isHealthy:()=>!failure&&!durability.failure&&!durability.requestFailure&&!bridge.policyFailure&&!imageBudget?.failure,
   // The next agent_start clears a prior per-request rejection. It must not
   // prevent a fresh durable input; permanent durability/policy fences remain.
   isInputHealthy:()=>!failure&&!durability.failure&&!bridge.policyFailure,
   compact:store.header.runtimeOwner==='channel-triage'?({signal})=>compactPiCandidate({snapshot:snapshotPiCompaction(store.manager),cwd:store.header.cwd,resolved:{...resolved,model:session.model,thinkingLevel:session.thinkingLevel},agentDir,settingsManager,signal,role:store.header.runtimeOwner}):undefined,
   onError:()=>ctx.logger?.warn('Background Pi compaction failed; original session retained'),
  })
  return {actor,session,tools,bridge,durability,background,get requestImageFailure(){return imageBudget?.failure},
   async deliver(packetId,options){
    if(typeof admission.deliver!=='function')throw new TypeError('Durable business delivery capability required')
    const result=await admission.deliver(session,packetId,{...options,beforeDeliver:async packet=>{
     if(background&&session.isIdle&&!failure&&!durability.failure)await bridge.recoverInputResources()
     await background?.beforeInput(packet)
     if(!session.isStreaming)tools.beginTurn()
     // Ordinary packets refresh at actual before_agent_start; slash skills need
     // a current loader before Pi expands their command.
     if(skillCommand(packet))await measurePhase('resources-deliver',async()=>{await bridge.refreshResources();await bridge.reloadResources()})
    }}).finally(()=>background?.settled())
    if(imageBudget?.failure)throw imageBudget.failure
    if(bridge.policyFailure)throw bridge.policyFailure
    if(durability.failure)throw durability.failure
    if(durability.requestFailure)throw durability.requestFailure
    if(failure)throw failure
    return result
   },
   async resumeRouterBatch(packet,beforeStart,afterClaim,supplements=[],resumeClaim){
    const content='继续处理未完成的事项'
    const claimContent=''
    // 显式续办包含单独的 checkpoint 领取，不跨此控制边界采用旧候选。
    background?.invalidate()
    await background?.beforeInput([...supplements,{content:claimContent},{content}])
    tools.beginTurn()
    await bridge.refreshResources();await bridge.reloadResources()
    const proof=await beforeStart()
    // 在官方入口可能触发压缩前，先持久消费原失败 checkpoint；它不是业务输入或授权。
    actor.lifecycle.signal.throwIfAborted()
    if(!resumeClaim){
     await session.sendCustomMessage({customType:'night.router-resume-claim',content:claimContent,display:false,details:proof},{triggerTurn:false})
     await durability.commit()
    }
    await afterClaim(proof)
    // 较新真实输入先耐久接纳但不启动推理，取消/延期必须早于恢复动作可见。
    for(const input of supplements){
     actor.lifecycle.signal.throwIfAborted()
     await admission.enqueue(input)
     await session.sendCustomMessage({customType:'night.business-input',content:input.content,display:false,details:{packetId:input.id,source:input.source}},{triggerTurn:false})
    }
    await admission.beforeRequest()
    resumedInput={id:packet.id,messages:structuredClone([packet,...supplements])}
    try{
     actor.lifecycle.signal.throwIfAborted()
     await session.sendCustomMessage({customType:'night.router-resume-turn',content,display:false,details:proof},{triggerTurn:true})
     if(imageBudget?.failure)throw imageBudget.failure
     if(bridge.policyFailure)throw bridge.policyFailure
     if(durability.failure)throw durability.failure
     if(durability.requestFailure)throw durability.requestFailure
     if(failure)throw failure
    }finally{resumedInput=undefined}
   },
   async prompt(...args){
    await background?.beforeInput()
    tools.beginTurn()
    await bridge.refreshResources();await bridge.reloadResources()
    await session.prompt(...args)
    // The official extension runner reports and absorbs handler exceptions.
    // Aborting protects dispatch; returning the typed reason protects the UI.
    if(imageBudget?.failure)throw imageBudget.failure
    if(bridge.policyFailure)throw bridge.policyFailure
    if(durability.failure)throw durability.failure
    if(durability.requestFailure)throw durability.requestFailure
    if(failure)throw failure
   },
   async close(){await background?.close();try{await durability.close()}finally{liveOutput?.close()}imageBudget?.close();toolBatchGuard?.close();unbindApproval()},
  }
 }catch(cause){
  await background?.close();liveOutput?.close();unbindApproval();imageBudget?.close();toolBatchGuard?.close();await session?.abort();await tools?.close();session?.dispose()
  // No SDK execution has been admitted during construction. Preserve any
  // independently owned store for its caller to inspect and close explicitly.
  throw cause
 }
}
