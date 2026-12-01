import { z } from 'zod'
import {formatTaskConversationReply} from './group-reply-format.js'

// Shared by Topic decisions, task facts and platform replies. Source provenance
// is deliberately not a quote or a default notification recipient.
export const groupNotificationFields = {
  replyToMessageId: z.string().min(1).optional().describe('可选的受信引用消息；原生引用可能隐式通知作者。无法确认不会重复提及时省略引用，使用普通 Markdown 消息。'),
  atOpenDingTalkIds: z.array(z.string().min(1)).optional().describe('按本次结果与上下文选择受信成员 ID，可多人。明确不提及时填空数组；不能按名字猜 ID 或默认选择最近发言人。'),
  atAll: z.boolean().optional().describe('只有本次通知明确面向全群时设 true；与指定成员提及、引用互斥。不以正文“@所有人”代替。'),
}
export const finalNotificationFields = { ...groupNotificationFields,
  replyToMessageId: groupNotificationFields.replyToMessageId.describe('可选的受信上下文来源。最终结果统一发送普通 Markdown，不将此字段作为原生引用或隐式通知对象。'),
}
export const groupNotificationInstructions = '通知对象依据当前事项、原需求与明确交付对象选择，可包括多个需求人、验收人或知会人；来源作者、最新发言人不自动成为接收人，也不自动加入所有历史参与者。填写 atOpenDingTalkIds 的受信身份；身份不确定不猜测，明确不提及时填空数组。本次通知明确面向全群时填写 atAll=true 并省略单人提及和引用，不能仅因发在群里就通知全群。引用可能隐式@作者；不能通知无关引用作者或重复@，无法确认时省略 replyToMessageId，使用普通 Markdown 与结构化提及。保留完整链接、段落和列表；正文不手写@姓名或@所有人。附件随本次最终说明连续交付，不另行裸发；署名由 Host 添加。'

// Existing Night records keep their original bytes; only the read view is neutral.
export function notificationAudience(value={}) {
  const recipientActorIds=value.recipientActorIds??value.atOpenDingTalkIds
  const replyToActorId=value.replyToActorId??value.replyToSenderOpenDingTalkId
  return {...value.replyToMessageId!==undefined?{replyToMessageId:value.replyToMessageId}:{},
    ...replyToActorId!==undefined?{replyToActorId}:{},
    ...recipientActorIds!==undefined?{recipientActorIds}:{},...value.atAll!==undefined?{atAll:value.atAll}:{}}
}

// The resident timeline is a historical projection, not the public actor contract.
export const conversationMessageActorId=message=>message.actorId??message.senderOpenDingTalkId
export const conversationNotificationFields={
  replyToMessageId:groupNotificationFields.replyToMessageId,
  recipientActorIds:z.array(z.string().min(1)).optional().describe('当前会话受信actor ID，可多人；[]明确不提及，不按姓名猜ID或默认选择所有参与人。'),
  atAll:groupNotificationFields.atAll,
}
export const finalConversationNotificationFields={...conversationNotificationFields,replyToMessageId:finalNotificationFields.replyToMessageId}
export const conversationNotificationInstructions=groupNotificationInstructions.replaceAll('atOpenDingTalkIds','recipientActorIds')

export function conversationNotificationRouting(messages,{replyToMessageId,recipientActorIds,atAll}={}, {quote=true}={}) {
  const participants=messages.filter(message=>conversationMessageActorId(message)&&!['web','internal'].includes(message.sourceKind))
  const target=participants.find(message=>message.messageId===replyToMessageId)
  if(replyToMessageId&&!target)throw new Error('group_reply_target_not_in_topic')
  if(atAll!==undefined&&typeof atAll!=='boolean')throw new Error('group_reply_audience_invalid')
  if(atAll&&(recipientActorIds?.length||quote&&target))throw new Error('group_reply_audience_conflict')
  const recipients=atAll?[]:[...new Set(recipientActorIds??(quote&&target?[conversationMessageActorId(target)]:[]))]
  if(participants.length&&!atAll&&recipientActorIds===undefined&&!(quote&&target))throw new Error('group_reply_routing_required')
  if(recipients.some(id=>!participants.some(message=>conversationMessageActorId(message)===id)))throw new Error('group_reply_recipient_not_in_topic')
  if(quote&&target&&!recipients.includes(conversationMessageActorId(target)))throw new Error('group_reply_quote_author_not_in_recipients')
  return {target,recipients,...atAll?{atAll:true}:{}}
}
export const finalConversationNotificationRouting=(messages,decision)=>conversationNotificationRouting(messages,decision,{quote:false})
export const groupNotificationRouting=(messages,decision,options)=>conversationNotificationRouting(messages,notificationAudience(decision),options)
export const finalNotificationRouting=(messages,decision)=>groupNotificationRouting(messages,decision,{quote:false})

export const attachmentCapabilityBlocked = 'CHANNEL_FILE_DELIVERY_UNSUPPORTED'
export const attachmentTooLarge = 'CHANNEL_FILE_DELIVERY_TOO_LARGE'
export function withoutAttachmentPromise(text, reason = '文件已保留，当前会话不支持发送附件。') {
  const retained = text.split('\n').map(line => line
    .replace(/(?:具体|详细|详情|文件|草稿|报告|结果|请|详)?(?:参见|请见|查阅|查看|见)(?:下方|以下)?附件(?:中|里)?/gu, '')
    .replace(/(?:我已|已|已将|另行|随后|将会|将|会)?(?:附上|附送|附有|发送)(?:了)?(?:以下|下方)?附件/gu, '')
    .replace(/(?:please\s+)?(?:see|check|find)\s+(?:the\s+)?(?:attached\s+(?:file|document|draft|report)|attachment)|\b(?:file|document|draft|report)\s+(?:is\s+)?attached\b/giu, '')
    .replace(/(?:已|已经|刚刚|随后|将会|将|会)(?:成功)?(?:附上|附送|发出|发送|发回)(?:了|的)?(?:文件|原件|报告|草稿|附件)/gu, '')
    .replace(/(?:文件|原件|报告|草稿|附件)(?:已经|已|将)(?:成功)?(?:附上|发出|发送|发回)(?:了)?/gu, '')
    .replace(/\b(?:I(?:['’]ve| have)?\s+)?attached\s+(?:the\s+)?(?:file|document|draft|report)\b/giu, '')
    .replace(/[，,；;：:\s]+(?=[。.!！?？]?$)/u, ''))
    .filter(line => line === '' || /[\p{L}\p{N}]/u.test(line)).join('\n').trim()
  return [retained, reason].filter(Boolean).join('\n\n')
}
export const neverStartedAttachmentSend=notification=>notification?.state==='prepared'&&!notification.ack&&!notification.receipt
  &&!notification.sendPermit&&!notification.dispatchToken&&!notification.sendStartedAt&&(notification.sendAttemptCount??0)===0

export const skippedOversizedAttachment=notification=>notification?.state==='failed'&&!!notification.payload?.artifact
  &&notification.deliveryError?.code===attachmentTooLarge&&notification.deliveryError.knownNotSent===true

export function attachmentSizeNotice(text, limit, mixed) {
  const volume=limit / (1024 * 1024)
  const size=Number.isInteger(volume)?volume+' MiB':limit+' 字节'
  const reason=mixed?'部分文件超出 '+size+'，已保留，未作为附件发送。':'文件超出 '+size+'，已保留，未作为附件发送。'
  return withoutAttachmentPromise(text,reason)
}

export function blockUnsupportedAttachment(notification, at, limit) {
  if(!neverStartedAttachmentSend(notification)) return false
  notification.state = 'failed'
  notification.deliveryError = { phase:'send', origin:'host-capability', code:limit===undefined?attachmentCapabilityBlocked:attachmentTooLarge, message:limit===undefined?'当前会话不支持发送附件':'文件超出渠道附件大小上限', knownNotSent:true, retryable:false }
  notification.nextAttemptAt = null
  notification.updatedAt = at
  return true
}

/** Route is selected and validated against trusted context by the caller. */
export function prepareConversationNotification({conversationId,text,replyToMessageId,replyToActorId,sourceText,
  recipientActorIds=[],atAll,artifactFiles=[],signature,includeSignature=true,internalIds=[]}) {
  if(atAll&&(recipientActorIds.length||replyToMessageId))throw new Error('group_reply_audience_conflict')
  const source={conversationId,messageId:replyToMessageId,actorId:replyToActorId,text:sourceText}
  // Validate the separate file message without adding its metadata to the reply body.
  for (const file of artifactFiles) formatTaskConversationReply({source,summary:`${file.artifact.fileName}：${file.caption}`,
    evidence:[],limitations:[],includeSignature:false,internalIds,allowUnrouted:true})
  const reply=formatTaskConversationReply({source,
    summary:text,evidence:[],limitations:[],signature,includeSignature,internalIds,allowUnrouted:true})
  return {...reply,recipientActorIds,...atAll?{atAll:true}:{}}
}

export function prepareGroupNotification({groupId,...input}) {
  const {conversationId,recipientActorIds,replyToActorId,...reply}=prepareConversationNotification({...input,...notificationAudience(input),conversationId:groupId})
  return {groupId:conversationId,...reply,...replyToActorId!==undefined?{replyToSenderOpenDingTalkId:replyToActorId}:{},atOpenDingTalkIds:recipientActorIds}
}

/** Parts use the existing durable queue, ordered after the explanatory message. */
// Keep receipt reconciliation and each lane's existing order intact. Only
// self-check notices whose send has not started yield to normal replies.
export function foregroundNotificationOrder(rows){
  const deferred=row=>row.payload?.backgroundSelfCheck===true&&
    (row.state==='prepared'||row.state==='failed'&&row.deliveryError?.knownNotSent===true&&row.deliveryError?.retryable===true)
  return [...rows.filter(row=>!deferred(row)),...rows.filter(deferred)]
}

export function groupNotificationParts(notification, artifactFiles = []) {
  const parts = [notification]
  if (artifactFiles.length) notification.payload.deliveryId = notification.id
  for (const file of artifactFiles) {
    const id = `${notification.id}:file:${file.artifact.artifactId}`, p = notification.payload, audience=notificationAudience(p)
    parts.push({ id, notificationId: id, kind: notification.kind, taskId: file.artifact.taskId ?? null,
      requirementRevision: file.artifact.requirementRevision ?? notification.requirementRevision,
      state: 'prepared', createdAt: notification.createdAt, updatedAt: notification.updatedAt,
      payload: { ...Object.fromEntries(['conversationId', 'replyTopicId', 'topicRefs', 'taskIds', 'coveredEventIds', 'taskDelivery', 'privateFileRecipientActorId', 'backgroundSelfCheck'].filter(key => p[key] !== undefined).map(key => [key, p[key]])), ...audience.recipientActorIds!==undefined?{recipientActorIds:audience.recipientActorIds}:{}, ...(p.atAll?{atAll:true}:{}), replyKind: 'substantive',
        deliveryId: notification.id, afterNotificationId: parts.at(-1).id,
        text: `${file.artifact.fileName}：${file.caption}`, artifact: file.artifact, ...(p.fact !== undefined ? { fact: p.fact } : {}),
        ...(p.sourceRef ? { sourceRef: p.sourceRef, sourceId: p.sourceId, sourceVersion: p.sourceVersion } : {}),
        ...notification.kind==='cross-channel-reply'?{channelDestination:p.channelDestination,crossChannelRequest:p.crossChannelRequest,crossChannelFileSelection:p.crossChannelFileSelection,
          ...p.actorId!==undefined?{actorId:p.actorId}:{},recipientActorIds:[],atAll:false}:{} } })
  }
  return parts
}
