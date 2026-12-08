import {projectTaskClosure,taskIsClosed} from '../../src/tasks/lifecycle-status.js'
import {peerRoles,sameCollaboration,peerAvailable,peerMessageKey,peerProjection} from '../../src/tasks/peer-work.js'
import {currentTaskMilestone,taskMilestoneId,taskMilestonePending,taskMilestoneView} from '../../src/tasks/milestone-notification.js'
import {canUseReportedWorkFiles,isReportedWorkPath} from '../../src/tasks/delivery.js'
import {blockedReplyId,completionReplyId,reassessedReplyId,suppressChannelOutcome} from '../../src/channels/router-task-context.js'
import {inspectionVersion,taskInspectionReason,inspectionIsCurrent,inspectionHoldsExecution,taskProviderFailureLabels} from '../../src/tasks/inspection.js'
import {sourceHasNewerVersion,sourceHistorySchema} from '../../src/channels/source-history.js'
import {createRouterLedger,routerSchema,routerSchemaVersion,routerTables,routerOutcomeInspectionIndex,routerPendingQueueIndex,routerWorkSchema} from '../../src/channels/router-ledger.js'
import {missingInterruptedTimings,readTaskTimingRows} from '../../src/tasks/observer-durations.js'
import {exportTaskLedger,importTaskLedger} from '../../src/tasks/ledger-archive.js'
import {effectReconciliationAuditKinds,taskEffectBinding,taskEffectCanReconcile,taskEffectDigest,taskEffectReconciliationIdentity} from '../../src/tasks/effect-reconciliation.js'
import {installTaskArchive, archiveTable, archiveTaskRows, unarchiveTaskRows, readReceiptRow, insertReceipt, canArchiveRecord} from './task-archive.js'
import { installTopicFacts, topicFactLedger } from './topic-facts.js'
import {observerWorkMetadata} from './observer-work-index.js'
import { installObserverPagination, installObserverArchivePagination, observerPage, observerGroupQuery } from './observer-pagination.js'
import { executionSessionTitle, assertTaskWorkspaceReady } from './session-workspaces.js'
import { createStartupMetrics } from './startup-metrics.js'
import { operationBlocksRecovery, hasRestartIsolation, isolationBinding, validIsolationReceipt } from './native-restart-isolation.js'
import { quotedSendRejectionProof, taskReplySendRetryProof, assertWorkflowNotificationReply } from './group-message.js'
import { taskNotificationRecovery } from './notification-delivery.js'
import { isNativeFilePrecondition } from './dynamic-filesystem-scope.js'
import { taskExecutionContext } from './execution-context.js'
import { stableTaskResourceIdentity } from './task-message-projections.js'
import { attachmentSizeNotice, blockUnsupportedAttachment, groupNotificationParts, neverStartedAttachmentSend, notificationAudience, skippedOversizedAttachment } from './group-notification.js'
import { fixedTopicIds, fixedUnitRequestId, platformScheduleOutboundId } from './fixed-topics.js'
import { stableId } from './topic-model.js'
import { createExecutionResourceCatalog } from './execution-resource-catalog.js'
import { DatabaseSync } from 'node:sqlite'
import { retireIndependentCoordination, coordinationSchema, scheduleSchema } from './coordination-retirement.js'
import { assertTaskContextSemantics } from './task-input-contract.js'
import { migrationStateDigest } from './coordination-migration-state.js'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, realpathSync, readFileSync, openSync, writeFileSync, fsyncSync, closeSync, renameSync, unlinkSync } from 'node:fs'
import { isAbsolute, dirname, basename, join } from 'node:path'

// This ledger belongs to the trusted Host. None of its write commands are model tools.
// SQLite transactions commit command receipts and causal wakes together, before dispatch.
const VERSION = 4
const APPLICATION = 0x44535453
const livePaths = new Set()
const OWNER_LOCK_PREFIX = 'sqlite-exclusive-v1-'
const terminalOperations = new Set(['succeeded', 'failed', 'cancelled'])
const terminalExecutions = new Set(['succeeded', 'failed', 'cancelled', 'stale'])
const currentFeedback = (execution, item) => item.requirementRevision === execution.requirementRevision
  && item.controlRevision === execution.controlRevision && (!item.sourceExecutionId || item.inputVersion === execution.inputVersion)
// Legacy and unscoped requests retain task-wide waiting. Only Host-captured
// execution bindings on Topic coordination narrow its admission barrier.
const scopedCoordination = request => request.audience === 'topic' && Array.isArray(request.executionBindings) && request.executionBindings.length > 0
export function taskHumanWait(task, executionId) {
  return !!task?.humanRequests?.some(request => request.status === 'waiting-reply'
    && (!scopedCoordination(request) || executionId !== undefined && request.executionBindings.some(item => item.executionId === executionId)))
}
const executionCoordinationWait = (task, executionId) => !!task?.humanRequests?.some(request => request.status === 'waiting-reply'
  && scopedCoordination(request) && request.executionBindings.some(item => item.executionId === executionId))
/** 只让问题创建后接纳的新群来源进入一次只读复核；执行结果和普通定时唤醒不能解除等待。 */
export function pendingTaskHumanReview(task, wakes) {
  // conversation 的答复语义归 Router；执行侧复核仅保留给未关联 Router 的旧任务。
  if (task?.conversationId) return null
  const request = task?.humanRequests?.findLast(item => item.status === 'waiting-reply')
  if (!['requester', 'topic'].includes(request?.audience) || request.requirementRevision !== task.requirementRevision
    || request.controlRevision !== task.controlRevision) return null
  const replied = new Set((request.followupReplies ?? []).map(item => item.sourceId))
  const pending = wakes.filter(item => item.state !== 'acked' && item.kind === 'task.supplement'
    && item.payload?.humanRequestId === request.requestId && item.payload.sourceIds?.some(id => !replied.has(id)))
  if (!pending.length) return null
  const failed = request.reviewFailures?.at(-1)
  if (failed && pending.every(item => failed.wakeIds.includes(item.id))) return null
  return { requestId: request.requestId, sourceIds: [...new Set(pending.flatMap(item => item.payload.sourceIds).filter(id => !replied.has(id)))],
    wakeIds: pending.map(item => item.id) }
}
const fail = (code, detail = code) => { throw Object.assign(new Error(detail), { code }) }
const text = (value, name) => typeof value === 'string' && value.trim() && value.length <= 1000000 ? value : fail('DYNAMIC_ARGUMENT_INVALID', name)
const record = value => value && Object.getPrototypeOf(value) === Object.prototype ? value : fail('DYNAMIC_ARGUMENT_INVALID')
const array = value => Array.isArray(value) ? value : fail('DYNAMIC_ARGUMENT_INVALID')
const integer = (value, name) => Number.isSafeInteger(value) && value >= 1 ? value : fail('DYNAMIC_ARGUMENT_INVALID', name)
const canonical = value => {
  if (value === null || ['string', 'boolean'].includes(typeof value)) return JSON.stringify(value)
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  record(value)
  return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}'
}
const digest = value => createHash('sha256').update(canonical(value)).digest('hex')
const clone = value => JSON.parse(JSON.stringify(value))
const changed = result => ({ result, dispatchEligible: false })
function taskBusinessFailure(value){
  record(value)
  if(Object.keys(value).some(key=>!['code','phase','stopReason','providerReason'].includes(key))||!['TASK_PI_PROVIDER_ERROR','TASK_SESSION_NO_SUBMISSION','TASK_SESSION_PROVIDER_TRANSIENT','TASK_DIALOGUE_NO_REPLY','TASK_PI_HOST_RETRY_DISABLED'].includes(value.code)
    ||value.phase!==undefined&&typeof value.phase!=='string'||value.stopReason!==undefined&&!['pending','stop','length','toolUse','error','aborted','deferred'].includes(value.stopReason)
    ||value.providerReason!==undefined&&(value.code!=='TASK_PI_PROVIDER_ERROR'||typeof value.providerReason!=='string'||!Object.hasOwn(taskProviderFailureLabels,value.providerReason)))fail('DYNAMIC_ARGUMENT_INVALID')
  return clone(value)
}
const hasUnknownTaskEffect=task=>task.lastDecision?.limitations?.some(code=>['TASK_EFFECT_UNCERTAIN_NO_REPLAY','TASK_JOB_UNCERTAIN_NO_REPLAY'].includes(code))
export function needsHistoricalTaskClosure(task){
  const decision=task.lastDecision
  return task.status==='active'&&task.control==='active'&&task.drained===true&&task.sessionBound===true&&!task.archivedAt&&!task.completion&&!task.archiveRestore
    &&!task.technicalFailure&&!task.sessionFailure&&!task.recovering&&!taskInspectionReason(task)&&!task.inspection?.pending&&!task.providerRecovery
    &&task.humanReviewLease!==task.leaseEpoch&&!task.humanRequests?.some(item=>item.status==='waiting-reply')&&!task.dialogue?.some(item=>!item.reply&&!item.replyError)
    &&!task.liveSupplements?.some(item=>item.state==='pending')&&!task.effectReconciliations?.some(item=>item.state==='prepared')&&!hasUnknownTaskEffect(task)
    &&decision?.resultSource==='pi-task-result'&&['wait','blocked'].includes(decision.action)&&!decision.question
    &&['requirementRevision','controlRevision','contextRevision'].every(key=>(decision[key]??0)===(task[key]??0))
}
function clearDisabledTaskRetry(task,{freshRouterHandoff=false}={}){if(task.drained&&!task.recovering&&(freshRouterHandoff||!hasUnknownTaskEffect(task))&&task.providerRecovery?.hostRetryDisabled){task.providerRecovery=null;task.technicalFailure=null}}
// Host-owned active intervals only. Never reconstruct legacy/restarted intervals.
function stopExecutionTiming(execution, stamp) {
  const segment = execution.timeline?.segments.at(-1)
  if (segment?.state === 'running') {
    if (Date.parse(stamp) >= Date.parse(segment.startedAt)) { segment.endedAt = stamp; segment.state = 'closed' }
    else { segment.state = 'unknown'; execution.timeline.complete = false }
  }
  const timing = execution.runTiming
  if (!timing?.startedAt) return
  const delta = Date.parse(stamp) - Date.parse(timing.startedAt)
  if (!Number.isFinite(delta) || delta < 0) timing.recorded = false
  else timing.elapsedMs += delta
  timing.startedAt = null
}
// Only trusted envelope fields reach this parser. Do not infer dates from message text,
// or let Date.parse interpret a missing timezone / a numeric string as a calendar date.
export function ingressTimestamp(value, allowMilliseconds = true) {
  let milliseconds
  if (allowMilliseconds && (typeof value === 'number' || typeof value === 'string' && /^-?\d+$/.test(value))) {
    milliseconds = Number(value)
    if (!Number.isSafeInteger(milliseconds)) return null
  } else {
    if (typeof value !== 'string') return null
    const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.exec(value)
    if (!match) return null
    const [, year, month, day, hour, minute, second] = match.map(Number)
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
    const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
    if (month < 1 || month > 12 || day < 1 || day > days[month - 1] || hour > 23 || minute > 59 || second > 59) return null
    milliseconds = Date.parse(value)
  }
  if (!Number.isFinite(milliseconds) || Math.abs(milliseconds) > 8640000000000000) return null
  return new Date(milliseconds).toISOString()
}
function durableMarker(path, value, initial = false) {
  const target = initial ? path : `${path}.${randomUUID()}.pending`
  const fd = openSync(target, 'wx', 0o600)
  try { writeFileSync(fd, canonical(value) + '\n'); fsyncSync(fd) } finally { closeSync(fd) }
  if (!initial) renameSync(target, path)
  if (process.platform !== 'win32') { const dir = openSync(dirname(path), 'r'); try { fsyncSync(dir) } finally { closeSync(dir) } }
}


/** New-instance initialization is explicit. An ingress epoch can only be bound to a new ledger.
 * Current Night ledgers upgrade in place only through their own explicit schema gates. */
export async function openDynamicTaskStore({ dbPath, instanceId, initialize = false, migrate = false, migrationExpectedDigest, paginationMigrate = false, ingressEpoch, webActorId, ownerActorId, resourceCatalog: configuredResourceCatalog, startupObserver, privateFileRecipient, verifyDependencyArtifact, ...unsupported } = {}) {
  if (Object.hasOwn(unsupported, 'legacyDbPath')) fail('DYNAMIC_LEGACY_IMPORT_RETIRED')
  const startup = createStartupMetrics(startupObserver)
  if (migrationExpectedDigest !== undefined && !/^[a-f0-9]{64}$/.test(migrationExpectedDigest)) fail('DYNAMIC_ARGUMENT_INVALID', 'migrationExpectedDigest')
  if (!isAbsolute(dbPath ?? '') || !text(instanceId, 'instanceId') || typeof initialize !== 'boolean') fail('DYNAMIC_STORE_OPTIONS_INVALID')
  const configuredIngressEpoch = ingressEpoch === undefined ? null : ingressTimestamp(ingressEpoch, false)
  if (ingressEpoch !== undefined && !configuredIngressEpoch) fail('DYNAMIC_INGRESS_EPOCH_INVALID', 'ingressEpoch must be an ISO timestamp with a timezone.')
  let boundIngressEpoch = null
  let resourceCatalog = createExecutionResourceCatalog(configuredResourceCatalog)
  const existed = existsSync(dbPath), markerPath = `${dbPath}.initialized`
  let marker
  if (existsSync(markerPath)) {
    try { marker = JSON.parse(readFileSync(markerPath, 'utf8')) } catch { fail('DYNAMIC_INITIALIZATION_MARKER_INVALID') }
    if (!marker || marker.version !== 1 || marker.instanceId !== instanceId || !marker.initToken || !['initializing','initialized'].includes(marker.phase)
      || marker.ingressEpoch != null && ingressTimestamp(marker.ingressEpoch, false) !== marker.ingressEpoch) fail('DYNAMIC_INITIALIZATION_MARKER_INVALID')
    if (!existed) fail('DYNAMIC_STORE_LOST', 'The initialized database is missing; restore or explicitly reconcile it instead of creating an empty ledger.')
  }
  if (!existed && !initialize) fail('DYNAMIC_STORE_MISSING')
  const pathKey = existed ? realpathSync(dbPath) : join(realpathSync(dirname(dbPath)), basename(dbPath))
  if (livePaths.has(pathKey)) fail('DYNAMIC_STORE_ALREADY_OPEN')
  livePaths.add(pathKey)
  let db, ownerLock, closed = false, healthy = true
  const incarnation = `${process.pid}:${OWNER_LOCK_PREFIX}${randomUUID()}`
  const closeConnections = () => {
    try { db?.close() }
    finally { try { ownerLock?.close() } finally { livePaths.delete(pathKey) } }
  }
  const now = () => new Date().toISOString()
  const all = (table, where = '', args = []) => db.prepare(`SELECT body FROM ${table} ${where}`).all(...args).map(row => table==='dynamic_tasks'?projectTaskClosure(JSON.parse(row.body)):JSON.parse(row.body))
  const archivedTask = id => !!db.prepare('SELECT 1 FROM dynamic_archived_tasks WHERE id=?').get(id)
  const bodyRow = (table, id) => table === 'dynamic_receipts' ? readReceiptRow(db, id)
    : db.prepare(`SELECT body FROM ${table} WHERE id=?`).get(id) ?? (archiveTable(table) ? db.prepare(`SELECT body FROM ${archiveTable(table)} WHERE id=?`).get(id) : null)
  const get = (table, id, optional = false) => {
    const row = bodyRow(table, text(id, 'id'))
    if (!row && !optional) fail('DYNAMIC_NOT_FOUND', `${table}:${id}`)
    return row ? table==='dynamic_tasks'?projectTaskClosure(JSON.parse(row.body)):JSON.parse(row.body) : null
  }
  const put = (table, value) => {
    const cold = archiveTable(table), taskId = value.taskId ?? (table === 'dynamic_tasks' ? value.id : null)
    const oldCold = cold ? db.prepare(`SELECT sequence,body FROM ${cold} WHERE id=?`).get(value.id) : null
    const toCold = cold && (table === 'dynamic_tasks' ? !!oldCold : taskId && archivedTask(taskId) && canArchiveRecord(table, value))
    const body = canonical(value), target = toCold ? cold : table
    const previous = db.prepare(`SELECT body FROM ${target} WHERE id=?`).get(value.id)
    if (previous?.body === body) return
    if (toCold) {
      let sequence = oldCold?.sequence ?? db.prepare(`SELECT rowid AS sequence FROM ${table} WHERE id=?`).get(value.id)?.sequence
      if (sequence === undefined) sequence = Number(db.prepare(`INSERT INTO ${table}(id,body) VALUES (?,?)`).run(value.id, body).lastInsertRowid)
      db.prepare(`INSERT INTO ${cold}(id,sequence,body) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body`).run(value.id, sequence, body)
      db.prepare(`DELETE FROM ${table} WHERE id=?`).run(value.id)
    } else {
      db.prepare(`INSERT INTO ${table}(id,body) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body`).run(value.id, body)
      if (oldCold) db.prepare(`DELETE FROM ${cold} WHERE id=?`).run(value.id)
    }
  }
  const taskRows = (table, taskId, suffix = '') => {
    const where = "WHERE json_extract(body,'$.taskId')=?"
    if (!archivedTask(taskId)) return all(table, `${where} ${suffix || 'ORDER BY rowid'}`, [taskId])
    return db.prepare(`SELECT body,rowid AS sequence FROM ${table} ${where} UNION ALL SELECT body,sequence FROM ${archiveTable(table)} ${where} ORDER BY sequence`).all(taskId, taskId).map(row => JSON.parse(row.body))
  }
  const saveTask = task => { if(task.inspection?.pending&&!inspectionIsCurrent(task))Object.assign(task.inspection,{pending:false,resolvedAt:now(),resolution:'state-changed'});task.updatedAt = now(); put('dynamic_tasks', task); return task }
  const execs = taskId => taskRows('dynamic_executions', taskId)
  const ops = taskId => taskId ? taskRows('dynamic_operations', taskId) : all('dynamic_operations', 'ORDER BY rowid')
  const wakes = taskId => taskId ? taskRows('dynamic_wakes', taskId) : all('dynamic_wakes', 'ORDER BY rowid')
  const legacy = () => all('dynamic_legacy_blockers').filter(item => !item.resolved)
  const wake = (taskId, kind, payload, key) => {
    const id = key ?? randomUUID()
    if (get('dynamic_wakes', id, true)) return id
    put('dynamic_wakes', { id, wakeId: id, taskId, kind, payload: clone(payload), state: 'pending', leaseEpoch: null, createdAt: now() })
    return id
  }
  // Only unclaimed observations of the same native round can be superseded.
  // Keep their durable receipts; never consume a wake already owned by an Owner,
  // another member, a different input, or a different recovery lease.
  const supersedePendingProgress = (execution, replacementId, kinds) => {
    for (const item of wakes(execution.taskId)) {
      if (item.id === replacementId || item.state !== 'pending' || !kinds.includes(item.kind)
        || item.payload?.executionId !== execution.executionId
        || item.payload.inputVersion !== execution.inputVersion || item.payload.leaseEpoch !== execution.leaseEpoch) continue
      item.state = 'acked'; item.ackedAt = now(); item.supersededBy = replacementId
      put('dynamic_wakes', item)
    }
  }
  const inputScope = (task, inputVersion) => ({ kind: 'existing', taskId: task.taskId, inputVersion,
    requirementRevision: task.requirementRevision, controlRevision: task.controlRevision,
    runSequence: task.runSequence, contextRevision: task.contextRevision ?? 0, instructionIds: [], boundAt: now() })
  const bindingOf = task => ({ kind: 'task-session', taskId: task.taskId, sessionId: task.sessionId,
    contextRevision: task.claimContextRevision ?? task.contextRevision ?? 0,
    requirementRevision: task.claimRequirementRevision ?? task.requirementRevision, controlRevision: task.claimControlRevision ?? task.controlRevision,
    leaseEpoch: task.leaseEpoch, sessionBound: task.sessionBound })
  const executionBinding = execution => ({ kind: 'task-execution', taskId: execution.taskId, executionId: execution.executionId,
    requirementRevision: execution.requirementRevision, controlRevision: execution.controlRevision, inputDigest: execution.inputDigest,
    sessionId: execution.sessionId, sessionBound: execution.sessionBound, leaseEpoch: execution.leaseEpoch, inputVersion: execution.inputVersion,
    ...(execution.claudeSessionMode ? { claudeSessionMode: execution.claudeSessionMode } : {}),
    // Attribution is Host-owned ledger evidence, not a native session identity extension.
    inputHistory: execution.inputHistory.map(({ inputVersion, inputDigest, requirementRevision, controlRevision }) =>
      ({ inputVersion, inputDigest, requirementRevision, controlRevision })) })
  const matchesExecutionBinding = (execution, binding) => binding?.kind === 'task-execution' && !!execution
    && ['taskId', 'executionId', 'sessionId', 'leaseEpoch', 'requirementRevision', 'controlRevision', 'inputDigest', 'inputVersion', 'claudeSessionMode']
      .every(key => binding[key] === execution[key])
  const currentTask = (binding, { active = true, current = true, allowHumanReview = false } = {}) => {
    record(binding)
    const task = get('dynamic_tasks', binding.taskId)
    if (binding.kind !== 'task-session' || binding.sessionId !== task.sessionId || binding.leaseEpoch !== task.leaseEpoch || task.drained) fail('DYNAMIC_TASK_LEASE_STALE')
    if (current && task.recovering) fail('DYNAMIC_TASK_LEASE_STALE')
    if (current && (binding.requirementRevision !== task.requirementRevision || binding.controlRevision !== task.controlRevision
      || (binding.contextRevision ?? 0) !== (task.contextRevision ?? 0))) fail('DYNAMIC_TASK_REVISION_STALE')
    if (active && (task.archivedAt || task.control !== 'active' || task.status !== 'active')) fail('DYNAMIC_TASK_NOT_ACTIVE')
    if (!allowHumanReview && task.humanReviewLease === binding.leaseEpoch) fail('DYNAMIC_HUMAN_REVIEW_READ_ONLY')
    return task
  }
  const boundExecution = binding => {
    record(binding)
    const execution = get('dynamic_executions', binding.executionId)
    if (!matchesExecutionBinding(execution, binding)) fail('DYNAMIC_EXECUTION_LEASE_STALE')
    return execution
  }
  const executionCurrent = execution => {
    const task = get('dynamic_tasks', execution.taskId)
    return !task.archivedAt && routerLedger.dependenciesReady(task) && !execution.recovering && task.status === 'active' && task.control === 'active' && execution.requirementRevision === task.requirementRevision
      && execution.controlRevision === task.controlRevision && !execution.cancelRequested && !executionCoordinationWait(task, execution.executionId)
  }
  const blockers = taskId => ({
    executions: executionViews(execs(taskId).filter(item => !item.drained || !terminalExecutions.has(item.status))).map(taskExecutionContext),
    operations: ops(taskId).filter(item => operationBlocksRecovery(item)),
    legacy: legacy(),
  })
  const restartReopenEligible = task => {
    if (!taskIsClosed(task) || task.closeKind!=='cancelled' || task.control !== 'cancelled' || !task.drained || task.archivedAt) return false
    const executions = execs(task.taskId)
    const unresolved = ops(task.taskId).filter(operationBlocksRecovery)
    const interrupted = operation => operation.state === 'unknown' && operation.recoveryReason === 'host_restart'
              && operation.result == null && ['running','stopping'].includes(operation.job?.status) && ['pwsh','bash'].includes(operation.definition?.toolName)
              && executions.some(execution => execution.executionId === operation.executionId && execution.sessionBound
                && (execution.drained && terminalExecutions.has(execution.status) || execution.cancelRequested && execution.recovering)
                && operation.job.owner === execution.sessionId && operation.dispatchBinding?.sessionId === execution.sessionId
                && operation.dispatchBinding.taskId === task.taskId && operation.dispatchBinding.executionId === execution.executionId)
    const terminalIdentityFailure = operation => operation.state === 'unknown'
      && operation.result?.isError === true && operation.result.errorCode === 'execution_background_identity_missing'
      && ['pwsh','bash'].includes(operation.definition?.toolName) && operation.result.toolName === operation.definition.toolName
      && typeof operation.result.callId === 'string' && !!operation.result.callId
      && typeof operation.result.resultDigest === 'string' && !!operation.result.resultDigest
      && executions.some(execution => execution.executionId === operation.executionId && execution.sessionBound
        && execution.drained && terminalExecutions.has(execution.status)
        && operation.dispatchBinding?.taskId === task.taskId && operation.dispatchBinding.executionId === execution.executionId
        && operation.dispatchBinding.sessionId === execution.sessionId)
    const terminalJobObservation = operation => operation.state === 'unknown'
      && ['pwsh','bash'].includes(operation.definition?.toolName)
      && ['completed','failed','killed'].includes(operation.job?.status) && Number.isFinite(operation.job.finishedAt)
      // Cancellation can persist operation.job before collection throws without returning a result receipt.
      && (operation.result?.jobReceipt == null || operation.result.jobReceipt.jobId === operation.job.jobId)
      && executions.some(execution => execution.executionId === operation.executionId && execution.sessionBound
        && execution.drained && terminalExecutions.has(execution.status) && operation.job.owner === execution.sessionId
        && operation.dispatchBinding?.taskId === task.taskId && operation.dispatchBinding.executionId === execution.executionId
        && operation.dispatchBinding.sessionId === execution.sessionId)
    // Explicit reopen never resumes an old execution. Outstanding observations
    // keep the existing bound-readback-only gate until the operator audits them.
    const maintenanceObservation = operation => operation.state === 'unknown' && executions.some(execution =>
      execution.executionId === operation.executionId && execution.drained && terminalExecutions.has(execution.status)
      && execution.recoveryDrainAudit?.kind === 'native-maintenance-drain'
      && operation.dispatchBinding?.taskId === task.taskId && operation.dispatchBinding.executionId === execution.executionId
      && operation.dispatchBinding.sessionId === execution.sessionId)
    return unresolved.every(operation => interrupted(operation) || terminalIdentityFailure(operation) || terminalJobObservation(operation) || maintenanceObservation(operation))
      && executions.every(execution => execution.drained && terminalExecutions.has(execution.status)
        || execution.cancelRequested && execution.recovering
          && unresolved.some(operation => operation.executionId === execution.executionId && interrupted(operation)))
  }
  const restartRecoveryPending = task => (task.restartRecoveryOperations ?? []).filter(id => { const operation = get('dynamic_operations', id, true); return operation && operationBlocksRecovery(operation) })
  const assertRestartRecoveryDispatch = (task, a) => {
    const pending = restartRecoveryPending(task)
    if (pending.length && !(a.definition?.recoveryReadOnly === true && a.definition.executionBackend !== 'claude-code' && pending.includes(a.input?.readbackOperationId))) fail('DYNAMIC_RESTART_RECOVERY_READ_ONLY')
  }
  const assertNoLegacy = taskId => { if (legacy().length) fail('DYNAMIC_LEGACY_EFFECT_UNRESOLVED') }
  const assertClear = taskId => { const value = blockers(taskId); if (Object.values(value).some(items => items.length)) fail('DYNAMIC_TASK_NOT_QUIESCENT', canonical(value)) }
  const assertScope = binding => {
    if (binding?.kind === 'task-session') return currentTask(binding)
    const execution = boundExecution(binding)
    if (execution.drained || execution.status !== 'running' || !executionCurrent(execution)) fail('DYNAMIC_EXECUTION_NOT_CURRENT')
    return get('dynamic_tasks', execution.taskId)
  }
  const release = holder => db.prepare('DELETE FROM dynamic_resource_locks WHERE holder=?').run(holder)
  const resourceKeys = value => resourceCatalog.keys(value)
  // 升级前请求摘要不含phase。按原字段和原键验证其既有收据，绝不补写历史摘要或重新执行。
  const resourceRequestMatches = (storedDigest, payload, previous) => {
    if (storedDigest === digest(payload)) return true
    if (previous.resourcePhase !== undefined || payload.resourcePhase !== resourceCatalog.executionPhase(previous)
      || digest(payload.resourceKeys) !== digest(resourceKeys(previous.resourceKeys))) return false
    const { resourcePhase: _phase, ...original } = payload
    return storedDigest === digest({ ...original, resourceKeys: previous.resourceKeys ?? [] })
  }
  const executionHolder = execution => `execution:${execution.executionId}`
  const assertOperationResources = (execution, keys) => {
    const declared = resourceKeys(execution?.resourceKeys)
    if (execution) resourceCatalog.phase(resourceCatalog.executionPhase(execution), keys)
    if (keys.some(key => !declared.includes(key) && (declared.length || resourceCatalog.publication(key)))) fail('DYNAMIC_RESOURCE_SCOPE_EXPANSION')
  }
  const heldKeys = holder => resourceKeys(db.prepare('SELECT resource_key FROM dynamic_resource_locks WHERE holder=? ORDER BY resource_key').all(holder).map(row => row.resource_key))
  const resourceOwners = () => {
    const owners = new Map()
    for (const { resource_key, holder } of db.prepare('SELECT resource_key,holder FROM dynamic_resource_locks').all()) {
      const [key] = resourceKeys([resource_key])
      if (!owners.has(key)) owners.set(key, new Set())
      owners.get(key).add(holder)
    }
    return owners
  }
  // 会话终态不证明外部效果排空；后台作业和 unknown 必须沿原操作对账。
  const releaseExecution = executionId => {
    if (!executionId) return
    const execution = get('dynamic_executions', executionId, true)
    if (!execution?.resourceLease || !execution.drained || ops(execution.taskId).some(operation => operation.executionId === executionId && operationBlocksRecovery(operation))) return
    release(executionHolder(execution))
    execution.resourceLease = null
    put('dynamic_executions', execution)
  }
  const releaseOperation = operation => { release(operation.operationId); releaseExecution(operation.executionId) }
  // 每次读取一份实时锁快照，在内存投影全部执行；不跨请求缓存，也不逐执行/资源查库。
  const executionViews = executions => {
    const owners = resourceOwners()
    return executions.map(execution => {
      if (!execution) return execution
      const keys = resourceKeys(execution.resourceKeys), holder = executionHolder(execution)
      const held = keys.filter(key => owners.get(key)?.has(holder)).length
      const blocking = keys.flatMap(resourceKey => [...(owners.get(resourceKey) ?? [])]
        .filter(owner => owner !== holder).map(owner => ({ resourceKey, holder: owner })))
      const state = !keys.length ? 'none' : held === keys.length && !blocking.length ? 'held'
        : blocking.length && (held || !terminalExecutions.has(execution.status)) ? 'waiting'
          : terminalExecutions.has(execution.status) ? 'released' : 'available'
      return { ...execution, resourcePhase: resourceCatalog.executionPhase(execution), resources: { state, keys, holder: held ? holder : null, blocking } }
    })
  }
  const lock = (keys, holder) => {
    const owners = resourceOwners()
    for (const resourceKey of resourceKeys(keys)) {
      if ([...(owners.get(resourceKey) ?? [])].some(prior => prior !== holder)) fail('DYNAMIC_RESOURCE_BUSY', resourceKey)
    }
    for (const resourceKey of resourceKeys(keys)) db.prepare('INSERT OR IGNORE INTO dynamic_resource_locks(resource_key,holder) VALUES (?,?)').run(resourceKey, holder)
  }
  const transaction = fn => {
    if (closed || !healthy) fail('DYNAMIC_STORE_CLOSED')
    db.exec('BEGIN IMMEDIATE')
    let committing = false
    try {
      const owner = db.prepare('SELECT value FROM dynamic_meta WHERE key=\'owner\'').get()?.value
      if (owner !== incarnation) fail('DYNAMIC_STORE_FENCED')
      const value = fn(); committing = true; db.exec('COMMIT'); return value
    } catch (error) {
      if (committing) healthy = false
      if (db.isTransaction) db.exec('ROLLBACK')
      if (committing) throw Object.assign(new Error('DYNAMIC_COMMIT_ACK_UNKNOWN'), { code: 'DYNAMIC_COMMIT_ACK_UNKNOWN', cause: error })
      throw error
    }
  }
  try {
    // 独立连接持有 OS 排他锁，进程退出即释放，业务 WAL 读者不受影响。
    try {
      ownerLock = new DatabaseSync(pathKey + '.owner.sqlite')
      ownerLock.exec('PRAGMA busy_timeout=0; PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE;')
    } catch (error) {
      if (error.errcode === 5 || error.errcode === 6) fail('DYNAMIC_STORE_ALREADY_OPEN')
      throw error
    }
    const fresh = !existed && !marker
    if (fresh) { marker = { version: 1, instanceId, phase: 'initializing', initToken: randomUUID(), ingressEpoch: configuredIngressEpoch }; durableMarker(markerPath, marker, true) }
    db = new DatabaseSync(dbPath)
    db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;')
    const version = db.prepare('PRAGMA user_version').get().user_version
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()
    if (version === 0 && !tables.length && initialize && fresh) {
      db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; BEGIN IMMEDIATE;
        PRAGMA application_id=${APPLICATION}; PRAGMA user_version=${VERSION};
        CREATE TABLE dynamic_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
        ${['tasks','executions','operations','wakes','notifications','legacy_blockers','sources','groups'].map(name => `CREATE TABLE dynamic_${name}(id TEXT PRIMARY KEY,body TEXT NOT NULL CHECK(json_valid(body)));`).join('\n')}
        CREATE TABLE dynamic_receipts(id TEXT PRIMARY KEY,digest TEXT NOT NULL,body TEXT NOT NULL CHECK(json_valid(body)));
        CREATE TABLE dynamic_resource_locks(resource_key TEXT PRIMARY KEY,holder TEXT NOT NULL);
        ${coordinationSchema}
        ${scheduleSchema}
        ${routerSchema}
        CREATE UNIQUE INDEX dynamic_execution_key ON dynamic_executions(json_extract(body,'$.taskId'),json_extract(body,'$.key'));
        CREATE UNIQUE INDEX dynamic_operation_key ON dynamic_operations(json_extract(body,'$.taskId'),json_extract(body,'$.key'));
        CREATE UNIQUE INDEX dynamic_notification_revision ON dynamic_notifications(json_extract(body,'$.taskId'),json_extract(body,'$.requirementRevision')) WHERE json_extract(body,'$.kind')='completion';
        `)
      db.prepare('INSERT INTO dynamic_meta(key,value) VALUES (?,?)').run('router_schema', routerSchemaVersion)
      db.prepare('INSERT INTO dynamic_meta(key,value) VALUES (?,?)').run('instanceId', instanceId)
      db.prepare('INSERT INTO dynamic_meta(key,value) VALUES (?,?)').run('initToken', marker.initToken)
      if (configuredIngressEpoch) db.prepare('INSERT INTO dynamic_meta(key,value) VALUES (?,?)').run('ingressEpoch', configuredIngressEpoch)
      db.exec('COMMIT')
    } else if ([1,2,3].includes(version)) fail('ROUTER_SCHEMA_UPGRADE_REQUIRED')
    else if (!([VERSION].includes(version) || version === 3 && tables.some(row => row.name === 'dynamic_meta') && db.prepare("SELECT value FROM dynamic_meta WHERE key='taskArchiveSchema'").get()?.value === '1') || db.prepare('PRAGMA application_id').get().application_id !== APPLICATION) fail('DYNAMIC_SCHEMA_INVALID')
    if (version === 1 && !migrate) fail('DYNAMIC_MIGRATION_REQUIRED', 'Offline v1 to v2 migration requires explicit migrate=true after draining writers.')
    if(db.prepare("SELECT value FROM dynamic_meta WHERE key='router_schema'").get()?.value !== routerSchemaVersion) fail('ROUTER_SCHEMA_UPGRADE_REQUIRED')
    const initToken = db.prepare("SELECT value FROM dynamic_meta WHERE key='initToken'").get()?.value
    if (marker && initToken !== marker.initToken) fail('DYNAMIC_INITIALIZATION_MARKER_MISMATCH')
    const requiredTables = ['meta','tasks','executions','operations','wakes','notifications','legacy_blockers','sources','groups','receipts','resource_locks',...routerTables].map(name => `dynamic_${name}`)
    if (requiredTables.some(table => !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table))) fail('DYNAMIC_SCHEMA_INVALID')
    // Fail closed on an unexpected schema or a different installation's file.
    if (db.prepare('SELECT value FROM dynamic_meta WHERE key=\'instanceId\'').get()?.value !== instanceId) fail('DYNAMIC_INSTANCE_MISMATCH')
    boundIngressEpoch = db.prepare("SELECT value FROM dynamic_meta WHERE key='ingressEpoch'").get()?.value ?? null
    if (boundIngressEpoch !== null && ingressTimestamp(boundIngressEpoch, false) !== boundIngressEpoch) fail('DYNAMIC_INGRESS_EPOCH_INVALID', 'The persisted ingress epoch is invalid.')
    // Check before owner recovery, legacy inspection, or any task / operation mutation.
    // An initialize flag must never retrofit an epoch onto an old ledger.
    if (configuredIngressEpoch && !boundIngressEpoch) fail('DYNAMIC_INGRESS_EPOCH_UNBOUND', 'This ledger was initialized without an ingress epoch; use a new database path for clean ingress.')
    if (boundIngressEpoch !== configuredIngressEpoch) fail('DYNAMIC_INGRESS_EPOCH_MISMATCH', 'The configured ingress epoch must match the epoch bound to this ledger.')
    if ((marker?.ingressEpoch ?? null) !== boundIngressEpoch) fail('DYNAMIC_INGRESS_EPOCH_MARKER_MISMATCH', 'The database and its initialization marker must bind the same ingress epoch.')
    // Whole-ledger integrity auditing is explicit maintenance, never a normal startup prerequisite.
    const recoveryStarted = performance.now()
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; BEGIN IMMEDIATE;')
    try {
      const previous = db.prepare('SELECT value FROM dynamic_meta WHERE key=\'owner\'').get()?.value
      // 已取得 OS 锁即可接管新版残留 owner；旧版无锁记录仍按 PID 失败关闭。
      if (previous && !previous.split(':')[1]?.startsWith(OWNER_LOCK_PREFIX)) {
        const pid = Number(previous.split(':')[0])
        let alive = true
        try { process.kill(pid, 0) } catch (error) { if (error.code === 'ESRCH') alive = false; else throw error }
        if (alive) fail('DYNAMIC_STORE_ALREADY_OPEN')
      }
      if (version === 1) {
        // Identity and ingress bindings have already been validated; an active old
        // writer is rejected above. DDL and capability bump roll back together.
        if (all('dynamic_tasks').some(task => !task.drained) || all('dynamic_groups').some(group => !group.drained) || all('dynamic_executions').some(execution => !execution.drained)
          || ops().some(operation => operationBlocksRecovery(operation))
          || all('dynamic_notifications').some(notification => ['starting','unknown'].includes(notification.state))) fail('DYNAMIC_MIGRATION_NOT_QUIESCENT')
        if (migrationExpectedDigest !== undefined && migrationStateDigest(db) !== migrationExpectedDigest) fail('DYNAMIC_MIGRATION_STATE_CHANGED')
        db.exec(coordinationSchema)
        db.exec(scheduleSchema)
        db.exec(`PRAGMA user_version=${VERSION}`)
      }
      for (const table of ['coordination','coordination_sources','coordination_members','coordination_schedules','coordination_occurrences','coordination_slots','coordination_jobs','task_events','coordination_consumers']) {
        if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(`dynamic_${table}`)) fail('DYNAMIC_SCHEMA_INVALID')
      }
      db.prepare('INSERT INTO dynamic_meta(key,value) VALUES (\'owner\',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(incarnation)
      const savedCatalog = db.prepare("SELECT value FROM dynamic_meta WHERE key='executionResourceCatalog'").get()?.value
      resourceCatalog = createExecutionResourceCatalog(configuredResourceCatalog, savedCatalog ? JSON.parse(savedCatalog) : null)
      if (resourceCatalog.snapshot) db.prepare("INSERT INTO dynamic_meta(key,value) VALUES ('executionResourceCatalog',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(canonical(resourceCatalog.snapshot))
      // 决策沿原命令收据追加保存；索引只服务按任务分页，不把历史数组塞进每轮任务快照。
      db.exec(`CREATE INDEX IF NOT EXISTS dynamic_receipt_decision_task
        ON dynamic_receipts(json_extract(body,'$.taskDecision.taskId')) WHERE json_type(body,'$.taskDecision')='object'`)
      db.exec(`CREATE INDEX IF NOT EXISTS dynamic_pending_source_sender
        ON dynamic_sources(json_extract(body,'$.groupId'),json_extract(body,'$.actorId'))
        WHERE coalesce(json_extract(body,'$.routed'),0)=0 AND json_type(body,'$.processingCompleted') IS NULL`)
      db.exec(`CREATE INDEX IF NOT EXISTS dynamic_daily_knowledge_time
        ON dynamic_sources(json_extract(body,'$.timestamp'))
        WHERE json_extract(body,'$.channel') IN ('im','chat-room')`)
      db.exec(`CREATE TABLE IF NOT EXISTS dynamic_channel_ingress(
        sequence INTEGER PRIMARY KEY, scope TEXT NOT NULL, event_key TEXT NOT NULL,
        native_id TEXT NOT NULL, occurred_at TEXT NOT NULL, body TEXT NOT NULL CHECK(json_valid(body)),
        state TEXT NOT NULL DEFAULT 'received' CHECK(state IN ('received','deferred','settled')), UNIQUE(scope,event_key));
        CREATE INDEX IF NOT EXISTS dynamic_channel_ingress_pending ON dynamic_channel_ingress(scope,sequence) WHERE state='received';
        CREATE INDEX IF NOT EXISTS dynamic_channel_ingress_native ON dynamic_channel_ingress(scope,native_id)`)
      db.exec(sourceHistorySchema+routerWorkSchema+routerOutcomeInspectionIndex+routerPendingQueueIndex) // 安装身份和 owner 校验后才维护派生索引。
      // Recovery never authorizes a second send. Tool/process state must first be drained or reconciled.
      installTaskArchive(db, { indexes: !existed || paginationMigrate || migrate })
      installTopicFacts(db)
      retireIndependentCoordination(db, now())
      const startupOperations = ops(), startupExecutions = all('dynamic_executions')
      for (const operation of startupOperations) if (operation.state === 'starting') { operation.state = 'unknown'; operation.recoveryReason = 'host_restart'; put('dynamic_operations', operation) }
      const blockingExecutions = new Set(startupOperations.filter(operationBlocksRecovery).map(operation => JSON.stringify([operation.taskId, operation.executionId])))
      for (const notification of all('dynamic_notifications')) if (notification.state === 'starting') { notification.state = 'unknown'; put('dynamic_notifications', notification) }
      for (const execution of startupExecutions) if (!execution.drained) {
        execution.recovering = true
        const segment = execution.timeline?.segments.at(-1)
        if (segment?.state === 'running') { segment.state = 'unknown'; execution.timeline.complete = false }
        if (execution.runTiming?.startedAt) { execution.runTiming.recorded = false; execution.runTiming.startedAt = null }
        put('dynamic_executions', execution)
      }
      // Records written before instruction attribution existed remain an explicit
      // existing input; neither restart nor a later arrangement grants coverage.
      for (const execution of startupExecutions) if (!execution.instructionScope) {
        execution.instructionScope = { kind: 'existing', taskId: execution.taskId, inputVersion: execution.inputVersion,
          requirementRevision: execution.requirementRevision, controlRevision: execution.controlRevision,
          runSequence: get('dynamic_tasks', execution.taskId).runSequence, contextRevision: null, instructionIds: [], boundAt: now() }
        put('dynamic_executions', execution)
      }
      for (const task of all('dynamic_tasks')) if (!task.drained) { task.recovering = true; saveTask(task) }
      for (const group of all('dynamic_groups')) if (!group.drained) { group.recovering = true; put('dynamic_groups', group) }
      // 旧版活动执行未取得资源锁，不能在升级恢复时伪造此前已串行的保证。
      for (const execution of startupExecutions) {
        const keys = resourceKeys(execution.resourceKeys), held = heldKeys(executionHolder(execution))
        if (execution.resourceLease) {
          if (digest(held) !== digest(keys)) fail('DYNAMIC_RESOURCE_INVARIANT')
        } else if (held.length || keys.length && (!execution.drained || blockingExecutions.has(JSON.stringify([execution.taskId, execution.executionId])))) {
          fail('DYNAMIC_EXECUTION_RESOURCE_UNGUARDED')
        }
      }
      for (const operation of startupOperations) if (['starting','unknown'].includes(operation.state) && operationBlocksRecovery(operation)) {
        const held = heldKeys(operation.resourceHolder ?? operation.operationId)
        const keys = resourceKeys(operation.resourceKeys)
        if (operation.resourceHolder ? keys.some(key => !held.includes(key)) : digest(held) !== digest(keys)) fail('DYNAMIC_RESOURCE_INVARIANT')
      }
      installObserverPagination(db, { migrate: !existed || paginationMigrate })
      installObserverArchivePagination(db)
      db.exec('COMMIT')
      if (!marker) { marker = { version: 1, instanceId, phase: 'initialized', initToken: initToken ?? randomUUID(), ingressEpoch: boundIngressEpoch };
        if (!initToken) db.prepare("INSERT INTO dynamic_meta(key,value) VALUES ('initToken',?)").run(marker.initToken)
        durableMarker(markerPath, marker, true)
      } else if (marker.phase !== 'initialized') { marker.phase = 'initialized'; durableMarker(markerPath, marker) }
      startup.record('task-store.recovery', recoveryStarted, 'ok', { operations: startupOperations.length, executions: startupExecutions.length })
    } catch (error) { startup.record('task-store.recovery', recoveryStarted, 'failed'); if (db.isTransaction) db.exec('ROLLBACK'); throw error }
  } catch (error) {
    try { if (db?.isTransaction) db.exec('ROLLBACK'); db?.prepare("DELETE FROM dynamic_meta WHERE key='owner' AND value=?").run(incarnation) } catch {}
    closeConnections(); throw error
  }

  const taskVersion = task => ({ requirementRevision: task.requirementRevision, contextRevision: task.contextRevision ?? 0, controlRevision: task.controlRevision, runSequence: task.runSequence })
  const taskEvents = (after = 0, limit = 100) => {
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) fail('DYNAMIC_ARGUMENT_INVALID')
    const rows = db.prepare('SELECT sequence,body FROM dynamic_task_events WHERE sequence>? UNION ALL SELECT sequence,body FROM dynamic_archived_task_events WHERE sequence>? ORDER BY sequence LIMIT ?').all(after, after, limit + 1)
    const events = rows.slice(0, limit).map(row => ({ ...JSON.parse(row.body), sequence: row.sequence }))
    return { events, nextCursor: events.at(-1)?.sequence ?? after, hasMore: rows.length > limit }
  }
  const topicFacts = topicFactLedger({ db, get: (table, id) => get(table, id, true), put })
  const routerLedger = createRouterLedger({db,get,put,all,reduce,wake,saveTask,blockers,taskHumanWait,digest,verifyDependencyArtifact,taskWebInputHistory,taskWebReopenSources})
  function annotateAttachmentSize(notification,max,mixed){
    notification.attachmentOriginalPayloadDigest=notification.payloadDigest
    notification.payload.text=attachmentSizeNotice(notification.payload.text,max,mixed)
    const {taskId,requirementRevision,kind,payload}=notification
    notification.payloadDigest=digest({taskId,requirementRevision,kind,payload})
    notification.attachmentSizeNotice=max
  }
  function reportedDeliveryFiles(task,conversationId,requirementRevision) {
    if(!conversationId||routerLedger.taskScope(task)!==conversationId||!canUseReportedWorkFiles(task,requirementRevision))return []
    const paths=task.completion.result?.artifacts
    const current=new Set(Array.isArray(paths)?paths.filter(isReportedWorkPath):[])
    // Earlier completion events prove the path, not the editable file's bytes.
    const history=db.prepare(`SELECT a.value AS path,max(json_extract(e.body,'$.requirementRevision')) AS requirementRevision
      FROM dynamic_task_events e JOIN json_each(e.body,'$.result.artifacts') a
      WHERE json_extract(e.body,'$.taskId')=? AND json_extract(e.body,'$.kind')='task.completed'
        AND json_type(e.body,'$.result.artifacts')='array' AND a.type='text'
        AND json_type(e.body,'$.requirementRevision')='integer'
        AND json_extract(e.body,'$.requirementRevision') BETWEEN 1 AND ?
      GROUP BY a.value ORDER BY requirementRevision DESC,a.value`).all(task.taskId,requirementRevision-1)
    return [...Array.from(current,path=>({path,requirementRevision})),...history.filter(row=>!current.has(row.path)&&isReportedWorkPath(row.path))]
  }
  function assertTaskDelivery(notification,{allowArchived=true}={}) {
    const p=record(notification.payload),selection=record(p.taskDelivery),task=get('dynamic_tasks',notification.taskId)
    if(notification.kind!=='status'||selection.taskId!==task.taskId||digest(p.taskIds??[])!==digest([task.taskId]))fail('DYNAMIC_TASK_DELIVERY_INVALID')
    if(task.status!=='completed'||task.control!=='active'||task.requirementRevision!==notification.requirementRevision
      ||selection.requirementRevision!==task.requirementRevision||task.completion?.requirementRevision!==task.requirementRevision
      ||task.archiveRestore?.reviewRequired||notification.archiveRestoreHold)fail('DYNAMIC_TASK_DELIVERY_STALE')
    if(task.archivedAt&&!allowArchived)fail('DYNAMIC_TASK_DELIVERY_ARCHIVED')
    const source=get('dynamic_sources',text(p.sourceId,'sourceId')),ref=record(p.sourceRef)
    const reported=selection.reportedFiles===undefined?undefined:array(selection.reportedFiles)
    const audience=notificationAudience(p),conversationId=routerLedger.taskScope(task)
    // A retained private receipt still has to match its original transport peer.
    if(p.privateFileRecipientActorId!==undefined&&(reported===undefined||audience.atAll
      ||audience.recipientActorIds?.length!==1||audience.recipientActorIds[0]!==p.privateFileRecipientActorId
      ||privateFileRecipient?.(source)!==p.privateFileRecipientActorId))fail('DYNAMIC_TASK_DELIVERY_SOURCE_INVALID')
    if(source.groupId!==conversationId||p.conversationId!==conversationId
      ||p.sourceVersion!==source.version||digest(ref)!==digest({messageId:source.messageId,messageVersion:source.version,actorId:source.actorId})
      ||source.retracted||source.authorizationRevoked||source.triageHold||source.archiveRestoreHold
      ||all('dynamic_sources',"WHERE json_extract(body,'$.groupId')=? AND json_extract(body,'$.messageId')=?",[source.groupId,source.messageId]).some(row=>row.version>source.version))fail('DYNAMIC_TASK_DELIVERY_SOURCE_INVALID')
    const parent=p.artifact===undefined?notification:get('dynamic_notifications',text(p.deliveryId,'deliveryId'))
    const frozen=reported===undefined?task.completion?.result?.artifactFiles??[]:array(parent.payload.artifactFiles)
    const reportedPaths=reported===undefined?null:new Set(reportedDeliveryFiles(task,conversationId,selection.requirementRevision).map(file=>file.path))
    if(reported!==undefined&&(selection.artifactIds!==undefined||p.completionBinding||reported.length!==frozen.length
      ||new Set(reported.map(entry=>entry.path)).size!==reported.length
      ||reported.some((entry,i)=>!reportedPaths.has(entry.path)
        ||frozen[i]?.artifact?.producer?.outputRef!=='reported:'+entry.path||frozen[i].caption!==entry.caption)))fail('DYNAMIC_TASK_DELIVERY_INVALID')
    const ids=reported===undefined?array(selection.artifactIds):frozen.map(file=>file.artifact?.artifactId)
    if(!ids.length||new Set(ids).size!==ids.length||ids.some(id=>typeof id!=='string'||!id))fail('DYNAMIC_TASK_DELIVERY_INVALID')
    const selected=ids.map(id=>{
      const matches=frozen.filter(file=>file.artifact?.artifactId===id)
      if(matches.length!==1||matches[0].artifact.taskId!==task.taskId||matches[0].artifact.requirementRevision!==task.requirementRevision
        ||typeof matches[0].caption!=='string'||!matches[0].caption.trim())fail('DYNAMIC_TASK_DELIVERY_INVALID')
      return matches[0]
    })
    if(p.artifact!==undefined) {
      const parentPayload=parent.payload
      const index=selected.findIndex(file=>file.artifact.artifactId===p.artifact.artifactId),file=selected[index]
      if(!file)fail('DYNAMIC_TASK_DELIVERY_INVALID')
      const expectedAfter=index===0?parent.id:parent.id+':file:'+selected[index-1].artifact.artifactId
      const audience=notificationAudience(p),parentAudience=notificationAudience(parentPayload)
      if(parent.kind!=='status'||parent.taskId!==task.taskId||parent.requirementRevision!==task.requirementRevision
        ||parentPayload.artifact!==undefined||digest(parentPayload.taskDelivery??null)!==digest(selection)
        ||digest(parentPayload.artifactFiles??[])!==digest(selected)||parentPayload.sourceId!==source.sourceId
        ||parentPayload.sourceVersion!==source.version||digest(parentPayload.sourceRef??null)!==digest(ref)
        ||parentPayload.privateFileRecipientActorId!==p.privateFileRecipientActorId
        ||digest(audience.recipientActorIds??null)!==digest(parentAudience.recipientActorIds??null)||audience.atAll!==parentAudience.atAll
        ||digest(p.artifact)!==digest(file.artifact)||p.artifactFiles!==undefined||p.text!==file.artifact.fileName+'：'+file.caption
        ||notification.id!==parent.id+':file:'+file.artifact.artifactId||p.afterNotificationId!==expectedAfter)fail('DYNAMIC_TASK_DELIVERY_INVALID')
    } else if(p.deliveryId!==notification.id||p.afterNotificationId!==undefined||digest(p.artifactFiles??[])!==digest(selected))fail('DYNAMIC_TASK_DELIVERY_INVALID')
  }
  function verifyWebTaskInput(task,a){
    if(!a.webTaskInput)return
    const ref=a.webTaskInput,source=get('dynamic_sources',ref.sourceId)
    if(!webActorId||ref.actorId!==webActorId||source.actorId!==webActorId||source.channel!=='web'
      ||source.requestIdentity?.kind!=='task-input'||source.requestIdentity?.action?.taskId!==task.taskId
      ||source.groupId!==(task.groupId??'task:'+task.taskId)||a.currentInput?.sourceId!==source.sourceId
      ||a.currentInput?.text!==source.text||a.currentInput?.messageVersion!==source.version)fail('TASK_SESSION_WEB_ACTOR_REQUIRED')
    if(ref.sessionId!==task.sessionId)fail('TASK_INPUT_SESSION_STALE')
    if(task.archivedAt||task.archiveRestore?.reviewRequired||task.control!=='active'||!['active','completed'].includes(task.status)||taskHumanWait(task))fail('TASK_INPUT_UNAVAILABLE')
  }
  // Read only proof IDs. A source record by itself can precede a rejected task
  // action; require the exact operation, task/session, source and operator.
  function taskWebInputHistory({taskId,sessionId}) {
    const task=get('dynamic_tasks',taskId,true)
    if(!webActorId||!task||task.sessionId!==sessionId)return []
    const groupId=task.groupId??'task:'+taskId
    return (task.supplements??[]).flatMap(row=>{
      const ref=row.webTaskInput
      if(typeof ref?.sourceId!=='string')return []
      const source=get('dynamic_sources',ref.sourceId,true),identity=source?.requestIdentity
      const requestId=identity?.request?.requestId,action=identity?.action,proof=action?.webTaskInput
      if(typeof requestId!=='string'||!/^[A-Za-z0-9][A-Za-z0-9:_-]{0,199}$/.test(requestId)
        ||identity.kind!=='task-input'||identity.request.sessionId!==sessionId||action?.taskId!==taskId
        ||!['task.supplement','task.reopen'].includes(action.kind)||proof?.sessionId!==sessionId
        ||proof.actorId!==webActorId||proof.sourceId!==ref.sourceId||source.channel!=='web'||source.actorId!==webActorId
        ||source.groupId!==groupId||source.version!==ref.messageVersion||source.text!==row.text
        ||source.authorizationRevoked||source.archiveRestoreHold||source.retracted)return []
      const inputId='router-operation:'+digest([groupId,'task-input:'+digest([taskId,requestId])])
      if(ref.sourceId!=='web-task-input:'+digest([webActorId,taskId,requestId])||row.id!==inputId||!readReceiptRow(db,inputId))return []
      return [{inputId,sourceId:ref.sourceId,messageVersion:ref.messageVersion,requestId,
        requirementRevision:row.requirementRevision,contextRevision:row.contextRevision,controlRevision:ref.controlRevision}]
    })
  }
  function taskWebReopenSources({taskId,sessionId}) {
    const task=get('dynamic_tasks',taskId,true)
    if(!webActorId||!task||task.sessionId!==sessionId)return []
    const groupId=task.groupId??'task:'+taskId
    const verified=[]
    for(const id of task.sourceRefs??[]){
      const source=get('dynamic_sources',id,true),identity=source?.requestIdentity
      const requestId=identity?.request?.requestId
      if(identity?.kind!=='task-reopen'||identity.action?.kind!=='task.reopen'||identity.action.taskId!==taskId
        ||typeof requestId!=='string'||!/^[A-Za-z0-9][A-Za-z0-9:_-]{0,199}$/.test(requestId)
        ||source.channel!=='web'||source.actorId!==webActorId||source.groupId!==groupId
        ||source.sourceId!=='web:'+digest([webActorId,groupId,requestId])||source.messageId!=='web:'+requestId
        ||source.authorizationRevoked||source.archiveRestoreHold||source.retracted)continue
      const operationId='router-operation:'+digest([groupId,requestId])
      const result=JSON.parse(readReceiptRow(db,operationId)?.body??'null')?.result?.task
      if(result?.taskId===taskId&&result.sessionId===sessionId&&result.currentInput?.id===operationId
        &&result.currentInput.sourceId===id&&result.currentInput.messageVersion===source.version&&result.sourceRefs?.includes(id))verified.push(id)
    }
    return verified
  }
  function reduce(kind, a, commandId, {routerScheduling=false}={}) {
    const routerResult = routerLedger.command(kind,a,commandId)
    if(routerResult !== undefined)return routerResult
    const heldTaskId=a.taskId??a.binding?.taskId
    if(heldTaskId&&kind.startsWith('task.')&&!kind.startsWith('task.effect-reconciliation.')&&kind!=='task.drained'&&kind!=='task.sessionFailed'
      &&get('dynamic_tasks',heldTaskId,true)?.effectReconciliations?.some(row=>row.state==='prepared'))fail('TASK_EFFECT_RECONCILIATION_PENDING')
    if(kind==='observer.timing.record'){
      const task=get('dynamic_tasks',a.taskId),estimates=array(a.estimates)
      const windows=new Map(missingInterruptedTimings(task,readTaskTimingRows(db,[task.taskId])).map(window=>[window.leaseEpoch,window]))
      if(a.sessionId!==task.sessionId||!estimates.length||new Set(estimates.map(row=>row.leaseEpoch)).size!==estimates.length)fail('TASK_TIMING_EVIDENCE_INVALID')
      const interruptedTimings=estimates.map(({leaseEpoch,at,entryId})=>{
        const window=windows.get(leaseEpoch),date=typeof at==='string'?Date.parse(at):NaN
        if(!window||!Number.isFinite(date)||date<window.start||date>window.end||typeof entryId!=='string'||!entryId||entryId.length>128)fail('TASK_TIMING_EVIDENCE_INVALID')
        return {leaseEpoch,at,entryId}
      })
      return changed({binding:{taskId:task.taskId,sessionId:task.sessionId},interruptedTimings})
    }
    if (kind.startsWith('topic.fact.')) {
      const result = topicFacts.reduce(kind, a)
      if (result !== undefined) return changed(result)
    }
    const stamp = now()
    if (kind.startsWith('coordination.') || kind.startsWith('task.coordination.')) fail('INDEPENDENT_COORDINATION_RETIRED')
    if(kind==='task.archive.reviewed'){
      const task=get('dynamic_tasks',a.taskId);if(!task.archiveRestore?.reviewRequired||!task.drained)fail('TASK_ARCHIVE_REVIEW_NOT_REQUIRED')
      if(!webActorId||a.actorId!==webActorId||!['effects','scope','dependencies'].every(key=>a.checks?.[key]===true))fail('TASK_ARCHIVE_OPERATOR_REVIEW_REQUIRED')
      task.archiveRestore={...task.archiveRestore,reviewRequired:false,reviewedBy:a.actorId,reviewedAt:stamp,reviewNote:text(a.note,'note')};saveTask(task);return changed({task})
    }
    if (kind === 'task.create') {
      if (a.coordinationHold) fail('INDEPENDENT_COORDINATION_RETIRED')
      const taskId = text(a.taskId, 'taskId')
      if (get('dynamic_tasks', taskId, true)) fail('DYNAMIC_TASK_EXISTS')
      const task = { id: taskId, taskId, sessionId: `task-session-${randomUUID()}`, groupId: a.groupId ?? null, conversationId:a.conversationId ?? a.groupId ?? null,
        sourceRefs: a.sourceRefs ?? [], topicRefs: a.topicRefs ?? [], appliedOperations: a.operationId ? [a.operationId] : [], runSequence: 1, ownerActorId: a.ownerActorId ?? null, title: a.title ?? a.objective ?? a.request ?? taskId,
        objective: a.objective ?? a.request ?? '', request: a.request ?? a.objective ?? '', requirements: a.requirements ?? [], metadata: a.metadata ?? {},
        requirementRevision: 1, controlRevision: 1, status: 'active', control: 'active', leaseEpoch: 0, sessionBound: false, drained: true,
        humanRequests: [], createdAt: stamp, updatedAt: stamp }
      text(task.request, 'request'); array(task.sourceRefs); array(task.requirements)
      task.replyBindings = topicFacts.bindings(task, a.replyBindings)
      if(process.platform==='win32')task.workspaceInitialization={state:'pending',creationCommandId:commandId,sessionId:task.sessionId}
      saveTask(task); wake(taskId, 'task.created', { sourceRefs: task.sourceRefs }, `wake:${commandId}`)
      return changed({ task })
    }
    // 只由 Host 在创建事务提交后调用；模型字段、重放收据与恢复均不授予第二次创建。
    if(kind==='task.workspace.begin'||kind==='task.workspace.finish'){
      const task=get('dynamic_tasks',text(a.taskId,'taskId')),initial=task.workspaceInitialization
      if(!initial||initial.creationCommandId!==a.creationCommandId||initial.sessionId!==a.sessionId||task.sessionId!==a.sessionId
        ||task.sessionBound||!task.drained||task.leaseEpoch!==0||task.archivedAt)fail('TASK_WORKSPACE_INITIALIZATION_BINDING_INVALID')
      const finishing=kind==='task.workspace.finish'
      if(commandId!==initial.creationCommandId+(finishing?':workspace-finish':':workspace-begin')
        ||initial.state!==(finishing?'initializing':'pending'))fail('TASK_WORKSPACE_INITIALIZATION_STATE_INVALID')
      if(finishing&&!['ready','failed'].includes(a.state))fail('TASK_WORKSPACE_INITIALIZATION_STATE_INVALID')
      task.workspaceInitialization={...initial,state:finishing?a.state:'initializing',updatedAt:stamp,
        ...(finishing?(a.state==='failed'?{code:text(a.code,'code'),...(a.nativeResources?{nativeResources:a.nativeResources}:{}),...(a.nativeFailure?{nativeFailure:a.nativeFailure}:{})}:{observation:record(a.observation)}):{})}
      saveTask(task);return changed({task})
    }
    if (kind === 'task.archive') {
      const task = get('dynamic_tasks', a.taskId)
      text(a.actorId, 'actorId')
      if (task.archivedAt) { archiveTaskRows(db, task.taskId); return changed({ task }) }
      // Archive is a view lifecycle change; never cancel or drain a live session.
      if (task.status !== 'completed' && task.control !== 'cancelled' || !task.drained) fail('DYNAMIC_TASK_ARCHIVE_NOT_QUIESCENT')
      if (Object.values(blockers(task.taskId)).some(items => items.length)) fail('DYNAMIC_TASK_ARCHIVE_NOT_QUIESCENT')
      task.archivedAt = stamp; task.archivedBy = a.actorId
      saveTask(task)
      archiveTaskRows(db, task.taskId)
      return changed({ task })
    }
    if (kind === 'task.dialogue.add') {
      const task = get('dynamic_tasks', a.taskId)
      const id = text(a.requestId, 'requestId'), message = text(a.text, 'text').trim()
      if (!webActorId || a.actorId !== webActorId) fail('TASK_SESSION_WEB_ACTOR_REQUIRED')
      const prior = task.dialogue?.find(item => item.id === id)
      if (prior) {
        if (prior.text !== message || prior.actorId !== a.actorId) fail('DYNAMIC_COMMAND_ID_CONFLICT')
        return changed({ message: prior })
      }
      if (task.archivedAt || task.status !== 'active' || task.control !== 'active') fail('DYNAMIC_TASK_NOT_ACTIVE')
      if (!message || message.length > 10000 || id.length > 200) fail('DYNAMIC_ARGUMENT_INVALID')
      const entry = { id, text: message, actorId: a.actorId, receivedAt: stamp, reply: null }
      clearDisabledTaskRetry(task)
      ;(task.dialogue ??= []).push(entry)
      saveTask(task)
      wake(task.taskId, 'task.dialogue', { messageId: id }, `dialogue:${task.taskId}:${id}`)
      return changed({ task, message: entry })
    }
    if (kind === 'task.dialogue.reply' || kind === 'task.dialogue.failed') {
      const task = currentTask(a.binding)
      const message = task.dialogue?.find(item => item.id === a.messageId)
      const claimed = wakes(task.taskId).some(item => item.kind === 'task.dialogue' && item.payload.messageId === a.messageId
        && item.state === 'claimed' && item.leaseEpoch === a.binding.leaseEpoch)
      if (!message || !claimed) fail('DYNAMIC_WAKE_CLAIM_STALE')
      if(message.replyError)fail('DYNAMIC_COMMAND_ID_CONFLICT')
      if(kind==='task.dialogue.failed'){
        if(message.reply)fail('DYNAMIC_COMMAND_ID_CONFLICT')
        message.replyError=taskBusinessFailure(a.failure);message.replyFailedAt=stamp;task.providerRecovery=null
      }else{
      const reply = text(a.reply, 'reply').trim()
      if (!reply || reply.length > 20000) fail('DYNAMIC_ARGUMENT_INVALID')
      if (message.reply && message.reply !== reply) fail('DYNAMIC_COMMAND_ID_CONFLICT')
      message.reply = reply; message.repliedAt ??= stamp
      }
      for (const item of wakes(task.taskId)) if (item.kind === 'task.dialogue' && item.payload.messageId === a.messageId
        && item.leaseEpoch === a.binding.leaseEpoch) { item.state = 'acked'; item.ackedAt = stamp; put('dynamic_wakes', item) }
      saveTask(task)
      return changed({ task, message })
    }
    if (kind === 'task.supplement') {
      const task = get('dynamic_tasks', a.taskId)
      verifyWebTaskInput(task,a)
      const messageId = text(a.messageId, 'messageId'), message = text(a.text, 'text')
      const prior = task.supplements?.find(item => item.id === messageId)
      if (prior) {
        if (prior.text !== message || (prior.suppressChannelOutcome===true)!==(a.suppressChannelOutcome===true)) fail('DYNAMIC_FEEDBACK_ID_CONFLICT')
        return changed({ task })
      }
      // A new authenticated Router handoff can retry the current objective.
      // The old lease's effect and job evidence is not altered or replayed.
      clearDisabledTaskRetry(task,{freshRouterHandoff:!!a.webTaskInput||routerScheduling&&a.routerInputPolicy==='faithful-handoff-v1'})
      if (task.archivedAt || task.status !== 'active' || task.control !== 'active') fail('DYNAMIC_TASK_NOT_ACTIVE')
      if (a.expectedRequirementRevision !== task.requirementRevision || a.expectedControlRevision !== task.controlRevision) fail('DYNAMIC_TASK_REVISION_STALE')
      const request = task.humanRequests?.findLast(item => item.status === 'waiting-reply' && ['requester', 'topic'].includes(item.audience))
      const reviewSources = request ? (a.sourceRefs ?? []).filter(id => !(task.sourceRefs ?? []).includes(id)).map(id => get('dynamic_sources', id))
        .filter(source => source.groupId === task.groupId && source.channel === 'im'
          && Date.parse(source.timestamp) >= Date.parse(request.createdAt) && Date.parse(source.timestamp) <= Date.parse(stamp)) : []
      const previousContextRevision=task.contextRevision??0
      if(a.liveBinding!==undefined){
        currentTask(a.liveBinding,{current:false})
        if(a.liveBinding.requirementRevision!==task.requirementRevision||a.liveBinding.controlRevision!==task.controlRevision)fail('TASK_LIVE_SUPPLEMENT_STALE')
        let revision=a.liveBinding.contextRevision??0
        for(const row of task.liveSupplements??[])if(row.leaseEpoch===task.leaseEpoch&&row.fromContextRevision===revision&&row.requirementRevision===task.requirementRevision&&row.controlRevision===task.controlRevision)revision=row.contextRevision
        if(revision!==previousContextRevision)fail('TASK_LIVE_SUPPLEMENT_STALE')
        if(task.humanReviewLease===task.leaseEpoch||taskHumanWait(task)||wakes(task.taskId).some(item=>item.state==='claimed'&&item.leaseEpoch===task.leaseEpoch&&item.kind==='task.dialogue'))fail('TASK_LIVE_SUPPLEMENT_FORBIDDEN')
      }
      task.contextRevision = previousContextRevision + 1
      if(a.webTaskInput)task.webTaskOutcome={requirementRevision:task.requirementRevision,controlRevision:task.controlRevision,contextRevision:task.contextRevision,...a.liveBinding?{leaseEpoch:task.leaseEpoch}:{}}
      for (const field of ['request', 'sourceRefs', 'topicRefs','currentInput']) if (a[field] !== undefined) task[field] = clone(a[field])
      if (a.replyBindings !== undefined) task.replyBindings = topicFacts.bindings(task, a.replyBindings)
      if (a.operationId) task.appliedOperations = [...new Set([...(task.appliedOperations ?? []), a.operationId])]
      ;(task.supplements ??= []).push({ id: messageId, text: message, receivedAt: stamp, contextRevision: task.contextRevision,requirementRevision:task.requirementRevision,
        ...(a.webTaskInput?{webTaskInput:{sourceId:a.currentInput.sourceId,messageVersion:a.currentInput.messageVersion,controlRevision:task.controlRevision}}:{}),
        ...(a.suppressChannelOutcome===true?{suppressChannelOutcome:true}:{}) })
      // 待答来源先由统筹核对；不能把未经确认的摘要提前反馈给仍在运行的执行。
      for (const execution of execs(task.taskId)) if (!task.humanRequests?.some(item => item.status === 'waiting-reply') && !terminalExecutions.has(execution.status) && executionCurrent(execution)) {
        execution.feedback ??= []
        execution.feedback.push({ id: messageId, text: message, requirementRevision: task.requirementRevision,
          controlRevision: task.controlRevision, inputVersion: execution.inputVersion, receivedAt: stamp, consumedAt: null })
        put('dynamic_executions', execution)
      }
      const supplementWakeId=`wake:${commandId}`
      const inputPolicy=a.routerInputPolicy??task.metadata?.routerInputPolicy
      if(a.liveBinding!==undefined)(task.liveSupplements??=[]).push({messageId,wakeId:supplementWakeId,fromContextRevision:previousContextRevision,contextRevision:task.contextRevision,leaseEpoch:task.leaseEpoch,requirementRevision:task.requirementRevision,controlRevision:task.controlRevision,...inputPolicy?{inputPolicy}:{},sourceRefs:clone(task.sourceRefs??[]),sourceSnapshots:(a.currentInput?.sourceId?[a.currentInput.sourceId]:(task.sourceRefs??[])).map(id=>{const {stages,...source}=get('dynamic_sources',id);return clone(source)}),request:task.request,text:message,...(task.currentInput?{currentInput:clone(task.currentInput)}:{}),state:'pending'})
      saveTask(task); wake(task.taskId, kind, { messageId, contextRevision: task.contextRevision,
        ...(reviewSources.length ? { humanRequestId: request.requestId, sourceIds: reviewSources.map(source => source.sourceId) } : {}) }, supplementWakeId)
      return changed({ task })
    }
    if(kind==='task.supplement.admitted'){
      const task=currentTask(a.binding,{current:false})
      if(a.binding.requirementRevision!==task.requirementRevision||a.binding.controlRevision!==task.controlRevision)fail('TASK_LIVE_SUPPLEMENT_STALE')
      const row=task.liveSupplements?.find(item=>item.messageId===a.messageId&&item.leaseEpoch===task.leaseEpoch)
      if(!row||row.contextRevision!==(a.binding.contextRevision??0)||row.requirementRevision!==a.binding.requirementRevision||row.controlRevision!==a.binding.controlRevision)fail('TASK_LIVE_SUPPLEMENT_STALE')
      const entryId=text(a.entryId,'entryId'),packetId=text(a.packetId,'packetId')
      if(row.state==='admitted'){
        if(row.entryId!==entryId||row.packetId!==packetId)fail('TASK_LIVE_SUPPLEMENT_CONFLICT')
        return changed({task})
      }
      const earlier=(task.liveSupplements??[]).filter(item=>item.leaseEpoch===task.leaseEpoch&&item.contextRevision<row.contextRevision)
      if(earlier.some(item=>item.state!=='admitted'))fail('TASK_LIVE_SUPPLEMENT_ORDER')
      const item=get('dynamic_wakes',row.wakeId)
      if(item.taskId!==task.taskId||item.state!=='pending'||item.kind!=='task.supplement'||item.payload.messageId!==row.messageId||item.payload.contextRevision!==row.contextRevision)fail('DYNAMIC_WAKE_CLAIM_STALE')
      item.state='acked';item.leaseEpoch=task.leaseEpoch;item.claimedAt=stamp;item.ackedAt=stamp;put('dynamic_wakes',item)
      Object.assign(row,{state:'admitted',entryId,packetId,admittedAt:stamp});task.claimContextRevision=row.contextRevision
      saveTask(task);return changed({task})
    }
    if (kind === 'execution.peerMessage') {
      const source = boundExecution(a.binding), task = assertScope(a.binding)
      const execution = get('dynamic_executions', a.executionId)
      if (execution.taskId !== task.taskId || execution.executionId === source.executionId) fail('DYNAMIC_EXECUTION_SCOPE_INVALID')
      const key = text(a.key, 'key'), message = text(a.message, 'message'), targetInputVersion = integer(a.targetInputVersion, 'targetInputVersion')
      if (key.length > 200 || message.length > 10000) fail('DYNAMIC_ARGUMENT_INVALID')
      const id = `peer:${source.executionId}:${source.inputVersion}:${key}`
      for (const recipient of execs(task.taskId)) {
        const prior = recipient.feedback?.find(item => item.id === id)
        if (!prior) continue
        if (recipient.executionId !== execution.executionId || prior.text !== message || prior.inputVersion !== targetInputVersion
          || prior.sourceExecutionId !== source.executionId || prior.sourceInputVersion !== source.inputVersion) fail('DYNAMIC_FEEDBACK_ID_CONFLICT')
        return changed({ received: true, executionId: execution.executionId, sessionId: execution.sessionId, feedback: prior })
      }
      if (targetInputVersion !== execution.inputVersion) fail('DYNAMIC_EXECUTION_INPUT_STALE')
      if (terminalExecutions.has(execution.status)) return changed({ received: false, executionId: execution.executionId,
        sessionId: execution.sessionId, reason: 'recipient_finished' })
      if (!executionCurrent(execution)) fail('DYNAMIC_EXECUTION_NOT_CURRENT')
      const feedback = { id, text: message, sourceExecutionId: source.executionId, sourceInputVersion: source.inputVersion,
        sourceLeaseEpoch: source.leaseEpoch, requirementRevision: task.requirementRevision, controlRevision: task.controlRevision,
        inputVersion: execution.inputVersion, receivedAt: stamp, consumedAt: null }
      ;(execution.feedback ??= []).push(feedback)
      put('dynamic_executions', execution)
      return changed({ received: true, executionId: execution.executionId, sessionId: execution.sessionId, feedback })
    }
    if (kind === 'execution.feedback') {
      const task = currentTask(a.binding), execution = get('dynamic_executions', a.executionId)
      if (execution.taskId !== task.taskId) fail('DYNAMIC_EXECUTION_SCOPE_INVALID')
      if (!executionCurrent(execution) || terminalExecutions.has(execution.status)) fail('DYNAMIC_EXECUTION_NOT_CURRENT')
      const id = text(a.messageId, 'messageId'), message = text(a.text, 'text')
      execution.feedback ??= []
      const prior = execution.feedback.find(item => item.id === id)
      if (prior && prior.text !== message) fail('DYNAMIC_FEEDBACK_ID_CONFLICT')
      if (!prior) execution.feedback.push({ id, text: message, requirementRevision: task.requirementRevision,
        controlRevision: task.controlRevision, inputVersion: execution.inputVersion, receivedAt: stamp, consumedAt: null })
      put('dynamic_executions', execution)
      return changed({ execution, feedback: execution.feedback.find(item => item.id === id) })
    }
    if (kind === 'execution.feedbackConsumed') {
      const execution = boundExecution(a.binding)
      if (!executionCurrent(execution)) fail('DYNAMIC_EXECUTION_NOT_CURRENT')
      const feedback = execution.feedback?.find(item => item.id === a.messageId)
      if (!feedback || !currentFeedback(execution, feedback)
        || !Number.isSafeInteger(a.sequence) || a.sequence < 0) fail('DYNAMIC_FEEDBACK_PROOF_INVALID')
      feedback.consumedAt ??= stamp; feedback.sequence ??= a.sequence
      if (execution.definition?.executionBackend === 'claude-code') {
        feedback.cliInputAdmittedAt ??= feedback.consumedAt
        feedback.consumptionMeaning = 'claude-cli-input-admission'
      } else {
        feedback.modelStepEnteredAt ??= feedback.consumedAt
        feedback.consumptionMeaning = 'native-model-step-admission'
      }
      put('dynamic_executions', execution)
      return changed({ feedback })
    }
    if (kind === 'task.revise' || kind === 'task.reopen' || kind === 'task.control') {
      const task = get('dynamic_tasks', a.taskId)
      verifyWebTaskInput(task,a)
      if(task.effectReconciliations?.some(row=>row.state==='prepared'))fail('TASK_EFFECT_RECONCILIATION_PENDING')
      if(task.archivedAt){
        if(!routerScheduling)fail('DYNAMIC_TASK_ARCHIVED_CONFLICT')
        if(kind==='task.control'&&['paused','cancelled'].includes(a.control)){
          task.sourceRefs=clone(a.sourceRefs??task.sourceRefs)
          task.appliedOperations=[...new Set([...(task.appliedOperations??[]),a.operationId])]
          saveTask(task);return changed({task})
        }
        unarchiveTaskRows(db,task.taskId);delete task.archivedAt;delete task.archivedBy
      }
      if(routerScheduling){
        task.providerRecovery=null;task.technicalFailure=null
        if(task.inspection?.pending)Object.assign(task.inspection,{pending:false,resolvedAt:stamp,resolvedOperationId:a.operationId})
      }
      const previousRequirementRevision=task.requirementRevision
      let reactivated=false
      if(a.sameGoal===true&&(kind!=='task.reopen'||['objective','title','requirements'].some(key=>a[key]!==undefined&&digest(a[key])!==digest(task[key]))))fail('ROUTER_SAME_GOAL_CONFLICT')
      if(kind!=='task.control'||a.control==='active')clearDisabledTaskRetry(task)
      if (kind === 'task.revise' || kind === 'task.reopen') {
        if (a.expectedRequirementRevision !== undefined && a.expectedRequirementRevision !== task.requirementRevision
          || a.expectedControlRevision !== undefined && a.expectedControlRevision !== task.controlRevision) fail('DYNAMIC_TASK_REVISION_STALE')
        if (kind === 'task.reopen') {
          const unresolved = blockers(task.taskId).operations
          // An authenticated local explicit reopen can continue the unchanged
          // goal after a history close. It does not clear unknown effects.
          const closedSameGoal=task.status==='closed'&&task.control==='cancelled'&&task.closeKind==='not-pursuing'
            &&a.sameGoal===true&&a.expectedRequirementRevision===task.requirementRevision&&a.expectedControlRevision===task.controlRevision
            &&!task.recovering&&!task.archiveRestoreHold&&!task.archiveRestore?.reviewRequired&&!!task.completion?.commandId
            &&!task.effectReconciliations?.some(row=>row.state!=='committed')
            &&![...(task.lastDecision?.limitations??[]),...(task.completion?.result?.limitations??[])].some(code=>['TASK_EFFECT_UNCERTAIN_NO_REPLAY','TASK_JOB_UNCERTAIN_NO_REPLAY'].includes(code))
          if (restartReopenEligible(task)) {
            task.restartRecoveryOperations = unresolved.map(operation => operation.operationId)
          } else if (!routerScheduling && (task.status !== 'completed' && !closedSameGoal || !task.drained || unresolved.length)) fail('DYNAMIC_TASK_NOT_QUIESCENT')
          task.status = 'active'; task.control = 'active'; task.controlRevision++; task.runSequence = (task.runSequence ?? 1) + 1; task.completion = null
        } else if (!routerScheduling && (task.status === 'completed' || task.control === 'cancelled')) fail('DYNAMIC_TASK_TERMINAL')
        if(routerScheduling&&(task.status!=='active'||task.control==='cancelled')){task.status='active';task.control='active';task.controlRevision++;task.runSequence=(task.runSequence??1)+1;task.completion=null}
        task.requirementRevision++
        for (const field of ['request','objective','title','requirements','topicRefs']) if (a[field] !== undefined) task[field] = clone(a[field])
        if (a.replyBindings !== undefined) task.replyBindings = topicFacts.bindings(task, a.replyBindings)
        if (a.request !== undefined) text(a.request, 'request')
      } else {
        if (a.expectedControlRevision !== undefined && a.expectedControlRevision !== task.controlRevision) fail('DYNAMIC_TASK_REVISION_STALE')
        if (!['active','paused','cancelled'].includes(a.control)) fail('DYNAMIC_ARGUMENT_INVALID', 'control')
        if (!routerScheduling && (task.status === 'completed' || task.control === 'cancelled' && a.control !== 'cancelled')) fail('DYNAMIC_TASK_TERMINAL')
        if(routerScheduling&&a.control==='active'&&(task.status!=='active'||task.control==='cancelled')){reactivated=true;task.status='active';task.requirementRevision++;task.runSequence=(task.runSequence??1)+1;task.completion=null}
        task.controlRevision++; task.control = a.control
        if (a.control === 'cancelled') {
          if(!taskIsClosed({...task,control:'active'})){
            const closeKind=a.closeKind??'cancelled'
            if(!['cancelled','not-pursuing'].includes(closeKind)||closeKind==='not-pursuing'&&(!routerScheduling||!a.reason?.trim()))fail('DYNAMIC_ARGUMENT_INVALID','closeKind')
            task.closedAt=stamp
            task.closeKind=closeKind
            if(a.reason!==undefined)task.closeReason=text(a.reason,'reason').trim()
            if(closeKind==='cancelled'){
              task.cancelledAt=stamp
              if(task.closeReason!==undefined)task.cancellationReason=task.closeReason
            }
          }
          task.status = 'closed'
        }
      }
      if(!taskIsClosed(task)){delete task.closedAt;delete task.closeKind;delete task.closeReason;delete task.cancelledAt;delete task.cancellationReason}
      if(a.currentInput!==undefined)task.currentInput=clone(a.currentInput)
      else if(['task.revise','task.reopen'].includes(kind))delete task.currentInput
      if(a.webTaskInput){
        task.webTaskOutcome={requirementRevision:task.requirementRevision,controlRevision:task.controlRevision,contextRevision:task.contextRevision??0}
        const input=a.currentInput
        ;(task.supplements??=[]).push({id:input.id,text:input.text,receivedAt:stamp,contextRevision:task.contextRevision??0,requirementRevision:task.requirementRevision,
          webTaskInput:{sourceId:input.sourceId,messageVersion:input.messageVersion,controlRevision:task.controlRevision}})
      }
      if (a.sourceRefs !== undefined) task.sourceRefs = clone(array(a.sourceRefs))
      if (a.topicRefs !== undefined) task.topicRefs = clone(array(a.topicRefs))
      if (a.operationId) task.appliedOperations = [...new Set([...(task.appliedOperations ?? []), text(a.operationId, 'operationId')])]
      for (const request of task.humanRequests ?? []) if (request.status === 'waiting-reply') { request.status = 'superseded'; request.supersededAt = stamp }
      for (const execution of execs(task.taskId)) if (!terminalExecutions.has(execution.status)) {
        execution.cancelRequested = true
        if (execution.drained) execution.status = 'stale'
        put('dynamic_executions', execution)
      }
      for (const operation of ops(task.taskId)) if (operation.state === 'prepared') {
        operation.state = 'cancelled'; put('dynamic_operations', operation); releaseOperation(operation)
      }
      saveTask(task)
      const reuseConversations=routerLedger.taskMutation(reactivated?'task.reopen':kind,task,{sameGoal:reactivated||a.sameGoal,previousRequirementRevision})
      wake(task.taskId, kind, { requirementRevision: task.requirementRevision, controlRevision: task.controlRevision,
        ...kind==='task.control'&&taskIsClosed(task)?{closeKind:task.closeKind,closeReason:task.closeReason,closedAt:task.closedAt}:{},
        ...routerScheduling&&kind==='task.reopen'&&a.routerScheduleEventId?{routerScheduleEventId:a.routerScheduleEventId}:{},
        ...routerScheduling&&kind==='task.reopen'&&a.routerContinuation?{routerContinuation:a.routerContinuation,contextRevision:task.contextRevision??0}:{} }, `wake:${commandId}`)
      return changed({task,...reuseConversations.length?{reuseConversations}:{}})
    }
    if(kind==='task.effect-reconciliation.prepare'){
      const receipt=record(a.receipt),payload=receipt.payload,task=get('dynamic_tasks',a.taskId)
      if(receipt.version!==1||receipt.domain!=='task'||receipt.kind!=='effect-reconciled'||!effectReconciliationAuditKinds['task/effect-reconciled'](payload)||payload.taskId!==task.taskId||payload.sessionId!==task.sessionId)fail('TASK_EFFECT_RECONCILIATION_INVALID')
      const source=get('dynamic_sources',payload.operatorSourceId)
      if(!webActorId||source.actorId!==webActorId||source.channel!=='web'||source.groupId!==(task.groupId??'task:'+task.taskId)||payload.operatorActorId!==webActorId||taskEffectDigest(source.text)!==payload.operatorTextDigest)fail('TASK_EFFECT_OPERATOR_SOURCE_REQUIRED')
      if(!taskEffectCanReconcile(task)||digest(taskEffectBinding(task))!==digest(payload.currentBinding))fail('TASK_EFFECT_PROPOSAL_STALE')
      task.effectReconciliations??=[]
      const previous=task.effectReconciliations.find(row=>row.requestId===payload.requestId||row.intentEntryId===payload.intentEntryId)
      if(previous){if(previous.receiptDigest!==taskEffectDigest(receipt))fail('DYNAMIC_COMMAND_ID_CONFLICT');return changed({task,reconciliation:previous})}
      if(task.effectReconciliations.some(row=>row.state==='prepared'))fail('TASK_EFFECT_RECONCILIATION_PENDING')
      const reconciliation={requestId:payload.requestId,intentEntryId:payload.intentEntryId,state:'prepared',receipt:clone(receipt),receiptDigest:taskEffectDigest(receipt),preparedAt:stamp}
      task.effectReconciliations.push(reconciliation);saveTask(task);return changed({task,reconciliation})
    }
    if(kind==='task.effect-reconciliation.commit'){
      const task=get('dynamic_tasks',a.taskId),reconciliation=task.effectReconciliations?.find(row=>row.requestId===a.requestId)
      if(!reconciliation||reconciliation.receiptDigest!==a.receiptDigest)fail('TASK_EFFECT_RECONCILIATION_INVALID')
      if(reconciliation.state==='committed'){if(reconciliation.entryId!==a.entryId)fail('DYNAMIC_COMMAND_ID_CONFLICT');return changed({task,reconciliation})}
      if(!task.drained||task.recovering||digest(taskEffectBinding(task))!==digest(reconciliation.receipt.payload.currentBinding))fail('TASK_EFFECT_PROPOSAL_STALE')
      reconciliation.state='committed';reconciliation.entryId=text(a.entryId,'entryId');reconciliation.committedAt=stamp
      // 已完成任务只记对账回执，不改变本轮结果或控制版本。
      if(task.status!=='completed'){
        if(!a.preserveControl&&task.control!=='cancelled'){task.control='paused';task.controlRevision++}
        task.lastDecision={action:'wait',summary:'已按操作者证据结清为可能存在部分效果的失败尝试；原调用禁止重放，后续会话由 Router 按当前任务状态调度。',evidence:reconciliation.receipt.payload.evidenceRefs.map(ref=>ref.path),limitations:['partial effects possible','no replay'],effectDisposition:'closed-with-possible-partial-effects'}
      }
      saveTask(task);return changed({task,reconciliation})
    }
    if(kind==='task.inspect'){
      const task=get('dynamic_tasks',text(a.taskId,'taskId'))
      if(digest(inspectionVersion(task))!==digest(a.expected))fail('TASK_INSPECTION_STALE')
      const reason=taskInspectionReason(task,{standalone:a.standalone===true})
      if(!reason)return changed({task,inspected:false})
      const expected=inspectionVersion(task)
      const key=digest([task.sessionId,task.requirementRevision,task.controlRevision,task.contextRevision??0,task.leaseEpoch])
      if(task.inspection?.key===key||inspectionHoldsExecution(task))return changed({task,inspected:false})
      task.inspection={key,pending:true,reason,leaseEpoch:task.leaseEpoch,requirementRevision:task.requirementRevision,controlRevision:task.controlRevision,contextRevision:task.contextRevision??0,at:stamp}
      saveTask(task)
      routerLedger.taskEvent({id:'task-inspection:'+digest([task.taskId,key]),kind:'task.inspection',taskId:task.taskId,
        sessionId:task.sessionId,reason,inspectionKey:key,expected,standalone:a.standalone===true})
      return changed({task,inspected:true})
    }
    if (kind === 'task.claim') {
      if(inspectionHoldsExecution(get('dynamic_tasks',a.taskId)))fail('TASK_INSPECTION_ROUTER_REQUIRED')
      if(!routerLedger.dependenciesReady(get('dynamic_tasks',a.taskId)))fail('ROUTER_DEPENDENCY_PENDING')
      if(get('dynamic_tasks',a.taskId).archiveRestore?.reviewRequired&&a.restoreReview!==true)fail('TASK_ARCHIVE_RESTORE_REVIEW_REQUIRED')
      const task = get('dynamic_tasks', a.taskId)
      if(a.dialogue!==true&&taskMilestonePending(task,id=>get('dynamic_notifications',id,true)))fail('TASK_MILESTONE_AWAITING_DELIVERY')
      assertTaskWorkspaceReady(task)
      if(task.effectReconciliations?.some(row=>row.state==='prepared'))fail('TASK_EFFECT_RECONCILIATION_PENDING')
      if (task.archivedAt) fail('DYNAMIC_TASK_ARCHIVED_CONFLICT')
      if (!task.drained) fail('DYNAMIC_TASK_BUSY')
      if (task.providerRecovery?.requirementRevision === task.requirementRevision
        && (!task.providerRecovery.nextAttemptAt || Date.parse(stamp) < Date.parse(task.providerRecovery.nextAttemptAt))) fail('DYNAMIC_TASK_PROVIDER_RETRY_NOT_DUE')
      const humanReview = a.humanReview === true ? pendingTaskHumanReview(task, wakes(task.taskId)) : null
      if (a.humanReview === true && !humanReview) fail('DYNAMIC_HUMAN_REVIEW_NOT_PENDING')
      if (taskHumanWait(task) && !humanReview && a.dialogue !== true) fail('DYNAMIC_HUMAN_RESPONSE_REQUIRED')
      task.leaseEpoch++; task.leaseClaimedAt=stamp; task.drained = false; task.recovering = false
      task.humanReviewLease = humanReview ? task.leaseEpoch : null
      task.claimRequirementRevision = task.requirementRevision; task.claimControlRevision = task.controlRevision
      task.claimContextRevision = task.contextRevision ?? 0
      if (task.providerRecovery) {
        // Consume every admission before entering native runtime. A different
        // runtime fault must not reuse an already due provider timer in a hot loop.
        task.providerRecovery = { ...task.providerRecovery, requirementRevision: task.requirementRevision,
          nextAttemptAt: null, suspended: true, admission: { kind: task.providerRecovery.requirementRevision !== task.requirementRevision ? 'new-input' : 'scheduled', leaseEpoch: task.leaseEpoch, at: stamp } }
      }
      let pending = wakes(task.taskId).filter(item => item.state !== 'acked')
      // Dialogue uses the same owner/lease queue, one message per turn. Ordinary
      // execution wakes remain pending so a conversation cannot consume their work.
      if (a.dialogue === true) pending = pending.filter(item => item.kind === 'task.dialogue'&&task.dialogue?.some(message=>message.id===item.payload.messageId&&!message.reply&&!message.replyError)).slice(0, 1)
      else if (humanReview) pending = pending.filter(item => humanReview.wakeIds.includes(item.id))
      else pending = pending.filter(item => item.kind !== 'task.dialogue')
      if (!pending.length && !a.force) fail('DYNAMIC_TASK_NO_WAKE')
      for (const item of pending) { item.state = 'claimed'; item.leaseEpoch = task.leaseEpoch; put('dynamic_wakes', item) }
      saveTask(task)
      return { result: { task, binding: bindingOf(task), wakeIds: pending.map(item => item.id), wakes: pending,
        ...(humanReview ? { humanReview } : {}) }, dispatchEligible: true }
    }
    if (kind === 'task.sessionFailed') {
      // 排空失败只记录 Host 故障，不代写业务决定或伪造 owner 已排空。
      const task = currentTask(a.binding, { active: false, current: false, allowHumanReview: true })
      task.sessionFailure = { code: 'TASK_SESSION_DRAIN_FAILED', leaseEpoch: task.leaseEpoch, at: stamp }
      saveTask(task); return changed({ task })
    }
    if (kind === 'task.sessionBound' || kind === 'task.drained') {
      const task = currentTask(a.binding, { active: false, current: false, allowHumanReview: true })
      const interruptedDrain=kind==='task.drained'&&task.recovering===true
      if (kind === 'task.sessionBound') task.sessionBound = true
      else { task.drained = true; task.recovering = false; task.sessionFailure = null }
      saveTask(task); return changed({ task, ...interruptedDrain?{interruptedDrain}:{} })
    }
    if(kind==='task.peer.admitted'){
      const task=currentTask(a.binding,{current:false})
      const item=get('dynamic_wakes',a.wakeId,true)
      if(task.recovering||task.controlRevision!==a.binding.controlRevision||item?.kind!=='task.peer.message'||item.taskId!==task.taskId
        ||item.payload.targetRequirementRevision!==task.requirementRevision)fail('TASK_PEER_ADMISSION_STALE')
      if(item.state==='acked')return changed({admitted:true})
      if(item.state!=='pending')fail('TASK_PEER_ADMISSION_STALE')
      item.state='acked';item.leaseEpoch=task.leaseEpoch;item.ackedAt=stamp;put('dynamic_wakes',item)
      return changed({admitted:true})
    }
    if(kind==='task.peer.send'||kind==='task.peer.request'||kind==='task.peer.wait'){
      const sender=currentTask(a.binding)
      const original=sender.metadata?.work?.sourceId&&get('dynamic_sources',sender.metadata.work.sourceId,true)
      if(!original||original.groupId!==routerLedger.taskScope(sender)||original.actorId!==sender.ownerActorId||original.retracted||original.authorizationRevoked||!peerAvailable(sender))fail('TASK_PEER_SCOPE')
      if(kind==='task.peer.wait'){
        // The id comes from a trusted peer call, not a model-asserted delivery.
        if(!wakes(sender.taskId).some(item=>item.kind==='task.peer.park-permit'&&item.id===a.receiptId
          &&item.payload.senderLease===sender.leaseEpoch&&item.state==='acked'))fail('TASK_PEER_WAIT_RECEIPT')
        return changed({parked:true})
      }
      if(typeof a.text!=='string'||!a.text.trim()||a.text.length>8000)fail('TASK_PEER_ARGUMENT')
      const messageId=kind==='task.peer.send'?a.messageId:a.requestId
      if(typeof messageId!=='string'||!messageId.trim()||messageId.length>128)fail('TASK_PEER_ARGUMENT')
      let target,eventId
      if(kind==='task.peer.send'){
        if(typeof a.taskId!=='string')fail('TASK_PEER_ARGUMENT')
        target=get('dynamic_tasks',a.taskId,true)
        if(!sameCollaboration(sender,target)||!peerAvailable(target))fail('TASK_PEER_UNAVAILABLE')
        eventId=peerMessageKey(sender.taskId,target.taskId,messageId)
        const payload={senderTaskId:sender.taskId,senderRole:sender.metadata.work.role,text:a.text,messageId,
          targetRequirementRevision:target.requirementRevision}
        const prior=get('dynamic_wakes',eventId,true)
        if(prior&&digest(prior.payload)!==digest(payload))fail('TASK_PEER_MESSAGE_CONFLICT')
        if(!prior&&wakes(target.taskId).filter(item=>item.kind==='task.peer.message'&&item.state!=='acked').length>=32)fail('TASK_PEER_INBOX_FULL')
        wake(target.taskId,'task.peer.message',payload,eventId)
      }else{
        if(!peerRoles.includes(a.role))fail('TASK_PEER_ARGUMENT')
        eventId=peerMessageKey(sender.taskId,'router',messageId)
        const ledgerEvent=routerLedger.taskEvent({id:eventId,kind:'task.peer.request',taskId:sender.taskId,request:{requestId:messageId,role:a.role,text:a.text,sourceId:sender.metadata.work.sourceId,messageVersion:original.version}})
        if(!ledgerEvent)fail('TASK_PEER_REQUEST_STALE')
      }
      const receiptId=peerMessageKey(sender.taskId,eventId,String(sender.leaseEpoch))
      if(!get('dynamic_wakes',receiptId,true))put('dynamic_wakes',{id:receiptId,wakeId:receiptId,taskId:sender.taskId,kind:'task.peer.park-permit',payload:{senderLease:sender.leaseEpoch,eventId,...target?{targetTaskId:target.taskId}:{}},state:'acked',leaseEpoch:sender.leaseEpoch,createdAt:stamp,ackedAt:stamp})
      return changed({receiptId,messageId:eventId,status:'queued',...target?{targetTaskId:target.taskId,peerWake:get('dynamic_wakes',eventId)}:{conversationId:routerLedger.taskScope(sender)}})
    }
    if(kind==='task.peer.assigned'){
      const task=get('dynamic_tasks',a.taskId),target=get('dynamic_tasks',a.targetTaskId)
      if(!sameCollaboration(task,target)||!peerAvailable(task))fail('TASK_PEER_SCOPE')
      const key=peerMessageKey(target.taskId,task.taskId,a.requestId)
      wake(task.taskId,'task.peer.message',{senderTaskId:target.taskId,senderRole:target.metadata.work.role,targetRequirementRevision:task.requirementRevision,
        messageId:a.requestId,text:'Router 已派发该成员。请与此会话直接协作。'},key)
      return changed({wakeId:key,peerWake:get('dynamic_wakes',key)})
    }
    if (kind === 'task.wake' || kind === 'wake.enqueue') {
      const task = get('dynamic_tasks', a.taskId)
      if(a.kind==='host.explicit-continuation'&&inspectionHoldsExecution(task)){Object.assign(task.inspection,{pending:false,resolvedAt:stamp,resolution:'host-explicit-continuation'});saveTask(task)}
      const wakeId = wake(task.taskId, a.kind ?? 'task.wake', a.payload ?? {}, a.key ?? `wake:${commandId}`)
      return changed({ wakeId })
    }
    if (kind === 'wake.claim') return reduce('task.claim', a, commandId)
    if (kind === 'wake.ack') {
      const task = currentTask(a.binding, { active: false, current: false, allowHumanReview: true })
      const ids = array(a.wakeIds), acknowledged = [], remaining = []
      const request = task.humanRequests?.findLast(item => item.status === 'waiting-reply')
      const partialReply = task.humanReviewLease === a.binding.leaseEpoch
        && request?.followupReplies?.some(item => item.leaseEpoch === a.binding.leaseEpoch)
      const replied = new Set((request?.followupReplies ?? []).map(item => item.sourceId))
      for (const id of ids) {
        const item = get('dynamic_wakes', id)
        if (item.taskId !== task.taskId || item.leaseEpoch !== task.leaseEpoch || !['claimed','acked'].includes(item.state)) fail('DYNAMIC_WAKE_CLAIM_STALE')
        // 一次事实答复只处置指定来源；同一唤醒或其他唤醒里的未答追问继续走原队列。
        if (partialReply && item.payload?.humanRequestId === request.requestId && item.payload.sourceIds?.some(sourceId => !replied.has(sourceId))) {
          remaining.push(id); continue
        }
        item.state = 'acked'; item.ackedAt = stamp; put('dynamic_wakes', item)
        acknowledged.push(id)
      }
      return changed({ wakeIds: acknowledged, ...(remaining.length ? { remainingWakeIds: remaining } : {}) })
    }
    if (kind === 'task.wait' || kind === 'task.interrupted') {
      const interrupted=kind==='task.interrupted'
      if(interrupted&&(a.humanReply!==undefined||a.reviewFailureCode!==undefined||a.resultSource!==undefined))fail('DYNAMIC_ARGUMENT_INVALID')
      if(a.question!==undefined||a.decision?.question!==undefined||a.humanRequest!==undefined)fail('TASK_QUESTION_DISABLED')
      if(a.resultSource!==undefined&&(a.resultSource!=='pi-task-result'||!['wait','blocked'].includes(a.action)||a.technicalFailure!==undefined||a.reviewFailureCode!==undefined))fail('TASK_RESULT_SOURCE_INVALID')
      const task = currentTask(a.binding, { active: interrupted, allowHumanReview: !interrupted })
      if(interrupted)task.interruption={leaseEpoch:task.leaseEpoch,requirementRevision:task.requirementRevision,controlRevision:task.controlRevision,contextRevision:task.contextRevision??0,at:stamp}
      if (task.humanReviewLease === a.binding.leaseEpoch && (a.question?.trim() || a.decision?.question?.trim())) fail('DYNAMIC_HUMAN_REVIEW_READ_ONLY')
      let notification = null
      if (a.humanReply) {
        if (task.humanReviewLease !== a.binding.leaseEpoch || a.action !== 'wait' || a.reviewFailureCode !== undefined) fail('DYNAMIC_HUMAN_REVIEW_READ_ONLY')
        const review = pendingTaskHumanReview(task, wakes(task.taskId).filter(item => item.state === 'claimed' && item.leaseEpoch === a.binding.leaseEpoch))
        if (!review || review.requestId !== a.humanReply.requestId || !review.sourceIds.includes(a.humanReply.sourceId)) fail('DYNAMIC_HUMAN_REVIEW_SOURCE_INVALID')
        const request = task.humanRequests.find(item => item.requestId === review.requestId)
        const source = get('dynamic_sources', a.humanReply.sourceId)
        if (task.status !== 'active' || task.control !== 'active' || source.groupId !== task.groupId || source.channel !== 'im'
          || !task.sourceRefs.includes(source.sourceId) || !(Date.parse(source.timestamp) >= Date.parse(request.createdAt) && Date.parse(source.timestamp) <= Date.parse(stamp))) fail('DYNAMIC_HUMAN_RESPONSE_FORBIDDEN')
        const payload = a.topicFacts === true || a.humanReply.notification === undefined ? null : clone(record(a.humanReply.notification))
        if (payload) {
          const audience=notificationAudience(payload)
          const quoteFields=[payload.sourceMessageId,payload.actorId,audience.replyToMessageId,audience.replyToActorId]
          const quoted=quoteFields.every((value,index)=>value===[source.messageId,source.actorId,source.messageId,source.actorId][index])
          const sourceIdentity=payload.sourceRef===undefined?quoted:digest(payload.sourceRef)===digest({messageId:source.messageId,messageVersion:source.version,actorId:source.actorId})&&(quoted||quoteFields.every(value=>value==null))
          if(payload.conversationId!==source.groupId||payload.sourceId!==source.sourceId||payload.sourceVersion!==source.version||!sourceIdentity||audience.atAll||digest(audience.recipientActorIds??[])!==digest([source.actorId]))fail('DYNAMIC_HUMAN_REVIEW_SOURCE_INVALID')
        }
        const evidence = array(a.evidence).map(item => text(item, 'evidence'))
        if (!evidence.length) fail('DYNAMIC_ARGUMENT_INVALID', 'evidence')
        const id = `human-followup:${task.taskId}:${request.requestId}:${source.sourceId}`
        // 答复与待答状态在同一事务落账；发送前崩溃也不重跑同一追问或重新生成通知。
        if (payload) {
          notification = { id, notificationId: id, kind: 'status', taskId: task.taskId, requirementRevision: task.requirementRevision,
            payload, state: 'prepared', createdAt: stamp, updatedAt: stamp }
          put('dynamic_notifications', notification)
        }
        ;(request.followupReplies ??= []).push({ sourceId: source.sourceId, ...(notification ? { notificationId: id } : {}),
          sessionId: a.binding.sessionId, leaseEpoch: a.binding.leaseEpoch, recordedAt: stamp })
      }
      if (a.reviewFailureCode !== undefined) {
        if (task.humanReviewLease !== a.binding.leaseEpoch || a.action !== 'blocked') fail('DYNAMIC_HUMAN_REVIEW_NOT_PENDING')
        const claimed = wakes(task.taskId).filter(item => item.state === 'claimed' && item.leaseEpoch === a.binding.leaseEpoch && item.payload?.humanRequestId)
        const request = task.humanRequests.find(item => item.requestId === claimed[0]?.payload.humanRequestId)
        if (!request) fail('DYNAMIC_HUMAN_REQUEST_STALE')
        // 工具错误不是空回复：保存真实错误并停在当前输入，不消费来源，也不定时重试。
        ;(request.reviewFailures ??= []).push({ code: text(a.reviewFailureCode, 'reviewFailureCode'),
          contextRevision: task.contextRevision ?? 0, leaseEpoch: a.binding.leaseEpoch, recordedAt: stamp,
          sourceIds: [...new Set(claimed.flatMap(item => item.payload.sourceIds))], wakeIds: claimed.map(item => item.id) })
      }
      const question = a.question ?? a.decision?.question ?? null
      if (typeof question === 'string' && question.trim()) {
        const executions = execs(task.taskId).filter(executionCurrent)
        const providerWait = executions.some(item => ['EXECUTION_PROVIDER_TRANSIENT','EXECUTION_PROVIDER_FAILED'].includes(item.result?.payload.error?.code))
        const actionable = executions.some(item => item.result?.payload.error
          && (['credentials','quota','configuration'].includes(item.result.payload.error.recovery?.category)
            || !['EXECUTION_PROVIDER_TRANSIENT','EXECUTION_PROVIDER_FAILED'].includes(item.result.payload.error.code)))
          || ops(task.taskId).some(item => item.state === 'unknown')
        if (a.humanRequest?.audience !== 'requester' && providerWait && !actionable) fail('DYNAMIC_PROVIDER_TECHNICAL_WAIT')
        if (!a.humanRequest) fail('DYNAMIC_HUMAN_REQUEST_REQUIRED')
        const requestId = text(a.humanRequest.requestId, 'requestId')
        const audience = a.humanRequest.audience ?? 'operator'
        if (!['operator', 'requester', 'topic'].includes(audience)) fail('DYNAMIC_ARGUMENT_INVALID', 'audience')
        let executionBindings
        if (a.humanRequest.executionIds !== undefined) {
          const ids = array(a.humanRequest.executionIds)
          if (audience !== 'topic' || !ids.length || ids.length > 32 || new Set(ids).size !== ids.length) fail('DYNAMIC_ARGUMENT_INVALID', 'executionIds')
          executionBindings = ids.map(id => {
            const execution = get('dynamic_executions', text(id, 'executionId'))
            if (execution.taskId !== task.taskId || execution.requirementRevision !== task.requirementRevision || execution.controlRevision !== task.controlRevision) fail('DYNAMIC_EXECUTION_SCOPE_INVALID')
            if (!execution.drained || execution.recovering || execution.leaseEpoch < 1 || !execution.cancelRequested) fail('DYNAMIC_EXECUTION_BUSY')
            return Object.fromEntries(['executionId', 'sessionId', 'inputVersion', 'leaseEpoch', 'inputDigest'].map(key => [key, execution[key]]))
          })
        }
        if (task.humanRequests?.some(item => item.status === 'waiting-reply' && scopedCoordination(item) && item.requestId !== requestId)) fail('DYNAMIC_HUMAN_REQUEST_PENDING')
        const request = { requestId, audience, ...(executionBindings ? { executionBindings } : {}), status: 'waiting-reply', question: question.trim(), reason: text(a.humanRequest.reason ?? question.trim(), 'reason'),
          waitingReason: text(a.humanRequest.waitingReason ?? a.summary, 'waitingReason'), objective: task.objective, evidence: clone(a.evidence ?? []),
          attemptedActions: clone(array(a.humanRequest.attemptedActions ?? [])),
          requirementRevision: task.requirementRevision, controlRevision: task.controlRevision, createdAt: stamp }
        task.humanRequests ??= []
        const previous = task.humanRequests.find(item => item.requestId === requestId)
        if (previous && (previous.status !== 'waiting-reply' || digest({ ...previous, createdAt: null }) !== digest({ ...request, createdAt: null }))) fail('DYNAMIC_HUMAN_REQUEST_CONFLICT')
        if (!previous) {
          for (const item of task.humanRequests) if (item.status === 'waiting-reply') { item.status = 'superseded'; item.supersededAt = stamp }
          task.humanRequests.push(request)
        }
      }
      task.lastDecision = { action: a.action ?? 'wait', summary: text(a.summary, 'summary'), decision: a.decision ?? null, question: a.question ?? a.decision?.question ?? null,
        evidence: a.evidence ?? [], limitations: a.limitations ?? [], ...(a.humanReply ? { replySourceId: a.humanReply.sourceId } : {}),
        ...(a.resultSource ? { resultSource: a.resultSource } : {}),
        requirementRevision: task.requirementRevision, controlRevision: task.controlRevision, contextRevision:task.contextRevision??0, at: stamp }
      if(a.technicalFailure!==undefined){task.technicalFailure=taskBusinessFailure(a.technicalFailure);task.lastDecision.technicalFailure=task.technicalFailure;task.providerRecovery=null}
      else if(a.reviewFailureCode===undefined&&Object.hasOwn(task,'technicalFailure'))task.technicalFailure=null
      if (a.reviewFailureCode === undefined) task.providerRecovery = null
      saveTask(task); return changed({ task, ...(notification ? { notification } : {}) })
    }
    if(kind==='task.provider-retry-disabled'){
      const task=get('dynamic_tasks',text(a.taskId,'taskId'))
      if(!task.providerRecovery||task.providerRecovery.hostRetryDisabled)return changed({task})
      task.providerRecovery={...task.providerRecovery,nextAttemptAt:null,suspended:true,hostRetryDisabled:true}
      task.technicalFailure={code:'TASK_PI_HOST_RETRY_DISABLED',phase:'recovery'}
      const claimed=wakes(task.taskId).filter(item=>item.state==='claimed'&&item.leaseEpoch===task.leaseEpoch)
      const review=claimed.filter(item=>item.payload?.humanRequestId)
      const request=task.humanRequests?.find(item=>item.requestId===review[0]?.payload.humanRequestId)
      if(request&&task.humanReviewLease===task.leaseEpoch){
        ;(request.reviewFailures??=[]).push({code:'TASK_PI_HOST_RETRY_DISABLED',contextRevision:task.contextRevision??0,leaseEpoch:task.leaseEpoch,recordedAt:stamp,sourceIds:[...new Set(review.flatMap(item=>item.payload.sourceIds??[]))],wakeIds:review.map(item=>item.id)})
      }
      for(const item of claimed){
        if(review.includes(item)&&request&&task.humanReviewLease===task.leaseEpoch)continue
        if(item.kind==='task.dialogue'){
          const message=task.dialogue?.find(message=>message.id===item.payload.messageId)
          if(message&&!message.reply&&!message.replyError){message.replyError={code:'TASK_PI_HOST_RETRY_DISABLED',phase:'recovery'};message.replyFailedAt=stamp}
        }
        item.state='acked';item.ackedAt=stamp;put('dynamic_wakes',item)
      }
      if(task.status==='active'&&!hasUnknownTaskEffect(task)&&!claimed.some(item=>item.kind==='task.dialogue'))task.lastDecision={action:'wait',summary:'旧版任务自动重试已停止；原任务和输入已保留，等待新的明确输入。',question:null,evidence:[],limitations:['TASK_PI_HOST_RETRY_DISABLED'],technicalFailure:task.technicalFailure}
      saveTask(task);return changed({task})
    }
    if (kind === 'task.provider-failure') {
      const task = currentTask(a.binding, { active: false, current: false, allowHumanReview: true })
      const attempts = (task.providerRecovery?.attempts ?? 0) + 1
      const delays = [5000, 10000, 20000, 600000, 1800000, 3600000]
      task.providerRecovery = { attempts, failure: clone(record(a.failure)), requirementRevision: a.binding.requirementRevision,
        nextAttemptAt: attempts <= delays.length ? new Date(Date.parse(stamp) + delays[attempts - 1]).toISOString() : null,
        suspended: attempts > delays.length }
      saveTask(task); return changed({ task })
    }
    if (kind === 'task.human.resolve-failures') {
      const resolutions = array(a.resolutions)
      if (!resolutions.length || resolutions.length > 8 || new Set(resolutions.map(item => item.operationId)).size !== resolutions.length) fail('DYNAMIC_ARGUMENT_INVALID', 'resolutions')
      // One outer command transaction owns source, all releases and the human answer.
      // Any stale second item or competing reply rolls back every prior write/wake.
      reduce('source.record', record(a.source), `${commandId}:source`)
      for (const resolution of resolutions) reduce(resolution.proof?.kind === 'native-host-restart-isolated' ? 'operation.record-restart-isolation' : 'operation.resolve-investigated-failure', {
        ...a, ...resolution, operatorSourceId: a.source.sourceId, humanRequestId: a.requestId,
      }, `${commandId}:${resolution.operationId}`)
      const result = reduce('task.human.respond', { ...a, sourceId: a.source.sourceId }, `${commandId}:reply`)
      reduce('source.routed', { sourceId: a.source.sourceId, receipt: [{ taskId: a.taskId, humanRequestId: a.requestId }] }, `${commandId}:routed`)
      return result
    }
    if (kind === 'task.human.resolve' || kind === 'task.human.respond') {
      if (kind === 'task.human.respond' && a.executionPermissionCorrection && a.source) reduce('source.record', record(a.source), `${commandId}:source`)
      const reviewed = kind === 'task.human.resolve'
      const task = reviewed ? currentTask(a.binding, { allowHumanReview: true }) : get('dynamic_tasks', text(a.taskId, 'taskId'))
      if (reviewed && task.humanReviewLease !== a.binding.leaseEpoch) fail('DYNAMIC_HUMAN_REVIEW_NOT_PENDING')
      const review = reviewed ? pendingTaskHumanReview(task, wakes(task.taskId).filter(item => item.state === 'claimed' && item.leaseEpoch === a.binding.leaseEpoch)) : null
      if (reviewed && (!review || review.requestId !== a.requestId || !review.sourceIds.includes(a.sourceId))) fail('DYNAMIC_HUMAN_REVIEW_SOURCE_INVALID')
      if (!reviewed && (a.expectedRequirementRevision !== task.requirementRevision || a.expectedControlRevision !== task.controlRevision)) fail('DYNAMIC_TASK_REVISION_STALE')
      if (task.status !== 'active' || task.control !== 'active') fail('DYNAMIC_TASK_NOT_ACTIVE')
      if (!reviewed && (!task.drained || task.recovering)) fail('DYNAMIC_TASK_BUSY')
      const request = (task.humanRequests ?? []).find(item => item.requestId === text(a.requestId, 'requestId'))
      if (!request || request.status !== 'waiting-reply' || request.requirementRevision !== task.requirementRevision || request.controlRevision !== task.controlRevision) fail('DYNAMIC_HUMAN_REQUEST_STALE')
      const source = get('dynamic_sources', text(a.sourceId, 'sourceId'))
      const notice = a.notificationId ? get('dynamic_notifications', a.notificationId, true) : null
      const privateReply = (request.audience ?? 'operator') === 'operator' && source.channel === 'private' && notice?.state === 'delivered' && notice.taskId === task.taskId
        && notice.payload.audience === 'operator' && notice.payload.humanRequestId === request.requestId
        && notice.receipt?.senderActorId === source.actorId && notice.receipt.messageId === source.quote?.messageId
        && notice.receipt.conversationId === source.quote?.conversationId
      const webReply = source.channel === 'web' && typeof webActorId === 'string' && webActorId.trim() && source.actorId === webActorId
      const requesterReply = request.audience === 'requester' && source.actorId === task.ownerActorId
      const reviewedReply = reviewed && ['requester', 'topic'].includes(request.audience) && source.channel === 'im'
        && task.sourceRefs.includes(source.sourceId) && Date.parse(source.timestamp) >= Date.parse(request.createdAt)
        && Date.parse(source.timestamp) <= Date.parse(stamp)
      const replyScope = !reviewed && webReply ? task.groupId ?? 'task:'+task.taskId : task.groupId
      if (source.groupId !== replyScope || !(reviewed ? reviewedReply : webReply || privateReply || requesterReply)) fail('DYNAMIC_HUMAN_RESPONSE_FORBIDDEN')
      if (reviewed) {
        const evidence = array(a.evidence).map(item => text(item, 'evidence'))
        if (!evidence.length) fail('DYNAMIC_ARGUMENT_INVALID', 'evidence')
        request.resolution = { reason: text(a.reason, 'reason'), evidence, sessionId: a.binding.sessionId,
          leaseEpoch: a.binding.leaseEpoch, recordedAt: stamp }
      }
      const permission = a.executionPermissionCorrection
      if (permission) {
        const execution = get('dynamic_executions', text(permission.executionId, 'executionId'))
        if (!webReply || request.audience !== 'operator' || permission.actorId !== source.actorId
          || source.requestIdentity?.humanRequestId !== request.requestId
          || permission.requirementRevision !== task.requirementRevision || permission.controlRevision !== task.controlRevision
          || canonical(source.requestIdentity?.executionPermissionCorrection ?? null) !== canonical(permission)
          || execution.taskId !== task.taskId || execution.inputVersion !== permission.expectedInputVersion
          || !execution.drained || !terminalExecutions.has(execution.status) || execution.recovering
          || (execution.definition?.executionBackend ?? 'dsh') !== 'dsh'
          || !['read-only', 'workspace-write', 'danger-full-access'].includes(permission.mode) || !permission.reason?.trim()
          || ops(task.taskId).some(operation => operation.executionId === execution.executionId && !['succeeded', 'failed', 'cancelled'].includes(operation.state))) fail('TASK_EXECUTION_PERMISSION_CORRECTION_SCOPE')
        execution.permissionCorrection = { ...clone(permission), sourceId: source.sourceId, recordedAt: stamp }
        put('dynamic_executions', execution)
      }
      const correction = a.artifactScopeCorrection
      if (correction) {
        const coordination = get('dynamic_coordination', text(correction.coordinationId, 'coordinationId'))
        const members = all('dynamic_coordination_members').filter(member => member.coordinationId === coordination.id
          && !member.observation && member.control !== 'cancelled' && !['cancelled', 'superseded', 'template'].includes(member.state))
        if (!coordination || coordination.groupId !== task.groupId || coordination.state !== 'active'
          || coordination.revision !== correction.revision || !members.some(member => member.taskId === task.taskId)
          || members.some(member => get('dynamic_tasks', member.taskId).ownerActorId !== task.ownerActorId)) fail('TASK_ARTIFACT_CORRECTION_SCOPE')
        if (!webReply || request.audience !== 'operator' || source.actorId !== task.ownerActorId || correction.actorId !== source.actorId
          || canonical(source.requestIdentity?.artifactScopeCorrection ?? null) !== canonical(correction)) fail('TASK_ARTIFACT_CORRECTION_SCOPE')
        if (!isAbsolute(correction.artifactRoot) || basename(correction.artifactRoot) !== 'outputs'
          || basename(dirname(correction.artifactRoot)) !== correction.coordinationId
          || basename(dirname(dirname(correction.artifactRoot))) !== 'tasks') fail('TASK_ARTIFACT_CORRECTION_ROOT')
        coordination.artifactScopeCorrection = { ...clone(correction), sourceId: source.sourceId, recordedAt: stamp }
        ;(coordination.history ??= []).push({ kind: 'artifact-scope-correction', sourceId: source.sourceId,
          revision: coordination.revision, artifactRoot: correction.artifactRoot, recordedAt: stamp })
        put('dynamic_coordination', coordination)
      }
      const reply = text(source.text, 'reply')
      request.status = 'answered'; request.reply = reply; request.sourceId = source.sourceId; request.actorId = source.actorId; request.answeredAt = stamp
      clearDisabledTaskRetry(task)
      request.replyChannel = source.channel === 'web' ? 'web' : privateReply ? 'private' : 'dingtalk'
      task.sourceRefs = [...new Set([...task.sourceRefs, source.sourceId])]; task.lastDecision = null
      if (a.topicRefs !== undefined) task.topicRefs = clone(array(a.topicRefs))
      if (a.operationId) task.appliedOperations = [...new Set([...(task.appliedOperations ?? []), text(a.operationId, 'operationId')])]
      saveTask(task)
      const wakeId = wake(task.taskId, 'human.responded', { requestId: request.requestId, sourceId: source.sourceId }, `wake:${commandId}`)
      if (permission && a.source) reduce('source.routed', { sourceId: source.sourceId, receipt: [{ taskId: task.taskId, humanRequestId: request.requestId }] }, `${commandId}:routed`)
      return changed({ task, request, wakeId })
    }
    if (kind === 'task.historical-close') {
      const task=get('dynamic_tasks',text(a.taskId,'taskId')),read=id=>JSON.parse(readReceiptRow(db,id)?.body??'null')
      const decisionId=`wait:${task.taskId}:${task.leaseEpoch}`,ackId=`wake-ack:${task.taskId}:${task.leaseEpoch}`,drainId=`task-drained:${task.taskId}:${task.leaseEpoch}`
      const decision=read(decisionId)?.taskDecision,ack=read(ackId)?.result,release=read(drainId)?.result
      const same=row=>row&&['taskId','sessionId','requirementRevision','controlRevision','contextRevision','leaseEpoch'].every(key=>(row[key]??0)===(task[key]??0))
      const triggered=decision?.triggers?.map(item=>item.wakeId)??[],allWakes=wakes(task.taskId)
      if(!needsHistoricalTaskClosure(task)||!same(a.binding)||!same(decision)||!same(release?.task)||release.task.drained!==true||release.interruptedDrain
        ||!['action','summary','resultSource','at'].every(key=>decision.decision?.[key]===task.lastDecision[key])
        ||!triggered.length||ack?.remainingWakeIds?.length||digest([...triggered].sort())!==digest([...(ack?.wakeIds??[])].sort())
        ||!triggered.every(id=>allWakes.some(item=>item.wakeId===id&&item.leaseEpoch===task.leaseEpoch&&item.state==='acked'))
        ||allWakes.some(item=>item.state!=='acked')||!ingressTimestamp(release.task.updatedAt,false)||Date.parse(release.task.updatedAt)<Date.parse(task.lastDecision.at)
        ||typeof a.resultEntryId!=='string'||!a.resultEntryId||!(/^[a-f0-9]{64}$/).test(a.journalDigest))fail('TASK_HISTORICAL_CLOSE_UNPROVEN')
      assertClear(task.taskId)
      // Persist the old terminal state without emitting a new business event.
      task.status='completed'
      task.completion={summary:task.lastDecision.summary,result:task.lastDecision,at:release.task.updatedAt,commandId,instructionIds:[],runSequence:task.runSequence,
        contextRevision:task.contextRevision??0,requirementRevision:task.requirementRevision,controlRevision:task.controlRevision,leaseEpoch:task.leaseEpoch,
        historical:{decisionId,ackId,drainId,resultEntryId:a.resultEntryId,journalDigest:a.journalDigest}}
      put('dynamic_tasks',task)
      return changed({task})
    }
    if (kind === 'task.complete') {
      const task = currentTask(a.binding)
      // A peer message enqueued before the terminal commit belongs to the
      // active task. After the commit, task.peer.send rejects this target.
      if(wakes(task.taskId).some(item=>item.kind==='task.peer.message'&&item.state==='pending'
        &&item.payload.targetRequirementRevision===task.requirementRevision))fail('TASK_PEER_INPUT_PENDING')
      const milestone=currentTaskMilestone(task)
      if(taskMilestonePending(task,id=>get('dynamic_notifications',id,true))
        ||milestone&&!milestone.notificationId&&!['blocked','wait'].includes(a.result?.action))fail('TASK_MILESTONE_REQUIRED')
      if (task.humanRequests?.some(item => item.status === 'waiting-reply')) fail('DYNAMIC_HUMAN_RESPONSE_REQUIRED')
      if (task.dialogue?.some(item => !item.reply&&!item.replyError)) fail('DYNAMIC_TASK_DIALOGUE_PENDING')
      if(Object.hasOwn(task,'technicalFailure'))task.technicalFailure=null
      if (execs(task.taskId).some(execution => (execution.feedback ?? []).some(item => !item.consumedAt && currentFeedback(execution, item)
        && item.requirementRevision === task.requirementRevision && item.controlRevision === task.controlRevision))) fail('DYNAMIC_EXECUTION_FEEDBACK_PENDING')
      assertClear(task.taskId)
      const instructionIds = []
      task.status = 'completed'; task.completion = { summary: text(a.summary, 'summary'), result: a.result ?? null, at: stamp,
        commandId, instructionIds, runSequence: task.runSequence, contextRevision: task.contextRevision ?? 0,
        requirementRevision: task.requirementRevision, controlRevision: task.controlRevision, leaseEpoch: task.leaseEpoch }
      for (const request of task.humanRequests ?? []) if (request.status === 'waiting-reply') { request.status = 'superseded'; request.supersededAt = stamp }
      task.providerRecovery = null
      saveTask(task)
      let notification = null
      if (a.notification !== undefined && a.notification !== null) {
        const id = `completion:${task.taskId}:${task.requirementRevision}`
        notification = { id, notificationId: id, kind: 'completion', taskId: task.taskId, requirementRevision: task.requirementRevision, state: 'prepared',
          payload: clone(a.notification), createdAt: stamp, updatedAt: stamp }
        put('dynamic_notifications', notification)
      }
      return changed({ task, notification })
    }
    if (kind === 'execution.dispatch') {
      const task = currentTask(a.binding)
      assertRestartRecoveryDispatch(task, a)
      assertNoLegacy(task.taskId)
      const key = text(a.key, 'key')
      if (a.definition?.executionBackend !== undefined && !['dsh', 'claude-code'].includes(a.definition.executionBackend)) fail('TASK_EXECUTION_BACKEND_INVALID')
      const prior = execs(task.taskId).find(item => item.key === key)
      const keys = resourceCatalog.keys(a.resourceKeys, !prior || prior.resourcePhase !== undefined)
      const payload = { prompt: text(a.prompt, 'prompt'), input: a.input ?? {}, definition: a.definition ?? null,
        resourceKeys: keys, resourcePhase: resourceCatalog.phase(a.resourcePhase ?? (prior && prior.resourcePhase === undefined ? resourceCatalog.executionPhase(prior) : undefined), keys) }
      const dispatchDigest = digest({ requirementRevision: task.requirementRevision, controlRevision: task.controlRevision, ...payload })
      if (prior) {
        if (!resourceRequestMatches(prior.dispatchDigest, { requirementRevision: task.requirementRevision, controlRevision: task.controlRevision, ...payload }, prior)) fail('DYNAMIC_DISPATCH_KEY_CONFLICT')
        return changed({ execution: prior })
      }
      const executionId = a.executionId ?? randomUUID()
      if (get('dynamic_executions', executionId, true)) fail('DYNAMIC_EXECUTION_EXISTS')
      const instructionScope = inputScope(task, 1)
      const execution = { id: executionId, executionId, taskId: task.taskId, key, ...clone(payload), instructionScope, instructionIds: instructionScope.instructionIds, title: executionSessionTitle({ input: payload.input, key }), dispatchDigest, inputDigest: digest(payload.input),
        requirementRevision: task.requirementRevision, controlRevision: task.controlRevision, sessionId: `task-execution-${randomUUID()}`,
        ...(payload.definition?.executionBackend === 'claude-code' ? { claudeSessionMode: 'interactive-team-v1' } : {}),
        status: 'queued', inputVersion: 1, inputHistory: [], results: [], leaseEpoch: 0, sessionBound: false, drained: true, cancelRequested: false, createdAt: stamp, updatedAt: stamp,
        runTiming: { recorded: true, elapsedMs: 0, startedAt: null }, timeline: { version: 1, complete: true, segments: [] } }
      put('dynamic_executions', execution)
      return changed({ execution })
    }
    if (kind === 'execution.continue') {
      const task = currentTask(a.binding), execution = get('dynamic_executions', a.executionId)
      assertRestartRecoveryDispatch(task, a)
      if (execution.taskId !== task.taskId) fail('DYNAMIC_EXECUTION_SCOPE_INVALID')
      if (taskHumanWait(task, execution.executionId)) fail('DYNAMIC_HUMAN_RESPONSE_REQUIRED')
      if (!execution.drained || execution.leaseEpoch === 0) fail('DYNAMIC_EXECUTION_BUSY')
      const replyClaimed = wakes(task.taskId).some(item => item.kind === 'human.responded' && item.state === 'claimed' && item.leaseEpoch === task.leaseEpoch)
      if (execution.providerRecovery?.nextAttemptAt && !replyClaimed) fail('DYNAMIC_EXECUTION_RECOVERY_PENDING')
      assertNoLegacy(task.taskId)
      if (a.definition?.recoveryReadOnly !== true && ops(task.taskId).some(item => item.executionId === execution.executionId && operationBlocksRecovery(item))) fail('DYNAMIC_OPERATION_UNRESOLVED')
      const key = text(a.key, 'key')
      const previous = (execution.continuations ?? []).find(item => item.key === key)
      const keys = a.resourceKeys === undefined ? resourceKeys(previous?.resourceKeys ?? execution.resourceKeys) : resourceCatalog.keys(a.resourceKeys, !previous || previous.resourcePhase !== undefined)
      const payload = { prompt: text(a.prompt, 'prompt'), input: a.input ?? {}, resourceKeys: keys,
        resourcePhase: resourceCatalog.phase(a.resourcePhase ?? resourceCatalog.executionPhase(previous ?? execution), keys) }
      const continuationDigest = digest({ ...payload, requirementRevision: task.requirementRevision, controlRevision: task.controlRevision })
      if (previous) {
        if (!resourceRequestMatches(previous.digest, { ...payload, requirementRevision: task.requirementRevision, controlRevision: task.controlRevision }, previous)) fail('DYNAMIC_DISPATCH_KEY_CONFLICT')
        return changed({ execution })
      }
      if ((digest(payload.resourceKeys) !== digest(resourceKeys(execution.resourceKeys)) || payload.resourcePhase !== resourceCatalog.executionPhase(execution)) && (execution.resourceLease
        || ops(execution.taskId).some(operation => operation.executionId === execution.executionId && operationBlocksRecovery(operation)))) fail('DYNAMIC_EXECUTION_RESOURCES_HELD')
      if (execution.result?.payload.error?.code === 'EXECUTION_PROVIDER_TRANSIENT' && execution.providerRecovery?.exhausted) {
        if (Date.parse(stamp) < Date.parse(execution.providerRecovery.retryNotBefore)) fail('DYNAMIC_PROVIDER_COOLDOWN_REQUIRED')
        execution.providerRecovery.coldAttempts = (execution.providerRecovery.coldAttempts ?? 0) + 1
      }
      execution.inputHistory.push({ inputVersion: execution.inputVersion, inputDigest: execution.inputDigest,
        requirementRevision: execution.requirementRevision, controlRevision: execution.controlRevision, instructionScope: clone(execution.instructionScope) })
      if (execution.result) execution.results.push(execution.result)
      execution.result = null; execution.progressReview = null; execution.inputVersion++; execution.inputDigest = digest(payload.input)
      execution.instructionScope = inputScope(task, execution.inputVersion)
      execution.instructionIds = execution.instructionScope.instructionIds
      execution.title ||= executionSessionTitle(execution)
      execution.prompt = payload.prompt; execution.input = clone(payload.input)
      execution.resourceKeys = payload.resourceKeys
      execution.resourcePhase = payload.resourcePhase
      if (execution.providerRecovery) execution.providerRecovery = { ...execution.providerRecovery, nextAttemptAt: null, nextReviewAt: null, activeInputVersion: null }
      execution.definition = { ...execution.definition, recoveryReadOnly: a.definition?.recoveryReadOnly === true }
      execution.requirementRevision = task.requirementRevision; execution.controlRevision = task.controlRevision
      execution.cancelRequested = false; execution.status = 'queued'; execution.updatedAt = stamp
      execution.continuations = [...(execution.continuations ?? []), { key, digest: continuationDigest, inputVersion: execution.inputVersion, resourceKeys: payload.resourceKeys, resourcePhase: payload.resourcePhase }]
      put('dynamic_executions', execution); return changed({ execution })
    }
    if (kind === 'execution.retry-provider') {
      const execution = boundExecution(a.binding)
      const task = get('dynamic_tasks', execution.taskId)
      if (!execution.drained || execution.recovering || !executionCurrent(execution)
        || execution.status !== 'queued' || !execution.providerRecovery?.nextAttemptAt || taskHumanWait(task, execution.executionId)) fail('DYNAMIC_EXECUTION_NOT_CURRENT')
      if (wakes(task.taskId).some(item => item.kind === 'human.responded' && item.state !== 'acked')) fail('DYNAMIC_OWNER_INPUT_PENDING')
      assertNoLegacy(task.taskId)
      if (ops(task.taskId).some(item => item.executionId === execution.executionId && operationBlocksRecovery(item))) fail('DYNAMIC_OPERATION_UNRESOLVED')
      if (Date.parse(stamp) < Date.parse(execution.providerRecovery.nextAttemptAt)) fail('DYNAMIC_EXECUTION_RETRY_NOT_DUE')
      execution.inputHistory.push({ inputVersion: execution.inputVersion, inputDigest: execution.inputDigest,
        requirementRevision: execution.requirementRevision, controlRevision: execution.controlRevision, instructionScope: clone(execution.instructionScope) })
      execution.results.push(execution.result)
      execution.result = null; execution.progressReview = null; execution.inputVersion++
      execution.instructionScope = inputScope(task, execution.inputVersion)
      execution.instructionIds = execution.instructionScope.instructionIds
      execution.status = 'queued'; execution.providerRecovery.nextAttemptAt = null
      execution.providerRecovery.activeInputVersion = execution.inputVersion
      execution.updatedAt = stamp; put('dynamic_executions', execution)
      return changed({ execution })
    }
    if (kind === 'execution.review-provider') {
      const execution = boundExecution(a.binding)
      const task = get('dynamic_tasks', execution.taskId)
      // 复核只唤醒当前统筹，不接纳旧需求的执行结果或自动重跑旧输入。
      if (!execution.drained || execution.recovering || task.archivedAt || task.status !== 'active' || task.control !== 'active'
        || execution.controlRevision !== task.controlRevision || execution.cancelRequested || execution.status !== 'failed'
        || !execution.providerRecovery?.nextReviewAt || taskHumanWait(task, execution.executionId)) fail('DYNAMIC_EXECUTION_NOT_CURRENT')
      if (Date.parse(stamp) < Date.parse(execution.providerRecovery.nextReviewAt)) fail('DYNAMIC_EXECUTION_RETRY_NOT_DUE')
      if (ops(task.taskId).some(item => item.executionId === execution.executionId && operationBlocksRecovery(item))) fail('DYNAMIC_OPERATION_UNRESOLVED')
      const reviews = (execution.providerRecovery.reviewAttempts ?? 0) + 1
      if (reviews > 3) fail('DYNAMIC_PROVIDER_REVIEW_LIMIT')
      execution.providerRecovery.reviewAttempts = reviews
      execution.providerRecovery.nextReviewAt = reviews < 3 ? new Date(Date.parse(stamp) + [1_800_000, 3_600_000][reviews - 1]).toISOString() : null
      execution.providerRecovery.reviewedAt = stamp
      execution.result.recovery = { ...execution.result.recovery, decision: 'review-ready', reviewAttempts: reviews, nextReviewAt: execution.providerRecovery.nextReviewAt }
      put('dynamic_executions', execution)
      const wakeId = wake(execution.taskId, 'execution.provider.review', { executionId: execution.executionId,
        reviewedAt: stamp, retryNotBefore: execution.providerRecovery.retryNotBefore,
        executionRequirementRevision: execution.requirementRevision, requirementRevision: task.requirementRevision,
        instruction: '通用模型/传输故障的冷却已结束，以本事件reviewedAt及retryNotBefore为准。先核对原失败、当前需求、操作账和恢复条件；需求版本变化时必须重新判断原小目标是否适用，再用原executionId受管续办当前要求，不自动重跑旧输入。不重放成功或未知效果；不得仅因短重试耗尽要求人工恢复服务。' }, `wake:${commandId}`)
      return changed({ execution, wakeId })
    }
    if (kind === 'execution.provider-recovery-blocked') {
      const execution = boundExecution(a.binding)
      if (!execution.providerRecovery?.nextAttemptAt && !execution.providerRecovery?.nextReviewAt) fail('DYNAMIC_EXECUTION_NOT_CURRENT')
      execution.providerRecovery.blocked = { code: text(a.code, 'code'), at: stamp }
      execution.providerRecovery.nextAttemptAt = null
      execution.providerRecovery.nextReviewAt = null
      execution.result.recovery = { ...execution.result.recovery, decision: 'blocked', blocked: clone(execution.providerRecovery.blocked), nextAttemptAt: null }
      execution.status = 'failed'; execution.updatedAt = stamp
      put('dynamic_executions', execution)
      const wakeId = wake(execution.taskId, 'execution.recovery.blocked', { executionId: execution.executionId, code: a.code,
        instruction: '自动恢复证据未通过核验，原始失败与效果记录保留。先调查原生终态、会话归属或未知效果，不重放操作，不据此推断凭据失效。' }, `wake:${commandId}`)
      return changed({ execution, wakeId })
    }
    if (kind === 'execution.progressReviewed') {
      const execution = get('dynamic_executions', text(a.executionId, 'executionId'))
      if (execution.inputVersion !== a.inputVersion || execution.leaseEpoch !== a.leaseEpoch || execution.inputDigest !== a.inputDigest) fail('DYNAMIC_EXECUTION_LEASE_STALE')
      if (execution.status !== 'running' || execution.drained || execution.recovering || execution.cancelRequested || !executionCurrent(execution)) fail('DYNAMIC_EXECUTION_NOT_CURRENT')
      const observation = record(a.observation)
      if (!Number.isSafeInteger(observation.lastSequence) || observation.lastSequence < -1
        || !Number.isSafeInteger(observation.newEventCount) || observation.newEventCount < 0 || typeof observation.changed !== 'boolean'
        || observation.lastActivityAt !== null && (typeof observation.lastActivityAt !== 'string' || !Number.isFinite(Date.parse(observation.lastActivityAt)))
        || observation.readError !== undefined && (typeof observation.readError !== 'string' || !observation.readError.trim())) fail('DYNAMIC_ARGUMENT_INVALID')
      execution.progressReview = { checkedAt: stamp, lastSequence: observation.lastSequence, lastActivityAt: observation.lastActivityAt,
        newEventCount: observation.newEventCount, changed: observation.changed, ...(observation.readError === undefined ? {} : { readError: observation.readError }) }
      put('dynamic_executions', execution)
      const wakeId = wake(execution.taskId, 'execution.progress.review', { executionId: execution.executionId, inputVersion: execution.inputVersion,
        leaseEpoch: execution.leaseEpoch, lastSequence: observation.lastSequence,
        instruction: '对照最新整体目标、范围、验收条件和受托目标核查实际行动；首次确认偏离即纠偏，跟进先前反馈的实际落实。保存方向判断、依据及下一必要结果，不能只复述运行状态。' }, `wake:${commandId}`)
      return changed({ execution, wakeId })
    }
    if (kind === 'execution.claim') {
      const execution = get('dynamic_executions', a.executionId)
      assertNoLegacy(execution.taskId)
      if (execution.result || execution.providerRecovery?.nextAttemptAt) fail('DYNAMIC_EXECUTION_RECOVERY_PENDING')
      if (!execution.drained || terminalExecutions.has(execution.status)) fail('DYNAMIC_EXECUTION_BUSY')
      if (!executionCurrent(execution)) fail('DYNAMIC_EXECUTION_NOT_CURRENT')
      if (!execution.definition?.recoveryReadOnly && ops(execution.taskId).some(item => item.executionId === execution.executionId && ['starting','unknown'].includes(item.state) && operationBlocksRecovery(item))) fail('DYNAMIC_OPERATION_UNRESOLVED')
      // 同一事务全取或全不取，禁止持有部分资源后等待另一部分。
      const keys = resourceKeys(execution.resourceKeys)
      resourceCatalog.phase(resourceCatalog.executionPhase(execution), keys)
      lock(keys, executionHolder(execution))
      if (keys.length) execution.resourceLease ??= { acquiredAt: stamp }
      execution.leaseEpoch++; execution.status = 'running'; execution.drained = false; execution.recovering = false
      // Legacy history stays explicitly incomplete; collect only this new, observed lease.
      execution.timeline ??= { version: 1, complete: false, segments: [] }
      execution.timeline.segments.push({ startedAt: stamp, endedAt: null, state: 'running', activity: executionSessionTitle(execution),
        inputVersion: execution.inputVersion, leaseEpoch: execution.leaseEpoch })
      if (execution.runTiming?.recorded) execution.runTiming.startedAt = stamp
      execution.updatedAt = stamp; put('dynamic_executions', execution)
      return { result: { execution, binding: executionBinding(execution) }, dispatchEligible: true }
    }
    if (kind === 'execution.progressReported') {
      const execution = boundExecution(a.binding)
      if (execution.drained || execution.status !== 'running' || !executionCurrent(execution)) fail('DYNAMIC_EXECUTION_NOT_CURRENT')
      const summary = text(a.summary, 'summary').trim(), evidence = array(a.evidence)
      if (summary.length > 2000 || evidence.length > 4 || evidence.some(item => typeof item !== 'string' || !item.trim() || item.length > 512)) fail('DYNAMIC_EXECUTION_PROGRESS_INVALID')
      if (a.activity !== undefined && (typeof a.activity !== 'string' || !a.activity.trim() || a.activity.length > 120)) fail('DYNAMIC_EXECUTION_PROGRESS_INVALID')
      if (a.plan !== undefined && (typeof a.plan !== 'string' || !a.plan.trim() || a.plan.length > 4000)) fail('DYNAMIC_EXECUTION_PROGRESS_INVALID')
      const sequence = integer(a.sequence, 'sequence')
      if (execution.stageProgress?.inputVersion === execution.inputVersion && execution.stageProgress?.leaseEpoch === execution.leaseEpoch && sequence <= execution.stageProgress.sequence) fail('DYNAMIC_EXECUTION_PROGRESS_STALE')
      const plan = a.plan?.trim() ?? (execution.stageProgress?.inputVersion === execution.inputVersion ? execution.stageProgress.plan : undefined)
      const report = { summary, evidence: clone(evidence), ...(a.activity === undefined ? {} : { activity: a.activity.trim() }), ...(plan === undefined ? {} : { plan }), sequence, recordedAt: stamp, inputVersion: execution.inputVersion,
        leaseEpoch: execution.leaseEpoch, requirementRevision: execution.requirementRevision, controlRevision: execution.controlRevision }
      execution.stageProgress = report
      // A result summary describes the past, so never use it to infer a timed activity.
      // Only an explicit current activity starts a new segment at the Host timestamp.
      if (a.activity !== undefined) {
        const segment = execution.timeline?.segments.at(-1)
        if (segment?.state === 'running' && segment.activity !== a.activity.trim()) {
          if (Date.parse(stamp) >= Date.parse(segment.startedAt)) { segment.endedAt = stamp; segment.state = 'closed' }
          else { segment.state = 'unknown'; execution.timeline.complete = false }
          execution.timeline.segments.push({ startedAt: stamp, endedAt: null, state: 'running', activity: a.activity.trim(),
            inputVersion: execution.inputVersion, leaseEpoch: execution.leaseEpoch })
        }
      }
      put('dynamic_executions', execution)
      const wakeId = wake(execution.taskId, 'execution.stage.progress', { executionId: execution.executionId, ...report }, `execution-stage:${commandId}`)
      supersedePendingProgress(execution, wakeId, ['execution.stage.progress'])
      return changed({ execution, wakeId })
    }
    if (kind === 'execution.sessionBound' || kind === 'execution.drainFailed' || kind === 'execution.drained' || kind === 'execution.result' || kind === 'execution.cancel') {
      const execution = kind === 'execution.cancel' && a.binding?.kind === 'task-session' ? (() => {
        const task = currentTask(a.binding, { active: false }); const item = get('dynamic_executions', a.executionId)
        if (item.taskId !== task.taskId) fail('DYNAMIC_EXECUTION_SCOPE_INVALID'); return item
      })() : boundExecution(a.binding)
      if (kind === 'execution.sessionBound') execution.sessionBound = true
      if (kind === 'execution.drainFailed') {
        record(a.error); text(a.error.code)
        if (execution.drained || execution.leaseEpoch < 1) fail('DYNAMIC_EXECUTION_NOT_CURRENT')
        execution.recovering = true
        execution.drainFailure = { error: clone(a.error), leaseEpoch: execution.leaseEpoch, inputVersion: execution.inputVersion, recordedAt: stamp }
      }
      if (kind === 'execution.cancel') { execution.cancelRequested = true; if (execution.drained) execution.status = 'cancelled' }
      if (kind === 'execution.drained') {
        if (a.maintenanceDrainAudit !== undefined) {
          const proof = record(a.maintenanceDrainAudit)
          if (!execution.recovering || !execution.cancelRequested || !execution.drainFailure || proof.kind !== 'native-maintenance-drain'
            || !matchesExecutionBinding(execution, proof.binding) || proof.noReplay !== true || proof.partialEffectsPossible !== true
            || proof.processesExited !== true || !proof.proposalDigest || !proof.evidenceDigest || !proof.nativeLogDigest
            || !Number.isFinite(Date.parse(proof.observedAt))) fail('DYNAMIC_EXECUTION_MAINTENANCE_UNPROVEN')
          for (const ref of array(proof.pendingOperations)) {
            const operation = get('dynamic_operations', ref.operationId)
            if (operation.state !== 'unknown' || operation.taskId !== execution.taskId || operation.executionId !== execution.executionId
              || digest(operation) !== ref.operationDigest) fail('DYNAMIC_EXECUTION_MAINTENANCE_UNPROVEN')
          }
          execution.recoveryDrainAudit = { ...clone(proof), recordedAt: stamp }
        }
        if (a.isolationAuditRefs !== undefined) {
          const refs = array(a.isolationAuditRefs)
          if (!refs.length || new Set(refs.map(item => item.operationId)).size !== refs.length || refs.some(ref => {
            const operation = get('dynamic_operations', ref.operationId, true)
            return !operation || operation.executionId !== execution.executionId || operation.taskId !== execution.taskId
              || operation.dispatchBinding?.sessionId !== execution.sessionId || !hasRestartIsolation(operation)
              || digest(operation.recoverySettlement) !== ref.auditDigest
          })) fail('DYNAMIC_OPERATION_EVIDENCE_INSUFFICIENT')
          execution.recoveryDrainAudit = { kind: 'host-restart-isolated', refs: clone(refs), recordedAt: stamp }
        }
        const wasDrained = execution.drained
        stopExecutionTiming(execution, stamp)
        execution.drained = true; execution.recovering = false
        if (execution.drainFailure?.leaseEpoch === execution.leaseEpoch) execution.drainFailure.recoveredAt ??= stamp
        if (execution.cancelRequested && !terminalExecutions.has(execution.status)) execution.status = 'cancelled'
        else if (execution.status === 'running' && !execution.result) execution.status = 'queued'
        // An Owner may already have consumed the result while native drain was
        // still pending. Preserve that result wake and give the proven drain a
        // stable follow-up; an unclaimed result will read the drained state itself.
        const resultWake = get('dynamic_wakes', `execution-result:${execution.executionId}:${execution.inputVersion}`, true)
        if (!wasDrained && execution.result?.current && terminalExecutions.has(execution.status) && executionCurrent(execution)
          && resultWake && resultWake.state !== 'pending')
          wake(execution.taskId, 'execution.result', { executionId: execution.executionId, current: true, drained: true },
            `execution-drained:${execution.executionId}:${execution.inputVersion}`)
      }
      if (kind === 'execution.result') {
        if (!a.error && (a.feedbackVersion ?? 0) !== (execution.feedback ?? []).filter(item => currentFeedback(execution, item)).length) fail('DYNAMIC_EXECUTION_FEEDBACK_PENDING')
        if (!a.error && (execution.feedback ?? []).some(item => currentFeedback(execution, item) && !item.consumedAt)) fail('DYNAMIC_EXECUTION_FEEDBACK_PENDING')
        const payload = { output: a.output ?? null, error: a.error ?? null }
        if (execution.result && digest(execution.result.payload) !== digest(payload)) fail('DYNAMIC_EXECUTION_RESULT_CONFLICT')
        if (!execution.result) {
          stopExecutionTiming(execution, stamp)
          const current = executionCurrent(execution)
          execution.result = { payload, current, requirementRevision: execution.requirementRevision, controlRevision: execution.controlRevision,
            leaseEpoch: execution.leaseEpoch, inputVersion: execution.inputVersion,
            instructionScope: clone(execution.instructionScope), receivedAt: stamp }
          execution.status = current ? a.error ? 'failed' : 'succeeded' : 'stale'
          // Only native terminal evidence can admit provider recovery. Preserve the
          // original failure and successful effects; unresolved operations go to reconciliation.
          const terminal = a.error?.terminal
          const recoverable = current && a.error?.code === 'EXECUTION_PROVIDER_TRANSIENT'
            && terminal?.sessionId === execution.sessionId && terminal.inputVersion === execution.inputVersion
            && terminal.reason === 'error' && Number.isSafeInteger(terminal.endSeq) && terminal.endSeq >= 0
            && execution.sessionBound && !ops(execution.taskId).some(item => item.executionId === execution.executionId && operationBlocksRecovery(item))
            && !taskHumanWait(get('dynamic_tasks', execution.taskId), execution.executionId)
          const attempts = execution.providerRecovery?.attempts ?? 0
          if (recoverable && attempts < 3) {
            execution.status = 'queued'
            execution.providerRecovery = { attempts: attempts + 1, nextAttemptAt: new Date(Date.parse(stamp) + 5000 * 2 ** attempts).toISOString(),
              failureInputVersion: execution.inputVersion, terminal: clone(terminal) }
          } else {
            if (recoverable) {
              const coldAttempts = execution.providerRecovery?.coldAttempts ?? 0
              const reviewAttempts = execution.providerRecovery?.reviewAttempts ?? 0
              const retryNotBefore = new Date(Date.parse(stamp) + [600_000, 1_800_000, 3_600_000][Math.min(Math.max(coldAttempts, reviewAttempts), 2)]).toISOString()
              execution.providerRecovery = { ...execution.providerRecovery, exhausted: true, nextAttemptAt: null, coldAttempts, retryNotBefore,
                terminal: clone(terminal), nextReviewAt: reviewAttempts < 3 && coldAttempts < 3 ? retryNotBefore : null }
            }
            const resultWakeId = wake(execution.taskId, 'execution.result', { executionId: execution.executionId, current }, `execution-result:${execution.executionId}:${execution.inputVersion}`)
            supersedePendingProgress(execution, resultWakeId, ['execution.stage.progress', 'execution.progress.review'])
          }
          if (a.error?.phase === 'provider') execution.result.recovery = { decision: execution.providerRecovery?.nextAttemptAt ? 'scheduled'
            : recoverable ? 'exhausted' : 'not-admitted', attempts: execution.providerRecovery?.attempts ?? 0,
            maxAttempts: 3, nextAttemptAt: execution.providerRecovery?.nextAttemptAt ?? null,
            coldAttempts: execution.providerRecovery?.coldAttempts ?? 0, retryNotBefore: execution.providerRecovery?.retryNotBefore ?? null,
            reviewAttempts: execution.providerRecovery?.reviewAttempts ?? 0,
            nextReviewAt: execution.providerRecovery?.nextReviewAt ?? null }
          if (!a.error && execution.providerRecovery) {
            execution.result.recovery = { decision: 'recovered', attempts: execution.providerRecovery.attempts, maxAttempts: 3, nextAttemptAt: null }
            execution.providerRecovery = null
          }
        }
      }
      execution.updatedAt = stamp; put('dynamic_executions', execution)
      releaseExecution(execution.executionId)
      return changed({ execution: get('dynamic_executions', execution.executionId), current: execution.result?.current ?? executionCurrent(execution) })
    }
    if (kind === 'operation.prepare') {
      const task = assertScope(a.binding)
      assertNoLegacy(task.taskId)
      const key = text(a.key, 'key'), definition = clone(record(a.definition))
      if (definition.commandDigest && ops(task.taskId).some(operation => hasRestartIsolation(operation)
        && operation.definition.toolName === definition.toolName && operation.recoverySettlement.proof.commandDigest === definition.commandDigest))
        fail('DYNAMIC_ISOLATED_OPERATION_REPLAY_FORBIDDEN')
      const keys = resourceKeys(a.resourceKeys)
      const execution = a.binding.executionId ? get('dynamic_executions', a.binding.executionId) : null
      const restartPending = restartRecoveryPending(task)
      if (restartPending.length && !(execution?.definition?.recoveryReadOnly === true && restartPending.includes(execution.input?.readbackOperationId))) fail('DYNAMIC_RESTART_RECOVERY_READ_ONLY')
      assertOperationResources(execution, keys)
      const specificationDigest = digest({ definition, resourceKeys: keys, requirementRevision: task.requirementRevision, controlRevision: task.controlRevision })
      const prior = ops(task.taskId).find(item => item.key === key)
      if (prior) {
        if (prior.specificationDigest !== specificationDigest) fail('DYNAMIC_OPERATION_KEY_CONFLICT')
        return changed({ operation: prior })
      }
      const operationId = a.operationId ?? randomUUID()
      if (get('dynamic_operations', operationId, true)) fail('DYNAMIC_OPERATION_EXISTS')
      const operation = { id: operationId, operationId, taskId: task.taskId, executionId: a.binding.executionId ?? null,
        key, definition, resourceKeys: keys, ...(execution?.resourceKeys?.length ? { resourceHolder: executionHolder(execution) } : {}), specificationDigest, requirementRevision: task.requirementRevision, controlRevision: task.controlRevision,
        ownerBinding: clone(a.binding), state: 'prepared', authorizationRef: a.authorizationRef ?? null, createdAt: stamp, updatedAt: stamp }
      put('dynamic_operations', operation); return changed({ operation })
    }
    if (kind === 'operation.cancelPrepared') {
      const operation = get('dynamic_operations', a.operationId)
      if (digest(record(a.binding)) !== digest(operation.ownerBinding) || text(a.key, 'key') !== operation.key) fail('DYNAMIC_OPERATION_SCOPE_STALE')
      if (operation.state === 'cancelled') return changed({ operation })
      if (operation.state !== 'prepared') fail('DYNAMIC_OPERATION_ALREADY_DISPATCHED')
      operation.state = 'cancelled'; operation.result = { notDispatched: true, reason: text(a.reason, 'reason') }; operation.updatedAt = stamp
      put('dynamic_operations', operation)
      releaseOperation(operation)
      wake(operation.taskId, 'operation.not_dispatched', { operationId: operation.operationId }, `wake:${commandId}`)
      return changed({ operation })
    }
    if (kind === 'operation.start') {
      const task = assertScope(a.binding), operation = get('dynamic_operations', a.operationId)
      if (operation.taskId !== task.taskId || operation.executionId !== (a.binding.executionId ?? null)
        || operation.requirementRevision !== task.requirementRevision || operation.controlRevision !== task.controlRevision) fail('DYNAMIC_OPERATION_SCOPE_STALE')
      assertNoLegacy(task.taskId)
      if (operation.state !== 'prepared') return changed({ operation })
      assertOperationResources(a.binding.executionId ? boundExecution(a.binding) : null, resourceKeys(operation.resourceKeys))
      if (operation.resourceHolder) {
        const execution = boundExecution(a.binding)
        if (!execution.resourceLease || digest(heldKeys(operation.resourceHolder)) !== digest(resourceKeys(execution.resourceKeys))) fail('DYNAMIC_RESOURCE_INVARIANT')
        // 升级后发现多个旧别名持有者时保留双方记录，但不能继续产生相冲突的新效果。
        lock(execution.resourceKeys, operation.resourceHolder)
      } else lock(operation.resourceKeys, operation.operationId)
      operation.state = 'starting'; operation.dispatchBinding = clone(a.binding); operation.updatedAt = stamp
      put('dynamic_operations', operation)
      return { result: { operation }, dispatchEligible: true }
    }
    if (kind === 'operation.job') {
      const operation = get('dynamic_operations', a.operationId), job = record(a.job)
      if (digest(a.binding) !== digest(operation.dispatchBinding ?? {}) || job.owner !== operation.ownerBinding.sessionId
        || !['starting', 'unknown'].includes(operation.state) || typeof job.jobId !== 'string'
        || !['running', 'stopping', 'completed', 'failed', 'killed'].includes(job.status)
        || operation.job && (operation.job.jobId !== job.jobId || operation.job.startedAt !== job.startedAt)) fail('DYNAMIC_JOB_RECEIPT_INVALID')
      if (operation.job && ['completed','failed','killed'].includes(operation.job.status) && digest(operation.job) !== digest(job)) fail('DYNAMIC_JOB_RECEIPT_INVALID')
      operation.job = clone(job); operation.updatedAt = stamp; put('dynamic_operations', operation)
      return changed({ operation })
    }
    if (kind === 'operation.reconcile-web-read' || kind === 'operation.reconcile-file-precondition' || kind === 'operation.reconcile-job-read') {
      const task = currentTask(a.binding), operation = get('dynamic_operations', a.operationId), proof = record(a.proof)
      const execution = get('dynamic_executions', operation.executionId)
      const filePrecondition = kind === 'operation.reconcile-file-precondition'
      const jobRead = kind === 'operation.reconcile-job-read'
      if (operation.taskId !== task.taskId || operation.state !== 'unknown' || digest(operation) !== proof.operationDigest
        || proof.kind !== (jobRead ? 'native-job-read-missing' : filePrecondition ? 'native-file-precondition-failed' : 'native-web-read-failed') || proof.operationId !== operation.operationId
        || proof.taskId !== task.taskId || proof.executionId !== execution.executionId || proof.sessionId !== execution.sessionId
        || !execution.drained || execution.recovering || operation.result?.isError !== true || operation.result.cancelled === true
        || proof.toolName !== operation.definition.toolName
        || (jobRead ? operation.definition.toolName !== 'job_output' || operation.definition.nativeJobRead !== undefined
          || operation.definition.effectClass !== 'unknown'
          || typeof proof.jobId !== 'string' || !proof.jobId || proof.noEffect !== true
          : filePrecondition ? !isNativeFilePrecondition(operation.definition.toolName, { code: proof.errorCode }) || proof.noEffect !== true
          || operation.result.errorCode && operation.result.errorCode !== proof.errorCode
          : !['web_fetch', 'web_search'].includes(operation.definition.toolName)
            || operation.definition.effectClass !== undefined && !['read', 'pure'].includes(operation.definition.effectClass))
        || proof.callId !== operation.result.callId || proof.resultDigest !== operation.result.resultDigest
        || proof.argumentsDigest !== operation.definition.argumentsDigest
        || !Number.isSafeInteger(proof.resultSequence) || proof.resultSequence < 0
        || !Number.isSafeInteger(proof.turnEndSequence) || proof.turnEndSequence <= proof.resultSequence) fail('DYNAMIC_OPERATION_EVIDENCE_INSUFFICIENT')
      const previousObservation = clone(operation)
      operation.state = 'failed'; operation.updatedAt = stamp
      operation.evidenceRef = `${jobRead ? 'native-job-read' : filePrecondition ? 'native-file-precondition' : 'native-web-read'}:${operation.operationId}:${digest(proof)}`
      operation.result = { reconciled: true, previousObservation, proof,
        ...(filePrecondition ? { noEffect: true, errorCode: proof.errorCode } : {}),
        ...(jobRead ? { noEffect: true } : {}),
        instruction: jobRead ? 'The original native job read rejected a missing job before reading output. Retain the failed receipt; do not replay the job or its producer command.'
          : filePrecondition ? 'The original file mutation was rejected before publication. Read the current file and correct the request within the original authorization. This is not success or automatic replay.'
          : 'The original web read returned an error and its native turn ended. This is not success and does not replay the request.' }
      put('dynamic_operations', operation); releaseOperation(operation)
      wake(task.taskId, 'operation.reconciled', { operationId: operation.operationId, state: 'failed' }, `wake:${commandId}`)
      return changed({ operation })
    }
    if (kind === 'operation.reconcile-stopped' || kind === 'operation.resolve-investigated-failure') {
      const investigated = kind === 'operation.resolve-investigated-failure'
      const task = investigated ? get('dynamic_tasks', a.taskId) : currentTask(a.binding)
      const operation = get('dynamic_operations', a.operationId), proof = record(a.proof)
      const execution = get('dynamic_executions', operation.executionId)
      if (investigated) {
        const source = get('dynamic_sources', a.operatorSourceId), request = task.humanRequests?.find(item => item.requestId === a.humanRequestId)
        if (typeof webActorId !== 'string' || !webActorId.trim() || source.channel !== 'web' || source.actorId !== webActorId || source.groupId !== task.groupId
          || task.status !== 'active' || task.control !== 'active' || !task.drained || task.recovering
          || source.requestIdentity?.humanRequestId !== a.humanRequestId
          || !source.requestIdentity.nativeFailureResolutions?.some(item => item.operationId === operation.operationId && item.expectedOperationDigest === proof.operationDigest)
          || request?.status !== 'waiting-reply' || request.audience !== 'operator'
          || request.requirementRevision !== task.requirementRevision || request.controlRevision !== task.controlRevision
          || task.requirementRevision !== a.expectedRequirementRevision || task.controlRevision !== a.expectedControlRevision)
          fail('DYNAMIC_OPERATION_OPERATOR_RESOLUTION_REQUIRED')
      }
      if (operation.taskId !== task.taskId || operation.state !== 'unknown' || digest(operation) !== proof.operationDigest
        || proof.kind !== (investigated ? 'native-investigated-failure' : 'legacy-host-drained-partial')
        || investigated && (operation.result?.isError !== true || operation.result.cancelled === true
          || proof.toolName !== operation.definition.toolName
          || !Number.isSafeInteger(proof.resultSequence) || proof.resultSequence < 0
          || !Number.isSafeInteger(proof.turnEndSequence) || proof.turnEndSequence <= proof.resultSequence) || proof.operationId !== operation.operationId
        || proof.taskId !== task.taskId || proof.executionId !== execution.executionId || proof.sessionId !== execution.sessionId
        || !execution.drained || execution.recovering || proof.partialEffectsPossible !== true
        || proof.callId !== operation.result?.callId || proof.resultDigest !== operation.result?.resultDigest
        || proof.argumentsDigest !== operation.definition.argumentsDigest || !Array.isArray(proof.observations) || !proof.observations.length
        || proof.observations.some(observation => {
          const readback = get('dynamic_executions', observation.executionId, true)
          return !readback || readback.taskId !== task.taskId || readback.sessionId !== observation.sessionId
            || !readback.drained || readback.recovering || readback.status !== 'succeeded'
            || readback.definition?.recoveryReadOnly !== true || readback.input?.readbackOperationId !== operation.operationId
            || readback.inputVersion !== observation.inputVersion
        })) fail('DYNAMIC_OPERATION_EVIDENCE_INSUFFICIENT')
      const previousObservation = clone(operation)
      operation.state = 'failed'; operation.updatedAt = stamp
      operation.evidenceRef = `${investigated ? 'native-investigated-failure' : 'host-stopped-readback'}:${operation.operationId}:${digest(proof)}`
      operation.result = { reconciled: true, partialEffectsPossible: true, previousObservation, proof,
        ...(investigated ? { operatorSourceId: a.operatorSourceId, humanRequestId: a.humanRequestId } : {}),
        instruction: investigated ? 'The original native call returned an error and its turn ended. Bound read-only investigation completed; partial effects remain possible. Retain the failed receipt and limitations. This is not success, noEffect, permission to replay, or authorization for new effects.' : 'The original operation was stopped and may have partial effects. Review the recorded readback before further work. This is not success or authorization to replay.' }
      put('dynamic_operations', operation); releaseOperation(operation)
      wake(task.taskId, 'operation.reconciled', { operationId: operation.operationId, state: 'failed', partialEffectsPossible: true }, `wake:${commandId}`)
      return changed({ operation })
    }
    if (kind === 'operation.record-restart-isolation') {
      const task = get('dynamic_tasks', a.taskId), operation = get('dynamic_operations', a.operationId), proof = record(a.proof)
      const execution = get('dynamic_executions', operation.executionId), source = get('dynamic_sources', a.operatorSourceId)
      const request = task.humanRequests?.find(item => item.requestId === a.humanRequestId)
      if (typeof webActorId !== 'string' || !webActorId.trim() || source.channel !== 'web' || source.actorId !== webActorId
        || source.groupId !== task.groupId || source.requestIdentity?.humanRequestId !== a.humanRequestId
        || !source.requestIdentity.nativeRestartResolutions?.some(item => item.operationId === operation.operationId && item.expectedOperationDigest === proof.operationDigest
          && item.expectedIsolationDigest === digest(proof.isolation))
        || task.status !== 'active' || task.control !== 'active' || !task.drained || task.recovering
        || request?.status !== 'waiting-reply' || request.audience !== 'operator'
        || request.requirementRevision !== task.requirementRevision || request.controlRevision !== task.controlRevision
        || a.expectedRequirementRevision !== task.requirementRevision || a.expectedControlRevision !== task.controlRevision)
        fail('DYNAMIC_OPERATION_OPERATOR_RESOLUTION_REQUIRED')
      if (operation.taskId !== task.taskId || operation.state !== 'unknown' || operation.recoveryReason !== 'host_restart'
        || operation.result != null || operation.recoverySettlement || digest(operation) !== proof.operationDigest
        || proof.kind !== 'native-host-restart-isolated' || proof.operationId !== operation.operationId
        || proof.taskId !== task.taskId || proof.executionId !== execution.executionId || proof.sessionId !== execution.sessionId
        || operation.dispatchBinding?.sessionId !== execution.sessionId || operation.job?.owner !== execution.sessionId
        || !['running', 'stopping'].includes(operation.job?.status) || operation.job.finishedAt !== undefined
        || !execution.drained && !execution.recovering || !['pwsh', 'bash'].includes(operation.definition?.toolName)
        || proof.argumentsDigest !== operation.definition.argumentsDigest || proof.exitStatus !== 'unknown'
        || proof.partialEffectsPossible !== true || proof.noReplay !== true || typeof proof.callId !== 'string'
        || !Number.isSafeInteger(proof.callSequence) || proof.callSequence < 0
        || !Number.isSafeInteger(proof.registeredSequence) || proof.registeredSequence <= proof.callSequence
        || !validIsolationReceipt(proof.isolation, isolationBinding(operation, proof.callId))
        || !Array.isArray(proof.observations) || !proof.observations.length
        || proof.observations.some(observation => {
          const readback = get('dynamic_executions', observation.executionId, true)
          return !readback || readback.taskId !== task.taskId || readback.sessionId !== observation.sessionId
            || readback.status !== 'succeeded' || !readback.drained || readback.recovering
            || readback.definition?.recoveryReadOnly !== true || readback.input?.readbackOperationId !== operation.operationId
            || readback.inputVersion !== observation.inputVersion || Date.parse(readback.updatedAt) < Date.parse(operation.updatedAt)
        })) fail('DYNAMIC_OPERATION_EVIDENCE_INSUFFICIENT')
      // This adds an audit decision, never an outcome, exit code or tool result.
      operation.recoverySettlement = { kind: 'host-restart-isolated', exitStatus: 'unknown', partialEffectsPossible: true,
        noReplay: true, operatorSourceId: a.operatorSourceId, humanRequestId: a.humanRequestId, recordedAt: stamp, proof: clone(proof) }
      if (!hasRestartIsolation(operation)) fail('DYNAMIC_OPERATION_EVIDENCE_INSUFFICIENT')
      put('dynamic_operations', operation); releaseOperation(operation)
      wake(task.taskId, 'operation.isolation-audited', { operationId: operation.operationId, state: 'unknown', exitStatus: 'unknown', noReplay: true }, `wake:${commandId}`)
      return changed({ operation })
    }
    if (kind === 'operation.reconcile-job') {
      const task = currentTask(a.binding), operation = get('dynamic_operations', a.operationId)
      if (operation.taskId !== task.taskId) fail('DYNAMIC_OPERATION_SCOPE_STALE')
      const job = operation.job, execution = get('dynamic_executions', operation.executionId)
      if (!execution.drained || execution.recovering || operation.state !== 'unknown' || !job || job.owner !== operation.ownerBinding.sessionId
        || !['completed','failed','killed'].includes(job.status) || !Number.isFinite(job.finishedAt)) fail('DYNAMIC_OPERATION_EVIDENCE_INSUFFICIENT')
      operation.state = job.cancelled === true ? 'cancelled' : job.status === 'completed' ? 'succeeded' : 'failed'
      operation.result = { jobReceipt: clone(job), previousObservation: clone(operation.result ?? null), reconciled: true, partialEffectsPossible: job.cancelled === true || job.status !== 'completed' }
      operation.evidenceRef = `native-job:${operation.operationId}:${digest(job)}`
      operation.updatedAt = stamp; put('dynamic_operations', operation); releaseOperation(operation)
      wake(task.taskId, 'operation.reconciled', { operationId: operation.operationId, state: operation.state }, `wake:${commandId}`)
      return changed({ operation })
    }
    if (kind === 'operation.settle' || kind === 'operation.reconcile') {
      const operation = get('dynamic_operations', a.operationId)
      if (!['succeeded','failed','unknown','cancelled'].includes(a.state)) fail('DYNAMIC_ARGUMENT_INVALID', 'state')
      if (kind === 'operation.reconcile') text(a.evidenceRef, 'evidenceRef')
      else {
        if (!a.binding || digest(a.binding) !== digest(operation.dispatchBinding ?? {})) fail('DYNAMIC_OPERATION_LEASE_STALE')
      }
      if (terminalOperations.has(operation.state)) {
        if (a.state !== operation.state || digest(a.result ?? null) !== digest(operation.result ?? null)) fail('DYNAMIC_OPERATION_RESULT_CONFLICT')
        return changed({ operation })
      }
      if (operation.state === 'prepared' || operation.state === 'unknown' && kind !== 'operation.reconcile') fail('DYNAMIC_OPERATION_RECONCILIATION_REQUIRED')
      operation.state = a.state; operation.result = a.result ?? null; operation.evidenceRef = a.evidenceRef ?? null; operation.updatedAt = stamp
      put('dynamic_operations', operation)
      if (terminalOperations.has(operation.state)) releaseOperation(operation)
      const execution = operation.executionId ? get('dynamic_executions', operation.executionId, true) : null
      // 当前原执行会消费普通工具回执；统筹在执行终态或明确进度事件醒来。
      // 未知效果、对账、独立操作及失去原消费方的迟到结果仍须可靠唤醒。
      const executionConsumesResult = kind === 'operation.settle' && ['succeeded', 'failed'].includes(operation.state)
        && matchesExecutionBinding(execution, operation.dispatchBinding) && execution.status === 'running'
        && !execution.drained && executionCurrent(execution)
      if (!executionConsumesResult) wake(operation.taskId, 'operation.result', { operationId: operation.operationId, state: operation.state }, `wake:${commandId}`)
      return changed({ operation })
    }
    if (kind === 'legacy.import') {
      const id = text(a.id, 'id')
      const prior = get('dynamic_legacy_blockers', id, true)
      if (prior) return changed({ blocker: prior })
      const blocker = { id, kind: a.kind ?? 'external-operation', taskId: a.taskId ?? null, source: text(a.source, 'source'),
        state: a.state ?? 'unknown', resourceKeys: a.resourceKeys ?? [], resolved: false, evidenceRef: a.evidenceRef ?? null, importedAt: stamp }
      put('dynamic_legacy_blockers', blocker); lock(blocker.resourceKeys, id); return changed({ blocker })
    }
    if (kind === 'legacy.resolve') {
      const item = get('dynamic_legacy_blockers', a.id)
      text(a.evidenceRef, 'evidenceRef')
      if (!['succeeded','failed','not_started'].includes(a.outcome)) fail('DYNAMIC_ARGUMENT_INVALID', 'outcome')
      item.resolved = true; item.evidenceRef = a.evidenceRef; item.outcome = a.outcome; item.resolvedAt = stamp
      put('dynamic_legacy_blockers', item); release(item.id); return changed({ blocker: item })
    }
    if (kind === 'notification.prepare') {
      if (a.kind === 'coordination') fail('INDEPENDENT_COORDINATION_RETIRED')
      const task = ['triage-reply','router-reply','schedule-reply','cross-channel-reply','platform-reply','topic-reply', 'fixed-topic-reply', 'routing-clarification'].includes(a.kind) ? null : get('dynamic_tasks', a.taskId), id = text(a.notificationId, 'notificationId')
      if (!['question','status','triage-reply','router-reply','schedule-reply','cross-channel-reply','platform-reply','topic-reply','fixed-topic-reply','routing-clarification'].includes(a.kind)) fail('DYNAMIC_ARGUMENT_INVALID', 'kind')
      integer(a.requirementRevision, 'requirementRevision')
      const assessmentDelivery=a.assessmentRef?routerLedger.assertAssessmentEffect(a.assessmentRef,
        a.kind==='cross-channel-reply'?a.payload?.crossChannelRequest?.conversationId:a.payload?.conversationId,'notify',undefined,id,{kind:a.kind,...a.payload}):undefined
      // 在实际冻结事务中再次核对当前代际和来源。
      if(a.kind==='schedule-reply'){
        if(a.taskId||!Number.isSafeInteger(a.routerGeneration))fail('ROUTER_SCHEDULE_REPLY_INVALID')
        routerLedger.assertScheduleReply(id,record(a.payload),a.routerGeneration)
      }else if(a.kind==='cross-channel-reply'){
        if(a.taskId||!Number.isSafeInteger(a.routerGeneration))fail('ROUTER_CROSS_CHANNEL_REPLY_INVALID')
        const p=record(a.payload)
        routerLedger.assertCrossChannelReply(id,p,a.routerGeneration,assessmentDelivery)
        {
          // A directory destination and a registered scope can name the same
          // transport target. Reuse its first receipt inside the outbox transaction.
          const {crossChannelRequest:request,channelDestination:destination}=p
          const where=`WHERE id<>? AND json_extract(body,'$.kind')='cross-channel-reply'
            AND json_extract(body,'$.assessmentDelivery.eventId') IS ?
            AND json_extract(body,'$.payload.artifact') IS NULL
            AND json_extract(body,'$.payload.crossChannelRequest.conversationId')=?
            AND json_extract(body,'$.payload.crossChannelRequest.effectId')=?
            AND (json_extract(body,'$.payload.crossChannelTargetKey')=?
              OR (? IS NULL AND json_extract(body,'$.payload.crossChannelTargetKey') IS NULL
                AND (? OR json_extract(body,'$.payload.directRecipient') IS NOT NULL)
                AND json_extract(body,'$.payload.channelDestination.channelId')=?
                AND json_extract(body,'$.payload.channelDestination.type')=?
                AND json_extract(body,'$.payload.channelDestination.conversationId')=?
                AND json_extract(body,'$.payload.actorId') IS ?))
            ORDER BY json_extract(body,'$.createdAt'),id LIMIT 1`
          const targetKey=p.crossChannelTargetKey??null
          const destinationKey=[id,assessmentDelivery?.eventId??null,request.conversationId,request.effectId,targetKey,targetKey,p.directRecipient?1:0,
            destination.channelId,destination.type,destination.conversationId,p.actorId??null]
          const [same]=all('dynamic_notifications',where,destinationKey)
          const first=same??all('dynamic_archived_notifications',where,destinationKey)[0]
          if(first){
            const previous=first.payload,differences=[]
            const sameText=previous.crossChannelTextKey&&p.crossChannelTextKey
              ?previous.crossChannelTextKey===p.crossChannelTextKey:previous.text===p.text
            if(!sameText)differences.push('text')
            if(digest(previous.crossChannelFileSelection??null)!==digest(p.crossChannelFileSelection??null))differences.push('attachments')
            const audience=value=>[value.recipientActorIds??[],value.atAll===true,value.replyToMessageId??null,
              value.replyToActorId??null,value.crossChannelQuoteVersion??null]
            if(digest(audience(previous))!==digest(audience(p)))differences.push('audience')
            if(!differences.length)return changed({notification:first})
            const previousFiles=new Set(previous.crossChannelFileSelection?.artifactIds??[])
            throw Object.assign(new Error('ROUTER_CROSS_CHANNEL_DELIVERY_CONFLICT'),{
              code:'ROUTER_CROSS_CHANNEL_DELIVERY_CONFLICT',deliveryConflict:{existingNotificationId:first.id,existingState:first.state,differences,
                unqueuedArtifactIds:(p.crossChannelFileSelection?.artifactIds??[]).filter(id=>!previousFiles.has(id))},
            })
          }
        }
      }else if(a.routerGeneration!==undefined){
        const p=record(a.payload)
        routerLedger.assertReplySource({conversationId:p.conversationId,generation:a.routerGeneration,sourceId:p.sourceId,messageVersion:p.sourceVersion})
      }
      if(['triage-reply','router-reply','platform-reply'].includes(a.kind)){
        const p=record(a.payload),ref=record(p.sourceRef),source=get('dynamic_sources',text(p.sourceId,'sourceId'))
        if(a.taskId||p.atAll&&a.kind!=='platform-reply'||source.groupId!==p.conversationId||source.messageId!==ref.messageId||source.version!==ref.messageVersion||source.actorId!==ref.actorId||typeof p.text!=='string'||!p.text.trim()||source.authorizationRevoked)fail('DYNAMIC_DIRECT_SOURCE_INVALID')
        if(a.kind==='triage-reply'&&(p.artifactFiles?.length||p.taskIds?.length))fail('DYNAMIC_DIRECT_SOURCE_INVALID')
      }
      if(a.teamReview!==undefined&&!a.payload?.completionBinding)fail('ROUTER_TEAM_REVIEW_INVALID')
      if(a.payload?.completionBinding&&a.payload.taskDelivery&&!get('dynamic_notifications',id,true)&&a.payload.completionBinding.taskId!==a.payload.taskDelivery.taskId)fail('TASK_DELIVERY_COMPLETION_MISMATCH')
      if(a.payload?.completionBinding){
        const p=a.payload,b=record(p.completionBinding),completed=get('dynamic_tasks',b.taskId),event=get('dynamic_task_events',b.eventId)
        if(event.suppressChannelOutcome===true)fail('ROUTER_CHANNEL_OUTCOME_SUPPRESSED')
        if(a.routerGeneration===undefined||event.kind!=='task.completed'||event.taskId!==completed.taskId||event.commandId!==b.commandId||completed.completion?.commandId!==b.commandId||routerLedger.taskScope(completed)!==p.conversationId||completed.status!=='completed'||completed.archivedAt||completed.archiveRestoreHold||completed.archiveRestore?.reviewRequired||!completed.sourceRefs?.includes(p.sourceId)||event.requirementRevision!==b.requirementRevision||completed.requirementRevision!==b.requirementRevision||event.controlRevision!==b.controlRevision||completed.controlRevision!==b.controlRevision||id!==reassessedReplyId(completionReplyId(p.conversationId,b.eventId,p.sourceId,p.sourceVersion),assessmentDelivery?.replacementId))fail('ROUTER_COMPLETION_REPLY_STALE')
        if(!get('dynamic_notifications',id,true)){
          const review=routerLedger.checkTeamOutcome(completed,event,a.teamReview)
          if(review)p.teamReview=review
        }
      }
      if(a.payload?.blockedBinding){
        const p=a.payload,b=record(p.blockedBinding),task=get('dynamic_tasks',b.taskId),event=get('dynamic_task_events',b.eventId)
        if(event.suppressChannelOutcome===true)fail('ROUTER_CHANNEL_OUTCOME_SUPPRESSED')
        if(a.routerGeneration===undefined||a.kind!=='router-reply'||p.completionBinding||p.taskDelivery||p.artifactFiles?.length||event.kind==='task.completed'||!task.sourceRefs?.includes(p.sourceId)
          ||digest(b)!==digest(routerLedger.outcomeBinding(task,event,p.conversationId)??null)||id!==reassessedReplyId(blockedReplyId(p.conversationId,b.eventId),assessmentDelivery?.replacementId))fail('ROUTER_TASK_OUTCOME_REPLY_STALE')
      }
      if (a.kind === 'topic-reply' && (!Array.isArray(a.payload?.fact?.topicRefs) || !a.payload.fact.topicRefs.length)) fail('DYNAMIC_ARGUMENT_INVALID', 'topicRefs')
      if (a.kind === 'fixed-topic-reply') {
        const p = record(a.payload), fact = record(p.fact), source = get('dynamic_sources', text(p.sourceId, 'sourceId'))
        integer(p.sourceVersion, 'sourceVersion'); text(fact.unitId, 'unitId'); integer(fact.unitRevision, 'unitRevision')
        const requestId = fixedUnitRequestId(source.groupId, { messageId: source.messageId, messageVersion: source.version }, fact)
        if (fact.scheduleId !== undefined && (!text(fact.scheduleId, 'scheduleId') || fact.fixedTopic !== 'agent-platform'
          || !Number.isFinite(Date.parse(fact.scheduledAt)))) fail('DYNAMIC_ARGUMENT_INVALID', 'platformSchedule')
        const origin = p.sourceRef ?? { messageId: p.sourceMessageId, messageVersion: p.sourceVersion, actorId: p.actorId }
        const quotedSource = p.sourceRef && p.sourceMessageId ? all('dynamic_sources',
          "WHERE json_extract(body,'$.groupId')=? AND json_extract(body,'$.messageId')=? AND json_extract(body,'$.actorId')=? LIMIT 1",
          [p.conversationId, p.sourceMessageId, p.actorId])[0] : null
        if (!fixedTopicIds.includes(fact.fixedTopic) || a.taskId || p.taskIds?.length || p.topicRefs?.length || fact.topicRefs?.length
          || source.groupId !== p.conversationId || source.messageId !== origin.messageId || source.version !== origin.messageVersion
          || source.version !== p.sourceVersion || source.actorId !== origin.actorId
          || (p.sourceRef ? !!p.sourceMessageId !== !!p.actorId || p.sourceMessageId && !quotedSource
            : p.replyToMessageId !== source.messageId || p.replyToSenderOpenDingTalkId !== source.actorId)
          || p.replyToMessageId !== p.sourceMessageId || p.replyToSenderOpenDingTalkId !== p.actorId
          || id !== (fact.scheduleId === undefined ? requestId : platformScheduleOutboundId(requestId)))
          fail('DYNAMIC_ARGUMENT_INVALID', 'fixedTopicSource')
        for (const file of p.artifactFiles ?? []) {
          const s = file.artifact?.platformSource
          if (!p.sourceRef || !s || file.artifact.taskId || s.requestId !== id || s.groupId !== source.groupId
            || s.messageId !== source.messageId || s.messageVersion !== source.version || s.unitId !== fact.unitId
            || s.unitRevision !== fact.unitRevision) fail('DYNAMIC_ARGUMENT_INVALID', 'fixedTopicArtifact')
        }
      }
      if (a.kind === 'routing-clarification') {
        const p = record(a.payload), fact = record(p.fact), source = get('dynamic_sources', text(p.sourceId, 'sourceId'))
        integer(p.sourceVersion, 'sourceVersion')
        if (!Number.isSafeInteger(fact.epoch) || fact.epoch < 0) fail('DYNAMIC_ARGUMENT_INVALID', 'routingEpoch')
        const quote = text(fact.assignmentQuote, 'assignmentQuote'), start = source.text.indexOf(quote)
        const expectedId = stableId('routing-clarification', JSON.stringify([source.groupId, source.messageId, source.version, fact.epoch]))
        if (a.taskId || p.taskIds?.length || p.topicRefs?.length || p.artifactFiles?.length || p.atAll
          || source.channel !== 'im' || source.groupId !== p.conversationId || source.messageId !== p.sourceMessageId
          || source.version !== p.sourceVersion || source.version !== fact.messageVersion || source.actorId !== p.actorId
          || p.replyToMessageId !== source.messageId || p.replyToSenderOpenDingTalkId !== source.actorId
          || p.sourceRef?.messageId !== source.messageId || p.sourceRef?.messageVersion !== source.version || p.sourceRef?.actorId !== source.actorId
          || p.replyKind !== 'substantive' || p.atOpenDingTalkIds?.length !== 1 || p.atOpenDingTalkIds[0] !== source.actorId
          || fact.agentDirected !== true || start < 0 || source.text.indexOf(quote, start + 1) >= 0
          || typeof fact.question !== 'string' || !fact.question.trim() || fact.question.length > 2000
          || typeof fact.reviewFingerprint !== 'string' || !/^[a-f0-9]{64}$/u.test(fact.reviewFingerprint)
          || id !== expectedId) fail('DYNAMIC_ARGUMENT_INVALID', 'routingClarificationSource')
        if (all('dynamic_sources', "WHERE json_extract(body,'$.groupId')=? AND json_extract(body,'$.messageId')=?", [source.groupId, source.messageId])
          .some(item => item.version > source.version)) fail('DYNAMIC_ROUTING_CLARIFICATION_STALE')
      }
      const body = { taskId: task?.taskId ?? null, requirementRevision: a.requirementRevision, kind: a.kind, payload: clone(record(a.payload)) }
      if (body.payload.atAll !== undefined && typeof body.payload.atAll !== 'boolean'
        || body.payload.atAll && (body.payload.atOpenDingTalkIds?.length || body.payload.sourceMessageId)) fail('DYNAMIC_ARGUMENT_INVALID', 'notificationAudience')
      if (body.payload.artifactFiles?.length) body.payload.deliveryId = id
      const prior = get('dynamic_notifications', id, true)
      if (prior) { if ((prior.attachmentOriginalPayloadDigest??prior.payloadDigest) !== digest(body)) fail('DYNAMIC_NOTIFICATION_ID_CONFLICT'); return changed({ notification: prior }) }
      if(a.milestoneBinding!==undefined){
        const owner=currentTask(a.milestoneBinding), m=currentTaskMilestone(owner), p=body.payload
        const source=get('dynamic_sources',p.sourceId)
        if(a.kind!=='router-reply'||!m||owner.archiveRestore?.reviewRequired||m.notificationId||id!==taskMilestoneId(owner,m)
          ||m.sourceId!==source.sourceId||m.sourceVersion!==source.version||p.sourceVersion!==m.sourceVersion||routerLedger.taskScope(owner)!==source.groupId
          ||!owner.sourceRefs.includes(source.sourceId)||source.channel!=='im'||source.retracted||source.triageHold||source.archiveRestoreHold
          ||sourceHasNewerVersion(db,{groupId:source.groupId,messageId:source.messageId,messageVersion:source.version})
          ||p.recipientActorIds?.length!==1||p.recipientActorIds[0]!==source.actorId||p.artifactFiles?.length
          ||p.atAll||p.taskDelivery||p.completionBinding||p.blockedBinding
          ||p.milestoneTaskId!==owner.taskId||p.replyPurpose!=='task-update')fail('TASK_MILESTONE_STALE')
        owner.milestoneNotification={...m,notificationId:id,reachedAt:stamp,checkpointLease:owner.leaseEpoch}
        saveTask(owner)
      }else if(body.payload.milestoneTaskId!==undefined)fail('TASK_MILESTONE_INVALID')
      const notification = { id, notificationId: id, ...body, ...assessmentDelivery?{assessmentDelivery}:{}, payloadDigest: digest(body), state: 'prepared', createdAt: stamp, updatedAt: stamp }
      if(notification.payload.taskDelivery!==undefined)assertTaskDelivery(notification,{allowArchived:false})
      const notifications = groupNotificationParts(notification, a.payload.artifactFiles)
      if(a.maxAttachmentSendBytes!==undefined){
        const max=integer(a.maxAttachmentSendBytes,'maxAttachmentSendBytes')
        const oversized=notifications.slice(1).filter(child=>child.payload.artifact.size>max)
        if(oversized.length&&!a.attachmentDeliveryUnsupported){
          annotateAttachmentSize(notification,max,oversized.length<notifications.length-1)
          for(const child of oversized)blockUnsupportedAttachment(child,stamp,max)
        }
      }
      if(a.attachmentDeliveryUnsupported===true){
        if(notifications.length===1)fail('DYNAMIC_ARGUMENT_INVALID','attachmentDeliveryUnsupported')
        notification.attachmentDeliveryUnsupported=true
        for(const child of notifications.slice(1))blockUnsupportedAttachment(child,stamp)
      }
      if(notification.payload.taskDelivery!==undefined) {
        // 子件与父件同事务产生；先发布父件供身份核对，任一子件失败会整体回滚。
        put('dynamic_notifications',notification)
        for(const child of notifications.slice(1))assertTaskDelivery(child,{allowArchived:false})
      }
      for (const part of notifications) put('dynamic_notifications', part)
      return changed({ notification, notifications })
    }
    if (kind === 'notification.blockUnsupportedAttachment') {
      const notification=get('dynamic_notifications',text(a.notificationId,'notificationId')),p=notification.payload
      if((p.artifact||p.artifactFiles?.length&&!notification.attachmentDeliveryUnsupported)
        &&blockUnsupportedAttachment(notification,stamp))put('dynamic_notifications',notification)
      return changed({notification})
    }
    if(kind==='notification.blockOversizedAttachments'){
      const max=integer(a.maxAttachmentSendBytes,'maxAttachmentSendBytes')
      const requested=get('dynamic_notifications',text(a.notificationId,'notificationId'))
      const parent=requested.payload.artifact?get('dynamic_notifications',requested.payload.deliveryId,true):requested
      const blocked=[]
      for(const file of (parent?.archiveRestoreHold?[]:parent?.payload.artifactFiles)??[]){
        if(file.artifact.size<=max)continue
        const child=get('dynamic_notifications',parent.id+':file:'+file.artifact.artifactId,true)
        if(child?.payload.deliveryId===parent.id&&!child.archiveRestoreHold&&child.payload.artifact?.size>max&&blockUnsupportedAttachment(child,stamp,max)){
          put('dynamic_notifications',child);blocked.push(child)
        }
      }
      // Leave a possibly-sent parent and all starting/unknown children intact.
      if(blocked.length&&neverStartedAttachmentSend(parent)&&!parent.attachmentSizeNotice){
        annotateAttachmentSize(parent,max,parent.payload.artifactFiles.some(file=>file.artifact.size<=max))
        parent.updatedAt=stamp
        put('dynamic_notifications',parent)
      }
      return changed({notification:parent??requested,notifications:[parent??requested,...blocked]})
    }
    if (kind === 'notification.rejectBeforeSend') {
      const notification = get('dynamic_notifications', a.notificationId), error = notification.deliveryError
      const proof = notification.state === 'unknown' && !notification.ack && !notification.receipt && error?.phase === 'send'
        ? quotedSendRejectionProof(error, { groupId: notification.payload.conversationId, replyToMessageId: notification.payload.sourceMessageId,
          replyToSenderOpenDingTalkId: notification.payload.actorId, idempotencyKey: notification.id }) : undefined
      if (!proof) return changed({ notification })
      notification.sendAttemptCount ??= 1
      notification.state = 'failed'; notification.deliveryError = { ...error, knownNotSent: true, retryable: true, reason: proof.reason, origin: proof.origin, operation: proof.operation, proof }
      notification.nextAttemptAt = new Date(Date.now() + 60000).toISOString(); notification.updatedAt = stamp
      put('dynamic_notifications', notification); return changed({ notification })
    }
    if (kind === 'notification.retireUnsent') {
      const notification = get('dynamic_notifications', a.notificationId)
      if (notification.state !== 'failed' || notification.ack || notification.receipt || notification.deliveryError?.knownNotSent !== true) fail('DYNAMIC_NOTIFICATION_RECONCILIATION_REQUIRED')
      if (!['superseded', 'task-terminal', 'confirmation-reassessment-required'].includes(a.reason)) fail('DYNAMIC_ARGUMENT_INVALID', 'reason')
      if (a.reason === 'task-terminal') {
        if (!a.taskIds?.length || a.taskIds.some(id => { const task = get('dynamic_tasks', id); return task.status === 'active' && task.control !== 'cancelled' })) fail('DYNAMIC_NOTIFICATION_RECONCILIATION_REQUIRED')
      }
      notification.retirement = { reason: a.reason, taskIds: a.taskIds ?? [], evidenceRef: text(a.evidenceRef, 'evidenceRef'), at: stamp }
      notification.deliveryError = { ...notification.deliveryError, retryable: false }; notification.nextAttemptAt = null; notification.updatedAt = stamp
      put('dynamic_notifications', notification); return changed({ notification })
    }
    if (kind === 'notification.recovery.start') {
      const notification = get('dynamic_notifications', text(a.notificationId, 'notificationId'))
      const recovery = taskNotificationRecovery(notification)
      if (a.expectedToken !== recovery.expectedToken) throw Object.assign(new Error('DYNAMIC_NOTIFICATION_RECOVERY_STALE'), { code: 'DYNAMIC_NOTIFICATION_RECOVERY_STALE', statusCode: 409 })
      if (!recovery.action) throw Object.assign(new Error('TASK_NOTIFICATION_RECOVERY_FORBIDDEN'), { code: 'TASK_NOTIFICATION_RECOVERY_FORBIDDEN', statusCode: 409 })
      // Consume the CAS even when a readback leaves the delivery state unchanged.
      notification.recoveryToken = randomUUID(); notification.nextAttemptAt = null; notification.updatedAt = stamp
      put('dynamic_notifications', notification); return changed({ notification })
    }
    if (kind === 'notification.retry') {
      const notification = get('dynamic_notifications', a.notificationId)
      const localProof = taskReplySendRetryProof(notification)
      const proof = localProof ?? (notification.deliveryError?.phase === 'send' && quotedSendRejectionProof(notification.deliveryError, { groupId: notification.payload.conversationId, replyToMessageId: notification.payload.sourceMessageId, replyToSenderOpenDingTalkId: notification.payload.actorId, idempotencyKey: notification.id }))
      if (notification.retirement || notification.recall || notification.ack || notification.receipt || !proof || notification.state !== 'failed' || notification.deliveryError?.knownNotSent !== true || notification.deliveryError?.retryable !== true && !localProof
        || Date.parse(notification.nextAttemptAt ?? '') > Date.now()) return changed({ notification })
      if (localProof) {
        if (!notification.recoveryToken || a.recoveryToken !== notification.recoveryToken) fail('DYNAMIC_NOTIFICATION_RECOVERY_STALE')
        assertTaskDelivery(notification,{allowArchived:false})
        const source=get('dynamic_sources',notification.payload.sourceId)
        assertWorkflowNotificationReply({...notification,replySourceText:source.text})
      }
      notification.state = 'prepared'; notification.updatedAt = stamp
      put('dynamic_notifications', notification); return changed({ notification })
    }
    if (kind === 'notification.ack' || kind === 'notification.diagnostic') {
      const notification = get('dynamic_notifications', a.notificationId)
      if (kind === 'notification.ack') {
        if (a.dispatchToken !== notification.dispatchToken || notification.state !== 'starting') fail('DYNAMIC_NOTIFICATION_RECONCILIATION_REQUIRED')
        notification.ack = clone(a.ack ?? null); notification.receipt = clone(a.ack ?? null); notification.ackedAt ??= stamp
      } else {
        if (!['unknown', 'starting'].includes(notification.state)) return changed({ notification })
        if (a.error) notification.lastReadbackError = clone(record(a.error))
        notification.readbackAttemptCount = (notification.readbackAttemptCount ?? 0) + 1
        notification.nextAttemptAt = text(a.nextAttemptAt, 'nextAttemptAt')
      }
      notification.updatedAt = stamp
      put('dynamic_notifications', notification); return changed({ notification })
    }
    if (kind === 'notification.recall.start' || kind === 'notification.recall.result') {
      const notification = get('dynamic_notifications', text(a.notificationId, 'notificationId'))
      const task = get('dynamic_tasks', notification.taskId)
      const request = task.humanRequests?.find(item => item.requestId === notification.payload.humanRequestId)
      if (notification.kind !== 'question' || notification.payload.audience !== 'operator'
        || request?.status !== 'answered' || request.replyChannel !== 'web' || notification.state !== 'delivered'
        || !notification.receipt?.messageId || !notification.receipt?.conversationId || !notification.receipt?.senderActorId)
        fail('DYNAMIC_NOTIFICATION_RECALL_NOT_REQUIRED')
      const previous = notification.recall
      if (kind === 'notification.recall.start') {
        if (previous?.state === 'recalled' || Date.parse(previous?.nextAttemptAt ?? '') > Date.parse(stamp)) return changed({ notification })
        notification.recall = { ...previous, state: 'starting', token: randomUUID(), attempts: (previous?.attempts ?? 0) + 1,
          nextAttemptAt: new Date(Date.parse(stamp) + 300000).toISOString(), updatedAt: stamp }
        put('dynamic_notifications', notification)
        return { result: { notification }, dispatchEligible: true }
      }
      if (!previous || previous.token !== a.token || previous.state !== 'starting') fail('DYNAMIC_NOTIFICATION_RECALL_STALE')
      if (!['recalled', 'failed'].includes(a.state)) fail('DYNAMIC_ARGUMENT_INVALID', 'state')
      notification.recall = { ...previous, state: a.state, updatedAt: stamp,
        nextAttemptAt: a.state === 'failed' ? text(a.nextAttemptAt, 'nextAttemptAt') : null,
        error: a.state === 'failed' ? clone(record(a.error)) : null,
        ...(a.state === 'recalled' ? { evidenceRef: text(a.evidenceRef, 'evidenceRef'), ...(a.proof ? { proof: clone(record(a.proof)) } : {}) } : {}) }
      put('dynamic_notifications', notification); return changed({ notification })
    }
    if (kind === 'notification.start' || kind === 'notification.receipt' || kind === 'notification.delivered' || kind === 'notification.reconcile') {
      const notification = get('dynamic_notifications', a.notificationId)
      if (kind === 'notification.start') {
        if (notification.state !== 'prepared') return changed({ notification })
        if(notification.archiveRestoreHold)fail('TASK_ARCHIVE_RESTORE_REVIEW_REQUIRED')
        const {artifact,deliveryId}=notification.payload
        const assessed=artifact&&deliveryId?get('dynamic_notifications',deliveryId,true):notification
        const assessment=assessed?.assessmentDelivery
        const assessmentStatus=assessment&&routerLedger.assessmentDeliveryStatus(assessment)
        if(assessmentStatus&&assessmentStatus!=='current'){
          const assessmentConversationId=assessmentStatus==='stale-team'&&(notification.sendAttemptCount??0)===0
            ?routerLedger.requeueAssessmentDelivery(assessed):undefined
          // Delivered or uncertain siblings keep their receipts. Only not-yet-sent parts are retired.
          const notifications=[notification,...(assessed.payload.artifactFiles??[]).map(file=>
            get('dynamic_notifications',assessed.id+':file:'+file.artifact.artifactId,true)).filter(part=>
            part?.id!==notification.id&&part?.payload.deliveryId===assessed.id&&part.state==='prepared'
            &&!part.ack&&!part.receipt&&(part.sendAttemptCount??0)===0)]
          for(const part of notifications){
            part.state='superseded';part.reason='stale_assessment';part.updatedAt=stamp
            put('dynamic_notifications',part)
          }
          return {result:{notification,notifications,...assessmentConversationId?{assessmentConversationId}:{}},dispatchEligible:false}
        }
        if(notification.kind==='cross-channel-reply'&&!routerLedger.crossChannelSourceCurrent(notification.payload.crossChannelRequest,notification.payload.crossChannelFileSelection)){
          notification.state='superseded';notification.updatedAt=stamp
          put('dynamic_notifications',notification);return changed({notification})
        }
        if(notification.payload.milestoneTaskId){
          const owner=get('dynamic_tasks',notification.payload.milestoneTaskId,true), m=currentTaskMilestone(owner)
          const source=get('dynamic_sources',notification.payload.sourceId,true)
          if(!m||m.notificationId!==notification.id||owner.archivedAt||owner.archiveRestore?.reviewRequired||owner.control==='cancelled'
            ||!source||source.retracted||source.authorizationRevoked||source.triageHold||source.archiveRestoreHold){
            notification.state='superseded'; notification.updatedAt=stamp
            put('dynamic_notifications',notification);return {result:{notification},dispatchEligible:false}
          }
        }
        if(notification.payload.taskDelivery!==undefined)assertTaskDelivery(notification)
        let priorId=notification.payload.afterNotificationId
        while(priorId){
          const previous=get('dynamic_notifications',priorId,true)
          if(previous?.state==='delivered')break
          if(!skippedOversizedAttachment(previous)||previous.payload.deliveryId!==notification.payload.deliveryId)
            return {result:{notification},dispatchEligible:false}
          priorId=previous.payload.afterNotificationId
        }
        if (notification.kind === 'coordination') fail('INDEPENDENT_COORDINATION_RETIRED')
        if(['triage-reply','router-reply','platform-reply'].includes(notification.kind)){const p=notification.payload,source=get('dynamic_sources',p.sourceId);if(source.version!==p.sourceRef.messageVersion||all('dynamic_sources',"WHERE json_extract(body,'$.groupId')=? AND json_extract(body,'$.messageId')=?",[source.groupId,source.messageId]).some(row=>row.version>source.version))fail('DYNAMIC_TRIAGE_SOURCE_STALE')}
        if (notification.kind === 'topic-reply' && notification.payload.humanRequests?.some(ref => {
          const task = get('dynamic_tasks', ref.taskId, true)
          const request = task?.humanRequests?.find(item => item.requestId === ref.requestId)
          return !task || task.status !== 'active' || task.control !== 'active' || !request || request.status !== 'waiting-reply'
            || request.requirementRevision !== task.requirementRevision || request.controlRevision !== task.controlRevision
        })) {
          notification.state = 'superseded'; notification.reason = 'stale_question'; notification.updatedAt = stamp
          put('dynamic_notifications', notification)
          return changed({ notification, topicFacts: topicFacts.requeueUnsent(notification) })
        }
        const task = ['triage-reply','router-reply','schedule-reply','cross-channel-reply','platform-reply','topic-reply','fixed-topic-reply','routing-clarification','coordination'].includes(notification.kind) ? null : get('dynamic_tasks', notification.taskId)
        const request = notification.kind === 'question' && task.humanRequests?.find(item => item.requestId === notification.payload.humanRequestId)
        if (notification.kind === 'question' && (notification.requirementRevision !== task.requirementRevision || task.status !== 'active' || task.control !== 'active'
          || !request || request.status !== 'waiting-reply' || request.requirementRevision !== task.requirementRevision
          || request.controlRevision !== task.controlRevision || (request.audience ?? 'operator') !== notification.payload.audience)) {
          notification.state = 'failed'; notification.reason = 'stale_question'; notification.updatedAt = stamp
          put('dynamic_notifications', notification); return changed({ notification })
        }
        if (notification.kind === 'routing-clarification') {
          const p = notification.payload, fact = p.fact, proof = a.routingHold
          const source = get('dynamic_sources', p.sourceId)
          if (!proof || proof.messageVersion !== fact.messageVersion || proof.epoch !== fact.epoch || proof.reviewFingerprint !== fact.reviewFingerprint
            || source.groupId !== p.conversationId || source.messageId !== p.sourceMessageId || source.version !== p.sourceVersion
            || all('dynamic_sources', "WHERE json_extract(body,'$.groupId')=? AND json_extract(body,'$.messageId')=?", [source.groupId, source.messageId])
              .some(item => item.version > source.version)) fail('DYNAMIC_ROUTING_CLARIFICATION_STALE')
        }
        assertNoLegacy(task?.taskId)
        notification.sendAttemptCount = (notification.sendAttemptCount ?? 0) + 1
        notification.state = 'starting'; notification.dispatchToken = randomUUID(); notification.updatedAt = stamp
        notification.sendStartedAt = stamp
        notification.sendPermit = { notificationId: notification.id, payloadDigest: notification.payloadDigest ?? digest(notification.payload),
          attempt: notification.sendAttemptCount, fence: notification.dispatchToken,
          ...(notification.kind === 'coordination' ? notification.payload.fact : {}) }
        put('dynamic_notifications', notification); return { result: { notification }, dispatchEligible: true }
      }
      const state = kind === 'notification.delivered' ? 'delivered' : a.state
      if (!['delivered','failed','unknown'].includes(state)) fail('DYNAMIC_ARGUMENT_INVALID', 'state')
      if (kind === 'notification.reconcile') text(a.evidenceRef, 'evidenceRef')
      else if (a.dispatchToken !== notification.dispatchToken || notification.state !== 'starting') fail('DYNAMIC_NOTIFICATION_RECONCILIATION_REQUIRED')
      if (['delivered','failed'].includes(notification.state)) return changed({ notification })
      if (a.phase === 'readback') notification.readbackAttemptCount = (notification.readbackAttemptCount ?? 0) + 1
      if (a.nextAttemptAt) notification.nextAttemptAt = text(a.nextAttemptAt, 'nextAttemptAt')
      if (state === 'delivered') { notification.nextAttemptAt = null; notification.deliveredAt ??= stamp }
      if (a.error) notification.deliveryError = clone(record(a.error))
      notification.state = state; notification.receipt = a.receipt ?? null; notification.evidenceRef = a.evidenceRef ?? null; notification.updatedAt = stamp
      put('dynamic_notifications', notification); return changed({ notification })
    }
    if (kind === 'source.record' || kind === 'source.acceptHistory' || kind === 'source.captureRevision') {
      const sourceId = text(a.sourceId, 'sourceId'), prior = get('dynamic_sources', sourceId, true)
      const explicitHistory = kind === 'source.acceptHistory'
      const revisionBasis = kind === 'source.captureRevision' ? get('dynamic_sources', text(a.admissionSourceId, 'admissionSourceId')) : null
      if (revisionBasis && (revisionBasis.groupId !== a.groupId || revisionBasis.messageId !== a.messageId || revisionBasis.actorId !== a.actorId || a.version <= revisionBasis.version)) fail('DYNAMIC_SOURCE_REVISION_CONFLICT')
      if (explicitHistory && a.authorizationRef !== `message-retry:${a.groupId}:${a.messageId}:${a.version ?? 1}`) fail('DYNAMIC_SOURCE_AUTHORIZATION_REQUIRED')
      const channel = a.channel ?? 'im', epochGated = !explicitHistory && !revisionBasis && boundIngressEpoch !== null && channel !== 'web'
      if ((explicitHistory || revisionBasis) && !ingressTimestamp(a.timestamp ?? a.occurredAt)) fail('DYNAMIC_SOURCE_TIMESTAMP_REQUIRED')
      const eventTimestamp = epochGated ? ingressTimestamp(a.timestamp ?? a.occurredAt) : a.timestamp ?? a.occurredAt ?? prior?.timestamp ?? stamp
      const source = { id: sourceId, sourceId, groupId: text(a.groupId, 'groupId'), messageId: text(a.messageId, 'messageId'),
        version: a.version ?? 1, actorId: text(a.actorId, 'actorId'), senderName: a.senderName ?? null, channel, text: a.text ?? '', quote: a.quote ?? null, resources: a.resources ?? [],
        timestamp: eventTimestamp, ...(a.receivedAt !== undefined ? { receivedAt: text(a.receivedAt, 'receivedAt') } : {}), initialRouteDecision: a.routeDecision === undefined ? null : clone(record(a.routeDecision)) }
      if (a.receivedAt !== undefined && !ingressTimestamp(a.receivedAt)) fail('DYNAMIC_SOURCE_TIMESTAMP_REQUIRED')
      if (a.retracted === true) source.retracted = true
      if (revisionBasis) source.admissionSourceId = revisionBasis.sourceId
      if (a.requestIdentity !== undefined) source.requestIdentity = clone(record(a.requestIdentity))
      integer(source.version, 'version'); array(source.resources)
      // The enclosing command transaction durably records this negative receipt.
      // Rejected history must never enter the pending-source / group routing queue.
      if (epochGated && !eventTimestamp) return changed({ ignored: true, reason: 'invalid-ingress-timestamp', source: null })
      if (epochGated && Date.parse(eventTimestamp) < Date.parse(boundIngressEpoch)) return changed({ ignored: true, reason: 'before-ingress-epoch', source: null })
      if (prior) {
        const { routed: _routed, routedAt: _routedAt, receivedAt: _receivedAt, routeReceipt: _receipt, routeDecision: _decision, routePreparedAt: _prepared, processingCompleted: _processing, processingHistory: _history, processingPending: _pending, activeUnitRefs: _activeRefs, stages: _stages, triageHold:_triageHold, routingUpgrade:_routingUpgrade, archiveRestoreHold:_archiveRestoreHold, authorizationRevoked:_authorizationRevoked, coordinationRetirement:_coordinationRetirement, inboxAccountKey:_inboxAccountKey, ...previous } = prior
        const { receivedAt: _incomingReceivedAt, ...incoming } = source
        if (digest(previous) !== digest(incoming)) fail('DYNAMIC_SOURCE_CONFLICT')
        return changed({ source: prior })
      }
      if (source.initialRouteDecision) { source.routeDecision = clone(source.initialRouteDecision); source.routePreparedAt = stamp }
      if(source.requestIdentity?.effectReconciliation){
        const identity=taskEffectReconciliationIdentity(source.requestIdentity.effectReconciliation),task=get('dynamic_tasks',identity.taskId)
        if(!webActorId||source.actorId!==webActorId||source.channel!=='web'||source.groupId!==(task.groupId??'task:'+task.taskId))fail('TASK_EFFECT_OPERATOR_SOURCE_REQUIRED')
        // An operator audit source is consumed by this exact business command,
        // never eligible for channel triage or a task/model wake, even on crash.
        source.routed=true;source.routedAt=stamp;source.routeReceipt=[];source.processingPending=false
      }
      if(source.requestIdentity?.kind==='task-input'){
        const identity=source.requestIdentity?.action?.webTaskInput,task=get('dynamic_tasks',source.requestIdentity?.action?.taskId)
        if(!webActorId||source.actorId!==webActorId||identity?.actorId!==webActorId||source.channel!=='web'||source.groupId!==(task.groupId??'task:'+task.taskId)||identity.sourceId!==source.sourceId)fail('TASK_SESSION_WEB_ACTOR_REQUIRED')
        if(identity.sessionId!==task.sessionId)fail('TASK_INPUT_SESSION_STALE')
        // This source belongs only to the exact operator task input, not Router ingress.
        source.routed=true;source.routedAt=stamp;source.routeReceipt=[];source.processingPending=false
      }
      if(source.requestIdentity?.effectAuthorization)fail('TASK_EFFECT_NEW_ACTION_RETIRED')
      put('dynamic_sources', source)
      if(explicitHistory&&['im','chat','chat-room'].includes(source.channel)&&!source.routed)return routerLedger.routeSource(source)
      return changed({ source })
    }
    if (kind === 'source.enrich') {
      const source = get('dynamic_sources', a.sourceId)
      if (stableTaskResourceIdentity(source.resources) !== stableTaskResourceIdentity(array(a.resources))) fail('DYNAMIC_SOURCE_CONFLICT')
      source.resources = clone(a.resources)
      put('dynamic_sources', source); return changed({ source })
    }
    if (kind === 'source.routePrepared') {
      const source = get('dynamic_sources', a.sourceId)
      if (source.routeDecision && digest(source.routeDecision) !== digest(a.decision)) fail('DYNAMIC_SOURCE_ROUTE_CONFLICT')
      source.routeDecision = clone(record(a.decision)); source.routePreparedAt ??= stamp
      put('dynamic_sources', source); return changed({ source })
    }
    if (kind === 'source.stage') {
      const source = get('dynamic_sources', a.sourceId), value = record(a.stage)
      if (a.messageVersion !== undefined && (source.version !== a.messageVersion || source.messageId !== a.messageId || source.groupId !== a.groupId)) fail('DYNAMIC_SOURCE_REVISION_CONFLICT')
      const stage = { spanId: text(value.spanId, 'spanId'), stage: text(value.stage, 'stage'),
        requestId: text(value.requestId, 'requestId'), attempt: integer(value.attempt + 1, 'attempt') - 1,
        startedAt: text(value.startedAt, 'startedAt'), completedAt: value.completedAt ?? null,
        quality: value.completedAt ? 'observed' : 'open', shared: value.shared === true,
        ...(value.sessionId ? { sessionId: text(value.sessionId, 'sessionId') } : {}),
        ...(value.phase !== undefined ? { phase: value.phase } : {}),
        ...(value.loopDelayMs !== undefined ? { loopDelayMs: value.loopDelayMs } : {}) }
      if (stage.phase !== undefined && !(stage.stage === 'ingress' && ['source-read', 'resource-read', 'image-save', 'resident-store', 'source-record'].includes(stage.phase)
        || stage.stage === 'host' && ['task-commit', 'old-drain', 'materialize'].includes(stage.phase))
        || stage.loopDelayMs !== undefined && (stage.stage !== 'ingress' || stage.phase !== undefined || typeof stage.loopDelayMs !== 'number' || !Number.isFinite(stage.loopDelayMs) || stage.loopDelayMs < 0)) fail('DYNAMIC_SOURCE_STAGE_INVALID')
      if (!['ingress', 'queue', 'turn', 'host', 'send', 'readback', 'triage', 'router'].includes(stage.stage)
        || !ingressTimestamp(stage.startedAt) || stage.completedAt !== null && !ingressTimestamp(stage.completedAt)) fail('DYNAMIC_SOURCE_STAGE_INVALID')
      if (stage.completedAt !== null && Date.parse(stage.completedAt) < Date.parse(stage.startedAt)) stage.quality = 'negative'
      source.stages ??= []
      const previous = source.stages.find(item => item.spanId === stage.spanId)
      if (previous) {
        const { completedAt: _end, quality: _quality, ...identity } = previous
        const { completedAt: _nextEnd, quality: _nextQuality, ...incoming } = stage
        if (digest(identity) !== digest(incoming) || previous.completedAt && previous.completedAt !== stage.completedAt) fail('DYNAMIC_SOURCE_STAGE_CONFLICT')
        if (!previous.completedAt && stage.completedAt) Object.assign(previous, stage)
      } else source.stages.push(stage)
      put('dynamic_sources', source); return changed({ sourceId: source.sourceId, stage })
    }
    if (kind === 'source.processingStarted') {
      const source = get('dynamic_sources', a.sourceId), refs = array(a.activeUnitRefs)
      if (source.version !== a.messageVersion) fail('DYNAMIC_SOURCE_REVISION_CONFLICT')
      const identity = refs => refs.map(ref => `${text(ref.unitId, 'unitId')}:${integer(ref.unitRevision, 'unitRevision')}`).sort()
      const previous = source.activeUnitRefs ?? source.processingCompleted?.activeUnitRefs
      if (new Set(identity(refs)).size !== refs.length) fail('DYNAMIC_SOURCE_PROCESSING_INCOMPLETE')
      // Host projects the exact retired Resident ownership after an interrupted
      // cross-store reservation. Never infer retirement from business Task state.
      if (a.retiredCoordinationUnits?.length) {
        const retired = array(a.retiredCoordinationUnits), keys = new Set(identity(refs))
        if (identity(retired).some(key => !keys.has(key))) fail('DYNAMIC_SOURCE_PROCESSING_INCOMPLETE')
        const retirement = JSON.parse(db.prepare("SELECT value FROM dynamic_meta WHERE key='independentCoordinationRetired'").get().value)
        source.coordinationRetirement = { ...retirement, units: clone(retired) }
      }
      if (!previous || digest(identity(previous)) !== digest(identity(refs)) || a.legacyPending === true && source.processingCompleted) {
        if (source.processingCompleted) (source.processingHistory ??= []).push(source.processingCompleted)
        delete source.processingCompleted
        source.processingPending = true
        source.activeUnitRefs = clone(refs)
      }
      put('dynamic_sources', source); return changed({ source })
    }
    if (kind === 'source.processingCompleted') {
      const source = get('dynamic_sources', a.sourceId)
      if (source.version !== a.messageVersion) fail('DYNAMIC_SOURCE_REVISION_CONFLICT')
      const units = array(a.units), refs = array(a.activeUnitRefs)
      integer(a.routingRevision, 'routingRevision')
      const key = unit => `${text(unit.unitId, 'unitId')}:${integer(unit.unitRevision, 'unitRevision')}`
      if (new Set(refs.map(key)).size !== refs.length || digest(refs.map(key).sort()) !== digest(units.map(key).sort()))
        fail('DYNAMIC_SOURCE_PROCESSING_INCOMPLETE')
      const unitIds = refs.map(unit => digest({ unitId: unit.unitId, revision: unit.unitRevision }))
      const coordinated = new Map(db.prepare('SELECT body FROM dynamic_coordination_sources WHERE id IN (SELECT value FROM json_each(?))')
        .all(JSON.stringify(unitIds)).map(row => JSON.parse(row.body)).filter(item => item.sourceRefs?.includes(source.sourceId))
        .map(item => [`${item.unitId}:${item.revision}`, item]))
      for (const unit of units) {
        const ledger = coordinated.get(key(unit))
        if (unit.dispatchOwner === 'coordination') {
          if (source.coordinationRetirement?.kind === 'feature-removed' && source.coordinationRetirement.units.some(ref => key(ref) === key(unit))) continue
          if (!ledger || ledger.groupId !== source.groupId || ledger.sourceMessageId !== source.messageId
            || !(ledger.retirement?.kind === 'feature-removed' || ledger.resolvedBy || ['accepted', 'needs_clarification'].includes(ledger.state))) fail('DYNAMIC_SOURCE_PROCESSING_INCOMPLETE')
        } else if (unit.dispatchOwner !== 'legacy-topic' || unit.processingComplete !== true
          || ledger && ledger.dispatchOwner !== 'legacy-topic') fail('DYNAMIC_SOURCE_PROCESSING_INCOMPLETE')
      }
      // 完成本轮语义判定不等于业务 settled；已提出澄清的来源也不能永久阻塞其他回复。
      if (source.activeUnitRefs && digest(source.activeUnitRefs.map(key).sort()) !== digest(refs.map(key).sort())) fail('DYNAMIC_SOURCE_PROCESSING_INCOMPLETE')
      if (source.processingCompleted && digest(source.processingCompleted.activeUnitRefs.map(key).sort()) !== digest(refs.map(key).sort())) {
        (source.processingHistory ??= []).push(source.processingCompleted)
        delete source.processingCompleted
      }
      source.processingCompleted ??= { at: stamp, routingRevision: a.routingRevision, activeUnitRefs: clone(refs) }
      source.processingPending = false
      put('dynamic_sources', source); return changed({ source })
    }
    if (kind === 'source.routed') {
      const source = get('dynamic_sources', a.sourceId)
      if (a.supersededByVersion !== undefined) {
        const version = integer(a.supersededByVersion, 'supersededByVersion')
        const replacement = db.prepare(`SELECT id FROM dynamic_sources WHERE json_extract(body,'$.groupId')=?
          AND json_extract(body,'$.messageId')=? AND json_extract(body,'$.actorId')=? AND json_extract(body,'$.version')=? LIMIT 1`)
          .get(source.groupId, source.messageId, source.actorId, version)
        if (version <= source.version || !replacement) fail('DYNAMIC_SOURCE_REVISION_CONFLICT')
        // Retiring an obsolete version is not evidence that its semantic processing completed.
        source.processingPending = false
      }
      if (source.routed && digest(source.routeReceipt) !== digest(a.receipt)) fail('DYNAMIC_SOURCE_ROUTE_CONFLICT')
      if (!source.routed) source.routedAt = stamp
      source.routed = true; source.routeReceipt = clone(a.receipt); put('dynamic_sources', source); return changed({ source })
    }
    if (kind === 'group.claim') {
      const groupId = text(a.groupId, 'groupId')
      const group = get('dynamic_groups', groupId, true) ?? { id: groupId, groupId, sessionId: `group-session-${randomUUID()}`, leaseEpoch: 0, sessionBound: false, drained: true }
      if (!group.drained) fail('DYNAMIC_GROUP_BUSY')
      group.leaseEpoch++; group.drained = false; group.recovering = false; put('dynamic_groups', group)
      const sources = all('dynamic_sources').filter(item => item.groupId === groupId && !item.routed)
      return { result: { group, sources, sourceIds: sources.map(item => item.sourceId), binding: { kind: 'group-session', groupId, sessionId: group.sessionId, leaseEpoch: group.leaseEpoch, sessionBound: group.sessionBound } }, dispatchEligible: true }
    }
    if (kind === 'group.sessionBound' || kind === 'group.drained') {
      const binding = record(a.binding), group = get('dynamic_groups', binding.groupId)
      if (binding.kind !== 'group-session' || binding.sessionId !== group.sessionId || binding.leaseEpoch !== group.leaseEpoch || group.drained) fail('DYNAMIC_GROUP_LEASE_STALE')
      if (kind === 'group.sessionBound') group.sessionBound = true
      else { group.drained = true; group.recovering = false }
      put('dynamic_groups', group); return changed({ group })
    }
    fail('DYNAMIC_COMMAND_UNKNOWN', kind)
  }

  return Object.freeze({
    info: Object.freeze({ dbPath, instanceId, version: VERSION, ingressEpoch: boundIngressEpoch }),
    get healthy() { return !closed && healthy },
    async exportTaskArchive(taskId){if(closed)fail('DYNAMIC_STORE_CLOSED');return clone(transaction(()=>exportTaskLedger(db,taskId,routerLedger.taskScope)))},
    async importTaskArchive(snapshot){if(closed)fail('DYNAMIC_STORE_CLOSED');return clone(transaction(()=>importTaskLedger(db,snapshot)))},
    async maintain() { fail('INDEPENDENT_COORDINATION_RETIRED') },
    // Transport receipt only. Never creates a source, actor, authorization or Router event.
    channelIngress: Object.freeze({
      record({scope,eventKey,nativeId,occurredAt,payload}){
        if(!/^[a-f0-9]{64}$/.test(scope)||!/^[a-f0-9]{64}$/.test(eventKey)
          ||typeof nativeId!=='string'||!nativeId||nativeId.length>256||typeof occurredAt!=='string'||!Number.isFinite(Date.parse(occurredAt)))fail('DYNAMIC_CHANNEL_INGRESS_INVALID')
        const body=canonical(payload)
        if(typeof body!=='string'||Buffer.byteLength(body)>512*1024)fail('DYNAMIC_CHANNEL_INGRESS_INVALID')
        return transaction(()=>{
          db.prepare('INSERT INTO dynamic_channel_ingress(scope,event_key,native_id,occurred_at,body) VALUES (?,?,?,?,?) ON CONFLICT(scope,event_key) DO NOTHING')
            .run(scope,eventKey,nativeId,occurredAt,body)
          return eventKey
        })
      },
      pending(scope,after=0){
        if(!/^[a-f0-9]{64}$/.test(scope)||!Number.isSafeInteger(after)||after<0)fail('DYNAMIC_CHANNEL_INGRESS_INVALID')
        return db.prepare("SELECT sequence,event_key AS eventKey,native_id AS nativeId,occurred_at AS occurredAt,body FROM dynamic_channel_ingress WHERE scope=? AND state='received' AND sequence>? ORDER BY sequence LIMIT 32")
          .all(scope,after).map(({body,...row})=>({...row,payload:JSON.parse(body)}))
      },
      readDeferred(scope,eventKey,nativeId){
        if(!/^[a-f0-9]{64}$/.test(scope)||!/^[a-f0-9]{64}$/.test(eventKey)||typeof nativeId!=='string'||!nativeId)fail('DYNAMIC_CHANNEL_INGRESS_INVALID')
        const row=db.prepare(`SELECT occurred_at AS occurredAt,body FROM dynamic_channel_ingress AS r
          WHERE r.scope=? AND r.event_key=? AND r.native_id=? AND r.state='deferred'
          AND NOT EXISTS (SELECT 1 FROM dynamic_channel_ingress AS sibling WHERE sibling.scope=r.scope AND sibling.native_id=r.native_id
           AND (json_type(sibling.body,'$.quote') IS NOT NULL OR json_type(sibling.body,'$.recall') IS NOT NULL))`).get(scope,eventKey,nativeId)
        return row&&{occurredAt:row.occurredAt,payload:JSON.parse(row.body)}
      },
      dispose(scope,eventKey,nativeId,state){
        if(!/^[a-f0-9]{64}$/.test(scope)||!/^[a-f0-9]{64}$/.test(eventKey)||typeof nativeId!=='string'||!nativeId||!['deferred','settled'].includes(state))fail('DYNAMIC_CHANNEL_INGRESS_INVALID')
        return transaction(()=>db.prepare("UPDATE dynamic_channel_ingress SET state=? WHERE scope=? AND event_key=? AND native_id=? AND state!='settled'").run(state,scope,eventKey,nativeId).changes===1)
      }
    }),
    async command(command) {
      record(command); const id = text(command.id, 'id'), kind = text(command.kind, 'kind'), args = record(command.args ?? {})
      if (kind.startsWith('coordination.') || kind.startsWith('task.coordination.')) fail('INDEPENDENT_COORDINATION_RETIRED')
      const businessArgs=kind==='source.record-direct'?Object.fromEntries(Object.entries(args).filter(([key])=>!['inboxAccountKey','retraction'].includes(key))):['router.plan','router.task-action','router.inbox-link','router.evaluate','router.settle'].includes(kind)?Object.fromEntries(Object.entries(args).filter(([key])=>!['generation','sessionId','agent','hostLiveBinding','livePrinciplesVersion'].includes(key))):args
      const requestDigest = digest({ kind, args:businessArgs })
      return clone(transaction(() => {
        const previous = readReceiptRow(db, id)
        let reassessStart=false
        if (previous) {
          if (previous.digest !== requestDigest) fail('DYNAMIC_COMMAND_ID_CONFLICT')
          const recorded=JSON.parse(previous.body),priorNotification=recorded.result?.notification
          // Exact authenticated re-observation may fill missing account proof
          // after the original command was already committed. This only stamps
          // the existing source; it never routes or executes the message again.
          if(kind==='source.record-direct'&&typeof args.inboxAccountKey==='string'&&args.inboxAccountKey){
            const source=args.source&&get('dynamic_sources',args.source.sourceId)
            if(source&&!source.inboxAccountKey&&!source.retracted&&recorded.result?.source?.sourceId===source.sourceId
              &&source.actorId===args.source.actorId&&source.groupId===args.source.groupId&&source.messageId===args.source.messageId
              &&source.version===args.source.version&&source.text===args.source.text){
              put('dynamic_sources',{...source,inboxAccountKey:args.inboxAccountKey})
            }
          }
          if(kind==='notification.start'&&recorded.dispatchEligible===false&&priorNotification?.id===args.notificationId&&priorNotification.payload?.afterNotificationId) {
            const current=get('dynamic_notifications',args.notificationId)
            const neverGranted=row=>row?.state==='prepared'&&(row.sendAttemptCount??0)===0&&!row.sendPermit&&!row.dispatchToken&&!row.sendStartedAt&&!row.ack&&!row.receipt
            reassessStart=neverGranted(priorNotification)&&neverGranted(current)&&digest(priorNotification.payload)===digest(current.payload)
          }
          if(!reassessStart)return { ...recorded, replayed: true, dispatchEligible: false }
        }
        // 与任务状态在同一事务保存完整决定；失败命令不留伪决定，同一命令重试不重复追加。
        const recordsDecision = ['task.wait', 'task.interrupted', 'task.complete', 'task.dialogue.reply'].includes(kind)
        const claimedWakes=recordsDecision?wakes(args.binding.taskId).filter(w=>w.state==='claimed'&&w.leaseEpoch===args.binding.leaseEpoch):[]
        const triggers=claimedWakes.map(w=>({wakeId:w.wakeId,kind:w.kind,...Object.fromEntries(['executionId','inputVersion','leaseEpoch','lastSequence'].filter(key=>w.payload?.[key]!==undefined).map(key=>[key,w.payload[key]]))}))
        const value = { ...reduce(kind, args, id), replayed: false }
        const scheduleOccurrences=kind==='task.complete'||kind==='task.wait'&&args.action==='blocked'
          ?routerLedger.scheduledRunSources(value.result.task,claimedWakes):[]
        if (recordsDecision) {
          const decision = kind === 'task.wait' || kind === 'task.interrupted' ? { ...value.result.task.lastDecision,
            ...(args.audience || args.humanRequest ? { audience: args.audience ?? args.humanRequest.audience ?? 'operator' } : {}),
            ...(args.attemptedActions || args.humanRequest ? { attemptedActions: args.attemptedActions ?? args.humanRequest.attemptedActions ?? [] } : {}) }
            : kind === 'task.complete' ? { action: 'complete', summary: args.summary, evidence: [], limitations: [], ...args.result }
              : args.decision ?? { action: 'wait', summary: args.reply, evidence: [], limitations: [] }
          value.taskDecision = { id, taskId: args.binding.taskId, sessionId: args.binding.sessionId,
            leaseEpoch: args.binding.leaseEpoch, requirementRevision: args.binding.requirementRevision,
            controlRevision: args.binding.controlRevision, contextRevision: args.binding.contextRevision ?? 0,
            runSequence: value.result.task.runSequence,
            recordedAt: kind==='task.complete'?value.result.task.completion.at:now(), triggers, decision: clone(decision) }
          if (kind === 'task.complete') {
            const task = get('dynamic_tasks', args.binding.taskId)
            const instructionCoverage = []
            value.taskDecision.instructionCoverage = instructionCoverage
            const event = { id: `task-completed:${id}`, eventVersion: 1, kind: 'task.completed', taskId: task.taskId,
              commandId: id, taskDecisionReceiptId: id, ...taskVersion(task),
              instructionCoverage, result: clone(task.completion.result), recordedAt: task.completion.at,
              ...scheduleOccurrences.length?{scheduleOccurrences}:{},
              ...(suppressChannelOutcome(task)?{suppressChannelOutcome:true}:{}) }
            const inserted = db.prepare('INSERT INTO dynamic_task_events(id,body) VALUES (?,?)').run(event.id, canonical(event))
            value.completionEvent = { ...event, sequence: Number(inserted.lastInsertRowid) }
            routerLedger.taskEvent(event)

          }
        }
        if (args.topicFacts === true && recordsDecision && (kind === 'task.complete'
          || kind === 'task.wait' && args.action === 'blocked')) {
          const task = get('dynamic_tasks', args.binding.taskId)
          value.topicFacts = topicFacts.record(task, kind === 'task.complete' ? 'completed' : args.humanReply ? 'followup' : args.question ? 'needs-input' : args.action === 'blocked' ? 'blocked' : 'progress',
            value.taskDecision.decision, id, args.replyBindings)
          if (args.humanReply) {
            const followup = task.humanRequests.find(item => item.requestId === args.humanReply.requestId)?.followupReplies?.at(-1)
            if (followup) followup.topicFactIds = value.topicFacts.map(fact => fact.id)
          }
          if (args.question && ['requester', 'topic'].includes(args.audience ?? args.humanRequest?.audience)) {
            const request = task.humanRequests.find(item => item.requestId === args.humanRequest?.requestId)
            if (request) request.topicFactIds = value.topicFacts.map(fact => fact.id)
          }
          saveTask(task)
          value.result.task = task
        }
        if(kind==='task.supplement'&&value.result.task?.metadata?.routerReuse){
          const reuseConversations=routerLedger.endChangedReuse(value.result.task)
          if(reuseConversations.length)value.result.reuseConversations=reuseConversations
        }
        if(['task.wait','task.revise','task.reopen','task.control','task.supplement'].includes(kind)&&routerLedger.taskScope(value.result.task)&&!args.webTaskInput)routerLedger.taskEvent({id:`task-changed:${id}`,kind:kind==='task.wait'?(args.action==='blocked'?'task.blocked':'task.waiting'):'task.changed',taskId:value.result.task.taskId,commandId:id,...kind==='task.wait'&&args.action==='blocked'?{result:clone(value.result.task.lastDecision),...(args.resultSource?{resultSource:args.resultSource}:{}),...scheduleOccurrences.length?{scheduleOccurrences}:{}}:{}})
        if(reassessStart) {
          // 未授许可的父件等待可按原 ID 重评估；保留热/冷收据序号，授过许可后永不重发。
          const table=db.prepare('SELECT 1 FROM dynamic_archived_receipts WHERE id=?').get(id)?'dynamic_archived_receipts':'dynamic_receipts'
          db.prepare(`UPDATE ${table} SET body=? WHERE id=?`).run(canonical(value),id)
        } else insertReceipt(db, id, requestDigest, canonical(value), value)
        return value
      }))
    },
    async query(q) {
      if (closed) fail('DYNAMIC_STORE_CLOSED')
      record(q)
      const routerValue=routerLedger.query(q)
      if(routerValue!==undefined)return clone(routerValue)
      let value
      if (q.kind.startsWith('topic.fact.')) {const result=clone(topicFacts.query(q));return Array.isArray(result)?result.filter(item=>!item?.archiveRestoreHold):result}
      if(q.kind==='observer.work-metadata')return observerWorkMetadata(db,q)
      if(q.kind==='observer.revision')return `${incarnation}:${db.prepare('SELECT total_changes() n').get().n}`
      if(['observer.group-version','observer.group-metadata','observer.message-contexts','observer.message-list-contexts','observer.notification-sources'].includes(q.kind))return observerGroupQuery(db,q)
      if (q.kind === 'observer.page') return observerPage(db, q, incarnation)
      if (['task.index','execution.index','coordination.index'].includes(q.kind)) {
        const table = { 'task.index': 'dynamic_tasks', 'execution.index': 'dynamic_executions', 'coordination.index': 'dynamic_coordination' }[q.kind]
        const conditions = q.kind === 'task.index' ? ["coalesce(json_type(body,'$.archivedAt'),'null')='null'"] : [], params = []
        if (q.taskId) { conditions.push("json_extract(body,'$.taskId')=?"); params.push(q.taskId) }
        if (q.groupId) { conditions.push("json_extract(body,'$.groupId')=?"); params.push(q.groupId) }
        const limit = q.limit ?? 100, after = q.after ?? 0
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(after) || after < 0) fail('DYNAMIC_ARGUMENT_INVALID')
        conditions.push('rowid>?'); params.push(after, limit + 1)
        const names = ['id','taskId','executionId','groupId','status','state','control','drained','recovering','createdAt','updatedAt','archivedAt',
          'requirementRevision','contextRevision','controlRevision','runSequence','sessionId','sessionBound','leaseEpoch','inputVersion','inputDigest',
          'sourceId','revision','nextDueAt','aggregateDigest',
          ...(q.kind === 'execution.index' ? ['definition','providerRecovery','progressReview','cancelRequested'] : [])]
        const projection = names.flatMap(name => [`'${name}'`, `json_extract(body,'$.${name}')`]).join(',')
        const rows = db.prepare(`SELECT rowid AS sequence,json_object(${projection},'title',substr(json_extract(body,'$.title'),1,400),
          'lastDecision',json_object('action',json_extract(body,'$.lastDecision.action'),'summary',substr(json_extract(body,'$.lastDecision.summary'),1,400))) body
          FROM ${table} WHERE ${conditions.join(' AND ')} ORDER BY rowid LIMIT ?`).all(...params)
        const items = rows.slice(0, limit).map(row => ({ ...JSON.parse(row.body), sequence: row.sequence }))
        return { items, nextAfter: rows.length > limit ? items.at(-1).sequence : null }
      }
      if(q.kind==='router.daily-knowledge-sources'){
        const from=ingressTimestamp(q.from),through=ingressTimestamp(q.through)
        const cursorAt=q.after?ingressTimestamp(q.after.at):from,cursorId=q.after?.id??0
        if(!from||!through||!cursorAt||cursorAt<from||cursorAt>through||!Number.isSafeInteger(cursorId)||cursorId<0)fail('DYNAMIC_ARGUMENT_INVALID')
        const time="json_extract(body,'$.timestamp')"
        const rows=db.prepare(`SELECT rowid AS id,${time} AS at,
          json_object('sourceId',json_extract(body,'$.sourceId'),'groupId',json_extract(body,'$.groupId'),
            'messageId',json_extract(body,'$.messageId'),'actorId',json_extract(body,'$.actorId'),
            'version',json_extract(body,'$.version'),'timestamp',${time},'text',json_extract(body,'$.text')) AS body
          FROM dynamic_sources WHERE json_extract(body,'$.channel') IN ('im','chat-room')
            AND ${time} BETWEEN ? AND ? AND (${time}>? OR rowid>?)
          ORDER BY ${time},rowid LIMIT 9`).all(cursorAt,through,cursorAt,cursorId)
        const items=rows.slice(0,8).map(row=>JSON.parse(row.body)),last=rows[7]
        return {items,nextAfter:rows.length>8?{at:last.at,id:last.id}:null}
      }
      if (q.kind === 'ingress.policy') value = { instanceId, ingressEpoch: boundIngressEpoch }
      else if (q.kind === 'coordination.retireObservation.check') fail('INDEPENDENT_COORDINATION_RETIRED')
      else if (q.kind === 'coordination.runtime') value = ({mode:'retired'})
      else if (q.kind === 'coordination.retirement') value = JSON.parse(db.prepare("SELECT value FROM dynamic_meta WHERE key='independentCoordinationRetired'").get().value)
      else if (q.kind === 'coordination.assessments') value = []
      else if (q.kind === 'coordination.list') value = all('dynamic_coordination').filter(c => !q.groupId || c.groupId === q.groupId)
      else if (q.kind === 'coordination.get') value = { coordination: get('dynamic_coordination', q.coordinationId),
        members: all('dynamic_coordination_members').filter(m => m.coordinationId === q.coordinationId).map(member => ({...member,eligible:false,waitingReason:{code:'coordination-feature-removed'}})) }
      else if (q.kind === 'coordination.consumer.get') value = get('dynamic_coordination_consumers', q.consumerId, true)
      else if (q.kind === 'task.events') value = taskEvents(q.after ?? 0, q.limit ?? 100)
      else if (q.kind === 'coordination.source') value = get('dynamic_coordination_sources', digest({ unitId: q.unitId, revision: q.revision }), true)
      else if (q.kind === 'coordination.source.list') value = all('dynamic_coordination_sources').filter(s => !q.groupId || s.groupId === q.groupId)
      else if (q.kind === 'coordination.schedule.list') value = all('dynamic_coordination_schedules').filter(s => !q.coordinationId || s.coordinationId === q.coordinationId)
      else if (q.kind === 'coordination.occurrence.list') value = all('dynamic_coordination_occurrences').filter(o => !q.coordinationId || o.coordinationId === q.coordinationId)
      else if (q.kind === 'coordination.occurrence.get') value = get('dynamic_coordination_occurrences', q.occurrenceId)
      else if (q.kind === 'coordination.job.list') value = all('dynamic_coordination_jobs')
      else if (q.kind === 'task.dependencies-ready') value = routerLedger.dependenciesReady(get('dynamic_tasks',q.taskId))
      else if (q.kind === 'task.web-input-history') value = taskWebInputHistory(q)
      else if(q.kind==='task.reported-delivery-files')value=reportedDeliveryFiles(get('dynamic_tasks',q.taskId,true),q.conversationId,q.requirementRevision)
      else if (q.kind === 'task.get') {value = get('dynamic_tasks', q.taskId, true);if(value)value={...value,dependencies:routerLedger.query({kind:'router.dependencies',taskId:q.taskId}),dependenciesReady:routerLedger.dependenciesReady(value)}}
      else if (q.kind === 'task.decisions') {
        get('dynamic_tasks', q.taskId)
        const before = q.before ?? Number.MAX_SAFE_INTEGER, limit = q.limit ?? 20
        if (!Number.isSafeInteger(before) || before < 1 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) fail('DYNAMIC_ARGUMENT_INVALID')
        const rows = db.prepare(`WITH page_ids AS MATERIALIZED (SELECT id,rowid AS sequence FROM dynamic_receipts
          WHERE json_type(body,'$.taskDecision')='object' AND json_extract(body,'$.taskDecision.taskId')=? AND rowid<?
          ORDER BY rowid DESC LIMIT ?) SELECT p.sequence,r.body AS live_body,a.body AS archive_body,
          json_extract(r.body,'$.archivedTaskId') AS archived_task FROM page_ids p JOIN dynamic_receipts r ON r.id=p.id
          LEFT JOIN dynamic_archived_receipts a ON a.id=p.id ORDER BY p.sequence DESC`).all(q.taskId, before, limit + 1)
        const decisions = rows.slice(0, limit).map(row => {
          if (row.archived_task && !row.archive_body) fail('DYNAMIC_ARCHIVE_RECEIPT_MISSING')
          return { ...JSON.parse(row.archive_body ?? row.live_body).taskDecision, sequence: row.sequence }
        })
        value = { taskId: q.taskId, decisions, nextBefore: rows.length > limit ? decisions.at(-1).sequence : null }
      }
      else if (q.kind === 'task.transcript-titles') {
        if (typeof q.groupId !== 'string' || !q.groupId) fail('DYNAMIC_ARGUMENT_INVALID')
        const field = body => `json_extract(${body},'$.groupId')`
        const columns = body => `json_extract(${body},'$.taskId') AS taskId,${field(body)} AS groupId,json_extract(${body},'$.title') AS title`
        if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='observer_task_index'").get()){
          const body='coalesce(d.body,a.body)'
          value=db.prepare(`SELECT ${columns(body)} FROM observer_task_index i LEFT JOIN dynamic_tasks d ON d.id=i.id LEFT JOIN dynamic_archived_tasks a ON a.id=i.id WHERE i.group_id=? AND ${field(body)}=? ORDER BY i.id`).all(q.groupId,q.groupId)
        }else{
          const select=table=>`SELECT ${columns('body')} FROM ${table} WHERE ${field('body')}=?`
          value=db.prepare(select('dynamic_tasks')+' UNION ALL '+select('dynamic_archived_tasks')+' ORDER BY taskId').all(q.groupId,q.groupId)
        }
      }
      else if (q.kind === 'task.list') {
        const group = q.groupId ? " AND json_extract(body,'$.groupId')=?" : '', args = q.groupId ? [q.groupId] : []
        const active = "SELECT body FROM dynamic_tasks WHERE coalesce(json_type(body,'$.archivedAt'),'null')='null'" + group
        const liveAll = 'SELECT body FROM dynamic_tasks WHERE 1' + group
        const legacyArchived = "SELECT body FROM dynamic_tasks WHERE coalesce(json_type(body,'$.archivedAt'),'null')!='null'" + group
        const archived = "SELECT body FROM dynamic_archived_tasks WHERE 1" + group
        value = q.archived === 'all' ? db.prepare(liveAll + ' UNION ALL ' + archived).all(...args,...args).map(row=>JSON.parse(row.body))
          : q.archived ? db.prepare(legacyArchived + ' UNION ALL ' + archived).all(...args,...args).map(row=>JSON.parse(row.body)) : db.prepare(active).all(...args).map(row=>JSON.parse(row.body))
      }
      else if (q.kind === 'task.blockers') value = blockers(q.taskId)
      else if (q.kind === 'task.binding') value = bindingOf(get('dynamic_tasks', q.taskId))
      else if(q.kind==='observer.timing.missing')value=missingInterruptedTimings(get('dynamic_tasks',q.taskId),readTaskTimingRows(db,[q.taskId]))
      else if (q.kind === 'execution.get') value = executionViews([get('dynamic_executions', q.executionId, true)])[0]
      else if (q.kind === 'execution.list') value = executionViews(q.taskId ? execs(q.taskId) : all('dynamic_executions'))
      else if (q.kind === 'execution.binding') value = executionBinding(get('dynamic_executions', q.executionId))
      else if (q.kind === 'execution.current') { const e = boundExecution(q.binding); value = !e.drained && e.status === 'running' && executionCurrent(e) }
      else if (q.kind === 'execution.recovery-current') { const e = boundExecution(q.binding); value = !e.drained && e.recovering === true }
      else if (q.kind === 'execution.team') {
        const source = boundExecution(q.binding), task = assertScope(q.binding)
        value = { taskId: task.taskId, executionId: source.executionId, executions: execs(task.taskId).map(execution => ({
          executionId: execution.executionId, sessionId: execution.sessionId, inputVersion: execution.inputVersion,
          requirementRevision: execution.requirementRevision, controlRevision: execution.controlRevision,
          title: executionSessionTitle(execution), status: execution.status, objective: execution.input?.objective ?? '',
          context: execution.input?.context ?? '', resourceKeys: execution.resourceKeys ?? [],
          result: execution.result ?? null, stageProgress: execution.stageProgress ?? null,
        })) }
      }
      else if (q.kind === 'execution.resources') {
        // 身份与资源在同一次账本查询中核验，续办前的租约不能读取新的持锁证明。
        const execution = boundExecution(q.binding)
        assertScope(q.binding)
        const { resources } = executionViews([execution])[0]
        value = { taskId: execution.taskId, executionId: execution.executionId, sessionId: execution.sessionId,
          requirementRevision: execution.requirementRevision, controlRevision: execution.controlRevision,
          inputVersion: execution.inputVersion, leaseEpoch: execution.leaseEpoch, resourcePhase: resourceCatalog.executionPhase(execution), resources }
      }
      else if (q.kind === 'operation.get') value = get('dynamic_operations', q.operationId, true)
      else if (q.kind === 'operation.list') value = ops(q.taskId)
      else if(q.kind==='task.peer.list'){
        const task=get('dynamic_tasks',q.taskId,true)
        value=!peerAvailable(task)||!task.metadata?.work?[]:all('dynamic_tasks',"WHERE json_extract(body,'$.metadata.work.id')=? ORDER BY rowid",[task.metadata.work.id])
          .filter(peer=>sameCollaboration(task,peer)&&peerAvailable(peer)&&(!q.role||peer.metadata.work.role===q.role)).map(peerProjection)
      }
      else if (q.kind === 'wake.list') value = wakes(q.taskId).filter(item => !q.state || item.state === q.state)
      else if (q.kind === 'task.milestone') {
        const task=get('dynamic_tasks',q.taskId,true), m=currentTaskMilestone(task)
        value=taskMilestoneView(task,m?.notificationId?get('dynamic_notifications',m.notificationId,true):null)??null
      }
      else if (q.kind === 'notification.get') value = get('dynamic_notifications', q.notificationId, true)
      else if (q.kind === 'notification.by-message-id') value = all('dynamic_notifications',
        "WHERE json_extract(body,'$.receipt.messageId')=? AND json_extract(body,'$.state')='delivered' LIMIT 2",
        [text(q.messageId,'messageId')])
      else if (q.kind === 'notification.private-retraction') value = !!db.prepare(
        "SELECT 1 FROM dynamic_sources WHERE json_extract(body,'$.groupId')=? AND json_extract(body,'$.messageId')=? AND json_extract(body,'$.retracted')=1 LIMIT 1")
        .get(text(q.scopeId,'scopeId'),text(q.messageId,'messageId'))
      else if (q.kind === 'notification.connected-recall-receipts') value = db.prepare(
        `SELECT n.rowid AS sequence,n.body FROM dynamic_notifications n
          JOIN dynamic_sources origin ON origin.id=json_extract(n.body,'$.payload.sourceId')
          WHERE (? IS NULL OR n.rowid<?) AND json_extract(n.body,'$.state')='delivered'
          AND json_extract(n.body,'$.kind') IN ('router-reply','platform-reply')
          AND length(json_extract(n.body,'$.receipt.messageId'))>0
          AND coalesce(json_extract(n.body,'$.payload.audience'),'')<>'operator'
          AND json_extract(n.body,'$.payload.artifact') IS NULL
          AND coalesce(json_array_length(n.body,'$.payload.artifactFiles'),0)=0
          AND json_extract(n.body,'$.payload.taskDelivery') IS NULL
          AND instr(lower(json_extract(n.body,'$.payload.text')),lower(?))>0
          AND EXISTS (SELECT 1 FROM json_each(?) s
            WHERE json_extract(s.value,'$.groupId')=json_extract(n.body,'$.payload.conversationId')
              AND json_extract(s.value,'$.groupId')=json_extract(origin.body,'$.groupId')
              AND json_extract(s.value,'$.nativeId')=json_extract(n.body,'$.receipt.conversationId')
              AND json_extract(origin.body,'$.actorId') IN (SELECT value FROM json_each(s.value,'$.actorIds')))
          ORDER BY n.rowid DESC LIMIT 11`)
        .all(q.cursor??null,q.cursor??null,text(q.keyword,'keyword'),JSON.stringify(q.scopes))
        .map(({sequence,body})=>({sequence,notice:JSON.parse(body)}))
      else if (q.kind === 'notification.directory-direct-receipts') value = all('dynamic_notifications',
        `WHERE json_extract(body,'$.state')='delivered' AND (
          (json_extract(body,'$.kind')='cross-channel-reply'
            AND json_extract(body,'$.payload.channelDestination.type')='chat'
            AND json_extract(body,'$.payload.channelDestination.channelId') IN (SELECT value FROM json_each(?))
            AND json_extract(body,'$.payload.directRecipient.accountId')=?
            AND (? IS NULL OR json_extract(body,'$.payload.directRecipient.peerId')=?)
            AND json_extract(body,'$.receipt.conversationId')=json_extract(body,'$.payload.channelDestination.conversationId')
            AND (? IS NULL OR json_extract(body,'$.receipt.conversationId')=?))
          OR (? IS NOT NULL AND json_extract(body,'$.kind') IN ('router-reply','platform-reply')
            AND json_extract(body,'$.payload.conversationId')=? AND json_extract(body,'$.receipt.conversationId')=?))
          AND length(json_extract(body,'$.receipt.messageId'))>0
          AND COALESCE(json_extract(body,'$.payload.audience'),'')<>'operator'
          AND json_extract(body,'$.payload.artifact') IS NULL
          AND COALESCE(json_array_length(body,'$.payload.artifactFiles'),0)=0
          AND json_extract(body,'$.payload.taskDelivery') IS NULL
          AND (? = '' OR instr(lower(json_extract(body,'$.payload.text')),lower(?))>0
            OR (? IS NOT NULL AND EXISTS(SELECT 1 FROM dynamic_sources origin
               WHERE origin.id=json_extract(dynamic_notifications.body,'$.payload.sourceId')
                 AND json_extract(origin.body,'$.groupId')=?
                 AND instr(lower(json_extract(origin.body,'$.text')),lower(?))>0)))
          ORDER BY COALESCE(json_extract(body,'$.receipt.sentAt'),json_extract(body,'$.receipt.observedAt'),json_extract(body,'$.updatedAt')) DESC, id
          LIMIT ? OFFSET ?`,
        [JSON.stringify(q.channelIds??[]),text(q.accountId,'accountId'),q.peerId??null,q.peerId??null,
          q.conversationId??null,q.conversationId??null,q.scopeId??null,q.scopeId??null,q.conversationId??null,q.keyword??'',q.keyword??'',q.scopeId??null,q.scopeId??null,q.keyword??'',Math.min(10,Math.max(1,q.limit??5))+(q.scopeId?1:0),q.scopeId?Math.max(0,Math.min(10000,q.offset??0)):0])
      else if (q.kind === 'notification.list') value = (q.taskId ? taskRows('dynamic_notifications', q.taskId) : all('dynamic_notifications')).filter(item => (!q.taskId || item.taskId === q.taskId) && (!q.groupId || item.payload?.conversationId === q.groupId) && (!q.state || item.state === q.state))
      else if (q.kind === 'legacy.list') value = all('dynamic_legacy_blockers')
      else if (q.kind === 'resource.list') value = db.prepare('SELECT resource_key AS resourceKey,holder FROM dynamic_resource_locks ORDER BY resource_key').all()
      else if (q.kind === 'resource.catalog') value = resourceCatalog.snapshot
      else if (q.kind === 'source.get') value = get('dynamic_sources', q.sourceId, true)
      else if (q.kind === 'source.has-newer-version') value = sourceHasNewerVersion(db, {
        groupId: text(q.groupId, 'groupId'), messageId: text(q.messageId, 'messageId'), messageVersion: integer(q.messageVersion, 'messageVersion'),
      })
      else if (q.kind === 'source.list') value = all('dynamic_sources', q.groupId ? "WHERE json_extract(body,'$.groupId')=?" : '', q.groupId ? [q.groupId] : []).filter(item => !item.archiveRestoreHold && (!q.groupId || item.groupId === q.groupId) && (!q.unrouted || !item.routed) && (!q.status || (q.status === 'routed' ? !!item.routed : !item.routed)))
      else if (q.kind === 'group.get') value = get('dynamic_groups', q.groupId, true)
      else if (q.kind === 'group.list') value = all('dynamic_groups')
      else if (q.kind === 'receipt.get') { const row = readReceiptRow(db, q.id); value = row ? JSON.parse(row.body) : null }
      else if (q.kind === 'recovery.pending') value = {
        tasks: all('dynamic_tasks', "WHERE json_extract(body,'$.drained') IS NOT 1").filter(item => !item.drained),
        groups: all('dynamic_groups', "WHERE json_extract(body,'$.drained') IS NOT 1").filter(item => !item.drained),
        executions: all('dynamic_executions', "WHERE json_extract(body,'$.drained') IS NOT 1 OR json_extract(body,'$.status')='queued'").filter(item => !item.drained || item.status === 'queued'),
        operations: all('dynamic_operations', "WHERE coalesce(json_extract(body,'$.state'),'') NOT IN ('succeeded','failed','cancelled') ORDER BY rowid").filter(operationBlocksRecovery),
        notifications: all('dynamic_notifications', "WHERE coalesce(json_extract(body,'$.state'),'') NOT IN ('delivered','failed')").filter(item => !['delivered','failed'].includes(item.state)), legacy: legacy() }
      else fail('DYNAMIC_QUERY_UNKNOWN', q.kind)
      if (q.kind === 'task.get' && value && restartReopenEligible(value)) value = { ...value, restartRecoveryEligible: true }
      if (q.kind === 'task.get'&&value&&taskMilestonePending(value,id=>get('dynamic_notifications',id,true)))value={...value,milestoneDeliveryPending:true}
      if (q.kind === 'task.list') value = value.map(projectTaskClosure).map(task => ({...(restartReopenEligible(task) ? { ...task, restartRecoveryEligible: true } : task), dependenciesReady:routerLedger.dependenciesReady(task),...taskMilestonePending(task,id=>get('dynamic_notifications',id,true))?{milestoneDeliveryPending:true}:{}}))
      // 这些查询的全部嵌套值已由 SQLite 正文新解析；不再为隔离副本重复展开历史。
      if (['task.list', 'execution.list', 'source.list', 'recovery.pending'].includes(q.kind)) return value
      return clone(value)
    },
    async close() {
      if (closed) return
      try { if (healthy) transaction(() => db.prepare('DELETE FROM dynamic_meta WHERE key=\'owner\' AND value=?').run(incarnation));
        else db.prepare("DELETE FROM dynamic_meta WHERE key='owner' AND value=?").run(incarnation) }
      finally { closed = true; closeConnections() }
    },
  })
}
