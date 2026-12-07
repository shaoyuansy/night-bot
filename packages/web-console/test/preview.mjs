import {routerJournal} from './router-journal-fixture.mjs'
import {GLOBAL_ROUTER_SESSION} from '../../../src/channels/router-identity.js'
import {Context} from '@deepseek-ai/cordis'
import NativeCredentials from '../../../src/native-credentials.js'
import {createLaunchEnvironmentSnapshot} from '../../../src/native-environment.js'
import {runtimePaths,prepareRuntimePaths} from '../../../src/runtime/paths.js'
import {createOperatorSettings} from '../../../src/settings/operator.js'
// 仅供本地浏览器验收的隔离样例。真实 HTTP/鉴权/SQLite/静态资源由生产插件提供；
// 渠道和任务服务是明确标注的 fixture，不接入真实账号、模型或外部消息系统。
import {mkdtemp, mkdir, writeFile, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join, resolve, relative, isAbsolute} from 'node:path'
import {fileURLToPath} from 'node:url'
import {setTimeout as delay} from 'node:timers/promises'
import {createWebConsole} from '../server/plugin.js'
import {openWebLedger} from '../server/ledger.js'
import {digest} from '../server/security.js'

export const FIXTURE_TOKEN = 'night-web-fixture-only-00000000000000000000'
const CHANNEL_ID = 'web-preview'
const SENDER_ID = 'fixture-operator'
const at = minutes => new Date(Date.now() - minutes * 60_000).toISOString()
const pageOf = (items, {offset = 0, limit = 30} = {}, revision = 'fixture-revision-1') => ({items: items.slice(offset, offset + limit), total: items.length, offset, limit, nextOffset: offset + limit < items.length ? offset + limit : null, revision})

function sampleTasks() {
  const samples = [
    ['task-research', '整理本周产品调研', 'running', '对比三个候选方案，整理功能差异和待确认问题。', 8],
    ['task-documents', '检查接口文档与实现的一致性', 'running', '核对已有接口说明，记录需要修订的段落和依据。', 16],
    ['task-schedule', '准备下周的会议安排', 'interrupted', '整理会议目标与备选时段，等待确认参会人。', 40],
    ['task-summary', '汇总团队讨论的行动项', 'delivered', '从讨论记录中提取行动项、负责人和时间约定。', 90],
    ['task-review', '审阅新版入门说明', 'cancelled', '检查安装流程是否完整，标记含糊或缺失的步骤。', 140],
    ['task-inventory', '整理资料目录', 'completed', '按主题归纳已有资料，输出便于查找的目录。', 180],
    ['task-history-1', '历史资料核对 · 第 1 批', 'cancelled', '核对这一批样例资料。', 240],
    ['task-history-2', '准备资料目录复核', 'queued', '已安排复核目录。', 270],
    ['task-history-3', '整理暂停的参考资料', 'paused', '暂时保留原整理记录。', 300],
    ['task-history-4', '归类待处理的样例索引', 'inactive', '当前没有在途执行。', 330],
    ...Array.from({length: 13}, (_, i) => [`task-history-${i + 5}`, `历史资料核对 · 第 ${i + 5} 批`, 'completed', '已完成这一批样例资料的整理与核对。', 360 + i * 30]),
  ]
  return samples.map(([taskId, title, state, objective, age]) => ({
    taskId, title, state, objective, ...(state === 'completed' && taskId !== 'task-history-17' ? {pendingFollowUp:true} : {}), controlState: state === 'delivered' ? 'completed' : state === 'completed' || state === 'paused' ? state : 'active',
    ...(taskId === 'task-inventory' ? {followUpPlan:{action:'复核目录中的交付记录',owner:'资料复核人',waitingFor:'发布负责人提供指定版本的交付回执',expectedAt:'2026-12-09T16:00:00.456Z',estimated:false}} : {}),
    ...(state === 'completed' && !['task-inventory','task-history-5','task-history-17'].includes(taskId) ? {
      followUpPlan: {action:'核对原任务回执',owner:'Router',expectedAt:'2026-12-10T02:00:00Z'},
    } : {}),
    ...(taskId === 'task-history-6' ? {state:'inactive',controlState:'active',followUpPlan:{
      action:'核对原任务回执',owner:'Router',waitingFor:'等待前置任务交付指定结果',expectedAt:at(2),
    }} : {}),
    ...(taskId === 'task-history-5' ? {followUpPlan: {action:'仅有下一步',expectedAt:'2026-12-10T02:00:00Z'}} : {}),
    ...(taskId === 'task-review' ? {closeReason:'已改为审阅合并后的说明。'} : {}),
    groupId: 'room-product', createdAt: at(Number(age) + 45), updatedAt: at(Number(age)),
    session: {role: 'execution', sessionId: `fixture-pi-${taskId}`, status: state === 'running' ? 'running' : state === 'interrupted' ? 'failed' : 'idle'},
    result: ['completed','delivered'].includes(state) ? {summary: '已整理完成，结果可在执行记录中查看。此数据为本地验收样例。'} : undefined,
    blockers: {executions: [], operations: state === 'interrupted' ? [
      {operationId: 'fixture-block', state: 'unknown', definition: {toolName: 'pwsh', input: {private: 'SECRET_OPERATION_INPUT_FIXTURE'}}},
    ] : [], legacy: []},
    timeline: {version: 1, task: {status: state, startedAt: at(Number(age) + 45), events: [
      {kind: 'created', at: at(Number(age) + 45)},
      ...(['completed','delivered'].includes(state) ? [{kind: 'completed', at: at(Number(age))}] : []),
    ]}, executions: [{id: `exec-${taskId}`, status: state, milestones: [
      {id: `milestone-${taskId}-1`, at: at(Number(age) + 35), summary: '已确认任务范围，开始检查已有材料'},
      {id: `milestone-${taskId}-2`, at: at(Number(age) + 15), summary: '完成第一轮资料比对，正在整理差异与证据'},
    ], segments: []}], human: {segments: state === 'interrupted' ? [{id: `human-${taskId}`, startedAt: at(Number(age)), status: 'waiting-reply', label: '等待确认参会人', description: '请补充参会人名单。'}] : []}},
    notifications: state === 'completed' ? [{id: `delivery-${taskId}`, state: 'delivered', kind: 'completion', createdAt: at(Number(age)), payload: {text: '整理结果已送达。'}}] : [],
  }))
}

// 明确的 official projection 形状样例；真实 Host/Pi 集成另由 host.test.js 验证。
function sampleSession(task, historyRounds = 0) {
  const sessionId = task.session.sessionId
  const projected = [
    {sourceEntry: {id: 'fixture-source', type: 'message', timestamp: at(45)}, messages: [
      {role: 'custom', customType: 'night.business-input', details: {source: {kind: 'task-input', taskSession: {taskId: task.taskId, sessionId}}}, content: [{type: 'text', text: JSON.stringify({task: {request: '先核对已有资料，再逐项验证差异；不要重复执行已经完成的步骤。', objective: task.objective, requirements: ['区分事实与假设', '保留验证依据']}, sources: [{sourceId: 'fixture-source', version: 1, text: '原始请求：帮我看一下'}]})}]},
    ]},
    {sourceEntry: {id: 'fixture-assistant', type: 'message', timestamp: at(43)}, messages: [
      {role: 'assistant', content: [
        {type: 'text', text: '已开始核对现有资料。先读取材料，再逐项比对来源与结论。'},
        {type: 'thinking', thinking: '先比较任务材料中的来源，再检查结论是否有证据支持。', thinkingSignature: 'SECRET_SIGNATURE_FIXTURE'},
        {type: 'toolCall', id: 'fixture-read-call', name: 'read', arguments: {path: '/fixture/materials/research.md', token: 'SECRET_ARGUMENT_FIXTURE'}},
      ], stopReason: 'toolUse'},
    ]},
    {sourceEntry: {id: 'fixture-tool-result', type: 'message', timestamp: at(42)}, messages: [
      {role: 'toolResult', toolName: 'read', toolCallId: 'fixture-read-call', content: [{type: 'text', text: '已读取 3 份资料，发现 2 处待确认差异。'}], isError: false},
    ]},
    {sourceEntry: {id: 'fixture-conclusion', type: 'message', timestamp: at(40)}, messages: [
      {role: 'assistant', content: [{type: 'text', text: '资料读取完成。接下来核对差异，保留来源与证据；未确认的问题仍会明确标注。'}], stopReason: 'stop'},
    ]},
  ]
  // Isolated scroll QA only. No real task data, model calls or production writes.
  for (let round = 0; round < historyRounds; round++) {
    const entry = (suffix, messages) => ({sourceEntry: {id: `scroll-${round}-${suffix}`, type: 'message', timestamp: at(historyRounds - round)}, messages})
    projected.push(
      entry('input', [{role: 'user', content: [{type: 'text', text: `第 ${round + 1} 轮：继续核对这一组资料，保留来源和待确认项。`}]}]),
      entry('start', [{role: 'assistant', content: [{type: 'text', text: '先读取相关材料，再交叉核对结果。已完成的步骤与本轮新增内容分别保留。'},
        {type: 'toolCall', id: `scroll-read-${round}`, name: 'read', arguments: {offset: round * 20, limit: 20}}], stopReason: 'toolUse'}]),
      entry('read-result', [{role: 'toolResult', toolName: 'read', toolCallId: `scroll-read-${round}`, content: [{type: 'text', text: '已读取本组资料。\n来源完整，待确认差异保留在核对清单。'}]}]),
      entry('search', [{role: 'assistant', content: [{type: 'toolCall', id: `scroll-grep-${round}`, name: 'grep', arguments: {pattern: '来源与结论', include: '*.md'}}]}]),
      entry('search-result', [{role: 'toolResult', toolName: 'grep', toolCallId: `scroll-grep-${round}`, content: [{type: 'text', text: '找到 2 条相关记录。\n已逐项比较本组资料，未发现额外缺失。'}]}]),
      entry('end', [{role: 'assistant', content: [{type: 'text', text: `第 ${round + 1} 轮核对完成。已保留读取与检索结果，未确认事项不会当作已完成结论。`}], stopReason: 'stop'}]),
    )
  }
  return {
    header: {id: sessionId},
    audit: [{domain: 'task', kind: 'identity', version: 1, payload: {taskId: task.taskId, sessionId}}],
    entries: [{id: 'fixture-todo-receipt', type: 'custom', customType: 'night.audit', timestamp: at(42), data: {
      version: 1, domain: 'planning', kind: 'todos', payload: {todos: [
        {content: '读取现有材料', status: 'completed'},
        {content: '核对来源与结论', status: 'in_progress'},
        {content: '整理待确认问题', status: 'pending'},
      ]},
    }}, {id: 'fixture-commit-last'}],
    context: {projection: {entries: projected}},
  }
}

export async function startPreview({port = 3080, empty = false, replyDelayMs = 500, dingtalkHealth = {healthy: true}, dingtalkBindingActive = false, dist, historyRounds = 0, sessionRecords = false, routerOperator = false, persistenceOverride, configureTasks} = {}) {
  const root = await mkdtemp(join(tmpdir(), 'night-web-browser-fixture-'))
  const paths = runtimePaths({installRoot:root,dataDir:'data'})
  await prepareRuntimePaths(paths)
  const credentialDir = join(paths.secrets, 'web-console-' + digest(CHANNEL_ID).slice(0, 16))
  await mkdir(credentialDir, {mode: 0o700})
  await writeFile(join(credentialDir, 'access-token'), FIXTURE_TOKEN + '\n', {mode: 0o600})
  const transports = new Map(), plugins = new Map(), replies = new Set(), received = []
  const rooms = empty ? [] : [
    {groupId: 'room-product', name: '产品协作', updatedAt: at(8)},
    {groupId: 'room-notes', name: '资料整理', updatedAt: at(60)},
    {groupId: 'room-empty', name: '新建讨论组', updatedAt: at(120)},
    {groupId: 'custom-room', name: '自定义团队', updatedAt: at(130)},
    {groupId: 'custom-direct', name: '自定义私聊', updatedAt: at(140)},
  ]
  const channels = {
    plugins, transports,
    identity: envelope => ({sessionId: `fixture-${envelope.channelId}-${envelope.conversationId}`, binding: {actorId: SENDER_ID}}),
    groupContext: id => rooms.some(room => room.groupId === id) ? {channelId: id.startsWith('custom-') ? 'custom-adapter' : 'dingtalk-work', type: id === 'custom-direct' ? 'chat' : 'chat-room', conversationId: id} : undefined,
    registerTransport(id, value) {if (transports.has(id)) throw Error('duplicate fixture transport'); transports.set(id, value); return () => transports.delete(id)},
    registerPlugin(id, value) {if (plugins.has(id)) throw Error('duplicate fixture plugin'); plugins.set(id, value); return () => plugins.delete(id)},
    async receive(envelope) {
      received.push(envelope)
      const response = delay(replyDelayMs).then(async () => {
        const text = `已收到你的消息：**${envelope.text}**\n\n这是本地隔离验收回复，用于检查消息展示、发送回执和历史恢复。\n\n- 消息经过真实 Web 渠道接口\n- 回复写入独立的 SQLite 交付账本\n- 没有调用真实模型或发送外部消息`
        await transports.get(CHANNEL_ID).send({...envelope, deliveryKey: `fixture-reply-${envelope.messageId}`, replyToMessageId: envelope.messageId, text})
      }).finally(() => replies.delete(response))
      replies.add(response)
      return {accepted: true}
    },
  }
  // Test-only input at the actual adapter boundary; production HTTP/projection is unchanged.
  plugins.set('dingtalk-work', {health: structuredClone(dingtalkHealth), bindingActive: dingtalkBindingActive})
  const tasks = empty ? [] : sampleTasks()
  if (!empty) {tasks.find(task => task.taskId === 'task-history-16').groupId = 'custom-room'; tasks.find(task => task.taskId === 'task-history-17').groupId = 'custom-direct'}
  configureTasks?.(tasks)
  const snapshots = new Map(tasks.map(task => [task.session.sessionId, sampleSession(task, historyRounds)]))
  const recordConversations = sessionRecords ? [...rooms.filter(room => room.groupId !== 'room-empty').map(room => room.groupId), `fixture-${CHANNEL_ID}-sample-plan`, `fixture-${CHANNEL_ID}-sample-notes`] : []
  for (const conversationId of recordConversations) {
    const sessionId=`fixture-router-${conversationId}`
    const source={sourceId:'fixture-source',messageId:'fixture-message',version:1,conversationId,text:'请检查接口文档与实现的差异，并整理待确认事项。'}
    const rows=[
      {id:'input',message:{role:'custom',customType:'night.business-input',details:{source:{kind:'conversation-router',conversationId,generation:1}},content:[{type:'text',text:'Router 请求：'+JSON.stringify({conversationId,generation:1,events:[{source}]})}]}},
      {id:'think',message:{role:'assistant',content:[{type:'thinking',thinking:'先查询已有任务，避免重复创建。'},{type:'toolCall',name:'resident_task_query',id:'fixture-call',arguments:{limit:10}}]}},
      {id:'result',message:{role:'toolResult',toolName:'resident_task_query',toolCallId:'fixture-call',isError:false,content:[{type:'text',text:JSON.stringify({tasks:[{title:'检查接口文档与实现的一致性',state:'running',objective:'逐项核对已有接口说明'}],total:1})}]}},
      {id:'reply',message:{role:'assistant',content:[{type:'text',text:'已找到已有任务，将继续核对当前执行情况。'}]}},
    ]
    snapshots.set(sessionId,{header:{id:sessionId,conversationId,runtimeOwner:'conversation-router',generation:1},entries:rows.map(row=>({id:row.id})),context:{projection:{entries:rows.map(row=>({sourceEntry:{id:row.id,timestamp:at(4)},messages:[row.message]}))}}})
  }
  if(sessionRecords)snapshots.set(GLOBAL_ROUTER_SESSION,routerJournal())
  const persistence = {async readNative(sessionId, options) {
    if (options?.requireComplete !== true) throw Error('fixture requires complete Pi context')
    if (sessionId === 'fixture-pi-task-schedule') throw Object.assign(Error('fixture commit pending'), {code: 'PI_SESSION_UNCOMMITTED_TAIL'})
    if (sessionId === 'fixture-pi-task-inventory') throw Object.assign(Error('fixture session unavailable'), {code: 'FIXTURE_UNAVAILABLE'})
    const snapshot = snapshots.get(sessionId)
    if (!snapshot) throw Object.assign(Error('unknown fixture session'), {name:'SessionPersistenceNotFoundError'})
    return snapshot
  }}
  const routerRequests=new Map(),routerAttempts=[];let routerFailed=false
  const app = {
    config: {channelPlugins: empty ? [] : [
      {type: 'web-console', channelId: CHANNEL_ID, enabled: true},
      {type: 'dingtalk-dws', channelId: 'dingtalk-work', enabled: true, config: {
        dingtalk_profile: 'fixture-corp:fixture-user', dingtalk_conversation_type: 'chat-room',
        dingtalk_group_id: 'fixture-running-room', dingtalk_prompt: `原始渠道职责
保留换行`, dingtalk_writes_authorized: false,
      }},
      {type: 'sample-channel', channelId: '备用渠道', enabled: false},
      {type: 'fixture-custom', channelId: 'custom-adapter', enabled: true},
    ]},
    tasks: {
      async sendRouterOperatorMessage(args){
        routerAttempts.push(structuredClone(args))
        if(!routerOperator)throw Error('Router preview not enabled')
        if(routerOperator.failOnce&&!routerFailed){routerFailed=true;throw Error('Synthetic unavailable response')}
        if(routerRequests.has(args.requestId))return routerRequests.get(args.requestId)
        await delay(routerOperator.delayMs??100)
        const sessionId=`fixture-router-${args.conversationId}`,snapshot=snapshots.get(sessionId),stamp=Date.now().toString(36)
        const rows=[{id:'operator-'+stamp,message:{role:'custom',customType:'night.business-input',details:{source:{kind:'conversation-router',conversationId:args.conversationId,generation:1,webOnly:true}},content:[{type:'text',text:'Router 请求：'+JSON.stringify({conversationId:args.conversationId,generation:1,events:[{id:'web-'+stamp,kind:'operator.message',operator:{destination:'web',actorId:'fixture-operator',requestId:args.requestId,text:args.text}}]})}]}},
          {id:'operator-call-'+stamp,message:{role:'assistant',content:[{type:'toolCall',name:'resident_operator_reply',id:'reply-'+stamp,arguments:{eventId:'web-'+stamp,text:'合成数据回复：只在这个网页显示。'}}]}},
          {id:'operator-result-'+stamp,message:{role:'toolResult',toolName:'resident_operator_reply',toolCallId:'reply-'+stamp,content:[{type:'text',text:JSON.stringify({result:{accepted:true,webOnly:true,text:'合成数据回复：只在这个网页显示。'}})}]}}]
        snapshot.entries.push(...rows.map(row=>({id:row.id})));snapshot.context.projection.entries.push(...rows.map(row=>({sourceEntry:{id:row.id,timestamp:new Date().toISOString()},messages:[row.message]})))
        const receipt={requestId:args.requestId,status:'accepted',webOnly:true};routerRequests.set(args.requestId,receipt);return receipt
      },
      async routerOperatorRequest(args){return routerRequests.get(args.requestId)??null},
      async listExecutionTrace(){return {items:[],nextOffset:null}},
      store: {async query(query) {
        if (query.kind === 'task.list') return tasks.filter(task => task.groupId === query.groupId).map(task => ({taskId: task.taskId, groupId: task.groupId, title: task.title, state: task.state, updatedAt: task.updatedAt}))
        if (query.kind === 'task.get') {const task = tasks.find(task => task.taskId === query.taskId); return task && {taskId: task.taskId, groupId: task.groupId, sessionId: task.session.sessionId, sessionBound: task.session.sessionBound !== false}}
        if (query.kind === 'observer.message-contexts') return {sources:[],notifications:[]}
        if (query.kind === 'router.get') return recordConversations.includes(query.conversationId) ? {id:query.conversationId,activeSessionId:`fixture-router-${query.conversationId}`,generation:1,phase:'active'} : null
        if (query.kind === 'router.rotations') return []
      }},
      async boardTasks(query) {
        return pageOf(tasks.filter(task => {
          if (query.groupId && task.groupId !== query.groupId) return false
          const plan = task.followUpPlan
          const followUp = task.pendingFollowUp && plan?.action && plan?.owner && Number.isFinite(Date.parse(plan.expectedAt))
          const progressing = task.lifecycleStage ? task.lifecycleStage !== 'attention' : ['running','queued'].includes(task.state)
          const closed = ['closed','cancelled'].includes(task.state)
          if (!query.state) return true
          if (query.state === 'progressing') return progressing && !followUp
          if (query.state === 'attention') return !progressing && !followUp && !closed && task.state !== 'delivered'
          if (query.state === 'follow-up') return !closed && task.state !== 'delivered' && (followUp || !progressing)
          if (query.state === 'not-running') return ['inactive','queued','paused','interrupted'].includes(task.state)
          if (query.state === 'closed') return closed
          return task.state === query.state
        }), query)
      },
      listObserverGroups() {return rooms},
      async taskDetail(id) {return tasks.find(task => task.taskId === id)},
      async taskDialogue(id) {return {taskId: id, sessionId: `fixture-pi-${id}`, writable: false, messages: [
        {id: `${id}-input`, role: 'user', text: tasks.find(task => task.taskId === id)?.objective ?? '请核对这项任务。', createdAt: at(45)},
        {id: `${id}-response`, role: 'assistant', text: 'TASK_DIALOGUE_NOT_EXECUTION：任务对话不能冒充执行上下文。', createdAt: at(42)},
      ]}},
      async taskExecutions(id, query) {return {...pageOf([], query), executions: []}},
      async observerGroupPage(id, query) {
        if (!rooms.some(room => room.groupId === id)) return null
        const items = id === 'room-empty' ? [] : query.collection === 'messages' ? [
          {messageId: `${id}-in-1`, senderName: '团队成员', text: '请把今天讨论的事项整理一下，保留需要进一步确认的问题。', occurredAt: at(30), processingState: 'processed', taskSessionRefs: ['task-summary']},
          {messageId: `${id}-in-2`, senderName: '讨论参与者', text: '我补充一点：调研要区分已经确认的事实和仍待验证的假设。', occurredAt: at(21), processingState: 'processed', taskSessionRefs: ['task-research']},
        ] : [
          {outboundId: `${id}-out-1`, text: '已整理出 3 项行动：\n\n1. 完成候选方案比较。\n2. 核对接口说明。\n3. 确认下周会议参与人。\n\n尚待确认的内容已单独列出。', sentAt: at(25), notificationState: 'delivered', taskIds: ['task-summary']},
          {outboundId: `${id}-out-2`, text: '收到，正在按这个口径整理调研结果。', sendStartedAt: at(20), notificationState: 'unknown', taskIds: ['task-research']},
        ]
        return pageOf(items, query, `${id}-${query.collection}-r1`)
      },
    },
  }
  // 浏览器夹具只模拟已保存配置；真实安装落盘/锁/水位由 Host 集成测试验证。
  const savedRows = structuredClone(app.config.channelPlugins)
  const channelError = code => Object.assign(Error(code), {code})
  const rowFor = channelId => {
    const row = savedRows.find(row => row.type === 'dingtalk-dws' && row.channelId === channelId)
    if (!row) throw channelError('DINGTALK_CHANNEL_NOT_FOUND')
    return row
  }
  const detailFor = row => {
    const config = row.config, conversationType = config.dingtalk_conversation_type
    const prefix = 'dingtalk_' + (conversationType === 'chat-room' ? 'group_' : 'user_')
    const targetKind = Object.hasOwn(config, prefix + 'id') ? 'id' : 'name'
    return {channelId: row.channelId, version: digest(JSON.stringify(row)), name: config.dingtalk_name ?? '',
      conversationType, targetKind, target: config[prefix + targetKind], writesAuthorized: config.dingtalk_writes_authorized === true}
  }
  const channelConfiguration = {
    async read() {return structuredClone(savedRows)},
    async getDingtalk(channelId) {return detailFor(rowFor(channelId))},
    async editDingtalk(channelId, input) {
      const row = rowFor(channelId), current = detailFor(row)
      if (input.expectedVersion !== current.version) throw channelError('DINGTALK_CHANNEL_VERSION_CONFLICT')
      const targetChanged = ['conversationType', 'targetKind', 'target'].some(key => input[key] !== current[key])
      if (targetChanged && input.writesAuthorized === true) throw channelError('DINGTALK_CHANNEL_REQUEST_INVALID')
      const fields = {name: input.name.trim(), prompt: input.prompt, conversationType: input.conversationType,
        targetKind: input.targetKind, target: input.target.trim(), writesAuthorized: targetChanged ? false : input.writesAuthorized ?? current.writesAuthorized}
      if (Object.entries(fields).every(([key, value]) => current[key] === value)) return {changed: false, channel: structuredClone(row), detail: current}
      const config = {...row.config, dingtalk_conversation_type: fields.conversationType, dingtalk_writes_authorized: fields.writesAuthorized}
      for (const field of ['dingtalk_group_id', 'dingtalk_group_name', 'dingtalk_user_id', 'dingtalk_user_name']) delete config[field]
      config['dingtalk_' + (fields.conversationType === 'chat-room' ? 'group_' : 'user_') + fields.targetKind] = fields.target
      for (const field of ['name', 'prompt']) {
        if (fields[field] === '') delete config['dingtalk_' + field]
        else config['dingtalk_' + field] = fields[field]
      }
      const updated = {...row, config}
      savedRows[savedRows.indexOf(row)] = updated
      return {changed: true, channel: structuredClone(updated), detail: detailFor(updated)}
    },
    async addDingtalk(input) {
      if (savedRows.some(row => (row.channelId ?? row.type) === input.channelId)) throw Object.assign(Error('DINGTALK_CHANNEL_EXISTS'), {code: 'DINGTALK_CHANNEL_EXISTS', status: 409})
      const targetField = 'dingtalk_' + (input.conversationType === 'chat-room' ? 'group_' : 'user_') + input.targetKind
      const row = {type: 'dingtalk-dws', channelId: input.channelId, enabled: true, config: {
        dingtalk_profile: 'fixture-corp:fixture-user', dingtalk_conversation_type: input.conversationType,
        [targetField]: input.target, dingtalk_writes_authorized: input.writesAuthorized === true,
        ...(input.name === undefined ? {} : {dingtalk_name: input.name}),
      }}
      savedRows.push(row)
      return {changed: true, restartRequired: true, liveApplied: false, channel: structuredClone(row)}
    },
  }
  const secretContext=new Context();secretContext.provide('launchEnvironment',createLaunchEnvironmentSnapshot([]))
  await secretContext.plugin(NativeCredentials,{path:paths.credentials,watch:false})
  const settingsFile=join(paths.config,'config.json')
  const settingsConfig={installRoot:root,dataDir:'data',model:{provider:'fixture-model',model:'fixture'},providers:{'fixture-model':{api:'openai-completions',baseURL:'http://127.0.0.1:9/v1',apiKeyEnv:'FIXTURE_MODEL_KEY',models:[{id:'fixture'},{id:'reasoning-fixture',reasoningEfforts:{off:null,low:'low',high:'high'}}]}},channelPlugins:structuredClone(app.config.channelPlugins),channelPluginDirs:['plugins']}
  await mkdir(join(root,'plugins','custom'),{recursive:true})
  await writeFile(join(root,'plugins/custom/night-channel.json'),JSON.stringify({apiVersion:1,type:'fixture-custom',entry:'index.mjs',displayName:'自定义测试渠道',webConfig:{fields:[{name:'room',label:'目标会话',type:'string',required:true},{name:'credential',label:'凭据引用',type:'credential-ref'},{name:'listen',label:'监听',type:'boolean',required:true}]}}))
  await writeFile(join(root,'plugins/custom/index.mjs'),'export function apply(){}')
  await writeFile(settingsFile,JSON.stringify(settingsConfig),{mode:0o600})
  const operatorSettings=createOperatorSettings({file:settingsFile,paths,running:settingsConfig,getCredentials:()=>secretContext.credentials})
  let web
  try {
    // Simulate a pre-singleton installation without relaxing the production API.
    if (!empty) {
      const state = join(paths.state, 'web-console-' + digest(CHANNEL_ID).slice(0, 16))
      await mkdir(state, {recursive: true, mode: 0o700})
      const legacy = await openWebLedger(state)
      for (const [conversationId, text] of [['sample-plan', '帮我梳理一下这周的工作'], ['sample-notes', '整理一份清晰的会议提纲']]) {
        legacy.reserve({conversationId, requestId: `seed-${conversationId}`, text, channelId: CHANNEL_ID, senderId: SENDER_ID, groupId: `fixture-${CHANNEL_ID}-${conversationId}`})
        legacy.settle(`seed-${conversationId}`, 'accepted')
      }
      legacy.close()
    }
    web = await createWebConsole({channels, paths, dist, config: {channelId: CHANNEL_ID, senderId: SENDER_ID, operatorName: '本地验收（隔离样例）', port}, getApplication: () => app, getSessionPersistence: () => persistenceOverride ?? persistence, getChannelConfiguration: () => channelConfiguration, getOperatorSettings:()=>operatorSettings})
    if (!empty) {
      const login = await fetch(web.origin + '/api/login', {method: 'POST', headers: {origin: web.origin, 'content-type': 'application/json'}, body: JSON.stringify({token: FIXTURE_TOKEN})})
      if (!login.ok) throw Error('fixture login failed')
      const session = await login.json(), cookie = login.headers.get('set-cookie').split(';')[0]
      for (const [conversationId, text] of [['sample-plan', '帮我梳理一下这周的工作'], ['sample-notes', '整理一份清晰的会议提纲']]) {
        const response = await fetch(web.origin + '/api/chat', {method: 'POST', headers: {origin: web.origin, cookie, 'content-type': 'application/json', 'x-csrf-token': session.csrfToken}, body: JSON.stringify({conversationId, requestId: `seed-${conversationId}`, text})})
        if (response.status !== 202) throw Error('fixture chat admission failed')
        await channels.receive({type: 'chat', channelId: CHANNEL_ID, senderId: SENDER_ID, conversationId, messageId: `seed-${conversationId}`, text})
      }
      await Promise.all([...replies])
    }
  } catch (error) {
    await web?.close()
    await secretContext.fiber.dispose()
    await rm(root, {recursive: true, force: true})
    throw error
  }
  let closing
  return {origin: web.origin, token: FIXTURE_TOKEN, received, routerAttempts, routerRequests, async close() {
    return closing ??= (async () => {
      await Promise.allSettled([...replies])
      await web.close()
      await secretContext.fiber.dispose()
      const withinTemp = relative(resolve(tmpdir()), resolve(root))
      if (!withinTemp || withinTemp.startsWith('..') || isAbsolute(withinTemp) || !withinTemp.startsWith('night-web-browser-fixture-')) throw Error('fixture cleanup boundary invalid')
      await rm(root, {recursive: true, force: true})
    })()
  }}
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  if (args.some(arg => arg !== '--empty' && !/^--port=\d+$/.test(arg))) throw Error('Usage: node test/preview.mjs [--port=3080] [--empty]')
  const port = Number(args.find(arg => arg.startsWith('--port='))?.slice(7) ?? 3080)
  const preview = await startPreview({port, empty: args.includes('--empty')})
  console.log(`隔离样例 Web 已启动：${preview.origin}`)
  console.log(`仅测试令牌：${FIXTURE_TOKEN}`)
  console.log('不连接真实 Bot、模型或外部渠道。Ctrl+C 结束并清理本次临时数据。')
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {void preview.close().then(() => {process.exitCode = 0}).catch(error => {console.error(error); process.exitCode = 1})})
}
