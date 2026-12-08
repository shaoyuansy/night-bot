import {deploymentView} from './deployment.js'
import {launchEnvironmentOf} from '../../../src/native-environment.js'
import {schedulePage} from './schedule-view.js'
import {readResourceToolContents} from './resource-tool-content.js'
import {openEvolutionCache} from './evolution-cache.js'
import {openEvolutionUsageCache} from './evolution-usage-cache.js'
import {bindingSchema} from '../../../src/memory/scope.js'
import {readEvolutionInventory} from './evolution-inventory.js'
import {queryEvolutionUsage} from './evolution-usage.js'
import {latestComparison} from '../../../src/memory/evolution-content.js'
import {responseTiming,selectedResponseTiming} from './response-times.js'
import {stageTiming} from './stage-times.js'
import {routerCompactionTimes} from './router-compaction-times.js'
import {GLOBAL_ROUTER_SESSION} from '../../../src/channels/router-identity.js'
import {routerContextWindow,taskContextWindow,globalRouterContextWindow} from './router-context-window.js'
import {createServer} from 'node:http'
import {performance} from 'node:perf_hooks'
import {readFile, lstat, realpath} from 'node:fs/promises'
import {fileURLToPath} from 'node:url'
import {resolve, join, relative, isAbsolute, sep} from 'node:path'
import {accessCredential, browserSessions, controlledDirectory, digest, fail, jsonBody, requireLocalRequest, webListenOptions} from './security.js'
import {openWebLedger} from './ledger.js'
import {MAX_TASK_ATTACHMENT_BYTES} from '../../../src/tasks/material-limits.js'
import {admitWebChatAttachments, parseWebChatAttachments, saveParsedWebChatAttachments, WEB_CHAT_BODY_BYTES,WEB_TASK_BODY_BYTES} from './chat-attachments.js'
import {configuredChannels, conversationMessages, conversations, recentConversations, taskDialogueView, taskView, taskSummaryView} from './views.js'
import {visibleText,taskSessionView,taskSessionMessageView,routerSessionView,routerSessionMessageView,globalRouterSessionView,globalRouterSessionMessageView,prepareGlobalRouterHistory} from './session-view.js'
import {createSessionEvents} from './session-events.js'

export const inject = ['channels', 'runtimePaths', 'sessionPersistence']
const defaultDist = fileURLToPath(new URL('../dist', import.meta.url))
const idPattern = /^[A-Za-z0-9][A-Za-z0-9:_-]{0,199}$/
const identifier = value => {if (typeof value !== 'string' || !idPattern.test(value)) fail('IDENTIFIER_INVALID'); return value}
const pageNumber = (query, key, fallback, max = 1_000_000) => {
  const raw = query.get(key)
  if (raw === null) return fallback
  if (!/^\d+$/.test(raw) || Number(raw) > max || key === 'limit' && Number(raw) < 1) fail('PAGE_INVALID')
  return Number(raw)
}
const sessionOptions = query => {
  const token=query.get('resources')
  if(token!==null&&!/^[a-f0-9-]{36}$/.test(token))fail('PAGE_INVALID')
  const resourceProof=token??undefined
  if (query.has('live')) {
    if ([...query.keys()].some(key=>!['live','resources'].includes(key)) || !/^[a-f0-9-]{36}$/.test(query.get('live'))) fail('PAGE_INVALID')
    return {liveProof:query.get('live'),resourceProof}
  }
  if (query.get('stream') === '1') {
    if ([...query.keys()].some(key => !['stream', 'limit', 'checkpoint', 'before', 'resources'].includes(key))) fail('PAGE_INVALID')
    return {stream: true, limit: pageNumber(query, 'limit', 200, 500), checkpoint: query.get('checkpoint'), before: query.get('before'),resourceProof}
  }
  if ([...query.keys()].some(key => !['offset', 'limit', 'revision'].includes(key))) fail('PAGE_INVALID')
  return {offset: pageNumber(query, 'offset', 0), limit: pageNumber(query, 'limit', 50, 50), revision: query.get('revision')}
}
const send = (response, status, body) => {
  if (response.destroyed) return
  response.writeHead(status, {'content-type': 'application/json; charset=utf-8'})
  response.end(JSON.stringify(body))
}
async function sendSession(response,view,options,requestStarted){
  const requestTiming={}
  try {
    const body=await view({...options,requestTiming})
    timingHeader()
    return send(response,200,body)
  } catch(error) {
    timingHeader()
    throw error
  }
  function timingHeader(){
    // Observe completed phases without tagging a task, account, path, or body.
    requestTiming.request=performance.now()-requestStarted
    if(!response.headersSent&&!response.destroyed)response.setHeader('Server-Timing',Object.entries(requestTiming).map(([name,ms])=>name+';dur='+ms.toFixed(1)).join(', '))
  }
}
const headers = response => {
  response.setHeader('cache-control', 'no-store')
  response.setHeader('x-content-type-options', 'nosniff')
  response.setHeader('referrer-policy', 'no-referrer')
  response.setHeader('x-frame-options', 'DENY')
  response.setHeader('content-security-policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
}

async function staticResponse(pathname, request, response, dist) {
  let decoded
  try {decoded = decodeURIComponent(pathname)} catch {fail('PATH_INVALID')}
  if (decoded.includes('\\') || decoded.includes('\0') || decoded.split('/').some(part => part === '..' || part.startsWith('.'))) fail('PATH_INVALID')
  const resource = decoded === '/' || !decoded.split('/').at(-1).includes('.') ? 'index.html' : decoded.slice(1)
  const path = resolve(dist, resource), rel = relative(dist, path)
  if (rel.startsWith('..' + sep) || isAbsolute(rel)) fail('PATH_INVALID')
  const stat = await lstat(path).catch(error => {if (error.code !== 'ENOENT') throw error})
  if (!stat) fail(resource === 'index.html' ? 'WEB_ASSETS_NOT_BUILT' : 'NOT_FOUND', resource === 'index.html' ? 503 : 404)
  const actual = relative(await realpath(dist), await realpath(path))
  if (!stat.isFile() || stat.isSymbolicLink() || actual.startsWith('..' + sep) || isAbsolute(actual)) fail('PATH_INVALID')
  const type = {html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', svg: 'image/svg+xml', png: 'image/png', ico: 'image/x-icon', woff2: 'font/woff2'}[resource.split('.').at(-1)]
  if (!type) fail('NOT_FOUND', 404)
  if (resource !== 'index.html' && /[-.][A-Za-z0-9_-]{8,}\./.test(resource)) response.setHeader('cache-control', 'public,max-age=31536000,immutable')
  response.writeHead(200, {'content-type': type})
  response.end(request.method === 'HEAD' ? undefined : await readFile(path))
}

// 仅作为可选适配器：不导入核心实现，不扩展领域 schema，也不引入模型调用或任务调度。
export async function createWebConsole({channels, paths, config, getApplication, getAttachments = () => undefined, getAgents = () => undefined, getRedactionSecrets = () => [], getFeedback = () => undefined, getSchedule = () => undefined, getSessionPersistence = () => undefined, getNativeModelRoutes = () => undefined, getReflection = () => undefined, getMemory = () => undefined, getChannelConfiguration = () => undefined, getOperatorSettings = () => undefined, getDeploymentInventory = () => undefined, dist = defaultDist, listen = true}) {
  const channelId = identifier(config.channelId ?? 'web-console')
  const senderId = identifier(config.senderId)
  const operatorName = (typeof config.operatorName === 'string' ? config.operatorName.trim().slice(0, 256).trim() : '') || '本机操作者'
  const network = webListenOptions(config), {port} = network
  const namespace = 'web-console-' + digest(channelId).slice(0, 16)
  const secrets = await controlledDirectory(paths.secrets, namespace)
  const state = await controlledDirectory(paths.state, namespace)
  const credential = await accessCredential(secrets)
  // Snapshot at each read, including body continuation, so rotated credentials
  // cannot slip through a cached list. Never serialize or persist this list.
  const historySecrets = async () => {
    try {
      const values = await getRedactionSecrets()
      if (!Array.isArray(values) || values.some(value => typeof value !== 'string')) throw new Error()
      return [...new Set([credential.token, ...values].filter(Boolean))]
    } catch {fail('SESSION_REDACTION_UNAVAILABLE', 503)}
  }
  const sessions = browserSessions({token: credential.token, channelId})
  const ledger = await openWebLedger(state, {channelId, senderId})
  const inflight = new Set()
  let origin, stopped = false, closePromise, startPromise
  const sessionView = session => ({authenticated: true, csrfToken: session.csrfToken, operator: {name: operatorName}, channelId})
  const application = () => {const value = getApplication(); if (!value) fail('BOT_NOT_READY', 503); return value}
  const channelView = async (app = application()) => {
    const configuration = getChannelConfiguration()
    return configuredChannels(app, channels, configuration ? await configuration.read() : undefined)
  }
  const webConversationGroup = id => channels.identity({type: 'chat', channelId, senderId, conversationId: id, messageId: 'session-view', text: 'session-view'}).sessionId
  const chatContext = id => {
    const chat = ledger.chat(identifier(id))
    if (!chat) fail('CHAT_NOT_FOUND', 404)
    const conversationId = webConversationGroup(id)
    return {chat, conversationId}
  }
  const executionContext = (kind, id) => {
    if (kind === 'chat') return chatContext(id).conversationId
    if (!application().tasks.listObserverGroups().some(group => group.groupId === id)) fail('CONVERSATION_NOT_FOUND', 404)
    return id
  }
  const page = query => ({offset: pageNumber(query, 'offset', 0), limit: pageNumber(query, 'limit', 30, 100)})
  const taskOptions = query => {
    const state = query.get('state') || undefined
    if (state && !['progressing', 'attention', 'not-running', 'running', 'completed', 'follow-up', 'delivered', 'closed', 'cancelled', 'queued', 'interrupted'].includes(state)) fail('TASK_FILTER_INVALID')
    return {...page(query), limit: pageNumber(query, 'limit', 10, 100), state, archived: query.get('archived') === 'all' ? 'all' : query.get('archived') === 'true',
      ...(query.get('revision') ? {revision: query.get('revision')} : {}), ...(query.get('groupId') ? {groupId: query.get('groupId')} : {})}
  }
  const workOrigin = app => {
    let groups
    try{groups=new Map(app.tasks.listObserverGroups?.().map(group=>[group.groupId,group])??[])}catch{groups=new Map()}
    const text = value => visibleText(value??'',[credential.token],{maxLength:140}).text
    return id => {
      const group=groups.get(id)
      if(!group)return {kind:'unavailable'}
      let context
      try{context=channels.groupContext?.(id)}catch{return {kind:'unavailable'}}
      if(context?.channelId===channelId){
        const chat=ledger.chat(context.conversationId)
        return chat?{kind:'web',id:context.conversationId,name:text(chat.title)||'Web 对话'}:{kind:'unavailable'}
      }
      if(!context||!['chat','chat-room'].includes(context.type))return {kind:'unavailable'}
      return {kind:'channel',id,name:text(context.conversationName??group.name)||'渠道对话',type:context.type}
    }
  }
  const tasks = async options => {
    const app=application(),value=await app.tasks.boardTasks(options)
    return {...value, items: value.items.map(task => taskView(task, [credential.token]))}
  }
  let evolutionCache, evolutionUsageCache, authorizedEvolutionReader
  try {
    const evolutionDirectory = await controlledDirectory(paths.cache, namespace)
    const evolutionReader = () => bindingSchema.parse(channels.identity({type: 'chat', channelId, senderId, conversationId: 'evolution-view', messageId: 'evolution-view', text: 'evolution-view'}).binding)
    const initialEvolutionBinding = evolutionReader()
    const evolutionIdentity = digest(JSON.stringify(['evolution-cache-v1', evolutionDirectory, paths.memory ?? getMemory()?.store?.root ?? null, channelId, senderId, digest(credential.token), initialEvolutionBinding]))
    authorizedEvolutionReader = () => {
      let binding
      try {binding = evolutionReader()} catch {fail('EVOLUTION_FORBIDDEN', 403)}
      if (JSON.stringify(binding) !== JSON.stringify(initialEvolutionBinding)) fail('EVOLUTION_FORBIDDEN', 403)
      return binding
    }
    evolutionCache = await openEvolutionCache({directory: evolutionDirectory, identity: evolutionIdentity, collect: async () => {
      const binding = authorizedEvolutionReader(), app = application(), memory = getMemory()
      if (!memory?.store?.root) fail('BOT_NOT_READY', 503)
      const inventory = await readEvolutionInventory({memory, reflection: getReflection() ?? memory.host?.get?.('reflection'), binding})
      evolutionUsageCache ??= await openEvolutionUsageCache({directory: evolutionDirectory, identity: evolutionIdentity})
      const usage = await queryEvolutionUsage({application: app, sessionPersistence: getSessionPersistence(), channelSessions: [...(channels.contexts ?? [])].map(([sessionId, row]) => ({sessionId, type: row.type, channelId: row.channelId, conversationId: row.conversationId, senderId: row.type === 'chat' ? Object.values(row.participants ?? {})[0] : undefined})),
        allowedScopeTokens: inventory.allowedScopeTokens, memoryResources: inventory.memoryResources, skillResources: inventory.skillResources, usageCache: evolutionUsageCache})
      const items = inventory.items.map(item => ({...item, ...usage.items[item.id]}))
        .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '') || a.id.localeCompare(b.id))
      const memoryStats = {...inventory.memory, ...usage.memory, trackingStatus: usage.coverage.status === 'partial' ? 'degraded' : 'ready'}
      const skills = {...inventory.skills, ...usage.skills, trackingStatus: usage.coverage.status === 'partial' ? 'degraded' : 'ready'}
      const value = {status: 'ready', coverage: 'bot-shared-current-state', usageCoverage: usage.coverage, memory: memoryStats, skills,
        items, revision: digest(JSON.stringify([items, memoryStats, skills, usage.coverage]))}
      const origin = value => value && typeof value==='object' ? Object.fromEntries(['channelId','conversationId','conversationName','conversationType','conversationKey','taskId','taskTitle','messageId','resolvedFrom'].filter(key=>typeof value[key]==='string').map(key=>[key,visibleText(value[key],[credential.token],{maxLength:256}).text])) : null
      authorizedEvolutionReader()
      return {...value,memory:{...value.memory,...value.memory?.lastAccess?{lastAccess:{...value.memory.lastAccess,provenance:origin(value.memory.lastAccess.provenance)}}:{}},items:value.items.map(item=>({...item,name:visibleText(item.name,[credential.token]).text,...typeof item.summary==='string'?{summary:visibleText(item.summary,[credential.token]).text}:{},provenance:origin(item.provenance),...item.memoryUse?.lastAccess?{memoryUse:{...item.memoryUse,lastAccess:{...item.memoryUse.lastAccess,provenance:origin(item.memoryUse.lastAccess.provenance)}}}:{},origins:(item.origins??[]).map(origin)}))}
    }})
  } catch (error) {evolutionUsageCache?.close(); sessions.close(); ledger.close(); throw error}
  const executionEvents = createSessionEvents()
  async function route(request, response) {
    const requestStarted=performance.now()
    headers(response)
    requireLocalRequest(request, origin, network)
    if (stopped) fail('WEB_STOPPING', 503)
    const url = new URL(request.url, origin), path = url.pathname
    if (!path.startsWith('/api/')) {
      if (!['GET', 'HEAD'].includes(request.method)) fail('METHOD_NOT_ALLOWED', 405)
      return staticResponse(path, request, response, resolve(dist))
    }
    if(request.method==='GET'&&path==='/api/appearance') {
      // Public presentation only: never expose configuration or credential metadata.
      let value={name:'Night Bot',icon:'moon'}
      try {const settings=getOperatorSettings();if(settings?.appearance)value=await settings.appearance()}catch{}
      return send(response,200,value)
    }
    if (request.method === 'POST' && path === '/api/login') {
      const body = await jsonBody(request, ['token'], 1024)
      return send(response, 200, sessionView(sessions.login(body.token, response)))
    }
    const session = sessions.require(request, !['GET', 'HEAD'].includes(request.method))
    const sessionGuards = async (revalidate = async () => {}) => {
      const secrets = await historySecrets(), secretKey = digest(JSON.stringify(secrets))
      let resourceBinding
      const readResourceContents = async (candidates, measure) => {
        try {
          const binding = authorizedEvolutionReader(), memory = getMemory()
          if (!memory?.store?.root) return new Map()
          const value = await readResourceToolContents(candidates, {memory, reflection: getReflection() ?? memory.host?.get?.('reflection'), binding, measure})
          if (value.size) resourceBinding = binding
          return value
        } catch {return new Map()} // Independent resource unreadability does not block other history.
      }
      return {secrets, readResourceContents, proofScope:digest(JSON.stringify([session.key,path])), guard:async()=>{
        await revalidate()
        if (digest(JSON.stringify(await historySecrets())) !== secretKey) fail('SESSION_REDACTION_CHANGED',409)
        if (sessions.require(request).key !== session.key) fail('AUTH_REQUIRED',401)
        if (resourceBinding && JSON.stringify(authorizedEvolutionReader()) !== JSON.stringify(resourceBinding)) fail('EVOLUTION_FORBIDDEN', 403)
      }}
    }
    const serveExecution = (view, options, target) => {
      if (!url.searchParams.has('events')) return sendSession(response,view,{...options,...sessionOptions(url.searchParams)},requestStarted)
      if (url.search !== '?events=1') fail('PAGE_INVALID',400)
      return executionEvents.open(response,{persistence:options.persistence,target,validate:options.guard,
        readLive:()=>view({...options,activityOnly:true,stream:true,limit:1})})
    }
    const sessionTask = async (id) => {const tasks=application().tasks;return tasks.store?.query ? tasks.store.query({kind:'task.get',taskId:id}) : tasks.taskDetail(id)}
    const taskIdentity = value => JSON.stringify([value?.taskId,value?.groupId,value?.session?.sessionId??value?.sessionId,value?.session?.sessionBound??value?.sessionBound])
    const taskInputIds = id => {
      const store = application().tasks.store
      if (!store?.query) return undefined
      return sessionId => store.query({kind:'task.web-input-history', taskId:id, sessionId})
    }
    if (request.method === 'GET' && path === '/api/session') return send(response, 200, sessionView(session))
    if (request.method === 'POST' && path === '/api/logout') {await jsonBody(request, []); sessions.logout(session, response); return send(response, 200, {ok: true})}
    if (path === '/api/feedback' || path.startsWith('/api/feedback/')) {
      const feedback=getFeedback();if(!feedback)fail('FEEDBACK_UNAVAILABLE',503)
      if(request.method==='GET'&&path==='/api/feedback')return send(response,200,feedback.metadata())
      if(request.method==='POST'&&path==='/api/feedback/collect')return send(response,202,feedback.collect(session.key,await jsonBody(request,['title','description','consent','model','revision'],32768),{secrets:[credential.token]}))
      if(request.method==='POST'&&path==='/api/feedback/draft')return send(response,200,feedback.draft(session.key,await jsonBody(request,['title','description'],32768),{secrets:[credential.token]}))
      const match=/^\/api\/feedback\/([a-f0-9-]{36})(\/submit)?$/.exec(path)
      if(match){
        if(request.method==='GET'&&!match[2])return send(response,200,feedback.read(session.key,match[1]))
        if(request.method==='PATCH'&&!match[2])return send(response,200,await feedback.edit(session.key,match[1],await jsonBody(request,['title','body'],200000)))
        if(request.method==='DELETE'&&!match[2])return send(response,200,await feedback.cancel(session.key,match[1]))
        if(request.method==='POST'&&match[2])return send(response,200,await feedback.submit(session.key,match[1],await jsonBody(request,['title','body','confirm'],200000)))
      }
      fail('NOT_FOUND',404)
    }
    if(request.method==='GET'&&path==='/api/settings/deployment')return send(response,200,await deploymentView(paths,getDeploymentInventory))
    if (path === '/api/settings' || path.startsWith('/api/settings/')) {
      const settings=getOperatorSettings()
      if(!settings) fail('SETTINGS_UNAVAILABLE',503)
      try {
        if(request.method==='GET'&&path==='/api/settings') return send(response,200,await settings.view())
        if(request.method==='GET'&&path==='/api/settings/router-principles') return send(response,200,await settings.routerPrinciples())
        if(request.method==='PUT'&&path==='/api/settings/router-principles') return send(response,200,await settings.saveRouterPrinciples(await jsonBody(request,['text','expectedVersion'],400_000)))
        if(request.method==='GET'&&path==='/api/settings/execution-principles') return send(response,200,await settings.executionPrinciples())
        if(request.method==='PUT'&&path==='/api/settings/execution-principles') return send(response,200,await settings.saveExecutionPrinciples(await jsonBody(request,['text','expectedVersion'],400_000)))
        if(request.method==='GET'&&path==='/api/settings/model-catalog') return send(response,200,await settings.modelCatalog())
        if(request.method==='PUT'&&path==='/api/settings/provider') return send(response,200,await settings.saveProvider(await jsonBody(request,['action','provider','api','baseURL','model','expectedVersion'],4096)))
        if(request.method==='PUT'&&path==='/api/settings/model-catalog') return send(response,200,await settings.saveModelEntry(await jsonBody(request,['action','provider','id','model','name','reasoningEfforts','input','expectedVersion','confirm'],4096)))
        if(request.method==='GET'&&path==='/api/settings/channels') return send(response,200,await settings.plugins())
        if(request.method==='PUT'&&path==='/api/settings/appearance') return send(response,200,await settings.saveAppearance(await jsonBody(request,['name','icon','expectedVersion'],4096)))
        if(request.method==='PUT'&&path==='/api/settings/model') return send(response,200,await settings.saveModel(await jsonBody(request,['model','api','baseURL','expectedVersion'],4096)))
        if(request.method==='PUT'&&path==='/api/settings/role-model') return send(response,200,await settings.saveRoleModel(await jsonBody(request,['role','provider','model','reasoningEffort','expectedVersion'],4096)))
        if(request.method==='PUT'&&path==='/api/settings/work-log') return send(response,200,await settings.saveWorkLog(await jsonBody(request,['enabled','time','timezone','expectedVersion'],4096)))
        const secret=/^\/api\/settings\/secrets\/(model|github)$/.exec(path)
        if(request.method==='PUT'&&secret) return send(response,200,await settings.saveSecret(secret[1],await jsonBody(request,['provider','action','value','confirm','expectedVersion'],16384)))
        if(request.method==='POST'&&path==='/api/settings/channels') return send(response,200,await settings.saveChannel(await jsonBody(request,['type','channelId','enabled','config','expectedVersion','createOnly'],16384)))
        fail('NOT_FOUND',404)
      } catch(error) {
        const codes={INVALID_CONFIG:400,CHANNEL_ACTIVATION_FAILED:503,CHANNEL_RECONFIGURING:409,CHANNEL_RUNTIME_VERSION_CONFLICT:409,CHANNEL_LIVE_LIFECYCLE_UNSUPPORTED:409,SETTINGS_INPUT_INVALID:400,SETTINGS_VERSION_CONFLICT:409,SETTINGS_SECRET_READ_ONLY:409,CHANNEL_WEB_CONFIGURATION_UNSUPPORTED:409,CHANNEL_EDIT_REQUIRES_STOP:409,CHANNEL_INSTANCE_EXISTS:409}
        if(['SETTINGS_MODEL_IN_USE','SETTINGS_MODEL_EXISTS'].includes(error.code))fail(error.code,409)
        if(['SETTINGS_EXECUTION_PRINCIPLES_INVALID','SETTINGS_ROUTER_PRINCIPLES_INVALID'].includes(error.code))fail(error.code,409)
        if(error.code==='SETTINGS_TASK_ROLE_REQUIRED')fail(error.code,409)
        if(['SETTINGS_MODEL_CATALOG_INVALID','SETTINGS_MODEL_LAST_REQUIRED','SETTINGS_MODEL_DELETE_CONFIRMATION_REQUIRED'].includes(error.code))fail(error.code,400)
        if(error.code?.startsWith('NIGHT_BOT_WORK_LOG_'))fail('SETTINGS_INPUT_INVALID',400)
        if(['UNSUPPORTED_REASONING_EFFORT','NIGHT_BOT_MODEL_ROLE_INVALID','NIGHT_BOT_ROLE_MODELS_INVALID','NIGHT_BOT_PROVIDER_PROFILE_REQUIRED','NIGHT_BOT_MODEL_NOT_CONFIGURED'].includes(error.code)||error.code?.startsWith('NIGHT_BOT_ROLE_MODEL_INVALID:'))fail('SETTINGS_INPUT_INVALID',400)
        if(codes[error.code]) fail(error.code,codes[error.code])
        if(['JSON_REQUIRED','REQUEST_TOO_LARGE','JSON_INVALID','REQUEST_INVALID','NOT_FOUND'].includes(error.code))throw error
        fail('SETTINGS_SAVE_UNAVAILABLE',503)
      }
    }
    if (request.method === 'GET' && path === '/api/channels') return send(response, 200, await channelView())
    const channelIngress=/^\/api\/channels\/([^/]+)\/ingress$/.exec(path),ingressQuery=path==='/api/channels/ingress'&&request.method==='POST'
    if(request.method==='POST'&&(channelIngress||ingressQuery)){
      const app=application(),configuration=getChannelConfiguration()
      if(typeof configuration?.setIngressPaused!=='function')fail('CHANNEL_CONFIGURATION_UNAVAILABLE',503)
      if([...url.searchParams.keys()].some(key=>!ingressQuery||key!=='channelId')||ingressQuery&&url.searchParams.getAll('channelId').length!==1)fail('CHANNEL_INGRESS_REQUEST_INVALID',400)
      let targetId;try{targetId=ingressQuery?url.searchParams.get('channelId'):decodeURIComponent(channelIngress[1])}catch{fail('CHANNEL_INGRESS_REQUEST_INVALID',400)}
      const body=await jsonBody(request,['expectedVersion','paused','confirm'],1024)
      try{
        const result=await configuration.setIngressPaused(targetId,body)
        const channel=configuredChannels(app,channels,[result.channel]).items[0]
        return send(response,200,{ok:true,changed:result.changed,restartRequired:result.restartRequired,liveApplied:result.liveApplied,channel})
      }catch(error){
        const status={DINGTALK_CHANNEL_NOT_FOUND:404,DINGTALK_CHANNEL_VERSION_CONFLICT:409,CHANNEL_RUNTIME_VERSION_CONFLICT:409,CHANNEL_INGRESS_REQUEST_INVALID:400,CHANNEL_INGRESS_CONFIRMATION_REQUIRED:400,CHANNEL_INGRESS_CONTROL_UNSUPPORTED:409,CHANNEL_INGRESS_UNAVAILABLE:409,CHANNEL_CONFIGURATION_COMMIT_UNCERTAIN:503,CHANNEL_CONFIGURATION_UNAVAILABLE:503,CHANNEL_CONFIGURATION_OPERATOR_REQUIRED:403}
        if(error.committed===true)fail('CHANNEL_CONFIGURATION_COMMIT_UNCERTAIN',503)
        if(status[error.code])fail(error.code,status[error.code])
        throw error
      }
    }
    const channelRemoval=/^\/api\/channels\/([^/]+)$/.exec(path),removalQuery=path==='/api/channels'&&request.method==='DELETE'
    if(request.method==='DELETE'&&(channelRemoval||removalQuery)){
      const configuration=getChannelConfiguration()
      if(typeof configuration?.remove!=='function')fail('CHANNEL_CONFIGURATION_UNAVAILABLE',503)
      if(removalQuery&&([...url.searchParams.keys()].some(key=>key!=='channelId')||url.searchParams.getAll('channelId').length!==1))fail('CHANNEL_DELETE_REQUEST_INVALID',400)
      let targetId;try{targetId=removalQuery?url.searchParams.get('channelId'):decodeURIComponent(channelRemoval[1])}catch{fail('CHANNEL_DELETE_REQUEST_INVALID',400)}
      if(!targetId||targetId!==targetId.trim()||targetId.length>128||targetId.includes('\0'))fail('CHANNEL_DELETE_REQUEST_INVALID',400)
      const body=await jsonBody(request,['expectedVersion','confirm'],1024)
      if(typeof body.expectedVersion!=='string'||!/^[a-f0-9]{64}$/.test(body.expectedVersion))fail('CHANNEL_DELETE_REQUEST_INVALID',400)
      if(body.confirm!==true)fail('CHANNEL_DELETE_CONFIRMATION_REQUIRED',400)
      try{
        // The Host owns CAS, unresolved effects, per-channel drain and rollback.
        // A disconnected response never authorizes retrying this operation.
        const result=await configuration.remove(targetId,{expectedVersion:body.expectedVersion})
        return send(response,200,{ok:true,channelId:targetId,changed:result.changed,restartRequired:result.restartRequired,liveApplied:result.liveApplied})
      }catch(error){
        const status={DINGTALK_CHANNEL_NOT_FOUND:404,DINGTALK_CHANNEL_VERSION_CONFLICT:409,DINGTALK_CHANNEL_SWITCH_BLOCKED:409,CHANNEL_RUNTIME_VERSION_CONFLICT:409,CHANNEL_RECONFIGURING:409,CHANNEL_LIVE_LIFECYCLE_UNSUPPORTED:409,CHANNEL_CONFIGURATION_UNAVAILABLE:503,CHANNEL_CONFIGURATION_OPERATOR_REQUIRED:403}
        if(status[error.code])fail(error.code,status[error.code])
        const uncertain=error.committed===true?'CHANNEL_CONFIGURATION_COMMIT_UNCERTAIN':channels.configurationErrors?.get(targetId)
        if(uncertain)fail(uncertain,503)
        throw error
      }
    }
    const dingtalkDetail=/^\/api\/channels\/dingtalk\/([^/]+)$/.exec(path),detailQuery=path==='/api/channels/dingtalk'&&['GET','PATCH'].includes(request.method)
    if((dingtalkDetail||detailQuery)&&['GET','PATCH'].includes(request.method)){
      const app=application(),configuration=getChannelConfiguration()
      if(!configuration)fail('CHANNEL_CONFIGURATION_UNAVAILABLE',503)
      if(detailQuery&&([...url.searchParams.keys()].some(key=>key!=='channelId')||url.searchParams.getAll('channelId').length!==1))fail('DINGTALK_CHANNEL_REQUEST_INVALID',400)
      let channelId;try{channelId=detailQuery?url.searchParams.get('channelId'):decodeURIComponent(dingtalkDetail[1])}catch{fail('DINGTALK_CHANNEL_REQUEST_INVALID',400)}
      if(!channelId||channelId!==channelId.trim()||channelId.length>128||channelId.includes('\0'))fail('DINGTALK_CHANNEL_REQUEST_INVALID',400)
      try{
        if(request.method==='GET')return send(response,200,await configuration.getDingtalk(channelId))
        const body=await jsonBody(request,['expectedVersion','name','conversationType','targetKind','target','writesAuthorized'])
        const result=await configuration.editDingtalk(channelId,body),channel=configuredChannels(app,channels,[result.channel]).items[0]
        return send(response,200,{ok:true,changed:result.changed,restartRequired:channel.restartRequired,liveApplied:channel.liveApplied,channel,detail:result.detail})
      }catch(error){
        const status={CHANNEL_ACTIVATION_FAILED:503,CHANNEL_RECONFIGURING:409,CHANNEL_RUNTIME_VERSION_CONFLICT:409,CHANNEL_LIVE_LIFECYCLE_UNSUPPORTED:409,DINGTALK_CHANNEL_NOT_FOUND:404,DINGTALK_CHANNEL_VERSION_CONFLICT:409,DINGTALK_CHANNEL_SWITCH_BLOCKED:409,DINGTALK_CHANNEL_REQUEST_INVALID:400,DINGTALK_CONFIG_INVALID:400,CHANNEL_CONFIGURATION_UNAVAILABLE:503,CHANNEL_CONFIGURATION_OPERATOR_REQUIRED:403}[error.code]
        if(status)fail(error.code,status)
        if(error.code?.startsWith('DINGTALK_'))fail('DINGTALK_CONFIG_INVALID',400)
        throw error
      }
    }
    if (request.method === 'POST' && path === '/api/channels/dingtalk') {
      const app = application()
      const body = await jsonBody(request, ['channelId', 'conversationType', 'targetKind', 'target', 'name', 'writesAuthorized'])
      const configuration = getChannelConfiguration()
      if (!configuration) fail('CHANNEL_CONFIGURATION_UNAVAILABLE', 503)
      let result
      try {result = await configuration.addDingtalk(body)} catch (error) {
        const status = {CHANNEL_ACTIVATION_FAILED:503,CHANNEL_RECONFIGURING:409,CHANNEL_RUNTIME_VERSION_CONFLICT:409,CHANNEL_LIVE_LIFECYCLE_UNSUPPORTED:409,DINGTALK_CHANNEL_EXISTS: 409, DINGTALK_CHANNEL_REQUEST_INVALID: 400, DINGTALK_CONFIG_INVALID: 400,
          DINGTALK_AUTH_REQUIRED: 409, DINGTALK_CURRENT_PROFILE_NOT_FOUND: 409, DINGTALK_CURRENT_PROFILE_AMBIGUOUS: 409,
          DINGTALK_CLI_UNAVAILABLE: 503, DINGTALK_PROFILE_LOOKUP_FAILED: 503, DINGTALK_PROFILE_RESPONSE_INVALID: 502,
          DINGTALK_QUERY_INVALID_JSON: 502, DINGTALK_QUERY_INCOMPLETE: 502, DINGTALK_QUERY_FAILED: 502,
          CHANNEL_CONFIGURATION_UNAVAILABLE: 503, CHANNEL_CONFIGURATION_OPERATOR_REQUIRED: 403}[error.code]
        if (status) fail(error.code, status)
        throw error
      }
      const channel = configuredChannels(app, channels, [result.channel]).items[0]
      return send(response, 200, {ok: true, changed: result.changed, restartRequired: channel.restartRequired, liveApplied: channel.liveApplied, channel})
    }
    if (request.method === 'GET' && path === '/api/conversations') return send(response, 200, conversations(application(), channels, ledger))
    const conversationNameRoute = /^\/api\/conversations\/([^/]+)\/name$/.exec(path)
    if (request.method === 'PATCH' && conversationNameRoute) {
      const id=identifier(decodeURIComponent(conversationNameRoute[1]))
      const {name:raw,expectedName}=await jsonBody(request,['name','expectedName'],2048)
      const name=typeof raw==='string'?raw.trim():''
      const valid=value=>typeof value==='string'&&value.length>0&&value.length<=80&&!/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(value)
      if (!valid(name)||expectedName!==null&&!valid(expectedName)) fail('CONVERSATION_NAME_INVALID')
      const protectedValues=await historySecrets()
      if(visibleText(name,protectedValues,{maxLength:80}).text!==name)fail('CONVERSATION_NAME_INVALID')
      // The authenticated Web identity can rename its default chat before it has any messages.
      if(id!==webConversationGroup(ledger.canonical()))executionContext('conversations',id)
      ledger.renameConversation(id,name,expectedName)
      return send(response,200,{id,name})
    }
    if (request.method === 'GET' && path === '/api/schedules') {
      if ([...url.searchParams.keys()].some(key => !['state', 'offset', 'limit'].includes(key) || url.searchParams.getAll(key).length !== 1)) fail('PAGE_INVALID')
      const state = url.searchParams.get('state') ?? 'active'
      if (!['active', 'inactive'].includes(state)) fail('SCHEDULE_FILTER_INVALID')
      const options = {...page(url.searchParams), state}
      const schedule = getSchedule()
      if (typeof schedule?.catalog !== 'function') fail('SCHEDULES_UNAVAILABLE', 503)
      let catalog
      try {catalog = await schedule.catalog()} catch {fail('SCHEDULES_READ_FAILED', 503)}
      const app=application()
      return send(response, 200, schedulePage(catalog, options, [credential.token],{
        bindings:app.tasks.scheduleDeliveryBindings?.(catalog),originFor:workOrigin(app),
      }))
    }
    if (request.method === 'GET' && path === '/api/tasks') return send(response, 200, await tasks(taskOptions(url.searchParams)))
    const activity = /^\/api\/(chat|conversations)\/([^/]+)\/activity$/.exec(path)
    if(request.method==='GET'&&activity){
      if([...url.searchParams.keys()].length)fail('PAGE_INVALID')
      const kind=activity[1],id=decodeURIComponent(activity[2]),groupId=executionContext(kind,id)
      const states=[undefined,'running','interrupted'],keys=['tasks','running','interrupted']
      const results=await Promise.allSettled(states.map(state=>tasks({groupId,state,offset:0,limit:5,archived:false})))
      if(executionContext(kind,id)!==groupId)fail('ACTIVITY_SCOPE_INVALID',409)
      const values=Object.fromEntries(keys.map((key,index)=>[key,results[index].status==='fulfilled'?results[index].value:null]))
      const sectionErrors=Object.fromEntries(keys.flatMap((key,index)=>results[index].status==='rejected'?[[key,'SECTION_UNAVAILABLE']]:[]))
      return send(response,200,{scope:{conversationId:groupId,...kind==='chat'?{chatId:id}:{}},...values,sectionErrors})
    }
    if (request.method === 'GET' && path === '/api/overview') {
      const app = application()
      const sections = {
        tasks: () => tasks({offset: 0, limit: 12, archived: false}),
        running: () => tasks({offset: 0, limit: 8, state: 'running', archived: false}),
        interrupted: () => tasks({offset: 0, limit: 8, state: 'interrupted', archived: false}),
        channels: async () => (await channelView(app)).items,
        conversations: () => conversations(app, channels).items,
      }
      const keys = Object.keys(sections), outcomes = await Promise.allSettled(Object.values(sections).map(read => Promise.resolve().then(read)))
      const values = Object.fromEntries(keys.map((key, index) => [key, outcomes[index].status === 'fulfilled' ? outcomes[index].value : null]))
      const sectionErrors = Object.fromEntries(keys.flatMap((key, index) => outcomes[index].status === 'rejected' ? [[key, 'SECTION_UNAVAILABLE']] : []))
      return send(response, 200, {status: 'connected', timestamp: new Date().toISOString(), ...values, sectionErrors})
    }
    if (request.method === 'GET' && path === '/api/evolution') {
      if ([...url.searchParams.keys()].some(key => !['kind', 'offset', 'limit', 'refresh', 'sort', 'direction'].includes(key))) fail('PAGE_INVALID')
      const kind = url.searchParams.get('kind') ?? 'all'
      if (!['all', 'memory', 'skill'].includes(kind) || url.searchParams.has('refresh') && url.searchParams.get('refresh') !== '1') fail('PAGE_INVALID')
      const sort = url.searchParams.get('sort') ?? undefined, direction = url.searchParams.get('direction') ?? 'desc'
      if (sort !== undefined && !['usage', 'lastUsed', 'updated'].includes(sort) || !['asc', 'desc'].includes(direction)) fail('PAGE_INVALID')
      const options = {kind, sort, direction, offset: pageNumber(url.searchParams, 'offset', 0), limit: pageNumber(url.searchParams, 'limit', 10, 50)}
      application()
      authorizedEvolutionReader()
      if (!getMemory()?.store?.root) return send(response, 200, {status: 'unavailable', reason: 'EVOLUTION_UNAVAILABLE'})
      let result
      try {result = await evolutionCache.read({...options, force: url.searchParams.get('refresh') === '1'})}
      catch (error) {const forbidden = [401, 403].includes(error.status); fail(forbidden ? 'EVOLUTION_FORBIDDEN' : error.code === 'EVOLUTION_BUSY' ? 'EVOLUTION_BUSY' : 'EVOLUTION_UNAVAILABLE', forbidden ? 403 : 503)}
      authorizedEvolutionReader()
      return send(response, 200, {...result.snapshot, cache: result.cache})
    }
    const evolutionItem = /^\/api\/evolution\/items\/([a-f0-9]{64})$/.exec(path)
    if (request.method === 'GET' && evolutionItem) {
      if ([...url.searchParams.keys()].some(key => key !== 'revision') || !/^(?:[a-f0-9]{64}|\d{1,16})$/.test(url.searchParams.get('revision') ?? '')) fail('PAGE_INVALID')
      application()
      const memory = getMemory()
      if (!memory?.inspectEvolutionItem) fail('EVOLUTION_UNAVAILABLE', 503)
      const identity = channels.identity({type: 'chat', channelId, senderId, conversationId: 'evolution-view', messageId: 'evolution-view', text: 'evolution-view'})
      let value
      try {value = await memory.inspectEvolutionItem(identity.binding, {id: evolutionItem[1], revision: url.searchParams.get('revision')})}
      catch (error) {
        const status = {EVOLUTION_ITEM_NOT_FOUND: 404, EVOLUTION_BODY_FORBIDDEN: 403, EVOLUTION_VERSION_STALE: 409, EVOLUTION_CONTENT_TOO_LARGE: 413}[error.code]
        fail(status ? error.code : 'EVOLUTION_UNAVAILABLE', status ?? 503)
      }
      const current = visibleText(value.current.text, [credential.token], {maxLength: Infinity})
      const previous = value.previous ? visibleText(value.previous.text, [credential.token], {maxLength: Infinity}) : null
      // Recompute from the displayed bodies: redaction must not leak via a diff.
      const comparison = latestComparison(current, previous, value.comparison.basis, value.comparison.reason)
      return send(response, 200, {...value, name: visibleText(value.name, [credential.token]).text,
        current: {...value.current, text: current.text}, previous: previous ? {...value.previous, text: previous.text} : null,
        comparison, redacted: current.redacted || !!previous?.redacted})
    }
    const learning = /^\/api\/tasks\/([^/]+)\/learning(?:\/changes\/([^/]+))?$/.exec(path)
    if (request.method === 'GET' && learning) {
      const body = learning[2] !== undefined, allowed = body ? ['version'] : []
      if ([...url.searchParams.keys()].some(key => !allowed.includes(key)) || body && !/^[a-f0-9]{64}$/.test(url.searchParams.get('version') ?? '')) fail('PAGE_INVALID')
      const app = application(), taskId = decodeURIComponent(learning[1])
      const task = app.tasks.store?.query ? await app.tasks.store.query({kind: 'task.get', taskId}) : await app.tasks.taskDetail(taskId)
      if (!task) fail('TASK_NOT_FOUND', 404)
      const reflection = getReflection()
      if (!reflection?.inspectTask || !app.tasks.store?.query) {
        if (body) fail('LEARNING_UNAVAILABLE', 503)
        return send(response, 200, {status: 'unavailable', reason: 'LEARNING_UNAVAILABLE', reviews: null, changes: null})
      }
      const identity = channels.identity({type: 'chat', channelId, senderId, conversationId: 'learning-view', messageId: 'learning-view', text: 'learning-view'})
      let value
      try {value = await reflection.inspectTask(task, identity.binding, {store: app.tasks.store,
        ...(body ? {changeId: decodeURIComponent(learning[2]), version: url.searchParams.get('version')} : {})})}
      catch (error) {
        const status = {LEARNING_CHANGE_NOT_FOUND: 404, LEARNING_BODY_FORBIDDEN: 403, LEARNING_VERSION_STALE: 409, LEARNING_UNAVAILABLE: 503}[error.code]
        if (status) fail(error.code, status)
        throw error
      }
      if (body) value = {...value, ...visibleText(value.text, [credential.token], {maxLength: Infinity})}
      else value = {...value, reviews: value.reviews.map(row => ({...row, summary: visibleText(row.summary, [credential.token]).text})),
        changes: value.changes.map(row => ({...row, name: visibleText(row.name, [credential.token]).text}))}
      return send(response, 200, value)
    }
    const bodyOptions = query => {
      if ([...query.keys()].some(key => !['offset', 'limit', 'revision'].includes(key)) || !query.get('revision')) fail('PAGE_INVALID')
      return {offset: pageNumber(query, 'offset', 0, Number.MAX_SAFE_INTEGER), limit: pageNumber(query, 'limit', 16000, 16000), revision: query.get('revision')}
    }
    const taskBody = /^\/api\/tasks\/([^/]+)\/session\/messages\/([^/]+)$/.exec(path)
    if (request.method === 'GET' && taskBody) {
      const id = decodeURIComponent(taskBody[1]), value = await sessionTask(id)
      if (!value) fail('TASK_NOT_FOUND', 404)
      return sendSession(response, taskSessionMessageView, {...bodyOptions(url.searchParams), ...await sessionGuards(async()=>{if(taskIdentity(await sessionTask(id))!==taskIdentity(value))fail('SESSION_PAGE_STALE',409)}), task: value, persistence: getSessionPersistence(), executionActivity:true, readTaskInputIds:taskInputIds(id), messageId: decodeURIComponent(taskBody[2])},requestStarted)
    }
    const taskInput = /^\/api\/tasks\/([^/]+)\/input(?:\/([^/]+))?$/.exec(path)
    if(taskInput&&((request.method==='POST'&&!taskInput[2])||(request.method==='GET'&&taskInput[2]))){
      const taskId=identifier(decodeURIComponent(taskInput[1])),tasks=application().tasks
      if(!tasks.sendTaskInput||!tasks.taskInputReceipt)fail('TASK_INPUT_UNAVAILABLE',503)
      try{
        if(request.method==='GET'){
          const receipt=await tasks.taskInputReceipt({taskId,requestId:identifier(decodeURIComponent(taskInput[2]))})
          if(!receipt)fail('TASK_INPUT_NOT_FOUND',404)
          return send(response,200,receipt)
        }
        const body=await jsonBody(request,['sessionId','requestId','text','attachments'],WEB_TASK_BODY_BYTES)
        const requestId=identifier(body.requestId),sessionId=identifier(body.sessionId)
        if(typeof body.text!=='string'||body.text.length>10000||!body.text.trim()&&!body.attachments?.length)fail('TASK_INPUT_INVALID',400)
        const target=await sessionTask(taskId)
        if(!target)fail('TASK_NOT_FOUND',404)
        if((target.session?.sessionId??target.sessionId)!==sessionId)fail('TASK_INPUT_SESSION_STALE',409)
        const attachments=await admitWebChatAttachments(getAttachments(),body.attachments,MAX_TASK_ATTACHMENT_BYTES)
        return send(response,202,await tasks.sendTaskInput({taskId,sessionId,requestId,text:body.text,attachments}))
      }catch(error){
        const status={TASK_SESSION_NOT_FOUND:404,TASK_SESSION_WEB_ACTOR_REQUIRED:403,TASK_INPUT_SESSION_STALE:409,TASK_INPUT_UNAVAILABLE:409,
          DYNAMIC_COMMAND_ID_CONFLICT:409,DYNAMIC_TASK_REVISION_STALE:409,DYNAMIC_TASK_NOT_ACTIVE:409,DYNAMIC_TASK_NOT_QUIESCENT:409,ROUTER_DEPENDENCY_PREREQUISITE_IN_USE:409,TASK_INPUT_INVALID:400}[error.code]
        if(status)fail(error.code,status)
        throw error
      }
    }
    const contextTask = /^\/api\/tasks\/([^/]+)\/context-window$/.exec(path)
    if (request.method === 'GET' && contextTask) {
      if ([...url.searchParams.keys()].length) fail('PAGE_INVALID')
      const id = decodeURIComponent(contextTask[1])
      const snapshot = await taskContextWindow(() => sessionTask(id), getAgents(), id, {persistence:getSessionPersistence(),describeModel:(provider,model)=>getNativeModelRoutes()?.describeModel(provider,model)})
      if(sessions.require(request).key!==session.key)fail('AUTH_REQUIRED',401)
      if (!snapshot) fail('TASK_NOT_FOUND',404)
      return send(response,200,snapshot)
    }
    const task = /^\/api\/tasks\/([^/]+)(?:\/(dialogue|executions|session))?$/.exec(path)
    if (request.method === 'GET' && task) {
      const id = decodeURIComponent(task[1]), app = application()
      if (task[2] === 'dialogue') return send(response, 200, taskDialogueView(await app.tasks.taskDialogue(id), [credential.token]))
      if (task[2] === 'executions') return send(response, 200, await app.tasks.taskExecutions(id, {...page(url.searchParams), summary: true}))
      const value = task[2] === 'session' ? await sessionTask(id) : await app.tasks.taskDetail(id)
      if (!value) fail('TASK_NOT_FOUND', 404)
      if (task[2] === 'session') {
        const readTask=()=>sessionTask(id)
        return serveExecution(taskSessionView, {task: value, persistence: getSessionPersistence(), executionActivity:true, readExecutionTiming:scope=>app.tasks.executionHistoryTiming?.(scope), readTaskInputIds:taskInputIds(id),
          ...await sessionGuards(async()=>{const current=await readTask();if(!current)fail('TASK_NOT_FOUND',404);if(taskIdentity(current)!==taskIdentity(value))fail('SESSION_PAGE_STALE',409)})},
          async()=>({id:value.session?.sessionId??value.sessionId,key:taskIdentity(value)}))
      }
      return send(response, 200, taskView(value, [credential.token]))
    }
    const conversation = /^\/api\/conversations\/([^/]+)\/messages$/.exec(path)
    if (request.method === 'GET' && conversation) {
      const params = url.searchParams, offset = pageNumber(params, 'offset', 0)
      return send(response, 200, await conversationMessages(application(), decodeURIComponent(conversation[1]), {
        limit: pageNumber(params, 'limit', 50, 100), messageOffset: pageNumber(params, 'messageOffset', offset), outboxOffset: pageNumber(params, 'outboxOffset', offset),
        messageRevision: params.get('messageRevision'), outboxRevision: params.get('outboxRevision'),
      }, channels))
    }
    if (request.method === 'GET' && path === '/api/recent-conversations') return send(response, 200, recentConversations(application(), channels, ledger, channelId, page(url.searchParams)))
    if (request.method === 'GET' && path === '/api/chat-current') {
      const conversationId=ledger.canonical(),groupId=webConversationGroup(conversationId)
      return send(response, 200, {conversationId,groupId,channelId,customName:ledger.conversationName(groupId)})
    }
    if (request.method === 'GET' && path === '/api/chat') return send(response, 200, ledger.chats(page(url.searchParams)))
    const conversationTasks = /^\/api\/conversations\/([^/]+)\/tasks$/.exec(path)
    if (request.method === 'GET' && conversationTasks) {
      const conversationId = executionContext('conversations', decodeURIComponent(conversationTasks[1]))
      const store = application().tasks.store
      if (!store?.query) return send(response, 200, {taskIds: null, taskSummaries: null, taskHistoryStatus: 'unavailable'})
      const tasks = await store.query({kind: 'task.list', groupId: conversationId, archived: 'all'})
      const linked = [...new Map(tasks.filter(task => task.groupId === conversationId).map(task => [task.taskId, task])).values()]
      return send(response, 200, {taskIds: linked.map(task => task.taskId), taskSummaries: linked.map(task => taskSummaryView(task, [credential.token])), taskHistoryStatus: 'ready'})
    }
    const stageTimes = /^\/api\/(chat|conversations)\/([^/]+)\/stage-times$/.exec(path)
    if (request.method === 'GET' && stageTimes) {
      if ([...url.searchParams.keys()].some(key=>!['limit','contextWindow'].includes(key)) || url.searchParams.has('contextWindow') && url.searchParams.get('contextWindow')!=='1') fail('PAGE_INVALID')
      const limit=pageNumber(url.searchParams,'limit',8,20),id=decodeURIComponent(stageTimes[2])
      const conversationId=executionContext(stageTimes[1],id),app=application(),store=app.tasks.store
      const base={scope:'recent-message-host-stage-spans',limit,coverage:stageTimes[1]==='chat'?'retained-web-message-window':'paged-channel-messages'}
      if(!store?.query)return send(response,200,{...base,status:'unavailable',items:[]})
      let messages
      if(stageTimes[1]==='chat'){
        const rows=ledger.chat(id).messages.filter(row=>row.role==='user').toReversed()
        messages={items:rows.slice(0,limit).map(row=>({messageId:row.id,messageVersion:1})),total:rows.length}
      }else messages=await app.tasks.observerGroupPage(conversationId,{collection:'messages',filter:'all',offset:0,limit})
      if(!messages)fail('CONVERSATION_NOT_FOUND',404)
      const refs=messages.items.map(row=>({messageId:row.messageId,version:row.messageVersion??1}))
      const context=await store.query({kind:'observer.message-contexts',groupId:conversationId,messages:refs,messageIds:refs.map(row=>row.messageId)})
      const items=messages.items.map(row=>stageTiming(row,context.sources,conversationId))
      return send(response,200,{...base,status:'ready',items,contextWindow:await routerContextWindow(app.tasks,getAgents(),conversationId),...url.searchParams.get('contextWindow')==='1'?{}:{compactions:await routerCompactionTimes(app.tasks,conversationId,limit)}})
    }
    const responseTimes = /^\/api\/(chat|conversations)\/([^/]+)\/response-times$/.exec(path)
    if (request.method === 'GET' && responseTimes) {
      if ([...url.searchParams.keys()].some(key=>!['offset','limit','selectedMessageId','selectedMessageVersion'].includes(key))) fail('PAGE_INVALID')
      const id=decodeURIComponent(responseTimes[2]),conversationId=executionContext(responseTimes[1],id),app=application(),store=app.tasks.store
      if(!store?.query) return send(response,200,{status:'unavailable',items:[],total:0,nextOffset:null})
      if(url.searchParams.has('selectedMessageId')){
        const selectedMessageId=url.searchParams.get('selectedMessageId')
        if(!selectedMessageId||selectedMessageId.length>1024||url.searchParams.has('offset')||url.searchParams.has('limit'))fail('PAGE_INVALID')
        const selectedMessageVersion=url.searchParams.has('selectedMessageVersion')?pageNumber(url.searchParams,'selectedMessageVersion',1,Number.MAX_SAFE_INTEGER):undefined
        if(selectedMessageVersion===0)fail('PAGE_INVALID')
        const selected=responseTimes[1]==='chat'?ledger.selected(id,selectedMessageId):await app.tasks.observerGroupPage?.selected?.(conversationId,selectedMessageId)
        return send(response,200,await selectedResponseTiming({selected,selectedMessageId,selectedMessageVersion,conversationId,store,secrets:[credential.token]}))
      }
      if(url.searchParams.has('selectedMessageVersion'))fail('PAGE_INVALID')
      const offset=pageNumber(url.searchParams,'offset',0),limit=pageNumber(url.searchParams,'limit',20,50)
      let messages
      if(responseTimes[1]==='chat') {const rows=ledger.chat(id).messages.filter(row=>row.role==='user').toReversed();messages={items:rows.slice(offset,offset+limit).map(row=>({messageId:row.id,messageVersion:1,text:row.text})),total:rows.length,nextOffset:offset+limit<rows.length?offset+limit:null}}
      else messages=await app.tasks.observerGroupPage(conversationId,{collection:'messages',filter:'all',offset,limit})
      if(!messages) fail('CONVERSATION_NOT_FOUND',404)
      const refs=messages.items.map(row=>({messageId:row.messageId,version:row.messageVersion??1}))
      const context=await store.query({kind:'observer.message-contexts',groupId:conversationId,messages:refs,messageIds:refs.map(row=>row.messageId)})
      const items=await Promise.all(messages.items.map(async row=>{const source=context.sources.find(source=>source.messageId===row.messageId&&source.version===(row.messageVersion??1));const routing=source?await store.query({kind:'router.source-status',sourceId:source.sourceId}):null;return {...responseTiming(row,context.sources,context.notifications,routing,{secrets:[credential.token],taskReplySources:context.taskReplySources}),preview:visibleText(row.text??'',[credential.token],{maxLength:120}).text}}))
      return send(response,200,{status:'ready',items,total:messages.total,nextOffset:messages.nextOffset,scope:'host-received-to-first-confirmed-source-reply',coverage:responseTimes[1]==='chat'?'retained-web-message-window':'paged-channel-messages'})
    }
    // Task summary retains the same conversation ownership gate as its journal.
    const taskSummary = /^\/api\/(chat|conversations)\/([^/]+)\/tasks\/([^/]+)$/.exec(path)
    if (request.method === 'GET' && taskSummary) {
      if ([...url.searchParams.keys()].length) fail('PAGE_INVALID')
      const conversationId = executionContext(taskSummary[1], decodeURIComponent(taskSummary[2])), taskId = decodeURIComponent(taskSummary[3])
      const app = application(), store = app.tasks.store
      if (!store?.query) fail('SESSION_UNAVAILABLE', 503)
      const raw = await store.query({kind: 'task.get', taskId})
      if (!raw || raw.taskId !== taskId || raw.groupId !== conversationId) fail('CHAT_TASK_NOT_FOUND', 404)
      const detail = await app.tasks.taskDetail(taskId)
      if (!detail || detail.taskId !== taskId || detail.groupId !== conversationId) fail('CHAT_TASK_NOT_FOUND', 404)
      return send(response, 200, taskView(detail, [credential.token]))
    }
    const chatTask = /^\/api\/(chat|conversations)\/([^/]+)\/tasks\/([^/]+)\/session(?:\/messages\/([^/]+))?$/.exec(path)
    if (request.method === 'GET' && chatTask) {
      const conversationId = executionContext(chatTask[1], decodeURIComponent(chatTask[2])), taskId = decodeURIComponent(chatTask[3])
      const store = application().tasks.store
      if (!store?.query) fail('SESSION_UNAVAILABLE', 503)
      const value = await store.query({kind: 'task.get', taskId})
      if (!value || value.taskId !== taskId || value.groupId !== conversationId) fail('CHAT_TASK_NOT_FOUND', 404)
      const task = {taskId, session: {sessionId: value.sessionId, sessionBound: value.sessionBound}}
      const options = {task, persistence: getSessionPersistence(), ...await sessionGuards(async()=>{const current=await store.query({kind:'task.get',taskId});if(taskIdentity(current)!==taskIdentity(value))fail('SESSION_PAGE_STALE',409)})}
      if (chatTask[4]) return sendSession(response, taskSessionMessageView, {...options, ...bodyOptions(url.searchParams), messageId: decodeURIComponent(chatTask[4])},requestStarted)
      return serveExecution(taskSessionView,options,async()=>({id:value.sessionId,key:taskIdentity(value)}))
    }
    const routerMessage=/^\/api\/conversations\/([^/]+)\/router\/(messages|requests\/([^/]+))$/.exec(path)
    if(routerMessage){
      const conversationId=executionContext('conversations',decodeURIComponent(routerMessage[1])),context=channels.groupContext(conversationId)
      if(!context||context.channelId===channelId)fail('ROUTER_OPERATOR_TARGET_FORBIDDEN',403)
      const tasks=application().tasks
      if(request.method==='POST'&&routerMessage[2]==='messages'){
        const body=await jsonBody(request,['requestId','text'],32768)
        if(typeof body.requestId!=='string'||!/^[a-zA-Z0-9-]{1,128}$/.test(body.requestId)||typeof body.text!=='string'||!body.text.trim()||body.text.length>8000)fail('ROUTER_OPERATOR_INPUT_INVALID',400)
        try{return send(response,202,await tasks.sendRouterOperatorMessage({conversationId,requestId:body.requestId,text:body.text}))}catch(error){if(error.code==='ROUTER_OPERATOR_REQUEST_CONFLICT')fail(error.code,409);throw error}
      }
      if(request.method==='GET'&&routerMessage[3]){
        const value=await tasks.routerOperatorRequest({conversationId,requestId:decodeURIComponent(routerMessage[3])})
        if(!value)fail('ROUTER_OPERATOR_REQUEST_NOT_FOUND',404)
        return send(response,200,value)
      }
      fail('NOT_FOUND',404)
    }
    if (request.method==='GET'&&path==='/api/router/inbox-summary'){
      const params=url.searchParams
      if([...params.keys()].some(key=>!['offset','limit','status'].includes(key)||params.getAll(key).length!==1))fail('PAGE_INVALID')
      const status=params.get('status')
      if(status!==null&&!['queue','processing','waiting','held'].includes(status))fail('PAGE_INVALID')
      const tasks=application().tasks
      if(typeof tasks.routerInboxSummary!=='function')fail('ROUTER_INBOX_UNAVAILABLE',503)
      const value=await tasks.routerInboxSummary({...page(params),status})
      const secrets=await historySecrets()
      return send(response,200,{...value,items:value.items.map(item=>({...item,...item.title?{title:visibleText(item.title,secrets,{maxLength:100}).text.replace(/\s+/g,' ').trim()}:{}}))})
    }
    if (request.method==='GET'&&path==='/api/router/context-window'){
      if(url.search)fail('PAGE_INVALID')
      return send(response,200,await globalRouterContextWindow(getAgents()))
    }
    const globalSession=/^\/api\/router\/session(?:\/messages\/([^/]+))?$/.exec(path)
    if(request.method==='GET'&&globalSession){
      const taskService=application().tasks
      const options={persistence:getSessionPersistence(),executionActivity:true,
        readExecutionTiming:scope=>taskService.executionHistoryTiming?.(scope),...await sessionGuards()}
      if(globalSession[1])return sendSession(response,globalRouterSessionMessageView,{...options,...bodyOptions(url.searchParams),messageId:decodeURIComponent(globalSession[1])},requestStarted)
      return serveExecution(globalRouterSessionView,options,async()=>({id:GLOBAL_ROUTER_SESSION,key:GLOBAL_ROUTER_SESSION}))
    }
    const chatSession = /^\/api\/(chat|conversations)\/([^/]+)\/session(?:\/messages\/([^/]+))?$/.exec(path)
    if (request.method === 'GET' && chatSession) {
      const conversationId = executionContext(chatSession[1], decodeURIComponent(chatSession[2]))
      const taskService = application().tasks, store = taskService.store
      if (!store?.query) fail('SESSION_UNAVAILABLE', 503)
      const options = {conversationId, executionActivity:true, readRouterTasks: () => store.query({kind:'task.transcript-titles',groupId:conversationId}), readRouter: () => store.query({kind: 'router.get', conversationId}), readRotations: () => store.query({kind: 'router.rotations', conversationId}), persistence: getSessionPersistence(), ...await sessionGuards(async()=>{if(executionContext(chatSession[1],decodeURIComponent(chatSession[2]))!==conversationId)fail('SESSION_PAGE_STALE',409)})}
      if (chatSession[3]) return sendSession(response, routerSessionMessageView, {...options, ...bodyOptions(url.searchParams), messageId: decodeURIComponent(chatSession[3])},requestStarted)
      return serveExecution(routerSessionView,{...options,readExecutionTiming:scope=>taskService.executionHistoryTiming?.(scope)},async()=>{
        const router=await options.readRouter()
        return {id:router?.sharedSessionId?undefined:router?.activeSessionId,key:JSON.stringify([router?.id,router?.sharedSessionId??router?.activeSessionId,router?.generation])}
      })
    }
    const chatSummary = /^\/api\/chat\/([^/]+)\/summary$/.exec(path)
    if (request.method === 'GET' && chatSummary) {
      if ([...url.searchParams.keys()].length) fail('PAGE_INVALID')
      const value=ledger.chatSummary(identifier(decodeURIComponent(chatSummary[1])))
      if (!value) fail('CHAT_NOT_FOUND', 404)
      return send(response, 200, value)
    }
    const chat = /^\/api\/chat\/([^/]+)$/.exec(path)
    if (request.method === 'GET' && chat) {
      const {chat: value, conversationId} = chatContext(decodeURIComponent(chat[1]))
      const store = application().tasks.store
      if (!store?.query) return send(response, 200, {...value, taskIds: null, taskSummaries: null, taskHistoryStatus: 'unavailable', taskHistoryReason: 'TASK_HISTORY_UNAVAILABLE'})
      const tasks = await store.query({kind: 'task.list', groupId: conversationId, archived: 'all'})
      const linked = [...new Map(tasks.filter(task => task.groupId === conversationId).map(task => [task.taskId, task])).values()]
      return send(response, 200, {...value, taskIds: linked.map(task => task.taskId), taskSummaries: linked.map(task => taskSummaryView(task, [credential.token])), taskHistoryStatus: 'ready'})
    }
    const requestMatch = /^\/api\/requests\/([^/]+)$/.exec(path)
    if (request.method === 'GET' && requestMatch) {
      const value = ledger.request(identifier(decodeURIComponent(requestMatch[1])))
      if (!value) fail('CHAT_REQUEST_NOT_FOUND', 404)
      return send(response, 200, value)
    }
    if (request.method === 'POST' && path === '/api/chat') {
      application()
      const body = await jsonBody(request, ['conversationId', 'requestId', 'text', 'attachments'], WEB_CHAT_BODY_BYTES)
      const requestId = identifier(body.requestId), previous = ledger.request(requestId)
      let conversationId = identifier(body.conversationId ?? previous?.conversationId ?? ledger.canonical())
      // Historical URLs remain normal entry points; new messages continue the one
      // current conversation. Exact old receipts retain their original scope.
      if (!previous || previous.conversationId !== conversationId) {
        const existing = ledger.hasChat(conversationId) ? ledger.chat(conversationId) : null
        if (existing) conversationId = existing.canonicalConversationId
      }
      if (typeof body.text !== 'string' || body.text.length > 32000 || !body.text.trim() && !(Array.isArray(body.attachments) && body.attachments.length)) fail('CHAT_TEXT_INVALID')
      const text=body.text.trim()?body.text:'[附件]'
      const envelope = {type: 'chat', channelId, senderId, senderName: operatorName, conversationId, messageId: requestId, text}
      const groupId = channels.identity(envelope).sessionId
      const identity={requestId, conversationId, groupId, text, senderId, channelId}
      const parsed=parseWebChatAttachments(body.attachments)
      const replay = reservation => send(response, reservation.status === 'unknown' ? 409 : reservation.status === 'rejected' ? 422 : 202, {...reservation, accepted: reservation.status === 'accepted'})
      const prior=previous&&ledger.duplicate({...identity,attachments:parsed})
      if(prior)return replay(prior)
      if(parsed.length&&ledger.canonical(conversationId)!==conversationId)fail('WEB_CHAT_SINGLETON',409)
      const attachments=parsed.length?await saveParsedWebChatAttachments(getAttachments(),parsed):[]
      if(attachments.length)envelope.resourceRefs=attachments
      const reservation = ledger.reserve({...identity,attachments})
      if (reservation.duplicate) return replay(reservation)
      try {
        // 浏览器断开没有取消已接纳业务的权限。
        const result = await channels.receive(envelope)
        if (result?.accepted === false) return send(response, 422, {...ledger.settle(requestId, 'rejected'), accepted: false, error: 'CHAT_ADMISSION_REJECTED'})
        if (result?.accepted !== true) return send(response, 409, {...ledger.settle(requestId, 'unknown'), accepted: false, error: 'CHAT_ADMISSION_UNCERTAIN'})
        return send(response, 202, {...ledger.settle(requestId, 'accepted'), accepted: true})
      } catch {
        return send(response, 409, {...ledger.settle(requestId, 'unknown'), accepted: false, error: 'CHAT_ADMISSION_UNCERTAIN'})
      }
    }
    fail('NOT_FOUND', 404)
  }
  const server = createServer((request, response) => {
    const pending = route(request, response).catch(error => {
      if (response.headersSent) {response.end(); return}
      const known = error.status || error.code === 'OBSERVER_PAGE_STALE'
      send(response, error.status ?? (error.code === 'OBSERVER_PAGE_STALE' ? 409 : 500), {error: known ? error.code : 'WEB_REQUEST_FAILED'})
    }).finally(() => inflight.delete(pending))
    inflight.add(pending)
  })
  server.requestTimeout = 30_000
  server.headersTimeout = 10_000
  server.keepAliveTimeout = 5_000
  server.maxConnections = 64
  const transport = ledger.transport(channelId, senderId, getAttachments)
  let unregisterTransport, unregisterPlugin, unsubscribeHistory, releaseHistoryIndex, historyBuild, historyDirty=false
  function warmRouterHistory(persistence){
    if(stopped)return
    historyDirty=true
    if(historyBuild)return
    historyBuild=(async()=>{
      while(historyDirty&&!stopped){
        historyDirty=false
        try{await prepareGlobalRouterHistory(persistence,await historySecrets())}
        catch{/* Only authenticated reads report unavailable/pending history. */}
      }
    })().finally(()=>{historyBuild=undefined})
  }
  const start = () => {
    if (stopped) fail('WEB_STOPPING', 503)
    return startPromise ??= (async () => {
      await new Promise((resolve, reject) => {server.once('error', reject); server.listen(port, network.host, () => {server.off('error', reject); resolve()})})
      if(stopped)return
      origin = network.publicOrigin ?? 'http://127.0.0.1:' + server.address().port
      const persistence=getSessionPersistence()
      if(persistence?.readRouterJournal&&persistence.retainRouterHistoryIndex){
        releaseHistoryIndex=persistence.retainRouterHistoryIndex()
        unsubscribeHistory=persistence.subscribeSessionView(GLOBAL_ROUTER_SESSION,kind=>{if(kind==='history')warmRouterHistory(persistence)})
        warmRouterHistory(persistence)
      }
      evolutionCache.start()
      return origin
    })()
  }
  try {
    unregisterTransport = channels.registerTransport(channelId, transport)
    unregisterPlugin = channels.registerPlugin(channelId, {get health() {return {healthy: !!origin && !stopped}}})
    if (listen) await start()
  } catch (error) {
    unsubscribeHistory?.();releaseHistoryIndex?.()
    await evolutionCache.close(); evolutionUsageCache?.close(); unregisterPlugin?.(); unregisterTransport?.(); ledger.close(); sessions.close(); throw error
  }
  return {
    get origin() {return origin}, credentialPath: credential.path, start,
    close() {
      return closePromise ??= (async () => {
        stopped = true
        try {
          unsubscribeHistory?.()
          executionEvents.close()
          await historyBuild
          await evolutionCache.close()
          evolutionUsageCache?.close()
          await startPromise?.catch(() => {})
          if (server.listening) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
          await Promise.allSettled([...inflight])
        } finally {releaseHistoryIndex?.();releaseHistoryIndex=undefined}
        unregisterPlugin?.(); unregisterTransport?.(); sessions.close(); ledger.close()
      })()
    },
  }
}

export async function apply(ctx, config) {
  if (config.enabled !== true) return
  let application, stopping
  const prepared = createWebConsole({channels: ctx.channels, paths: ctx.runtimePaths, config, getApplication: () => application, getAttachments: () => ctx.get('attachments'),
    getRedactionSecrets: async () => {
      const credentials = ctx.get('credentials')
      if (typeof credentials?.redactionValues !== 'function') throw new Error('Credentials unavailable')
      return [...await credentials.redactionValues(), ...launchEnvironmentOf(ctx).redactionValues()]
    },
    getAgents: () => ctx.get('agents'), getSchedule: () => ctx.get('schedule'), getSessionPersistence: () => ctx.sessionPersistence, getNativeModelRoutes: () => ctx.get('nativeModelRoutes'), getReflection: () => ctx.get('reflection'), getMemory: () => ctx.get('memory'), getChannelConfiguration: () => ctx.get('channelConfiguration'), getOperatorSettings: () => ctx.get('operatorSettings'), getFeedback: () => ctx.get('errorFeedback'), getDeploymentInventory:()=>ctx.get('deploymentInventory')?.read(), listen: false})
  const stop = () => stopping ??= prepared.then(web => web.close(), () => undefined)
  ctx.effect(() => stop, 'optional Web console shutdown')
  ctx.on('night/stopping', stop)
  // 恢复可能先于 night/ready 发送待交付通知，因此先注册耐久传输，仅 HTTP 入站等待应用就绪。
  const web = await prepared
  if (stopping) return
  ctx.on('night/ready', async ready => {
    application = ready
    await web.start()
    ctx.logger.info(`Web console: ${web.origin}; access credential: ${web.credentialPath}`)
  })
}
