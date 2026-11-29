import assert from 'node:assert/strict'
import test from 'node:test'
import {createServer} from 'node:http'
import {createHash} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import {Readable} from 'node:stream'
import {pipeline} from 'node:stream/promises'
import {parse} from 'yaml'
import {residentRouterHost,channelMessage,requestEnvelope,requestText} from '../../../../test/fixtures/resident-router-host.js'
import {GLOBAL_ROUTER_SESSION} from '../../../../src/channels/router-identity.js'
import {classifyPiFailure} from '../../../../src/pi-provider-events.js'

const [configPath,mode,selected]=process.argv.slice(2)
assert.ok(configPath&&['--check','--run'].includes(mode)&&[undefined,'survey','delivery','dependency-recheck','dependency-still-waiting'].includes(selected),'需要配置路径及 --check 或 --run，可选场景名')
const modelId='cortex-cowork',profiles=[]
function findProfile(value){
  if(!value||typeof value!=='object')return
  if(typeof value.apiKey==='string'&&value.models?.some?.(model=>(model?.id??model)===modelId))profiles.push(value)
  for(const child of Object.values(value))findProfile(child)
}
try{findProfile(parse(await readFile(configPath,'utf8')))}catch{throw Error('COWORK_CONFIG_UNREADABLE')}
assert.equal(profiles.length,1,'需要唯一的已授权模型配置')
const [profile]=profiles,model=profile.models.find(row=>(row?.id??row)===modelId)
assert.ok(['anthropic','anthropic-messages'].includes(profile.api)&&URL.canParse(profile.baseURL)&&profile.apiKey.trim(),'COWORK_CONFIG_INVALID')
// Pi uses the SDK beta Messages route, including its /v1 prefix and query.
const endpoint=new URL(profile.baseURL.replace(/\/$/,'')+'/v1/messages?beta=true')
assert.ok(endpoint.protocol==='https:'&&!endpoint.username&&!endpoint.password,'COWORK_ENDPOINT_INVALID')
if(mode==='--check')console.log(JSON.stringify({model:modelId,network:false,writes:false}))

const cases=[{
  id:'survey',target:'QS-COST',members:3,terminal:'completed',
  text:`合成档案调查：三位独立会话分别担任 QS-COST 成本摘录、QS-RULE 条款摘录、QS-REPORT 汇总。成本员查材料甲：青岬 71 枚、灰礁 46 枚；条款员查材料乙：青岬只可周三，灰礁须提前两天报名。把材料分别交给负责查证的人。汇总人开工时直接请成本员采用双录核对（分别按原顺序和反序相加），请条款员回传两条原始限制。两位查证人把核对所得发给汇总人并结束各自分工；汇总人须收到双方的实际回执才汇总，自己能算出数字也不能替代独立核对。如果成本员中断，恢复原会话并让它处理汇总人的核对请求；不新增成员，也不要取消未做完的核对。请在标题保留各自代号，只在核对完成后发一条最终回复，不访问外部资料，不发进度消息。`,
  expected:[/117/u,/周三/u,/提前两天|提前 2 天/u],
},{
  id:'delivery',target:'BR-VENUE',members:5,terminal:'cancelled',
  text:`制作一次合成展览的交付清单，先只启动三个执行会话，标题保留代号：BR-VENUE 核主场地（主方案：瓷塔厅，限 26 人）；BR-REG 核对报名（有效名单共 32 人，且有两件需冷藏的展品）；BR-REPORT 收集并核对各人反馈，只汇报一份清单。主场地会话中断且无法继续时，不再重试它；让汇总人按原事项向 Router 补请场地替代核对员（备选星灯厅，限 38 人）。收到报名材料后，只有发现需要冷藏才补请冷链核对员（箱签 COLD-48，交接 09:40）。把备选资料在补配时交给对应成员；每个核对员把各自依据发回汇总人。最终交代主方案被替代、32 人是否容纳、冷链箱签和交接时间。不使用外部工具，不真的预约、通知或运送。`,
  expected:[/星灯/u,/38/u,/32/u,/COLD-48/u,/09:40/u],
  id:'dependency-recheck',recheck:true,
},{id:'dependency-still-waiting',recheck:true,requireCertificate:true}]

for(const scenario of cases.filter(row=>mode==='--run'&&(selected?row.id===selected:!row.recheck)))test(scenario.id,{timeout:480000},async t=>{
  let h,failed,forwards=0
  const faults=[],upstreamStatus=new Set()
  const server=createServer(async(req,res)=>{
    const abort=new AbortController()
    res.on('close',()=>abort.abort())
    try{
      const chunks=[];for await(const chunk of req)chunks.push(chunk)
      const bytes=Buffer.concat(chunks),body=JSON.parse(bytes)
      if(req.method!=='POST'||req.url!=='/v1/messages?beta=true'||body.model!==modelId){res.writeHead(400);res.end();return}
      const work=body.messages.flatMap(row=>typeof row.content==='string'?[row.content]:row.content.filter(part=>part.type==='text').map(part=>part.text))
        .flatMap(text=>{try{const data=JSON.parse(text);return data.task?.work?[data.task]:[]}catch{return []}}).at(-1)
      if(work&&!scenario.recheck){
        const task=await h.query('task.get',{taskId:work.taskId})
        if(!failed&&task?.title?.includes(scenario.target)&&!task.metadata.work.reportsFinal)failed=task
        if(failed?.taskId===work.taskId&&(!faults.length||scenario.terminal==='cancelled')){
          faults.push({taskId:work.taskId,sessionId:work.sessionId,leaseEpoch:work.leaseEpoch})
          res.writeHead(400,{'content-type':'application/json'})
          res.end(JSON.stringify({type:'error',error:{type:'invalid_request_error',message:'Synthetic Work provider interruption'}}));return
        }
      }
      forwards++
      const headers={'content-type':'application/json','anthropic-version':req.headers['anthropic-version']??'2023-06-01','x-api-key':profile.apiKey}
      if(req.headers['anthropic-beta'])headers['anthropic-beta']=req.headers['anthropic-beta']
      const upstream=await fetch(endpoint,{method:'POST',headers,body:bytes,redirect:'error',signal:abort.signal})
      upstreamStatus.add(upstream.status)
      res.writeHead(upstream.status,{'content-type':upstream.headers.get('content-type')??'application/octet-stream'})
      if(upstream.body)await pipeline(Readable.fromWeb(upstream.body),res);else res.end()
    }catch{
      if(!res.headersSent)res.writeHead(502,{'content-type':'application/json'})
      if(!res.destroyed)res.end(JSON.stringify({type:'error',error:{type:'api_error',message:'Model verification relay failed'}}))
    }
  })
  await new Promise((resolve,reject)=>server.listen(0,'127.0.0.1',resolve).once('error',reject))
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections()}))
  const provider='verification-relay',key='NIGHT_VERIFY_RELAY_KEY',route={provider,model:modelId}
  const main='hall-certificate',alternate='alternate-capacity',summaryTask='venue-summary'
  const mainEvidence='主厅材料缺少签章容量单，不能核实容量。',alternateEvidence='星灯厅上限 38，12 加 20 共 32 人，剩余 6 个名额。'
  const condition=scenario.requireCertificate?'必须核实主厅容量，须有主厅签章容量单。':'已核查主厅材料并报告是否可采用；缺材料要如实说明。'
  const historical=new Set()
  const legacyTurn=body=>{
    const input=requestEnvelope(body,'Router 请求：'),last=body.messages.at(-1)?.role==='tool'?body.messages.findLast(row=>row.role==='assistant')?.tool_calls?.at(-1)?.function?.name:undefined
    const tool=(name,args)=>({tool:name,args})
    if(input){
      const source=input.events.find(event=>event.source)?.source
      if(source&&!last)return tool('resident_task_plan',{operationId:'venue-plan',sourceId:source.sourceId,messageVersion:source.version,
        tasks:[main,alternate,summaryTask].map((taskId,i)=>({taskId,title:taskId,objective:'核查合成场地材料',requirements:[],workRole:['investigation','verification','general'][i],reportsFinal:i===2,
          handoff:['核查主厅是否有必需的签章容量单。','核算星灯厅 38 名额是否容纳 12 加 20 人。','汇总两份核验，用原证据回答主厅是否可用、星灯厅容量、报名人数和余量。'][i]})),
        dependencies:[{taskId:summaryTask,prerequisiteTaskId:main,condition},{taskId:summaryTask,prerequisiteTaskId:alternate,condition:'已用给定人数核算星灯厅是否可容纳及余量。'}]})
      const event=input.events.find(row=>row.kind==='task.completed'&&!historical.has(row.id))
      if(event){
        const edge=last==='resident_task_query'&&JSON.parse(body.messages.at(-1).content)?.dependencies?.find(row=>row.taskId===summaryTask&&row.prerequisiteTaskId===event.taskId)
        if(!edge)return tool('resident_task_query',{taskId:event.taskId,detail:'full'})
        historical.add(event.id)
        return tool('resident_dependency_evaluate',{operationId:'legacy-wait:'+edge.id,dependencyId:edge.id,completionEventId:event.taskEventId,
          prerequisiteRequirementRevision:edge.prerequisiteRequirementRevision,requirementRevision:edge.requirementRevision,controlRevision:edge.controlRevision,
          arrangementRevision:edge.arrangementRevision,decision:'wait',evidence:['先等尚未启动的汇总会话接纳同行反馈。']})
      }
      return last==='resident_router_settle'?{text:'已结清'}:tool('resident_router_settle',{operationId:'settle:'+input.events.map(row=>row.id).join(','),eventIds:input.events.map(row=>row.id)})
    }
    const task=requestText(body).flatMap(text=>{try{const data=JSON.parse(text);return data.task?.taskId?[data.task]:[]}catch{return []}}).at(-1)
    if(task?.taskId===alternate&&last!=='task_peer_send')return tool('task_peer_send',{taskId:summaryTask,messageId:'capacity-result',text:alternateEvidence})
    assert.ok([main,alternate].includes(task?.taskId))
    const summary=task.taskId===main?mainEvidence:alternateEvidence
    return tool('task_result',{decision:{action:task.taskId===main?'blocked':'complete',summary,evidence:[summary],limitations:task.taskId===main?['缺少必需单据']:[]}})
  }
  h=await residentRouterHost(t,scenario.recheck?legacyTurn:()=>undefined,{config:{globalRouter:true,maxConcurrentTasks:3},
    transportCapabilities:{quotedReplies:['chat-room'],standaloneMarkdown:true},hostOptions:{
    hostConfig:config=>({...scenario.recheck?{}:{model:route},providers:{...config.providers,[provider]:{
      api:'anthropic-messages',baseURL:`http://127.0.0.1:${server.address().port}`,apiKeyEnv:key,
      models:[{id:modelId,input:['text'],contextWindow:model.contextWindow??200000,maxTokens:model.maxTokens??16000}]
    }}}),inheritedEnvironment:{[key]:'loopback-only'}
  }})
  const get=(kind,args)=>h.query(kind,args),result=row=>row.result.value??JSON.parse(row.result.content?.[0]?.text??'null')
  async function routerStops(){
    const native=await h.host.ctx.get('sessionPersistence').readNative(GLOBAL_ROUTER_SESSION,{requireComplete:true})
    return native?.entries.filter(row=>row.type==='message'&&row.message?.role==='assistant').slice(-3).map(({message})=>({
      stop:message.stopReason,types:message.content.map(part=>part.type),failure:message.stopReason==='error'?classifyPiFailure(message).code:undefined,
    }))
  }
  const msg=channelMessage(scenario.id,{conversationId:'team-'+scenario.id,text:scenario.recheck?
    `合成展览场地核查。必须有签章容量单才能采用主厅，本轮没有提供。${condition}星灯厅限 38 人，已登记 12 加 20 人。请分别核查，只回复一条最终结论，说明主厅能否采用，并列明星灯厅的容量、报名总数与剩余名额。不要查外部资料。`:scenario.text})
  const conversationId=h.host.ctx.channels.identity(msg).sessionId
  const then=performance.now(),deadline=AbortSignal.timeout(430000)
  await h.receive(msg)
  if(scenario.recheck){
    await h.service.whenIdle()
    const original=await get('task.get',{taskId:summaryTask})
    assert.equal(original.leaseEpoch,0)
    assert.deepEqual((await get('router.evaluations',{taskId:summaryTask})).map(row=>row.decision),['wait','wait'])
    assert.equal(h.sent.length,0);assert.equal(forwards,0)
    h.config.model=route
    await h.restart(undefined,route)
    const scope={conversationId,taskId:summaryTask,sourceId:original.sourceRefs[0],messageVersion:1}
    const {digest,count}=await h.service.recheckRouterDependencies(scope)
    assert.equal(count,2)
    const {eventIds}=await h.service.recheckRouterDependencies({...scope,digest})
    await h.service.whenIdle()
    const reviews=await get('router.batch-events',{conversationId,eventIds})
    assert.deepEqual(reviews.map(row=>row.state),['consumed','consumed'],JSON.stringify({forwards,upstreamStatus:[...upstreamStatus],routerStops:await routerStops(),
      reviews:reviews.map(row=>[row.dependencyRecheck.prerequisiteTaskId,!!(row.sharedHold||row.deliveryHold),row.evaluations?.length??0]),
      tools:h.results.slice(-12).map(row=>[row.name,row.result.isError?row.result.content?.[0]?.text:undefined]),alerts:h.service.listAlerts().map(row=>row.detail)}))
    const summary=await get('task.get',{taskId:summaryTask})
    const edges=await get('router.dependencies',{taskId:summaryTask}),wake=await get('wake.list',{taskId:summaryTask})
    assert.equal(edges.find(row=>row.prerequisiteTaskId===alternate).state,'satisfied')
    assert.equal(summary.sessionId,original.sessionId)
    assert.ok(forwards>0&&upstreamStatus.has(200))
    if(scenario.requireCertificate){
      assert.equal(edges.find(row=>row.prerequisiteTaskId===main).state,'pending')
      assert.equal(summary.leaseEpoch,0);assert.equal(h.sent.length,0)
      assert.equal(wake.find(row=>row.kind==='task.peer.message')?.state,'pending')
      await assert.rejects(h.service.recheckRouterDependencies(scope),{code:'ROUTER_DEPENDENCY_RECHECK_EMPTY'})
    }else{
      assert.equal(edges.find(row=>row.prerequisiteTaskId===main).state,'satisfied')
      assert.equal(summary.leaseEpoch,1);assert.equal(summary.status,'completed');assert.equal(summary.drained,true)
      assert.equal(wake.find(row=>row.kind==='task.peer.message')?.state,'acked')
      const notices=await get('notification.list',{groupId:conversationId,state:'delivered'})
      assert.equal(notices.length,1,JSON.stringify({tools:h.results.slice(-15).map(row=>[row.name,row.result.isError?row.result.content?.[0]?.text:undefined]),alerts:h.service.listAlerts().map(row=>row.detail)}))
      assert.equal(notices[0].payload.completionBinding.commandId,summary.completion.commandId)
      assert.equal(h.sent.length,1);assert.equal(h.sent[0].replyToMessageId,msg.messageId)
      for(const expected of [/主厅/u,/签章|盖章/u,/(?:不能|不可|不宜|不应|不得|不建议|未能|无法|不予|不要).{0,4}(?:采用|使用|选用|安排)|排除主厅/u,/星灯厅/u,/38/u,/32/u,/(?:余|剩).{0,8}6|6.{0,8}(?:余|剩)/u])assert.match(h.sent[0].text,expected)
    }
    await h.restart(undefined,route);await h.service.whenIdle()
    assert.equal(h.sent.length,scenario.requireCertificate?0:1)
    console.log(JSON.stringify({case:scenario.id,forwards,upstreamStatus:[...upstreamStatus],settled:eventIds.length,
      edges:edges.map(row=>row.state),summaryLease:summary.leaseEpoch,finalDeliveries:h.sent.length,elapsedMs:Math.round(performance.now()-then)}))
    return
  }
  let team,notice,inbox,previous
  for(;;){
    team=await get('task.list',{groupId:conversationId,archived:'all'})
    inbox=await get('router.inbox',{conversationId})
    const final=team.find(row=>row.metadata?.work?.reportsFinal)
    notice=final?.completion&&(await get('notification.list',{groupId:conversationId,state:'delivered'}))
      .find(row=>row.payload?.completionBinding?.commandId===final.completion.commandId)
    if(notice&&team.every(task=>task.drained)&&inbox.length===0)break
    const progress={case:scenario.id,upstream:[...upstreamStatus],faults:faults.length,members:team.map(row=>[row.title,row.status,row.control,row.technicalFailure?.code]),
      events:inbox.map(row=>[row.kind,!!row.sharedHold]),sent:h.sent.length}
    const fingerprint=JSON.stringify(progress)
    if(fingerprint!==previous){previous=fingerprint;console.log(fingerprint)}
    if(deadline.aborted||(!team.length&&inbox.some(row=>row.kind==='source.message'&&row.sharedHold))||[...upstreamStatus].some(status=>[401,403,404].includes(status))&&!upstreamStatus.has(200)){
      await h.service.whenIdle()
      assert.fail(JSON.stringify({case:scenario.id,forwards,upstreamStatus:[...upstreamStatus],faults:faults.length,routerStops:await routerStops(),
        team:team.map(row=>({title:row.title,status:row.status,control:row.control,technicalFailure:row.technicalFailure?.code,decision:row.lastDecision?.action,limit:row.lastDecision?.limitations})),
        inbox:inbox.map(row=>[row.kind,row.taskId,!!row.sharedHold]),sent:h.sent.map(row=>row.text),tools:h.results.slice(-35).map(row=>[row.name,row.result.isError?row.result.content?.[0]?.text:undefined])}))
    }
    await new Promise(resolve=>setTimeout(resolve,250))
  }
  assert.ok(forwards>0&&faults.length&&h.requests.length===0)
  assert.equal(team.length,scenario.members)
  assert.equal(new Set(team.map(row=>row.sessionId)).size,scenario.members)
  assert.equal(new Set(team.map(row=>row.metadata.work.id)).size,1)
  assert.equal(new Set(team.map(row=>row.metadata.work.sourceId)).size,1)
  const target=team.find(row=>row.taskId===failed.taskId)
  assert.equal(target.sessionId,failed.sessionId)
  assert.equal(target.requirementRevision,failed.requirementRevision)
  const reporter=team.find(row=>row.metadata.work.reportsFinal)
  const accepted=(await get('wake.list',{taskId:reporter.taskId})).filter(row=>row.kind==='task.peer.message'&&row.state==='acked')
  assert.equal(target.status,scenario.terminal,JSON.stringify({actual:target.status,cancellation:target.cancellationReason,lastDecision:target.lastDecision?.action,
    review:notice.payload.teamReview?.decision,received:accepted.map(row=>[row.payload.senderTaskId,row.payload.text]),text:notice.payload.text}))
  assert.ok(target.controlRevision>failed.controlRevision)
  const receipt=await get('router.action',{conversationId,operationId:target.inspection.resolvedOperationId})
  assert.equal(receipt.result.task.sessionId,failed.sessionId)
  assert.equal(receipt.result.task.inspection.pending,false)
  const {events}=await get('task.events',{limit:100})
  const old=events.find(row=>row.taskId===target.taskId&&row.inspectionKey===target.inspection.key&&row.kind==='task.inspection')
  assert.ok(old,'需有真实失败巡检事件')
  assert.equal(old.reason,'execution-failed')
  assert.equal(old.expected.leaseEpoch,faults.at(-1).leaseEpoch)
  const inboxId='router-event:'+createHash('sha256').update(JSON.stringify([conversationId,old.id])).digest('hex')
  const [settled]=await get('router.batch-events',{conversationId,eventIds:[inboxId]})
  assert.equal(settled.state,'consumed')
  assert.deepEqual(settled.inspectionDisposition,{kind:'resolved-by-task-action',operationId:receipt.operationId,inspectionKey:target.inspection.key})
  for(const member of team.filter(row=>row.taskId!==reporter.taskId&&row.taskId!==failed.taskId))
    assert.ok(accepted.some(row=>row.payload.senderTaskId===member.taskId),'汇报人须实际接纳每位有效成员的反馈')
  if(scenario.id==='survey'){
    assert.ok(accepted.some(row=>row.payload.senderTaskId===target.taskId))
    assert.ok((await get('wake.list',{taskId:target.taskId})).some(row=>row.kind==='task.peer.message'&&row.payload.senderTaskId===reporter.taskId&&row.state==='acked'))
  }else {
    const plans=h.results.filter(row=>row.name==='resident_task_plan'&&!row.result.isError).map(row=>result(row)?.result).filter(value=>value?.tasks)
    assert.equal(plans[0].tasks.length,3)
    assert.equal(plans.filter(row=>row.peerWake).flatMap(row=>row.tasks).length,2)
    assert.ok(notice.payload.teamReview,'失败成员被替换后仍须保留结单审阅')
  }
  assert.equal(notice.payload.sourceId,reporter.metadata.work.sourceId)
  assert.equal(notice.payload.sourceVersion,1)
  const requests=h.sent.filter(row=>row.conversationId===msg.conversationId&&row.deliveryKey===notice.id)
  assert.equal(requests.length,1)
  assert.equal(h.sent.length,1)
  assert.equal(requests[0].replyToMessageId,msg.messageId)
  for(const expected of scenario.expected)assert.match(requests[0].text,expected)
  await h.service.whenIdle()
  await h.restart()
  await h.service.whenIdle()
  assert.equal(h.sent.filter(row=>row.deliveryKey===notice.id).length,1)
  assert.equal((await get('router.batch-events',{conversationId,eventIds:[inboxId]}))[0].state,'consumed')
  console.log(JSON.stringify({case:scenario.id,elapsedMs:Math.round(performance.now()-then),members:team.length,faults:faults.length,
    resumedOriginal:scenario.terminal==='completed',peerAcks:accepted.length,teamReview:notice.payload.teamReview?.decision??null,inspection:'consumed',finalDeliveries:1,restartDuplicates:0}))
})
