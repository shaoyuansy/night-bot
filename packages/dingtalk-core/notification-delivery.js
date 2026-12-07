// Only a synchronous Host pre-send fence can mint a resend-authorizing proof; a transport or
// model-supplied error code cannot turn an unknown external send into not-sent. A transport may
// only report a platform rejection bound to the original send, which settles as failed without resend.
const hostCancelled = new WeakSet()
export function cancelNotificationBeforeSend() {
  const error=Object.assign(new Error('PLATFORM_SCHEDULE_CANCELLED'),{code:'PLATFORM_SCHEDULE_CANCELLED',knownNotSent:true,retryable:false})
  hostCancelled.add(error);throw error
}
import { quotedSendRejectionProof, persistedUuidSendRejectionProof, persistedMentionSendRejectionProof, persistedReplySendRejectionProof, taskReplySendRetryProof } from './group-message.js'
import { createHash, randomUUID } from 'node:crypto'

// Diagnostics are bounded and scrubbed before they cross the durable/UI boundary.
export function safeNotificationDetail(value, depth = 0) {
  if (depth > 8) return '[truncated]'
  if (typeof value === 'string') return value
    .replace(/\b(Bearer\s+)[^\s"']+/giu, '$1[redacted]')
    .replace(/((?:access[_-]?token|refresh[_-]?token|api[_-]?key|authorization|password|secret|sig|signature|x-amz-signature|x-amz-credential|x-amz-security-token)["']?\s*[:=]\s*["']?)[^\s"'&,}]+/giu, '$1[redacted]')
    .replace(/https?:\/\/[^\s"'<>]+/giu, url => url.includes('?') ? url.split('?')[0] + '?[redacted]' : url)
    .slice(0, 4096)
  if (Array.isArray(value)) return value.slice(0, 32).map(item => safeNotificationDetail(item, depth + 1))
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).slice(0, 64).map(([key, item]) => [key,
    /^(?:authorization|password|secret|.*token|api[_-]?key|sig|signature|x-amz-signature|x-amz-credential)$/iu.test(key) ? '[redacted]' : safeNotificationDetail(item, depth + 1)]))
  return value ?? null
}
export function notificationErrorDetail(error, phase) {
  return safeNotificationDetail({ phase, name: error.name, message: error.message, code: error.code,
    serverErrorCode: error.serverErrorCode, reason: error.reason, origin: error.origin, operation: error.operation, retryable: error.retryable, knownNotSent: error.knownNotSent === true, proof: error.proof, exitCode: error.exitCode, stdout: error.stdout, stderr: error.stderr })
}
const deliveredProof = proof => proof && typeof proof.messageId === 'string' && proof.messageId.trim() && proof.visible !== false && !proof.error && (proof.deliveryStatus === undefined && proof.status === undefined || ['success', 'delivered', 'sent', 'SUCCESS'].includes(proof.deliveryStatus ?? proof.status))
const evidence = proof => `notification-readback:${createHash('sha256').update(JSON.stringify(proof)).digest('hex')}`

export function notificationRetryAt(notification, error, phase, now = Date.now()) {
  const rateLimited = error?.serverErrorCode === 'RATE_LIMIT_ERROR' || error?.code === 'RATE_LIMIT_ERROR'
  const base = rateLimited ? 60000 : error?.knownNotSent ? 60000 : 5000
  const attempt = phase === 'send' ? notification.sendAttemptCount ?? 1 : notification.readbackAttemptCount ?? 0
  const delay = Math.min(300000, base * 2 ** Math.min(6, Math.max(0, attempt - (phase === 'send' ? 1 : 0))))
  const serverDelay = Number.isFinite(error?.retryAfterMs) && error.retryAfterMs > 0 ? error.retryAfterMs : 0
  return new Date(now + Math.max(delay, serverDelay)).toISOString()
}

const knownPreSendRejection = (error, notification) => error.knownNotSent === true && !!(quotedSendRejectionProof(error, {
  groupId: notification.payload.conversationId, replyToMessageId: notification.payload.sourceMessageId,
  replyToSenderOpenDingTalkId: notification.payload.actorId, idempotencyKey: notification.id,
}) ?? transportSendRejectionProof(error, { conversationId: notification.payload.conversationId, idempotencyKey: notification.id }))

// 传输层只有在平台明确拒绝时携带与原发送参数绑定的证据；该证据只能结清为未发送失败，
// 不能像 Host 预发送证明那样授权重发，超时、断线或裸 knownNotSent 标记仍保持未知。
export const transportSendRejectionProof = (error, request) => {
  const proof = error?.proof
  if (error?.knownNotSent !== true || error.retryable !== false || error.code !== 'CHANNEL_SEND_REJECTED' || !proof || proof.kind !== 'channel-send-rejected'
    || !Number.isInteger(proof.platformCode) || proof.platformCode === 0 || typeof proof.origin !== 'string' || !proof.origin.trim()
    || typeof proof.operation !== 'string' || !proof.operation.trim() || proof.conversationId !== request.conversationId
    || proof.idempotencyKey !== request.idempotencyKey
    || !(proof.replyToMessageId === null || typeof proof.replyToMessageId === 'string' && proof.replyToMessageId.trim())) return undefined
  return proof
}

export const persistedTransportSendRejectionProof = notification => {
  const id = notification?.id, permit = notification?.sendPermit, failure = notification?.deliveryError
  if (notification?.state !== 'unknown' || notification.sendAttemptCount !== 1 || notification.ack != null || notification.receipt != null
    || failure?.phase !== 'send' || typeof id !== 'string' || !id.trim() || !/^[a-f0-9]{64}$/u.test(notification.payloadDigest ?? '')
    || permit?.notificationId !== id || permit.payloadDigest !== notification.payloadDigest || permit.attempt !== 1
    || typeof notification.dispatchToken !== 'string' || !notification.dispatchToken.trim() || permit.fence !== notification.dispatchToken) return undefined
  return transportSendRejectionProof(failure, { conversationId: notification.payload.conversationId, idempotencyKey: id })
}

export function taskNotificationRecovery(notification) {
  const expectedToken = createHash('sha256').update(JSON.stringify([
    notification.id, notification.state, notification.sendAttemptCount ?? 0, notification.readbackAttemptCount ?? 0,
    notification.dispatchToken ?? null, notification.updatedAt ?? null, notification.nextAttemptAt ?? null,
    notification.recoveryToken ?? null, notification.payloadDigest ?? null, notification.ack ?? null,
    notification.receipt ?? null, notification.deliveryError ?? null, notification.retirement ?? null, notification.recall ?? null,
  ])).digest('hex')
  let action = null, reason = 'not-recoverable'
  if (notification.retirement || notification.recall || ['delivered', 'superseded'].includes(notification.state)) reason = 'terminal'
  else if (['unknown', 'starting'].includes(notification.state)) { action = 'readback'; reason = 'delivery-unconfirmed' }
  else if (notification.state === 'prepared') { action = 'send'; reason = 'not-started' }
  else if (notification.state === 'failed' && !notification.ack && !notification.receipt
    && notification.deliveryError?.phase === 'send' && notification.deliveryError.retryable === true
    && knownPreSendRejection(notification.deliveryError, notification)) { action = 'send'; reason = 'proven-not-sent' }
  else if (taskReplySendRetryProof(notification)) { action = 'send'; reason = 'local-validation-reassessment' }
  return { action, expectedToken, reason }
}

const notificationFlights = new WeakMap()
const recoveryError = code => Object.assign(new Error(code), { code, statusCode: 409 })
async function notificationFlight({ notification, command }, manual, run) {
  let active = notificationFlights.get(command)
  if (!active) { active = new Set(); notificationFlights.set(command, active) }
  if (active.has(notification.id)) {
    if (manual) throw recoveryError('TASK_NOTIFICATION_RECOVERY_IN_PROGRESS')
    return { inProgress: true }
  }
  active.add(notification.id)
  try { return await run() }
  finally { active.delete(notification.id) }
}

export async function retryTaskNotification(options) {
  return notificationFlight(options, true, async () => {
    const { notification, expectedToken, notifications, command } = options
    const ready = action => notifications && (!action || typeof notifications[action === 'send' ? 'send' : 'readback'] === 'function')
    if (!ready(taskNotificationRecovery(notification).action)) throw recoveryError('TASK_NOTIFICATION_RECOVERY_UNAVAILABLE')
    const started = await command('notification.recovery.start', { notificationId: notification.id, expectedToken })
    if (started.replayed) throw recoveryError('DYNAMIC_NOTIFICATION_RECOVERY_STALE')
    let current = started.result.notification
    const { action } = taskNotificationRecovery(current)
    if (!ready(action)) throw recoveryError('TASK_NOTIFICATION_RECOVERY_UNAVAILABLE')
    if (action === 'send' && taskReplySendRetryProof(current)) {
      current = (await command('notification.retry', { notificationId: current.id, recoveryToken: current.recoveryToken })).result.notification
    }
    const result = await deliverNotification({ ...options, notification: current, readbackOnly: action === 'readback' })
    return { status: 'attempted', action, ...result }
  })
}

export async function deliverTaskNotification(options) {
  return notificationFlight(options, false, () => deliverNotification(options))
}

async function deliverNotification({ notification, notifications, command, onStage = async () => {}, deferReadback = false, readbackOnly = false }) {
  const measure = async (current, phase, action) => {
    const stage = { spanId: `${phase}:${current.id}:${randomUUID()}`, stage: phase, requestId: current.id,
      attempt: phase === 'send' ? current.sendAttemptCount ?? 1 : (current.readbackAttemptCount ?? 0) + 1,
      startedAt: new Date().toISOString(), completedAt: null }
    await onStage(current, stage)
    try { return await action() }
    finally { await onStage(current, { ...stage, completedAt: new Date().toISOString() }) }
  }
  if (!notifications || notification.state === 'delivered') return
  const persistedRejection = persistedUuidSendRejectionProof(notification) ?? persistedMentionSendRejectionProof(notification) ?? persistedReplySendRejectionProof(notification) ?? persistedTransportSendRejectionProof(notification)
  if (!readbackOnly && persistedRejection) {
    // 原尝试的完整参数拒绝证据只能结清为未发送失败，不能借升级重放历史提醒。
    await command('notification.reconcile', { notificationId: notification.id, state: 'failed', receipt: null,
      error: { ...notification.deliveryError, knownNotSent: true, retryable: false, proof: persistedRejection }, evidenceRef: evidence(persistedRejection) })
    return
  }
  if (!readbackOnly && notification.state === 'unknown' && !notification.ack && !notification.receipt && notification.deliveryError?.phase === 'send'
    && quotedSendRejectionProof(notification.deliveryError, { groupId: notification.payload.conversationId, replyToMessageId: notification.payload.sourceMessageId,
      replyToSenderOpenDingTalkId: notification.payload.actorId, idempotencyKey: notification.id })) {
    notification = (await command('notification.rejectBeforeSend', { notificationId: notification.id })).result.notification
  }
  if (Date.parse(notification.nextAttemptAt ?? '') > Date.now()) return
  if (notification.state === 'failed') {
    if (notifications.canDisclose && !await notifications.canDisclose(notification)) return
    if (notification.deliveryError?.knownNotSent !== true || notification.deliveryError?.retryable !== true) return
    const retried = await command('notification.retry', { notificationId: notification.id })
    notification = retried.result.notification
    if (notification.state !== 'prepared') return
  }
  if (notification.state === 'unknown' || notification.state === 'starting') {
    try {
      const proof = notifications.readback ? await measure(notification, 'readback', () => notifications.readback({ ...notification, ack: notification.ack ?? notification.receipt })) : undefined
      if (deliveredProof(proof)) await command('notification.reconcile', { notificationId: notification.id, phase: 'readback', state: 'delivered', receipt: safeNotificationDetail(proof), evidenceRef: evidence(proof) })
      else await command('notification.diagnostic', { notificationId: notification.id, nextAttemptAt: notificationRetryAt(notification, null, 'readback') })
    } catch (error) {
      error.notificationPhase = 'readback'
      error.notificationRetryAt = notificationRetryAt(notification, error, 'readback')
      await command('notification.diagnostic', { notificationId: notification.id, error: notificationErrorDetail(error, 'readback'), nextAttemptAt: error.notificationRetryAt })
      throw error
    }
    return
  }
  if (notifications.canDisclose && !await notifications.canDisclose(notification)) return
  let started
  try { started = await command('notification.start', { notificationId: notification.id }, `notification-start:${notification.id}:${notification.sendAttemptCount ?? 0}`) }
  catch (error) {
    // 后续来源仍在处理时保持 prepared；本轮不占发送槽重试，完成事实会重新唤醒。
    if (error.code === 'DYNAMIC_NOTIFICATION_SOURCE_PENDING') return { sourcePending: true }
    throw error
  }
  if (!started.dispatchEligible) return
  const claimed = started.result.notification
  let ack, phase = 'send'
  try {
    ack = await measure(claimed, 'send', () => notifications.send(claimed))
    await command('notification.ack', { notificationId: claimed.id, dispatchToken: claimed.dispatchToken, ack: safeNotificationDetail(ack) }, `notification-ack:${claimed.id}:${claimed.dispatchToken}`)
    // The service schedules confirmation separately after the ACK is durable.
    if (deferReadback) return { acknowledged: true }
    phase = 'readback'
    const proof = notifications.readback ? await measure(claimed, 'readback', () => notifications.readback({ ...claimed, ack })) : undefined
    await command('notification.receipt', { notificationId: claimed.id, dispatchToken: claimed.dispatchToken,
      phase: 'readback', state: deliveredProof(proof) ? 'delivered' : 'unknown', receipt: safeNotificationDetail(deliveredProof(proof) ? proof : ack),
      ...(deliveredProof(proof) ? {} : { nextAttemptAt: notificationRetryAt(claimed, null, 'readback') }) }, `notification-receipt:${claimed.id}:${claimed.dispatchToken}`)
  } catch (error) {
    const localRejection = phase === 'send' && persistedReplySendRejectionProof({ ...claimed, state: 'unknown',
      ack, receipt: null, deliveryError: notificationErrorDetail(error, phase) })
    const rejected = !!localRejection || phase === 'send' && (hostCancelled.has(error)||knownPreSendRejection(error, claimed))
    error.knownNotSent = rejected
    if (localRejection) { error.retryable = false; error.proof = localRejection }
    error.notificationPhase = phase
    error.notificationRetryAt = localRejection ? null : notificationRetryAt(claimed, error, phase)
    await command('notification.receipt', { notificationId: claimed.id, dispatchToken: claimed.dispatchToken,
      phase, state: rejected ? 'failed' : 'unknown', receipt: safeNotificationDetail(ack), error: notificationErrorDetail(error, phase),
      nextAttemptAt: error.notificationRetryAt }, `notification-receipt:${claimed.id}:${claimed.dispatchToken}`)
    throw error
  }
}

// Recall is a separate durable effect: the human answer is already committed.
export async function recallTaskOperatorNotification({ notification, notifications, command }) {
  if (!notifications?.recall || notification.recall?.state === 'recalled'
    || Date.parse(notification.recall?.nextAttemptAt ?? '') > Date.now()) return
  const started = await command('notification.recall.start', { notificationId: notification.id })
  if (!started.dispatchEligible) return
  const claimed = started.result.notification
  try {
    const proof = await notifications.recall(claimed)
    if (proof?.messageId !== claimed.receipt.messageId || proof.conversationId !== claimed.receipt.conversationId
      || proof.recallStatus !== 'SUCCESS') throw new Error('TASK_NOTIFICATION_RECALL_UNCONFIRMED')
    await command('notification.recall.result', { notificationId: claimed.id, token: claimed.recall.token,
      state: 'recalled', evidenceRef: evidence(proof), proof: safeNotificationDetail(proof) })
  } catch (error) {
    await command('notification.recall.result', { notificationId: claimed.id, token: claimed.recall.token,
      state: 'failed', error: notificationErrorDetail(error, 'recall'),
      nextAttemptAt: notificationRetryAt({ readbackAttemptCount: claimed.recall.attempts }, error, 'readback') })
    throw error
  }
}
