import {foregroundNotificationOrder} from '../packages/dingtalk-core/group-notification.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { groupNotificationRouting, finalNotificationRouting, prepareGroupNotification } from '../packages/dingtalk-core/group-notification.js'
import { createPlatformNotifier, platformNotificationContext } from '../packages/dingtalk-core/platform-notification.js'
import { createTaskArtifactFiles } from '../packages/dingtalk-core/task-artifact-files.js'
import { sessionWorkspace } from '../packages/dingtalk-core/session-workspaces.js'
import { createDwsAdapter } from '../packages/dingtalk-core/dws-adapter.js'
import { sendWorkflowNotification } from '../packages/dingtalk-core/group-message.js'
import { verifyTaskNotificationReadback } from '../packages/dingtalk-core/task-notification-readback.js'

const messages = [
  { messageId: 'request', senderOpenDingTalkId: 'origin-id', senderName: '成员甲', messageVersion: 1 },
  { messageId: 'review', senderOpenDingTalkId: 'review-id', senderName: '成员甲', messageVersion: 1 },
  { messageId: 'web', senderOpenDingTalkId: 'untrusted-id', sourceKind: 'web' },
]
test('shared audience selection retains intent instead of inferring the latest author or all participants', () => {
  assert.throws(() => finalNotificationRouting(messages, {}), /routing_required/)
  assert.deepEqual(finalNotificationRouting(messages, { atOpenDingTalkIds: ['review-id', 'origin-id', 'review-id'] }).recipients, ['review-id', 'origin-id'])
  assert.throws(() => finalNotificationRouting(messages, { atOpenDingTalkIds: ['成员甲'] }), /recipient_not_in_topic/)
  assert.throws(() => finalNotificationRouting(messages, { atOpenDingTalkIds: ['untrusted-id'] }), /recipient_not_in_topic/)
  assert.deepEqual(finalNotificationRouting(messages, { atOpenDingTalkIds: [] }).recipients, [])
  assert.equal(finalNotificationRouting(messages, { atAll: true }).atAll, true)
  assert.throws(() => finalNotificationRouting(messages, { atAll: true, atOpenDingTalkIds: ['origin-id'] }), /audience_conflict/)
  assert.throws(() => groupNotificationRouting(messages, { replyToMessageId: 'request', atOpenDingTalkIds: ['review-id'] }), /quote_author_not_in_recipients/)
  assert.deepEqual(finalNotificationRouting(messages, { replyToMessageId: 'request', atOpenDingTalkIds: ['review-id'] }).recipients, ['review-id'], 'context reference does not change the actual final audience')
})

test('attachment metadata keeps its public boundary without being appended to the body', () => {
  const reply = { groupId: 'group', text: '《安全工作清单》已整理好，见附件。', internalIds: ['internal-task-proof'] }
  const withFile = (fileName, caption = '') => prepareGroupNotification({ ...reply, artifactFiles: [{ artifact: { fileName }, caption }] })
  assert.equal(withFile('安全工作清单.md', '清单').text, reply.text)
  assert.throws(() => withFile('internal-task-proof.md'), { code: 'GROUP_REPLY_INTERNAL_DETAILS' })
  assert.throws(() => withFile('安全工作清单.md', '/workspace/private/report.md'), /GROUP_REPLY_(?:PRIVATE_OR_PLATFORM_TEXT|INTERNAL_DETAILS)/)
})

test('shared whole-group transport preserves Markdown/signature and uses the real DWS at-all parameter', async () => {
  const calls = [], adapter = createDwsAdapter({ enabled: true, writesAuthorized: true, runner: { async run(args) {
    calls.push(args); return { exitCode: 0, stdout: JSON.stringify({ success: true, result: { openTaskId: 'send-operation' } }) }
  } } })
  const text = '## 工作成果\n\n- [变更记录](https://example.org/change/12)\n\n- 核验通过'
  const reply = prepareGroupNotification({ groupId: 'group', text, atAll: true, signature: '助手代回' })
  const notification = { id: 'all-notice', payload: { ...reply, conversationId: 'group' } }
  await sendWorkflowNotification(adapter, notification)
  const args = calls[0]
  assert.ok(args.includes('--at-all')); assert.ok(!args.includes('--at-open-dingtalk-ids')); assert.ok(!args.includes('--ref-msg-id'))
  assert.equal(args[args.indexOf('--msg-type') + 1], 'markdown')
  assert.equal(args[args.indexOf('--markdown') + 1], text + '\n\n- 助手代回')
  assert.equal(notification.payload.text, text + '\n\n- 助手代回', 'transport does not rewrite the frozen body')
  const observed = { messageId: 'delivered', conversationId: 'group', text: reply.text, uuid: notification.id }
  assert.equal(verifyTaskNotificationReadback(notification, observed), undefined, 'absence of metadata does not prove all were mentioned')
  assert.equal(verifyTaskNotificationReadback(notification, { ...observed, atAll: false }), undefined)
  assert.equal(verifyTaskNotificationReadback(notification, { ...observed, atAll: true }).atAll, true)
  assert.equal(verifyTaskNotificationReadback(notification, observed, { acknowledgedMessageId: 'delivered', sendStatusConfirmed: true }).mentionVerification, 'unavailable')
})

test('公开来源业务标记可与任务身份同值，真实内部身份和机制格式仍不得外发', () => {
  const taskId='resource-check-example',calls=[],adapter={sendGroup:args=>{calls.push(args);return {messageId:'visible'}}}
  const notification={id:'private-notification',taskId,payload:{conversationId:'private-conversation',text:taskId+' 已完成，见 '+taskId+'.md'},replySourceText:'请验收 '+taskId+'，生成 work/'+taskId+'.md'}
  assert.equal(sendWorkflowNotification(adapter,notification).messageId,'visible')
  assert.equal(calls[0].text,notification.payload.text)
  for(const changed of [
    {...notification,replySourceText:undefined},
    {...notification,replySourceText:'not-'+taskId+'-suffix'},
    {...notification,payload:{...notification.payload,text:'private-conversation'}},
    {...notification,payload:{...notification.payload,text:'taskId: '+taskId}},
    {...notification,taskId:'task-'+'a'.repeat(32),replySourceText:'task-'+'a'.repeat(32),payload:{...notification.payload,text:'task-'+'a'.repeat(32)}},
  ])assert.throws(()=>sendWorkflowNotification(adapter,changed),{code:'GROUP_REPLY_INTERNAL_DETAILS'})
  assert.equal(calls.length,1)
})

test('platform source admission uses shared files, freezes selected members and resumes the original content', async t => {
  const root = await mkdtemp(join(tmpdir(), 'platform-notification-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const directory = await sessionWorkspace(root, 'platform')
  await writeFile(join(directory, 'acceptance.png'), Buffer.from([137,80,78,71]))
  const platformMessages = messages.map(({ senderOpenDingTalkId, ...message }) => ({ ...message, actorId: senderOpenDingTalkId }))
  const group = { messages: [...platformMessages, ...Array.from({ length: 22 }, (_, i) => ({ messageId: `later-${i}`, actorId: `later-member-${i}`, text: '近期背景' }))], outbox: [] }, store = { getGroup: () => group }, calls = []
  assert.ok(!platformNotificationContext(group, platformMessages[0]).some(message => message.actorId === 'review-id'), 'bounded first context is not a hard recipient whitelist')
  const notify = createPlatformNotifier({ store, root, appendOutbox: async args => { calls.push(args); group.outbox.push(args) } })
  const input = { groupId: 'group', outboundId: 'fixed-notice', message: platformMessages[0], unit: { unitId: 'fixed-unit', unitRevision: 1, fixedTopic: 'agent-platform' }, sessionId: 'platform-session',
    decision: { text: '验收通过。', replyToMessageId: 'request', recipientActorIds: ['review-id'], files: [{ path: 'acceptance.png', caption: '验收结果' }] } }
  await notify(input)
  const first = calls[0], artifact = first.artifactFiles[0].artifact
  assert.equal(first.sourceRef.messageId, 'request'); assert.equal(first.sourceRef.actorId, 'origin-id')
  assert.deepEqual(first.recipientActorIds, ['review-id']); assert.equal(first.replyToMessageId, undefined, 'final context source is not a native quote')
  assert.equal(artifact.taskId, undefined); assert.equal(artifact.platformSource.sessionId, 'platform-session')
  await writeFile(join(directory, 'acceptance.png'), 'changed later')
  await notify({ ...input, decision: { text: 'different', atAll: true } })
  assert.deepEqual(calls[1].artifactFiles, first.artifactFiles); assert.deepEqual(calls[1].recipientActorIds, ['review-id']); assert.equal(calls[1].atAll, undefined)
  const files = createTaskArtifactFiles({ root: join(root, 'delivery-files') }), stored = await files.resolve(artifact)
  assert.deepEqual(await readFile(stored.path), Buffer.from([137,80,78,71]))
  await assert.rejects(files.validateManifest([artifact], { platformSource: { ...artifact.platformSource, groupId: 'foreign' } }), /MANIFEST_SCOPE_DENIED/)
  await assert.rejects(files.validateManifest([artifact], { taskId: 'fake-task', requirementRevision: 1 }), /MANIFEST_SCOPE_DENIED/)
  await assert.rejects(notify({ ...input, outboundId: 'other-notice', decision: { text: '文件结果', recipientActorIds: [], files: [{ path: '../outside.png', caption: '结果' }] } }), /OUTSIDE_SESSION/)
})


test('normal delivery precedes only unsent self-check messages; unknown receipts keep their order',()=>{
 const notice=(id,state,backgroundSelfCheck=false,deliveryError)=>({id,state,payload:{backgroundSelfCheck},deliveryError})
 const rows=[notice('check-a','prepared',true),notice('started','starting',true),notice('normal-a','prepared'),
  notice('check-b','failed',true,{knownNotSent:true,retryable:true}),notice('unknown','unknown',true),notice('normal-b','prepared')]
 assert.deepEqual(foregroundNotificationOrder(rows).map(row=>row.id),['started','normal-a','unknown','normal-b','check-a','check-b'])
})
