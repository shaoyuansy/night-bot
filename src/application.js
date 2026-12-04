import {createRouterOperatorAuth,createRouterOperatorHttp} from './channels/router-operator.js'
import {createSettingsOperatorAuth} from './settings/auth.js'
import {createSettingsHttp} from './settings/http.js'
import {createSharedOperatorAuth,createSharedOperatorHttp} from './shared-resources/operator.js'
import {createEffectOperatorAuth} from './tasks/effect-operator-auth.js'
import {createServer} from 'node:http'
import {join} from 'node:path'
import {openResidentStore} from '../packages/dingtalk-core/store.js'
import {createStartupMetrics} from '../packages/dingtalk-core/startup-metrics.js'
import {openTaskResidentRuntime} from '../packages/dingtalk-core/task-resident-runtime.js'
import {openTaskSessionService} from '../packages/dingtalk-core/task-session-service.js'
import {handleRequest,applyResidentCorsHeaders,residentErrorStatus} from '../packages/dingtalk-core/http.js'
/** Channel-neutral composition. Attributed Topic/HTTP domain code is reused;
 * this entry does not construct a vendor client, probe CLI login or start DWS. */
export const inject=['runtimePaths','storage','storageDomain','credentials','agents','agentDefaultModel','agentPresets','permissionPresets','officialAgentFactory','nativePiProvider','sessionCatalog','piAuthority','sessionPersistence','workspaceRegistry','tools','nativeModelRoutes','systemPrompt','attachments','channels','schedule','jobs','subprocess']
export async function apply(ctx,config){
  const paths=ctx.get('runtimePaths'),resident=config.resident??{},taskConfig={...config.model,...resident.taskSessions,globalRouter:true,workspaceDir:paths.workspaces,dbPath:join(paths.state,'tasks.sqlite')}
  for(const field of ['instanceId','ownerActorId','webActorId'])if(typeof taskConfig[field]!=='string'||!taskConfig[field].trim())throw Error('TASK_SESSION_CONFIGURATION_REQUIRED:'+field)
  if(!Number.isFinite(Date.parse(taskConfig.ingressEpoch)))throw Error('TASK_SESSION_INGRESS_EPOCH_INVALID')
  const observeStartup=sample=>ctx.logger?.info?.('NIGHT_STARTUP_PHASE '+JSON.stringify(sample))
  const startup=createStartupMetrics(observeStartup)
  const store=await startup.measure('application.resident-store',()=>openResidentStore(ctx.storageDomain)),runtime=await openTaskResidentRuntime(ctx,store,paths.workspaces,{agentPreset:'night-bot',agentWorkspaceDir:paths.workspaces,taskSessionModel:taskConfig,maxConcurrentTasks:resident.maxConcurrentTasks??undefined})
  runtime.setGroupMessageReader((...args)=>ctx.get('channels').readResource('readMessage',...args));runtime.setGroupResourceReader(async(...args)=>{const value=await ctx.get('channels').readResource('readResource',...args);if(!value?.image)return value;return {...value,imageRefs:await ctx.attachments.saveImages([value.image])}})
  let tasks,server,timer,closing
  const close=()=>closing??=(async()=>{
    clearInterval(timer)
    const errors=[]
    const attempt=async action=>{try{await action();return true}catch(error){errors.push(error);return false}}
    await attempt(()=>ctx.parallel('night/stopping'))
    // 先拒绝新连接，再取消在途模型轮；不能等待续办 HTTP 返回后才中断它。
    const serverClosed=server?.listening?new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve())):Promise.resolve()
    void serverClosed.catch(()=>{})
    const tasksClosed=await attempt(()=>tasks?.close())
    await attempt(()=>serverClosed)
    // tasks 仍可能依赖原来源/通知/归档 store；close 拒绝不构成其可拆证明。
    if(tasksClosed)await attempt(()=>runtime.close?.())
    if(errors.length)throw new AggregateError(errors,'Application shutdown failed; ownership retained')
  })()
  ctx.effect(()=>close,'application shutdown')
  const unsupported=()=>{throw Object.assign(Error('CHANNEL_TRANSPORT_UNAVAILABLE'),{code:'CHANNEL_TRANSPORT_UNAVAILABLE'})}
  const operatorNotifications=ctx.get('channels').operatorNotifications
  tasks=await startup.measure('application.task-service',()=>openTaskSessionService({ctx,config:taskConfig,legacy:runtime,residentStore:store,startupObserver:observeStartup,
    readMessage:(...args)=>ctx.get('channels').readResource('readMessage',...args),
    readResource:(...args)=>ctx.get('channels').readResource('readResource',...args),
    readMentioned:(...args)=>ctx.get('channels').readResource('readMentioned',...args),
    notifications:operatorNotifications??{canDisclose:()=>false,send:unsupported,readback:unsupported}}))
  const routerAuth=await createRouterOperatorAuth(paths),routerHttp=createRouterOperatorHttp({auth:routerAuth,getTasks:()=>tasks})
  const effectOperatorAuth=await createEffectOperatorAuth(paths)
  const settingsAuth=await createSettingsOperatorAuth(paths),settingsHttp=createSettingsHttp({auth:settingsAuth,getSettings:()=>ctx.get('operatorSettings'),getChannels:()=>ctx.get('channelConfiguration')})
  const sharedAuth=await createSharedOperatorAuth(paths),sharedHttp=createSharedOperatorHttp({auth:sharedAuth,uploadDirectory:paths.temp,execute:(args,options)=>tasks.sharedOperator(args,options)})
  const bindings={listExecutionTrace:'listExecutionTrace',inspectTaskEffect:'inspectTaskEffect',reconcileTaskEffect:'reconcileTaskEffect',listAlertPage:'listAlertPage',listAlerts:'listAlerts',listActivities:'listActivities',listTaskTimings:'listTaskTimings',listPerformance:'listPerformance',getActivityAuditStatus:'getActivityAuditStatus',ingest:'ingest',isOwnNotification:'isOwnNotification',listObserverGroups:'listObserverGroups',observerGroupPage:'observerGroupPage',listTaskView:'boardTasks',hasPendingTopicFacts:'hasPendingTopicFacts',messageProcessingSources:'messageProcessingSources',messageProcessingRequests:'messageProcessingRequests',getTaskSessionDetail:'taskDetail',getTaskSessionIdentity:'taskIdentity',getTaskSessionExecutions:'taskExecutions',getTaskSessionDecisions:'taskDecisions',createTask:'createTask',appendTaskContext:'appendTaskContext',reopenTask:'reopenTask',getTaskDialogue:'taskDialogue',sendTaskDialogue:'sendTaskDialogue',cancelTask:'cancelTask',archiveTask:'archiveTask',listAuthorizationRequests:'listAuthorizationRequests',respondTaskHumanRequest:'respondHumanRequest',reconcileWebTaskTopics:'reconcileWebTaskTopics',respondTaskPrivateHumanReply:'respondPrivateHumanReply',retryDecisionFailedMessage:'retryMessageProcessing',updateMessageRoutingHold:'updateMessageRoutingHold',retryNotification:'retryNotification'}
  for(const [target,source]of Object.entries(bindings))runtime[target]=tasks[source]
  runtime.isTaskSessionMode=()=>true;runtime.getTopicTasksPage=options=>tasks.boardTasks({...options,archived:'all'})
  const oldIssues=runtime.listRecoveryIssues.bind(runtime);runtime.listRecoveryIssues=()=>[...oldIssues(),...tasks.listAlerts().filter(alert=>alert.type!=='task').map(alert=>({kind:'task',...alert,error:alert.detail}))]
  const application={runtime,tasks,store,config,close};ctx.provide('application',application)
  server=createServer((request,response)=>(async()=>{if(await routerHttp(request,response)||await settingsHttp(request,response)||await sharedHttp(request,response))return;await handleRequest(request,response,runtime,{transport:'channels',outboundAuthorized:ctx.get('channels').transports.size>0,modelMode:'real',effectOperatorAuth})})().catch(error=>{applyResidentCorsHeaders(request,response);if(!response.headersSent)response.writeHead(residentErrorStatus(error),{'content-type':'application/json; charset=utf-8'});response.end(JSON.stringify({error:error.code??error.message}))}))
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(resident.port??18998,resident.host??'127.0.0.1',resolve)})
  await startup.measure('application.initial-recovery',()=>tasks.recover({waitForRouter:false,restoreIdleRouters:true}))
  if(closing)return
  timer=setInterval(()=>void tasks.recover({waitForRouter:false}).catch(error=>ctx.logger.warn(error.code??'TASK_RECOVERY_FAILED')),taskConfig.recoveryIntervalMs??5000);timer.unref()
  await ctx.parallel('night/ready',application)
}
