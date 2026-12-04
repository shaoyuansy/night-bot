import {createExternalProgressJobs} from '../../src/channels/router-external-progress.js'
import {withRouterPrinciplesVersion} from '../../src/settings/execution-principles.js'
import {createRouterOutcomeAssessment} from '../../src/channels/router-outcome-assessment.js'
import {crossChannelReplyId,reassessedReplyId} from '../../src/channels/router-task-context.js'
import {routerTaskProgress} from '../../src/channels/router-progress.js'
import {createMessageCorrection} from '../../src/channels/message-correction.js'
import {currentTaskMilestone,taskMilestoneId} from '../../src/tasks/milestone-notification.js'
import {createRouterReadonlyLookups} from '../../src/channels/router-readonly-lookup.js'
import {interruptedTimingEvidence} from '../../src/tasks/observer-durations.js'
import {mapIndependentReads} from '../../src/runtime/parallel-read.js'
import {inspectionVersion,taskInspectionReason,inspectionHoldsExecution,taskProviderFailureLabels} from '../../src/tasks/inspection.js'
import {cancelNotificationBeforeSend} from './notification-delivery.js'
import {bindTaskMaterialPaths,resolveTaskMaterialPaths} from '../../src/tasks/material-paths.js'
import {MAX_TASK_ATTACHMENT_BYTES,MAX_TASK_ATTACHMENT_INLINE_BYTES,TASK_ATTACHMENT_TIMEOUT_MS} from '../../src/tasks/material-limits.js'
import {hashBoundedRegularFile} from '../../src/runtime/bounded-regular-file.js'
import {SessionManager} from '@earendil-works/pi-coding-agent'
import {committedLiveSupplementAdmissions} from '../../src/tasks/input-origin.js'
import {assertPiTaskBackend} from '../../src/runtime/pi-task-backend.js'
import {AsyncLocalStorage} from 'node:async_hooks'
import {agentObservationSchema} from '../../src/runtime/pi-agent-observation.js'
import {TaskArchives} from '../../src/tasks/archive.js'
import {freezeSingleTaskFiles,reportedWorkFile} from '../../src/tasks/delivery.js'
import {createSingleTaskSessions,historicalTaskResultEvidence} from '../../src/tasks/single-session.js'
import {routerHandoffTaskInput} from '../../src/tasks/execution-context.js'
import {createTaskEffectReconciliation,taskEffectReconciliationIdentity,taskEffectDigest,effectReconciliationAuditKinds} from '../../src/tasks/effect-reconciliation.js'
import {readTaskEffectScope} from '../../src/tasks/effect-scope.js'
import {createObserverAlertPages} from './observer-alert-pages.js'
import {createObserverGroupPages} from './observer-group-pages.js'
import {retiredSourceOwnership} from './coordination-retirement.js'
import { deliverTaskNotification, recallTaskOperatorNotification, retryTaskNotification, taskNotificationRecovery } from './notification-delivery.js'
import { inspectInvestigatedNativeFailure } from './dynamic-operation-readback.js'

import { inspectIsolatedHostRestart } from './dynamic-operation-readback.js'

import { hasRestartIsolation } from './native-restart-isolation.js'

import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, lstat, link, unlink } from 'node:fs/promises'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { openDynamicTaskStore, ingressTimestamp, needsHistoricalTaskClosure, pendingTaskHumanReview, taskHumanWait } from './dynamic-task-store.js'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import {setTimeout as delay} from 'node:timers/promises'
import { readExecutionResourceCatalog, createExecutionResourceCatalog } from './execution-resource-catalog.js'
import { taskSessionModelSelection, taskModelConfig, taskModelSelection } from './task-model-config.js'
import {roleModelSelection} from '../../src/role-models.js'
import { createStartupMetrics, createCloseObservation, observeClose } from './startup-metrics.js'
import { createTaskSessionObservability, createTaskObservationQueue } from './task-session-observability.js'
import { activeFixedUnits, fixedTopicIds, fixedUnitRequestId, platformScheduleSessionId, platformScheduleOutboundId } from './fixed-topics.js'
import {dayCutoff,inDay,localStamp,shiftDay} from '../../src/work-log/calendar.js'
import {collectRouterDay} from '../../src/work-log/router-evidence.js'
import {curateDailyKnowledge} from '../../src/work-log/knowledge-curation.js'
import {workLogSecrets} from '../../src/work-log/redaction.js'
import {taskDayEvents} from '../../src/work-log/task-evidence.js'
import {ROUTER_SELF_CHECK_INTERVAL,selfCheckTaskScope} from '../../src/channels/router-self-check.js'
import {GLOBAL_ROUTER_SCOPE,GLOBAL_ROUTER_SESSION,openGlobalRouterLifecycle} from '../../src/channels/global-router.js'
import {openRouterLifecycle} from '../../src/channels/router-lifecycle.js'
import {registerResidentRouterTools,residentOperationId} from '../../src/channels/resident-router-business.js'
import {createPlatformSchedules} from './platform-schedule.js'
import {platformTaskPage} from './fixed-topics.js'
import { resolveTaskArtifactScope } from './task-artifact-scope.js'
import { buildReplyReviewCandidates } from './decision.js'
import { resolveTopicMessages, topicSourceEntries, stableId, fingerprint, replyTopicForMessage, canonicalReplyTopic, topicDecisionCoversEntry } from './topic-model.js'
import { ingestTaskResidentMessage, projectTaskNotification, stableTaskResourceIdentity, mergeTaskResources, taskBoardState, messageProcessingSources } from './task-message-projections.js'
import { taskWorkspace, taskDirectories, taskFilePath, checkedTaskDirectory, taskWorkspaceReady, assertTaskWorkspaceReady, initializeTaskDirectories } from './session-workspaces.js'
import {conversationNotificationRouting,finalConversationNotificationRouting,prepareConversationNotification,notificationAudience,conversationMessageActorId,withoutAttachmentPromise,skippedOversizedAttachment,foregroundNotificationOrder} from './group-notification.js'
import {assertConversationReply,assertNoConversationReplySecrets,replyInternalId,conversationQuote} from '../../src/channels/message-safety.js'
import { taskExecutionContext } from './execution-context.js'
import { assertTaskContextSemantics } from './task-input-contract.js'
import { projectTaskTimeline, readTaskLifecycle } from './task-execution-timeline.js'
import { createTaskArtifactFiles,openTaskWorkFile } from './task-artifact-files.js'
import { parseSharedDirective,sharedKnowledgePublicationRequested,sharedImportRequested } from '../../src/shared-resources/store.js'
import {openAsyncSharedResources} from '../../src/shared-resources/async-store.js'
import { withTaskFileNotifications } from './task-final-delivery.js'
export { taskExecutionContext } from './execution-context.js'

const hash = value => createHash('sha256').update(JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item)).digest('hex')
const fail = code => { throw Object.assign(new Error(code), { code }) }
function channelReplyReceipt(notification){
  const {id,state,attachmentSizeNotice:max}=notification
  return {id,state,...max?{attachments:{status:'oversized-not-sent',maxBytes:max,
    omittedCount:notification.payload.artifactFiles.filter(file=>file.artifact.size>max).length}}:{}}
}
const clean = value => JSON.parse(JSON.stringify(value))
const validMaterialFile = file => file && typeof file.name === 'string' && file.name.length > 0 && file.name.length <= 255
  && !file.name.includes(String.fromCharCode(92)) && !/[/\x00-\x1f\x7f]/u.test(file.name) && file.name !== '.' && file.name !== '..'
  && typeof file.mediaType === 'string' && file.mediaType.length <= 128 && /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/iu.test(file.mediaType)
const string = { type: 'string' }
const texts = { type: 'array', items: string }
// 后端属于执行身份；缺省的历史执行始终是 DSH，不跟随当前配置迁移。
const executionBackend = execution => execution.definition?.executionBackend ?? 'dsh'
export function executionProgressDue(execution, now = Date.now()) {
  const last = Date.parse(execution.progressReview?.checkedAt ?? execution.updatedAt)
  return execution.status === 'running' && !execution.drained && !execution.recovering && !execution.cancelRequested
    && Number.isFinite(last) && now - last >= 10 * 60 * 1000
}
export const dynamicExecutionOutputSchema = { type: 'object', properties: {
  status: { type: 'string', enum: ['completed','blocked','needs_input'] }, summary: { type: 'string' },
  evidence: texts, limitations: texts, artifacts: texts, question: string,
}, required: ['status','summary','evidence','limitations','artifacts'], additionalProperties: false }
const drainDiagnostic = (error, depth = 0) => ({
  code: String(error?.code ?? 'execution_drain_failed'), message: String(error?.message ?? error).slice(0, 2000),
  ...(typeof error?.phase === 'string' ? { phase: error.phase } : {}),
  ...(error?.cause && depth < 4 ? { cause: drainDiagnostic(error.cause, depth + 1) } : {}),
})
/** All model decisions pass through this Host boundary. No workflow catalog or staged plan exists here. */
function abortableMaterialRead(promise,signal){
  if(!signal)return promise
  const {promise:abort,reject}=Promise.withResolvers()
  const cancel=()=>reject(signal.reason)
  signal.addEventListener('abort',cancel,{once:true})
  if(signal.aborted)cancel()
  return Promise.race([promise,abort]).finally(()=>signal.removeEventListener('abort',cancel))
}

export async function openTaskSessionService({ ctx, config, legacy, residentStore, notifications, readMessage, readResource, readMentioned,
  taskSessions: suppliedTaskSessions, executionSessions: rejectedExecutionSessions, claudeExecutionSessions: rejectedClaudeExecutionSessions,
  store: suppliedStore, startupObserver, closeObserver } = {}) {
  const hostAgents=typeof ctx.get==='function'?ctx.get('agents'):ctx.agents
  if(hostAgents?.currentInitiator?.()!==undefined)fail('TASK_SESSION_HOST_CONTEXT_REQUIRED')
  if(!ctx.get?.('officialAgentFactory'))fail('TASK_OFFICIAL_FACTORY_REQUIRED')
  if(rejectedExecutionSessions!==undefined||rejectedClaudeExecutionSessions!==undefined)fail('TASK_SPLIT_EXECUTION_REMOVED')
  // Capture the trusted service startup context. Accepted SQL-backed work must
  // not inherit the initiating model actor's revocable filesystem capability.
  const hostScheduler=AsyncLocalStorage.snapshot()
  const closeTrace = createCloseObservation(closeObserver)
  const startup = createStartupMetrics(startupObserver)
  if (!config?.dbPath || !config?.instanceId) fail('TASK_SESSION_CONFIGURATION_REQUIRED')
  taskSessionModelSelection({}, config.model, config.provider)
  taskModelConfig(config)
  for (const value of [config.maxConcurrentExecutions, config.maxConcurrentTasks, legacy.getAgentConfig().maxConcurrentTasks]) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 1 || value > 50)) fail('TASK_SESSION_CONCURRENCY_INVALID')
  }
  assertPiTaskBackend(config)
  const readConcurrency=()=>ctx.get('officialAgentFactory')?.parallelReadLimit??1
  const root = resolve(config.workspaceDir ?? residentStore.getTaskWorkspaceDir?.() ?? legacy.getAgentConfig().workspaceDir)
  await mkdir(dirname(config.dbPath), { recursive: true })
  const store = suppliedStore ?? await openDynamicTaskStore({ dbPath: config.dbPath, instanceId: config.instanceId,
    initialize: config.initialize === true, migrate: config.migrate === true, ingressEpoch: config.ingressEpoch, webActorId: config.webActorId, ownerActorId: config.ownerActorId,
    resourceCatalog: await readExecutionResourceCatalog(root), startupObserver,
    privateFileRecipient: source => ctx.get('channels')?.privateFileRecipient(source) })
  try {
    createExecutionResourceCatalog(await store.query({ kind: 'resource.catalog' }))
  } catch (error) {
    if (!suppliedStore) await store.close()
    throw error
  }
  const deliveryFiles = createTaskArtifactFiles({ root: join(root, 'delivery-files'),maxSharedFileBytes:Number.MAX_SAFE_INTEGER,getTaskDirectories:async taskId=>taskDirectories(root,taskId,{task:await requireTask(taskId)}) })
  const sharedPath=ctx.get('runtimePaths')?.state
  const shared=sharedPath&&dirname(resolve(config.dbPath))===resolve(sharedPath)
    ?await openAsyncSharedResources({dbPath:join(sharedPath,'shared-resources.sqlite'),instanceId:config.instanceId}):undefined
  const forwardedPrefix='shared-resource-forward:'
  async function checkSharedSend(notification,artifact){
    const requestId=artifact?.platformSource?.requestId
    if(!requestId?.startsWith(forwardedPrefix))return
    const scope=artifact.platformSource
    try{
      if(!shared||scope.groupId!==notification.payload.conversationId)fail('SHARED_FORBIDDEN')
      const principal=await shared.verifyForwardReceipt(requestId,{conversationId:scope.groupId,sourceId:scope.sourceId,version:scope.messageVersion,sha256:artifact.sha256})
      await sharedCurrentSource(scope.sourceId,scope.groupId,principal,scope.messageVersion)
      await shared.verifyForwardReceipt(requestId,{conversationId:scope.groupId,sourceId:scope.sourceId,version:scope.messageVersion,sha256:artifact.sha256})
    }catch{cancelNotificationBeforeSend()}
  }
  function scheduleNotificationCancelled(notification){
    if(!['platform-reply','fixed-topic-reply'].includes(notification.kind))return false
    const id=notification.payload.deliveryId??notification.id
    return residentStore.listPlatformSchedules(notification.payload.conversationId).some(binding=>binding.managementKey&&
      (id===platformScheduleOutboundId(binding.requestId)||id.startsWith(binding.requestId+':')&&id.endsWith('-scheduled-delivery')))
  }
  const directChannelNotice=notification=>['schedule-reply','cross-channel-reply'].includes(notification.kind)
  const originalNotifications=notifications
  notifications={...notifications,canDisclose:notification=>directChannelNotice(notification)?!!ctx.get('channels').deliveryEnvelope(notification)&&ctx.get('channels').canDeliver(notification):ctx.get('channels').deliveryEnvelope(notification)?ctx.get('channels').canDeliver(notification):originalNotifications.canDisclose?originalNotifications.canDisclose(notification):true,send:async notification=>{
    // 来源只从 Host 账本取得；不改冻结 payload，也不接受模型提供的公开标记声明。
    const p=notification.payload,source=p.sourceId?await store.query({kind:'source.get',sourceId:p.sourceId}):null,ref=p.sourceRef
    const replySourceText=source&&source.groupId===p.conversationId&&source.version===p.sourceVersion
      &&ref?.messageId===source.messageId&&ref.messageVersion===source.version&&ref.actorId===source.actorId
      &&!source.authorizationRevoked&&!source.triageHold&&!source.archiveRestoreHold?source.text:undefined
    const outgoing={...notification,replySourceText}
    if(scheduleNotificationCancelled(notification))cancelNotificationBeforeSend()
    for(const file of p.artifactFiles??[])await checkSharedSend(notification,file.artifact)
    return directChannelNotice(notification)||ctx.get('channels').deliveryEnvelope(outgoing)?ctx.get('channels').transportCall('send',outgoing):originalNotifications.send(outgoing)
  },readback:notification=>directChannelNotice(notification)||ctx.get('channels').deliveryEnvelope(notification)?ctx.get('channels').transportCall('readback',notification):originalNotifications.readback(notification),sendFile:async(notification,file)=>{if(scheduleNotificationCancelled(notification))cancelNotificationBeforeSend();await checkSharedSend(notification,notification.payload.artifact);return ctx.get('channels').deliveryEnvelope(notification)?ctx.get('channels').transportCall('sendFile',notification,file):originalNotifications.sendFile?.(notification,file)},readbackFile:notification=>ctx.get('channels').deliveryEnvelope(notification)?ctx.get('channels').transportCall('readbackFile',notification):originalNotifications.readbackFile?.(notification)}
  notifications = withTaskFileNotifications(notifications, deliveryFiles)
  const inflightTasks = new Map(), inflightExecutions = new Map(), inflightGroups = new Map(), inflightNotifications = new Map()
  let nativeDws, residentRouter, readonlyLookups
  const admissions = new Map(), admissionHolds = new Set(), admissionGroups = new Map(), targetCommands = new Map()
  const materializationFlights = new Map()
  const sourceProjections = new Set(), notificationSends = new Set(), notificationReadbacks = new Set()
  const routerLiveDeliveries = new Map()
  const failures = new Map(), taskSlots = new Set(), messageRecoveryFlights = new Set()
  const pendingDialogue = task => task.dialogue?.some(item => !item.reply&&!item.replyError)
  const taskAdmissionReady = task => task && !task.archivedAt && task.status === 'active' && task.control === 'active'
    && taskWorkspaceReady(task) && (!task.milestoneDeliveryPending || pendingDialogue(task))
    && !inspectionHoldsExecution(task) && task.dependenciesReady !== false
    && !task.effectReconciliations?.some(row => row.state === 'prepared')
  const taskLimit = () => legacy.getAgentConfig().maxConcurrentTasks ?? config.maxConcurrentTasks
  const taskCapacityAvailable = taskId => taskSlots.has(taskId) || taskSlots.size < (taskLimit() ?? Infinity)
  const reserveTask = taskId => taskCapacityAvailable(taskId) && (taskSlots.add(taskId), true)
  const retryReady = id => {
    // Only the retired execution driver wrote dynamic_operations. Official Single
    // effects use native typed receipts; retained SQL rows never authorize replay.
    if([...operationCache.values()].some(operation=>operation.taskId===id)){
      failures.set(id,{id,code:'TASK_LEGACY_OPERATION_REVIEW_REQUIRED'})
      return false
    }
    const task = taskCache.get(id), recovery = task?.providerRecovery
    if(recovery&&recovery.requirementRevision===task.requirementRevision)return false
    if (recovery) return recovery.requirementRevision !== task.requirementRevision
      || !!recovery.nextAttemptAt && Date.parse(recovery.nextAttemptAt) <= Date.now()
    return (failures.get(id)?.retryAfter ?? 0) <= Date.now()
  }
  let closed = false, closingService, recovering, scheduling, scheduleRequested = false, timingBackfilled = false
  let notificationScan, notificationScanRequested = false
  const notificationTransportRetryAt = new Map()
  let sourceProcessingRevision = 0
  let observerGroupPage
  const sourceHeldNotifications = new Map()
  const query = (kind, args = {}) => store.query({ kind, ...args })
  if((await query('execution.list')).length)fail('TASK_SPLIT_EXECUTION_DATA_UNSUPPORTED')
  const archives=new TaskArchives({paths:ctx.get('runtimePaths'),store,routes:ctx.get('taskSessionRoutes'),onSuccess:taskId=>failures.delete('task-archive:'+taskId),onFailure:(taskId,error)=>{failures.set('task-archive:'+taskId,{id:taskId,code:error.code??'TASK_ARCHIVE_CAPTURE_FAILED'});ctx.logger?.warn?.('task archive '+taskId+': '+(error.code??'TASK_ARCHIVE_CAPTURE_FAILED'))}})
  const responsibilityFor=()=>''
  const reflection=ctx.get?.('reflection')
  let dailyMaintenanceFlight,dailyTasksReviewFlight,dailyKnowledgeFlight
  const dailyKnowledgeShutdown=new AbortController()
  let nextSelfCheckAt=0,selfCheckFlight,plannedSelfCheckFlight,plannedSelfCheckTimer,plannedSelfCheckDirty=false
  const plannedSelfCheckChanges=new Set(['router.plan','router.settle','router.task-action','router.task-close','router.task-delivered',
    'router.schedule.continue','router.self-check.continue','router.external-progress.follow-up','router.external-progress.put',
    'router.external-progress.remove','router.external-progress.claim','router.external-progress.finish','task.control','task.reopen',
    'task.revise','task.supplement','task.claim','task.wait','task.complete','task.drained'])
  const stopReflection=config.globalRouter===true?undefined:reflection?.attachStore(store,{ownerActorId:config.ownerActorId,responsibilityFor,onReview:archives?(taskId,report)=>archives.recordReview(taskId,report):undefined,model:{provider:config.provider,model:config.model,...config.reasoningEffort?{reasoningEffort:config.reasoningEffort}:{}}})

  if (residentStore.retireIndependentCoordination)
    await residentStore.retireIndependentCoordination(await query('coordination.retirement'))
  const taskCache = new Map(), operationCache = new Map(), notificationCache = new Map(), executionCache = new Map()

  const refreshTasks = async () => { taskCache.clear(); for (const task of await query('task.list')) taskCache.set(task.taskId, topicTaskView(task)) }
  function topicTaskView(task) { return { ...task, state: task.status === 'completed' ? 'completed' : task.control === 'cancelled' ? 'closed' : task.control === 'paused' || task.drained ? 'waiting' : 'running', inputVersion: task.requirementRevision, runSequence: task.runSequence ?? 1, topicRefs: task.topicRefs ?? [], appliedOperations: task.appliedOperations ?? [], acceptanceCriteria: task.requirements ?? [], taskPromptRefs: [] } }
  async function initializeNewTaskWorkspace(task) {
    if(closed&&!admissionHolds.has(task.taskId))fail('TASK_SESSION_CLOSED')
    if(!task.workspaceInitialization)return
    const {creationCommandId,sessionId}=task.workspaceInitialization,binding={taskId:task.taskId,creationCommandId,sessionId}
    const begin=await store.command({id:creationCommandId+':workspace-begin',kind:'task.workspace.begin',args:binding})
    if(begin.replayed)throw Object.assign(new Error('TASK_WORKSPACE_INITIALIZATION_NO_REPLAY'),{code:'TASK_WORKSPACE_INITIALIZATION_NO_REPLAY'})
    let failure,observation
    try {observation=await hostScheduler(()=>initializeTaskDirectories(root,begin.result.task))}catch(error){failure=error}
    // finish 的提交错误不得改写为另一终态；原 initializing 保留为不确定且禁重放。
    try{
      await store.command({id:creationCommandId+':workspace-finish',kind:'task.workspace.finish',args:{...binding,state:failure?'failed':'ready',...(failure?{code:failure.code??'TASK_WORKSPACE_INITIALIZATION_FAILED',...(failure.nativeResources?{nativeResources:failure.nativeResources}:{}),...(failure.api?{nativeFailure:{api:failure.api,win32Code:failure.win32Code}}:{})}:{observation:observation.native})}})
    }catch(commitError){
      const error=new AggregateError([...(failure?[failure]:[]),commitError],'Task workspace initialization finish is uncertain')
      error.code='TASK_WORKSPACE_INITIALIZATION_COMMIT_UNCERTAIN'
      error.nativeResources=failure?.nativeResources??observation?.native?.nativeResources
      throw error
    }
    if(failure)throw failure
  }
  const workScope=task=>task?.metadata?.routerOwned?query('router.work-scope',{taskId:task.taskId}):Promise.resolve(task?.groupId)
  const targetCommandKinds=new Set(['source.record','source.record-direct','source.acceptHistory','task.create','task.reopen','task.revise','task.supplement','task.claim','task.dialogue.add','task.peer.send','task.peer.request','router.plan','router.task-action','router.inbox-link','router.materials.submit','router.operator.enqueue','router.operator.reply','router.follow-up.enqueue','router.schedule.bind','router.schedule.revoke','router.schedule.continue','router.historical-review.channel-start','notification.prepare','notification.start'])
  const command = async (kind,args,id) => {
    if(!targetCommandKinds.has(kind))return commitCommand(kind,args,id)
    const groupId=args.groupId??args.conversationId??args.source?.groupId??args.conversation?.conversationId??args.payload?.conversationId??(args.binding?.taskId?(await query('task.get',{taskId:args.binding.taskId}))?.groupId:undefined)??taskCache.get(args.taskId)?.groupId??(args.taskId?(await query('task.get',{taskId:args.taskId}))?.groupId:undefined)??(args.notificationId?(notificationCache.get(args.notificationId)??await query('notification.get',{notificationId:args.notificationId}))?.payload?.conversationId:undefined)
    ctx.get('channels').assertGroupTarget(groupId)
    const flight={};targetCommands.set(flight,groupId)
    try{return await commitCommand(kind,args,id,groupId)}finally{targetCommands.delete(flight)}
  }
  const commitCommand = async (kind, args, id, targetGroup) => {
    if(closed&&(kind==='router.plan'||kind==='task.create'&&!admissionHolds.has(args.taskId)))fail('TASK_SESSION_CLOSED')
    if(kind.startsWith('execution.'))fail('TASK_SPLIT_EXECUTION_REMOVED')
    let clarification = kind === 'notification.prepare' && args.kind === 'routing-clarification' ? args.payload : undefined
    if (kind === 'notification.start') {
      const notification = notificationCache.get(args.notificationId) ?? await query('notification.get', { notificationId: args.notificationId })
      if (notification?.kind === 'routing-clarification') clarification = notification.payload
    }
    const settledEvents=kind==='router.settle'?await query('router.inbox',{conversationId:args.conversationId,eventIds:args.eventIds}):[]
    const commandId=id??`${kind}:${randomUUID()}`
    const persist = values => {if(targetCommandKinds.has(kind))ctx.get('channels').assertGroupTarget(targetGroup);return store.command({id:commandId,kind,args:clean(values)})}
    const commit = () => args.assessmentRef&&!args.assessmentRef.advisory?withRouterPrinciplesVersion(ctx.get('runtimePaths'),version=>{
      if(kind==='router.settle')return persist({...args,livePrinciplesVersion:version})
      if(version!==args.assessmentRef.principlesVersion)fail('ROUTER_OUTCOME_ASSESSMENT_STALE')
      return persist(args)
    }):persist(args)
    // 发送许可与待判版本在同一群锁内线性化；缓存/出箱投影必须留在锁外。
    let receipt
    if (clarification) {
      const p = clarification, fact = p.fact
      receipt = await residentStore.withRoutingHold({ groupId: p.conversationId, messageId: p.sourceMessageId,
        messageVersion: p.sourceVersion, epoch: residentStore.getGroup(p.conversationId)?.messages.find(message => message.messageId === p.sourceMessageId)?.routingHold?.epoch, commit: () => {
          assertRoutingClarification(p, args.notificationId)
          if (kind === 'notification.start') args = { ...args, routingHold: { messageVersion: fact.messageVersion, epoch: fact.epoch, reviewFingerprint: fact.reviewFingerprint } }
          return commit()
        } }).catch(error => {
          if (kind === 'notification.start' && ['topic_routing_hold_stale', 'routing_clarification_stale'].includes(error.code ?? error.message))
            throw Object.assign(error, { code: 'DYNAMIC_NOTIFICATION_SOURCE_PENDING' })
          throw error
        })
    } else receipt = await commit()
    const creating=kind==='task.create'||kind==='router.plan',workspaceFailures=[]
    const createdTasks=creating?(receipt.result?.tasks??(receipt.result?.task?[receipt.result.task]:[])):[]
    if(creating){
      for(const created of createdTasks){
        const creationId=kind==='router.plan'?commandId+':'+created.taskId:commandId
        // Router action 幂等可由新 commandId 返回旧结果；不能仅看外层 replayed。
        if(!receipt.replayed&&created.workspaceInitialization?.creationCommandId===creationId)try{
          if(kind==='router.plan')await admitTask(created.taskId,()=>initializeNewTaskWorkspace(created))
          else await initializeNewTaskWorkspace(created)
        }catch(error){
          const diagnostic={id:created.taskId,code:error.code??'TASK_WORKSPACE_INITIALIZATION_FAILED',...(error.nativeResources?{nativeResources:error.nativeResources}:{}),...(error.api?{nativeFailure:{api:error.api,win32Code:error.win32Code}}:{})}
          Object.defineProperty(diagnostic,'cause',{value:error})
          failures.set('task-workspace:'+created.taskId,diagnostic)
        }
        const current=await query('task.get',{taskId:created.taskId})
        if(!taskWorkspaceReady(current))workspaceFailures.push({taskId:current.taskId,...current.workspaceInitialization})
        else failures.delete('task-workspace:'+current.taskId)
      }
      // 仅更新本次返回投影，不回写已提交的创建收据快照。
      receipt={...receipt,result:{...receipt.result,...(receipt.result?.task?{task:await query('task.get',{taskId:receipt.result.task.taskId})}:{}),
        ...(receipt.result?.tasks?{tasks:await Promise.all(receipt.result.tasks.map(task=>query('task.get',{taskId:task.taskId})))}:{})}}
    }
    if(!receipt.replayed&&plannedSelfCheckChanges.has(kind)
      &&(kind!=='router.settle'||settledEvents.some(event=>event.kind==='router.self-check'||event.kind==='router.self-check.completed')))refreshPlannedSelfCheck()
    if(kind==='router.plan'&&receipt.result?.peerWake&&!receipt.replayed)dispatchPeer(receipt.result.peerWake)
    if(kind==='router.settle'&&!receipt.replayed)for(const taskId of receipt.result?.peerDecisionTaskIds??[])
      void hostScheduler(()=>kickTask(taskId)).catch(()=>{})
    const archiveTaskIds=new Set([...(receipt.result?.tasks??[]).map(task=>task.taskId),receipt.result?.task?.taskId??receipt.result?.operation?.taskId??receipt.result?.notification?.taskId??(kind==='router.materials.complete'?receipt.result?.materials?.taskId:undefined)??args.binding?.taskId??args.taskId].filter(Boolean))
    if(archives)for(const taskId of archiveTaskIds){
      const current=await query('task.get',{taskId})
      if(!current||!taskWorkspaceReady(current))continue
      // The execution registers its journal route before opening it. The claim
      // only needs to request a snapshot; the archive worker validates its own paths.
      if(kind==='task.claim'){archives.schedule(taskId);continue}
      try{await archives.register(current);archives.schedule(taskId)}catch(error){archives.errors.set(taskId,error.code??'TASK_ARCHIVE_NOT_READY');archives.onFailure(taskId,error);receipt.archiveMaintenance={pending:true,taskId,code:error.code??'TASK_ARCHIVE_NOT_READY'}}
    }
    if(receipt.completionEvent&&config.globalRouter!==true)ctx.get?.('reflection')?.scan()
    observerGroupPage?.sourceChanged(receipt.result?.source ?? args.source)
    for(const row of receipt.result?.dispositions??[]){const source=await query('source.get',{sourceId:row.sourceId});observerGroupPage?.sourceChanged(source)}
    for(const event of settledEvents)if(event.source)observerGroupPage?.sourceChanged(event.source)
    if(receipt.result?.assessmentConversationId)void kickGroup(receipt.result.assessmentConversationId,{foreground:true}).catch(error=>recordRouterFailure(receipt.result.assessmentConversationId,error))
    for(const id of receipt.result?.reuseConversations??[])void kickGroup(id).catch(error=>recordRouterFailure(id,error))
    if(kind==='router.historical-review.channel-start'){
      for(const id of receipt.result?.scopes??[])void kickGroup(id).catch(error=>recordRouterFailure(id,error))
    }
    // 幂等收据保存的是当时快照；通知当前态须独立回读，不能用旧 prepared 覆盖已送达缓存。
    if (receipt.replayed && receipt.result?.notification)
      receipt.result.notification = await query('notification.get', { notificationId: receipt.result.notification.id })
    if (receipt.result?.execution) executionCache.set(receipt.result.execution.executionId,
      await query('execution.get', { executionId: receipt.result.execution.executionId }))

    if (receipt.result?.operation) operationCache.set(receipt.result.operation.id ?? receipt.result.operation.operationId, receipt.result.operation)
    // 人工结清是复合事务，只返回任务；从账本刷新其中已结清的操作，避免残留 unknown 告警。
    if (kind === 'task.human.resolve-failures') for (const resolution of args.resolutions) {
      const operation = await query('operation.get', { operationId: resolution.operationId })
      operationCache.set(operation.id ?? operation.operationId, operation)
    }
    if (receipt.result?.notification) {
      const previous=notificationCache.get(receipt.result.notification.id), notification=receipt.result.notification
      notificationCache.set(notification.id,notification)
      nativeDws?.notificationChanged(notification)
      if(observerGroupPage)for(const item of [previous,notification].filter(Boolean))
        for(const value of [item.receipt,item.ack])observerGroupPage.sourceChanged({groupId:item.payload?.conversationId,messageId:receiptMessageId(value)})
    }
    if (receipt.result?.notification) await projectTaskNotification({ residentStore, notification: receipt.result.notification })
    if (receipt.result?.task) taskCache.set(receipt.result.task.taskId, topicTaskView(receipt.replayed?await query('task.get',{taskId:receipt.result.task.taskId}):receipt.result.task))
    for(const task of receipt.result?.tasks??[])taskCache.set(task.taskId,topicTaskView(receipt.replayed?await query('task.get',{taskId:task.taskId}):task))
    for(const notification of receipt.result?.notifications??[]){notificationCache.set(notification.id,notification);await projectTaskNotification({residentStore,notification})}
    // 已存在的巡检交给恢复路径按账本退避，不用空操作重新调度。
    if(kind!=='task.historical-close'&&(kind!=='task.inspect'||receipt.result?.inspected&&!receipt.replayed)&&residentRouter&&receipt.result?.task){
      const scope=await workScope(receipt.result.task)
      if(scope)void hostScheduler(()=>residentRouter.schedule(scope,{foreground:!receipt.replayed&&(kind==='task.complete'||kind==='task.wait'&&args.action==='blocked'||kind==='task.inspect'&&receipt.result.inspected)})).catch(error=>recordRouterFailure(scope,error))
    }
    for (const fact of receipt.topicFacts ?? receipt.result?.topicFacts ?? []) {
      if (fact.state === 'unbound') failures.set(`topic-fact:${fact.id}`, { id: fact.taskId, code: 'TOPIC_FACT_REPLY_BINDING_MISSING' })
      else if (fact.state === 'pending' && !closed) void kickGroup(fact.groupId, true).catch(error => {
        failures.set(`topic-fact:${fact.id}`, { id: fact.taskId, code: error.code ?? error.message })
      })
    }
    // 原效果终态可能晚于会话退出；释放后直接提升持久队列，不等待恢复定时器。
    if(['notification.delivered','notification.reconcile','notification.receipt'].includes(kind)&&receipt.result?.notification?.state==='delivered'&&receipt.result.notification.payload.milestoneTaskId)void schedulePending()
    if(kind==='router.evaluate'&&receipt.result?.dependency?.state==='satisfied')void hostScheduler(()=>schedulePending())
    if (['execution.drained', 'execution.cancel', 'task.control', 'task.revise', 'task.reopen'].includes(kind)
      || kind.startsWith('operation.') && ['succeeded', 'failed', 'cancelled'].includes(receipt.result?.operation?.state)) void schedulePending()
    // 持久通知已可发送，无需等待协调规划、其他群恢复或下个轮询周期。
    if (kind === 'source.processingCompleted' && !receipt.replayed) sourceProcessingRevision++
    if (!closed && (receipt.result?.notification?.state === 'prepared'
      || kind === 'source.processingCompleted' && !receipt.replayed)) void deliverNotifications().catch(error => {
      ctx.logger?.warn?.(`notification scan: ${error.code ?? error.message}`)
    })
    if(workspaceFailures.length){
      void hostScheduler(()=>schedulePending())
      throw Object.assign(new Error('TASK_WORKSPACE_NOT_READY'),{code:'TASK_WORKSPACE_NOT_READY',committed:true,tasks:workspaceFailures})
    }
    return receipt
  }
  await startup.measure('task-service.cache', async () => {
    await refreshTasks()
    await disableSingleProviderRetries()
    for (const item of await query('operation.list')) operationCache.set(item.id ?? item.operationId, item)
    for (const item of await query('notification.list')) notificationCache.set(item.id, item)
    for (const item of await query('execution.list')) executionCache.set(item.executionId, item)
  })
  async function disableSingleProviderRetries(){

    for(const task of await query('task.list'))if(task.providerRecovery&&!task.archivedAt&&task.status==='active'&&!task.effectReconciliations?.some(row=>row.state==='prepared')&&!ctx.agents.get(task.sessionId)&&!inflightTasks.has(task.taskId)){
      if(!task.providerRecovery.hostRetryDisabled)await command('task.provider-retry-disabled',{taskId:task.taskId},'pi-disable-host-retry:'+hash([task.taskId,task.providerRecovery]))
      failures.set(task.taskId,{id:task.taskId,code:'TASK_PI_HOST_RETRY_DISABLED'})
    }
  }
  const dwsObserverOptions={ operations: operationCache, residentStore, notificationCache,
    querySendStatus: notifications?.querySendStatus, warn: error => ctx.logger?.warn?.(`channel receipt: ${error.code ?? error.message}`) }
  nativeDws=ctx.get('channels').createOperationObserver(dwsObserverOptions)
  await nativeDws.recover()
  // Prior Night business failures remain visible; a code change never authorizes another model run.
  const recoveryCandidates = [...taskCache.values()].filter(task => !task.archivedAt && task.status === 'active' && task.control === 'active'
    && task.drained && !task.lastDecision?.question && (task.lastDecision?.action === 'blocked'
      && task.lastDecision.limitations?.includes('TASK_SESSION_NO_SUBMISSION')
      || task.lastDecision?.action === 'wait'
      && [...operationCache.values()].some(operation => operation.taskId === task.taskId && operation.state === 'unknown')))
  const receiptMessageId = value => value?.messageId ?? value?.messageRef?.openMessageId ?? value?.sendReceipt?.messageId ?? value?.result?.messageId ?? value?.result?.openMessageId
  const isOwnNotification = message => {
    if (!message.messageId) return false
    // Account, the generic DWS flag, quote and body do not identify this plugin's send.
    // Reuse both durable outbound projections and current exact send acknowledgements.
    if (residentStore?.getGroup(message.groupId)?.outbox.some(item => item.deliveredMessageId === message.messageId)) return true
    return [...notificationCache.values()].some(item => item.payload?.conversationId === message.groupId
      && [receiptMessageId(item.receipt), receiptMessageId(item.ack)].includes(message.messageId))
  }
  async function ownNotificationAtIngress(message, ingress) {
    if (closed) fail('TASK_SESSION_CLOSED')
    if (isOwnNotification(message)) return true
    try { await nativeDws.beforeIngress(message.groupId, ingress) }
    catch (error) {
      if (error.code !== 'CHANNEL_NOTIFICATION_IDENTITY_PENDING' || !isOwnNotification(message)) throw error
    }
    if (closed) fail('TASK_SESSION_CLOSED')
    return isOwnNotification(message)
  }
  const observation = createTaskSessionObservability({ store: residentStore, listTasks: () => [...taskCache.values()], resolveSessionIdentity: sessionId => {
    const task = [...taskCache.values()].find(item => item.sessionId === sessionId && item.sessionBound)
    if (task) return { taskId: task.taskId, groupId: task.groupId, role: 'owner' }
    const execution = [...executionCache.values()].find(item => item.sessionId === sessionId && item.sessionBound)
    if (execution) return { taskId: execution.taskId, groupId: taskCache.get(execution.taskId)?.groupId, role: 'execution' }
    return null
  } })
  const observationQueue = createTaskObservationQueue({
    observe: (record,identity) => observation.observeNative(record,identity),
    onError: error => failures.set('observability', { id: 'observability', code: error.code ?? 'AGENT_OBSERVATION_FAILED' }),
    ...(closeTrace ? { onProgress: queued => closeTrace.sample('service.observation-progress', () => ({ queued })) } : {}),
  })
  const phaseIdentityReads=new WeakMap()
  const stopObservation = ctx.on?.('night/agent-observation', async (actor, record) => {
    if(!record||record.ownerId!==actor?.id||actor.metadata?.id!==actor.id||!Object.isFrozen(actor.metadata)||ctx.get('agents')?.get(record.ownerId)!==actor)return
    try{
      // 在可信实时 actor 仍存在时捕获身份；排队写入不得依赖 dispose 后的查找。
      let identity=['channel-triage','conversation-router'].includes(actor.metadata.runtimeOwner)?{runtimeOwner:actor.metadata.runtimeOwner,groupId:actor.metadata.conversationId,...Number.isInteger(actor.metadata.generation)&&actor.metadata.generation>0?{generation:actor.metadata.generation}:{}}:undefined
      if(actor.id===GLOBAL_ROUTER_SESSION){
        const source=actor.admission.current?.()?.messages?.[0]?.source
        if(source?.kind==='conversation-router'&&typeof source.conversationId==='string')identity={runtimeOwner:'conversation-router',groupId:source.conversationId,generation:source.generation}
      }
      // Startup precedes task.sessionBound. Capture only the current ledger
      // session plus its committed task identity; never infer from a path/name.
      if(!identity&&record.kind==='phase-completed'){
        const task=[...taskCache.values()].find(item=>item.sessionId===actor.id)
        if(task){
          let proof=phaseIdentityReads.get(actor)
          if(!proof){proof=Promise.resolve(actor.receipts?.read()).then(rows=>rows?.some(row=>row.domain==='task'&&row.kind==='identity'&&row.payload?.taskId===task.taskId&&row.payload?.sessionId===actor.id));phaseIdentityReads.set(actor,proof)}
          if(await proof)identity={taskId:task.taskId,groupId:task.groupId,role:'execution'}
        }
      }
      observationQueue.enqueue(agentObservationSchema.parse(record),identity)
    }
    catch(error){failures.set('observability',{id:'observability',code:error.code??'AGENT_OBSERVATION_INVALID'})}
  })
  residentStore?.setTaskSessionReader?.({ getTask: id => taskCache.get(id), listTasks: () => [...taskCache.values()],
    hasAppliedOperation: async operationId => !!await query('receipt.get', { id: `topic-operation:${operationId}` }),
    isTaskQuiescent: taskId => [...executionCache.values()].filter(item => item.taskId === taskId).every(item => item.drained && !item.recovering) })
  const models = () => { const { provider, model, reasoningEffort } = legacy.getAgentConfig(); return { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) } }
  const roleModels = role => roleModelSelection(ctx,role,role==='task'?taskModelSelection(models(),legacy.getAgentConfig().taskSessionModel??config):models())
  const currentTask = async (binding,{allowLiveSupplements=false}={}) => {
    const task = await query('task.get', { taskId: binding.taskId })
    return !!task && !task.archivedAt && !task.recovering && !task.drained && task.status === 'active' && task.control === 'active' && task.sessionId === binding.sessionId
      && task.leaseEpoch === binding.leaseEpoch && task.requirementRevision === binding.requirementRevision && task.controlRevision === binding.controlRevision
      && ((task.contextRevision ?? 0) === (binding.contextRevision ?? 0)||allowLiveSupplements&&(()=>{let revision=binding.contextRevision??0;for(const row of task.liveSupplements??[])if(row.leaseEpoch===binding.leaseEpoch&&row.requirementRevision===binding.requirementRevision&&row.controlRevision===binding.controlRevision&&row.fromContextRevision===revision)revision=row.contextRevision;return revision===(task.contextRevision??0)})())
  }
  async function sharedCurrentSource(sourceId,conversationId,actorId,version){
    const source=await query('source.get',{sourceId})
    const channelSource=['im','chat','chat-room'].includes(source?.channel)
    const webSource=source?.channel==='web'&&actorId===config.webActorId&&conversationId.startsWith('task:')
    if(!source||source.groupId!==conversationId||source.actorId!==actorId||
      (version!==undefined&&source.version!==version)||!channelSource&&!webSource||
      source.retracted||source.authorizationRevoked||source.triageHold||source.archiveRestoreHold||
      !await query('router.source-latest',{conversationId,sourceId,messageVersion:source.version}))fail('SHARED_SOURCE_STALE')
    return source
  }
  async function assertReportedSharedFile(task,source,requirementRevision,path){
    if(!reportedWorkFile(task,source,requirementRevision,path,await workScope(task)))fail('SHARED_REPORTED_FILE_UNAVAILABLE')
  }
  async function importReportedWorkFile({source,taskId,requirementRevision,path,name,indexPath},exec,validate){
    if(!shared)fail('SHARED_UNAVAILABLE')
    const task=await requireTask(taskId)
    const verifyFile=async()=>assertReportedSharedFile(await requireTask(taskId),source,requirementRevision,path)
    await assertReportedSharedFile(task,source,requirementRevision,path)
    const file=await readSharedWorkFile(task,path,exec.signal)
    await verifyFile()
    await validate()
    exec.signal.throwIfAborted()
    return commitSharedImport(source,task,{name,indexPath},file,async()=>{
      await verifyFile()
      await validate()
    })
  }
  async function readSharedWorkFile(task,path,signal){
    try{return await openTaskWorkFile(await taskWorkspace(root,task.taskId,task),path.slice('work/'.length),signal)}
    catch(error){
      if(error?.code==='ENOENT')fail('SHARED_FILE_NOT_FOUND')
      if(String(error?.code).startsWith('TASK_ARTIFACT_'))fail('SHARED_FILE_INVALID')
      throw error
    }
  }
  async function commitSharedImport(source,task,args,file,validate){
    const operation='shared-import:'+hash([source.groupId,source.sourceId,source.version])
    const {result}=await shared.execute({actorId:source.actorId,conversationId:task.groupId??'local-task'},
      {action:'import',name:args.name,indexPath:args.indexPath,fileName:file.fileName},
      {source:sharedAttribution(source,task),operation,file:file.file,validate})
    return shared.verifyImport(result)
  }
  function sharedAttribution(source,task){return {sourceId:source.sourceId,version:source.version,taskId:task.taskId}}
  async function routerMaintainShared(agent,proof,args,validate){
    if(!shared)fail('SHARED_UNAVAILABLE')
    const principal={actorId:agent.id,conversationId:proof.conversationId}
    const {operationId,file,...request}=args
    let inputFile,verifyFile
    if(file){
      if(request.action!=='update'||!file.path.startsWith('work/'))fail('SHARED_INVALID')
      const task=await requireTask(file.taskId)
      const origin=task.metadata?.authorizationSourceId??(task.sourceRefs?.length===1?task.sourceRefs[0]:undefined)
      if(await workScope(task)!==proof.conversationId||!origin||!task.ownerActorId)fail('SHARED_FORBIDDEN')
      const original=await sharedCurrentSource(origin,proof.conversationId,task.ownerActorId)
      verifyFile=async()=>{
        await sharedCurrentSource(origin,proof.conversationId,task.ownerActorId,original.version)
        await assertReportedSharedFile(await requireTask(task.taskId),original,file.requirementRevision,file.path)
      }
      await verifyFile()
      const material=await readSharedWorkFile(task,file.path)
      inputFile=material.file;request.fileName=material.fileName;request.kind='file'
    }
    await verifyFile?.()
    await validate()
    if(operationId&&ctx.get('permissionPresets')?.authorizeMemoryWrite(agent)!==true)fail('SHARED_FORBIDDEN')
    const {result,duplicate}=await shared.execute(principal,request,{source:{kind:'router-maintenance',...proof,...file?{file}:{}},operation:operationId,file:inputFile,patchExisting:request.action==='update',validate:async()=>{
      await verifyFile?.()
      await validate()
      if(operationId&&ctx.get('permissionPresets')?.authorizeMemoryWrite(agent)!==true)fail('SHARED_FORBIDDEN')
    }})
    return {...result,ok:true,...operationId?{persisted:true}:{},...duplicate?{duplicate:true}:{}}
  }
  async function taskSharedResource(binding,args,signal){
    if(!shared||!await currentTask(binding))fail('SHARED_UNAVAILABLE')
    const task=await requireTask(binding.taskId)
    if(!task.ownerActorId||!task.sourceRefs?.length)fail('SHARED_FORBIDDEN')
    // sourceRefs also contains related historical material, and is not ordered
    // by authority. Prefer the actual current input or recorded handoff;
    // ambiguous legacy tasks cannot use an arbitrary related source as consent.
    const handoff=task.metadata?.routerHandoffs?.findLast(item=>item.requirementRevision===task.requirementRevision&&item.contextRevision===(task.contextRevision??0))
    const origin=task.currentInput?.sourceId?task.currentInput:handoff
    const sourceId=origin?.sourceId??task.metadata?.authorizationSourceId??(task.sourceRefs.length===1?task.sourceRefs[0]:undefined)
    if(!task.sourceRefs.includes(sourceId))fail('SHARED_FORBIDDEN')
    const scope=await workScope(task)
    const source=await sharedCurrentSource(sourceId,scope??'task:'+task.taskId,task.ownerActorId,origin?.messageVersion)
    const principal={actorId:source.actorId,conversationId:scope??'local-task'},attribution=sharedAttribution(source,task)
    const guard=async()=>{
      signal.throwIfAborted()
      if(!await currentTask(binding))fail('SHARED_SOURCE_STALE')
      await sharedCurrentSource(source.sourceId,source.groupId,source.actorId,source.version)
      signal.throwIfAborted()
    }
    if(['index','search','read'].includes(args.action)){
      const {byteOffset,byteLength,...request}=args
      if((byteOffset!==undefined||byteLength!==undefined)&&(args.action!=='read'||!Number.isSafeInteger(byteOffset)||
        byteOffset<0||byteOffset>0&&request.version===undefined||!Number.isSafeInteger(byteLength??8192)||(byteLength??8192)<1||(byteLength??8192)>16384))fail('SHARED_INVALID')
      await guard()
      const {result,file}=await shared.execute(principal,request,{source:attribution,streamFile:true,signal,validate:guard})
      if(byteOffset===undefined)return file?{...result,originalFile:true}:result
      if(!file||byteOffset>file.size)fail('SHARED_INVALID')
      const slice=await file.slice(byteOffset,byteLength??8192),next=byteOffset+slice.length
      return {...result,byteOffset,byteLength:slice.length,contentBase64:slice.toString('base64'),nextByteOffset:next<file.size?next:null}
    }
    if(args.action==='import'){
      if(!sharedImportRequested(source.text,args.path))fail('SHARED_IMPORT_REQUEST_REQUIRED')
      const file=await readSharedWorkFile(task,args.path,signal)
      await guard()
      return commitSharedImport(source,task,args,file,guard)
    }
    // Maintenance updates the specified shared file at its expected version.
    const maintaining=args.action==='maintain'
    let directive
    if(maintaining){
      await guard()
      const current=await shared.metadataForUpdate(args.id,args.expectedVersion)
      if(current.kind!=='file')fail('SHARED_INVALID')
      directive={action:'update',id:current.id,expectedVersion:current.version,name:current.name,kind:current.kind,
        ...(current.topic?{topic:current.topic}:{}),keywords:current.keywords,indexPath:current.indexPath??[],path:args.path,fileName:current.fileName,
        ...(args.knowledge?{knowledge:args.knowledge}:{})}
    }else{
      directive=parseSharedDirective(source.text)
      if(args.action!=='apply'||!directive)fail('SHARED_EXPLICIT_DIRECTIVE_REQUIRED')
    }
    const {path,...request}=directive
    if(path!==undefined&&!['publish','update'].includes(request.action))fail('SHARED_INVALID')
    let inputFile
    if(path!==undefined){
      const taskRelative=maintaining&&args.pathBase==='task'
      if(taskRelative&&(!path.startsWith('work/')||path.includes('\\')))fail('SHARED_FILE_INVALID')
      const workPath=taskRelative?path.slice('work/'.length):path
      let file
      try{file=await openTaskWorkFile(await taskWorkspace(root,task.taskId,task),workPath,signal)}
      catch(error){
        if(error?.code==='ENOENT')fail('SHARED_FILE_NOT_FOUND')
        if(String(error?.code).startsWith('TASK_ARTIFACT_'))fail('SHARED_FILE_INVALID')
        throw error
      }
      if(!maintaining&&request.fileName!==undefined&&request.fileName!==file.fileName)fail('SHARED_INVALID')
      request.fileName??=file.fileName
      inputFile=file.file
    }
    await guard()
    if(request.action==='forward')fail('SHARED_FORWARD_ROUTER_ONLY')
    const operation='shared-resource:'+hash([source.groupId,source.sourceId,source.version,...maintaining?[request.id]:[]])
    return (await shared.execute(principal,request,{source:attribution,operation,file:inputFile,signal,validate:guard})).result
  }
  async function routerPublishShared(source,args,exec,validate){
    if(!shared)fail('SHARED_UNAVAILABLE')
    const {name,body}=args
    if(!sharedKnowledgePublicationRequested(source.text,name,body))fail('SHARED_PUBLICATION_REQUEST_REQUIRED')
    const request={action:'publish',kind:'knowledge',name,body}
    await sharedCurrentSource(source.sourceId,source.groupId,source.actorId,source.version)
    await validate()
    exec.signal.throwIfAborted()
    if(ctx.get('permissionPresets')?.authorizeMemoryWrite(exec.agent)!==true)fail('SHARED_FORBIDDEN')
    const principal={actorId:source.actorId,conversationId:source.groupId}
    const operation='shared-publish:'+hash([source.groupId,source.sourceId,source.version])
    const {result,duplicate}=await shared.execute(principal,request,{source:{sourceId:source.sourceId,version:source.version},operation,signal:exec.signal,validate:async()=>{
      await sharedCurrentSource(source.sourceId,source.groupId,source.actorId,source.version)
      await validate()
      if(ctx.get('permissionPresets')?.authorizeMemoryWrite(exec.agent)!==true)fail('SHARED_FORBIDDEN')
    }})
    return {...result,ok:true,persisted:true,visibility:'bot-instance',...duplicate?{duplicate:true}:{}}
  }
  async function routerForwardShared(source,args,binding,exec,validate){
    if(!shared)fail('SHARED_UNAVAILABLE')
    const directive=parseSharedDirective(source.text)
    if(directive&&directive.action!=='forward')fail('SHARED_FORWARD_REQUEST_REQUIRED')
    await sharedCurrentSource(source.sourceId,source.groupId,source.actorId,source.version)
    const principal={actorId:source.actorId,conversationId:source.groupId}
    const operation=forwardedPrefix+hash([source.groupId,source.sourceId,source.version])
    const channels=ctx.get('channels'),group=channels.groupContext(source.groupId),transport=channels.transports.get(group?.channelId)
    if(!group||typeof transport?.sendFile!=='function'||typeof transport.readbackFile!=='function'
      ||transport.capabilities?.files&&!transport.capabilities.files.includes(group.type))fail('SHARED_FORWARD_UNAVAILABLE')
    channels.assertGroupTarget(source.groupId)
    await validate()
    exec.signal.throwIfAborted()
    const proof={sourceId:source.sourceId,version:source.version}
    const request=directive??await shared.resolveNaturalForward(source.text,args,{operation,source:proof})
    const forwarded=await shared.execute(principal,request,{source:proof,operation,streamFile:true,signal:exec.signal,validate:async()=>{
      await sharedCurrentSource(source.sourceId,source.groupId,source.actorId,source.version)
      await validate()
    }})
    const platformSource={requestId:operation,sessionId:binding.sessionId,groupId:source.groupId,messageId:source.messageId,messageVersion:source.version,sourceId:source.sourceId}
    const artifact=await deliveryFiles.registerSharedStream({platformSource,role:'shared-resource',fileName:forwarded.result.fileName,...forwarded.file},exec.signal)
    await validate()
    exec.signal.throwIfAborted()
    await shared.verifyForwardReceipt(operation,{conversationId:source.groupId,sourceId:source.sourceId,version:source.version,sha256:artifact.sha256})
    const {notification}=await prepareDirectReply({source,kind:'router-reply',generation:binding.generation,outboundId:operation,text:'共享文件见附件。',recipientActorIds:[source.actorId],artifactFiles:[{artifact,caption:'共享文件'}]},exec)
    return {...forwarded.result,status:notification.attachmentSizeNotice?'attachment-too-large':notification.state==='delivered'?'delivered':'queued',
      ...notification.attachmentSizeNotice?{notification:channelReplyReceipt(notification)}:{}}
  }
  const taskSessions = suppliedTaskSessions ?? createSingleTaskSessions({ ctx, isCurrent: currentTask, isOwnerCurrent:binding=>currentTask(binding,{allowLiveSupplements:true}),
    readEffectScope:async(binding,stored)=>readTaskEffectScope(ctx,await query('task.get',{taskId:binding.taskId}),stored),
    getWorkspaceDir: async ({ binding }) => {
      const task = await requireTask(binding.taskId)
      const registered = await archives.register(task)
      const cwd = dirname(taskFilePath(root, task.taskId, 'work'))
      return registered.root === cwd ? cwd : taskWorkspace(root, task.taskId, task)
    } })
  const effectReconciliation=config.webActorId?createTaskEffectReconciliation({persistence:ctx.sessionPersistence,readTask:taskId=>query('task.get',{taskId}),readScope:(task,stored)=>readTaskEffectScope(ctx,task,stored),isSessionLive:async sessionId=>!!ctx.agents.get(sessionId),readOperatorSource:sourceId=>query('source.get',{sourceId}),operatorActorId:config.webActorId}):undefined
  async function projectEffectReconciliation(task,row,writerHeld=false,preserveControl=false){
    if(!writerHeld){
      if(ctx.agents.get(task.sessionId)||inflightTasks.has(task.taskId))fail('TASK_EFFECT_OWNER_LIVE')
      const writer=await ctx.sessionPersistence.openNative(task.sessionId,{auditKinds:effectReconciliationAuditKinds})
      try{return await projectEffectReconciliation(task,row,true,preserveControl)}finally{await writer.close()}
    }
    const stored=await ctx.sessionPersistence.readNative(task.sessionId,{requireComplete:true})
    const matches=stored.auditEntries.filter(entry=>entry.data.domain==='task'&&entry.data.kind==='effect-reconciled'&&entry.data.payload.requestId===row.requestId)
    if(!matches.length)return false
    if(matches.length!==1||taskEffectDigest(matches[0].data)!==row.receiptDigest)fail('TASK_EFFECT_RECONCILIATION_JOURNAL_CONFLICT')
    await command('task.effect-reconciliation.commit',{taskId:task.taskId,requestId:row.requestId,receiptDigest:row.receiptDigest,entryId:matches[0].entryId,...preserveControl?{preserveControl:true}:{}},'effect-reconciliation-commit:'+hash([task.taskId,row.requestId]))
    failures.delete(task.taskId);return true
  }
  async function reconcileTaskEffect({operatorText,...proposal}){
    if(hostAgents?.currentInitiator?.()!==undefined)fail('TASK_SESSION_HOST_CONTEXT_REQUIRED')
  if(!ctx.get?.('officialAgentFactory'))fail('TASK_OFFICIAL_FACTORY_REQUIRED')
  if(rejectedExecutionSessions!==undefined||rejectedClaudeExecutionSessions!==undefined)fail('TASK_SPLIT_EXECUTION_REMOVED')
    if(!effectReconciliation)fail('TASK_SESSION_WEB_ACTOR_REQUIRED')
    if(typeof operatorText!=='string'||!operatorText.trim()||operatorText.length>16000)fail('DYNAMIC_ARGUMENT_INVALID')
    const identity=taskEffectReconciliationIdentity(proposal),taskId=identity.taskId
    return admitTask(taskId,async(oldTask)=>{
      if(oldTask)await oldTask
      let task=await requireTask(taskId)
      if(inflightTasks.has(taskId)||ctx.agents.get(task.sessionId))fail('TASK_EFFECT_OWNER_LIVE')
      const previous=task.effectReconciliations?.find(row=>row.requestId===identity.requestId)
      const sourceId='effect-operator:'+hash([taskId,identity.requestId])
      const existingSource=await query('source.get',{sourceId})
      if(existingSource&&(existingSource.text!==operatorText||hash(existingSource.requestIdentity?.effectReconciliation)!==hash(identity)))fail('DYNAMIC_COMMAND_ID_CONFLICT')
      if(previous){
        const source=await query('source.get',{sourceId})
        if(source?.text!==operatorText||hash(source.requestIdentity?.effectReconciliation)!==hash(identity))fail('DYNAMIC_COMMAND_ID_CONFLICT')
        if(previous.state==='committed')return {taskId,state:'committed',entryId:previous.entryId,outcome:previous.receipt.payload.outcome,noReplay:true}
        if(await projectEffectReconciliation(task,previous)){const updated=await requireTask(taskId),row=updated.effectReconciliations.find(row=>row.requestId===identity.requestId);return {taskId,state:row.state,entryId:row.entryId,outcome:row.receipt.payload.outcome,noReplay:true}}
      }
      // The native writer is held continuously across evidence validation, SQL
      // prepare, journal commit and SQL projection. It never opens an actor.
      const writer=await ctx.sessionPersistence.openNative(task.sessionId,{auditKinds:{...effectReconciliationAuditKinds}})
      try{
        if(!existingSource)await command('source.record',{sourceId,groupId:task.groupId??'task:'+taskId,messageId:sourceId,actorId:config.webActorId,channel:'web',text:operatorText,timestamp:new Date().toISOString(),requestIdentity:{effectReconciliation:identity}},'source:'+sourceId)
        const receipt=await effectReconciliation.prepare({...identity,operatorSourceId:sourceId})
        const prepared=await command('task.effect-reconciliation.prepare',{taskId,receipt},'effect-reconciliation-prepare:'+hash([taskId,identity.requestId]))
        if(prepared.result.reconciliation.receiptDigest!==taskEffectDigest(receipt))fail('DYNAMIC_COMMAND_ID_CONFLICT')
        writer.appendAudit(receipt);await writer.commit()
        // A failure here leaves the SQL prepared hold intact. Restart only
        // verifies the exact committed receipt and completes this projection.
        await projectEffectReconciliation(task,prepared.result.reconciliation,true)
      }finally{await writer.close()}
      task=await requireTask(taskId);const row=task.effectReconciliations.find(row=>row.requestId===identity.requestId)
      return {taskId,state:row.state,entryId:row.entryId,outcome:row.receipt.payload.outcome,noReplay:true}
    })
  }
  const track = (map, id, action) => {
    if (map.has(id)) return map.get(id)
    const previousFailure = failures.get(id)
    const promise = hostScheduler(()=>Promise.resolve().then(action).then(async value => {
      const settled = map !== inflightTasks || (await query('task.get', { taskId: id }))?.drained
      if (settled && failures.get(id) === previousFailure) failures.delete(id)
      return value
    }).catch(error => {
      const recovery = taskCache.get(id)?.providerRecovery
      failures.set(id, { id, code: error.code ?? error.message, at: new Date().toISOString(),
        ...(recovery ? { retryAfter: recovery.nextAttemptAt ? Date.parse(recovery.nextAttemptAt) : null, suspended: recovery.suspended }
          : { retryAfter: Date.now() + Math.max(100, config.retryIntervalMs ?? 5000) }) })
      ctx.logger?.warn?.(`task-session ${id}: ${error.code ?? error.message}`)
      throw error
    }).finally(async () => {
      let again = false
      if (!closed && map === inflightTasks) {
        const pending = await query('wake.list', { taskId: id }).catch(() => [])
        const task = await query('task.get', { taskId: id }).catch(() => null)
        again = taskAdmissionReady(task) && task.drained && retryReady(id)
          && (pendingDialogue(task) || pendingTaskHumanReview(task, pending) || !taskHumanWait(task))
          && pending.some(item => item.state !== 'acked')
      }
      // Keep the tracked promise visible through asynchronous slot cleanup.
      // whenIdle must not return while a drained turn can still promote work.
      if (!closed && (map === inflightTasks || map === inflightExecutions)) {
        const taskId = map === inflightTasks ? id : (await query('execution.get', { executionId: id }).catch(() => null))?.taskId
        if (taskId && (map === inflightTasks || !inflightTasks.has(taskId))) {
          const task = await query('task.get', { taskId }).catch(() => null)
          const executions = await query('execution.list', { taskId }).catch(() => [])
          if (!task || task.drained && !executions.some(item => !item.drained || item.status === 'queued' && !item.providerRecovery?.nextAttemptAt && item.resources?.state !== 'waiting')) taskSlots.delete(taskId)
        }
      }
      map.delete(id)
      if (again) void kickTask(id)
      if (!closed && (map === inflightTasks || map === inflightExecutions)) void schedulePending()
    }))
    map.set(id, promise)
    promise.catch(() => {})
    return promise
  }

  function schedulePending() {
    if (closed) return Promise.resolve()
    scheduleRequested = true
    if (scheduling) return scheduling
    scheduling = (async () => {
      while (scheduleRequested && !closed) {
        scheduleRequested = false

        // SQLite is the durable queue. A freed slot promotes existing work immediately,
        // without depending on a periodic recovery tick or manufacturing another wake.
        for (const task of await query('task.list')) {
          if (closed) return
          if (!taskAdmissionReady(task) || !retryReady(task.taskId) || inflightTasks.has(task.taskId) || !task.drained || task.recovering) continue
          const pending = await query('wake.list', { taskId: task.taskId })
          if (!pendingDialogue(task) && !pendingTaskHumanReview(task, pending) && taskHumanWait(task)) continue
          if (!taskCapacityAvailable(task.taskId)) continue
          if (pending.some(item => item.state !== 'acked')) void kickTask(task.taskId)
        }

      }
    })().catch(error => { failures.set('scheduler', { id: 'scheduler', code: error.code ?? error.message }) })
      .finally(() => { scheduling = undefined })
    return scheduling
  }
  async function attachWorkspace(sessionId, cwd, title) {
    const registry = ctx.get?.('workspaceRegistry') ?? ctx.workspaceRegistry
    if (!registry) { if (!suppliedTaskSessions) fail('TASK_WORKSPACE_REGISTRY_REQUIRED'); return }
    let workspace = await registry.resolveByPath(cwd)
    // Attached membership is independently validated by the workspace. Do not
    // decode the journal once for existence and again for that same binding.
    if (!workspace) {
      await registry.sessionKnown(sessionId)
      workspace = await registry.create(cwd, title)
    }
    if (!workspace.sessionIds.includes(sessionId)) await workspace.attachSession(sessionId)
    if (title?.trim() && workspace.title !== title.trim()) await workspace.setTitle(title.trim())
  }
  const sourceFor = async task => {
    const id = task.metadata?.authorizationSourceId
    if (id) return query('source.get', { sourceId: id })
    const sources = await Promise.all(task.sourceRefs.map(sourceId => query('source.get', { sourceId })))
    return sources.find(source => source?.actorId === task.ownerActorId)
  }
  function bindingsForSources(sources) {
    const bindings = new Map()
    for (const source of sources) {
      if (source.channel === 'web' || source.channel === 'internal') continue
      const group = residentStore.getGroup(source.groupId)
      const current = group?.messages.find(item => item.messageId === source.messageId)
      const message = current?.messageVersion === source.version ? current : current?.facts?.find(item => item.messageVersion === source.version)
      const topicId = message && replyTopicForMessage(group, message)
      if (!topicId) continue
      const key = JSON.stringify([source.groupId, topicId])
      const entry = bindings.get(key) ?? { groupId: source.groupId, topicId, sourceIds: [] }
      entry.sourceIds.push(source.sourceId); bindings.set(key, entry)
    }
    return [...bindings.values()]
  }
  async function taskReplyBindings(task) {
    if(task.conversationId)return []
    if (task.replyBindings?.length) return task.replyBindings.flatMap(binding => {
      const topicId = canonicalReplyTopic(residentStore.getGroup(binding.groupId), binding.topicId)
      return topicId ? [{ ...binding, topicId }] : []
    })
    // Historical fallback is the recorded authorization source, not all topicRefs.
    const source = await sourceFor(task)
    return source ? bindingsForSources([source]) : []
  }
  const requireTask = async taskId => (await query('task.get', { taskId })) ?? fail('TASK_SESSION_NOT_FOUND')
  const taskTopicRefs = (task, titles = new Map()) => (task.topicRefs ?? []).map(ref => {
    const groupId = ref.groupId || task.sourceGroupId || task.groupId
    const key = JSON.stringify([groupId, ref.topicId])
    // The resident already owns these topics; project only names for the selected task page.
    if (!titles.has(key)) titles.set(key, residentStore.getTopic(groupId, ref.topicId)?.title)
    return { ...ref, title: titles.get(key) || ref.title || null }
  })
  const taskDTO = async task => {
    const { dialogue: _dialogue, ...publicTask } = task
    const executions = await query('execution.list', { taskId: task.taskId })
    const pendingWake = task.status==='active'&&task.drained&&(await query('wake.list', { taskId: task.taskId })).some(wake => wake.state === 'pending')
    const state = taskBoardState(task, executions, pendingWake)
    return {...publicTask,state,topicRefs:taskTopicRefs(task),executionCount:1,controlState:task.control,inputVersion:task.requirementRevision,result:task.completion?.result??task.lastDecision??null,session:{role:'execution',sessionId:task.sessionId,sessionBound:task.sessionBound,status:task.sessionFailure?.code==='TASK_SESSION_DRAIN_FAILED'?'failed':task.drained?'idle':'running',workspaceDir:taskWorkspaceReady(task)?await taskWorkspace(root,task.taskId,task):null,logPath:ctx.sessionPersistence.path(task.sessionId)}}

  }
  async function taskDetail(taskId) {
    const task = await query('task.get', { taskId })
    if (!task) return null
    const wakes = await query('wake.list', { taskId })
    const lifecycle = await readTaskLifecycle(task, wakes, id => query('receipt.get', { id }))
    const timing = await query('observer.page', {collection: 'tasks', taskId, archived: 'all', limit: 1})
    return { ...await taskDTO(task), ...currentTaskMilestone(task)?{milestone:await query('task.milestone',{taskId})}:{}, durations: timing.items[0]?.durations, ...timing.items[0]?.pendingFollowUp?{pendingFollowUp:true}:{}, executions: (await taskExecutions(taskId)).executions,
      timeline: projectTaskTimeline(task, await query('execution.list', { taskId }), wakes, lifecycle),
      blockers: await query('task.blockers', { taskId }), notifications: await query('notification.list', { taskId }),
      }
  }
  async function taskExecutions(taskId, { offset = 0, limit = 50, revision, summary = false } = {}) {
    const page=await query('observer.page',{collection:'executions',taskId,offset,limit,revision,summary})
    if(page.items.length)fail('TASK_SPLIT_EXECUTION_DATA_UNSUPPORTED')
    return {...page,items:undefined,executions:[]}
  }
  async function materializeSource(taskId, source, {retryUnavailable=false, saveOriginal=false, signal, validate}={}) {
    const task = await requireTask(taskId)
    assertTaskWorkspaceReady(task)
    const materialsDirectory = await checkedTaskDirectory(taskFilePath(root, taskId, 'materials'), true)
    const attachmentOnly = routerHandoffTaskInput(task)
    const snapshotIdentity = attachmentOnly ? ['faithful-handoff-v1', source.sourceId, source.version] : source.sourceId
    const text = attachmentOnly ? undefined : source.text
    const quote = attachmentOnly ? undefined : source.quote
    const target = join(materialsDirectory, `source-${hash(snapshotIdentity).slice(0, 32)}.json`)
    const readSnapshot = async (target) => {
      await checkedTaskDirectory(materialsDirectory)
      const info = await lstat(target)
      if (!info.isFile() || info.isSymbolicLink()) fail('TASK_MATERIAL_PATH_INVALID')
      let material
      try { material = JSON.parse(await readFile(target, 'utf8')) } catch { fail('TASK_MATERIAL_SNAPSHOT_INVALID') }
      material = resolveTaskMaterialPaths(material, materialsDirectory, target)
      if (!material || material.sourceId !== source.sourceId || material.path !== target || material.taskId !== undefined && material.taskId !== taskId
        || material.version !== undefined && material.version !== source.version || material.actorId !== source.actorId || material.messageId !== source.messageId || material.text !== text
        || hash(material.quote ?? null) !== hash(quote ?? null) || !Array.isArray(material.resources)
        || material.resources.length !== (source.resources ?? []).length) fail('TASK_MATERIAL_SOURCE_MISMATCH')
      await mapIndependentReads(material.resources,readConcurrency(),async resource => {
        if (!resource || !source.resources.some(item => stableTaskResourceIdentity([resource.resource]) === stableTaskResourceIdentity([item]))) fail('TASK_MATERIAL_SOURCE_MISMATCH')
        if (resource.status === 'unavailable') {
          if (resource.path !== undefined || resource.value !== undefined) fail('TASK_MATERIAL_SNAPSHOT_INVALID')
          return
        }
        if (resource.status !== 'read' || resource.complete !== true || typeof resource.path !== 'string'
          || dirname(resource.path) !== materialsDirectory || !/^[a-f0-9]{64}$/.test(resource.sha256 ?? '')
          || !Number.isSafeInteger(resource.bytes) || resource.bytes < 0 || (resource.value?.file ? resource.savedOriginal!==true&&resource.bytes>MAX_TASK_ATTACHMENT_BYTES : resource.bytes>MAX_TASK_ATTACHMENT_INLINE_BYTES||resource.savedOriginal!==undefined)) fail('TASK_MATERIAL_PATH_INVALID')
        let digest
        try {
          const entry=await lstat(resource.path)
          if(!entry.isFile()||entry.isSymbolicLink())fail('TASK_MATERIAL_PATH_INVALID')
          digest = await hashBoundedRegularFile(resource.path,resource.bytes,signal)
        } catch (error) {
          if(error.code==='ENOENT')fail('TASK_MATERIAL_CONTENT_MISSING')
          if(error.code==='BOUNDED_FILE_CHANGED')fail('TASK_MATERIAL_CONTENT_CHANGED')
          throw error
        }
        if (digest !== resource.sha256
          || typeof resource.value?.text === 'string' && createHash('sha256').update(resource.value.text,'utf8').digest('hex')!==digest
          || resource.value?.image && resource.value.image.path !== resource.path
          || resource.value?.file && (!validMaterialFile(resource.value.file) || resource.value.file.path !== resource.path
            || resource.value.file.bytes !== resource.bytes || resource.value.file.sha256 !== resource.sha256)) fail('TASK_MATERIAL_CONTENT_CHANGED')
      })
      await checkedTaskDirectory(materialsDirectory)
      if (typeof text === 'string' && Buffer.byteLength(text) >= 512) {
        const textPath = target.replace(/\.json$/, '.txt')
        await publish(textPath, Buffer.from(text, 'utf8'))
        return { ...material, version: source.version, textPath }
      }
      return material
    }
    const publishStaged = async (path, temporary, size, digest, guard) => {
      await checkedTaskDirectory(materialsDirectory)
      await guard?.()
      await link(temporary, path).catch(error => { if (error.code !== 'EEXIST') throw error })
      const info = await lstat(path)
      if (!info.isFile() || info.isSymbolicLink()) fail('TASK_MATERIAL_PATH_INVALID')
      if (await hashBoundedRegularFile(path,size,signal) !== digest) fail('TASK_MATERIAL_CONTENT_CHANGED')
    }
    const publish = async (path, bytes, guard) => {
      await checkedTaskDirectory(materialsDirectory)
      const temporary = join(materialsDirectory, `.pending-${randomUUID()}`)
      const handle = await open(temporary, 'wx', 0o600)
      try {
        try { await handle.writeFile(bytes); await handle.sync() } finally { await handle.close() }
        await publishStaged(path,temporary,bytes.byteLength,createHash('sha256').update(bytes).digest('hex'),guard)
      } finally { await unlink(temporary) }
    }
    // Successful retries extend the immutable snapshot chain; Work and Router
    // share the same latest view. Failed retries do not overwrite prior evidence.
    const nextSnapshot = path => join(materialsDirectory, `source-${hash(['retry-v1',basename(path)]).slice(0,32)}.json`)
    const advances = (prior,next) => next.status==='read'&&(prior.status==='unavailable'||!prior.value?.file&&next.savedOriginal===true)
    async function readLatest() {
      let current
      for(let path=target;;path=nextSnapshot(path)){
        try{
          const next=await readSnapshot(path)
          if(current&&!next.resources.some((item,index)=>advances(current.resources[index],item)))fail('TASK_MATERIAL_SNAPSHOT_INVALID')
          if(current&&current.resources.some((item,index)=>item.status==='read'&&!advances(item,next.resources[index])&&hash(item)!==hash(next.resources[index])))fail('TASK_MATERIAL_SNAPSHOT_INVALID')
          current=next
        }catch(error){if(error.code!=='ENOENT')throw error;return current}
      }
    }
    const guard=async()=>{await validate?.();signal?.throwIfAborted()}
    const retry = retryUnavailable||saveOriginal
    const satisfies = item => item.status==='read'&&(!saveOriginal||source.channel==='web'||item.value?.file)
    const existing = materializationFlights.get(target)
    if (existing) {
      if(!retry&&existing.retry){
        const cached=await readLatest()
        if(cached)return cached
      }
      let current
      try { current = await abortableMaterialRead(existing.promise,signal) }
      catch(error){
        // A request-specific invalidation or deadline is not a result for
        // another caller. Recheck its own binding; keep integrity failures fatal.
        if(!validate||!(error.code==='TASK_SESSION_SOURCE_FORBIDDEN'||existing.signal?.aborted&&error===existing.signal.reason))throw error
        await guard()
        return materializeSource(taskId,source,{retryUnavailable,saveOriginal,signal,validate})
      }
      if(!retry||current.resources.every(satisfies)||existing.retry&&(!saveOriginal||existing.saveOriginal))return current
      return materializeSource(taskId,source,{retryUnavailable,saveOriginal,signal,validate})
    }
    signal?.throwIfAborted()
    const flight={retry,saveOriginal,signal,promise:readOrPublish()}
    materializationFlights.set(target, flight)
    try { return await flight.promise } finally { materializationFlights.delete(target) }

    async function readOrPublish() {
      const prior=await readLatest()
      if(prior&&(!retry||prior.resources.every(satisfies)))return prior
      const path=prior?nextSnapshot(prior.path):target,resources=[]
      for (const [index,resource] of (source.resources ?? []).entries()) {
        signal?.throwIfAborted()
        const previous=prior?.resources[index]
        if(previous&&satisfies(previous)){resources.push(previous);continue}
        await guard()
        const operatorFile=source.channel==='web'&&source.actorId===config.webActorId&&source.requestIdentity?.kind==='task-input'&&source.requestIdentity?.action?.taskId===taskId
        if (!operatorFile&&!readResource) { resources.push({ resource, status: 'unavailable', reason: 'resource_reader_not_configured' }); continue }
        let temporary,staged
        const saveFile=async(file,chunks)=>{
          if(temporary||!validMaterialFile(file)||!Number.isSafeInteger(file.size)||file.size<1||!chunks?.[Symbol.asyncIterator])fail('RESOURCE_FILE_DESCRIPTOR_INVALID')
          await guard()
          await checkedTaskDirectory(materialsDirectory)
          if(temporary)fail('RESOURCE_FILE_DESCRIPTOR_INVALID')
          const candidate=join(materialsDirectory,`.pending-${randomUUID()}`)
          temporary=candidate
          const handle=await open(candidate,'wx',0o600).catch(error=>{temporary=undefined;throw error})
          const digest=createHash('sha256')
          let size=0
          try{
            for await(const chunk of chunks){
              signal?.throwIfAborted()
              if(!(chunk instanceof Uint8Array)||chunk.byteLength>file.size-size)fail('RESOURCE_READ_INCOMPLETE')
              digest.update(chunk);size+=chunk.byteLength
              for(let offset=0;offset<chunk.byteLength;){
                signal?.throwIfAborted()
                const {bytesWritten}=await handle.write(chunk,offset,chunk.byteLength-offset)
                if(!bytesWritten)fail('RESOURCE_READ_INCOMPLETE')
                offset+=bytesWritten
              }
            }
            if(size!==file.size)fail('RESOURCE_READ_INCOMPLETE')
            await handle.sync()
          }finally{await handle.close()}
          return staged={name:file.name,mediaType:file.mediaType,bytes:size,sha256:digest.digest('hex')}
        }
        try {
          let value
          if(operatorFile){
            const attachments=ctx.get('attachments'),ref=resource.attachment
            if(resource.type==='image'){
              const image=await attachments.readImage(ref)
              value={image:{...image.ref,data:image.data,name:resource.name},complete:true}
            }else{
              if(!Number.isSafeInteger(ref?.bytes)||ref.bytes<1||ref.bytes>MAX_TASK_ATTACHMENT_BYTES)fail('RESOURCE_READ_TOO_LARGE')
              const bytes=Buffer.allocUnsafe(ref.bytes);let size=0
              for await(const chunk of attachments.readFileStream(ref,signal)){
                if(size+chunk.byteLength>bytes.byteLength)fail('RESOURCE_READ_TOO_LARGE')
                bytes.set(chunk,size);size+=chunk.byteLength
              }
              if(size!==bytes.byteLength)fail('RESOURCE_READ_INCOMPLETE')
              value={file:{name:resource.name,mediaType:resource.mediaType,data:bytes},complete:true}
            }
          }else value=saveOriginal
            ?await readResource(source.groupId,source.messageId,resource,{signal,saveFile})
            :await abortableMaterialRead(readResource(source.groupId,source.messageId,resource,{signal}),signal)
          if(staged){
            if(value?.savedFile!==staged||value.complete!==true||value.hasMore===true||value.failures?.length||value.mediaUnavailable?.length)fail('RESOURCE_READ_INCOMPLETE')
            const extension=extname(staged.name).toLowerCase()
            const path=join(materialsDirectory,`resource-${hash([source.sourceId,resource]).slice(0,16)}-${staged.sha256.slice(0,16)}${/^\.[a-z0-9]{1,16}$/u.test(extension)?extension:'.bin'}`)
            await publishStaged(path,temporary,staged.bytes,staged.sha256,guard)
            resources.push({resource,status:'read',complete:true,path,bytes:staged.bytes,sha256:staged.sha256,savedOriginal:true,value:{file:{...staged,path}}})
            continue
          }
          if(saveOriginal&&!operatorFile)fail('RESOURCE_ORIGINAL_UNAVAILABLE')
          const text = typeof value?.text === 'string'
          const image = value?.image?.data instanceof Uint8Array && value.image.data.byteLength > 0
          const file = value?.file !== undefined
          if (file && (!validMaterialFile(value.file) || !(value.file.data instanceof Uint8Array) || !value.file.data.byteLength || text || image)) fail('RESOURCE_FILE_DESCRIPTOR_INVALID')
          if (!value || value.complete === false || value.hasMore === true || value.failures?.length || value.mediaUnavailable?.length || !text && !image && !file) fail('RESOURCE_READ_INCOMPLETE')
          const length=file?value.file.data.byteLength:text?Buffer.byteLength(value.text,'utf8'):value.image.data.byteLength
          if(length>(file?MAX_TASK_ATTACHMENT_BYTES:MAX_TASK_ATTACHMENT_INLINE_BYTES))fail('RESOURCE_READ_TOO_LARGE')
          const bytes=file?value.file.data:text?Buffer.from(value.text,'utf8'):value.image.data
          const sha256 = createHash('sha256').update(bytes).digest('hex')
          const originalExtension = file ? extname(value.file.name).toLowerCase() : ''
          const extension = file ? (/^\.[a-z0-9]{1,16}$/u.test(originalExtension) ? originalExtension : '.bin') : text ? '.txt' : ({ 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif' }[value.image.mediaType] ?? '.bin')
          const path = join(materialsDirectory, `resource-${hash([source.sourceId, resource]).slice(0, 16)}-${sha256.slice(0, 16)}${extension}`)
          await publish(path, bytes,guard)
          resources.push({ resource, status: 'read', complete: true, path, bytes: bytes.length, sha256,
            value: file ? { file: { name: value.file.name, mediaType: value.file.mediaType, path, bytes: bytes.length, sha256 } }
              : text ? clean(value) : { image: { mediaType: value.image.mediaType, name: value.image.name, path, bytes: bytes.length, sha256 } } })
        }
        catch (error) { signal?.throwIfAborted();resources.push({ resource, status: 'unavailable', reason: error.code ?? 'RESOURCE_READ_FAILED' }) }
        finally{if(temporary)await unlink(temporary)}
      }
      const material = clean({ taskId, sourceId: source.sourceId, version: source.version, actorId: source.actorId, messageId: source.messageId,
        text, quote, resources, path })
      await guard()
      if(prior&&!resources.some((item,index)=>advances(prior.resources[index],item)))return {...prior,resources}
      const durable=prior?{...material,resources:resources.map((item,index)=>item.status==='unavailable'&&prior.resources[index].status==='read'?prior.resources[index]:item)}:material
      await publish(path, Buffer.from(JSON.stringify(bindTaskMaterialPaths(durable,materialsDirectory))),guard)
      const persisted=await readSnapshot(path)
      return saveOriginal?{...persisted,resources}:persisted
    }
  }
  async function cancelLiveTask(taskId, oldTask, oldExecutions) {
    const list = await query('execution.list', { taskId })
    if(list.length)fail('TASK_SPLIT_EXECUTION_DATA_UNSUPPORTED')
    await taskSessions.cancel(taskId)
    await Promise.allSettled([oldTask, ...list.map(item => oldExecutions.get(item.executionId))].filter(Boolean))
  }
  function admitTask(taskId, action, groupId) {
    if(groupId)ctx.get('channels').assertGroupTarget(groupId)
    if(closed)fail('TASK_SESSION_CLOSED')
    const previous = admissions.get(taskId) ?? Promise.resolve()
    const pending = previous.catch(() => {}).then(async () => {
      if(groupId)ctx.get('channels').assertGroupTarget(groupId)
      admissionHolds.add(taskId)
      const oldTask = inflightTasks.get(taskId), oldExecutions = new Map(inflightExecutions)
      try { return await action(oldTask, oldExecutions) }
      finally {
        admissionHolds.delete(taskId)
        if (!closed) void schedulePending()
      }
    })
    admissions.set(taskId, pending);if(groupId)admissionGroups.set(pending,groupId)
    pending.finally(() => { if (admissions.get(taskId) === pending) admissions.delete(taskId);admissionGroups.delete(pending) }).catch(() => {})
    return pending
  }
  function persistSourceTraceStage(source,stage){
    const at=value=>typeof value==='number'?value:Date.parse(value)
    void residentStore.recordSourceTraceStage({sourceId:source.sourceId,sourceVersion:source.version,groupId:source.groupId,...stage.sessionId?{sessionId:stage.sessionId}:{},spanId:stage.spanId,requestId:stage.requestId,stage:stage.stage,...stage.phase?{phase:stage.phase}:{},startedAt:at(stage.startedAt),completedAt:stage.completedAt==null?null:at(stage.completedAt),shared:stage.shared===true}).catch(error=>ctx.logger?.warn?.(`trace timing: ${error.code??error.message}`))
  }
  async function recordMessageStage(request, stage) {
    try {
      const group = residentStore.getGroup(request.groupId)
      const refs = request.sourceSnapshot ? [request.sourceSnapshot] : request.messages
        ?? (request.topicId && request.revision ? resolveTopicMessages(group, request.topicId, request.revision) : [])
      if (!refs.length) return
      const sources = await query('source.list', { groupId: request.groupId })
      const matched = sources.filter(source => refs.some(ref => ref.messageId === source.messageId
        && (ref.messageVersion ?? ref.version) === source.version))
      for (const source of matched){const value={...stage,shared:matched.length>1};await command('source.stage',{sourceId:source.sourceId,stage:value});persistSourceTraceStage(source,value)}
    } catch (error) {
      failures.set(`timing:${stage.requestId}`, { id: `timing:${stage.requestId}`, code: error.code ?? error.message })
      ctx.logger?.warn?.(`message timing: ${error.code ?? error.message}`)
    }
  }
  async function recordResidentStage(ref, stage) {
    try {
      const source = await query('source.get', { sourceId: ref.sourceId })
      if (!source || source.messageId !== ref.messageId || source.version !== ref.version || source.groupId !== ref.groupId) fail('DYNAMIC_SOURCE_REVISION_CONFLICT')
      await command('source.stage', { sourceId: ref.sourceId, messageId: ref.messageId, messageVersion: ref.version, groupId: ref.groupId, stage });persistSourceTraceStage(source,stage)
    } catch (error) {
      failures.set(`timing:${stage.requestId}`, { id: `timing:${stage.requestId}`, code: error.code ?? error.message })
      ctx.logger?.warn?.(`message timing: ${error.code ?? error.message}`)
    }
  }
  async function projectSource(_source) { /* Historical projection is read-only after Topic retirement. */ }
  const sameRefs = (left, right) => hash((left ?? []).map(({ topicId, revision }) => [topicId, revision]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))) === hash((right ?? []).map(({ topicId, revision }) => [topicId, revision]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))))
  const sameIds = (left, right) => hash([...(left ?? [])].sort()) === hash([...(right ?? [])].sort())
  function fixedReplyFact(args) {
    const message = residentStore.getGroup(args.groupId)?.messages.find(item => item.messageId === (args.sourceRef?.messageId ?? args.replyToMessageId) && item.messageVersion === args.sourceVersion)
    const ref = args.matterUnitRefs?.length === 1 && args.matterUnitRefs[0]
    const unit = message?.units?.find(item => item.unitId === ref?.unitId && item.unitRevision === ref?.unitRevision && item.fixedTopic === args.fixedTopic)
    const requestId = unit && fixedUnitRequestId(args.groupId, message, unit)
    const scheduled = args.outboundId === platformScheduleOutboundId(requestId)
    if (!fixedTopicIds.includes(args.fixedTopic) || !unit || args.topicRefs?.length || args.taskIds?.length
      || !message.activeUnitRefs?.some(item => item.unitId === unit.unitId && item.unitRevision === unit.unitRevision)
      || (args.sourceRef ? args.sourceRef.actorId !== conversationMessageActorId(message) || args.sourceRef.messageVersion !== message.messageVersion
        : args.replyToSenderOpenDingTalkId !== conversationMessageActorId(message))
      || !scheduled && args.outboundId !== requestId) fail('fixed_topic_reply_source_invalid')
    const fact = { fixedTopic: unit.fixedTopic, unitId: unit.unitId, unitRevision: unit.unitRevision }
    if (scheduled) {
      const binding = residentStore.getPlatformSchedule(platformScheduleSessionId(requestId))
      if (unit.fixedTopic !== 'agent-platform' || binding?.requestId !== requestId || !binding.scheduleId
        || binding.groupId !== args.groupId || binding.messageId !== message.messageId || binding.messageVersion !== message.messageVersion
        || binding.unitId !== unit.unitId || binding.unitRevision !== unit.unitRevision || Date.parse(binding.at) > Date.now()) fail('fixed_topic_reply_source_invalid')
      fact.scheduleId = binding.scheduleId; fact.scheduledAt = binding.at
    }
    return fact
  }
  const frozenReply = async ({ groupId, topicRefs, decisionId, outboundId, taskIds, resultFingerprint, taskInputVersion, taskRunSequence, fixedTopic, sourceVersion, matterUnitRefs, sourceRef, triage, replyToMessageId, replyToSenderOpenDingTalkId }) => {
    const fact = fixedTopic ? fixedReplyFact({ groupId, topicRefs, outboundId, taskIds, fixedTopic, sourceVersion, matterUnitRefs, sourceRef, triage, replyToMessageId, replyToSenderOpenDingTalkId }) : null
    const outbound = residentStore.getGroup(groupId)?.outbox.find(item => item.outboundId === outboundId)
    const notification = (await query('notification.list')).find(item => item.id === outboundId)
    const payload = notification?.payload
    if (notification && (notification.kind !== (fact ? 'fixed-topic-reply' : triage||outbound?.triage?'triage-reply':'topic-reply') || payload?.conversationId !== groupId || !sameRefs(payload?.topicRefs, topicRefs)
      || fact && (hash(payload.fact) !== hash(fact) || payload.sourceVersion !== sourceVersion || payload.sourceMessageId !== replyToMessageId || payload.actorId !== replyToSenderOpenDingTalkId || hash(payload.sourceRef ?? null) !== hash(sourceRef ?? null))
      || taskIds !== undefined && !sameIds(payload?.taskIds, taskIds)
      || Object.hasOwn(payload, 'replyToMessageId') && payload.replyToMessageId !== payload.sourceMessageId
      || Object.hasOwn(payload, 'replyToSenderOpenDingTalkId') && payload.replyToSenderOpenDingTalkId !== payload.actorId)) fail('group_reply_frozen_identity_conflict')
    if (outbound && (!sameRefs(outbound.topicRefs, topicRefs)
      || fact && (outbound.replyToMessageId !== replyToMessageId || outbound.replyToSenderOpenDingTalkId !== replyToSenderOpenDingTalkId || hash(outbound.matterUnitRefs ?? []) !== hash(matterUnitRefs) || hash(outbound.sourceRef ?? null) !== hash(sourceRef ?? null))
      || decisionId && outbound.decisionId !== decisionId && !(notification && !outbound.decisionId && outbound.sourceMessageId === `task-notification:${outboundId}`)
      || !decisionId && outbound.decisionId
      || taskIds !== undefined && !sameIds(outbound.taskIds, taskIds)
      || resultFingerprint !== undefined && outbound.resultFingerprint !== undefined && outbound.resultFingerprint !== resultFingerprint
      || taskInputVersion !== undefined && outbound.taskInputVersion !== undefined && outbound.taskInputVersion !== taskInputVersion
      || taskRunSequence !== undefined && outbound.taskRunSequence !== undefined && outbound.taskRunSequence !== taskRunSequence)) fail('group_reply_frozen_identity_conflict')
    const frozen = payload && { text: payload.text, replyToMessageId: payload.sourceMessageId, replyToSenderOpenDingTalkId: payload.actorId, atOpenDingTalkIds: payload.atOpenDingTalkIds ?? [], ...(payload.atAll ? { atAll: true } : {}),
      ...(payload.sourceRef ? { sourceRef: payload.sourceRef } : {}), artifactFiles: payload.artifactFiles ?? [] }
    if (outbound && frozen && (outbound.text !== frozen.text || outbound.replyToMessageId !== frozen.replyToMessageId || outbound.replyToSenderOpenDingTalkId !== frozen.replyToSenderOpenDingTalkId || hash(outbound.atOpenDingTalkIds ?? []) !== hash(frozen.atOpenDingTalkIds) || !!outbound.atAll !== !!frozen.atAll
      || hash(outbound.artifactFiles ?? []) !== hash(frozen.artifactFiles))) fail('group_reply_frozen_identity_conflict')
    return { outbound, notification, frozen: outbound ?? frozen }
  }
  function assertRoutingClarification(payload, outboundId) {
    const group = residentStore.getGroup(payload.conversationId)
    const message = group?.messages.find(item => item.messageId === payload.sourceMessageId)
    const hold = message?.routingHold, draft = hold?.clarification, fact = payload.fact
    if (!message || message.routingStatus !== 'needs-context' || message.messageVersion !== payload.sourceVersion
      || hold.messageVersion !== fact.messageVersion || !draft || draft.epoch !== fact.epoch
      || conversationMessageActorId(message) !== payload.actorId || ['web', 'internal'].includes(message.sourceKind)
      || (message.automated === true || message.messageAiSendFlag === 'DWS') || isOwnNotification({ ...message, groupId: group.groupId })
      || draft.question !== fact.question || draft.assignmentQuote !== fact.assignmentQuote || draft.reviewFingerprint !== fact.reviewFingerprint
      || fact.agentDirected !== true || draft.replyReview?.kind !== 'substantive' || draft.replyReview.replaceOutboundIds?.length)
      fail('routing_clarification_stale')
    const quoteAt = message.text.indexOf(draft.assignmentQuote)
    if (quoteAt < 0 || message.text.indexOf(draft.assignmentQuote, quoteAt + 1) >= 0) fail('routing_clarification_stale')
    const reviewMessages = (draft.reviewMessageIds ?? []).map(id => group.messages.find(item => item.messageId === id)).filter(Boolean)
    if (!reviewMessages.length || reviewMessages.length !== draft.reviewMessageIds.length
      || draft.reviewMessageVersions?.length !== reviewMessages.length
      || reviewMessages.some(message => !draft.reviewMessageVersions.some(ref => ref.messageId === message.messageId && ref.messageVersion === message.messageVersion)))
      fail('routing_clarification_stale')
    const candidates = buildReplyReviewCandidates({ group: { ...group, outbox: group.outbox.filter(item => item.outboundId !== outboundId) },
      tasks: residentStore.listTasks().filter(task => task.groupId === group.groupId && !task.archivedAt), currentMessages: reviewMessages })
    if (fingerprint(candidates) !== draft.reviewFingerprint) fail('routing_clarification_stale')
    return message
  }
  async function settlePreparedEffectsForRouter(task){
    for(const row of task.effectReconciliations??[])if(row.state==='prepared'){
      // 完成已通过操作者证据核验的原结清事务，不授权或重放任何业务调用。
      if(await projectEffectReconciliation(task,row,false,true))continue
      const source=await query('source.get',{sourceId:row.receipt.payload.operatorSourceId})
      const writer=await ctx.sessionPersistence.openNative(task.sessionId,{auditKinds:effectReconciliationAuditKinds})
      try{
        const receipt=await effectReconciliation.prepare({...source.requestIdentity.effectReconciliation,operatorSourceId:source.sourceId})
        if(taskEffectDigest(receipt)!==row.receiptDigest)fail('TASK_EFFECT_RECONCILIATION_JOURNAL_CONFLICT')
        writer.appendAudit(receipt);await writer.commit()
        await projectEffectReconciliation(task,row,true,true)
      }finally{await writer.close()}
    }
    return requireTask(task.taskId)
  }
  const materialJobs=new Map(),materialShutdown=new AbortController()
  async function activeMaterialSource(job){
    const source=await query('router.materials.source',{conversationId:job.conversationId,id:job.id})
    if(!source)fail('TASK_SESSION_SOURCE_FORBIDDEN')
    return source
  }
  function launchMaterialJob(job){
    if(materialJobs.has(job.id))return
    const flight=hostScheduler(async()=>{
      const signal=AbortSignal.any([materialShutdown.signal,AbortSignal.timeout(TASK_ATTACHMENT_TIMEOUT_MS)])
      let status='completed',resources,reason
      try{
        signal.throwIfAborted()
        const source=await activeMaterialSource(job),channels=ctx.get('channels'),target=channels.groupContext(job.conversationId)
        const fetch=()=>materializeSource(job.taskId,source,{retryUnavailable:job.retryUnavailable,saveOriginal:job.saveOriginal,signal,validate:()=>activeMaterialSource(job)})
        const material=await (target?channels.withInputTarget(target,fetch):fetch())
        signal.throwIfAborted()
        resources=material.resources.map(({status,path,bytes,sha256,reason})=>({status,path,bytes,sha256,reason:typeof reason==='string'&&/^[a-z0-9_]{1,80}$/i.test(reason)?reason:reason===undefined?undefined:'RESOURCE_READ_FAILED'}))
      }catch(error){
        status=materialShutdown.signal.aborted?'interrupted':signal.aborted?'timed-out':'failed'
        reason=/^[A-Z][A-Z0-9_]{1,63}$/.test(error.code??'')?error.code:undefined
      }
      const receipt=await command('router.materials.complete',{id:job.id,conversationId:job.conversationId,status,...resources?{resources}:{},...reason?{reason}:{}})
      if(receipt.result.eventId)void kickGroup(job.conversationId).catch(()=>{})
    })
    materialJobs.set(job.id,flight)
    void flight.finally(()=>materialJobs.delete(job.id)).catch(error=>ctx.logger?.warn?.(error.code??'ROUTER_MATERIAL_JOB_FAILED'))
  }
  async function submitMaterials(args){
    if(closed)fail('TASK_SESSION_CLOSED')
    const {result:{materials}}=await command('router.materials.submit',args)
    if(materials.state==='pending'&&!closed)launchMaterialJob(materials)
    return {fetchId:materials.id,status:materials.state==='pending'?'accepted':materials.state}
  }
  function deliverRouterSupplement(taskId,hostLiveBinding){
    if(!hostLiveBinding)return
    // Commit first. A live steer that loses the lease leaves the durable wake.
    const delivery=(routerLiveDeliveries.get(taskId)??Promise.resolve()).catch(()=>{}).then(()=>hostScheduler(async()=>{
      const current=await requireTask(taskId),live=taskSessions.liveBinding?.(taskId)
      if(closed||live?.leaseEpoch!==hostLiveBinding.leaseEpoch||current.requirementRevision!==hostLiveBinding.requirementRevision)return
      const sources=(await Promise.all(current.sourceRefs.map(sourceId=>query('source.get',{sourceId})))).filter(Boolean)
      const materials=await Promise.all(sources.map(source=>materializeSource(taskId,source)))
      if(!closed)await taskSessions.supplement({task:await taskInputWithDependencies(current),sources,materials})
    }))
    routerLiveDeliveries.set(taskId,delivery)
    sourceProjections.add(delivery)
    void delivery.catch(error=>ctx.logger?.warn?.(error.code??'ROUTER_SUPPLEMENT_DELIVERY_FAILED')).finally(()=>{
      sourceProjections.delete(delivery)
      if(routerLiveDeliveries.get(taskId)===delivery)routerLiveDeliveries.delete(taskId)
    })
  }
  async function linkRouterInbox(args){
    const submit=hostLiveBinding=>command('router.inbox-link',{...args,...hostLiveBinding?{hostLiveBinding}:{}},'router-inbox:'+args.operationId)
    if(args.relation==='reference')return submit()
    return admitTask(args.taskId,async()=>{
      // Existing Work only. A stable source/version operation cannot dispatch twice.
      const hostLiveBinding=args.relation==='supplement'?taskSessions.liveBinding?.(args.taskId):undefined
      const receipt=await submit(hostLiveBinding)
      if(['supplemented','reopened'].includes(receipt.result.status)){
        failures.delete(args.taskId)
        deliverRouterSupplement(args.taskId,hostLiveBinding)
        void hostScheduler(()=>schedulePending())
      }
      return receipt
    })
  }
  async function applyDirectTaskAction(args){
    if(args.kind==='materialize'){
      // The Work claim loads its own authorized source materials; the Router only publishes the plan.
      for(const entry of args.tasks){const task=await requireTask(entry.taskId);taskCache.set(task.taskId,topicTaskView(task))}
      void hostScheduler(()=>schedulePending());return
    }
    return admitTask(args.taskId,async(oldTask,oldExecutions)=>{
      let task=await requireTask(args.taskId);const source=args.source
      if(task.effectReconciliations?.some(row=>row.state==='prepared')){if(oldTask)await oldTask;task=await settlePreparedEffectsForRouter(task)}
      if(source.groupId!==args.conversationId||await workScope(task)!==args.conversationId)fail('TASK_SESSION_SOURCE_FORBIDDEN')
      if(args.request!==undefined&&!['revise','reopen'].includes(args.kind))fail('TASK_CONTEXT_CLASSIFICATION_CONFLICT')
      if(['supplement','resume'].includes(args.kind)&&[args.objective,args.title,args.requirements,args.control,args.request].some(value=>value!==undefined))fail('TASK_CONTEXT_CLASSIFICATION_CONFLICT')
      const action={taskId:task.taskId,expectedRequirementRevision:args.expectedRequirementRevision,expectedControlRevision:args.expectedControlRevision,operationId:args.operationId,
        ...(['supplement','resume'].includes(args.kind)?{messageId:args.operationId,text:args.text??source.text}:{}),
        ...(args.kind==='resume'?{humanRequestId:args.humanRequestId,expectedContextRevision:args.expectedContextRevision,reason:args.reason}:{}),
        ...(['revise','reopen'].includes(args.kind)?{text:args.text??source.text,...(args.request!==undefined?{request:args.request}:{}),...(args.objective!==undefined?{objective:args.objective}:{}),...(args.title!==undefined?{title:args.title}:{}),...(args.requirements!==undefined?{requirements:args.requirements}:{}),...(args.milestone!==undefined?{milestone:args.milestone}:{})}:{}),
        ...(args.kind==='control'?{control:args.control,reason:args.reason??source.text}:{}),
        ...(args.kind==='arrange'?{expectedArrangementRevision:args.expectedArrangementRevision,dependencies:args.dependencies}:{})}
      if(args.replaceActiveGoalQuote!==undefined)action.replaceActiveGoalQuote=args.replaceActiveGoalQuote
      const hostLiveBinding=args.kind==='supplement'?taskSessions.liveBinding?.(task.taskId):undefined
      const receipt=await command('router.task-action',{conversationId:args.conversationId,generation:args.generation,sourceId:source.sourceId,messageVersion:source.version,operationId:args.operationId,kind:'task.'+args.kind,action,inputSource:args.sourceId!==undefined,...(args.handoff!==undefined?{handoff:args.handoff}:{}),...(hostLiveBinding?{hostLiveBinding}:{}),...(args.sameGoal!==undefined?{sameGoal:args.sameGoal}:{}),...args.assessmentRef?{assessmentRef:args.assessmentRef}:{},...args.continuationKey!==undefined?{continuationKey:args.continuationKey}:{},...args.continuation!==undefined?{continuation:args.continuation}:{}},'router-action:'+args.operationId)
      if(receipt.result.status==='already-continued')return receipt
      // 重放只补排空尚未退出的原租约，不能取消后续已经合法启动的新轮次。
      const originalLease=!task.drained&&task.leaseEpoch===receipt.result.task.leaseEpoch&&task.requirementRevision===receipt.result.task.requirementRevision&&task.controlRevision===receipt.result.task.controlRevision
      if(!(args.kind==='supplement'||args.kind==='resume'&&args.humanRequestId!==undefined)&&(!receipt.replayed||originalLease))await cancelLiveTask(task.taskId,oldTask,oldExecutions)
      if(!receipt.replayed)failures.delete(task.taskId)
      if(args.kind==='supplement')deliverRouterSupplement(task.taskId,hostLiveBinding)
      void hostScheduler(()=>schedulePending());return receipt
    })
  }
  // Compare old frozen requests through one read projection; never mutate their payload/digest.
  function canonicalReplyRequest(value){
    const {atOpenDingTalkIds,replyToSenderOpenDingTalkId,...request}=value
    return clean({...request,...notificationAudience(value)})
  }
  async function prepareDirectReply(args,exec){
    const measure=(phase,run)=>exec?.agent.measurePhase?exec.agent.measurePhase(phase,run):run()
    const source=args.source,selection=args.taskDelivery,kind=selection?'status':args.kind??'router-reply',notificationId=args.outboundId
    const audience=notificationAudience(args)
    const explicitAudience=kind!=='platform-reply'&&audience.recipientActorIds!==undefined
    const boundTaskId=selection?.taskId??args.completionBinding?.taskId??args.blockedBinding?.taskId
    const finalReply=kind==='platform-reply'||!!selection||explicitAudience
    let explicitQuote=args.replyToSource===true
    const previous=await measure('router-reply-lookup',()=>query('notification.get',{notificationId}))
    const channels=ctx.get('channels'),context=channels.groupContext(source.groupId)
    const transport=channels.transports.get(context?.channelId)
    const supportsQuote=transport?.capabilities?.quotedReplies?.includes(context?.type)
    let boundTask,requestedRecipients=audience.recipientActorIds
    if(selection?.reportedFiles&&previous?.payload.privateFileRecipientActorId!==undefined){
      const recipient=previous.payload.privateFileRecipientActorId
      if(args.atAll||requestedRecipients?.some(actor=>actor!==recipient))fail('DYNAMIC_COMMAND_ID_CONFLICT')
      requestedRecipients=[recipient]
      explicitQuote=false
    }
    if(boundTaskId&&!explicitAudience&&!explicitQuote&&!args.atAll){
      if(previous)requestedRecipients=notificationAudience(previous.payload).recipientActorIds
      else if((!selection||args.completionBinding)&&context?.type==='chat-room'){
        boundTask=await requireTask(boundTaskId)
        requestedRecipients=boundTask.groupId===source.groupId&&Object.hasOwn(context.participants,boundTask.ownerActorId)?[boundTask.ownerActorId]:[]
      }
    }
    // 已绑定原提问的文字结论和直接答复优先引用；主动进展和附件保持原格式。
    const canQuote=kind!=='platform-reply'&&source.channel==='im'&&!args.atAll
      &&(requestedRecipients===undefined||requestedRecipients.includes(source.actorId))
    const preferDirectQuote=!previous&&!!exec&&!selection&&!args.artifactFiles?.length
      &&(args.replyPurpose!=='task-update'||args.preferOutcomeQuote===true)&&canQuote&&supportsQuote
    const targetedReply=finalReply||!!boundTaskId&&context?.type==='chat-room'||preferDirectQuote
    const messages=residentStore.getGroup(source.groupId)?.messages??[]
    const textReply=!!exec&&!selection&&!args.artifactFiles?.length
    const fallbackRecipients=requestedRecipients??[source.actorId]
    const frozenPlain=previous?.payload.replyRequest?.unquoted===true
    let unquoted=frozenPlain||!previous&&args.unquoted===true
    let standaloneMarkdown=previous?previous.payload.textFormat==='markdown'
      :!explicitQuote&&!preferDirectQuote&&!!exec&&kind!=='platform-reply'&&transport?.capabilities?.standaloneMarkdown===true
    const defaultQuote=!explicitQuote&&!standaloneMarkdown&&targetedReply&&canQuote
      &&(previous?previous.payload.sourceMessageId===source.messageId&&previous.payload.actorId===source.actorId:supportsQuote)
    if(!previous&&textReply&&!unquoted&&(explicitQuote||defaultQuote)){
      const target=messages.find(message=>message.messageId===source.messageId&&!['web','internal'].includes(message.sourceKind))
      unquoted=!supportsQuote||!canQuote||!target||conversationMessageActorId(target)!==source.actorId
    }
    if(unquoted&&!previous)standaloneMarkdown=transport?.capabilities?.standaloneMarkdown===true
    const quoteSource=!unquoted&&(explicitQuote||defaultQuote)
    const replyToMessageId=unquoted||standaloneMarkdown?undefined:quoteSource?source.messageId:targetedReply?args.replyToMessageId:args.replyToMessageId??source.messageId
    const replyToActorId=unquoted||standaloneMarkdown?undefined:quoteSource?source.actorId:targetedReply?audience.replyToActorId:audience.replyToActorId??source.actorId
    const recipients=[...new Set(unquoted?fallbackRecipients:requestedRecipients??(explicitQuote&&!textReply||targetedReply&&!defaultQuote&&!explicitQuote?[]:[source.actorId]))]
    const bindings=clean({completionBinding:args.completionBinding,blockedBinding:args.blockedBinding,milestoneTaskId:args.milestoneBinding?.taskId})
    const request=clean({kind,sourceId:source.sourceId,sourceVersion:source.version,text:args.text,taskDelivery:selection,...bindings,...(args.replyPurpose?{replyPurpose:args.replyPurpose}:{}),
      replyToMessageId,replyToActorId,recipientActorIds:recipients,...unquoted?{unquoted:true}:{},...(args.atAll?{atAll:true}:{}),artifactFiles:args.artifactFiles??[]})
    if(previous){
      const p=previous.payload
      const frozen=args.frozen===true&&kind==='platform-reply'
      const saved=canonicalReplyRequest(frozen?{kind:previous.kind,sourceId:p.sourceId,sourceVersion:p.sourceVersion,text:p.text,
        replyToMessageId:p.sourceMessageId,replyToActorId:notificationAudience(p).replyToActorId??p.actorId,recipientActorIds:notificationAudience(p).recipientActorIds??[],...(p.atAll?{atAll:true}:{}),artifactFiles:p.artifactFiles??[]}
        :p.replyRequest??{kind:previous.kind,sourceId:p.sourceId,sourceVersion:p.sourceVersion,text:p.text,taskDelivery:p.taskDelivery,
          replyToMessageId:p.sourceMessageId,replyToActorId:notificationAudience(p).replyToActorId??p.actorId,recipientActorIds:notificationAudience(p).recipientActorIds??[],...(p.atAll?{atAll:true}:{}),artifactFiles:p.artifactFiles??[]})
      if(previous.kind!==kind||hash(canonicalReplyRequest(request))!==hash(saved))fail('DYNAMIC_COMMAND_ID_CONFLICT')
      void deliverNotifications();return {notification:{...previous,payload:{...canonicalReplyRequest(p),...p.replyRequest?{replyRequest:canonicalReplyRequest(p.replyRequest)}:{}}}}
    }
    // Frozen historical requests returned above retain their original receipt.
    if(selection&&args.completionBinding&&selection.taskId!==args.completionBinding.taskId)fail('TASK_DELIVERY_COMPLETION_MISMATCH')
    if(kind!=='platform-reply'&&args.replyPurpose==='acknowledgement')fail('ROUTER_REPLY_REQUIRES_RESULT')
    if(quoteSource){
      const {target}=conversationNotificationRouting(messages,{replyToMessageId,recipientActorIds:recipients,atAll:args.atAll})
      if(conversationMessageActorId(target)!==replyToActorId)fail('DYNAMIC_DIRECT_SOURCE_INVALID')
    }else if(requestedRecipients!==undefined)finalConversationNotificationRouting(messages,{recipientActorIds:recipients})
    let artifactFiles=args.artifactFiles??[]
    if(selection){
      const task=boundTask?.taskId===selection.taskId?boundTask:await requireTask(selection.taskId)
      const conversationId=await workScope(task)
      if(conversationId!==source.groupId||source.retracted||source.authorizationRevoked||source.triageHold||source.archiveRestoreHold
        ||task.status!=='completed'||task.archivedAt||task.requirementRevision!==selection.requirementRevision||task.archiveRestore?.reviewRequired)fail('TASK_DELIVERY_SOURCE_STALE')
      if(context?.type==='chat'&&!args.completionBinding&&(args.atAll||requestedRecipients?.some(actor=>actor!==channels.privateScopeActor(context,conversationId))))fail('CHANNEL_TARGET_AUDIENCE_INVALID')
      if(selection.reportedFiles){
        const reported=(await query('task.reported-delivery-files',{taskId:task.taskId,conversationId,requirementRevision:selection.requirementRevision})).map(file=>file.path)
        if(!selection.reportedFiles.every(file=>reported.includes(file.path)))fail('TASK_DELIVERY_ARTIFACT_NOT_REPORTED')
        artifactFiles=await freezeSingleTaskFiles({reported,selected:selection.reportedFiles,
          task,directory:await taskWorkspace(root,task.taskId,task),files:deliveryFiles,reportedDelivery:true})
      }else artifactFiles=selection.artifactIds.map(id=>{
        const file=task.completion?.result?.artifactFiles?.find(file=>file.artifact.artifactId===id)
        if(!file)fail('TASK_DELIVERY_ARTIFACT_NOT_REPORTED')
        return file
      })
      await deliveryFiles.validateManifest(artifactFiles.map(file=>file.artifact),task)
    }
    // Web 的请求 ID 由客户端提供；同一原文里完整写出的同值标记可以回到原网页。
    const internalMessageId=exec&&kind==='router-reply'&&transport?.capabilities?.replySurface==='web'
      ?replyInternalId(source.messageId,source.text):source.messageId
    const internalIds=[source.sourceId,source.groupId,internalMessageId,source.actorId,notificationId,replyInternalId(selection?.taskId,source.text)]
    const attachmentDeliveryUnsupported=artifactFiles.length>0&&channels.fileDeliveryUnsupported(source.groupId)
    const maxAttachmentSendBytes=artifactFiles.length?channels.attachmentSendLimit(source.groupId):undefined
    const presented=exec&&transport?.formatNewReplyText?transport.formatNewReplyText(args.text):args.text
    const replyText=attachmentDeliveryUnsupported?withoutAttachmentPromise(presented):presented
    const text=finalReply?prepareConversationNotification({conversationId:source.groupId,text:replyText,replyToMessageId,replyToActorId,
      recipientActorIds:recipients,atAll:args.atAll,artifactFiles,signature:legacy.getAgentConfig().replySignature,internalIds}).text:replyText
    assertConversationReply(text,internalIds)
    if(exec||args.milestoneBinding){
      assertNoConversationReplySecrets(args.text)
      exec?.signal.throwIfAborted()
    }
    const receipt=await measure('router-reply-register',()=>command('notification.prepare',{notificationId,...args.assessmentRef?{assessmentRef:args.assessmentRef}:{},...args.teamReview!==undefined?{teamReview:args.teamReview}:{},...attachmentDeliveryUnsupported?{attachmentDeliveryUnsupported:true}:{},...maxAttachmentSendBytes?{maxAttachmentSendBytes}:{},...args.milestoneBinding?{milestoneBinding:args.milestoneBinding}:{},...exec?{routerGeneration:args.generation}:{},taskId:selection?.taskId??null,requirementRevision:selection?.requirementRevision??1,kind,
      payload:{text,...args.backgroundSelfCheck?{backgroundSelfCheck:true}:{},...standaloneMarkdown?{textFormat:'markdown'}:{},...bindings,conversationId:source.groupId,sourceId:source.sourceId,sourceVersion:source.version,sourceMessageId:replyToMessageId,actorId:replyToActorId,
        sourceRef:{messageId:source.messageId,messageVersion:source.version,actorId:source.actorId},replyToMessageId,replyToActorId,
        recipientActorIds:recipients,...(args.atAll?{atAll:true}:{}),replyKind:'substantive',taskIds:selection?[selection.taskId]:[],topicRefs:[],replyRequest:request,...(args.replyPurpose?{replyPurpose:args.replyPurpose}:{}),
        ...(selection?{taskDelivery:selection}:{}),...(artifactFiles.length?{artifactFiles,deliveryId:notificationId}:{})}},'prepare-notification:'+notificationId))
    void deliverNotifications();return receipt.result
  }
  async function notifyTaskMilestone(binding,{text},signal){
    if(!await currentTask(binding))fail('TASK_SESSION_STALE')
    const task=await requireTask(binding.taskId), m=currentTaskMilestone(task)
    if(!m)fail('TASK_MILESTONE_NOT_PLANNED')
    if(m.notificationId){
      const status=await query('task.milestone',{taskId:task.taskId})
      return {state:status.state,park:m.waitForDelivery&&status.state!=='delivered'}
    }
    if(typeof text!=='string'||!text.trim()||text.length>1200)fail('TASK_MILESTONE_INVALID')
    const source=await query('source.get',{sourceId:m.sourceId})
    if(!source||source.version!==m.sourceVersion||source.groupId!==await workScope(task)||source.authorizationRevoked||source.retracted)fail('TASK_MILESTONE_STALE')
    assertConversationReply(text,await replyInternalIds(task))
    signal.throwIfAborted()
    const {notification}=await prepareDirectReply({source,text:text.trim(),outboundId:taskMilestoneId(task,m),
      recipientActorIds:[source.actorId],replyPurpose:'task-update',milestoneBinding:binding})
    return {state:notification.state,park:m.waitForDelivery&&notification.state!=='delivered'}
  }
  async function prepareDirectPlatformReply(args){
    await args.preflight?.()
    if(args.directSource){
      const source=await query('source.get',{sourceId:args.directSource.sourceId})
      if(!source||source.groupId!==args.groupId||source.actorId!==args.directSource.actorId||source.version!==args.sourceVersion)fail('PLATFORM_SOURCE_STALE')
      await prepareDirectReply({...args,source,kind:'platform-reply'})
    }else{
      // 旧排期沿冻结的来源身份交付，不恢复 Topic 推理或改写 unit 身份。
      const {replyToMessageId,replyToActorId:replyToSenderOpenDingTalkId}=notificationAudience(args)
      const fact=fixedReplyFact({...args,replyToMessageId,replyToSenderOpenDingTalkId})
      const source=(await query('source.list',{groupId:args.groupId})).find(item=>item.messageId===(args.sourceRef?.messageId??replyToMessageId)&&item.version===args.sourceVersion&&item.actorId===(args.sourceRef?.actorId??replyToSenderOpenDingTalkId))
      if(!source)fail('PLATFORM_SOURCE_STALE')
      await frozenReply({...args,replyToMessageId,replyToSenderOpenDingTalkId})
      if(args.artifactFiles?.length)await deliveryFiles.validateManifest(args.artifactFiles.map(file=>file.artifact),{platformSource:args.artifactFiles[0].artifact.platformSource})
      assertConversationReply(args.text,[source.sourceId,source.groupId,source.messageId,source.actorId,args.outboundId])
      await command('notification.prepare',{notificationId:args.outboundId,taskId:null,requirementRevision:1,kind:'fixed-topic-reply',payload:{text:args.text,conversationId:args.groupId,sourceId:source.sourceId,sourceVersion:source.version,sourceMessageId:replyToMessageId,actorId:replyToSenderOpenDingTalkId,sourceRef:args.sourceRef,replyToMessageId,replyToSenderOpenDingTalkId,atOpenDingTalkIds:notificationAudience(args).recipientActorIds??[],...(args.atAll?{atAll:true}:{}),replyKind:'substantive',taskIds:[],topicRefs:[],fact,...(args.artifactFiles?.length?{artifactFiles:args.artifactFiles}:{})}},'prepare-notification:'+args.outboundId)
      void deliverNotifications()
    }
    return residentStore.getGroup(args.groupId)
  }
  const readPlatformTasks=async (groupId,{includeEvidence=false}={})=>Promise.all((await query('router.work-list',{conversationId:groupId})).map(async task=>{
    const executions=await query('execution.list',{taskId:task.taskId})
    const pendingWake=task.status==='active'&&task.drained&&(await query('wake.list',{taskId:task.taskId})).some(wake=>wake.state==='pending')
    const stages=includeEvidence?executions.flatMap(run=>{
      const stage=run.stageProgress
      return stage&&['requirementRevision','controlRevision'].every(key=>stage[key]===task[key]&&run[key]===task[key])
        &&stage.inputVersion===run.inputVersion&&stage.leaseEpoch===run.leaseEpoch?[stage]:[]
    }).slice(-5):[]
    return {...task,groupId,state:taskBoardState(task,executions,pendingWake),completedAt:task.completion?.at??null,...includeEvidence?{reportStages:stages}:{}}
  }))
  const followUpGrantActive=wake=>{
    const binding=residentStore.getPlatformSchedule(wake.grantSessionId)
    return !!binding&&!!binding.routerFollowUp&&!binding.managementKey&&!['cancelled','superseded','expired'].includes(binding.outcome)
      &&binding.sourceId===wake.grantSourceId&&binding.messageVersion===wake.grantVersion&&binding.groupId===wake.grantGroupId&&binding.actorId===wake.actorId
  }
  const dispatchFollowUp=async(binding,grant,occurrenceAt,scheduleId)=>{
    const channels=ctx.get('channels'),origin=await query('source.get',{sourceId:grant.sourceId})
    if(!origin||origin.groupId!==grant.groupId||origin.version!==grant.messageVersion||origin.actorId!==grant.actorId
      ||origin.retracted||origin.authorizationRevoked||origin.triageHold||origin.archiveRestoreHold
      ||!await query('router.source-latest',{conversationId:grant.groupId,sourceId:grant.sourceId,messageVersion:grant.messageVersion}))return false
    const groups=binding.routerFollowUp==='authorized'?residentStore.listGroups().map(row=>row.groupId):[binding.groupId]
    for(const conversationId of new Set(groups)){
      if(closed)return
      const group=channels.groupContext(conversationId)
      if(!group||!Object.hasOwn(group.participants??{},binding.actorId))continue
      try{channels.assertGroupTarget(conversationId)}catch{continue}
      const existing=await query('router.follow-up.wake',{conversationId,scheduleId,occurrenceAt})
      if(existing){if(existing.state==='pending')void kickGroup(conversationId).catch(()=>{});continue}
      const anchor=conversationId===binding.groupId?{sourceId:binding.sourceId,version:binding.messageVersion}
        :await query('router.follow-up.anchor',{conversationId,actorId:binding.actorId})
      if(!anchor)continue
      const wake={grantSessionId:grant.sessionId,grantSourceId:grant.sourceId,grantVersion:grant.messageVersion,grantGroupId:grant.groupId,
        scheduleId,occurrenceAt,actorId:binding.actorId,sourceId:anchor.sourceId,sourceVersion:anchor.version,
        instruction:conversationId===binding.groupId?binding.prompt:'查看本渠道原发起人已有授权的任务，判断是否有需要继续推进或询问的事项。'}
      if(!followUpGrantActive(wake))return false
      const receipt=await command('router.follow-up.enqueue',{conversationId,wake},'router-follow-up:'+hash([conversationId,scheduleId,occurrenceAt]))
      if(receipt.result?.status==='queued')void kickGroup(conversationId).catch(()=>{})
    }
  }
  const platformSchedules=config.globalRouter===true?{close:()=>{},hasInflight:()=>false}:createPlatformSchedules({ctx,store:residentStore,legacy,root,models,dispatchFollowUp,
    readTasks:readPlatformTasks,appendOutbox:prepareDirectPlatformReply,
    notify:undefined})
  const lookupTimezone=groupId=>residentStore.getGroup(groupId)?.timezone??legacy.getAgentConfig().timezone??Intl.DateTimeFormat().resolvedOptions().timeZone
  readonlyLookups=createRouterReadonlyLookups({ctx,query,command,timezone:lookupTimezone,models:()=>roleModels('router'),selfCheckBatchMs:config.selfCheckBatchMs,schedule:(groupId,options)=>kickGroup(groupId,config.globalRouter===true?options:undefined)})
  const dailyReviewEnabled=()=>!closed&&config.globalRouter===true&&reflection&&reflection.config?.enabled!==false
  async function listDailyCompletions({day,timezone,cutoff,after,firstReviewDay,signal}){
    if(!dailyReviewEnabled()||firstReviewDay&&day<firstReviewDay)return []
    const candidates=new Map()
    for await(const event of taskDayEvents(store,{day,timezone,cutoff})){
      signal?.throwIfAborted()
      if(closed)break
      if(event.kind==='task.completed'&&event.commandId&&!(Date.parse(event.recordedAt)<=after)){
        candidates.set(event.commandId,{taskId:event.taskId,commandId:event.commandId,day,timezone,cutoff})
      }
    }
    return [...candidates.values()]
  }
  function reviewDailyTasks(pendingTasks,{signal}={}){
    if(!dailyReviewEnabled())return pendingTasks
    return dailyTasksReviewFlight??=(async()=>{
      const pending=[]
      for(const candidate of pendingTasks){
        if(closed||signal?.aborted)return pendingTasks
        const {taskId,commandId,day,timezone,cutoff}=candidate
        const acceptTimestamp=value=>inDay(value,day,timezone,cutoff)
        try{
          const completion=()=>query('router.daily-review.completion',{taskId,commandId})
          const record=await completion()
          if(!record||!acceptTimestamp(record.event.recordedAt))continue
          if(!record.drained){pending.push(candidate);continue}
          const evidenceAt=value=>acceptTimestamp(value)&&(typeof value==='number'?value:Date.parse(value))<=Date.parse(record.event.recordedAt)
          if(!await reflection.review({store,taskSnapshot:record.task,selfCheck:true,ownerActorId:config.ownerActorId,model:roleModels('router'),signal,acceptTimestamp:evidenceAt,
            readProgress:task=>routerTaskProgress(task,{persistence:ctx.get('sessionPersistence'),limit:40,acceptTimestamp:evidenceAt}).catch(()=>({coverage:'unavailable',activities:[]})),
            validate:async()=>!closed&&!signal?.aborted&&(await completion())?.drained===true,
            onReview:archives?(id,report)=>archives.recordReview(id,report):undefined},record.event))pending.push(candidate)
        }catch(error){
          pending.push(candidate)
          if(!signal?.aborted)ctx.logger?.warn?.(error.code??'DAILY_TASK_REVIEW_FAILED')
        }
      }
      return pending
    })().finally(()=>{dailyTasksReviewFlight=undefined})
  }
  function curateChannelKnowledge(options){
    return dailyKnowledgeFlight??=runChannelKnowledge(options).finally(()=>{dailyKnowledgeFlight=undefined})
  }
  async function runChannelKnowledge({day,timezone,cutoff,after,sourceAfter=null,checkpoint,signal:parentSignal}){
    if(closed||config.globalRouter!==true||!shared||!day)return
    const signal=AbortSignal.any([parentSignal,dailyKnowledgeShutdown.signal,AbortSignal.timeout(15*60_000)].filter(Boolean))
    const from=Math.max(dayCutoff(cutoff,shiftDay(day,-1),timezone)+1,after??0)
    if(from>cutoff)return
    const channels=ctx.get('channels')
    const principal={actorId:GLOBAL_ROUTER_SESSION,conversationId:GLOBAL_ROUTER_SCOPE}
    const check=async source=>{
      signal.throwIfAborted()
      if(closed||!inDay(source.timestamp,day,timezone,cutoff)||Date.parse(source.timestamp)<from)return false
      const context=channels.groupContext(source.groupId),fact=context?.messageFacts?.[source.messageId]
      if(context?.type!=='chat-room'
        ||fact?.retracted||fact?.automated||fact?.actorId!==source.actorId||fact?.version!==source.version)return false
      try{
        channels.assertGroupTarget(source.groupId)
        const current=await sharedCurrentSource(source.sourceId,source.groupId,source.actorId,source.version)
        return current.timestamp===source.timestamp&&current.text===source.text
      }catch(error){
        if(['SHARED_SOURCE_STALE','DINGTALK_CHANNEL_SWITCH_BLOCKED','CHANNEL_RECONFIGURING'].includes(error.code))return false
        throw error
      }
    }
    const secrets=await workLogSecrets(config,ctx.get('credentials'),ctx.get('launchEnvironment'))
    let cursor=sourceAfter,model
    do{
      signal.throwIfAborted()
      const page=await query('router.daily-knowledge-sources',{from,through:cutoff,after:cursor})
      await curateDailyKnowledge({day,sources:page.items,signal,secrets,check,
        resolve:()=>model??=ctx.nativePiProvider.official.resolve({...roleModels('router'),signal},{credentials:ctx.get('credentials')}),
        read:async request=>(await shared.execute(principal,request,{signal,source:{kind:'router-daily-knowledge-read',day}})).result,
        write:(request,options)=>shared.execute(principal,request,{...options,signal,patchExisting:request.action==='update'}),
      })
      cursor=page.nextAfter
      if(cursor)await checkpoint?.(cursor)
    }while(cursor!==null)
  }
  function curateDailyReview({day,timezone,cutoff,signal}){
    if(!dailyReviewEnabled())return
    return dailyMaintenanceFlight??=(async()=>{
      day??=localStamp(cutoff,timezone)?.day
      const routerFacts=day?await collectRouterDay({persistence:ctx.get('sessionPersistence'),day,timezone,cutoff}):[]
      await reflection.maintenance?.scheduleDailyReview(cutoff,cutoff+86400000,signal,{day,routerFacts})
    })().finally(()=>{dailyMaintenanceFlight=undefined})
  }
  function continueStandaloneSelfCheck(args){
    return admitTask(args.taskId,async()=>{
      const receipt=await command('router.self-check.continue',args,'router-self-check-continue:'+args.operationId)
      if(receipt.result.status==='already-continued')return receipt
      if(!receipt.replayed)failures.delete(args.taskId)
      void hostScheduler(()=>schedulePending())
      return receipt
    })
  }
  function refreshPlannedSelfCheck(){
    if(closed||config.globalRouter!==true)return
    plannedSelfCheckDirty=true
    if(plannedSelfCheckFlight)return
    clearTimeout(plannedSelfCheckTimer)
    // Never wait for the timer query/admission on an ingress or Work response.
    plannedSelfCheckFlight=Promise.resolve().then(()=>hostScheduler(async()=>{
      while(!closed&&plannedSelfCheckDirty){
        plannedSelfCheckDirty=false
        const now=Date.now()
        let nextAt=await query('router.self-check.next-due',{now})
        if(closed)return
        if(nextAt!==null&&nextAt<=now){
          const {result}=await command('router.self-check.due',{now})
          nextAt=result.nextAt
          if(closed)return
          for(const id of result.conversations)void kickGroup(id).catch(error=>recordRouterFailure(id,error))
        }
        if(!plannedSelfCheckDirty&&nextAt!==null)
          plannedSelfCheckTimer=setTimeout(refreshPlannedSelfCheck,Math.min(2**31-1,Math.max(1,nextAt-Date.now()))).unref()
      }
    })).catch(error=>{
      ctx.logger?.warn?.(error.code??'ROUTER_SELF_CHECK_TIMER_FAILED')
      if(!closed)plannedSelfCheckTimer=setTimeout(refreshPlannedSelfCheck,5000).unref()
    }).finally(()=>{
      plannedSelfCheckFlight=undefined
      if(plannedSelfCheckDirty)refreshPlannedSelfCheck()
    })
  }
  function routerSelfCheck(now=Date.now()){
    if(closed||config.globalRouter!==true||now<nextSelfCheckAt)return Promise.resolve()
    return selfCheckFlight??=(async()=>{
      const prev=await query('router.self-check.clock')
      if(closed)return
      if(prev?.nextAt>now){nextSelfCheckAt=prev.nextAt;return}
      const result=(await command('router.self-check.tick',{now},'router-self-check:'+String(prev?.nextAt??now))).result
      nextSelfCheckAt=result.nextAt??now+ROUTER_SELF_CHECK_INTERVAL
      for(const id of result.conversations)void kickGroup(id).catch(()=>{})
    })().finally(()=>{selfCheckFlight=undefined})
  }
  const routerScheduleService=()=>ctx.get('schedule')
  async function legacyScheduleOrigins(scheduleId,requestDigest,signal){
    if(!requestDigest)fail('ROUTER_SCHEDULE_ORIGIN_UNPROVEN')
    const receipts=await ctx.get('sessionPersistence').readRouterScheduleOriginEvents(scheduleId,requestDigest,signal)
    const origins=new Map()
    for(const {conversationId,eventIds,sourceId,messageVersion} of receipts){
      for(const event of await query('router.batch-events',{conversationId,eventIds})){
        if(event?.kind!=='source.message'||!event.sourceId||!event.messageVersion
          ||sourceId!==undefined&&(event.sourceId!==sourceId||event.messageVersion!==messageVersion))continue
        origins.set(event.sourceId,{sourceId:event.sourceId,messageVersion:event.messageVersion})
      }
    }
    if(!origins.size)fail('ROUTER_SCHEDULE_ORIGIN_UNPROVEN')
    return [...origins.values()]
  }
  const scheduleOriginJobs=new Map(),scheduleOriginShutdown=new AbortController()
  async function retryScheduleOrigin(action,signal){
    for(let backoff=250;;backoff=Math.min(backoff*2,5000)){
      signal.throwIfAborted()
      try{return await action()}
      catch(error){
        signal.throwIfAborted()
        if(error.code==='ROUTER_SCHEDULE_EVENT_REQUIRED')throw error
        if(backoff===250)ctx.logger.warn('schedule origin: retrying ledger operation')
        await delay(backoff,undefined,{signal,ref:false})
      }
    }
  }
  function queueScheduleOrigin(eventId){
    if(closed||scheduleOriginJobs.has(eventId))return
    const signal=scheduleOriginShutdown.signal
    const work=(async()=>{
      // A lost admission response is not proof that the write failed. Only
      // start a read if the ledger actually recorded this occurrence as pending.
      const [event]=await retryScheduleOrigin(()=>query('router.batch-events',{
        conversationId:GLOBAL_ROUTER_SCOPE,eventIds:[eventId]
      }),signal)
      if(event?.scheduleOriginLookup!=='pending')return
      const {scheduleId,instruction}=event.schedule
      const table=(await retryScheduleOrigin(()=>routerScheduleService().getDomain(),signal)).table('tasks')
      const valid=row=>row?.sessionId===GLOBAL_ROUTER_SESSION&&!row.routerCancelled
        &&row.routerRequestDigest&&row.record?.prompt===instruction
      const timer=table.get(scheduleId)
      let proofs=[],status='unavailable'
      if(valid(timer)){
        try{
          proofs=await legacyScheduleOrigins(scheduleId,timer.routerRequestDigest,signal)
          status='ready'
        }catch(error){
          if(error.code!=='ROUTER_SCHEDULE_ORIGIN_UNPROVEN')status='read-failed'
        }
      }
      if(signal.aborted||closed)return
      const current=table.get(scheduleId)
      if(!valid(current)||current.routerRequestDigest!==timer?.routerRequestDigest)status='stale'
      const receipt={eventId,status,proofs:status==='ready'?proofs:[]}
      // Retry the same write, not the history read or the Router's decision.
      const {result}=await retryScheduleOrigin(()=>command('router.schedule.origin.finish',receipt,
        'schedule-origin-finish:'+hash(eventId)),signal)
      if(result.eventId&&!closed)void kickGroup(GLOBAL_ROUTER_SCOPE).catch(()=>{})
    })().catch(error=>{if(!signal.aborted)recordRouterFailure(GLOBAL_ROUTER_SCOPE,error)})
      .finally(()=>scheduleOriginJobs.delete(eventId))
    scheduleOriginJobs.set(eventId,work)
  }
  async function scheduleBinding(scheduleId,operationId,{authority,event,taskId,legacyOrigins}){
    const args={scheduleId,operationId,...authority,...event?{eventId:event.id}:{},...taskId?{taskId}:{},...legacyOrigins?{legacyOrigins}:{}}
    const kind=taskId?'bind':'revoke'
    return command('router.schedule.'+kind,args,'schedule-'+kind+':'+operationId)
  }
  const routerSchedules={
    list:async conversationId=>{
      const records=await routerScheduleService().list({sessionId:GLOBAL_ROUTER_SESSION})
      const visible=new Map((await query('router.schedule-visible',{conversationId,scheduleIds:records.map(record=>record.id)})).map(({scheduleId,targetTaskId})=>[scheduleId,targetTaskId]))
      return {schedules:records.filter(({id})=>visible.has(id)).map(({id,...record})=>({...record,scheduleId:id,targetTaskId:visible.get(id)}))}
    },
    create:async({title,prompt,at,every_seconds,requestId,targetTaskId,authority,creationEventIds},signal)=>{
      if(Number(at!==undefined)+Number(every_seconds!==undefined)!==1)fail('ROUTER_SCHEDULE_TIMING_REQUIRED')
      const record=await routerScheduleService().createRouter({title,prompt,at,every_seconds},requestId,signal,async(scheduleId,existing)=>{
        const binding=await query('router.schedule-binding',{scheduleId})
        if(!targetTaskId){if(binding)fail('ROUTER_SCHEDULE_AUTHORITY_REQUIRED');return}
        if(!authority||binding?.revoked||existing&&!binding)fail('ROUTER_SCHEDULE_AUTHORITY_REQUIRED')
        await scheduleBinding(scheduleId,requestId,{authority,taskId:targetTaskId})
      })
      return {status:'scheduled',scheduleId:record.id,at:record.scheduledAt,...record.everySeconds?{every_seconds:record.everySeconds}:{},...targetTaskId?{targetTaskId}:{},...creationEventIds?.length>1?{creationEventIds}:{}}
    },
    update:async({scheduleId,change,requestId,authority},signal)=>{
      if(!Object.keys(change).length)fail('ROUTER_SCHEDULE_CHANGE_REQUIRED')
      if(change.at!==undefined&&change.every_seconds!==undefined)fail('ROUTER_SCHEDULE_TIMING_REQUIRED')
      const scheduler=routerScheduleService()
      if(change.targetTaskId!==undefined){
        if(Object.keys(change).length!==1||!change.targetTaskId||!authority)fail('ROUTER_SCHEDULE_AUTHORITY_REQUIRED')
        const timers=(await scheduler.getDomain()).table('tasks')
        const getActive=()=>{
          const row=timers.get(scheduleId)
          if(row?.sessionId!==GLOBAL_ROUTER_SESSION||row.status!=='active'||row.routerCancelled)fail('ROUTER_SCHEDULE_NOT_FOUND')
          return row
        }
        const {routerRequestDigest}=getActive()
        const binding=await query('router.schedule-binding',{scheduleId})
        // Reading the shared Pi journal must not hold up unrelated due timers.
        const legacyOrigins=binding?undefined:await legacyScheduleOrigins(scheduleId,routerRequestDigest,signal)
        return scheduler.serialize(async()=>{
          signal.throwIfAborted()
          const {record,routerRequestDigest:currentDigest}=getActive()
          if(currentDigest!==routerRequestDigest)fail('ROUTER_SCHEDULE_ORIGIN_UNPROVEN')
          await scheduleBinding(scheduleId,requestId,{authority,taskId:change.targetTaskId,legacyOrigins})
          return {status:'updated',scheduleId,at:record.scheduledAt,...record.everySeconds?{every_seconds:record.everySeconds}:{},targetTaskId:change.targetTaskId}
        })
      }
      const expected=(await scheduler.list({sessionId:GLOBAL_ROUTER_SESSION})).find(record=>record.id===scheduleId)
      if(!expected)fail('ROUTER_SCHEDULE_NOT_FOUND')
      const timing=change.at!==undefined?{kind:'at',at:change.at}:change.every_seconds!==undefined?{kind:'every',every_seconds:change.every_seconds}:undefined
      const receipt=await scheduler.update({sessionId:GLOBAL_ROUTER_SESSION,id:scheduleId,expected,change:timing,title:change.title,prompt:change.prompt},signal,
        ()=>query('router.schedule-binding',{scheduleId,authorizeUpdate:true,authority}))
      return receipt.record?{status:receipt.updated?'updated':'unchanged',scheduleId,at:receipt.record.scheduledAt,...receipt.record.everySeconds?{every_seconds:receipt.record.everySeconds}:{}}:receipt
    },
    delete:async({scheduleId,requestId,authority,event},signal)=>{
      const receipt=await routerScheduleService().delete({sessionId:GLOBAL_ROUTER_SESSION,id:scheduleId},signal,async()=>{
        if(await query('router.schedule-binding',{scheduleId})){
          if(!authority)fail('ROUTER_SCHEDULE_AUTHORITY_REQUIRED')
          await scheduleBinding(scheduleId,requestId,{authority,event})
        }
      })
      return {status:receipt.deleted?'cancelled':'not-found',scheduleId}
    },
    followExisting:async({event,...args},signal)=>{
      if(!event.scheduleOriginResult){
        if(args.taskId!==undefined)fail('ROUTER_SCHEDULE_ORIGIN_UNPROVEN')
        signal.throwIfAborted()
        try{
          await command('router.schedule.origin.start',{eventId:event.id,conversationId:args.conversationId,generation:args.generation},
            'schedule-origin-start:'+hash(event.id))
        }finally{queueScheduleOrigin(event.id)}
        return {status:'accepted'}
      }
      if(event.scheduleOriginResult!=='ready')return {status:event.scheduleOriginResult==='stale'?'stale':event.scheduleOriginResult==='read-failed'?'read-failed':'origin-unavailable',tasks:[]}
      const timer=(await routerScheduleService().getDomain()).table('tasks').get(event.schedule.scheduleId)
      signal.throwIfAborted()
      if(timer?.sessionId!==GLOBAL_ROUTER_SESSION||timer.routerCancelled||timer.record?.prompt!==event.schedule.instruction)
        return {status:'stale',tasks:[]}
      if(args.taskId===undefined)return {status:'candidates',...await query('router.schedule-legacy-candidates',{...args,eventId:event.id})}
      const input={...args,eventId:event.id}
      const {result}=await command('router.schedule.follow-existing',input,'legacy-schedule-follow:'+hash(input))
      if(result.eventId)void kickGroup(result.conversationId).catch(()=>{})
      return {status:result.status,...result.eventId?{followUpEventId:result.eventId}:{}}
    },
    continue:(args,signal)=>admitTask(args.taskId,async()=>{
      const scheduler=routerScheduleService()
      const receipt=await scheduler.serialize(async()=>{
        signal.throwIfAborted()
        const event=(await query('router.batch-events',{conversationId:args.conversationId,eventIds:[args.eventId]}))[0]
        const timer=event?.schedule&&(await scheduler.getDomain()).table('tasks').get(event.schedule.scheduleId)
        if(!timer||timer.sessionId!==GLOBAL_ROUTER_SESSION||timer.routerCancelled
          ||event.legacyReminderOrigin&&timer.record?.prompt!==event.schedule.instruction)fail('ROUTER_SCHEDULE_GRANT_STALE')
        return command('router.schedule.continue',args,'schedule-continue:'+hash(args))
      })
      if(receipt.result.status==='already-continued')return receipt
      if(!receipt.replayed)failures.delete(args.taskId)
      void hostScheduler(()=>schedulePending())
      return receipt
    },args.conversationId),
    destinations:()=>ctx.get('channels').routerDeliveryTargets(),
    reply:async(event,{scopeId,text},exec,generation)=>{
      const effect=event.taskEventId??event.scheduleOriginEventId??event.id
      const outboundId=residentOperationId(GLOBAL_ROUTER_SCOPE,JSON.stringify(['schedule-reply',effect,scopeId]))
      if(event.scheduleOriginEventId){
        const existing=await query('notification.get',{notificationId:outboundId})
        if(existing)return existing.payload.text===text?{notification:existing}
          :{status:'delivery-conflict',existingNotificationId:existing.id,existingState:existing.state}
      }
      return prepareStandaloneChannelReply({scopeId,text,kind:'schedule-reply',generation,outboundId,
        metadata:{scheduleEventId:event.id},signal:exec.signal})
    }
  }
  async function prepareCrossChannelNotification(args,outboundId){
    try{
      // Different contents must reach the ledger comparison even when an
      // earlier equivalent alias already returned the original notification.
      return (await command('notification.prepare',args,'prepare-notification:'+outboundId+':'+hash(args.payload))).result
    }catch(error){
      if(error.code!=='ROUTER_CROSS_CHANNEL_DELIVERY_CONFLICT')throw error
      return {deliveryConflict:error.deliveryConflict??{}}
    }
  }
  async function prepareStandaloneChannelReply({scopeId,text,kind,generation,outboundId,metadata,signal,assessmentRef,replacementScopeId,audience,artifactFiles=[]}){
    const channels=ctx.get('channels'),allowDisconnected=kind==='cross-channel-reply'&&!!assessmentRef
    const target=channels.routerDeliveryTarget(scopeId,{allowDisconnected})
    if(!target){
      if(kind==='schedule-reply')fail('ROUTER_SCHEDULE_DESTINATION_UNAVAILABLE')
      return {status:'destination-unavailable'}
    }
    const existing=await query('notification.get',{notificationId:outboundId})
    if(existing)return {notification:channelReplyReceipt(existing)}
    const origin=channels.routerOrigin(scopeId)
    const transport=channels.transports.get(target.scheduleDestination.channelId)
    const destination=kind==='schedule-reply'?target:{channelDestination:target.scheduleDestination,...target.actorId?{actorId:target.actorId}:{}}
    const targetAudience=audience?channels.routerTargetAudience(scopeId,audience):{recipientActorIds:[]}
    const crossChannelTargetKey=kind==='cross-channel-reply'?channels.outboundTargetKey(target.scheduleDestination):undefined
    const payload={...destination,...metadata,...crossChannelTargetKey?{crossChannelTargetKey}:{},...kind==='cross-channel-reply'?{crossChannelTextKey:hash(text)}:{},...targetAudience,conversationId:scopeId,text:transport?.formatNewReplyText?transport.formatNewReplyText(text):text,
      ...(transport?.capabilities?.standaloneMarkdown&&!targetAudience.replyToMessageId?{textFormat:'markdown'}:{}),replyKind:'substantive',replyPurpose:'task-update',
      ...artifactFiles.length?{artifactFiles}:{}}
    assertConversationReply(payload.text,[scopeId,outboundId]);assertNoConversationReplySecrets(text);signal.throwIfAborted()
    // For assessed results, the normal outbox owns the transport retry. It
    // keeps the exact authorized target and text; an unknown send is read back.
    if(kind==='cross-channel-reply'&&artifactFiles.length&&channels.fileDeliveryUnsupported(scopeId))return {status:'attachment-unsupported'}
    if(kind==='cross-channel-reply'&&!allowDisconnected&&!channels.canDeliver({id:outboundId,kind,payload,state:'prepared'}))return {status:'destination-unavailable'}
    if(!residentStore.getGroup(scopeId))await residentStore.subscribe({groupId:scopeId,name:origin.conversationName??(origin.conversationType==='chat-room'?'未命名群聊':'未命名单聊')})
    signal.throwIfAborted()
    if(kind==='cross-channel-reply'&&!replacementScopeId){
      const current=channels.resolveRouterDestination(metadata.destinationName,{allowDisconnected})
      if(current.scopeId!==scopeId)return {status:current.status??'destination-unavailable'}
    }
    const maxAttachmentSendBytes=artifactFiles.length?channels.attachmentSendLimit(scopeId):undefined
    const args={notificationId:outboundId,routerGeneration:generation,...assessmentRef?{assessmentRef}:{},
      kind,taskId:null,requirementRevision:1,payload,...maxAttachmentSendBytes?{maxAttachmentSendBytes}:{}}
    const result=kind==='cross-channel-reply'?await prepareCrossChannelNotification(args,outboundId)
      :(await command('notification.prepare',args,'prepare-notification:'+outboundId)).result
    if(result.deliveryConflict)return {status:'delivery-conflict',...result.deliveryConflict}
    void deliverNotifications();return kind==='schedule-reply'?result:{notification:channelReplyReceipt(result.notification)}
  }
  async function sendCrossChannel(conversationId,generation,{eventId,destination,destinationSourceId,destinationType,destinationBy,text,assessmentRef,taskDelivery,recipientActorIds,recipientNames,replyToMessageId,atAll},exec){
    const bound=await query('router.cross-channel-request',{conversationId,eventId,destinationSourceId})
    if(!bound)return {status:'request-unavailable'}
    const replacement=bound.replacementRecipient
    if(destinationType||destinationBy||replacement){
      const selection=replacement?{type:replacement.type,by:'id',target:replacement.id}:{type:destinationType,by:destinationBy,target:destination}
      if(!selection.type||!selection.by||bound.replacementScopeId&&!replacement
        ||replacement&&(!assessmentRef?.replacementId||destinationType&&destinationType!==replacement.type)
        ||taskDelivery||recipientActorIds?.length||recipientNames?.length||replyToMessageId||atAll)return {status:'unsupported-recipient-delivery'}
      const channels=ctx.get('channels'),target=await channels.resolveRouterRecipient(conversationId,selection,exec.signal)
      if(!target)return {status:'destination-unavailable'}
      const scopeId='outbound-'+hash([target.channelId,target.accountId,selection.type,target.conversationId])
      if(replacement&&scopeId!==bound.replacementScopeId)return {status:'destination-unavailable'}
      const outboundId=reassessedReplyId(crossChannelReplyId(bound.request.effectId,scopeId),assessmentRef?.replacementId)
      const crossChannelTextKey=hash(text),existing=await query('notification.get',{notificationId:outboundId})
      if(existing)return existing.payload.crossChannelTextKey===crossChannelTextKey?{notification:channelReplyReceipt(existing)}
        :{status:'delivery-conflict',existingNotificationId:existing.id,existingState:existing.state,differences:['text'],unqueuedArtifactIds:[]}
      assertConversationReply(text,[scopeId,outboundId]);assertNoConversationReplySecrets(text)
      const channelDestination={channelId:target.channelId,conversationId:target.conversationId,type:selection.type}
      const crossChannelTargetKey=channels.outboundTargetKey({...channelDestination,accountKey:target.accountKey})
      const payload={conversationId:scopeId,channelDestination,crossChannelTextKey,...crossChannelTargetKey?{crossChannelTargetKey}:{},
        directRecipient:{accountId:target.accountId,...target.peerId?{peerId:target.peerId}:{}},...target.peerId?{actorId:'channel-actor-'+hash(JSON.stringify([target.channelId,target.peerId]))}:{},
        crossChannelRequest:bound.request,destinationName:destination,recipientActorIds:[],text,replyKind:'substantive',replyPurpose:'task-update'}
      if(!assessmentRef&&!channels.canDeliver({kind:'cross-channel-reply',payload,state:'prepared'}))return {status:'destination-unavailable'}
      const result=await prepareCrossChannelNotification({notificationId:outboundId,routerGeneration:generation,kind:'cross-channel-reply',
        ...assessmentRef?{assessmentRef}:{},taskId:null,requirementRevision:1,payload},outboundId)
      if(result.deliveryConflict)return {status:'delivery-conflict',...result.deliveryConflict}
      void deliverNotifications();return {notification:channelReplyReceipt(result.notification)}
    }
    const resolved=bound.replacementScopeId?{scopeId:bound.replacementScopeId}
      :ctx.get('channels').resolveRouterDestination(destination,{allowDisconnected:!!assessmentRef})
    if(!resolved.scopeId)return resolved
    if(resolved.scopeId===conversationId)return {status:'use-origin-reply'}
    let artifactFiles=[]
    if(taskDelivery){
      const task=await requireTask(taskDelivery.taskId)
      if(await workScope(task)!==conversationId||task.ownerActorId!==bound.source.actorId||task.status!=='completed'
        ||task.archivedAt||task.archiveRestoreHold||task.archiveRestore?.reviewRequired
        ||task.requirementRevision!==taskDelivery.requirementRevision||task.completion?.requirementRevision!==task.requirementRevision)
        fail('TASK_DELIVERY_SOURCE_STALE')
      artifactFiles=taskDelivery.artifactIds.map(id=>{
        const file=task.completion?.result?.artifactFiles?.find(item=>item.artifact.artifactId===id)
        if(!file)fail('TASK_DELIVERY_ARTIFACT_NOT_REPORTED')
        return file
      })
      await deliveryFiles.validateManifest(artifactFiles.map(file=>file.artifact),task)
    }
    return prepareStandaloneChannelReply({scopeId:resolved.scopeId,text,kind:'cross-channel-reply',generation,
      outboundId:reassessedReplyId(crossChannelReplyId(bound.request.effectId,resolved.scopeId),assessmentRef?.replacementId),
      metadata:{crossChannelRequest:bound.request,destinationName:destination,...taskDelivery?{crossChannelFileSelection:taskDelivery}:{}},
      signal:exec.signal,assessmentRef,replacementScopeId:bound.replacementScopeId,
      audience:{recipientActorIds,recipientNames,replyToMessageId,atAll},artifactFiles})
  }
  const externalProgress=config.globalRouter===true?createExternalProgressJobs({ctx,query,command,wake:readonlyLookups.wakeSelfCheck}):undefined
  const outcomeAssessment=config.globalRouter===true&&config.asyncOutcomeAssessment!==false?createRouterOutcomeAssessment({
    ctx,query,command,models:()=>roleModels('router'),schedule:scope=>kickGroup(scope,{foreground:true}),reportFailure:recordRouterFailure
  }):undefined
  const correctMessage=createMessageCorrection({channels:ctx.get('channels'),query,prepareReply:prepareDirectReply,stateDirectory:ctx.get('runtimePaths').state})
  residentRouter=await (config.globalRouter===true?openGlobalRouterLifecycle:openRouterLifecycle)({ctx,store,root,outcomeAssessment,settle:(args,id)=>command('router.settle',args,id),recordStage:recordResidentStage,models:()=>roleModels('router'),agentPreset:legacy.getAgentConfig().agentPreset,setupBusiness:(agentCtx,binding)=>{
    const platformPages=new Map()
    return registerResidentRouterTools(agentCtx,binding,{
    query,command,responsibilityFor,followUpGrantActive,...binding.global?{routerSchedules,sendCrossChannel,outcomeAssessment,externalProgress}:{},correctMessage,startLookup:args=>readonlyLookups.submit(args),
    ...binding.global?{startSelfCheck:args=>readonlyLookups.submit({...args,operationId:'self-check-review:'+hash([args.selfCheckEventId,[...args.taskIds].sort()])}),continueStandaloneSelfCheck}:{},
    applyTaskAction:applyDirectTaskAction,linkInbox:linkRouterInbox,submitMaterials,maintainShared:shared?routerMaintainShared:undefined,importShared:shared?importReportedWorkFile:undefined,publishShared:shared?routerPublishShared:undefined,forwardShared:(source,args,exec,validate)=>routerForwardShared(source,args,binding,exec,validate),prepareReply:(args,exec)=>{if([...platformPages.values()].some(page=>page.consumed<page.total))fail('platform_task_pages_unread');return prepareDirectReply(args,exec)},
    platformQuery:async(groupId,args)=>{
      const key=JSON.stringify([args.state??'all',args.day??null,args.limit??50])
      let snapshot=platformPages.get(key)
      if(!snapshot||(args.offset??0)===0){snapshot={tasks:await readPlatformTasks(groupId),asOf:Date.now(),timezone:lookupTimezone(groupId),consumed:0,total:0};platformPages.set(key,snapshot)}
      if((args.offset??0)>snapshot.consumed)fail('platform_task_page_gap')
      const page=platformTaskPage(snapshot.tasks,args,{groupId,timezone:snapshot.timezone,now:snapshot.asOf})
      snapshot.consumed=Math.max(snapshot.consumed,page.nextOffset);snapshot.total=page.total
      return page
    },
    platformConfig:groupId=>({responsibility:responsibilityFor(groupId),timezone:lookupTimezone(groupId),model:roleModels('router'),agentPreset:legacy.getAgentConfig().agentPreset,maxConcurrentTasks:taskLimit()??null}),
    platformScheduleList:groupId=>platformSchedules.list(groupId),
    platformScheduleUpdate:args=>platformSchedules.update({sourceMode:'direct',sourceId:args.source.sourceId,actorId:args.source.actorId,groupId:args.conversationId,requestId:args.requestId,messageId:args.source.messageId,messageVersion:args.source.version,timezone:residentStore.getGroup(args.conversationId)?.timezone??legacy.getAgentConfig().timezone??Intl.DateTimeFormat().resolvedOptions().timeZone},{scheduleId:args.scheduleId,change:args.change}),
    platformScheduleDelete:args=>platformSchedules.delete({sourceMode:'direct',sourceId:args.source.sourceId,actorId:args.source.actorId,groupId:args.conversationId,requestId:args.requestId,messageId:args.source.messageId,messageVersion:args.source.version,timezone:residentStore.getGroup(args.conversationId)?.timezone??legacy.getAgentConfig().timezone??Intl.DateTimeFormat().resolvedOptions().timeZone},{scheduleId:args.scheduleId}),
    platformSchedule:args=>platformSchedules.submit({sourceMode:'direct',sourceId:args.source.sourceId,actorId:args.source.actorId,groupId:args.conversationId,requestId:args.requestId,messageId:args.source.messageId,messageVersion:args.source.version,...args.followUpParent?{followUpParent:args.followUpParent}:{},timezone:residentStore.getGroup(args.conversationId)?.timezone??legacy.getAgentConfig().timezone??Intl.DateTimeFormat().resolvedOptions().timeZone},args),
  })}})
  const detachRouterSchedule=config.globalRouter===true?routerScheduleService()?.bindRouterDispatch(async occurrences=>{
    if(closed)fail('TASK_SESSION_CLOSED')
    for(const {id:scheduleId,occurrenceAt,routerPrompt:instruction} of occurrences){
      const {result}=await command('router.schedule.enqueue',{scheduleId,occurrenceAt,instruction,actorId:config.ownerActorId??config.webActorId},'router-schedule:'+hash([scheduleId,occurrenceAt]))
      if(result.eventId)void kickGroup(result.conversationId??GLOBAL_ROUTER_SCOPE).catch(()=>{})
    }
  }):undefined
  function kickGroup(groupId,options){
    if(closed)return Promise.resolve()
    try{ctx.get('channels').assertGroupTarget(groupId)}catch(error){return Promise.reject(error)}
    const work=hostScheduler(()=>residentRouter.schedule(groupId,options))
    void work.catch(error=>recordRouterFailure(groupId,error))
    return work
  }
  function ingest(message,notificationIdentityChecked=false){
    const channels=ctx.get('channels'),context=channels.groupContext(message.groupId)
    return context?channels.withInputTarget(context,()=>ingestMessage(message,notificationIdentityChecked)):ingestMessage(message,notificationIdentityChecked)
  }
  async function ingestMessage(message, notificationIdentityChecked = false) {
    const receivedAt = new Date().toISOString()
    const loopDelay = monitorEventLoopDelay({ resolution: 10 })
    loopDelay.enable()
    const phases = []
    try {
    if (closed) fail('TASK_SESSION_CLOSED')
    ctx.get('channels').assertGroupTarget(message.groupId)
    // 订阅身份读取权威群记录，不为接入校验展开并过滤展示消息历史。
    if (!residentStore.getGroup(message.groupId)) fail('group_not_subscribed')
    const actorId = conversationMessageActorId(message)
    if (!actorId) fail('TASK_SESSION_AUTHENTICATED_SOURCE_REQUIRED')
    if (notificationIdentityChecked ? isOwnNotification(message) : await ownNotificationAtIngress(message)) {
      return { accepted: false, processing: 'ignored', reason: 'own-notification' }
    }
    const sourceId = `im:${hash([message.groupId, message.messageId, message.messageVersion ?? 1])}`
    // DWS rawOccurredAt is explicit even when absent: never admit its display-time fallback.
    const rawTime = Object.hasOwn(message, 'rawOccurredAt') ? message.rawOccurredAt : message.occurredAt ?? message.timestamp
    // Only the documented DWS local datetime format is Beijing time; ambiguous dates stay invalid.
    const envelopeTime = typeof rawTime === 'string' && /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?$/u.test(rawTime)
      ? rawTime.replace(' ', 'T') + '+08:00' : rawTime
    const actualTime = ingressTimestamp(envelopeTime)
    const sourceReadStartedAt = new Date().toISOString()
    const original = await query('source.get', { sourceId })
    if (!original) {
      const priorAdmission = await query('receipt.get', { id: `source:${sourceId}` })
      if (priorAdmission?.result?.ignored) return { accepted: false, sourceId, processing: 'quarantined', reason: priorAdmission.result.reason }
    }
    phases.push({ phase: 'source-read', startedAt: sourceReadStartedAt, completedAt: new Date().toISOString() })
    if (original && (original.actorId !== actorId || original.text !== (message.text ?? ''))) fail('DYNAMIC_SOURCE_CONFLICT')
    const rawSource = { sourceId, groupId: message.groupId, messageId: message.messageId,
      version: message.messageVersion ?? 1, actorId, senderName: message.senderName ?? '', text: message.text ?? '',
      ...message.platformFlags?.retracted===true?{retracted:true}:{},
      quote: original&&hash(conversationQuote(original.quote??null))===hash(conversationQuote(message.quotedMessage??null))?original.quote:conversationQuote(message.quotedMessage??null), resources: message.resourceRefs ?? message.imageRefs ?? [], timestamp: actualTime ?? '' }
    if (!original && config.ingressEpoch && (!actualTime || Date.parse(actualTime) < Date.parse(config.ingressEpoch))) {
      const stored = await command('source.record', rawSource, `source:${sourceId}`)
      return { accepted: false, sourceId, processing: 'quarantined', reason: stored.result.reason }
    }
    await ingestTaskResidentMessage({ctx,residentStore,message:{...message,occurredAt:message.occurredAt??actualTime},readResource,onPhase:phase=>phases.push(phase)})
    const projected=residentStore.getGroup(message.groupId).messages.find(item=>item.messageId===message.messageId)
    const version=projected.messageVersion
    const currentSourceId=`im:${hash([message.groupId,message.messageId,version])}`
    const previous=await query('source.get',{sourceId:currentSourceId})
    const args={...rawSource,sourceId:currentSourceId,version,receivedAt:previous?.receivedAt??receivedAt,channel:'im'}
    const context=ctx.get('channels').groupContext(message.groupId)
    const conversation={conversationId:message.groupId,type:message.channelType??'chat-room',channelAccountId:message.channelId??'legacy-channel',...message.channelType==='chat'?{peerId:actorId}:{}}
    const inboxFact=context?.messageFacts?.[args.messageId]
    const inboxAccountKey=inboxFact?.actorId===args.actorId&&inboxFact.version===args.version?inboxFact.inboxAccountKey:undefined
    const retraction=args.retracted&&inboxFact?.version===version&&inboxFact.actorId===actorId?inboxFact.retraction:undefined
    const stored=await command('source.record-direct',{source:args,conversation,routeDirect:true,...inboxAccountKey?{inboxAccountKey}:{},...retraction?{retraction}:{}},`source-direct:${currentSourceId}`)
    if(stored.result.ignored)return {accepted:false,sourceId:currentSourceId,processing:'quarantined',reason:stored.result.reason}
    if (!previous) {
      const completedAt = new Date().toISOString()
      const loopDelayMetadata = loopDelay.count > 0 ? { loopDelayMs: loopDelay.max / 1e6 } : {}
      // The exact source is already known; timing must not re-read every group source per phase.
      const spans = [{ spanId: `ingress:${currentSourceId}`, stage: 'ingress', requestId: currentSourceId, attempt: 0, startedAt: receivedAt, completedAt, ...loopDelayMetadata },
        ...phases.map((phase, index) => ({ ...phase, spanId: `ingress:${currentSourceId}:${index}`, stage: 'ingress', requestId: currentSourceId, attempt: 0 }))]
      try {
        for (const stage of spans){await command('source.stage',{sourceId:currentSourceId,stage});persistSourceTraceStage(args,stage)}
      } catch (error) {
        failures.set(`timing:${currentSourceId}`, { id: `timing:${currentSourceId}`, code: error.code ?? error.message })
        ctx.logger?.warn?.(`message timing: ${error.code ?? error.message}`)
      }
    }
    void kickGroup(message.groupId,{foreground:!stored.replayed&&stored.result.routerEvents?.length>0})
    return { accepted: true, sourceId: currentSourceId, processing: (stored.result.source??previous)?.routed ? 'routed' : 'pending' }
    } finally { loopDelay.disable() }
  }

  async function taskInputWithDependencies(task) {
    const dependencies=(await query('router.dependencies',{taskId:task.taskId})).filter(row=>row.taskId===task.taskId)
    const evaluations=dependencies.length?await query('router.evaluations',{taskId:task.taskId}):[]
    const inputs=await mapIndependentReads(dependencies,readConcurrency(),async dependency=>{
      const evaluation=evaluations.find(row=>row.id===dependency.evaluationId)
      const prerequisite=await query('task.get',{taskId:dependency.prerequisiteTaskId})
      const completion=prerequisite?.completion
      const receipt=completion?await query('receipt.get',{id:completion.commandId}):null
      const event=receipt?.completionEvent
      const authorization=await query('source.get',{sourceId:dependency.authorizationSourceId})
      // 只交接真实入边当前完成版本及其原评估，不把旧结果或全会话复制为新授权。
      if(dependency.state!=='satisfied'||!evaluation||evaluation.decision!=='satisfied'
        ||['taskId','conversationId','prerequisiteTaskId','prerequisiteRequirementRevision','requirementRevision','controlRevision','arrangementRevision','condition'].some(key=>evaluation[key]!==dependency[key])
        ||dependency.requirementRevision!==task.requirementRevision||dependency.controlRevision!==task.controlRevision||dependency.arrangementRevision!==(task.arrangementRevision??1)
        ||dependency.conversationId!==await workScope(task)||await workScope(prerequisite)!==dependency.conversationId
        ||!completion||completion.requirementRevision!==dependency.prerequisiteRequirementRevision||prerequisite.requirementRevision!==dependency.prerequisiteRequirementRevision
        ||!event||event.id!==evaluation.completionEventId||event.kind!=='task.completed'||event.taskId!==prerequisite.taskId
        ||event.commandId!==completion.commandId||event.requirementRevision!==completion.requirementRevision||event.controlRevision!==completion.controlRevision||hash(event.result)!==hash(completion.result)
        ||!authorization||authorization.groupId!==dependency.conversationId||authorization.version!==dependency.authorizationSourceVersion)fail('ROUTER_EVALUATION_STALE')
      return {...dependency,evaluation,
        authorization:{sourceId:authorization.sourceId,messageVersion:authorization.version,actorId:authorization.actorId},
        prerequisite:{taskId:prerequisite.taskId,requirementRevision:prerequisite.requirementRevision,completion},
        completionEvent:{id:event.id,kind:event.kind,taskId:event.taskId,requirementRevision:event.requirementRevision,controlRevision:event.controlRevision,recordedAt:event.recordedAt}}
    })
    if(dependencies.length&&!await query('task.dependencies-ready',{taskId:task.taskId}))fail('ROUTER_DEPENDENCY_PENDING')
    return {...task,dependencies:inputs,...currentTaskMilestone(task)?{milestone:await query('task.milestone',{taskId:task.taskId})}:{}}
  }

  function dispatchPeer(wake) {
    if(wake.state!=='pending')return
    void hostScheduler(async()=>{
      try{if(await taskSessions.deliverPeer(wake))return}
      catch(error){ctx.logger?.warn?.(`Work peer live delivery deferred: ${error.code??error.name}`)}
      await kickTask(wake.taskId)
    }).catch(()=>{})
  }

  function kickTask(taskId) {
    if (closed || admissionHolds.has(taskId) || !retryReady(taskId) || !reserveTask(taskId)) return Promise.resolve()
    return track(inflightTasks, taskId, async () => {
      let task = await requireTask(taskId)
      if(!taskWorkspaceReady(task)){if(!failures.has('task-workspace:'+taskId))failures.set('task-workspace:'+taskId,{id:taskId,code:'TASK_WORKSPACE_NOT_READY'});taskSlots.delete(taskId);return}
      if (!taskAdmissionReady(task)) { taskSlots.delete(taskId); return }
      if (!task.drained) return
      const pending = await query('wake.list', { taskId })
      const reviewPending = pendingTaskHumanReview(task, pending)
      if (!pendingDialogue(task) && !reviewPending && taskHumanWait(task)) { taskSlots.delete(taskId); return }
      if (!pending.some(item => item.state !== 'acked') || admissionHolds.has(taskId)) return
      const claimed = await command('task.claim', { taskId, ...task.archiveRestore?.reviewRequired?{restoreReview:true}:{}, ...(pendingDialogue(task) ? { dialogue: true } : reviewPending ? { humanReview: true } : {}) })
      const { binding, wakeIds, wakes, humanReview } = claimed.result
      task = claimed.result.task
      const dialogueMessage = wakes.find(item => item.kind === 'task.dialogue')?.payload.messageId
      const dialogue = dialogueMessage ? { ...task.dialogue.find(item => item.id === dialogueMessage),
        history: task.dialogue.filter(item => item.reply && item.id !== dialogueMessage).slice(-20) } : null
      let drained = true, submitted = false, completion, executionStarted=false, runMilestoneParked=false
      const ordinaryRound=!dialogue&&!humanReview&&!task.archiveRestore?.reviewRequired
      try {
        const sources = (await Promise.all(task.sourceRefs.map(sourceId => query('source.get', { sourceId })))).filter(Boolean)
        const materials = await Promise.all(sources.map(source => materializeSource(taskId, source)))
        // Keep ledger observations after material loading: moving them earlier
        // would retain stale blocker/effect state across an arbitrary download.
        const [operations,executions]=await mapIndependentReads(['operation.list','execution.list'],readConcurrency(),kind=>query(kind,{taskId}))
        if(executions.length)fail('TASK_SPLIT_EXECUTION_DATA_UNSUPPORTED')
        await ctx.get?.('memory')?.bindSession(binding.sessionId,{actorId:task.ownerActorId??config.ownerActorId,...task.groupId&&task.metadata?.channelType!=='chat'?{groupId:task.metadata?.memoryGroupId??task.groupId,groupWrite:true}:{}})
        const peers=ordinaryRound&&task.metadata?.work?.cooperative?await query('task.peer.list',{taskId}):undefined
        const runResult = await taskSessions.run({ binding, input: { task:await taskInputWithDependencies(task), artifactScope: await resolveTaskArtifactScope({ root, task, query }), sources, ...(dialogue ? { dialogue } : {}), ...(humanReview ? { humanReview } : {}), materials: materials.map(({ resources, ...value }) => ({ ...value, resources: resources.map(({ value: body, ...resource }) => ({ ...resource, ...(body?.file ? { file: body.file } : {}) })) })), wakes, executions, peers,
          operations,
          operationCounts: Object.fromEntries(Object.entries(Object.groupBy(operations, operation => operation.state)).map(([state, items]) => [state, items.length])),
          blockers: await query('task.blockers', { taskId }) }, ...roleModels('task'), agentPreset: legacy.getAgentConfig().agentPreset,
          peer:ordinaryRound&&task.metadata?.work?async(kind,args,current)=>{
            if(kind==='list')return {peers:await query('task.peer.list',{taskId:task.taskId,...args})}
            try{
              const receipt=await command('task.peer.'+kind,{...args,binding:current},
                'task-peer-tool:'+hash([kind,current.taskId,current.leaseEpoch,args]))
              if(kind==='send'&&receipt.result.peerWake){const {peerWake,...result}=receipt.result;dispatchPeer(peerWake);return result}
              else if(kind==='request')void hostScheduler(()=>kickGroup(receipt.result.conversationId)).catch(()=>{})
              return receipt.result
            }catch(error){if(kind!=='wait'&&/^TASK_PEER_/.test(error.code??''))return {status:'not-queued',code:error.code};throw error}
          }:undefined,
          readDecisions: (args, current) => query('task.decisions', { ...args, taskId: current.taskId }),
          onSupplementAdmitted:async({messageId,entryId,packetId,binding:nextBinding})=>{
            await command('task.supplement.admitted',{binding:nextBinding,messageId,entryId,packetId},`task-supplement-admitted:${taskId}:${messageId}`)
            Object.assign(binding,{contextRevision:nextBinding.contextRevision});task=await requireTask(taskId)
            sources.splice(0,sources.length,...(await Promise.all(task.sourceRefs.map(sourceId=>query('source.get',{sourceId})))).filter(Boolean))
          },
          onSessionBound: async () => {
            const cwd = await checkedTaskDirectory(dirname(taskFilePath(root,taskId,'work')))
            await attachWorkspace(binding.sessionId, cwd, task.title)
            const receipt = await command('task.sessionBound', { binding }, `task-bound:${taskId}:${binding.leaseEpoch}`)
            executionStarted = true
            return receipt
          },
          resolveHuman: async args => {
            if (!humanReview) fail('DYNAMIC_HUMAN_REVIEW_NOT_PENDING')
            return (await command('task.human.resolve', { binding, ...args },
              `human-review:${taskId}:${humanReview.requestId}:${binding.leaseEpoch}`)).result
          },
          notifyMilestone:ordinaryRound?(args,version,signal)=>notifyTaskMilestone(version,args,signal):undefined,
          readMessages:sources.some(source=>['im','chat','chat-room'].includes(source.channel))?async(kind,args,current)=>{
            const conversationId=await query('router.work-scope',{taskId:current.taskId})
            if(!conversationId||!sources.some(source=>source.groupId===conversationId&&['im','chat','chat-room'].includes(source.channel)))
              return {status:'unavailable'}
            try{
              return kind==='history'
                ?await query('router.source-history',{...args,conversationId})
                :await query('router.source-current',{sourceId:args.sourceId,conversationId})
            }catch(error){
              if(error.code==='ROUTER_SOURCE_HISTORY_INVALID')return {status:'unavailable',reason:'Use a sourceId from this conversation and a valid time range.'}
              throw error
            }
          }:undefined,
          sharedResources:ordinaryRound&&shared?(args,version,signal)=>taskSharedResource(version,args,signal):undefined,
          submit: async (decision,submittedBinding,exec) => {
            if(ordinaryRound&&currentTaskMilestone(task)&&decision.action==='complete'){
              const m=await query('task.milestone',{taskId})
              if(m&&(m.state==='not-reached'||m.waitForDelivery&&m.state!=='delivered'))fail('TASK_MILESTONE_REQUIRED')
            }
            if(Object.hasOwn(decision,'question')||Object.hasOwn(decision,'audience'))fail('TASK_QUESTION_DISABLED')
            const replyBinding={...submittedBinding}
            if (humanReview && (decision.action !== 'wait' || decision.question?.trim())) fail('DYNAMIC_HUMAN_REVIEW_READ_ONLY')
            if (decision.replySourceId !== undefined && (!humanReview || decision.action !== 'wait' || !humanReview.sourceIds.includes(decision.replySourceId))) fail('DYNAMIC_HUMAN_REVIEW_SOURCE_INVALID')
            const publicInternalIds = dialogue || decision.replySourceId !== undefined ? await replyInternalIds(task, sources) : []
            if (dialogue || decision.replySourceId !== undefined) assertConversationReply(decision.summary, publicInternalIds)
            if (dialogue) {
              if (decision.action !== 'wait' || decision.question?.trim()) fail('TASK_DIALOGUE_REPLY_ONLY')
              await command('task.dialogue.reply', { binding, messageId: dialogue.id, reply: decision.summary, decision }, `dialogue-reply:${taskId}:${dialogue.id}`)
              submitted = true
              return { accepted: true, replied: true }
            }
            if (ordinaryRound || decision.action === 'complete') {
              if (decision.deliveryFiles?.length && (!notifications?.sendFile || !notifications?.readbackFile)) fail('TASK_DELIVERY_FILE_TRANSPORT_UNAVAILABLE')
              const artifactFiles = decision.artifacts?.length || decision.deliveryFiles?.length ? await freezeSingleTaskFiles({ reported:decision.artifacts,selected: decision.deliveryFiles, task,
                executions: await query('execution.list', { taskId }), directory: await taskWorkspace(root,taskId,task), files: deliveryFiles }) : []
              const replyBindings=await taskReplyBindings(task)
              const topicFacts=!task.conversationId&&(replyBindings.length>0||!!task.replyBindings?.length||!!task.topicRefs?.length)
              completion={binding:replyBinding,summary:decision.summary,result:artifactFiles.length?{...decision,artifactFiles}:decision,topicFacts,replyBindings}
              return {accepted:true}
            } else {
              let humanReply, replyBindings = await taskReplyBindings(task)
              if (decision.replySourceId) {
                const source = sources.find(item => item.sourceId === decision.replySourceId)
                if (!source) fail('DYNAMIC_HUMAN_REVIEW_SOURCE_INVALID')
                replyBindings = bindingsForSources([source])
                humanReply = { requestId: humanReview.requestId, sourceId: source.sourceId }
              }
              // Legacy human-review sources remain consumable; they no longer
              // create a fresh automatic channel follow-up during execution.
              exec?.signal.throwIfAborted()
              const topicFacts=!task.conversationId&&(replyBindings.length>0||!!task.replyBindings?.length||!!task.topicRefs?.length)
              await command('task.wait', { binding:replyBinding, ...decision, resultSource:'pi-task-result', topicFacts, replyBindings, ...(humanReply ? { humanReply } : {}) }, `wait:${taskId}:${binding.leaseEpoch}`)
            }
            submitted = true
            return { accepted: true }
          } })
        runMilestoneParked=runResult.status==='milestone-parked'
        if(runResult.status==='finished')completion={binding,summary:runResult.decision.summary,result:runResult.decision}
        if(completion&&(runResult.status==='submitted'||runResult.status==='finished')&&await currentTask(completion.binding)){
          // A result tool accepts the conclusion; only a normally closed producer
          // can make it the business terminal result of this lease.
          try{await command('task.complete',completion,`complete:${taskId}:${binding.requirementRevision}`)}
          catch(error){
            if(error.code!=='TASK_PEER_INPUT_PENDING')throw error
            // The old owner is drained below; its durable peer wake starts a
            // continuation, not a failed or externally reported result.
            await command('wake.ack',{binding,wakeIds},`wake-ack:${taskId}:${binding.leaseEpoch}`)
            return
          }
          submitted=true
        }
        if (!submitted && runResult.status === 'no_submission') {
          // 补充输入会在安全步骤使旧回合停止；旧绑定不能写技术阻塞，排空后由原唤醒接续最新版本。
          if(['TASK_EFFECT_UNCERTAIN_NO_REPLAY','TASK_JOB_UNCERTAIN_NO_REPLAY'].includes(runResult.reason)&&await currentTask(binding,{allowLiveSupplements:true})){const latest=await requireTask(taskId);binding.contextRevision=latest.contextRevision??0}
          if (!await currentTask(binding)) return
          // 复核未提交判断时保留候选唤醒，用既有有界退避恢复，不能把技术失败当成已审阅。
          if (humanReview && !runResult.reason) throw Object.assign(new Error('TASK_SESSION_NO_SUBMISSION'), { code: 'TASK_SESSION_NO_SUBMISSION', phase: 'decision' })
          if (dialogue) fail('TASK_DIALOGUE_NO_REPLY')
          failures.set(taskId, { id: taskId, code: runResult.reason ?? 'TASK_SESSION_NO_SUBMISSION' })
          const uncertainEffect=['TASK_EFFECT_UNCERTAIN_NO_REPLAY','TASK_JOB_UNCERTAIN_NO_REPLAY'].includes(runResult.reason)
          await command(humanReview?'task.wait':'task.interrupted', { binding, action: 'blocked', summary: uncertainEffect?'任务有尚未核实的外部效果，原调用不能重放。':'任务会话本轮异常停止，原输入和执行记录已保留。',
            evidence: uncertainEffect?(runResult.unresolvedEffects??[]).map(row=>`Unresolved effect: ${row.toolName}; intentEntryId=${row.intentEntryId}; inspect with bin/night-bot-effects.js (docs/EFFECT-RECONCILIATION.md)`):[],
            limitations: [runResult.reason ?? 'TASK_SESSION_NO_SUBMISSION'], ...(humanReview ? { reviewFailureCode: runResult.reason } : {}) }, `task-technical-block:${taskId}:${binding.leaseEpoch}`)
          submitted = !humanReview
        }
        if (submitted||runResult.status==='peer-parked') await command('wake.ack', { binding, wakeIds }, `wake-ack:${taskId}:${binding.leaseEpoch}`)
      } catch (error) {
        drained = error.taskSessionDrained !== false
        if (!drained) {
          await command('task.sessionFailed', { binding }, `task-session-failed:${taskId}:${binding.leaseEpoch}`)
        }
        if(drained&&['TASK_PI_PROVIDER_ERROR','TASK_SESSION_NO_SUBMISSION','TASK_SESSION_PROVIDER_TRANSIENT','TASK_DIALOGUE_NO_REPLY'].includes(error.code)){
          if(!await currentTask(binding))return
          const providerReason=error.code==='TASK_PI_PROVIDER_ERROR'&&Object.hasOwn(taskProviderFailureLabels,error.nativeProviderFailureCode)?error.nativeProviderFailureCode:undefined
          const failure={code:error.code,...typeof error.phase==='string'?{phase:error.phase}:{},...typeof error.nativeAssistantStopReason==='string'?{stopReason:error.nativeAssistantStopReason}:{},...providerReason?{providerReason}:{}}
          failures.set(taskId,{id:taskId,code:error.code})
          if(dialogue)await command('task.dialogue.failed',{binding,messageId:dialogue.id,failure},`dialogue-failed:${taskId}:${dialogue.id}:${binding.leaseEpoch}`)
          else{
            const reason=providerReason?taskProviderFailureLabels[providerReason]:error.code==='TASK_SESSION_NO_SUBMISSION'&&failure.stopReason==='stop'?'模型已返回，但没有提交任务结果。':'模型本轮未能提交有效决定。'
            await command(humanReview?'task.wait':'task.interrupted',{binding,action:'blocked',summary:reason+'原任务和输入已保留。',evidence:[],limitations:[error.code],technicalFailure:failure,...humanReview?{reviewFailureCode:error.code}:{}},`task-technical-failure:${taskId}:${binding.leaseEpoch}`)
            if(!humanReview)await command('wake.ack',{binding,wakeIds},`wake-ack:${taskId}:${binding.leaseEpoch}`)
          }
          return
        }

        if(drained&&ordinaryRound&&await currentTask(binding)){
          const summary=executionStarted?'执行会话异常退出；保留当前任务与效果收据供核查。':'领取后未能启动执行会话；保留原输入和未确认的唤醒。'
          await command('task.interrupted',{binding,summary,limitations:[executionStarted?'TASK_SESSION_INTERRUPTED':'TASK_SESSION_START_FAILED'],evidence:[]},`task-unexpected-exit:${taskId}:${binding.leaseEpoch}`)
          if(executionStarted)await command('wake.ack',{binding,wakeIds},`wake-ack:${taskId}:${binding.leaseEpoch}`)
        }
        throw error
      }
      finally {
        if (drained) await command('task.drained', { binding }, `task-drained:${taskId}:${binding.leaseEpoch}`)
        if(!closed){
          // The turn has stopped and drained; inspect its terminal evidence now.
          const current=await requireTask(taskId)
          if(taskInspectionReason(current,{standalone:config.globalRouter===true})&&!runMilestoneParked){
            try{
              const receipt=await command('task.inspect',{taskId,expected:inspectionVersion(current),standalone:config.globalRouter===true})
              if(receipt.result?.inspected&&!current.metadata?.routerOwned&&!current.conversationId&&!current.groupId)void kickGroup(selfCheckTaskScope(current)).catch(()=>{})
            }catch(error){if(error.code!=='TASK_INSPECTION_STALE')throw error}
          }
        }
        if (!closed) void deliverNotifications()
        // Slot release and queued-work promotion happen after the tracked turn drains.
      }
    })
  }
  async function replyInternalIds(task, knownSources) {
    const [executions, operations, current] = await Promise.all([
      query('execution.list', { taskId: task.taskId }), query('operation.list', { taskId: task.taskId }), query('task.get', { taskId: task.taskId }),
    ])
    const sourceIds = new Set([...task.sourceRefs, ...(current?.sourceRefs ?? [])])
    // 复用本轮已读来源；恢复出口也只读取本任务绑定项，不扫描所有历史消息。
    const sources = knownSources ?? (await Promise.all([...sourceIds].map(sourceId => query('source.get', { sourceId })))).filter(Boolean)
    return [task.taskId, task.sessionId, task.groupId, task.ownerActorId, config.operatorUserId, ...sourceIds,
      ...sources.flatMap(source => [source.messageId, source.actorId]),
      ...(current?.humanRequests ?? task.humanRequests ?? []).map(item => item.requestId),
      ...executions.flatMap(item => [item.executionId, item.sessionId]), ...operations.map(item => item.operationId)].filter(Boolean)
  }
  function deliverNotifications(attempted = new Set()) {
    if (closed) return Promise.resolve()
    notificationScanRequested = true
    if (notificationScan) return notificationScan
    notificationScan = (async () => {
      do {
        notificationScanRequested = false
        await scanNotifications(attempted)
      } while (!closed && notificationScanRequested)
    })().finally(() => { notificationScan = undefined })
    return notificationScan
  }
  function continueNotificationDelivery(pending, attempted) {
    // 同一轮每条最多尝试一次，拒发、未知和限流仍由原恢复/退避条件控制。
    void pending.catch(() => {}).then(() => { if (!closed) return deliverNotifications(attempted) }).catch(error => {
      ctx.logger?.warn?.(`notification drain: ${error.code ?? error.message}`)
    })
  }
  const notificationRecoveryError = (code, statusCode = 409) => Object.assign(new Error(code), { code, statusCode })
  const notificationStage = (current, stage) => current.payload.conversationId && Number.isSafeInteger(current.payload.sourceVersion)
    ? recordMessageStage({ groupId: current.payload.conversationId,
      messages: [{ messageId: current.payload.sourceRef?.messageId ?? current.payload.sourceMessageId, messageVersion: current.payload.sourceVersion }] }, stage) : undefined
  async function notificationDeliveryGate(notification) {
    if(notification.archiveRestoreHold)return false
    if(!['unknown','starting'].includes(notification.state)&&scheduleNotificationCancelled(notification))return false
    // 所有通知先核原持久父子顺序，direct 来源分支也不能绕过。
    let priorId=notification.payload.afterNotificationId
    while(priorId){
      const previous=await query('notification.get',{notificationId:priorId})
      if(previous?.state==='delivered')break
      if(!skippedOversizedAttachment(previous)||previous.payload.deliveryId!==notification.payload.deliveryId)return false
      priorId=previous.payload.afterNotificationId
    }
    if(notification.kind==='cross-channel-reply'){
      if(['unknown','starting'].includes(notification.state))return true
      return query('router.cross-channel-source-current',{request:notification.payload.crossChannelRequest,fileSelection:notification.payload.crossChannelFileSelection})
    }
    if(['triage-reply','router-reply','platform-reply'].includes(notification.kind)||notification.kind==='status'&&notification.payload.taskDelivery){
      const parent=notification.payload.artifact?await query('notification.get',{notificationId:notification.payload.deliveryId}):notification
      const p=parent?.payload,source=p&&await query('source.get',{sourceId:p.sourceId})
      if(!parent||parent.kind!==notification.kind||parent.archiveRestoreHold||!source||source.groupId!==p.conversationId||source.actorId!==p.sourceRef?.actorId||source.version!==p.sourceRef?.messageVersion)return false
      if(['unknown','starting'].includes(notification.state))return true
      if(source.authorizationRevoked||source.triageHold||source.archiveRestoreHold)return false
      return !(await query('source.has-newer-version',{groupId:source.groupId,messageId:source.messageId,messageVersion:source.version}))
    }
    if (notification.kind === 'coordination' || notification.state === 'superseded') return false
    if (notification.kind === 'routing-clarification' && ['prepared', 'failed'].includes(notification.state)) {
      try { assertRoutingClarification(notification.payload, notification.id) }
      catch (error) {
        failures.set(notification.id, { id: notification.id, code: error.code ?? error.message })
        return false
      }
    }
    if (notification.kind === 'fixed-topic-reply' && ['prepared', 'failed'].includes(notification.state)) {
      const parent = notification.payload.artifact ? await query('notification.get', { notificationId: notification.payload.deliveryId }) : notification
      const p = parent?.payload
      try {
        if (!p || parent.kind !== 'fixed-topic-reply') fail('fixed_topic_reply_source_invalid')
        await frozenReply({ groupId: p.conversationId, outboundId: parent.id, topicRefs: p.topicRefs, taskIds: p.taskIds,
          fixedTopic: p.fact.fixedTopic, sourceVersion: p.sourceVersion, sourceRef: p.sourceRef, matterUnitRefs: [{ unitId: p.fact.unitId, unitRevision: p.fact.unitRevision }],
          replyToMessageId: p.sourceMessageId, replyToSenderOpenDingTalkId: p.actorId })
        if (['fixed_topic_reply_source_invalid', 'group_reply_frozen_identity_conflict'].includes(failures.get(notification.id)?.code)) failures.delete(notification.id)
      } catch (error) {
        failures.set(notification.id, { id: notification.id, code: error.code ?? error.message })
        return false
      }
    }
    if (notification.state === 'prepared' || notification.state === 'failed' && notification.deliveryError?.knownNotSent === true && notification.deliveryError?.retryable === true) {
      const owners = residentStore.listGroups().flatMap(group => group.topics.flatMap(topic => topic.decisions.filter(record => record.outboundId === notification.id).map(record => ({ group, topic, record }))))
      if (owners.length) {
        try {
          if (owners.length !== 1 || notification.payload.conversationId !== owners[0].group.groupId) fail('group_reply_frozen_identity_conflict')
          const { group, topic, record } = owners[0]
          await frozenReply({ groupId: group.groupId, topicRefs: [{ topicId: topic.topicId, revision: record.revision }], decisionId: record.decisionId, outboundId: notification.id, taskIds: record.operations.map(operation => operation.taskId).filter(Boolean) })
          if (failures.get(notification.id)?.code === 'group_reply_frozen_identity_conflict') failures.delete(notification.id)
        } catch (error) {
          if (error.code !== 'group_reply_frozen_identity_conflict') throw error
          failures.set(notification.id, { id: notification.id, code: error.code })
          return false
        }
      }
    }
    const previousOutbound = residentStore?.getGroup(notification.payload.conversationId)?.outbox.find(item => item.outboundId === notification.id)
    if (notification.state === 'failed' && notification.deliveryError?.knownNotSent === true && notification.deliveryError?.retryable === true) {
      let reason, taskIds = previousOutbound?.taskIds ?? []
      if (previousOutbound?.supersededByOutboundId || previousOutbound?.status === 'superseded' || previousOutbound?.recallStatus) reason = 'superseded'
      else if ((notification.payload.replyKind ?? previousOutbound?.replyKind) === 'confirmation') {
        const linked = await Promise.all(taskIds.map(taskId => query('task.get', { taskId })))
        if (!taskIds.length || !previousOutbound?.decisionId || linked.some(task => !task || !task.appliedOperations?.some(id => id.startsWith(`${previousOutbound.decisionId}:action:`)))) reason = 'confirmation-reassessment-required'
        else if (linked.every(task => task.status !== 'active' || task.control === 'cancelled')) reason = 'task-terminal'
      } else if (!(notification.payload.replyKind ?? previousOutbound?.replyKind)) reason = 'confirmation-reassessment-required'
      if (reason) {
        const retired = await command('notification.retireUnsent', { notificationId: notification.id, reason, taskIds,
          evidenceRef: `unsent-intent:${previousOutbound?.decisionId ?? notification.id}:${reason}` })
        await projectTaskNotification({ residentStore, notification: retired.result.notification })
        return false
      }
    }
    const blocked = ['prepared', 'failed'].includes(notification.state)
      && (previousOutbound?.supersededByOutboundId || previousOutbound?.status === 'superseded' || previousOutbound?.recallStatus)
    if (blocked) await projectTaskNotification({ residentStore, notification })
    return !blocked
  }
  async function scanNotifications(attempted) {
    for (let notification of foregroundNotificationOrder(await query('notification.list'))) {
      if (closed) return
      // The scan may have captured this part just before its parent blocked it.
      notification=notificationCache.get(notification.id)??notification
      const max=ctx.get('channels').attachmentSendLimit(notification.payload.conversationId)
      if(notification.state==='prepared'&&!notification.archiveRestoreHold&&!inflightNotifications.has(notification.id)&&max
        &&(notification.payload.artifact?.size>max||!notification.attachmentSizeNotice&&notification.payload.artifactFiles?.some(file=>file.artifact.size>max))){
        const {result}=await command('notification.blockOversizedAttachments',{notificationId:notification.id,maxAttachmentSendBytes:max})
        notification=notificationCache.get(notification.id)??(result.notification.id===notification.id?result.notification:notification)
        if(notification.payload.artifact&&notification.payload.artifact.size>max)continue
      }
      if(notification.state==='prepared'&&!notification.archiveRestoreHold&&!inflightNotifications.has(notification.id)
        &&(notification.payload.artifact||notification.payload.artifactFiles?.length&&!notification.attachmentDeliveryUnsupported)
        &&ctx.get('channels').fileDeliveryUnsupported(notification.payload.conversationId)){
        await command('notification.blockUnsupportedAttachment',{notificationId:notification.id})
        continue
      }
      // 历史协调通知保持原账，不发送、不刷新、不自动重试。
      if (notification.kind === 'coordination') { await projectTaskNotification({ residentStore, notification }); continue }
      // 只释放被新来源暂缓的尝试；未知发送和限流的本轮去重不受影响。
      if (sourceHeldNotifications.has(notification.id) && sourceHeldNotifications.get(notification.id) < sourceProcessingRevision) {
        attempted?.delete(notification.id)
      }
      if (notification.state === 'superseded') { await projectTaskNotification({ residentStore, notification }); continue }
      if (notifications?.recall && notification.kind === 'question' && notification.payload.audience === 'operator'
        && notification.state === 'delivered' && notification.recall?.state !== 'recalled'
        && !(Date.parse(notification.recall?.nextAttemptAt ?? '') > Date.now())
        && retryReady(notification.id) && !inflightNotifications.has(notification.id) && !attempted?.has(notification.id)) {
        const task = await query('task.get', { taskId: notification.taskId })
        const request = task?.humanRequests?.find(item => item.requestId === notification.payload.humanRequestId)
        if (request?.status === 'answered' && request.replyChannel === 'web') {
          attempted?.add(notification.id)
          continueNotificationDelivery(track(inflightNotifications, notification.id, () => recallTaskOperatorNotification({ notification, notifications, command })), attempted)
        }
      }

      if (!await notificationDeliveryGate(notification)) continue
      await projectTaskNotification({ residentStore, notification })
      // 投影的 await 期间原投递可能已完成；使用命令更新的当前态，不能再按旧 starting 快照回读。
      notification = notificationCache.get(notification.id) ?? notification
      if (notification.state === 'delivered' && failures.get(notification.id)?.code === 'TASK_NOTIFICATION_INCOMPLETE_READBACK')
        failures.delete(notification.id)
      if (notification.state === 'delivered' || notification.state === 'failed' && !(notification.deliveryError?.knownNotSent && notification.deliveryError?.retryable)) continue
      const readbackOnly = ['unknown', 'starting'].includes(notification.state)
      if(!ctx.get('channels').canDeliver(notification)){failures.set(notification.id,{id:notification.id,code:'CHANNEL_TRANSPORT_UNAVAILABLE'});continue}
      const transport=ctx.get('channels').groupContext(notification.payload?.conversationId)?.channelId??null
      const lane=readbackOnly?notificationReadbacks:notificationSends
      if(lane.has(transport)||!readbackOnly&&Date.now()<(notificationTransportRetryAt.get(transport)??0)
        ||!retryReady(notification.id)||Date.parse(notification.nextAttemptAt??'')>Date.now()
        ||inflightNotifications.has(notification.id)||attempted?.has(notification.id))continue
      attempted?.add(notification.id)
      lane.add(transport)
      continueNotificationDelivery(track(inflightNotifications, notification.id, async () => {
        const processingRevision = sourceProcessingRevision
        try {
          const result = await deliverTaskNotification({ notification, notifications, command,
            onStage: notificationStage, deferReadback: true })
          if (result?.acknowledged) attempted?.delete(notification.id)
          if (result?.sourcePending) sourceHeldNotifications.set(notification.id, processingRevision)
          else sourceHeldNotifications.delete(notification.id)
        }
        catch (error) {
          if (error.notificationPhase === 'send' && (error.serverErrorCode === 'RATE_LIMIT_ERROR' || error.code === 'RATE_LIMIT_ERROR')) {
            const retryAt=Date.parse(error.notificationRetryAt)||Date.now()+60000
            notificationTransportRetryAt.set(transport,Math.max(notificationTransportRetryAt.get(transport)??0,retryAt))
          }
          throw error
        } finally { lane.delete(transport) }
      }), attempted)
    }
  }
  function recordRouterFailure(id,error){failures.set('router:'+id,{id:'router:'+id,conversationId:id,code:error.recoveryReason??error.code??error.message})}
  async function syncRouterFailures(){
    for(const [id,error]of residentRouter.errors)recordRouterFailure(id,error)
    for(const [id,error]of failures)if(id==='router:'+error.conversationId&&!residentRouter.errors.has(error.conversationId))failures.delete(id)
    const holds=new Set(await query('router.delivery-holds'))
    for(const [id,error]of failures)if(id==='router-delivery-held:'+error.conversationId&&!holds.has(error.conversationId))failures.delete(id)
    for(const conversationId of holds){
      const id='router-delivery-held:'+conversationId
      failures.set(id,{id,conversationId,code:'ROUTER_EVENT_DELIVERY_HELD'})
    }
  }
  const outcomeOverdueMs=10*60*1000
  let nextInspectionAt=0,routerOutcomeAlerts=new Set()
  async function inspectTasks({force=false}={}){
    const now=Date.now()
    if(closed||!force&&now<nextInspectionAt)return
    nextInspectionAt=now+(config.inspectionIntervalMs??300000)
    const outcomes=await query('router.outcome-inspection',{overdueBefore:new Date(now-outcomeOverdueMs).toISOString()})
    if(closed)return
    const active=new Set(outcomes.map(item=>item.id))
    for(const id of routerOutcomeAlerts)if(!active.has(id))failures.delete(id)
    for(const item of outcomes)failures.set(item.id,item)
    routerOutcomeAlerts=active
    for(const task of await query('task.list')){
      const m=currentTaskMilestone(task)
      if(m?.waitForDelivery&&m.notificationId&&m.checkpointLease===task.leaseEpoch&&task.sessionFailure?.code!=='TASK_SESSION_DRAIN_FAILED'
        ||!taskInspectionReason(task,{inflight:inflightTasks.has(task.taskId),standalone:config.globalRouter===true}))continue
      try{
        await command('task.inspect',{taskId:task.taskId,expected:inspectionVersion(task),standalone:config.globalRouter===true})
        // Missing registry handles do not prove a writer or external producer
        // drained. Inspection records the incident; existing drain proofs own it.
      }
      catch(error){if(!['TASK_INSPECTION_STALE','DYNAMIC_TASK_LEASE_STALE'].includes(error.code))throw error}
    }
  }
  async function recoverTaskTiming(task){
    const windows=await query('observer.timing.missing',{taskId:task.taskId})
    if(!windows.length)return
    let stored
    const started=performance.now()
    try{stored=await ctx.sessionPersistence.readNative(task.sessionId)}catch{
      // Timing is observational. No journal repair and no fabricated result.
      startup.record('task-store.interrupted-timing',started,'unavailable')
      return
    }
    const estimates=interruptedTimingEvidence(task,stored,windows)
    if(estimates.length)await command('observer.timing.record',{taskId:task.taskId,sessionId:task.sessionId,estimates},'observer-timing:'+hash([task.sessionId,estimates]))
  }
  async function recoverHistoricalTaskClosure(task,cwd){
    if(!needsHistoricalTaskClosure(task)||inflightTasks.has(task.taskId)||ctx.piAuthority.describe(task.sessionId))return
    let evidence
    try{
      const stored=await ctx.sessionPersistence.readNative(task.sessionId,{requireComplete:true})
      evidence=historicalTaskResultEvidence(task,stored,cwd)
    }catch(error){
      ctx.logger?.warn?.(`historical task closure evidence: ${error.code??error.name}`)
      return
    }
    if(!evidence)return
    const binding={taskId:task.taskId,sessionId:task.sessionId,...inspectionVersion(task)}
    try{await command('task.historical-close',{taskId:task.taskId,binding,...evidence},`historical-close:${task.taskId}:${task.leaseEpoch}`)}
    catch(error){
      if(!['TASK_HISTORICAL_CLOSE_UNPROVEN','DYNAMIC_TASK_NOT_QUIESCENT'].includes(error.code))throw error
      ctx.logger?.warn?.(`historical task closure: ${error.code}`)
    }
  }
  async function recover({waitForRouter=true,restoreIdleRouters=false}={}) {
    if (closed) return { failures: [] }
    // Inspection must keep recording incidents while a previous recovery waits
    // on a busy Router. Its cadence guard is claimed before the first await.
    // Periodic Router wake and Host mismatch inspection are independent:
    // a failed inspection must not suppress a due background wake.
    const periodicWake=!restoreIdleRouters?routerSelfCheck().catch(error=>ctx.logger?.warn?.(error.code??'ROUTER_SELF_CHECK_FAILED')):undefined
    await inspectTasks()
    if(periodicWake)await periodicWake
    if (recovering) return recovering
    if(config.globalRouter!==true)ctx.get?.('reflection')?.scan()
    return recovering = (async () => {
      await disableSingleProviderRetries()
      for(const task of await query('task.list'))for(const row of task.effectReconciliations??[])if(row.state==='prepared'){
        try{await admitTask(task.taskId,async()=>projectEffectReconciliation(task,row))}catch(error){failures.set('effect-reconciliation:'+task.taskId,{id:task.taskId,code:error.code??'TASK_EFFECT_RECONCILIATION_RECOVERY_FAILED'})}
      }
      await disableSingleProviderRetries()
      if(archives)for(const taskId of archives.errors.keys())archives.schedule(taskId)
      // A process restart cannot prove detached external operations stopped. Recover only native handles known absent;
      // unfinished operation rows remain unknown and fence execution until explicit readback reconciliation.
      const pending = await query('recovery.pending')
      for (const task of pending.tasks) if (task.recovering && !ctx.agents.get(task.sessionId) && !ctx.piAuthority.describe(task.sessionId)){
        if(task.liveSupplements?.some(row=>row.state==='pending'&&row.leaseEpoch===task.leaseEpoch)){
          const stored=await ctx.sessionPersistence.readNative(task.sessionId,{requireComplete:true})
          const manager=SessionManager.inMemory(stored.header.cwd,{id:stored.header.id},structuredClone(stored.entries))
          for(const admission of committedLiveSupplementAdmissions(manager,task))await command('task.supplement.admitted',admission,`task-supplement-admitted:${task.taskId}:${admission.messageId}`)
        }
        await command('task.drained', { binding: await query('task.binding', { taskId: task.taskId }) })
      }
      for (const group of pending.groups ?? []) if (group.recovering && !ctx.agents.get(group.sessionId) && !ctx.piAuthority.describe(group.sessionId))
        await command('group.drained', { binding: { kind: 'group-session', groupId: group.groupId, sessionId: group.sessionId, leaseEpoch: group.leaseEpoch, sessionBound: group.sessionBound } })

      await refreshTasks()
      for(const candidate of recoveryCandidates)failures.set(candidate.taskId,{id:candidate.taskId,code:'TASK_LEGACY_OPERATION_REVIEW_REQUIRED'})
      const workspaceRecovery = async () => {
        const phases={bindingMs:0,timingMs:0,closureMs:0,tasks:0}
        for (const task of await query('task.list')) if (task.sessionBound) {
          let at=restoreIdleRouters?performance.now():0
          const cwd = await taskWorkspace(root,task.taskId,task)
          await attachWorkspace(task.sessionId, cwd, task.title)
          phases.tasks++
          if(restoreIdleRouters)phases.bindingMs+=performance.now()-at
          if(!timingBackfilled){
            at=restoreIdleRouters?performance.now():0;await recoverTaskTiming(task);if(restoreIdleRouters)phases.timingMs+=performance.now()-at
            at=restoreIdleRouters?performance.now():0;await recoverHistoricalTaskClosure(task,cwd);if(restoreIdleRouters)phases.closureMs+=performance.now()-at
          }
        }
        return phases
      }
      if(restoreIdleRouters){
        const since=performance.now(),phases=await workspaceRecovery()
        startup.record('task-service.workspace-recovery',since,'ok',Object.fromEntries(Object.entries(phases).map(([key,value])=>[key,Math.round(value)])))
      }else await workspaceRecovery()
      timingBackfilled=true

      for(const group of residentStore.listGroups())for(const outbound of group.outbox){
        if(outbound.status!=='pending'||outbound.matterUnitRefs?.length!==1||await query('notification.get',{notificationId:outbound.outboundId}))continue
        const ref=outbound.matterUnitRefs[0]
        const candidates=group.messages.flatMap(message=>(message.units??[]).filter(unit=>unit.fixedTopic&&unit.unitId===ref.unitId&&unit.unitRevision===ref.unitRevision&&message.activeUnitRefs?.some(active=>active.unitId===unit.unitId&&active.unitRevision===unit.unitRevision))
          .filter(unit=>{const id=fixedUnitRequestId(group.groupId,message,unit);return outbound.outboundId===id||outbound.outboundId===platformScheduleOutboundId(id)}).map(unit=>({message,unit})))
        if(!candidates.length)continue
        try{
          if(candidates.length!==1)fail('fixed_topic_reply_source_invalid')
          // 没有 SQL 发送账时，仅恢复有可靠未发证据的冻结内容；未知发送不能重发。
          if(outbound.sendStartedAt||outbound.sendAttemptCount>0||outbound.deliveryAttemptCount>0||outbound.sendReceipt||outbound.deliveredMessageId||['starting','unknown','delivered'].includes(outbound.notificationState))fail('fixed_topic_reply_delivery_unproven')
          const {message,unit}=candidates[0]
          await prepareDirectPlatformReply({...outbound,groupId:group.groupId,fixedTopic:unit.fixedTopic,sourceVersion:message.messageVersion,topicRefs:outbound.topicRefs??[],taskIds:outbound.taskIds??[]})
          failures.delete(outbound.outboundId)
        }catch(error){failures.set(outbound.outboundId,{id:outbound.outboundId,code:error.code??error.message})}
      }
      await readonlyLookups.recover()
      for(const event of await query('router.schedule.origin.pending'))queueScheduleOrigin(event.id)
      await residentRouter.recover({wait:waitForRouter,restoreIdleRouters})
      if(restoreIdleRouters)await routerSelfCheck()
      refreshPlannedSelfCheck()
      await syncRouterFailures()


      for (const task of await query('task.list')) void kickTask(task.taskId)

      void schedulePending()
      await deliverNotifications()
      // The Router and channel startup must never wait for progress receipts.
      // The background service coalesces recovery and joins its writes on close.
      void externalProgress?.recover().catch(error=>ctx.logger.warn(error.code??'ROUTER_PROGRESS_RECOVERY_FAILED'))
      return { status:failures.size?'degraded':'ok', failures: [...failures.values()], recovery: pending }
    })().finally(() => { recovering = undefined })
  }
  async function webTopicAction(args,task,kind){
    if(!config.webActorId)fail('TASK_SESSION_WEB_ACTOR_REQUIRED')
    if(!args.requestId)fail('TASK_SESSION_REQUEST_ID_REQUIRED')
    if(args.topicRefs?.length)fail('TOPIC_ROUTING_RETIRED')
    if(kind==='task-context')assertTaskContextSemantics(args)
    if(!task)fail('TASK_WEB_CREATE_USE_DIRECT_ENTRY')
    // 无群 Web 输入沿用建任务时的来源作用域，不将其注册为渠道群。
    const groupId=task.groupId??'task:'+task.taskId
    ctx.get('channels').assertGroupTarget(groupId)
    if(task.groupId&&!residentStore.getGroup(task.groupId))fail('group_not_subscribed')
    const isTaskInput=kind==='task-input'
    const sourceId=isTaskInput?taskInputSourceId(task.taskId,args.requestId):'web:'+hash([config.webActorId,groupId,args.requestId])
    const text=isTaskInput?(args.text.trim()?args.text:'请查看随附材料。'):args.context?.trim()||args.objective||args.reason||''
    const request=clean(args),operationId=residentOperationId(groupId,isTaskInput?'task-input:'+hash([task.taskId,args.requestId]):args.requestId)
    await admitTask(task.taskId,async(oldTask,oldExecutions)=>{
      const current=await requireTask(task.taskId),previous=await query('source.get',{sourceId})
      if(previous&&(hash(previous.requestIdentity?.request)!==hash(request)||previous.requestIdentity?.kind!==kind))fail('DYNAMIC_COMMAND_ID_CONFLICT')
      if(isTaskInput&&!previous)assertWebTaskInputTarget(current,args.sessionId)
      const directKind=isTaskInput?(current.status==='completed'?'reopen':'supplement'):kind==='task-reopen'?'reopen':kind==='task-cancel'?'control':args.progressImpact==='preserve'&&args.authorizationChange!=='changed'?'supplement':'revise'
      const sameClosedGoal=kind==='task-reopen'&&current.status==='closed'&&current.closeKind==='not-pursuing'
        &&args.expectedRequirementRevision===current.requirementRevision&&args.expectedControlRevision===current.controlRevision
        &&!args.title&&!args.objective&&!args.acceptanceCriteria
      const action=previous?.requestIdentity?.action??{kind:'task.'+directKind,taskId:task.taskId,
        ...sameClosedGoal?{sameGoal:true}:{},
        ...isTaskInput?{webTaskInput:{sourceId,actorId:config.webActorId,sessionId:args.sessionId}}:{},
        expectedRequirementRevision:args.expectedRequirementRevision??current.requirementRevision,expectedControlRevision:args.expectedControlRevision??current.controlRevision,
        text,...(directKind==='control'?{control:'cancelled',reason:text}:{}),
        ...(directKind==='supplement'&&(args.suppressChannelOutcome===true||isTaskInput)?{suppressChannelOutcome:true}:{}),
        ...(args.objective?{objective:args.objective}:{}),...(args.title?{title:args.title}:{}),...(args.acceptanceCriteria?{requirements:args.acceptanceCriteria}:{})}
      const source=previous??(await command('source.record',{sourceId,groupId,messageId:isTaskInput?sourceId:'web:'+args.requestId,actorId:config.webActorId,text,timestamp:'',channel:'web',...isTaskInput?{resources:args.attachments??[]}: {},requestIdentity:{request,kind,action}},'source:'+sourceId)).result.source
      // 原请求及版本已冻结；已提交动作直接复用收据，不重算旧 request 或 liveBinding。
      const prior=await query('receipt.get',{id:operationId})
      let receipt
      if(prior)receipt={...prior,replayed:true}
      else{
        const {kind:actionKind,text:input,...fields}=action
        const liveBinding=actionKind==='task.supplement'?taskSessions.liveBinding?.(task.taskId):undefined
        receipt=await command(actionKind,{...fields,operationId,sourceRefs:[...new Set([...current.sourceRefs,sourceId])],
          ...(actionKind==='task.control'?{}:{currentInput:{id:operationId,text:input,sourceId, messageVersion:source.version}}),
          ...(actionKind==='task.supplement'?{messageId:operationId,text:input,...(liveBinding?{liveBinding}:{})}:{})},operationId)
      }
      const originalLease=!current.drained&&current.leaseEpoch===receipt.result.task.leaseEpoch&&current.requirementRevision===receipt.result.task.requirementRevision&&current.controlRevision===receipt.result.task.controlRevision
      if(action.kind!=='task.supplement'&&(!receipt.replayed||originalLease))await cancelLiveTask(task.taskId,oldTask,oldExecutions)
      await materializeSource(task.taskId,source)
      const latest=await requireTask(task.taskId);taskCache.set(task.taskId,topicTaskView(latest))
      if(action.kind==='task.supplement'&&taskSessions.liveBinding?.(task.taskId)){
        const sources=(await Promise.all(latest.sourceRefs.map(sourceId=>query('source.get',{sourceId})))).filter(Boolean),materials=await Promise.all(sources.map(source=>materializeSource(task.taskId,source)))
        await taskSessions.supplement({task:await taskInputWithDependencies(latest),sources,materials})
      }
      if(!isTaskInput)await command('source.routed',{sourceId,receipt:[{taskId:task.taskId,operationId}]},'web-task-source-routed:'+sourceId)
    },groupId)
    void hostScheduler(()=>schedulePending());return requireTask(task.taskId)
  }
  const taskInputSourceId=(taskId,requestId)=>'web-task-input:'+hash([config.webActorId,taskId,requestId])
  function assertWebTaskInputTarget(task,sessionId){
    if(task.sessionId!==sessionId)fail('TASK_INPUT_SESSION_STALE')
    if(task.archivedAt||task.archiveRestore?.reviewRequired||task.control!=='active'||!['active','completed'].includes(task.status)||!taskWorkspaceReady(task)||taskHumanWait(task))fail('TASK_INPUT_UNAVAILABLE')
  }
  const taskInputId=value=>typeof value==='string'&&/^[A-Za-z0-9][A-Za-z0-9:_-]{0,199}$/.test(value)
  async function taskInputReceipt(taskId,requestId){
    if(!config.webActorId)fail('TASK_SESSION_WEB_ACTOR_REQUIRED')
    if(!taskInputId(requestId))fail('TASK_INPUT_INVALID')
    const task=await requireTask(taskId),source=await query('source.get',{sourceId:taskInputSourceId(taskId,requestId)})
    const origin=source?.requestIdentity
    if(origin?.kind!=='task-input'||origin.action?.taskId!==taskId||source.actorId!==config.webActorId)return null
    const operationId=residentOperationId(task.groupId??'task:'+taskId,'task-input:'+hash([taskId,requestId]))
    const receipt=await query('receipt.get',{id:operationId})
    if(!receipt)return null
    return {requestId,taskId,sessionId:origin.request.sessionId,status:'accepted'}
  }
  async function listHumanRequests(options) {
    const page=options?await query('observer.page',{collection:'authorizations',...options}):null
    const notices=page?page.items.map(task=>task.observerNotice).filter(Boolean):await query('notification.list')
    const result=(page?page.items:await query('task.list')).flatMap(task => (task.humanRequests ?? []).map(request => ({ ...request, audience: request.audience ?? 'operator',
      taskSessionRequest: true, taskId: task.taskId, groupId: task.groupId, objective: task.objective,
      notification: (() => { const notice = notices.find(item => item.taskId === task.taskId && item.payload.humanRequestId === request.requestId && item.payload.audience === 'operator')
        return notice ? { notificationId: notice.id, state: notice.state, recall: notice.recall ?? null, delivery: notice.state === 'delivered' ? notice.receipt : null } : undefined })(),
      waitingReason: request.question, evidence: request.evidence ?? [], attemptedActions: request.attemptedActions ?? [],
      decidedAt: request.answeredAt, decision: request.status === 'answered' ? 'answered' : undefined,
      decisionSource: request.status === 'answered' ? request.replyChannel : undefined })))
    return page?{...page,items:result}:result
  }

  async function respondHumanRequest(args) {
    if (!config.webActorId) fail('TASK_SESSION_WEB_ACTOR_REQUIRED')
    if (!args.requestId?.trim() || !args.reply?.trim()) fail('TASK_HUMAN_REPLY_REQUIRED')
    const task = await requireTask(args.taskId)
    const sourceId = `web-human:${hash([config.webActorId, task.taskId, args.humanRequestId, args.requestId])}`
    const receiptId = `human-reply:${sourceId}`
    const prior = await query('receipt.get', { id: receiptId })
    const request = task.humanRequests?.find(request => request.requestId === args.humanRequestId)
    if (!request) fail('DYNAMIC_NOT_FOUND')
    if (!prior && (request.status !== 'waiting-reply' || args.expectedRequirementRevision !== task.requirementRevision
      || args.expectedControlRevision !== task.controlRevision)) fail('DYNAMIC_HUMAN_REQUEST_STALE')
    if (prior) {
      const originalSource = await query('source.get', { sourceId })
      if (originalSource?.text !== args.reply || hash(originalSource.requestIdentity?.nativeFailureResolutions ?? []) !== hash(args.nativeFailureResolutions ?? [])
        || hash(originalSource.requestIdentity?.nativeRestartResolutions ?? []) !== hash(args.nativeRestartResolutions ?? [])
        || hash(originalSource.requestIdentity?.artifactScopeCorrectionRequest ?? null) !== hash(args.artifactScopeCorrection ?? null)
        || hash(originalSource.requestIdentity?.executionPermissionCorrectionRequest ?? null) !== hash(args.executionPermissionCorrection ?? null)) fail('DYNAMIC_COMMAND_ID_CONFLICT')
      if (!args.checkOnly) return taskDTO(prior.result.task)
    }
    let executionPermissionCorrection
    if (args.executionPermissionCorrection) {
      const correction = args.executionPermissionCorrection
      const execution = await query('execution.get', { executionId: correction.executionId })
      if (request.audience !== 'operator'
        || execution?.taskId !== task.taskId || execution.inputVersion !== correction.expectedInputVersion
        || !execution.drained || execution.recovering || !['succeeded', 'failed', 'cancelled', 'stale'].includes(execution.status)
        || executionBackend(execution) !== 'dsh' || !['read-only', 'workspace-write', 'danger-full-access'].includes(correction.mode)
        || !correction.reason?.trim() || (await query('operation.list', { taskId: task.taskId })).some(operation => operation.executionId === execution.executionId && !['succeeded', 'failed', 'cancelled'].includes(operation.state))) fail('TASK_EXECUTION_PERMISSION_CORRECTION_SCOPE')
      executionPermissionCorrection = { ...correction, reason: correction.reason.trim(), actorId: config.webActorId,
        requirementRevision: task.requirementRevision, controlRevision: task.controlRevision }
    }
    let artifactScopeCorrection
    if (args.artifactScopeCorrection) {
      const correction = args.artifactScopeCorrection
      const state = await query('coordination.get', { coordinationId: correction.coordinationId })
      if (request.audience !== 'operator' || config.webActorId !== task.ownerActorId
        || state.coordination.groupId !== task.groupId || state.coordination.revision !== correction.expectedRevision
        || state.coordination.state !== 'active' || !correction.reason?.trim()) fail('TASK_ARTIFACT_CORRECTION_SCOPE')
      const members = state.members.filter(member => !member.observation && member.control !== 'cancelled'
        && !['cancelled', 'superseded', 'template'].includes(member.state))
      if (!members.some(member => member.taskId === task.taskId)) fail('TASK_ARTIFACT_CORRECTION_SCOPE')
      for (const member of members) {
        const sibling = await requireTask(member.taskId)
        if (sibling.ownerActorId !== task.ownerActorId || sibling.groupId !== task.groupId) fail('TASK_ARTIFACT_CORRECTION_SCOPE')
      }
      artifactScopeCorrection = { coordinationId: correction.coordinationId, revision: correction.expectedRevision,
        artifactRoot: taskFilePath(root, correction.coordinationId, 'outputs'), reason: correction.reason.trim(), actorId: config.webActorId }
    }
    const resolutions = args.nativeFailureResolutions ?? []
    const restartResolutions = args.nativeRestartResolutions ?? []
    const allResolutions = [...resolutions, ...restartResolutions]
    if (allResolutions.length > 8 || new Set(allResolutions.map(item => item.operationId)).size !== allResolutions.length) fail('DYNAMIC_ARGUMENT_INVALID')
    if (allResolutions.length && request.audience !== 'operator') fail('TASK_OPERATION_OPERATOR_REQUIRED')
    const proofs = [], requiredScopeProbes = []
    for (const resolution of resolutions) {
      const operation = await query('operation.get', { operationId: resolution.operationId })
      if (operation?.taskId !== task.taskId) fail('TASK_OPERATION_SCOPE_MISMATCH')
      if (operation.state === 'failed' && operation.result.operatorSourceId === sourceId
        && hash(operation.result.previousObservation) === resolution.expectedOperationDigest) continue
      if (hash(operation) !== resolution.expectedOperationDigest) fail('DYNAMIC_OPERATION_SCOPE_STALE')
      const executions = await query('execution.list', { taskId: task.taskId })
      if (executionBackend(executions.find(item => item.executionId === operation.executionId)) === 'claude-code') fail('CLAUDE_OPERATION_READBACK_REQUIRED')
      const proof = await inspectInvestigatedNativeFailure({ ctx, operation, executions,
        execution: executions.find(item => item.executionId === operation.executionId) })
      if (!proof) fail('DYNAMIC_OPERATION_EVIDENCE_INSUFFICIENT')
      proofs.push({ operationId: operation.operationId, proof })
    }
    for (const resolution of restartResolutions) {
      const operation = await query('operation.get', { operationId: resolution.operationId })
      if (operation?.taskId !== task.taskId) fail('TASK_OPERATION_SCOPE_MISMATCH')
      if (hasRestartIsolation(operation) && operation.recoverySettlement.operatorSourceId === sourceId
        && operation.recoverySettlement.proof.operationDigest === resolution.expectedOperationDigest) continue
      if (hash(operation) !== resolution.expectedOperationDigest) fail('DYNAMIC_OPERATION_SCOPE_STALE')
      const executions = await query('execution.list', { taskId: task.taskId })
      const execution = executions.find(item => item.executionId === operation.executionId)
      if (executionBackend(execution) !== 'dsh') fail('CLAUDE_OPERATION_READBACK_REQUIRED')
      if (resolution.scopeEvidence && (!resolution.scopeEvidence.probeExecutionId || !resolution.scopeEvidence.probeCallId)) {
        if (!args.checkOnly) fail('DYNAMIC_SCOPE_ISOLATION_PROBE_REQUIRED')
        const plan = await inspectIsolatedHostRestart({ ctx, operation, execution, executions, scopeEvidence: resolution.scopeEvidence, planOnly: true, workspaceRoot: root })
        if (!plan) fail('DYNAMIC_SCOPE_ISOLATION_UNSUPPORTED')
        requiredScopeProbes.push({ operationId: operation.operationId, readbackOperationId: operation.operationId,
          command: plan.probe.command, scriptDigest: plan.probe.scriptDigest, scope: plan.probe.spec.scope,
          managedCall: { name: 'execution_restart_scope_probe', arguments: { expectedOperationDigest: resolution.expectedOperationDigest,
            expectedScriptDigest: plan.probe.scriptDigest, scopeEvidence: Object.fromEntries(['hostPid', 'hostLogPath', 'hostLogSha256',
              'producerScopeReviewed', 'localEffectsOnlyConfirmed', 'excludeOriginalSourcesConfirmed', 'hostExit', 'postgresWrapper'].filter(key => resolution.scopeEvidence[key] !== undefined).map(key => [key, resolution.scopeEvidence[key]])) } } })
        continue
      }
      if (!resolution.scopeEvidence && !ctx.get?.('nativeJobRecovery')) fail('DYNAMIC_SCOPED_ISOLATION_EVIDENCE_REQUIRED')
      const proof = await inspectIsolatedHostRestart({ ctx, operation, execution, executions, scopeEvidence: resolution.scopeEvidence, workspaceRoot: root })
      if (!proof) fail('DYNAMIC_OPERATION_EVIDENCE_INSUFFICIENT')
      if (!args.checkOnly && resolution.expectedIsolationDigest !== hash(proof.isolation)) fail('DYNAMIC_ISOLATION_EVIDENCE_STALE')
      proofs.push({ operationId: operation.operationId, proof })
    }
    if (args.checkOnly) return { checkOnly: true, writes: 0, taskId: task.taskId, ready: requiredScopeProbes.length === 0, requiredScopeProbes,
      ...(executionPermissionCorrection ? { executionPermissionCorrection } : {}),
      ...(artifactScopeCorrection ? { artifactScopeCorrection } : {}),
      resolutions: proofs.filter(({ proof }) => proof.kind !== 'native-host-restart-isolated').map(({ operationId, proof }) => ({ operationId, operationDigest: proof.operationDigest,
        resultSequence: proof.resultSequence, turnEndSequence: proof.turnEndSequence,
        investigationCount: new Set(proof.observations.map(item => item.executionId)).size,
        outcome: 'failed', partialEffectsPossible: true })),
      restartResolutions: proofs.filter(({ proof }) => proof.kind === 'native-host-restart-isolated').map(({ operationId, proof }) => ({ operationId,
        operationDigest: proof.operationDigest, isolationDigest: hash(proof.isolation), outcome: 'unknown', partialEffectsPossible: true, noReplay: true,
        unblocksRecovery: true, isolationReceiptId: proof.isolation.receiptId })) }
    const source = { sourceId, groupId: task.groupId ?? 'task:'+task.taskId, messageId: sourceId, actorId: config.webActorId,
      text: args.reply, timestamp: '', channel: 'web',
      ...(allResolutions.length || artifactScopeCorrection || executionPermissionCorrection ? { requestIdentity: { humanRequestId: args.humanRequestId,
        ...(executionPermissionCorrection ? { executionPermissionCorrectionRequest: args.executionPermissionCorrection, executionPermissionCorrection } : {}),
        ...(resolutions.length ? { nativeFailureResolutions: resolutions } : {}),
        ...(restartResolutions.length ? { nativeRestartResolutions: restartResolutions } : {}),
        ...(artifactScopeCorrection ? { artifactScopeCorrectionRequest: args.artifactScopeCorrection, artifactScopeCorrection } : {}) } } : {}) }
    const response = { taskId: task.taskId, requestId: args.humanRequestId, sourceId,
      ...(executionPermissionCorrection ? { executionPermissionCorrection } : {}),
      expectedRequirementRevision: args.expectedRequirementRevision, expectedControlRevision: args.expectedControlRevision,
      ...(artifactScopeCorrection ? { artifactScopeCorrection } : {}) }
    let result
    if (allResolutions.length) result = await command('task.human.resolve-failures', { ...response, source, resolutions: proofs }, receiptId)
    else if (executionPermissionCorrection) result = await command('task.human.respond', { ...response, source }, receiptId)
    else {
      await command('source.record', source, `source:${sourceId}`)
      result = await command('task.human.respond', response, receiptId)
      await command('source.routed', { sourceId, receipt: [{ taskId: task.taskId, humanRequestId: args.humanRequestId }] }, `human-source-routed:${sourceId}`)
    }
    void deliverNotifications().catch(error => {
      ctx.logger?.warn?.(`task-session recall scan ${task.taskId}: ${error.code ?? error.message}`)
    })
    void kickTask(task.taskId)
    return taskDTO(result.result.task)
  }
  async function respondPrivateHumanReply(message) {
    if (!message.messageId || !message.text?.trim() || !message.quotedMessage?.messageId) fail('TASK_HUMAN_REPLY_REQUIRED')
    const requests = await listHumanRequests()
    const request = requests.find(item => item.audience === 'operator' && item.notification?.delivery?.messageId === message.quotedMessage.messageId)
    if (!request) fail('TASK_HUMAN_PRIVATE_REQUEST_NOT_FOUND')
    const delivery = request.notification.delivery
    if (delivery.conversationId !== message.groupId || delivery.senderActorId !== conversationMessageActorId(message)) fail('DYNAMIC_HUMAN_RESPONSE_FORBIDDEN')
    const sourceId = `private-human:${hash([request.requestId, message.groupId, message.messageId])}`, receiptId = `human-reply:${sourceId}`
    const task = await requireTask(request.taskId), prior = await query('receipt.get', { id: receiptId })
    if (!prior && (request.status !== 'waiting-reply' || request.requirementRevision !== task.requirementRevision
      || request.controlRevision !== task.controlRevision)) fail('DYNAMIC_HUMAN_REQUEST_STALE')
    await command('source.record', { sourceId, groupId: task.groupId, messageId: message.messageId,
      actorId: conversationMessageActorId(message), text: message.text, timestamp: message.occurredAt, channel: 'private',
      quote: { messageId: delivery.messageId, conversationId: delivery.conversationId } }, `source:${sourceId}`)
    if (prior) return taskDTO(task)
    const result = await command('task.human.respond', { taskId: task.taskId, requestId: request.requestId, notificationId: request.notification.notificationId,
      sourceId, expectedRequirementRevision: request.requirementRevision, expectedControlRevision: request.controlRevision }, receiptId)
    await command('source.routed', { sourceId, receipt: [{ taskId: task.taskId, humanRequestId: request.requestId }] }, `human-source-routed:${sourceId}`)
    if (!prior) void kickTask(task.taskId)
    return taskDTO(result.result.task)
  }
  let stopInboxProjection
  try {
   observerGroupPage=createObserverGroupPages({
    indexPath:config.dbPath+'.observer-inbox.sqlite',
    readGroup:groupId=>residentStore.getGroup(groupId),readRequests:groupId=>[],
    readTask:taskId=>taskCache.get(taskId),isOwnNotification,
    readSources:async(groupId,messages)=>Promise.all((await query('observer.message-list-contexts',{groupId,messages,messageIds:messages.map(item=>item.messageId)})).sources.map(async source=>({...source,directRouting:await query('router.source-status',{sourceId:source.sourceId})})))
  })
   stopInboxProjection=residentStore.onGroupCommitted?.(observerGroupPage.update)
   for(const group of residentStore.listGroups())observerGroupPage.update({group})
   await observerGroupPage.ready()
  }catch(error){
    closed=true
    await detachRouterSchedule?.()
    stopInboxProjection?.()
    await Promise.allSettled([Promise.all([residentRouter.close(),platformSchedules.close()]),taskSessions.close()])
    stopObservation?.();await observationQueue.close()
    await observerGroupPage?.close()
    if(!suppliedStore)await store.close()
    throw error
  }

  const observerAlerts=createObserverAlertPages({failures,tasks:taskCache,operations:operationCache,notifications:notificationCache,groups:()=>residentStore.listGroups()})

  const unifiedIngress=async (input,admission)=>{
    if(!['chat','chat-room'].includes(input?.type))return ingest(input)
    const channels=ctx.get('channels'),identity=channels.identity(input)
    return channels.withInputTarget(identity.envelope,async()=>{
    // 只读派生 scope；身份未决必须在消息事实和来源持久登记之前暂缓。
    const {channelId,conversationId,senderId}=identity.envelope
    const ingress=admission?.deferNotificationIdentity===true?{channelId,conversationId,
      senderId:admission.verifiedSender===true?senderId:undefined}:undefined
    if(await ownNotificationAtIngress({groupId:identity.sessionId,messageId:identity.envelope.messageId},ingress))return {accepted:false,processing:'ignored',reason:'own-notification',channelType:identity.envelope.type,conversationId:identity.envelope.conversationId}
    const channel=await channels.registerConversation(input),e=channel.envelope
    const group=residentStore.getGroup(channel.sessionId),configuredResponsibility=ctx.get('channels').responsibility(channel.sessionId)
    if(!group)await residentStore.subscribe({groupId:channel.sessionId,name:e.conversationName??(e.type==='chat-room'?'未命名群聊':'未命名单聊'),responsibility:configuredResponsibility??'Respect authenticated channel participants and the current user request.'})
    else if(e.conversationName&&group.name!==e.conversationName||configuredResponsibility!==undefined&&group.responsibility!==configuredResponsibility)await residentStore.updateGroup({groupId:channel.sessionId,...e.conversationName?{name:e.conversationName}:{},...configuredResponsibility!==undefined?{responsibility:configuredResponsibility}:{}})
    const principal=senderId=>channels.identity({...e,senderId}).principal
    const occurredAt=channels.groupContext(channel.sessionId).messageFacts[e.messageId].occurredAt
    const response=await ingest({
      groupId:channel.sessionId,messageId:e.messageId,messageVersion:e.messageVersion??1,actorId:channel.principal,...e.senderName?{senderName:e.senderName}:{},text:e.text,
      sourceKind:'channel',channelType:e.type,channelId:e.channelId,occurredAt,timestamp:occurredAt,
      ...e.resourceRefs?{resourceRefs:e.resourceRefs}:{},
      ...e.quotedMessage?{quotedMessage:{messageId:e.quotedMessage.messageId,text:e.quotedMessage.text??'',
        ...e.quotedMessage.senderId?{actorId:principal(e.quotedMessage.senderId)}:{}}}:{},
      ...typeof e.mentionedAgent==='boolean'?{mentionedAgent:e.mentionedAgent}:{},
      ...e.mentions?{mentions:e.mentions.map(principal)}:{},
      ...e.platformFlags?{platformFlags:e.platformFlags}:{},automated:e.platformFlags?.automated===true,
    },true)
    return {...response,channelType:e.type,conversationId:e.conversationId}
    })
  }
  for(const job of await query('router.materials.pending'))
    await command('router.materials.complete',{id:job.id,conversationId:job.conversationId,status:'interrupted'})
  const detachIngress=ctx.get('channels').attachIngress(unifiedIngress)
  // 短准入栅栏贯穿异步权威读取与发布；原结果、回查和排空落账继续放行。
  async function withChannelTargetSwitch({channelId,nextTarget,includeAllScopes=false},work,{activate=false,publish}={}){
    const channels=ctx.get('channels'),hold=channels.holdChannelTarget(channelId,nextTarget,{includeAllScopes})
    const blocked=()=>fail('DINGTALK_CHANNEL_SWITCH_BLOCKED')
    try{
      const groups=new Set(hold.groups)
      const assertFlights=()=>{
        if(hold.hasInflight()||[...admissionGroups.values(),...targetCommands.values()].some(group=>groups.has(group))||hold.groups.some(group=>inflightGroups.has(group)||residentRouter.hasInflight(group)||platformSchedules.hasInflight(group)))blocked()
      }
      assertFlights()
      for(const groupId of groups){
        const tasks=await query('task.list',{groupId,archived:'all'})
        for(const task of tasks){
          if(admissions.has(task.taskId)||inflightTasks.has(task.taskId)||(task.status!=='completed'&&task.control!=='cancelled')||!task.drained||task.recovering||task.effectReconciliations?.some(row=>row.state==='prepared'))blocked()
          const effects=await query('task.blockers',{taskId:task.taskId})
          if(effects.executions.length||effects.operations.length)blocked()
        }
        const metadata=await query('observer.group-metadata',{groupId}),sources=await Promise.all((metadata.sources??[]).map(source=>query('source.get',{sourceId:typeof source==='string'?source:source.sourceId})))
        const latest=new Map()
        for(const source of sources.filter(Boolean)){const prior=latest.get(source.messageId);if(!prior||source.version>prior.version)latest.set(source.messageId,source)}
        if([...latest.values()].some(source=>!source.routed||source.processingPending||source.triageHold||source.archiveRestoreHold))blocked()
        const router=await query('router.get',{conversationId:groupId})
        // Idle Routers now retain their journal instead of advancing a handoff
        // watermark. Pending events, live work and legacy recovery still block.
        if(await query('router.inbox-count',{conversationId:groupId})>0||router&&router.phase!=='active')blocked()
        const notifications=[...await query('notification.list',{groupId}),...(await Promise.all(tasks.map(task=>query('notification.list',{taskId:task.taskId})))).flat()]
        if(notifications.some(row=>['prepared','starting','unknown'].includes(row.state)||row.state==='failed'&&row.deliveryError?.knownNotSent&&row.deliveryError?.retryable))blocked()
        if(config.globalRouter!==true&&residentStore.listPlatformSchedules(groupId).some(binding=>!binding.outcome))blocked()
      }
      assertFlights()
      const result=await work()
      assertFlights()
      if(activate){hold.activate();publish?.()}
      return result
    }finally{hold.release()}
  }
  const api = {
    sharedOperator(args,{bytes,file,streamFile,requestId,validate}){
      if(closed||!shared)fail('SHARED_UNAVAILABLE')
      if(typeof requestId!=='string'||! /^[a-zA-Z0-9-]{1,100}$/u.test(requestId))fail('SHARED_INVALID')
      const identity={operator:true,actorId:config.webActorId,conversationId:'local-operator'}
      return shared.execute(identity,args,{bytes,file,streamFile,validate,source:{kind:'local-operator',requestId},...['audit','index','search','read'].includes(args.action)?{}:{operation:'operator:'+requestId}})
    },
    withChannelTargetSwitch,
    async sendRouterOperatorMessage({conversationId,requestId,text}){
      if(closed)fail('TASK_SESSION_CLOSED')
      if(hostAgents?.currentInitiator?.()!==undefined)fail('TASK_SESSION_HOST_CONTEXT_REQUIRED')
      if(!config.webActorId)fail('TASK_SESSION_WEB_ACTOR_REQUIRED')
      ctx.get('channels').assertGroupTarget(conversationId)
      if(!residentStore.getGroup(conversationId))fail('ROUTER_OPERATOR_CONVERSATION_NOT_FOUND')
      const receipt=await command('router.operator.enqueue',{conversationId,actorId:config.webActorId,requestId,text})
      void hostScheduler(()=>residentRouter.schedule(conversationId,{foreground:true})).catch(error=>recordRouterFailure(conversationId,error))
      return receipt.result
    },
    async routerOperatorRequest({conversationId,requestId}){
      if(hostAgents?.currentInitiator?.()!==undefined)fail('TASK_SESSION_HOST_CONTEXT_REQUIRED')
      ctx.get('channels').assertGroupTarget(conversationId)
      return query('router.operator.request',{conversationId,requestId,actorId:config.webActorId})
    },
    async recheckRouterDependencies({conversationId,sourceId,messageVersion,taskId,digest}){
      if(hostAgents?.currentInitiator?.()!==undefined)fail('TASK_SESSION_HOST_CONTEXT_REQUIRED')
      ctx.get('channels').assertGroupTarget(conversationId)
      const scope={conversationId,sourceId,messageVersion,taskId}
      if(digest===undefined)return query('router.dependency-recheck.inspect',scope)
      const receipt=await command('router.dependency-recheck.enqueue',{...scope,digest})
      void hostScheduler(()=>residentRouter.schedule(conversationId)).catch(error=>recordRouterFailure(conversationId,error))
      return receipt.result
    },
    async historicalRouterReview({action,digest,taskId,taskIds}){
      if(closed||config.globalRouter!==true)fail('ROUTER_HISTORICAL_REVIEW_UNAVAILABLE')
      if(hostAgents?.currentInitiator?.()!==undefined)fail('TASK_SESSION_HOST_CONTEXT_REQUIRED')
      if(action==='check')return query('router.historical-review.check',{taskIds})
      if(action==='status')return query('router.historical-review.status',{digest,taskId})
      if(action!=='start')fail('ROUTER_HISTORICAL_REVIEW_ARGUMENT_INVALID')
      const {result:{scopes,...status}}=await command('router.historical-review.start',{digest,taskIds})
      for(const scope of scopes)void kickGroup(scope).catch(()=>{})
      return status
    },
    async historicalRouterClose({action,digest,items,reason,operatorStop}){
      if(closed||config.globalRouter!==true)fail('ROUTER_HISTORICAL_CLOSE_UNAVAILABLE')
      if(hostAgents?.currentInitiator?.()!==undefined)fail('TASK_SESSION_HOST_CONTEXT_REQUIRED')
      if(action==='check')return query('router.historical-close.check',{items,reason,operatorStop})
      if(action==='status')return query('router.historical-close.status',{digest})
      if(action!=='start')fail('ROUTER_HISTORICAL_CLOSE_ARGUMENT_INVALID')
      const {result}=await command('router.historical-close.start',{digest,items,reason,operatorStop},'historical-close-operator:'+digest)
      return result
    },
    async inspectRouterBatch(args){
      if(hostAgents?.currentInitiator?.()!==undefined)fail('TASK_SESSION_HOST_CONTEXT_REQUIRED')
      return hostScheduler(()=>residentRouter.inspectRouterBatch(args))
    },
    async checkRouterBatch(args){
      if(hostAgents?.currentInitiator?.()!==undefined)fail('TASK_SESSION_HOST_CONTEXT_REQUIRED')
      return hostScheduler(()=>residentRouter.checkRouterBatch(args))
    },
    async resumeRouterBatch(args){
      if(hostAgents?.currentInitiator?.()!==undefined)fail('TASK_SESSION_HOST_CONTEXT_REQUIRED')
      try{return await hostScheduler(()=>residentRouter.resumeRouterBatch(args))}finally{await syncRouterFailures()}
    },
    async retryNotification({ groupId, notificationId, expectedToken }) {
      const notification = typeof notificationId === 'string' && notificationId
        ? await query('notification.get', { notificationId }) : null
      if (!groupId || !residentStore.getGroup(groupId) || !notification || notification.payload.audience === 'operator'
        || notification.payload.conversationId !== groupId) throw notificationRecoveryError('TASK_NOTIFICATION_NOT_FOUND', 404)
      if (notification.kind === 'coordination') throw notificationRecoveryError('INDEPENDENT_COORDINATION_RETIRED')
      const max=ctx.get('channels').attachmentSendLimit(groupId)
      const oversizedParent=max&&!notification.attachmentSizeNotice&&notification.payload.artifactFiles?.some(file=>file.artifact.size>max)
      if(!['unknown','starting','delivered'].includes(notification.state)
        &&(notification.payload.artifact?.size>max||oversizedParent&&notification.state!=='prepared'))throw notificationRecoveryError('CHANNEL_FILE_DELIVERY_TOO_LARGE')
      if(notification.state==='prepared'&&(notification.payload.artifact||notification.payload.artifactFiles?.length&&!notification.attachmentDeliveryUnsupported)
        &&ctx.get('channels').fileDeliveryUnsupported(groupId))throw notificationRecoveryError('CHANNEL_FILE_DELIVERY_UNSUPPORTED')
      if (inflightNotifications.has(notificationId)) throw notificationRecoveryError('TASK_NOTIFICATION_RECOVERY_IN_PROGRESS')
      if (taskNotificationRecovery(notification).expectedToken !== expectedToken) throw notificationRecoveryError('DYNAMIC_NOTIFICATION_RECOVERY_STALE')
      const pending = Promise.resolve().then(async () => {
        if (!await notificationDeliveryGate(notification)) throw notificationRecoveryError('TASK_NOTIFICATION_RECOVERY_FORBIDDEN')
        let current=notification
        if(oversizedParent&&notification.state==='prepared'){
          const {result}=await command('notification.blockOversizedAttachments',{notificationId,maxAttachmentSendBytes:max})
          current=result.notification
          if(!current.attachmentSizeNotice)throw notificationRecoveryError('DYNAMIC_NOTIFICATION_RECOVERY_STALE')
        }
        const processingRevision = sourceProcessingRevision
        const result = await retryTaskNotification({notification:current,expectedToken:current===notification?expectedToken:taskNotificationRecovery(current).expectedToken,notifications,command,onStage:notificationStage})
        if (result?.sourcePending) sourceHeldNotifications.set(notificationId, processingRevision)
        else sourceHeldNotifications.delete(notificationId)
        failures.delete(notificationId)
        return { groupId, notificationId, ...result }
      })
      // Expected CAS/gate refusals are not transport failures; effect diagnostics remain durable.
      const settled = pending.finally(() => inflightNotifications.delete(notificationId))
      inflightNotifications.set(notificationId, settled)
      continueNotificationDelivery(settled, new Set([notificationId]))
      return settled
    },
    observerGroupPage,
    scheduleDeliveryBindings(records){
      return new Map(records.flatMap(record=>{
        if(typeof record.sessionId!=='string'||typeof record.id!=='string')return []
        if(config.globalRouter===true)return record.sessionId===GLOBAL_ROUTER_SESSION?[[record.id,{mode:'router'}]]:[]
        const binding=residentStore.getPlatformSchedule(record.sessionId)
        if(!binding||binding.scheduleId!==record.id)return []
        return [[record.id,{mode:binding.deliveryMode==='silent'?'silent':binding.routerFollowUp?'router':'origin',groupId:binding.groupId}]]
      }))
    },
    listObserverGroups:()=>residentStore.listGroups().map(({groupId,name,responsibility,residentSessionId})=>({groupId,name,responsibility,residentSessionId})),
    listAuthorizationRequests: listHumanRequests, respondHumanRequest, respondPrivateHumanReply,
    taskArchiveStatus:taskId=>({pending:archives?.tails.has(taskId)??false,error:archives?.errors.get(taskId)??null}),
    store, ingest:unifiedIngress, recover, taskDetail, taskExecutions, isOwnNotification,
    async taskIdentity(taskId) { return await query('task.get', { taskId }) ? { taskId, legacyReadonly: false } : null },
    messageProcessingRequests: groupId => [],
    async messageProcessingSources(groupId) {
      const [sources, notifications] = await Promise.all([
        query('source.list', { groupId }), query('notification.list', { groupId }),
      ])
      return Promise.all(messageProcessingSources(retiredSourceOwnership(sources,residentStore.getGroup(groupId)?.sourceDispatchOwnership,groupId),notifications,groupId).map(async source=>({...source,directRouting:await query('router.source-status',{sourceId:source.sourceId})})))
    },
    async updateMessageRoutingHold(){fail('TOPIC_ROUTING_RETIRED')},
    async retryMessageProcessing(args){
      ctx.get('channels').assertGroupTarget(args.groupId)
      if(args.phase!=='router')fail('TOPIC_ROUTING_RETIRED')
      const source=await query('source.get',{sourceId:args.sourceId})
      if(!source||source.groupId!==args.groupId||source.messageId!==args.messageId||source.version!==args.messageVersion)fail('MESSAGE_RETRY_STALE')
      await kickGroup(args.groupId)
      return {groupId:args.groupId,sourceId:source.sourceId,phase:args.phase,status:'attempted'}
    },

    async listExecutionTrace(filter){
      if(filter.taskId&&!await query('task.get',{taskId:filter.taskId}))fail('TASK_NOT_FOUND')
      if(filter.sourceId){const source=await query('source.get',{sourceId:filter.sourceId});if(!source||filter.groupId&&source.groupId!==filter.groupId)fail('SOURCE_NOT_FOUND');if(!Number.isInteger(filter.sourceVersion)||filter.sourceVersion<1||filter.sourceVersion>source.version)fail('SOURCE_VERSION_INVALID');filter={...filter,groupId:source.groupId}}
      if(filter.groupId)ctx.get('channels').assertGroupTarget(filter.groupId)
      if(filter.sessionId&&!observation.listPerformance({sessionId:filter.sessionId}).rows.some(row=>row.sessionId===filter.sessionId))fail('SESSION_NOT_FOUND')
      return residentStore.listExecutionTrace(filter)
    },
    executionHistoryTiming(scope){
      // Session history checks the exact task or published Router generation
      // against its committed Pi journal and rechecks the caller on response.
      return residentStore?.executionHistoryTiming?.(scope)
    },
    listActivities: observation.listActivities, listTaskTimings: observation.listTaskTimings, listPerformance: observation.listPerformance, getActivityAuditStatus: observation.getActivityAuditStatus,
    listAlerts:observerAlerts.all, listAlertPage:observerAlerts.page,
    listTopics: groupId => residentStore.listTopics(groupId), getTopic: (groupId, topicId) => residentStore.getTopic(groupId, topicId),
    getTopicContext: args => residentStore.getTopicContext(args),
    async retryMessage({ groupId, messageId }) {
      ctx.get('channels').assertGroupTarget(groupId)
      if (!residentStore.getGroup(groupId)) fail('group_not_subscribed')
      const sources = (await query('source.list', { groupId })).filter(source => source.messageId === messageId)
      if (!sources.length) {
        const message = residentStore.getGroup(groupId)?.messages.find(item => item.messageId === messageId)
        if (!message) fail('TASK_SESSION_SOURCE_NOT_FOUND')
        const actorId = conversationMessageActorId(message)
        if (!actorId) fail('TASK_SESSION_AUTHENTICATED_SOURCE_REQUIRED')
        if (isOwnNotification({ ...message, groupId })) fail('TASK_SESSION_OWN_NOTIFICATION')
        const sourceId = `im:${hash([groupId, messageId, message.messageVersion ?? 1])}`
        await command('source.acceptHistory', { sourceId, groupId, messageId, version: message.messageVersion ?? 1,
          actorId, senderName: message.senderName ?? '', text: message.text ?? '', quote: message.quotedMessage ?? null,
          resources: message.resourceRefs ?? message.imageRefs ?? [], timestamp: message.occurredAt,
          authorizationRef: `message-retry:${groupId}:${messageId}:${message.messageVersion ?? 1}` }, `retry-source:${sourceId}`)
      }
      // Recover a partially accepted explicit retry without changing any message facts.
      // Retry only pending durable Router work; never reopen Topic units.
      await kickGroup(groupId)
      await recover()
      return { groupId, messageId, recoveryRequested: true }
    },
    isGroup: groupId => !!residentStore.getGroup(groupId),
    async archiveTask({ taskId }) {
      const task = await requireTask(taskId)
      if (!config.webActorId) fail('TASK_SESSION_WEB_ACTOR_REQUIRED')
      const result = await command('task.archive', { taskId: task.taskId, actorId: config.webActorId })
      return taskDTO(result.result.task)
    },
    async boardTasks(options) {
      if (!options) return Promise.all((await query('task.list')).map(taskDTO))
      const page = await query('observer.page', { collection: 'tasks', ...options })
      if (options.summary) return page
      const titles = new Map()
      return { ...page, items: page.items.map(task => ({ ...task, topicRefs: taskTopicRefs(task, titles), inputVersion: task.requirementRevision,
        controlState: task.control, waitingReason: task.sessionFailure?.code === 'TASK_SESSION_DRAIN_FAILED' ? '执行会话排空失败，等待核实未决作业或副作用。' : task.state === 'waiting' ? task.lastDecision?.summary ?? '' : '',
        result: task.completion?.result ?? task.lastDecision ?? null, legacyReadonly: false,
        ...(task.archivedAt ? {} : { session: { sessionId: task.sessionId, sessionBound: task.sessionBound, status: task.sessionFailure?.code === 'TASK_SESSION_DRAIN_FAILED' ? 'failed' : task.drained ? 'idle' : 'running',
          workspaceDir: taskWorkspaceReady(task)?dirname(taskFilePath(root,task.taskId,'work')):null, logPath: ctx.sessionPersistence.path(task.sessionId) } }) })) }
    },
    async taskDecisions(taskId, options = {}) { await requireTask(taskId); return query('task.decisions', { ...options, taskId }) },
    async reconcileWebTaskTopics(){fail('TOPIC_ROUTING_RETIRED')},
    async createTask(args) {

      if(args.topicRefs?.length)fail('TOPIC_ROUTING_RETIRED')
      if(!args.requestId||!args.objective?.trim())fail('TASK_SESSION_REQUEST_ID_REQUIRED')
      const channel=args.channel?ctx.get('channels').identity(args.channel):undefined
      const actorId=channel?.principal??config.webActorId
      if(!actorId)fail('TASK_SESSION_WEB_ACTOR_REQUIRED')
      const id='single-task:'+hash([actorId,channel?.sessionId??args.groupId??'personal',args.requestId])
      const taskId='task-'+hash(id).slice(0,32),groupId=channel?.sessionId??args.groupId??null
      return admitTask(taskId,async()=>{
      if(args.context!==undefined&&typeof args.context!=='string'||args.sourceRefs!==undefined&&(!Array.isArray(args.sourceRefs)||args.sourceRefs.some(value=>typeof value!=='string'||!value.trim())))fail('DYNAMIC_ARGUMENT_INVALID')
      const sources=[]
      for(const sourceId of new Set(args.sourceRefs??[])){
        const source=await query('source.get',{sourceId})
        if(!source||source.channel==='internal'||(groupId?source.groupId!==groupId:source.actorId!==actorId||source.channel!=='web'))fail('TASK_INITIAL_SOURCE_SCOPE_INVALID')
        sources.push(source)
      }
      const sourceId='single-task-source:'+hash(id),identity=clean(args),previous=await query('source.get',{sourceId})
      if(previous&&hash(previous.requestIdentity?.singleTaskCreate)!==hash(identity))fail('DYNAMIC_COMMAND_ID_CONFLICT')
      if(!previous)await command('source.record',{sourceId,groupId:groupId??'task:'+taskId,messageId:channel?.envelope.messageId??sourceId,actorId,channel:channel?channel.envelope.type:'web',text:channel?.envelope.text??(args.context?.trim()||args.objective),timestamp:channel?.envelope.sentAt??new Date().toISOString(),requestIdentity:{singleTaskCreate:identity}},'source:'+sourceId)
      await command('source.routed',{sourceId,receipt:[]},'single-initial-routed:'+sourceId)
      const receipt=await command('task.create',{taskId,request:args.objective,objective:args.objective,title:args.title??args.objective.slice(0,80),requirements:args.acceptanceCriteria??[],ownerActorId:actorId,...groupId?{groupId,conversationId:groupId}:{},sourceRefs:[...new Set([sourceId,...sources.map(source=>source.sourceId)])],topicRefs:args.topicRefs??[],replyBindings:bindingsForSources(sources),metadata:{channel:channel?channel.envelope.type:'web',authorizationSourceId:sourceId,...channel&&args.context?.trim()?{initialContext:args.context}:{},...channel?{channelType:channel.envelope.type,channelId:channel.envelope.channelId,conversationId:channel.envelope.conversationId,senderId:channel.envelope.senderId}:{}}},id)
      void kickTask(receipt.result.task.taskId);return taskDTO(receipt.result.task)
      },groupId)
    },
    async taskInputReceipt({taskId,requestId}) {return taskInputReceipt(taskId,requestId)},
    async sendTaskInput({taskId,sessionId,requestId,text,attachments=undefined}){
      if(hostAgents?.currentInitiator?.()!==undefined)fail('TASK_SESSION_HOST_CONTEXT_REQUIRED')
      if(!taskInputId(requestId)||!taskInputId(sessionId)||typeof text!=='string'||text.length>10000||!text.trim()&&!attachments?.length)fail('TASK_INPUT_INVALID')
      await webTopicAction({sessionId,requestId,text,...attachments?.length?{attachments}:{}},await requireTask(taskId),'task-input')
      return taskInputReceipt(taskId,requestId)
    },
    async appendTaskContext(args) { return taskDTO(await webTopicAction(args, await requireTask(args.taskId), 'task-context')) },
    async reopenTask(args) { return taskDTO(await webTopicAction(args, await requireTask(args.taskId), 'task-reopen')) },
    async taskDialogue(taskId) {
      const task = await requireTask(taskId)
      return { taskId, sessionId: task.sessionId, messages: task.dialogue ?? [],
        writable: !!config.webActorId && !task.archivedAt && task.status === 'active' && task.control === 'active',
        error: failures.get(taskId)?.code ?? null }
    },
    async inspectTaskEffect(args){if(hostAgents?.currentInitiator?.()!==undefined)fail('TASK_SESSION_HOST_CONTEXT_REQUIRED');if(!effectReconciliation)fail('TASK_SESSION_WEB_ACTOR_REQUIRED');return admitTask(args.taskId,()=>effectReconciliation.inspect(args))},
    reconcileTaskEffect,
    async sendTaskDialogue({ taskId, requestId, text }) {
      if (!config.webActorId) fail('TASK_SESSION_WEB_ACTOR_REQUIRED')
      const receipt = await command('task.dialogue.add', { taskId, requestId, text, actorId: config.webActorId }, `dialogue:${taskId}:${requestId}`)
      // The durable wake survives a closed tab, a lost response and Host restart.
      void kickTask(taskId).catch(() => {})
      return receipt.result.message
    },
    async cancelTask(args) {

      if(!args.requestId)fail('TASK_SESSION_REQUEST_ID_REQUIRED')
      const task=await requireTask(args.taskId)
      if(args.channel&&ctx.get('channels').identity(args.channel).principal!==task.ownerActorId)fail('DYNAMIC_HUMAN_RESPONSE_FORBIDDEN')
      await command('task.control',{taskId:task.taskId,control:'cancelled',reason:args.reason??'操作者取消任务，未补充原因。',expectedControlRevision:args.expectedControlRevision??task.controlRevision},'single-cancel:'+hash([task.taskId,args.requestId]))
      await cancelLiveTask(task.taskId,inflightTasks.get(task.taskId),inflightExecutions);return taskDTO(await requireTask(task.taskId))
    },
    hasPendingTopicFacts: groupId => query('topic.fact.unsettled', { groupId }),
    routerSelfCheck,curateDailyReview,curateChannelKnowledge,listDailyCompletions,reviewDailyTasks,
    async whenIdle() {
      const notificationAttempts = new Set()
      await schedulePending()
      await deliverNotifications(notificationAttempts)
      do {
        await Promise.allSettled([scheduling, notificationScan, ...admissions.values(), ...sourceProjections, ...inflightTasks.values(), ...inflightExecutions.values(), ...inflightGroups.values(), ...inflightNotifications.values(), ...materialJobs.values(), ...scheduleOriginJobs.values()].filter(Boolean))
        await residentRouter.whenIdle()
        await schedulePending()
        await deliverNotifications(notificationAttempts)
      } while (scheduling || notificationScan || admissions.size || sourceProjections.size || [inflightTasks,inflightExecutions,inflightGroups,inflightNotifications,materialJobs,scheduleOriginJobs].some(map => map.size))
      await archives?.idle()
    },
    close() {return closingService??=(async()=>{
      closed = true
      clearTimeout(plannedSelfCheckTimer)
      const errors=[]
      const attempt=async action=>{try{await action()}catch(error){errors.push(error)}}
      await attempt(()=>stopReflection?.())
      scheduleOriginShutdown.abort()
      await attempt(()=>Promise.allSettled(scheduleOriginJobs.values()))
      await attempt(()=>detachRouterSchedule?.())
      await attempt(()=>detachIngress?.())
      dailyKnowledgeShutdown.abort()
      await attempt(()=>Promise.allSettled([dailyMaintenanceFlight,dailyTasksReviewFlight,dailyKnowledgeFlight,selfCheckFlight,plannedSelfCheckFlight].filter(Boolean)))
      await attempt(()=>reflection?.whenIdle())
      materialShutdown.abort()
      await attempt(()=>Promise.allSettled(materialJobs.values()))
      await attempt(()=>nativeDws.close())
      await attempt(()=>externalProgress?.close())
      await attempt(()=>readonlyLookups.close())
      await attempt(()=>outcomeAssessment?.close())
      const counts = () => ({ observationPending: observationQueue.pending, tasks: inflightTasks.size, executions: inflightExecutions.size, groups: inflightGroups.size,
        notifications: inflightNotifications.size, admissions: admissions.size, sourceProjections: sourceProjections.size,
        scheduling: !!scheduling, recovering: !!recovering, notificationScan: !!notificationScan })
      // 任一资源关闭失败仍需等待其它关闭，最后保留全部真实异常。
      await attempt(()=>observeClose(closeTrace, 'service.topic.close', async()=>{
        const results=await Promise.allSettled([()=>residentRouter.close(),()=>platformSchedules.close()].map(action=>Promise.resolve().then(action)))
        const failures=results.filter(result=>result.status==='rejected').map(result=>result.reason)
        if(failures.length)throw new AggregateError(failures,'Conversation shutdown failed')
      }, counts))
      await attempt(()=>observeClose(closeTrace, 'service.owner.close', () => taskSessions.close(), counts))
      await attempt(()=>observeClose(closeTrace, 'service.inflight-settled', () => Promise.allSettled([scheduling, recovering, notificationScan, ...admissions.values(), ...sourceProjections, ...inflightTasks.values(), ...inflightExecutions.values(), ...inflightGroups.values(), ...inflightNotifications.values()].filter(Boolean)), counts))
      for(const diagnostic of failures.values())if(diagnostic.nativeResources?.handles.retained||diagnostic.nativeResources?.local.retained)
        errors.push(diagnostic.cause??Object.assign(new Error('TASK_WORKSPACE_NATIVE_RESOURCES_RETAINED'),{nativeResources:diagnostic.nativeResources}))
      await attempt(()=>stopObservation?.())
      await attempt(()=>observeClose(closeTrace, 'service.observation-tail', () => observationQueue.close(), counts))
      await attempt(()=>stopInboxProjection?.())
      await attempt(()=>observeClose(closeTrace, 'service.observer-page.close', () => observerGroupPage.close(), counts))
      // 完整文件封存由离线 backup 显式执行；普通停机只等待已提交投影。
      if(archives)await attempt(()=>archives.idle())
      await attempt(()=>shared?.close())
      if (!suppliedStore) await attempt(()=>observeClose(closeTrace, 'service.store.close', () => store.close(), counts))
      if(errors.length)throw new AggregateError(errors,'Task service shutdown failed')
    })()},
  }
  if(archives)ctx.effect(()=>()=>api.close(),'portable task archive shutdown')
  return api
}
