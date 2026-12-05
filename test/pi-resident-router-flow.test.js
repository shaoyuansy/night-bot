import test from 'node:test'
import {DatabaseSync} from 'node:sqlite'
import assert from 'node:assert/strict'
import {createServer,request} from 'node:http'
import {readFile,writeFile} from 'node:fs/promises'
import {piJournalFilename,decodePiJournal} from '../src/runtime/pi-journal.js'
import {join} from 'node:path'
import {spawn} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {createRouterOperatorAuth,createRouterOperatorHttp} from '../src/channels/router-operator.js'
import {hash} from '../src/memory/format.js'
import {conversationSource} from '../src/channels/message-safety.js'
import {nativeTestTimeout} from './fixtures/native-lifecycle.js'
import {initializeMemoryTaskWorkspace} from './fixtures/memory-host.js'
import {inspectionVersion} from '../src/tasks/inspection.js'
import {restoreLegacyHumanWait} from './fixtures/legacy-human-wait.js'
import {residentRouterHost,channelMessage,requestEnvelope,requestText,requestTools,eventually} from './fixtures/resident-router-host.js'

const triage=body=>requestEnvelope(body,'一级分诊请求：')
const router=body=>requestEnvelope(body,'Router 请求：')
function memoryToolResult(body){
  const content=body.messages.at(-1).content
  try{return JSON.parse(content)}catch{throw Error('Expected structured memory result, received: '+content)}
}
function memoryDraft(source,context={scenario:'面向原提出者的后续答复。',boundaries:['当前明确要求优先，不推广给其他人。']}){
  return {summary:source.text,why:'原提出者明确给出的长期要求。',howToApply:context.boundaries.join(' '),
    appliesTo:{kind:'actor',description:context.scenario},
    evidence:[{id:'E1',source:'message',sourceId:source.sourceId,messageVersion:source.version,quote:source.text},
      ...context.background?[{id:'E2',source:context.background.source,sourceId:source.sourceId,messageVersion:source.version,quote:context.background.quote}]:[]]}
}
function handoff(body) {
  const input=requestEnvelope(body,'Router 交接请求：')
  if(!input||requestTools(body).length)return
  return {text:JSON.stringify({currentIntent:'Retain necessary original source references and consult the current task ledger',
    unresolvedQuestions:[],referents:[],assumptions:[],evidenceRefs:input.requiredSourceIds.map(sourceId=>({sourceId})),cutoff:input.cutoff})}
}
function submit(input,select) {
  return {tool:'channel_triage_submit',args:{dispositions:input.messages.map(message=>({sourceId:message.sourceId,
    messageVersion:message.version??message.messageVersion,...select(message),reason:'Use the directly available original context'}))}}
}
function settle(body,input) {
  if(body.messages.at(-1)?.role==='tool'&&body.messages.findLast(message=>message.role==='assistant')?.tool_calls?.at(-1)?.function?.name==='resident_router_settle')return {text:'The necessary business disposition is committed.'}
  return {tool:'resident_router_settle',args:{eventIds:input.events.map(event=>event.id),operationId:'settle:'+input.events.map(event=>event.id).join(',')}}
}

test('explicit channel preference is accepted memory before acknowledgement and survives cold cross-conversation recall',{timeout:nativeTestTimeout(180000)},async t=>{
  const preference='以后没说要提供文档，就不用附报告文档',background='随附部署报告，包含验证证据、部署前版本、回滚路径和验证边界。'
  const context={background:{source:'quote',quote:background},scenario:'面向原提出者的工作结果汇报，原例为部署验证后的额外报告。',boundaries:['未明确要求时不额外附报告；明确要求的文档及成果文件照常交付。','不禁止其他附件，也不限制内部验收证据或必要代码文档；当前明确要求优先。']}
  const entered=Promise.withResolvers(),release=Promise.withResolvers();t.after(()=>release.resolve())
  const steps=new Map(),recalls=[];let writes=0,historyRebound=false,recallSession
  const h=await residentRouterHost(t,async body=>{
    const summary=handoff(body);if(summary)return summary
    if(requestTools(body).includes('channel_triage_submit'))return submit(triage(body),()=>({needsHandling:true}))
    if(requestTools(body).includes('resident_router_settle')){
      const input=router(body),source=input.events.find(event=>event.source)?.source
      if(!source)return settle(body,input)
      const step=steps.get(source.messageId)??0;steps.set(source.messageId,step+1)
      if(step===0&&source.text===preference){writes++;return {tool:'resident_memory_remember',args:{sourceId:source.sourceId,messageVersion:source.version,topic:'preferences',key:'report-documents',sourceQuote:preference,memory:memoryDraft(source,context)}}}
      if(step===0){
        assert.ok(requestTools(body).includes('memory_search'),'Router exposes its scoped memory reader')
        if(source.messageId==='bob-same-router'){
          assert.equal((await h.query('router.get',{conversationId:input.conversationId})).activeSessionId,recallSession,'queued second author runs before generation handoff')
          const prior=body.messages.filter(row=>row.role==='tool').flatMap(row=>{try{return JSON.parse(row.content).entries??[]}catch{return []}}).filter(row=>row.key==='report-documents')
          assert.ok(prior.length,'previous recall remains in this Router history')
          assert.ok(prior.every(row=>row.applicability.status==='reference-only'),'old tool results are rebound without a memory revision change');historyRebound=true
        }
        if(source.messageId==='explicit-document-request'){
          assert.match(JSON.stringify(body),/这次明确要求提供报告文档/)
          assert.match(JSON.stringify(body),/Current explicit deliverable requirements override prior preferences/)
        }
        return {tool:'memory_search',args:{query:'工作结果汇报',topic:'preferences',mode:'fulltext',includeSources:true}}
      }
      if(step===1){
        const result=memoryToolResult(body)
        if(source.text===preference){assert.equal(result.ok,true);assert.equal(result.persisted,true);assert.match(result.entry.text,/Summary:/);assert.equal(result.entry.context.summary,preference)}
        else {
          const recalled=result.entries.find(entry=>entry.key==='report-documents')
          assert.ok(recalled,'scenario search returns the original preference with context')
          assert.deepEqual(recalled.context,entry.context)
          assert.equal(recalled.applicability.status,source.messageId==='bob-same-router'?'reference-only':'matching-subject')
          assert.deepEqual(recalled.applicability.sourceMessageIds,source.messageId==='bob-same-router'?[]:[source.sourceId])
          recalls.push({messageId:source.messageId,status:recalled.applicability.status})
          if(source.messageId==='recall-after-cold-reopen'){entered.resolve();await release.promise}
        }
        return {tool:'resident_router_reply',args:{operationId:'memory-ack:'+source.messageId,sourceId:source.sourceId,messageVersion:source.version,text:source.text===preference?'已保存这个长期偏好。':'已读回长期偏好：未要求文档时不附报告文档。'}}
      }
      if(step===2)return {tool:'resident_router_settle',args:{eventIds:input.events.map(event=>event.id),operationId:'memory-settle:'+source.messageId}}
      return {text:'Preference handling is committed.'}
    }
    return {text:'No other work'}
  })
  const message=channelMessage('durable-report-preference',{text:preference,quotedMessage:{messageId:'deployment-summary',senderId:'assistant',text:'验证完成。'+background+'不相关的额外背景。'}})
  await h.receive(message);await h.service.whenIdle()
  const original=(await h.query('source.list')).find(source=>source.messageId===message.messageId)
  const scope={kind:'bot',id:hash('bot:shared')}
  const saved=await h.host.ctx.memory.store.read(scope,{topic:'preferences',key:'report-documents',includeSources:true}),entry=saved.entries[0]
  assert.notEqual(entry.text,preference);assert.equal(entry.context.summary,preference);assert.equal(entry.source.messageId,original.sourceId)
  assert.equal(entry.context.subject.actor,hash(original.actorId));assert.equal(entry.context.evidence[1].quote,background)
  assert.equal(entry.context.evidence[1].messageId,'deployment-summary');assert.equal(entry.context.evidence[1].quoteSha256,hash(background))
  assert.equal(entry.context.version,3);assert.equal(entry.context.howToApply,context.boundaries.join(' '))
  assert.doesNotMatch(JSON.stringify(entry.context),/不相关的额外背景/)
  assert.equal(entry.source.actor,hash(original.actorId));assert.equal(entry.source.quoteSha256,hash(preference))
  assert.equal(entry.provenance.messageId,message.messageId);assert.equal(entry.provenance.conversationId,message.conversationId)
  assert.equal((await h.host.ctx.memory.store.read({kind:'bot',id:hash('bot:shared')},{candidates:true})).entries.length,0)
  assert.equal((await h.query('task.list')).length,0)
  assert.equal((await h.query('router.inbox',{conversationId:h.host.ctx.channels.identity(message).sessionId})).length,0)
  const active=await h.query('router.get',{conversationId:h.host.ctx.channels.identity(message).sessionId})
  await assert.rejects(h.host.ctx.memory.scope(h.host.ctx.agents.get(active.activeSessionId),{},true),{code:'MEMORY_SCOPE_FORBIDDEN'},'ordinary group Router write grant remains closed')
  const priorRequests=h.requests.length,priorSends=h.sent.length
  await h.restart();await h.receive(message);await h.service.whenIdle()
  assert.equal(h.requests.length,priorRequests,'cold replay never re-infers or rewrites a consumed source')
  assert.equal(h.sent.length,priorSends,'acknowledgement is not resent')
  assert.equal((await h.host.ctx.memory.store.read(scope,{topic:'preferences',key:'report-documents'})).entries[0].revision,1)
  await h.receive(channelMessage('recall-after-cold-reopen',{conversationId:'different-room',text:'查一下之前的交付偏好。'}));await entered.promise
  const recallConversation=h.host.ctx.channels.identity(channelMessage('id',{conversationId:'different-room'})).sessionId
  recallSession=(await h.query('router.get',{conversationId:recallConversation})).activeSessionId
  await h.receive(channelMessage('bob-same-router',{conversationId:'different-room',senderId:'bob',text:'也查一下我适用的交付偏好。'}))
  await eventually(async()=> (await h.query('router.inbox',{conversationId:recallConversation})).length===2,'second author durably queued during first recall')
  release.resolve();await h.service.whenIdle()
  await h.receive(channelMessage('explicit-document-request',{conversationId:'different-room',text:'这次明确要求提供报告文档，请先说明交付安排。'}));await h.service.whenIdle()
  assert.equal(writes,1);assert.equal(h.sent.length,4);assert.equal(historyRebound,true)
  assert.deepEqual(recalls.map(row=>row.status),['matching-subject','reference-only','matching-subject'])
  assert.ok(h.results.some(result=>result.name==='memory_search'&&result.result.value?.entries?.some(row=>row.key==='report-documents')))
  assert.equal((await h.query('task.list')).length,0)
  t.diagnostic(JSON.stringify({case:'channel-preference-memory',accepted:true,candidate:false,memoryRevision:saved.revision,entryRevision:entry.revision,quoteSha256:entry.source.quoteSha256,diskHashVerified:true,originalActorAndMessageBound:true,groupRouterWriteGrantUnchanged:true,writeBeforeAcknowledgement:true,coldRestart:true,crossConversationRecall:true,contextVerified:true,scenarioSearch:true,subjectApplicability:recalls.map(row=>row.status),historicalResultRebound:historyRebound,currentDocumentRequestPreserved:true,replayWrites:0,realVendorMessages:0}))
})

test('channel memory follows Router decisions while preserving current source and literal evidence boundaries',{timeout:nativeTestTimeout(150000)},async t=>{
  const cases=[
    {id:'valid-source',text:'以后请优先用简短回答。',ok:true},
    {id:'addressed-repository-request',text:'小小鹏，你要记住最好每个代码仓库维护一个固定的目录，每次分析排查某个代码仓库时，拉取最新的代码就行，这样不用每次都重新拉取整个代码仓库',ok:true},
    {id:'authorized-repository-request',text:'我授权你将以下习惯保存为长期记忆：每个代码仓库维护一个固定目录；每次分析排查时复用该目录并更新代码，避免重复克隆，保留已有本地改动。',ok:true},
    {id:'background-before-request',text:'小助手，代码仓库、生产只读数据库、线上 K3S 其他 Pod 日志、Redis 和 OSS 的访问都已经可达了，请你记住访问方式或沉淀skill，在后续你的日常工作中，这些内容你会经常用到。对了漏了一个 playwright 无头浏览网页，这个也会很常用',ok:true},
    {id:'router-selected-fact',text:'仓库检索使用已有固定目录，并保留本地改动。',ok:true},
    {id:'durable-fact-with-temporary-word',text:'今天的复盘确认了长期约定：全部渠道共享Bot学习库。',ok:true},
    {id:'historical-source',text:'查一下当前状态。',borrow:true,code:'MEMORY_CURRENT_SOURCE_REQUIRED'},
    {id:'foreign-source',text:'请看另一会话的进度。',borrow:true,room:'foreign-room',code:'ROUTER_SOURCE_FORBIDDEN'},
    {id:'stale-version',text:'以后请直接说明结论。',version:2,code:'ROUTER_SOURCE_FORBIDDEN'},
    {id:'quoted-source',text:'这是他人说过的话。',quote:'以后请不要附报告。',code:'MEMORY_SOURCE_QUOTE_REQUIRED'},
    {id:'shortened-condition',text:'以后没要求文档时，不用附报告。',short:'不用附报告。',code:'MEMORY_SOURCE_QUOTE_REQUIRED'},
    {id:'context-required',text:'以后请默认先说结论。',shortEvidence:true,code:'MEMORY_SOURCE_QUOTE_REQUIRED'},
    {id:'foreign-evidence',text:'请记住这个项目背景。',room:'evidence-foreign-room',evidenceBorrow:true,code:'ROUTER_SOURCE_FORBIDDEN'},
    {id:'old-evidence-version',text:'保存当前消息的背景。',evidenceVersion:2,code:'ROUTER_SOURCE_FORBIDDEN'},
    {id:'missing-evidence-source',text:'请保留这个背景。',evidenceMissing:true,code:'ROUTER_SOURCE_FORBIDDEN'},
    {id:'missing-why',text:'后续使用该编辑器看板。',missingWhy:true},
    {id:'duplicate-evidence-id',text:'这个信息需要保留。',duplicateEvidence:true,code:'MEMORY_EVIDENCE_INVALID'},
    {id:'speculation-refused',text:'这是一条直接原消息。',speculation:true},
    {id:'context-forged-quote',text:'以后请直接用文字汇报。',context:{background:{source:'quote',quote:'伪造的背景片段'},scenario:'工作汇报',boundaries:['当前明确要求优先']},code:'MEMORY_CONTEXT_SOURCE_REQUIRED'},
    {id:'context-secret',text:'以后请优先用中文汇报。',context:{scenario:'password: never-store-in-context',boundaries:['当前要求优先']},code:'MEMORY_SECRET_REFUSED'},
    {id:'secret-preference',text:'以后请使用密码：never-store-this-value',code:'MEMORY_SECRET_REFUSED'},
  ],steps=new Map(),outcomes=new Map();let borrowed,h
  h=await residentRouterHost(t,body=>{
    const summary=handoff(body);if(summary)return summary
    if(requestTools(body).includes('channel_triage_submit'))return submit(triage(body),()=>({needsHandling:true}))
    if(requestTools(body).includes('resident_router_settle')){
      const input=router(body),source=input.events.find(event=>event.source)?.source
      if(!source)return settle(body,input)
      const item=cases.find(row=>row.id===source.messageId),step=steps.get(item.id)??0;steps.set(item.id,step+1)
      if(step===0){if(item.ok)borrowed=source;const text=item.short??item.quote??item.text
        const memory=memoryDraft(source,item.context);if(item.shortEvidence)memory.evidence[0].quote=source.text.slice(1)
        if(item.evidenceBorrow)memory.evidence.push({id:'E2',source:'message',sourceId:borrowed.sourceId,messageVersion:borrowed.version,quote:borrowed.text})
        if(item.evidenceVersion)memory.evidence[0].messageVersion=item.evidenceVersion
        if(item.evidenceMissing)memory.evidence[0].sourceId='missing-source'
        if(item.missingWhy)delete memory.why
        if(item.duplicateEvidence)memory.evidence.push({...memory.evidence[0]})
        if(item.speculation)memory.hypothesis='未经证实的推测'
        return {tool:'resident_memory_remember',args:{sourceId:item.borrow?borrowed.sourceId:source.sourceId,messageVersion:item.version??(item.borrow?borrowed.version:source.version),topic:'preferences',key:item.id,sourceQuote:text,memory}}}
      if(step===1){outcomes.set(item.id,item.missingWhy||item.speculation?body.messages.at(-1).content:memoryToolResult(body));return {tool:'resident_router_settle',args:{eventIds:input.events.map(event=>event.id),operationId:'reject-settle:'+item.id}}}
      return {text:'The memory outcome was inspected.'}
    }
    return {text:'No other work'}
  })
  for(const item of cases){await h.receive(channelMessage(item.id,{text:item.text,...item.room?{conversationId:item.room}:{},...item.quote?{quotedMessage:{messageId:'quoted-prior',senderId:'bob',text:item.quote}}:{}}));await h.service.whenIdle()}
  for(const item of cases){const result=outcomes.get(item.id);assert.ok(result,item.id)
    if(item.ok){assert.equal(result.persisted,true,item.id);continue}
    if(item.missingWhy||item.speculation){assert.equal(typeof result,'string');assert.match(result,/invalid arguments/);assert.match(result,item.missingWhy?/memory.why/:/hypothesis/);continue}
    assert.equal(result.ok,false,item.id);assert.equal(result.code,item.code,item.id)
  }
  const saved=await h.host.ctx.memory.store.read({kind:'bot',id:hash('bot:shared')},{topic:'preferences'})
  const originals=await h.query('source.list')
  assert.deepEqual(saved.entries.map(row=>row.key).sort(),cases.filter(item=>item.ok).map(item=>item.id).sort())
  for(const item of cases.filter(item=>item.ok)){
    const entry=saved.entries.find(row=>row.key===item.id),original=originals.find(source=>source.messageId===item.id)
    assert.equal(entry.context.summary,item.text);assert.equal(entry.source.messageId,original.sourceId)
    assert.equal(entry.source.actor,hash(original.actorId));assert.equal(entry.source.quoteSha256,hash(item.text))
  }
  assert.equal(h.sent.length,0);assert.equal((await h.query('task.list')).length,0)
  t.diagnostic(JSON.stringify({case:'channel-memory-authority',checks:cases.length,routerDecidesWithoutPhraseGate:true,currentSourceAndFullQuoteRequired:true,secretRefused:true}))
})

test('read-only Router reports actual memory and Skill refusals without persisting either',{timeout:nativeTestTimeout(40000)},async t=>{
  let h,step=0,outcome,skillOutcome
  h=await residentRouterHost(t,async body=>{
    const summary=handoff(body);if(summary)return summary
    if(requestTools(body).includes('channel_triage_submit'))return submit(triage(body),()=>({needsHandling:true}))
    if(requestTools(body).includes('resident_router_settle')){
      const input=router(body),source=input.events[0]?.source
      if(!source)return settle(body,input)
      if(step++===0){const row=await h.query('router.get',{conversationId:input.conversationId});const actor=h.host.ctx.agents.get(row.activeSessionId);await actor.ctx.get('permissionPresets').set(actor,'read-only')
        return {tool:'resident_memory_remember',args:{sourceId:source.sourceId,messageVersion:source.version,topic:'preferences',key:'read-only-preference',memory:memoryDraft(source),sourceQuote:source.text}}}
      if(step===2){outcome=memoryToolResult(body);assert.equal(outcome.ok,false);assert.equal(outcome.code,'MEMORY_READ_ONLY')
        return {tool:'resident_skill_mutate',args:{operationId:'readonly-skill',sourceId:source.sourceId,messageVersion:source.version,sourceQuote:source.text,action:'upsert',key:'readonly-skill',steps:['先读证据'],reason:'复用方法',applicability:'日常检索'}}}
      if(step===3){skillOutcome=memoryToolResult(body);assert.equal(skillOutcome.code,'MEMORY_READ_ONLY')
        return {tool:'resident_router_reply',args:{operationId:'readonly-memory-failure',sourceId:source.sourceId,messageVersion:source.version,text:'当前只读权限下没有保存这个长期偏好或Skill。'}}}
      if(step===4)return {tool:'resident_router_settle',args:{eventIds:input.events.map(event=>event.id),operationId:'readonly-settle'}}
      return {text:'No memory was saved.'}
    }
    return {text:'No other work'}
  })
  await h.receive(channelMessage('readonly-memory',{text:'以后请不要附报告文档。'}));await h.service.whenIdle()
  assert.equal(outcome.code,'MEMORY_READ_ONLY');assert.equal(skillOutcome.code,'MEMORY_READ_ONLY')
  assert.deepEqual((await h.host.ctx.reflection.readSkills({kind:'bot',id:hash('bot:shared')})).entries,[])
  assert.equal((await h.host.ctx.memory.store.read({kind:'bot',id:hash('bot:shared')},{topic:'preferences'})).entries.length,0)
  assert.equal(h.sent.length,1);assert.match(h.sent[0].text,/没有保存/)
})

test('durable receipt echoes tolerate later DWS flags without replacing existing message facts',{timeout:nativeTestTimeout(40000)},async t=>{
  const {readFile}=await import('node:fs/promises'),{join}=await import('node:path'),{hash}=await import('../src/memory/format.js'),{apply:applyDws,validateConfig:validateDws}=await import('../src/channels/plugins/dingtalk-dws.js')
  const answered=new Set(),sent=[],readbacks=[],revisionReads=[],at=new Date().toISOString(),flag=(args,key)=>args[args.indexOf(key)+1]
  const h=await residentRouterHost(t,body=>{
    const summary=handoff(body);if(summary)return summary
    const input=router(body)
    if(input&&requestTools(body).includes('resident_router_settle')){
      const source=input.events.find(event=>event.source?.messageId==='receipt-original')?.source
      if(source&&!answered.has(source.sourceId)){answered.add(source.sourceId);return {tool:'resident_router_reply',args:{operationId:'bounded-receipt-reply',sourceId:source.sourceId,messageVersion:source.version,text:'Bounded synthetic reply'}}}
      return settle(body,input)
    }
    return {text:'No additional business work'}
  })
  const runner={async run(args){
    let value
    if(args[0]==='profile')value={success:true,profiles:[{profile:'synthetic-corp:synthetic-user',corpId:'synthetic-corp',userId:'synthetic-user',userName:'Synthetic Self',isOrgCurrent:true}]}
    else if(args.includes('get-self'))value={result:[{orgEmployeeModel:{corpId:'synthetic-corp',userId:'synthetic-user',orgUserName:'Synthetic Self'}}]}
    else if(args.includes('+search-user'))value={ok:true,outcome:'success',data:{count:1,users:[{userId:'synthetic-user',openDingTalkId:'same-account'}]}}
    else if(args.includes('conversation-info'))value={success:true,result:{conversationInfo:{openConversationId:flag(args,'--group'),singleChat:false},friendlyHint:'',retryable:false}}
    else if(args.includes('+messages-send')||args[1]==='message'&&args[2]==='reply'){
      const message={messageId:'synthetic-visible-'+(sent.length+1),conversationId:flag(args,'--group'),text:flag(args,args.includes('--content')?'--content':'--markdown'),senderOpenDingTalkId:'same-account',openTaskId:'synthetic-send-'+(sent.length+1)}
      sent.push(message);value={sendReceipt:{openTaskId:message.openTaskId}}
    }else if(args.includes('+messages-query-send-status')){
      const message=sent.find(row=>row.openTaskId===flag(args,'--open-task-id'));value={result:{sendStatus:'SUCCESS',openConversationId:message.conversationId,openMessageId:message.messageId}}
    }else if(args.includes('+messages-mget')){
      const id=flag(args,'--msg-ids');let message=sent.find(row=>row.messageId===id)
      if(message)readbacks.push(message)
      else if(id===original.messageId){revisionReads.push(id);message={messageId:id,conversationId:original.conversationId,senderOpenDingTalkId:original.senderId,text:original.text,createTime:at}}
      value={complete:true,hasMore:false,failedCount:0,failures:[],foundCount:message?1:0,notFoundMessageIds:message?[]:[id],messages:message?[message]:[]}
    }else throw Error('Unexpected synthetic DWS command: '+args.slice(0,3).join(' '))
    return {exitCode:0,stdout:JSON.stringify(value),stderr:''}
  },spawn(){throw Error('No listener in the local receipt regression')}}
  async function mount(channelId='dingtalk-dws',groupId='shared-room'){
    const ctx=h.host.ctx,config={...validateDws({dingtalk_profile:'synthetic-corp:synthetic-user',dingtalk_conversation_type:'chat-room',dingtalk_group_id:groupId,dingtalk_listen:false,dingtalk_writes_authorized:true}),enabled:true,channelId}
    await ctx.plugin({inject:['channels','runtimePaths'],apply:child=>applyDws(child,config,{runner,environment:{USERPROFILE:h.root,HOME:h.root,DWS_CONFIG_DIR:h.root,DWS_KEYCHAIN_DIR:h.root}})})
    await ctx.parallel('night/ready',{config:{resident:{taskSessions:{ingressEpoch:'2026-01-01T00:00:00Z'}}},runtime:{},tasks:h.service})
    const plugin=ctx.channels.plugins.get(channelId);assert.equal(plugin.health.state,'ready',JSON.stringify(plugin.health));return plugin
  }
  let plugin=await mount()
  const receive=(input,target=plugin)=>target.acceptHistoryMessage({groupId:input.conversationId,messageId:input.messageId,senderOpenDingTalkId:input.senderId,text:input.text,occurredAt:at,...input.platformFlags?.messageAiSendFlag?{messageAiSendFlag:input.platformFlags.messageAiSendFlag}:{}})
  const original=channelMessage('receipt-original',{channelId:'dingtalk-dws'}),channels=h.host.ctx.channels,identity=channels.identity(original)
  await receive(original);await h.service.whenIdle()
  const notices=await h.query('notification.list'),notice=notices.find(row=>row.state==='delivered')
  assert.ok(notice);assert.equal(sent.length,1);assert.equal(readbacks.length,1)
  const echo=channelMessage(notice.receipt.messageId,{channelId:'dingtalk-dws',senderId:'same-account',text:sent[0].text})
  // 复现原部署在精确回声过滤前已持久登记的事实，必须保留七字段摘要。
  await channels.registerConversation(echo)
  const file=join(h.host.ctx.runtimePaths.state,'channels','contexts.json'),saved=JSON.parse(await readFile(file,'utf8'))
  for(const input of [original,echo])assert.equal(saved[identity.sessionId].messageFacts[input.messageId].payloadHash,hash(JSON.stringify([channels.identity(input).principal,input.text,[],null,null,[],{}])))
  const beforeFacts=structuredClone(saved[identity.sessionId].messageFacts),requests=h.requests.length,sends=sent.length
  await h.restart();plugin=await mount()
  await receive(original)
  assert.equal((await receive({...echo,platformFlags:{messageAiSendFlag:'DWS',automated:true}})).reason,'own-notification')
  await h.service.whenIdle()
  assert.equal(h.requests.length,requests);assert.equal(sent.length,sends)
  assert.equal((await h.query('source.list')).length,1);assert.equal((await h.query('task.list')).length,0)
  assert.deepEqual(JSON.parse(await readFile(file,'utf8'))[identity.sessionId].messageFacts,beforeFacts,'cold replay and receipt echo preserve existing facts')
  const beforeSources=await h.query('source.list')
  const enriched=await receive({...original,platformFlags:{messageAiSendFlag:'DWS',automated:true}})
  assert.equal(enriched.accepted,false);assert.equal(enriched.duplicate,true);assert.equal(enriched.reason,'retained-source')
  await h.service.whenIdle()
  assert.equal(h.requests.length,requests);assert.equal(sent.length,sends)
  assert.deepEqual(await h.query('source.list'),beforeSources)
  assert.deepEqual(JSON.parse(await readFile(file,'utf8'))[identity.sessionId].messageFacts,beforeFacts,'proven historical flag enrichment never replaces frozen facts')
  for(const platformFlags of [undefined,{messageAiSendFlag:'DWS',automated:true}]){
    await receive({...original,text:'Changed actual content',...platformFlags?{platformFlags}:{}})
    await assert.rejects(receive({...original,senderId:'foreign-actor',...platformFlags?{platformFlags}:{}}),{code:'CHANNEL_MESSAGE_ID_CONFLICT'})
  }
  assert.deepEqual(revisionReads,[original.messageId,original.messageId],'迟到差异必须精确回读当前版本')
  await h.service.whenIdle()
  assert.deepEqual(await h.query('source.list'),beforeSources)
  assert.deepEqual(JSON.parse(await readFile(file,'utf8'))[identity.sessionId].messageFacts,beforeFacts)
  assert.equal(h.requests.length,requests);assert.equal(sent.length,sends)
  await assert.rejects(h.host.ctx.channels.registerConversation({...original,platformFlags:{messageAiSendFlag:'DWS',automated:true,unproven:true}}),{code:'CHANNEL_MESSAGE_ID_CONFLICT'},'core fingerprint stays strict; only the plugin may consume a proven routed duplicate')
  const fresh={...echo,messageId:'fresh-same-account',platformFlags:{messageAiSendFlag:'DWS',automated:true}}
  assert.notEqual((await receive(fresh)).reason,'own-notification')
  const otherRoom=await mount('other-room-dws','other-room')
  assert.equal(h.service.isOwnNotification({groupId:h.host.ctx.channels.identity({...echo,conversationId:'other-room'}).sessionId,messageId:echo.messageId}),false)
  assert.notEqual((await receive({...echo,conversationId:'other-room'},otherRoom)).reason,'own-notification')
  const other=await mount('other-dws')
  assert.notEqual((await receive(echo,other)).reason,'own-notification')
  await h.service.whenIdle()
  assert.equal((await h.query('source.list')).length,4,'only exact conversation/message receipts are echoes; account, flags and text alone are insufficient')
  assert.equal(sent.length,sends);assert.equal((await h.query('task.list')).length,0)
  t.diagnostic(JSON.stringify({case:'existing-fact-dws-echo',coldFactsUnchanged:true,preciseEchoIgnored:true,provenFlagEnrichmentConsumed:true,lateDifferenceReadback:true,foreignActorRejected:true,coreFingerprintStrict:true,crossChannelAndConversationKept:true,receiptlessSameAccountKept:true,realDwsExecuted:false}))
})


test('messages after idle and cold restart continue the same Router generation exactly once',{timeout:nativeTestTimeout(40000)},async t=>{
  const observed=[]
  const h=await residentRouterHost(t,body=>{
    assert.equal(requestEnvelope(body,'Router 交接请求：'),undefined)
    if(requestTools(body).includes('channel_triage_submit'))return submit(triage(body),()=>({needsHandling:true}))
    if(requestTools(body).includes('resident_router_settle')){const input=router(body);observed.push(input);const answer=settle(body,input);if(answer.args)answer.args.noTaskDispositions=input.events.filter(event=>event.source&&event.triageReply).map(event=>({eventId:event.id,outcome:'handled-inline',sourceQuote:event.source.text,reason:'Synthetic dialogue is handled inline, no requested business work.'}));return answer}
    return {text:'No other work'}
  })
  const first=channelMessage('before-idle'),late=channelMessage('after-idle'),id=h.host.ctx.channels.identity(first).sessionId
  await h.receive(first);await h.service.whenIdle()
  const before=await h.query('router.get',{conversationId:id})
  await h.restart();await h.receive(late);await h.service.whenIdle()
  const current=await h.query('router.get',{conversationId:id})
  assert.equal(current.activeSessionId,before.activeSessionId);assert.equal(current.generation,1);assert.equal(current.cursor,2)
  assert.deepEqual(await h.query('router.rotations',{conversationId:id}),[])
  const native=await h.host.ctx.sessionPersistence.readNative(current.activeSessionId,{requireComplete:true})
  const inputs=native.entries.filter(entry=>entry.type==='custom_message'&&entry.customType==='night.business-input')
  assert.equal(inputs.length,2);assert.ok(!native.entries.some(entry=>entry.customType==='night.router-handoff'))
  assert.equal((await h.query('router.inbox',{conversationId:id})).length,0)
})

for(const failureStage of ['router.candidate.commit','router.publish'])test('cold recovery completes the uniquely committed next generation after '+failureStage+' fails',{timeout:nativeTestTimeout(40000)},async t=>{
  let injected=false,crashArmed=true;const business=[]
  const h=await residentRouterHost(t,body=>{
    const summary=handoff(body);if(summary)return summary
    if(requestTools(body).includes('channel_triage_submit'))return submit(triage(body),()=>({needsHandling:true}))
    if(requestTools(body).includes('resident_router_settle')){const input=router(body);business.push(input);return settle(body,input)}
    return {text:'No other work'}
  },{wrapStore:store=>({...store,command:async command=>{
    if(crashArmed&&command.kind===failureStage){injected=true;throw Object.assign(Error('Injected crash window'),{code:'TEST_CRASH_WINDOW'})}
    return store.command(command)
  }})})
  const input=channelMessage('crash-window'),id=h.host.ctx.channels.identity(input).sessionId
  await h.receive(input);await h.service.whenIdle()
  // Seed the persisted state an older deployment could leave. New code never
  // starts this handoff, but must recover it without replaying a model turn.
  const old=await h.query('router.get',{conversationId:id}),nativeOld=await h.host.ctx.sessionPersistence.readNative(old.activeSessionId,{requireComplete:true})
  const args={conversationId:id,generation:old.generation,handoffId:'legacy-handoff'}
  const begun=await h.store.command({id:'legacy-begin',kind:'router.handoff.begin',args})
  await h.store.command({id:'legacy-ready',kind:'router.handoff.ready',args:{...args,handoff:{currentIntent:'Prior deployment summary',unresolvedQuestions:[],referents:[],assumptions:[],evidenceRefs:begun.result.rotation.requiredSourceIds.map(sourceId=>({sourceId})),cutoff:old.cursor},commitProof:{sessionId:old.activeSessionId,commitId:nativeOld.entries.findLast(entry=>entry.customType==='night.commit').id}}})
  await assert.rejects(h.service.recover(),{code:'TEST_CRASH_WINDOW'})
  assert.equal(injected,true)
  await h.service.whenIdle().catch(error=>assert.match(error.message,/TEST_CRASH_WINDOW|Injected crash/))
  const before=await h.query('router.get',{conversationId:id})
  assert.equal(before.generation,1);assert.equal(before.phase,'handoff');assert.equal(before.cursor,1)
  const rotation=(await h.query('router.rotations',{conversationId:id}))[0]
  assert.equal(rotation.state,failureStage==='router.publish'?'candidate-committed':'summarized')
  const requestCount=h.requests.length
  await h.close().catch(error=>assert.match(error.message,/Router shutdown failed|TEST_CRASH_WINDOW/))
  crashArmed=false;await h.restart();await h.service.whenIdle()
  const after=await h.query('router.get',{conversationId:id})
  assert.equal(after.generation,2);assert.equal(after.phase,'active');assert.equal(after.cursor,1)
  assert.equal(h.requests.length,requestCount,'recovery publishes the committed seed, not a replayed model/business turn')
  const native=await h.host.ctx.sessionPersistence.readNative(after.activeSessionId,{requireComplete:true})
  assert.ok(native.entries.some(entry=>entry.customType==='night.router-handoff'))
  assert.ok(native.entries.some(entry=>entry.customType==='night.commit'))
  assert.equal((await h.query('router.rotations',{conversationId:id}))[0].state,'published')
})

test('successive idle cycles retain original Pi history without any handoff or empty model turns',{timeout:nativeTestTimeout(60000)},async t=>{
  const initialTurns=[],summaries=[]
  const h=await residentRouterHost(t,body=>{
    const summary=handoff(body);if(summary){summaries.push(body);return summary}
    if(requestTools(body).includes('channel_triage_submit'))return submit(triage(body),()=>({needsHandling:true}))
    if(requestTools(body).includes('resident_router_settle')){
      const input=router(body)
      if(body.messages.at(-1)?.role!=='tool')initialTurns.push(body)
      return settle(body,input)
    }
    return {text:'No other work'}
  })
  for(let round=0;round<4;round++){
    await h.receive(channelMessage('cycle-'+round,{text:'PAYLOAD_ROUND_'+round+':'+String(round).repeat(3000)}))
    await h.service.whenIdle()
  }
  assert.equal(initialTurns.length,4);assert.equal(summaries.length,0)
  for(let round=1;round<initialTurns.length;round++){
    const context=JSON.stringify(initialTurns[round].messages)
    for(let old=0;old<round;old++)assert.ok(context.includes('PAYLOAD_ROUND_'+old+':'),'same Pi session retains recent original inputs')
  }
  const current=await h.query('router.get',{conversationId:h.host.ctx.channels.identity(channelMessage('cycle-0')).sessionId})
  assert.equal(current.generation,1);assert.equal(current.cursor,4);assert.equal(current.lastHandoffCursor,0)
  const count=h.requests.length;await h.service.whenIdle();assert.equal(h.requests.length,count,'seed creation and settled summary cannot recursively trigger another handoff')
})


test('legacy prepared replyRequest and cold unknown retain original payload bytes while neutral retries stay idempotent',{timeout:nativeTestTimeout(60000)},async t=>{
  const steps=new Map();let h,original,frozen,notificationId
  h=await residentRouterHost(t,async body=>{
    const summary=handoff(body);if(summary)return summary
    if(requestTools(body).includes('channel_triage_submit'))return submit(triage(body),()=>({needsHandling:true}))
    if(!requestTools(body).includes('resident_router_reply'))return {text:'No additional work'}
    const input=router(body),key=input.events.map(event=>event.id).join(','),step=steps.get(key)??0;steps.set(key,step+1)
    if(!original){
      original=input.events.find(event=>event.source)?.source
      assert.ok(original)
      notificationId='router-operation:'+hash(JSON.stringify([original.conversationId,'legacy-frozen-reply']))
      const request={kind:'router-reply',sourceId:original.sourceId,sourceVersion:original.version,text:'Frozen legacy response',atOpenDingTalkIds:[original.actorId],artifactFiles:[]}
      await h.store.command({id:'fixture-old-producer',kind:'notification.prepare',args:{notificationId,taskId:null,requirementRevision:1,kind:'router-reply',payload:{text:request.text,conversationId:original.conversationId,sourceId:original.sourceId,sourceVersion:original.version,sourceRef:{messageId:original.messageId,messageVersion:original.version,actorId:original.actorId},atOpenDingTalkIds:[original.actorId],replyKind:'substantive',taskIds:[],topicRefs:[],replyRequest:request}}})
      frozen=await h.query('notification.get',{notificationId})
    }
    const args={operationId:'legacy-frozen-reply',sourceId:original.sourceId,messageVersion:original.version,text:'Frozen legacy response',recipientActorIds:[original.actorId]}
    if(step===0)return {tool:'resident_router_reply',args}
    if(step===1)return {tool:'resident_router_reply',args:{...args,text:'Changed frozen content'}}
    if(step===2)return {tool:'resident_router_reply',args:{...args,recipientActorIds:[]}}
    if(step===3)return {tool:'resident_router_settle',args:{eventIds:input.events.map(event=>event.id),operationId:'legacy-settle:'+key}}
    return {text:'Original frozen notification reused without preparing another send'}
  },{readback:async()=>{throw Error('Synthetic unknown readback remains unavailable')}})
  h.host.ctx.channels.transports.get('resident-fixture').canSend=()=>false
  const input=channelMessage('legacy-original',{text:'Preserve this existing bounded response'})
  await h.receive(input);await h.service.whenIdle()
  assert.match(frozen.payloadDigest,/^[a-f0-9]{64}$/);assert.equal(frozen.state,'prepared');assert.deepEqual(await h.query('notification.get',{notificationId}),frozen);assert.equal(h.sent.length,0)
  assert.ok(Object.hasOwn(frozen.payload,'atOpenDingTalkIds'));assert.ok(Object.hasOwn(frozen.payload.replyRequest,'atOpenDingTalkIds'));assert.equal(Object.hasOwn(frozen.payload,'recipientActorIds'),false)
  const preparedResult=h.results.find(row=>row.name==='resident_router_reply'&&!row.result.isError)
  assert.ok(preparedResult);assert.deepEqual(preparedResult.result.value.notification.payload.recipientActorIds,[original.actorId])
  await h.store.command({id:'fixture-old-send-start',kind:'notification.start',args:{notificationId}})
  await h.restart()
  const cold=await h.query('notification.get',{notificationId})
  assert.equal(cold.sendAttemptCount,1);assert.equal(cold.state,'unknown');assert.deepEqual(cold.payload,frozen.payload);assert.equal(cold.payloadDigest,frozen.payloadDigest);assert.equal(h.sent.length,0)
  await h.receive(channelMessage('legacy-neutral-retry',{text:'Review the existing frozen response without changing its audience or content'}));await h.service.whenIdle()
  const current=await h.query('notification.get',{notificationId})
  assert.equal(current.state,'unknown');assert.deepEqual(current.payload,frozen.payload);assert.equal(current.payloadDigest,frozen.payloadDigest);assert.equal(current.sendAttemptCount,cold.sendAttemptCount);assert.equal(h.sent.length,0)
  const replays=h.results.filter(row=>row.name==='resident_router_reply'&&!row.result.isError),conflicts=h.results.filter(row=>row.name==='resident_router_reply'&&row.result.isError)
  assert.equal(replays.length,2);assert.equal(conflicts.length,4);assert.ok(conflicts.every(row=>JSON.stringify(row.result).includes('DYNAMIC_COMMAND_ID_CONFLICT')))
  assert.equal((await h.query('notification.list')).length,1)
  t.diagnostic(JSON.stringify({case:'legacy-reply-request-neutral-retry',preparedReused:true,coldState:current.state,originalPayloadAndDigestPreserved:true,semanticParameterConflicts:conflicts.length,additionalSends:h.sent.length,realVendorExecuted:false}))
})


for(const format of ['legacy','neutral','compact','conclusion'])test(`cold Router resumes an exact ${format} pending packet before a later event without changing its body or replaying either batch`,{timeout:nativeTestTimeout(60000)},async t=>{
  const batches=[];let injected=false,legacyPacket
  const h=await residentRouterHost(t,body=>{
    const summary=handoff(body);if(summary)return summary
    if(requestTools(body).includes('channel_triage_submit'))return submit(triage(body),()=>({needsHandling:true,...format==='conclusion'?{handoff:{assignment:'explicit',summary:'本批明确只读交办，先匹配已有事项。'}}:{}}))
    if(requestTools(body).includes('resident_router_settle')){
      const input=router(body)
      if(body.messages.at(-1)?.role!=='tool')batches.push(structuredClone(input))
      return settle(body,input)
    }
    return {text:'No other work'}
  })
  const registry=h.host.ctx.agents,create=registry.create
  registry.create=async function(options){
    const handle=await create.call(this,options)
    if(options.meta?.runtimeOwner==='conversation-router'&&!injected){
      const enqueue=handle.enqueue.bind(handle)
      handle.enqueue=async packet=>{
        if(injected)throw Object.assign(Error('TEST_ROUTER_ENQUEUE_INTERRUPTED'),{code:'TEST_ROUTER_ENQUEUE_INTERRUPTED'})
        if(!injected){
          const input=JSON.parse(packet.content[0].text.slice('Router 请求：'.length))
          if(!['compact','conclusion'].includes(format)){
            input.events=(await h.query('router.inbox',{conversationId:input.conversationId})).filter(event=>packet.source.eventIds.includes(event.id))
            if(format==='neutral')input.events=input.events.map(event=>({...event,source:conversationSource(event.source)}))
            delete packet.source.modelViewVersion;delete packet.source.ledgerIdentity
          }
          // 模拟旧Host编码，在正式enqueue提交后、SDK接纳前中断；不改journal或SQLite。
          packet.content[0].text='Router 请求：'+JSON.stringify(input)
          delete packet.source.traceSources;delete packet.source.traceTaskEvents
          legacyPacket=structuredClone(packet)
          await enqueue(packet);injected=true
          throw Object.assign(Error('TEST_ROUTER_ENQUEUE_INTERRUPTED'),{code:'TEST_ROUTER_ENQUEUE_INTERRUPTED'})
        }
        return enqueue(packet)
      }
    }
    return handle
  }
  t.after(()=>{registry.create=create})
  const input=channelMessage('legacy-pending',{text:'Original pending business input',quotedMessage:{messageId:'quoted',senderId:'bob',text:'Preserve this original context'}}),conversationId=h.host.ctx.channels.identity(input).sessionId
  if(format==='conclusion'){
    const identity=h.host.ctx.channels.identity(input)
    await h.store.command({id:'legacy-conclusion-source',kind:'source.record-direct',args:{source:{sourceId:'legacy-conclusion-source',groupId:conversationId,messageId:input.messageId,actorId:identity.principal,channel:input.type,version:1,text:input.text,quote:input.quotedMessage,resources:[]},conversation:{conversationId}}})
    await h.store.command({id:'legacy-conclusion-decision',kind:'triage.commit',args:{conversationId,dispositions:[{sourceId:'legacy-conclusion-source',messageVersion:1,needsHandling:true,reason:'Historical explicit decision',handoff:{assignment:'explicit',summary:'本批明确只读交办，先匹配已有事项。'}}]}})
    await h.service.recover().catch(error=>assert.equal(error.code,'TEST_ROUTER_ENQUEUE_INTERRUPTED'))
  }else await h.receive(input)
  await eventually(()=>injected,'legacy packet durably enqueued before SDK admission',t.signal)
  await h.service.whenIdle().catch(error=>assert.match(error.message,/TEST_ROUTER_ENQUEUE_INTERRUPTED/))
  const before=await h.query('router.get',{conversationId}),stored=await h.host.ctx.sessionPersistence.readNative(before.activeSessionId,{requireComplete:true})
  const original=stored.audit.filter(row=>row.domain==='admission'&&row.kind==='enqueued')
  assert.equal(original.length,1);assert.deepEqual(original[0].payload,legacyPacket);assert.equal(original[0].payload.source.traceSources,undefined);assert.equal(original[0].payload.source.traceTaskEvents,undefined)
  assert.equal(stored.audit.filter(row=>row.domain==='admission'&&row.kind==='admitted').length,0)
  assert.equal(stored.entries.filter(entry=>entry.type==='message'&&entry.message.role==='assistant').length,0);assert.equal(batches.length,0)
  assert.equal((await h.query('router.inbox',{conversationId})).length,1)
  const originalBody=JSON.parse(legacyPacket.content[0].text.slice('Router 请求：'.length)),source=originalBody.events[0].source
  if(format==='conclusion')assert.equal(originalBody.events[0].triageConclusion.assignment,'explicit')
  else assert.equal(originalBody.events[0].triageConclusion,undefined)
  if(format==='legacy'){assert.equal(source.groupId,conversationId);assert.equal(Object.hasOwn(source,'conversationId'),false)}
  else if(format==='neutral')assert.equal(source.conversationId,conversationId)
  else {assert.equal(source.groupId,undefined);assert.equal(source.routeReceipt,undefined);assert.equal(legacyPacket.source.modelViewVersion,1)}
  await h.store.command({id:'fixture-later-source',kind:'source.record-direct',args:{source:{sourceId:'late-router-source',groupId:conversationId,messageId:'late-router-message',actorId:source.actorId,channel:source.channel,version:1,text:'LATE_EVENT_NOT_IN_COMMITTED_PACKET',resources:[]},conversation:{conversationId}}})
  await h.store.command({id:'fixture-later-triage',kind:'triage.commit',args:{dispositions:[{sourceId:'late-router-source',messageVersion:1,needsHandling:true,reason:'A later independently recorded event'}]}})
  const pending=await h.query('router.inbox',{conversationId});assert.equal(pending.length,2)
  assert.ok(!legacyPacket.content[0].text.includes('LATE_EVENT_NOT_IN_COMMITTED_PACKET'))
  await h.close()
  const closed=await h.host.ctx.sessionPersistence.readNative(before.activeSessionId,{requireComplete:true})
  assert.deepEqual(closed.audit,stored.audit);assert.equal(closed.audit.filter(row=>row.domain==='admission'&&row.kind==='cancelled').length,0)
  await h.restart();await h.service.whenIdle()
  const after=await h.query('router.get',{conversationId}),recovered=await h.host.ctx.sessionPersistence.readNative(before.activeSessionId,{requireComplete:true})
  const enqueued=recovered.audit.filter(row=>row.domain==='admission'&&row.kind==='enqueued'&&row.payload.source.kind==='conversation-router'),ids=new Set(enqueued.map(row=>row.payload.id)),admitted=recovered.audit.filter(row=>row.domain==='admission'&&row.kind==='admitted'&&ids.has(row.payload.id))
  assert.ok(recovered.audit.filter(row=>row.domain==='admission'&&row.kind==='enqueued'&&!ids.has(row.payload.id)).every(row=>row.payload.source.kind==='router-handoff'),'only the separate tool-free handoff may add another input')
  assert.equal(enqueued.length,2);assert.equal(admitted.length,2);assert.deepEqual(enqueued[0].payload,legacyPacket)
  assert.deepEqual(recovered.entries.slice(0,stored.entries.length),stored.entries)
  const originalEntries=recovered.entries.filter(entry=>entry.type==='custom_message'&&entry.customType==='night.business-input'&&entry.details.packetId===legacyPacket.id)
  assert.equal(originalEntries.length,1);assert.deepEqual(originalEntries[0].content,legacyPacket.content);assert.deepEqual(originalEntries[0].details.source,legacyPacket.source)
  assert.equal(batches.length,2);assert.equal(batches[0].generation,before.generation);assert.deepEqual(batches[0],originalBody)
  assert.equal(batches[1].events.length,1);assert.equal(batches[1].events[0].source.sourceId,'late-router-source');assert.notEqual(enqueued[1].payload.id,legacyPacket.id)
  assert.deepEqual(batches[1].events.map(event=>event.id),[pending.find(event=>event.sourceId==='late-router-source').id])
  assert.equal((await h.query('router.inbox',{conversationId})).length,0);assert.equal(after.cursor,2)
  assert.equal(h.results.filter(row=>row.name==='resident_router_settle'&&!row.result.isError&&row.sessionId===before.activeSessionId).length,2);assert.equal(h.sent.length,0)
  const requests=h.requests.length
  await h.restart();await h.service.whenIdle()
  assert.equal(h.requests.length,requests);assert.deepEqual((await h.host.ctx.sessionPersistence.readNative(before.activeSessionId,{requireComplete:true})).entries,recovered.entries)
  assert.equal(h.sent.length,0);assert.equal((await h.query('task.list')).length,0)
  t.diagnostic(JSON.stringify({case:'legacy-router-pending-before-later-event',originalGeneration:before.generation,originalPacketPreserved:true,originalAdmissions:originalEntries.length,laterEventHandledSeparately:true,restartModelReplay:false,realVendorExecuted:false}))
})


for(const outcome of ['complete','stopped','stopped-failed-tool','newer-input','fails-again','unrelated-error'])test(outcome==='stopped-failed-tool'?'a normally stopped Router checkpoint still refuses a failed tool without inference':outcome==='stopped'?'a normally stopped but unsettled Router batch resumes only through an explicit Host checkpoint after strict cold recovery':outcome==='unrelated-error'?'an unsettled Router cannot mask an unrelated conversation recovery failure':outcome==='newer-input'?'an admitted failed Router checkpoint refuses a newer pending business input before inference':outcome==='fails-again'?'a second failed Router continuation retains its checkpoint history and cannot replay the consumed proof':'an admitted failed Router batch resumes only through an explicit Host checkpoint after strict cold recovery',{timeout:nativeTestTimeout(60000)},async t=>{
  const continuationAdmissions=[]
  let failModel=true,resumeEntered,releaseResume,holdResume=false,fatalConversation,continuationPacket,continuationSessionId,observeHandoffRecovery
  const entered=new Promise(resolve=>resumeEntered=resolve),released=new Promise(resolve=>releaseResume=resolve)
  const recoveryListed=Promise.withResolvers()
  t.after(()=>releaseResume())
  const h=await residentRouterHost(t,async body=>{
    const summary=handoff(body);if(summary)return summary
    if(requestTools(body).includes('resident_router_settle')){
      if(continuationPacket){
        continuationAdmissions.push(await h.host.ctx.agents.get(continuationSessionId).admission.current())
        assert.equal(requestEnvelope(body,'Router 续办检查点：'),undefined)
        assert.ok(requestText(body).includes('继续处理未完成的事项'))
      }
      if(failModel){
        if(outcome==='stopped-failed-tool')return body.messages.at(-1)?.role==='tool'?{text:''}:{tool:'resident_task_query',args:{taskId:'not-a-task-in-this-conversation'}}
        return outcome==='stopped'?{text:''}:{error:'TEST_ROUTER_MODEL_CHECKPOINT_FAILURE'}
      }
      if(holdResume&&body.messages.at(-1)?.role!=='tool'){holdResume=false;resumeEntered();await released}
      return settle(body,router(body))
    }
    return {text:'No other work'}
  },{wrapStore:store=>({...store,query:q=>{
    if(fatalConversation&&q.kind==='router.inbox'&&q.conversationId===fatalConversation)throw Object.assign(Error('TEST_UNRELATED_ROUTER_STORE_FAILURE'),{code:'EACCES'})
    const result=store.query(q)
    if(observeHandoffRecovery&&q.kind==='router.list'){observeHandoffRecovery=false;recoveryListed.resolve()}
    return result
  }})})
  const message=channelMessage('explicit-failed-batch'),conversationId=h.host.ctx.channels.identity(message).sessionId
  if(outcome==='newer-input'){
    const taskId='paused-inbox-fixture'
    await h.store.command({id:'fixture-paused-task',kind:'task.create',args:{taskId,conversationId,groupId:conversationId,ownerActorId:'owner',request:'Internal recovery fixture'}})
    for(let index=0;index<29;index++)await h.store.command({id:'fixture-paused-control-'+index,kind:'task.control',args:{taskId,control:'paused',expectedControlRevision:index+1}})
  }
  await h.receive(message)
  await assert.rejects(h.service.whenIdle(),{code:'ROUTER_BATCH_UNSETTLED'})
  const row=await h.query('router.get',{conversationId}),failed=await h.host.ctx.sessionPersistence.readNative(row.activeSessionId,{requireComplete:true})
  const business=failed.entries.filter(entry=>entry.type==='custom_message'&&entry.customType==='night.business-input'&&entry.details.source.kind==='conversation-router')
  assert.equal(business.length,1)
  const assistant=failed.entries.findLast(entry=>entry.type==='message'&&entry.message.role==='assistant')
  assert.equal(assistant.message.stopReason,outcome.startsWith('stopped')?'stop':'error');if(!outcome.startsWith('stopped'))assert.match(assistant.message.errorMessage,/TEST_ROUTER_MODEL_CHECKPOINT_FAILURE/)
  const packetId=business[0].details.packetId
  assert.equal(failed.audit.filter(receipt=>receipt.domain==='admission'&&receipt.kind==='enqueued'&&receipt.payload.id===packetId).length,1)
  assert.equal(failed.audit.filter(receipt=>receipt.domain==='admission'&&receipt.kind==='admitted'&&receipt.payload.id===packetId).length,1)
  const inbox=await h.query('router.inbox',{conversationId});assert.equal(inbox.length,outcome==='newer-input'?30:1);assert.equal(row.cursor,0)
  await h.close()
  const closed=await h.host.ctx.sessionPersistence.readNative(row.activeSessionId,{requireComplete:true}),requests=h.requests.length
  await h.restart()
  assert.ok(h.service.listAlerts().some(row=>row.detail==='ROUTER_BATCH_UNSETTLED'),'an unsettled batch remains an explicit degraded recovery issue')
  await h.service.recover()
  assert.equal(h.requests.length,requests,'cold and ordinary recovery must not replay an already admitted model turn')
  assert.deepEqual((await h.host.ctx.sessionPersistence.readNative(row.activeSessionId,{requireComplete:true})).entries.slice(0,closed.entries.length),closed.entries)
  const proof={conversationId,generation:row.generation,sessionId:row.activeSessionId,packetId,failedEntryId:assistant.id}
  async function rejectedWithoutInference(candidate){
    const count=h.requests.length
    await assert.rejects(h.service.resumeRouterBatch(candidate),error=>typeof error.code==='string'&&/^(?:PI_)?ROUTER_/.test(error.code))
    assert.equal(h.requests.length,count,'a refused continuation must not call the model')
  }
  for(const candidate of [{...proof,conversationId:'foreign-conversation'},{...proof,generation:row.generation+1},{...proof,sessionId:'foreign-router-session'},{...proof,packetId:packetId+':foreign'},{...proof,failedEntryId:business[0].id}])await rejectedWithoutInference(candidate)
  if(outcome==='stopped-failed-tool'){
    assert.ok(closed.entries.some(entry=>entry.type==='message'&&entry.message.role==='toolResult'&&entry.message.toolName==='resident_task_query'&&entry.message.isError))
    await assert.rejects(h.service.inspectRouterBatch({conversationId}),{code:'PI_ROUTER_RESUME_EFFECT_UNRESOLVED'})
    await assert.rejects(h.service.resumeRouterBatch(proof),{code:'PI_ROUTER_RESUME_EFFECT_UNRESOLVED'})
    assert.equal(h.requests.length,requests)
    assert.deepEqual((await h.host.ctx.sessionPersistence.readNative(row.activeSessionId,{requireComplete:true})).entries,closed.entries)
    assert.equal((await h.query('router.inbox',{conversationId})).length,1)
    return
  }
  if(outcome==='unrelated-error'){
    const source=await h.query('source.get',{sourceId:inbox.find(event=>event.sourceId).sourceId}),other='unrelated-failed-conversation'
    await h.store.command({id:'fixture-unrelated-source',kind:'source.record-direct',args:{source:{sourceId:'unrelated-recovery-source',groupId:other,messageId:'unrelated-recovery-message',actorId:source.actorId,channel:source.channel,version:1,text:'A separate recovery scope must still be inspected',resources:[]},conversation:{conversationId:other}}})
    await h.store.command({id:'fixture-unrelated-triage',kind:'triage.commit',args:{dispositions:[{sourceId:'unrelated-recovery-source',messageVersion:1,needsHandling:true,reason:'A distinct pending recovery scope'}]}})
    const count=h.requests.length;fatalConversation=other
    try{await assert.rejects(h.service.recover(),{code:'EACCES'})}finally{fatalConversation=undefined}
    assert.equal(h.requests.length,count)
    assert.ok(h.service.listAlerts().some(row=>row.detail==='ROUTER_BATCH_UNSETTLED'))
    assert.equal((await h.query('router.inbox',{conversationId:other})).length,1)
    assert.deepEqual((await h.host.ctx.sessionPersistence.readNative(row.activeSessionId,{requireComplete:true})).entries.slice(0,closed.entries.length),closed.entries)
    t.diagnostic(JSON.stringify({case:'unsettled-router-does-not-mask-other-recovery-error',originalUnsettledRetained:true,unrelatedStoreFailurePropagated:true,modelRequestsUnchanged:true,realVendorExecuted:false}))
    return
  }
  if(outcome==='newer-input'){
    const source=await h.query('source.get',{sourceId:inbox.find(event=>event.sourceId).sourceId})
    await h.store.command({id:'fixture-resume-later-source',kind:'source.record-direct',args:{source:{sourceId:'resume-later-source',groupId:conversationId,messageId:'resume-later-message',actorId:source.actorId,channel:source.channel,version:1,text:'A later input must not be bypassed by the old checkpoint',resources:[]},conversation:{conversationId}}})
    await h.store.command({id:'fixture-resume-later-triage',kind:'triage.commit',args:{dispositions:[{sourceId:'resume-later-source',messageVersion:1,needsHandling:true,reason:'The original failed batch is no longer the complete current inbox'}]}})
    await rejectedWithoutInference(proof)
    assert.equal((await h.query('router.inbox-count',{conversationId})),31)
    assert.deepEqual((await h.query('router.inbox',{conversationId})).map(event=>event.id),inbox.map(event=>event.id),'the later 31st event stays outside the default 30-item projection')
    assert.deepEqual((await h.host.ctx.sessionPersistence.readNative(row.activeSessionId,{requireComplete:true})).entries.slice(0,closed.entries.length),closed.entries)
    assert.equal(h.sent.length,0)
    t.diagnostic(JSON.stringify({case:'failed-router-newer-pending-refusal',originalBatch:30,pendingTotal:31,pagedOverflowInvisible:true,originalPrefixUnchanged:true,newerEventRetained:true,modelRequestsUnchanged:true,realVendorExecuted:false}))
    return
  }
  continuationPacket=failed.audit.find(receipt=>receipt.domain==='admission'&&receipt.kind==='enqueued'&&receipt.payload.id===packetId).payload
  continuationSessionId=row.activeSessionId
  const priorCurrent=await h.host.ctx.agents.get(continuationSessionId).admission.current()
  assert.equal(priorCurrent,undefined,'cold recovery must not invent a current business turn')
  const assertOriginalAdmission=()=>{
    assert.ok(continuationAdmissions.length>0,'the actual model endpoint must observe the continuation')
    for(const admitted of continuationAdmissions)assert.deepEqual(admitted,{id:packetId,messages:[continuationPacket]},'memory must see only the exact original business packet, not the Host control message')
  }
  if(outcome==='fails-again'){
    await assert.rejects(h.service.resumeRouterBatch(proof),error=>typeof error.code==='string'&&/^(?:PI_)?ROUTER_/.test(error.code))
    assertOriginalAdmission()
    assert.equal(await h.host.ctx.agents.get(continuationSessionId).admission.current(),priorCurrent,'a failed continuation must restore the original current delegate')
    const again=await h.host.ctx.sessionPersistence.readNative(row.activeSessionId,{requireComplete:true}),latest=again.entries.findLast(entry=>entry.type==='message'&&entry.message.role==='assistant')
    assert.equal(latest.message.stopReason,'error');assert.notEqual(latest.id,assistant.id)
    assert.deepEqual(again.entries.slice(0,closed.entries.length),closed.entries)
    assert.equal(again.entries.filter(entry=>entry.type==='custom_message'&&entry.customType==='night.business-input'&&entry.details.packetId===packetId).length,1)
    assert.equal((await h.query('router.inbox',{conversationId})).length,1)
    assert.ok(h.service.listAlerts().some(row=>row.detail==='ROUTER_BATCH_UNSETTLED'))
    const failedRequests=h.requests.length
    await h.restart();await rejectedWithoutInference(proof)
    assert.equal(h.requests.length,failedRequests);assert.equal((await h.query('router.get',{conversationId})).cursor,0)
    t.diagnostic(JSON.stringify({case:'router-continuation-fails-again',originalMemoryAdmissionBound:true,currentRestoredAfterFailure:true,newNativeFailureRetained:true,originalInputUnique:true,consumedCheckpointRefusedAfterCold:true,modelRequestsUnchangedAfterCold:true,realVendorExecuted:false}))
    return
  }
  failModel=false;holdResume=true
  const paths=h.host.ctx.runtimePaths,auth=await createRouterOperatorAuth(paths)
  const http=createRouterOperatorHttp({auth,getTasks:()=>h.service}),server=createServer((req,res)=>void http(req,res).catch(error=>res.destroy(error)))
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(()=>new Promise(resolve=>server.close(resolve)))
  const cliConfig={...h.config,resident:{host:'127.0.0.1',port:server.address().port}},configFile=join(paths.temp,'router-config.json')
  await writeFile(configFile,JSON.stringify(cliConfig))
  const invoke=args=>new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,[fileURLToPath(new URL('../bin/night-bot-router.js',import.meta.url)),configFile,...args],{stdio:['ignore','pipe','pipe']})
    const stdout=[],stderr=[];child.stdout.on('data',chunk=>stdout.push(chunk));child.stderr.on('data',chunk=>stderr.push(chunk));child.once('error',reject)
    child.once('close',code=>{if(code!==0)return reject(Error(Buffer.concat(stderr).toString()));try{resolve(JSON.parse(Buffer.concat(stdout).toString()))}catch(error){reject(error)}})
  })
  const inspected=await invoke(['inspect',conversationId])
  assert.deepEqual({...proof,checkpointRevision:inspected.proposal.checkpointRevision,inboxDigest:inspected.proposal.inboxDigest},inspected.proposal)
  const proposalFile=join(paths.temp,'router-resume.json')
  await writeFile(proposalFile,JSON.stringify(inspected.proposal))
  const checked=await invoke(['resume','--proposal',proposalFile,'--check'])
  assert.equal(checked.checkOnly,true)
  assert.equal(h.requests.length,requests,'inspect/check never invoke the model')
  assert.deepEqual((await h.host.ctx.sessionPersistence.readNative(row.activeSessionId,{requireComplete:true})).entries,closed.entries,'inspect/check never commit or claim')
  assert.ok(h.service.listAlerts().some(row=>row.detail==='ROUTER_BATCH_UNSETTLED'))
  const endpoint=`http://127.0.0.1:${server.address().port}/operator/router`
  const token=JSON.parse(await readFile(join(paths.secrets,'router-operator.credentials.json'),'utf8')).token
  for(const headers of [{},{authorization:'Bearer '+token,origin:'http://localhost'}]){
    const refused=await fetch(endpoint,{method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify({command:'resume',proposal:inspected.proposal})})
    await refused.arrayBuffer();assert.equal(refused.status,403)
  }
  const foreign=await new Promise((resolve,reject)=>{
    const req=request(endpoint,{method:'POST',headers:{host:'foreign.invalid',authorization:'Bearer '+token,'content-type':'application/json'}},res=>{res.resume();res.on('end',()=>resolve(res.statusCode))})
    req.on('error',reject);req.end(JSON.stringify({command:'resume',proposal:inspected.proposal}))
  })
  assert.equal(foreign,403)
  await assert.rejects(h.service.checkRouterBatch({...inspected.proposal,inboxDigest:'0'.repeat(64)}),{code:'ROUTER_RESUME_STALE'})
  await assert.rejects(h.service.resumeRouterBatch({...inspected.proposal,checkpointRevision:'0'.repeat(64)}),{code:'ROUTER_RESUME_STALE'})
  assert.equal(h.requests.length,requests)
  const resumed=invoke(['resume','--proposal',proposalFile])
  await Promise.race([entered,resumed.then(()=>assert.fail('continuation completed before its model gate'))])
  await rejectedWithoutInference(proof)
  observeHandoffRecovery=true
  const recovery=h.service.recover();void recovery.catch(()=>{})
  try{
    await recoveryListed.promise
    assert.equal((await h.query('router.get',{conversationId})).phase,'active')
    assert.equal(h.host.ctx.agents.get(continuationSessionId).lifecycle.signal.aborted,false,'ordinary recovery must not dispose the live continuation owner')
  }finally{releaseResume()}
  await Promise.all([resumed,recovery]);await h.service.whenIdle();assertOriginalAdmission()
  const completed=await h.host.ctx.sessionPersistence.readNative(row.activeSessionId,{requireComplete:true}),current=await h.query('router.get',{conversationId})
  assert.deepEqual(completed.entries.slice(0,closed.entries.length),closed.entries)
  assert.equal(completed.entries.filter(entry=>entry.type==='custom_message'&&entry.customType==='night.business-input'&&entry.details.packetId===packetId).length,1)
  assert.equal(completed.audit.filter(receipt=>receipt.domain==='admission'&&receipt.kind==='enqueued'&&receipt.payload.id===packetId).length,1)
  assert.equal(completed.audit.filter(receipt=>receipt.domain==='admission'&&receipt.kind==='admitted'&&receipt.payload.id===packetId).length,1)
  assert.equal(h.results.filter(result=>result.name==='resident_router_settle'&&!result.result.isError&&result.sessionId===row.activeSessionId).length,1)
  assert.equal((await h.query('router.inbox',{conversationId})).length,0);assert.equal(current.cursor,1);assert.equal(current.generation,row.generation)
  const candidate=await h.host.ctx.sessionPersistence.readNative(current.activeSessionId,{requireComplete:true})
  assert.equal(candidate.header.conversationId,conversationId);assert.equal(candidate.header.generation,current.generation)
  assert.deepEqual(await h.query('router.rotations',{conversationId}),[])
  assert.equal(current.activeSessionId,row.activeSessionId)
  await rejectedWithoutInference(proof)
  const finishedRequests=h.requests.length
  await h.restart();await h.service.whenIdle()
  assert.equal(h.requests.length,finishedRequests);assert.deepEqual((await h.host.ctx.sessionPersistence.readNative(row.activeSessionId,{requireComplete:true})).entries,completed.entries)
  await rejectedWithoutInference(proof)
  assert.ok(!h.service.listAlerts().some(row=>row.detail==='ROUTER_BATCH_UNSETTLED'),'only a settled batch clears its recovery issue')
  assert.equal(h.sent.length,0);assert.equal((await h.query('task.list')).length,0)
  t.diagnostic(JSON.stringify({case:'explicit-failed-router-batch-continuation',originalMemoryAdmissionBound:true,liveContinuationRecoverySerialized:true,strictCold:true,originalPacketUnique:true,originalAdmissionUnique:true,originalPrefixUnchanged:true,concurrentAndStaleRejectedBeforeInference:true,settled:true,sameOwnerRetained:true,coldReplay:false,realVendorExecuted:false}))
})

test('operator recovery binds the entire inbox and includes a newer cancellation before settling the original batch',{timeout:nativeTestTimeout(60000)},async t=>{
  let failing=true,observed
  const h=await residentRouterHost(t,body=>{
    if(requestTools(body).includes('channel_triage_submit'))return submit(triage(body),()=>({needsHandling:true}))
    if(requestTools(body).includes('resident_router_settle')){
      if(failing)return {error:'TEST_RECOVERY_AUTH_FAILURE'}
      const inputs=requestText(body).flatMap(text=>text.split('\n')).filter(line=>line.startsWith('Router 请求：')).map(line=>JSON.parse(line.slice('Router 请求：'.length)))
      const events=[...new Map(inputs.flatMap(input=>input.events).map(event=>[event.id,event])).values()]
      assert.equal(requestEnvelope(body,'Router 续办检查点：'),undefined)
      assert.ok(requestText(body).includes('继续处理未完成的事项'))
      observed=events
      return settle(body,{events})
    }
    return handoff(body)??{text:'No other work'}
  })
  const message=channelMessage('original-recovery-input'),conversationId=h.host.ctx.channels.identity(message).sessionId
  await h.receive(message);await assert.rejects(h.service.whenIdle(),{code:'ROUTER_BATCH_UNSETTLED'})
  const first=await h.service.inspectRouterBatch({conversationId}),before=await h.host.ctx.sessionPersistence.readNative(first.proposal.sessionId,{requireComplete:true})
  const source=await h.query('source.get',{sourceId:(await h.query('router.inbox',{conversationId}))[0].sourceId})
  await h.store.command({id:'newer-cancellation',kind:'source.record-direct',args:{source:{sourceId:'newer-cancellation',groupId:conversationId,messageId:'cancel-now',actorId:source.actorId,channel:source.channel,version:1,text:'Cancel the original operation. Do not execute it.',resources:[]},conversation:{conversationId}}})
  await h.store.command({id:'route-newer-cancellation',kind:'triage.commit',args:{dispositions:[{sourceId:'newer-cancellation',messageVersion:1,needsHandling:true,reason:'New cancellation must be visible before continuing'}]}})
  const count=h.requests.length
  await assert.rejects(h.service.checkRouterBatch(first.proposal),{code:'ROUTER_RESUME_STALE'})
  await assert.rejects(h.service.resumeRouterBatch(first.proposal),{code:'ROUTER_RESUME_STALE'})
  assert.equal(h.requests.length,count)
  const current=await h.service.inspectRouterBatch({conversationId})
  assert.equal(current.pendingCount,2);assert.notEqual(current.proposal.inboxDigest,first.proposal.inboxDigest)
  failing=false
  assert.equal((await h.service.resumeRouterBatch(current.proposal)).settled,true)
  assert.ok(observed.some(event=>event.source?.sourceId==='newer-cancellation'&&event.source.text.includes('Cancel')))
  assert.equal(await h.query('router.inbox-count',{conversationId}),0)
  const after=await h.host.ctx.sessionPersistence.readNative(first.proposal.sessionId,{requireComplete:true})
  assert.deepEqual(after.entries.slice(0,before.entries.length),before.entries)
  assert.equal(after.audit.filter(row=>row.domain==='admission'&&row.kind==='admitted'&&row.payload.id===first.proposal.packetId).length,1)
  assert.equal((await h.query('router.get',{conversationId})).activeSessionId,first.proposal.sessionId)
  assert.equal(h.sent.length,0)
})

for(const stopsAgain of [false,true])test(stopsAgain?'cold recovery recognizes a consumed continuation with supplements and drains newer events without replay':'cold recovery resumes a committed Router query result with newer cancellation without repeating the prior delivery',{timeout:nativeTestTimeout(60000)},async t=>{
  let initialStep=0,recovering=false,replacement=false,combined
  const h=await residentRouterHost(t,body=>{
    if(requestTools(body).includes('channel_triage_submit'))return submit(triage(body),()=>({needsHandling:true}))
    if(!requestTools(body).includes('resident_router_settle'))return {text:'No other work'}
    const input=router(body)
    if(!recovering){
      const source=input.events[0].source
      if(initialStep++===0)return {tool:'resident_router_reply',args:{operationId:'already-delivered',sourceId:source.sourceId,messageVersion:source.version,text:'Original delivery'}}
      if(initialStep===2)return {tool:'resident_task_query',args:{detail:'index'}}
      return {text:'No settlement before interruption'}
    }
    const checkpoint=requestEnvelope(body,'Router 续办检查点：')
    if(body.messages.at(-1)?.role==='tool'&&h.results.at(-1)?.name==='resident_router_settle'&&!h.results.at(-1)?.result.isError)return {text:'Committed disposition'}
    if(replacement||input.events.some(event=>event.source?.messageId==='next-after-query-resume'))return settle(body,input)
    const packets=requestText(body).flatMap(text=>text.split('\n')).filter(line=>line.startsWith('Router 请求：')).map(line=>JSON.parse(line.slice('Router 请求：'.length)))
    combined=[...new Map(packets.flatMap(packet=>packet.events).map(event=>[event.id,event])).values()]
    assert.equal(checkpoint,undefined)
    assert.ok(requestText(body).includes('继续处理未完成的事项'))
    if(stopsAgain)return {text:'The continuation ended without settling its input.'}
    return settle(body,{events:combined})
  })
  const original=channelMessage('committed-query-original'),conversationId=h.host.ctx.channels.identity(original).sessionId
  await h.receive(original);await assert.rejects(h.service.whenIdle(),{code:'ROUTER_BATCH_UNSETTLED'})
  const row=await h.query('router.get',{conversationId}),file=join(h.host.ctx.runtimePaths.state,'sessions',piJournalFilename(row.activeSessionId))
  assert.equal(h.sent.length,1)
  await h.close();await h.host.close()
  const lines=(await readFile(file,'utf8')).trimEnd().split('\n'),entries=lines.slice(1).map(line=>JSON.parse(line))
  const queryIndex=entries.findIndex(entry=>entry.type==='message'&&entry.message.role==='toolResult'&&entry.message.toolName==='resident_task_query'&&!entry.message.isError)
  assert.ok(queryIndex>=0,'the real SDK and tool must have produced the successful result')
  const commitIndex=entries.findIndex((entry,i)=>i>queryIndex&&entry.type==='custom'&&entry.customType==='night.commit')
  assert.ok(commitIndex>=0)
  const prefix=lines.slice(0,commitIndex+2).join('\n')+'\n',before=decodePiJournal(Buffer.from(prefix),row.activeSessionId,{requireComplete:true})
  const checkpoint=before.entries.findLast(entry=>entry.type==='message')
  assert.equal(checkpoint.id,entries[queryIndex].id)
  const unpairedCommit=entries.findLastIndex((entry,i)=>i<queryIndex&&entry.type==='custom'&&entry.customType==='night.commit')
  const unpaired=lines.slice(0,unpairedCommit+2).join('\n')+'\n'
  assert.ok(decodePiJournal(Buffer.from(unpaired),row.activeSessionId,{requireComplete:true}).entries.findLast(e=>e.type==='message').message.content.some(block=>block.type==='toolCall'&&block.id===checkpoint.message.toolCallId))
  let requests=h.requests.length
  await writeFile(file,unpaired)
  await h.restart()
  await assert.rejects(h.service.inspectRouterBatch({conversationId}),{code:'PI_ROUTER_RESUME_EFFECT_UNRESOLVED'})
  assert.ok(h.requests.length>requests,'cold wake may inspect unresolved calls without replaying them');assert.ok((await readFile(file,'utf8')).startsWith(unpaired));requests=h.requests.length
  const inbox=await h.query('router.inbox',{conversationId}),source=await h.query('source.get',{sourceId:inbox[0].sourceId})
  await h.store.command({id:'fixture-query-later-source',kind:'source.record-direct',args:{source:{sourceId:'query-later-source',groupId:conversationId,messageId:'query-later-message',actorId:source.actorId,channel:source.channel,version:1,text:'Cancel the remaining operation.',resources:[]},conversation:{conversationId}}})
  await h.store.command({id:'fixture-query-later-triage',kind:'triage.commit',args:{conversationId,dispositions:[{sourceId:'query-later-source',messageVersion:1,needsHandling:true,reason:'Later cancellation'}]}})
  await h.close();await h.host.close()
  await writeFile(file,prefix)
  recovering=true
  await h.restart()
  if(stopsAgain){
    await h.service.whenIdle()
    assert.ok(h.service.listAlerts().some(alert=>alert.detail==='ROUTER_BATCH_UNSETTLED'))
    assert.equal((await h.query('router.get',{conversationId})).activeSessionId,row.activeSessionId)
    const stopped=await h.host.ctx.sessionPersistence.readNative(row.activeSessionId,{requireComplete:true})
    assert.ok(stopped.entries.some(entry=>entry.customType==='night.router-resume-turn'))
    assert.equal(stopped.entries.filter(entry=>entry.customType==='night.router-resume-claim').length,1)
    assert.equal(await h.query('router.inbox-count',{conversationId}),2)
    const taskId='interrupted-after-router-resume'
    const command=(kind,args)=>h.store.command({id:`fixture-resume-inspection:${kind}`,kind,args})
    await command('task.create',{taskId,conversationId,groupId:conversationId,ownerActorId:source.actorId,request:'Check the interrupted task'})
    await initializeMemoryTaskWorkspace(h.store,h.host.ctx.runtimePaths.workspaces,taskId)
    await command('task.claim',{taskId})
    await command('task.inspect',{taskId,expected:inspectionVersion(await h.query('task.get',{taskId}))})
    const inspection=(await h.query('router.inbox',{conversationId})).find(event=>event.kind==='task.inspection')
    assert.equal(inspection?.taskId,taskId)
    replacement=true
    await h.restart();await h.service.whenIdle()
    assert.ok(h.requests.some(body=>router(body)?.events.some(event=>event.id===inspection.id)))
    assert.equal(await h.query('router.inbox-count',{conversationId}),0)
    assert.equal((await h.query('task.get',{taskId})).inspection.pending,true,'settlement alone must not authorize the task to run')
    assert.equal((await h.query('router.get',{conversationId})).generation,row.generation+1)
    const old=await h.host.ctx.sessionPersistence.readNative(row.activeSessionId,{requireComplete:true})
    assert.deepEqual(old.entries,stopped.entries)
    assert.equal(h.sent.length,1,'previously delivered reply must not be sent again')
    return
  }
  await h.service.whenIdle()
  assert.ok(h.requests.length>requests,'cold startup actively continues without new ingress')
  const recovered=await h.host.ctx.sessionPersistence.readNative(row.activeSessionId,{requireComplete:true})
  const proposal=recovered.entries.find(entry=>entry.customType==='night.router-resume-claim').details
  assert.equal(proposal.failedEntryId,checkpoint.id)
  assert.deepEqual(combined.map(event=>event.source?.messageId),[original.messageId,'query-later-message'])
  assert.equal(await h.query('router.inbox-count',{conversationId}),0)
  assert.ok(!h.service.listAlerts().some(alert=>alert.detail==='ROUTER_BATCH_UNSETTLED'))
  const after=await h.host.ctx.sessionPersistence.readNative(row.activeSessionId,{requireComplete:true})
  assert.deepEqual(after.entries.slice(0,before.entries.length),before.entries)
  assert.equal(after.entries.filter(entry=>entry.customType==='night.router-resume-claim'&&entry.details?.failedEntryId===checkpoint.id).length,1)
  for(const kind of ['enqueued','admitted'])assert.equal(after.audit.filter(entry=>entry.domain==='admission'&&entry.kind===kind&&entry.payload.id===proposal.packetId).length,1)
  for(const toolName of ['resident_router_reply','resident_task_query'])assert.equal(after.entries.filter(entry=>entry.message?.role==='toolResult'&&entry.message.toolName===toolName).length,1)
  const finishedRequests=h.requests.length
  await h.restart();await h.service.whenIdle()
  await assert.rejects(h.service.resumeRouterBatch(proposal),{code:'ROUTER_RESUME_BATCH_STALE'})
  assert.equal(h.requests.length,finishedRequests)
  await h.receive(channelMessage('next-after-query-resume'));await h.service.whenIdle()
  assert.equal(await h.query('router.inbox-count',{conversationId}),0)
  const current=await h.query('router.get',{conversationId})
  assert.equal(current.activeSessionId,row.activeSessionId);assert.equal(current.generation,row.generation)
  assert.equal(h.sent.length,1)
})

// 等待真实模型请求，关停必须先取消 SDK；放行模型夹具不能成为关闭条件。
test('Router close interrupts an active official Pi request before joining its tail without replaying the settled tool',{timeout:nativeTestTimeout(40000)},async t=>{
  const entered=Promise.withResolvers(),release=Promise.withResolvers();t.after(()=>release.resolve())
  let requests=0,aborts=0,handle
  const h=await residentRouterHost(t,async body=>{
    const summary=handoff(body);if(summary)return summary
    if(requestTools(body).includes('channel_triage_submit'))return submit(triage(body),()=>({needsHandling:true}))
    if(requestTools(body).includes('resident_router_settle')){
      if(++requests===2){entered.resolve();await release.promise}
      return {tool:'resident_router_settle',args:{eventIds:router(body).events.map(event=>event.id),operationId:'shutdown-original-settle'}}
    }
    return {text:'No other work'}
  })
  const registry=h.host.ctx.agents,create=registry.create
  registry.create=async function(options){const value=await create.call(this,options);if(options.meta?.runtimeOwner==='conversation-router'){
    handle=value;const abort=value.session.abort.bind(value.session);value.session.abort=async(...args)=>{aborts++;assert.equal(value.agent.lifecycle.signal.aborted,true);return abort(...args)}
  }return value}
  t.after(()=>{registry.create=create})
  const message=channelMessage('active-router-close'),conversationId=h.host.ctx.channels.identity(message).sessionId
  await h.receive(message);await entered.promise
  assert.equal(handle.session.isStreaming,true);assert.equal(handle.agent.lifecycle.signal.aborted,false)
  const before=await h.query('router.get',{conversationId});assert.equal(before.cursor,1);assert.equal(before.generation,1)
  await h.close();assert.ok(aborts>0);assert.equal(handle.session.isStreaming,false);assert.equal(registry.get(before.activeSessionId),undefined)
  const cold=await h.host.ctx.sessionPersistence.readNative(before.activeSessionId,{requireComplete:true})
  assert.equal(cold.audit.filter(row=>row.domain==='admission'&&row.kind==='cancelled').length,0)
  assert.equal(cold.entries.filter(entry=>entry.type==='message'&&entry.message.role==='toolResult'&&entry.message.toolName==='resident_router_settle'&&!entry.message.isError).length,1)
  release.resolve();await h.restart();await h.service.whenIdle()
  assert.equal(requests,2,'cold recovery cannot issue the admitted business batch or repeat its settled tool')
  assert.equal((await h.query('router.get',{conversationId})).cursor,1);assert.equal(h.sent.length,0);assert.equal((await h.query('task.list')).length,0)
})

test('Router close joins the exact native Pi cancellation during request preparation without replaying its committed tool',{timeout:nativeTestTimeout(40000)},async t=>{
 const entered=Promise.withResolvers();let handle,nativeSignal,prepares=0,requests=0,interrupted=false
 const h=await residentRouterHost(t,body=>{
  const summary=handoff(body);if(summary)return summary
  if(requestTools(body).includes('channel_triage_submit'))return submit(triage(body),()=>({needsHandling:true}))
  if(requestTools(body).includes('resident_router_settle')){requests++;return settle(body,router(body))}
  return {text:'No other work'}
 })
 const registry=h.host.ctx.agents,create=registry.create
 registry.create=async function(options){
  if(options.meta?.runtimeOwner==='conversation-router'){
   const beforeRequest=options.beforeRequest
   options={...options,beforeRequest:async(actor,...args)=>{
    await beforeRequest?.(actor,...args)
    if(++prepares!==2)return
    nativeSignal=actor.piSession.agent.signal;entered.resolve()
    await new Promise((resolve,reject)=>nativeSignal.addEventListener('abort',()=>reject(nativeSignal.reason),{once:true}))
   }}
  }
  const value=await create.call(this,options)
  if(options.meta?.runtimeOwner==='conversation-router'){
   handle=value;const interrupt=value.interrupt.bind(value)
   value.interrupt=(...args)=>{const result=interrupt(...args);void result.then(()=>{interrupted=true},()=>{});return result}
  }
  return value
 }
 t.after(()=>{registry.create=create})
 const message=channelMessage('native-prepare-cancel'),conversationId=h.host.ctx.channels.identity(message).sessionId
 await h.receive(message);await entered.promise
 const before=await h.query('router.get',{conversationId});assert.equal(before.cursor,1);assert.equal(requests,1)
 try{await h.close()}catch(error){
  const contains=value=>value===nativeSignal.reason||value?.errors?.some(contains)
  t.diagnostic(JSON.stringify({case:'native-prepare-cancel',interrupted,nativeAborted:nativeSignal.aborted,aggregateContainsExactNativeReason:!!contains(error)}))
  throw error
 }
 assert.equal(interrupted,true);assert.equal(nativeSignal.aborted,true);assert.equal(handle.session.isStreaming,false);assert.equal(registry.get(before.activeSessionId),undefined)
 const cold=await h.host.ctx.sessionPersistence.readNative(before.activeSessionId,{requireComplete:true})
 assert.equal(cold.audit.filter(row=>row.domain==='admission'&&row.kind==='cancelled').length,0)
 assert.equal(cold.entries.filter(entry=>entry.type==='message'&&entry.message.role==='toolResult'&&entry.message.toolName==='resident_router_settle'&&!entry.message.isError).length,1)
 await h.restart();await h.service.whenIdle();assert.equal(requests,1);assert.equal((await h.query('router.get',{conversationId})).cursor,1)
})

test('the same pending task inspection advances the Router recovery backoff', {timeout:nativeTestTimeout(45000)},async t=>{
 let stalled=false,inspectionRequests=0
 const h=await residentRouterHost(t,body=>{
  if(!requestTools(body).includes('resident_router_settle'))return {text:'Fixture summary'}
  if(stalled){inspectionRequests++;return {text:'Intentionally leave inspection pending'}}
  return settle(body,router(body))
 })
 const original=channelMessage('retry-backoff-original'),conversationId=h.host.ctx.channels.identity(original).sessionId
 await h.receive(original);await h.service.whenIdle()
 const [source]=await h.query('source.list'),taskId='retry-backoff-task'
 const command=(kind,args)=>h.store.command({id:'retry-fixture:'+kind,kind,args})
 await command('task.create',{taskId,conversationId,groupId:conversationId,ownerActorId:source.actorId,request:'Inspect the interrupted fixture'})
 await initializeMemoryTaskWorkspace(h.store,h.host.ctx.runtimePaths.workspaces,taskId)
 await command('task.claim',{taskId})
 await command('task.inspect',{taskId,expected:inspectionVersion(await h.query('task.get',{taskId}))})
 const [inspection]=await h.query('router.inbox',{conversationId,deliverable:true});assert.equal(inspection.kind,'task.inspection')
 const originalRouter=await h.query('router.get',{conversationId})
 stalled=true;t.mock.timers.enable({apis:['Date']})
 try{
  for(const [index,delay] of [5000,30000,300000].entries()){
   const nextAttempts=index+1
   const started=Date.now()
   await h.service.recover()
   const current=await h.query('router.get',{conversationId}),retry=current.recoveryRetry
   assert.equal(current.activeSessionId,originalRouter.activeSessionId)
   assert.equal(retry?.attempts,nextAttempts);assert.equal(retry.exhausted,nextAttempts===3)
   assert.equal(Date.parse(retry.nextAttemptAt),started+delay)
   const requests=inspectionRequests
   await h.service.recover()
   assert.equal(inspectionRequests,requests,'the still-cooling inspection does not run again')
   assert.deepEqual((await h.query('router.get',{conversationId})).recoveryRetry,retry)
   assert.equal((await h.query('router.inbox',{conversationId,deliverable:true}))[0]?.id,inspection.id)
   t.mock.timers.tick(delay)
  }
 }finally{t.mock.timers.reset()}
 assert.ok(inspectionRequests>0)
 assert.equal((await h.query('task.get',{taskId})).inspection.pending,true)
 assert.equal(h.sent.length,0)
})

test('Router close preserves an actually committed undelivered packet and cold recovery admits it only once',{timeout:nativeTestTimeout(40000)},async t=>{
  const entered=Promise.withResolvers();let held=false,packet,handle,modelBatches=0
  const h=await residentRouterHost(t,body=>{
    const summary=handoff(body);if(summary)return summary
    if(requestTools(body).includes('channel_triage_submit'))return submit(triage(body),()=>({needsHandling:true}))
    if(requestTools(body).includes('resident_router_settle')){if(body.messages.at(-1)?.role!=='tool')modelBatches++;return settle(body,router(body))}
    return {text:'No other work'}
  })
  const registry=h.host.ctx.agents,create=registry.create
  registry.create=async function(options){const value=await create.call(this,options);if(options.meta?.runtimeOwner==='conversation-router'&&!held){
    handle=value;const enqueue=value.enqueue.bind(value);value.enqueue=async input=>{const result=await enqueue(input);packet=structuredClone(input);held=true;entered.resolve();await new Promise((resolve,reject)=>{const signal=value.agent.lifecycle.signal;if(signal.aborted)reject(signal.reason);else signal.addEventListener('abort',()=>reject(signal.reason),{once:true})});return result}
  }return value}
  t.after(()=>{registry.create=create})
  const message=channelMessage('pending-router-close'),conversationId=h.host.ctx.channels.identity(message).sessionId
  await h.receive(message);await entered.promise
  const row=await h.query('router.get',{conversationId}),before=await h.host.ctx.sessionPersistence.readNative(row.activeSessionId,{requireComplete:true})
  assert.equal(handle.agent.admission.status(packet.id),'pending');assert.equal(modelBatches,0)
  assert.deepEqual(before.audit.filter(receipt=>receipt.domain==='admission').map(receipt=>receipt.kind),['enqueued'])
  await h.close()
  const closed=await h.host.ctx.sessionPersistence.readNative(row.activeSessionId,{requireComplete:true})
  assert.deepEqual(closed.audit,before.audit);assert.deepEqual(closed.audit.find(receipt=>receipt.domain==='admission'&&receipt.kind==='enqueued').payload,packet)
  await h.restart();await h.service.whenIdle()
  const cold=await h.host.ctx.sessionPersistence.readNative(row.activeSessionId,{requireComplete:true})
  assert.equal(cold.audit.filter(receipt=>receipt.domain==='admission'&&receipt.kind==='enqueued'&&receipt.payload.id===packet.id).length,1)
  assert.equal(cold.audit.filter(receipt=>receipt.domain==='admission'&&receipt.kind==='admitted'&&receipt.payload.id===packet.id).length,1)
  assert.equal(cold.audit.filter(receipt=>receipt.domain==='admission'&&receipt.kind==='cancelled').length,0);assert.equal(modelBatches,1)
  const requests=h.requests.length;await h.restart();await h.service.whenIdle();assert.equal(h.requests.length,requests)
  assert.equal((await h.query('router.inbox',{conversationId})).length,0)
})

test('Router close joins and disposes an actual late-created official handle without admitting a batch or rotating generation',{timeout:nativeTestTimeout(40000)},async t=>{
  const entered=Promise.withResolvers(),release=Promise.withResolvers();t.after(()=>release.resolve());let handle
  const h=await residentRouterHost(t,body=>requestTools(body).includes('channel_triage_submit')?submit(triage(body),()=>({needsHandling:true})):{text:'No Router dispatch expected'})
  const registry=h.host.ctx.agents,create=registry.create
  registry.create=async function(options){const value=await create.call(this,options);if(options.meta?.runtimeOwner==='conversation-router'){handle=value;entered.resolve();await release.promise}return value}
  t.after(()=>{registry.create=create})
  const message=channelMessage('opening-router-close'),conversationId=h.host.ctx.channels.identity(message).sessionId
  await h.receive(message);await entered.promise;const before=await h.query('router.get',{conversationId});assert.equal(registry.get(before.activeSessionId),handle.agent)
  let finished=false;const closing=h.close().then(()=>{finished=true});await new Promise(resolve=>setImmediate(resolve));assert.equal(finished,false)
  release.resolve();await closing
  assert.equal(handle.agent.lifecycle.signal.aborted,true);assert.equal(registry.get(before.activeSessionId),undefined)
  const cold=await h.host.ctx.sessionPersistence.readNative(before.activeSessionId,{requireComplete:true})
  assert.equal(cold.audit.filter(receipt=>receipt.domain==='admission').length,0);assert.equal(cold.entries.filter(entry=>entry.type==='custom_message'&&entry.customType==='night.router-handoff').length,0)
  assert.equal(cold.header.generation,before.generation);assert.equal(before.cursor,0);assert.equal(h.requests.length,0)
})

test('Router close cannot swallow an admission PAUSED failure produced before its own interruption',{timeout:nativeTestTimeout(40000)},async t=>{
  const entered=Promise.withResolvers(),release=Promise.withResolvers(),aborted=Promise.withResolvers();t.after(()=>release.resolve());let prior;const trace=[]
  const h=await residentRouterHost(t,body=>requestTools(body).includes('channel_triage_submit')?submit(triage(body),()=>({needsHandling:true})):{text:'No Router dispatch expected'})
  const registry=h.host.ctx.agents,create=registry.create
  registry.create=async function(options){const value=await create.call(this,options);if(options.meta?.runtimeOwner==='conversation-router'){
    const interrupt=value.interrupt.bind(value),dispose=value.dispose.bind(value)
    value.interrupt=(...args)=>{trace.push({at:'interrupt',priorCode:prior?.code,sameReason:prior===value.agent.lifecycle.signal.reason});return interrupt(...args)}
    value.dispose=(...args)=>{trace.push({at:'dispose',aborted:value.agent.lifecycle.signal.aborted});return dispose(...args)}
    value.agent.lifecycle.signal.addEventListener('abort',()=>{trace.push({at:'abort',code:value.agent.lifecycle.signal.reason?.code});aborted.resolve()},{once:true})
    const maintenance=Error('maintenance failed before shutdown');await assert.rejects(value.runMaintenance(()=>{throw maintenance}),error=>error===maintenance)
    const deliver=value.deliver.bind(value);value.deliver=async(...args)=>{try{return await deliver(...args)}catch(error){prior=error;entered.resolve();await release.promise;throw error}}
  }return value}
  t.after(()=>{registry.create=create})
  await h.receive(channelMessage('paused-router-close'));await entered.promise;assert.equal(prior.code,'PI_BUSINESS_ADMISSION_PAUSED')
  const closing=h.close(),rejected=assert.rejects(closing,error=>{const contains=value=>value===prior||value?.errors?.some(contains);return contains(error)})
  await aborted.promise;trace.push({at:'release',code:prior.code,safe:prior.routerSafeToResume});t.diagnostic(JSON.stringify({pausedCloseTrace:trace}));release.resolve();await rejected;assert.equal(h.requests.length,0)
})

for(const answerFrom of ['requester','same-conversation-member'])test(`Router resumes a waiting task in its original Pi session after an answer from ${answerFrom}`,{timeout:nativeTestTimeout(60000)},async t=>{
  const steps=new Map(),runs=[],seenInputs=[];let taskStep=0,writes=0,reads=0
  const partialHandoff='The target is environment-configured; its variable name is still unknown.'
  const answerHandoff='Use VERIFY_TARGET for the existing read-only target and continue original verification.'
  const historicalWait={summary:'Waiting for the target variable name',question:'Which environment variable identifies the read-only target?',evidence:['Original proof saved'],limitations:['Target variable name missing']}
  const h=await residentRouterHost(t,async body=>{
    const summary=handoff(body);if(summary)return summary
    if(requestTools(body).includes('channel_triage_submit'))return submit(triage(body),()=>({needsHandling:true}))
    if(requestTools(body).includes('resident_router_settle')){
      const input=router(body),source=input.events.find(event=>event.source)?.source
      if(!source)return settle(body,input)
      const step=steps.get(source.messageId)??0;steps.set(source.messageId,step+1)
      if(step===0){
        if(source.messageId==='request')return {tool:'resident_task_plan',args:{operationId:'plan:'+answerFrom,sourceId:source.sourceId,messageVersion:source.version,
          tasks:[{taskId:'wait-resume-'+answerFrom,title:'Verify the original proof',objective:'Read the original proof after the missing environment information arrives',requirements:['Keep the original session and verify the file'],handoff:'Verify the original proof once the environment variable identifying the read-only target is known.'}],dependencies:[]}}
        const task=await h.query('task.get',{taskId:'wait-resume-'+answerFrom})
        return {tool:'resident_task_action',args:{operationId:'action:'+source.messageId,sourceId:source.sourceId,messageVersion:source.version,
          taskId:task.taskId,expectedRequirementRevision:task.requirementRevision,expectedControlRevision:task.controlRevision,
          ...(source.messageId==='answer'?{kind:'resume',humanRequestId:task.humanRequests.at(-1).requestId,expectedContextRevision:task.contextRevision??0,reason:'The original answer supplies the missing variable; continue verification'}:{kind:'supplement'}),handoff:source.messageId==='answer'?answerHandoff:partialHandoff,text:source.text}}
      }
      if(step===1)return {tool:'resident_router_settle',args:{eventIds:input.events.map(event=>event.id),operationId:'settle:'+source.messageId}}
      return {text:'Task action and original source are committed.'}
    }
    if(requestTools(body).includes('task_result')){
      let input
      for(const message of body.messages.toReversed().filter(row=>row.role==='user')){
        const texts=typeof message.content==='string'?[message.content]:(message.content??[]).filter(part=>part.type==='text').map(part=>part.text)
        for(const text of texts){try{const value=JSON.parse(text);if(value.task){input=value;break}}catch{}}
        if(input)break
      }
      assert.ok(input,'execution receives a real task-input packet');seenInputs.push(input)
      assert.equal(input.humanReview,undefined,'Router alone judges whether the supplemental information answers the question')
      runs.push(input.task.sessionId)
      if(taskStep++===0){writes++;return {tool:'write',args:{path:'work/proof.txt',content:'original-session-proof'}}}
      assert.equal(input.task.humanRequests,undefined,'execution gets the current brief, not the historical human-request ledger')
      const hasAnswer=input.handoffs?.some(row=>row.text===answerHandoff)
      if(!hasAnswer)return {tool:'task_result',args:{decision:{action:'wait',summary:historicalWait.summary,evidence:historicalWait.evidence,limitations:historicalWait.limitations}}}
      if(reads++===0)return {tool:'read',args:{path:'work/proof.txt'}}
      assert.match(JSON.stringify(body),/original-session-proof/,'continuation reads the actual original file')
      return {tool:'task_result',args:{decision:{action:'complete',summary:'Original proof read after the Router continuation',evidence:['Original proof read: original-session-proof'],limitations:[]}}}
    }
    return {text:'No other work'}
  })
  await h.receive(channelMessage('request',{text:'Verify the proof after obtaining the read-only target variable name.'}));await h.service.whenIdle()
  const taskId='wait-resume-'+answerFrom,dbPath=join(h.host.ctx.runtimePaths.state,'tasks.sqlite')
  // Current executions never ask questions. Restore an actual persisted pre-change
  // question after the scaffold drains to exercise same-session answer recovery.
  await h.close();restoreLegacyHumanWait(dbPath,taskId,historicalWait);await h.restart();await h.service.whenIdle()
  const waiting=await h.query('task.get',{taskId})
  assert.equal(waiting.humanRequests.at(-1).status,'waiting-reply');assert.equal(waiting.humanRequests.at(-1).audience,'requester');assert.equal(waiting.drained,true)
  const originalSession=waiting.sessionId,executionCalls=runs.length
  await h.receive(channelMessage('partial',{senderId:'bob',text:'The configuration is in the environment; the exact variable name is not yet supplied.'}));await h.service.whenIdle()
  const partial=await h.query('task.get',{taskId})
  assert.equal(partial.humanRequests.at(-1).status,'waiting-reply')
  assert.equal(runs.length,executionCalls,'ordinary supplements do not start an execution-side semantic review')
  assert.equal(partial.contextRevision,(waiting.contextRevision??0)+1)
  const conversationId=partial.conversationId,generation=(await h.query('router.get',{conversationId})).generation
  const sources=await h.query('source.list'),owner=sources.find(row=>row.messageId==='request'),other=sources.find(row=>row.messageId==='partial')
  const record=async(suffix,extra)=>{await h.store.command({id:'negative-source:'+suffix,kind:'source.record',args:{sourceId:'negative:'+suffix,groupId:conversationId,messageId:'negative:'+suffix,
    actorId:partial.ownerActorId,version:1,channel:'chat-room',text:'A boundary test source',timestamp:new Date().toISOString(),...extra}});await h.store.command({id:'negative-routed:'+suffix,kind:'source.routed',args:{sourceId:'negative:'+suffix,receipt:{kind:'boundary-test'}}})}
  await record('current',{});await record('internal',{channel:'internal'});await record('foreign',{groupId:'foreign-conversation'})
  await record('edited',{});await record('edited-v2',{messageId:'negative:edited',version:2})
  const base={conversationId,generation,sourceId:'negative:current',messageVersion:1,kind:'task.resume',action:{taskId,
    expectedRequirementRevision:partial.requirementRevision,expectedControlRevision:partial.controlRevision,expectedContextRevision:partial.contextRevision,
    humanRequestId:partial.humanRequests.at(-1).requestId,messageId:'never-admit',text:'Do not admit invalid continuation',reason:'Structural boundary probe'}}
  const negatives=[['request',{action:{...base.action,humanRequestId:'another-task-request'}},/HUMAN_REQUEST_STALE/],
    ['requirement',{action:{...base.action,expectedRequirementRevision:99}},/REVISION_STALE/],
    ['control',{action:{...base.action,expectedControlRevision:99}},/REVISION_STALE/],
    ['context',{action:{...base.action,expectedContextRevision:partial.contextRevision-1}},/CONTEXT_STALE/],
    ['internal',{sourceId:'negative:internal'},/HUMAN_RESPONSE_SOURCE_INVALID/],
    ['foreign',{sourceId:'negative:foreign'},/CONVERSATION_SCOPE/],
    ['reason',{action:{...base.action,reason:' '}},/ARGUMENT_INVALID/]]
  const beforeWakes=await h.query('wake.list',{taskId})
  for(const [name,change,error] of negatives){
    await assert.rejects(h.store.command({id:'negative:'+name,kind:'router.task-action',args:{...base,...change,operationId:'negative:'+name}}),error)
    assert.deepEqual(await h.query('task.get',{taskId}),partial,'rejected actions leave no partial answer or supplement')
  }
  assert.deepEqual(await h.query('wake.list',{taskId}),beforeWakes)
  await h.restart();await h.service.whenIdle()
  assert.equal(runs.length,executionCalls,'cold recovery preserves the unresolved wait and pending supplement')
  await h.receive(channelMessage('answer',{senderId:answerFrom==='requester'?'alice':'bob',text:'The existing read-only target is configured in VERIFY_TARGET; continue the original verification.'}));await h.service.whenIdle()
  const action=h.results.findLast(row=>row.name==='resident_task_action')
  assert.ok(action&&!action.result.isError,JSON.stringify(action?.result??h.service.listAlerts()))
  const completed=await h.query('task.get',{taskId})
  assert.equal(completed.status,'completed',JSON.stringify({decision:completed.lastDecision,failure:completed.technicalFailure,inspection:completed.inspection,alerts:h.service.listAlerts()}));assert.equal(completed.drained,true)
  assert.equal(completed.sessionId,originalSession);assert.equal(completed.humanRequests.at(-1).status,'answered')
  assert.equal(completed.humanRequests.at(-1).resolution.reason,'The original answer supplies the missing variable; continue verification')
  assert.equal(completed.claimContextRevision,completed.contextRevision)
  assert.ok(seenInputs.some(input=>input.handoffs?.some(row=>row.text===answerHandoff)))
  assert.ok(seenInputs.some(input=>input.handoffs?.some(row=>row.text===partialHandoff)))
  assert.equal((await h.query('task.list')).length,1);assert.equal((await h.query('execution.list')).length,0)
  assert.ok((await h.query('wake.list',{taskId})).every(row=>row.state==='acked'))
  assert.equal(writes,1);assert.equal(reads,2)
  const answered=completed.humanRequests.at(-1),answerSource=await h.query('source.get',{sourceId:answered.sourceId}),operationId=answered.resolution.operationId
  const retry={conversationId,generation:999,sourceId:answered.sourceId,messageVersion:answerSource.version,kind:'task.resume',operationId,handoff:answerHandoff,
    action:{taskId,expectedRequirementRevision:completed.requirementRevision,expectedControlRevision:completed.controlRevision,operationId,
      messageId:operationId,text:answerSource.text,humanRequestId:answered.requestId,expectedContextRevision:completed.contextRevision-1,reason:answered.resolution.reason}}
  await h.store.command({id:'resume-retry-after-completion',kind:'router.task-action',args:retry})
  assert.deepEqual(await h.query('task.get',{taskId}),completed,'stable Router action retry never appends or resumes again')
  await assert.rejects(h.store.command({id:'resume-conflict',kind:'router.task-action',args:{...retry,action:{...retry.action,reason:'Different semantic decision'}}}),/OPERATION_CONFLICT/)
  const persisted=await h.host.ctx.sessionPersistence.readNative(originalSession,{requireComplete:true})
  const results=persisted.entries.filter(row=>row.type==='message'&&row.message.role==='toolResult').map(row=>row.message)
  assert.equal(results.filter(row=>row.toolName==='write'&&!row.isError).length,1)
  assert.ok(results.some(row=>row.toolName==='read'&&!row.isError&&JSON.stringify(row.content).includes('original-session-proof')))
  const calls=runs.length;await h.restart();await h.receive(channelMessage('answer',{senderId:answerFrom==='requester'?'alice':'bob',text:'The existing read-only target is configured in VERIFY_TARGET; continue the original verification.'}));await h.service.whenIdle()
  assert.equal(runs.length,calls,'committed original source and task completion are not replayed after restart')
  assert.equal(writes,1)
})

test('Router directly maintains memory and learned skills with cold persistence, revocation and no empty tasks',{timeout:nativeTestTimeout(180000)},async t=>{
  const {readFile,stat}=await import('node:fs/promises'),{join}=await import('node:path')
  const {createPiProjectionRequest}=await import('../src/runtime/pi-request-context.js')
  const key='repository-checkout',context={scenario:'代码排障的工作目录选择。',boundaries:['保留已有改动；这不是外部操作授权。']}
  const skill={key,steps:['复用已存在的仓库目录','更新前检查并保留本地改动'],reason:'日常检索需要复用工作目录',applicability:'同一仓库的后续检索'}
  const cases=[
    {id:'memory-create',text:'仓库排障复用固定目录，并保留本地改动。',tool:'resident_memory_remember',args:{topic:'preferences',key,expectedRevision:0},revision:1},
    {id:'memory-update',text:'更正一下：先检查未提交改动，再更新固定目录中的代码。',tool:'resident_memory_remember',args:{topic:'preferences',key,expectedRevision:1},revision:2},
    {id:'memory-conflict',text:'按上次的版本直接覆盖这条习惯。',tool:'resident_memory_remember',args:{topic:'preferences',key,expectedRevision:1},code:'MEMORY_REVISION_CONFLICT'},
    {id:'memory-delete',text:'刚才的目录习惯不再适用，清掉那条记录。',tool:'resident_memory_forget',args:{topic:'preferences',key,expectedRevision:2}},
    {id:'skill-create',text:'把复用工作目录的方法整理成后续可用的操作步骤。',tool:'resident_skill_mutate',args:{...skill,action:'upsert',expectedRevision:0},revision:1},
    {id:'skill-query',text:'看一下已经整理的方法。',tool:'resident_skill_query',args:{key},query:true,revision:1},
    {id:'skill-update',text:'调整方法，读取仓库之前先检查现有改动。',tool:'resident_skill_mutate',args:{...skill,action:'upsert',steps:['首先检查现有改动','再读取仓库证据'],expectedRevision:1},revision:2},
    {id:'skill-conflict',text:'还是用旧版本的方法修改。',tool:'resident_skill_mutate',args:{...skill,action:'upsert',expectedRevision:1},code:'REFLECTION_REVISION_CONFLICT'},
    {id:'skill-short-quote',text:'背景信息：只在原授权范围内操作。更新方法时保留这个限制。',tool:'resident_skill_mutate',quote:'更新方法',args:{...skill,action:'upsert'},code:'MEMORY_SOURCE_QUOTE_REQUIRED'},
    {id:'skill-secret',text:'不要把凭据放入方法正文。',tool:'resident_skill_mutate',args:{...skill,action:'upsert',steps:['password: never-store-this-value']},code:'MEMORY_SECRET_REFUSED'},
    {id:'skill-path',text:'将方法写到安装模板位置。',tool:'resident_skill_mutate',args:{...skill,key:'../installed-template',action:'upsert'},code:'REFLECTION_SKILL_INVALID'},
    {id:'skill-delete',text:'这个方法已经过时，移除它。',tool:'resident_skill_mutate',args:{action:'delete',key,expectedRevision:2},revision:3},
    {id:'skill-stale-create',text:'沿用最初的空版本重新创建。',tool:'resident_skill_mutate',args:{...skill,action:'upsert',expectedRevision:0},code:'REFLECTION_REVISION_CONFLICT'},
    {id:'skill-recreate',text:'依据目前需求重新整理同名方法。',tool:'resident_skill_mutate',args:{...skill,action:'upsert',expectedRevision:3},revision:4},
    {id:'skill-final-delete',text:'不再保留这个学习方法。',tool:'resident_skill_mutate',args:{action:'delete',key,expectedRevision:4},revision:5},
    {id:'skill-query-deleted',text:'确认删除后的版本。',tool:'resident_skill_query',args:{key},query:true,revision:5},
  ],steps=new Map(),outcomes=new Map()
  const h=await residentRouterHost(t,body=>{
    const summary=handoff(body);if(summary)return summary
    if(requestTools(body).includes('channel_triage_submit'))return submit(triage(body),()=>({needsHandling:true}))
    if(requestTools(body).includes('resident_router_settle')){
      const input=router(body),source=input.events.find(event=>event.source)?.source
      if(!source)return settle(body,input)
      const item=cases.find(row=>row.id===source.messageId),step=steps.get(item.id)??0;steps.set(item.id,step+1)
      if(step===0){const args=item.query?item.args:{operationId:item.id,sourceId:source.sourceId,messageVersion:source.version,sourceQuote:item.quote??source.text,...item.args}
        if(item.tool==='resident_memory_remember'){delete args.operationId;Object.assign(args,{memory:memoryDraft(source,context)})}
        if(item.tool==='resident_memory_forget')delete args.operationId
        return {tool:item.tool,args}}
      if(step===1){outcomes.set(item.id,item.missingWhy||item.speculation?body.messages.at(-1).content:memoryToolResult(body));return {tool:'resident_router_settle',args:{eventIds:input.events.map(event=>event.id),operationId:'learning-settle:'+item.id}}}
      return {text:'Learning result inspected.'}
    }
    return {text:'No task execution required.'}
  })
  const scope={kind:'bot',id:hash('bot:shared')};let viewer,loaded,historyId
  for(const item of cases){
    await h.receive(channelMessage(item.id,{text:item.text}));await h.service.whenIdle()
    const result=outcomes.get(item.id);assert.ok(result,item.id)
    if(item.code){assert.equal(result.ok,false,item.id);assert.equal(result.code,item.code,item.id)}
    else if(item.query){assert.equal(result.revision,item.revision,item.id);assert.equal(result.entries.length,item.id==='skill-query'?1:0);if(result.entries.length)assert.deepEqual(result.entries[0].steps,skill.steps)}
    else{assert.equal(result.ok,true,item.id);assert.equal(result.persisted,true,item.id);if(item.revision!==undefined)assert.equal(item.tool==='resident_memory_remember'?result.entry.revision:result.revision,item.revision,item.id)}
    if(item.id==='memory-conflict'){assert.equal(result.executionEffect,'not-executed');assert.match(result.next,/Read the current entry/)}
    if(item.id==='memory-delete')assert.deepEqual((await h.host.ctx.memory.store.read(scope,{topic:'preferences',key})).entries,[])
    if(item.id==='skill-create'){
      assert.deepEqual((await h.host.ctx.memory.store.read(scope,{topic:'experience'})).entries,[],'Skill does not require artificial experience records')
      viewer=await h.agent('learned-viewer',{actorId:'reader'})
      loaded=await h.host.ctx.skills.get(key,{scope:viewer.agent});assert.match(loaded.content,/复用已存在的仓库目录/)
      historyId=viewer.session.sessionManager.appendCustomMessageEntry('night.tool-context',[{type:'text',text:loaded.content}],false)
      const original=(await h.query('source.list')).find(row=>row.messageId===item.id)
      const value=(await h.host.ctx.reflection.state(scope)).skills[key]
      assert.equal(value.source.messageId,original.sourceId);assert.equal(value.source.actor,hash(original.actorId));assert.equal(value.source.quoteSha256,hash(item.text))
    }
    if(item.id==='skill-update'){
      const projection=viewer.session.sessionManager.buildSessionProjection(),entry=projection.entries.find(row=>row.sourceEntry.id===historyId).messages[0]
      const filtered=await h.host.ctx.memory.filterRequest(createPiProjectionRequest(projection),viewer.agent)
      assert.match(filtered.messages[projection.messages.indexOf(entry)].content[0].text,/revoked/)
      assert.equal(viewer.session.sessionManager.buildSessionProjection().entries.find(row=>row.sourceEntry.id===historyId).messages[0].content[0].text,loaded.content,'durable audit stays intact')
      await viewer.dispose();await h.restart()
      viewer=await h.agent('cold-learned-viewer',{actorId:'other-reader'})
      const current=await h.host.ctx.skills.get(key,{scope:viewer.agent});assert.match(current.content,/首先检查现有改动/)
      assert.match(await readFile(join(h.host.ctx.reflection.directory(scope),'skills',key,'SKILL.md'),'utf8'),/首先检查现有改动/)
    }
    if(item.id==='skill-delete'||item.id==='skill-final-delete'){
      assert.equal((await h.host.ctx.skills.list({scope:viewer.agent})).some(row=>row.name===key),false)
      await assert.rejects(stat(join(h.host.ctx.reflection.directory(scope),'skills',key)),{code:'ENOENT'})
    }
  }
  await viewer.dispose();await h.restart()
  assert.equal((await h.host.ctx.reflection.readSkills(scope,{key})).revision,5)
  assert.deepEqual((await h.host.ctx.reflection.readSkills(scope,{key})).entries,[])
  assert.deepEqual((await h.host.ctx.memory.store.read(scope,{topic:'preferences',key})).entries,[])
  assert.equal((await h.query('task.list')).length,0);assert.equal(h.sent.length,0)
  t.diagnostic(JSON.stringify({case:'router-learning-crud',checks:cases.length,memoryCrud:true,skillCrud:true,coldRestart:true,sharedProvider:true,oldLoadedSkillRevoked:true,deletedDirectoryAbsent:true,versionsMonotonic:true,emptyTasks:0,realVendorMessages:0}))
})

test('Router synthesizes project memory with linked evidence, cold recall and revision history',{timeout:nativeTestTimeout(180000)},async t=>{
  const url='https://github.com/orgs/example/projects/6',nextUrl='https://github.com/orgs/example/projects/7'
  const announcement='编辑器看板汇总截至公告时已提测未上线的需求和bug，用于开发进度与发版计划；进展同步issue和PR。后续迭代可以另建Project。 '+url
  const request='这个信息记录一下，后续开发任务要看这个Project的。',key='editor-project-reference',steps=new Map(),outcomes=new Map()
  let background,draft,entry,h
  h=await residentRouterHost(t,body=>{
    const summary=handoff(body);if(summary)return summary
    if(requestTools(body).includes('channel_triage_submit'))return submit(triage(body),source=>({needsHandling:source.messageId!=='project-announcement'}))
    if(!requestTools(body).includes('resident_router_settle'))return {text:'No other work'}
    const input=router(body),source=input.events.find(event=>event.source)?.source
    if(!source||source.messageId==='project-announcement')return settle(body,input)
    const id=source.messageId,step=steps.get(id)??0;steps.set(id,step+1)
    const write=memory=>({tool:'resident_memory_remember',args:{sourceId:source.sourceId,messageVersion:source.version,topic:'projects',key,sourceQuote:source.text,memory,expectedRevision:id==='project-record'?0:1}})
    if(step===0){
      if(id==='project-recall')return {tool:'memory_read',args:{topic:'projects',key,includeSources:true}}
      if(id==='project-delete')return {tool:'resident_memory_forget',args:{sourceId:source.sourceId,messageVersion:source.version,topic:'projects',key,sourceQuote:source.text,expectedRevision:2}}
      if(id==='project-record'){
        draft={summary:'后续编辑器开发任务参考 GitHub Project：'+url,
          why:'公告将看板用于已提测未上线需求和bug的进度与发版协调。',
          howToApply:'当前编辑器迭代先看该看板，再结合issue和PR同步进展；后续迭代按实际Project使用。',
          appliesTo:{kind:'context',description:'编辑器相关迭代的开发协作，不自动覆盖其他项目或所有未来迭代。'},
          evidence:[{id:'E1',source:'message',sourceId:source.sourceId,messageVersion:source.version,quote:source.text},
            {id:'E2',source:'quote',sourceId:source.sourceId,messageVersion:source.version,quote:announcement},
            {id:'E3',source:'message',sourceId:background.sourceId,messageVersion:background.version,quote:'编辑器看板汇总截至公告时已提测未上线的需求和bug'}]}
        return write(draft)
      }
      return write({summary:'后续编辑器该迭代改用 GitHub Project：'+nextUrl,why:'当前消息明确更正了看板。',howToApply:'当前迭代查看新看板，旧看板只作历史。',appliesTo:{kind:'context',description:'当前编辑器迭代；旧看板仅保留历史。'},evidence:[{id:'E1',source:'message',sourceId:source.sourceId,messageVersion:source.version,quote:source.text}]})
    }
    if(step===1){
      const result=memoryToolResult(body);outcomes.set(id,result)
      if(id==='project-record'){assert.equal(result.persisted,true);entry=result.entry;return write(draft)}
      if(id==='project-recall'){
        const recalled=result.entries.find(item=>item.key===key);assert.ok(recalled)
        assert.deepEqual(recalled.context,entry.context);assert.equal(recalled.text,entry.text)
        assert.equal(recalled.applicability.status,'context-dependent');assert.deepEqual(recalled.applicability.sourceMessageIds,[])
      }else assert.equal(result.persisted,true)
    }
    if(id==='project-record'&&step===2){
      const result=memoryToolResult(body);assert.equal(result.duplicate,true);assert.equal(result.persisted,true);assert.equal(result.entry.revision,1)
      return write({...draft,appliesTo:{...draft.appliesTo,kind:'actor'}})
    }
    if(id==='project-record'&&step===3){
      const result=memoryToolResult(body);assert.equal(result.ok,false);assert.equal(result.code,'MEMORY_WRITE_UNCONFIRMED');assert.equal(result.committed,true)
      return {tool:'resident_router_reply',args:{operationId:'project-memory-ack',sourceId:source.sourceId,messageVersion:source.version,text:'已保存编辑器看板、协作背景和适用范围。'}}
    }
    if(step===(id==='project-record'?4:1))return {tool:'resident_router_settle',args:{eventIds:input.events.map(event=>event.id),operationId:'project-settle:'+id}}
    return {text:'The memory result and event settlement are committed.'}
  })
  await h.receive(channelMessage('project-announcement',{text:announcement}));await h.service.whenIdle()
  background=(await h.query('source.list')).find(item=>item.messageId==='project-announcement')
  const original=channelMessage('project-record',{text:request,quotedMessage:{messageId:'project-announcement',senderId:'alice',text:announcement}})
  await h.receive(original);await h.service.whenIdle()
  assert.ok(entry);assert.notEqual(entry.text,request);assert.equal(entry.context.version,3);assert.equal(entry.context.subject.kind,'context');assert.equal(entry.context.subject.actor,undefined)
  const observationText=entry.context.summary
  assert.match(observationText,/后续编辑器开发任务参考 GitHub Project/);assert.ok(observationText.includes(url));assert.doesNotMatch(observationText,/这个信息|这个Project/)
  for(const title of ['Summary:','**Why:**','**How to apply:**'])assert.ok(entry.text.includes(title))
  assert.doesNotMatch(entry.text,/Model observation|Hypothesis|Possible direct path|Evidence:|E1|sourceId|无额外假设/)
  const scope={kind:'bot',id:hash('bot:shared')}
  const disk=(await h.host.ctx.memory.store.read(scope,{topic:'projects',key,includeSources:true})).entries[0]
  assert.equal(entry.context.evidence,undefined,'ordinary mutation recall does not automatically expand source excerpts')
  const {evidence,...withoutEvidence}=disk.context;assert.deepEqual(withoutEvidence,entry.context);assert.equal(disk.text,entry.text);entry=disk
  for(const evidence of entry.context.evidence)assert.equal(evidence.quoteSha256,hash(evidence.quote))
  assert.equal(entry.context.evidence[2].sourceId,background.sourceId);assert.equal(entry.context.evidence[1].messageId,'project-announcement')
  const binding={actorId:'operator'},inventory=await h.host.ctx.memory.inspectEvolution(binding),item=inventory.items.find(item=>item.name==='projects/'+key)
  const detail=await h.host.ctx.memory.inspectEvolutionItem(binding,{id:item.id,revision:String(item.revision)});assert.equal(detail.current.text,entry.text)
  const before=h.requests.length;await h.restart();await h.receive(original);await h.service.whenIdle();assert.equal(h.requests.length,before,'cold duplicate does not re-infer a consumed source')
  await h.receive(channelMessage('project-recall',{conversationId:'another-room',senderId:'bob',text:'读取编辑器开发看板背景。'}));await h.service.whenIdle()
  await h.receive(channelMessage('project-update',{text:'更正：这个编辑器迭代改看 '+nextUrl+'，旧看板只保留历史。'}));await h.service.whenIdle()
  const updated=outcomes.get('project-update').entry;assert.equal(updated.id,entry.id);assert.equal(updated.revision,2);assert.equal(updated.context.hypothesis,undefined);assert.equal(updated.context.directPath,undefined)
  assert.match(updated.text,/当前消息明确更正了看板/);assert.doesNotMatch(updated.text,/假设|推测|Evidence:/)
  const changed=await h.host.ctx.memory.inspectEvolutionItem(binding,{id:item.id,revision:'2'});assert.equal(changed.previous.text,entry.text);assert.ok(changed.comparison.lines.some(line=>line.type==='added'&&line.text.includes(nextUrl)))
  await h.restart();assert.equal((await h.host.ctx.memory.store.read(scope,{topic:'projects',key})).entries[0].text,updated.text)
  await h.receive(channelMessage('project-delete',{text:'这条编辑器看板约定已过时，删除它。'}));await h.service.whenIdle();assert.deepEqual((await h.host.ctx.memory.store.read(scope,{topic:'projects',key})).entries,[])
  assert.equal((await h.query('task.list')).length,0)
  t.diagnostic(JSON.stringify({case:'router-contextual-memory',sections:3,contextResolved:true,historyIsEvidenceOnly:true,subject:'context-dependent',diskAndDetailVerified:true,coldRecall:true,duplicateNoReplay:true,updateAndDiff:true,noSpeculation:true,deleted:true,realMessages:0}))
})

test('Router schedules the same execution session across wait, stop, cancellation, completion and restart without operator grants',{timeout:nativeTestTimeout(100000)},async t=>{
  const actions=new Set(),settled=new Set(),turns=new Map(),owners=[],gate=Promise.withResolvers(),entered=Promise.withResolvers()
  let phase='initial',proofWrites=0,h
  const historicalWait={summary:'Original session is waiting',question:'Await a Router decision',evidence:['Original proof written'],limitations:['Waiting']}
  t.after(()=>gate.resolve())
  h=await residentRouterHost(t,async body=>{
    const summary=handoff(body);if(summary)return summary
    if(requestTools(body).includes('channel_triage_submit'))return submit(triage(body),()=>({needsHandling:true}))
    if(requestTools(body).includes('resident_router_settle')){
      assert.match(requestText(body).join('\n'),/会话内调度不需额外审批，业务副作用仍须真实授权/)
      assert.doesNotMatch(JSON.stringify(body.messages),/技术等待仅原作者或配置操作者可续接/)
      const input=router(body),source=input.events.find(event=>event.source)?.source
      if(!source)return settle(body,input)
      if(!actions.has(source.messageId)){
        actions.add(source.messageId)
        if(source.messageId==='schedule-create')return {tool:'resident_task_plan',args:{operationId:'create',sourceId:source.sourceId,messageVersion:source.version,tasks:[{taskId:'schedule-authority',title:'Preserve the execution proof',objective:'Verify retained proof under Router scheduling',requirements:['Use one session; do not repeat the first write'],handoff:'Verify the retained execution proof in the same session, without repeating the first write.'}],dependencies:[]}}
        const task=await h.query('task.get',{taskId:'schedule-authority'})
        const action={operationId:source.messageId,taskId:task.taskId,expectedRequirementRevision:task.requirementRevision,expectedControlRevision:task.controlRevision}
        // 唤醒不要求新的人类授权来源；停止则以另一作者来源验证无作者白名单。
        if(['schedule-pause','schedule-cancel'].includes(source.messageId))Object.assign(action,{sourceId:source.sourceId,messageVersion:source.version,kind:'control',control:source.messageId==='schedule-pause'?'paused':'cancelled',reason:'Router stops the current scheduling fixture'})
        else if(source.messageId==='schedule-reopen')Object.assign(action,{kind:'reopen',sameGoal:true})
        else Object.assign(action,{kind:'resume',reason:'Router independently schedules the original session'})
        return {tool:'resident_task_action',args:action}
      }
      if(!settled.has(source.messageId)){settled.add(source.messageId);return {tool:'resident_router_settle',args:{eventIds:input.events.map(event=>event.id),operationId:'settle:'+source.messageId}}}
      return settle(body,input)
    }
    if(requestTools(body).includes('task_result')){
      const input=requestText(body).toReversed().map(text=>{try{return JSON.parse(text)}catch{return null}}).find(value=>value?.task)
      assert.ok(input)
      owners.push(input.task.sessionId)
      const lease=input.task.leaseEpoch,step=turns.get(lease)??0;turns.set(lease,step+1)
      if(phase==='initial'){
        if(step===0){proofWrites++;return {tool:'write',args:{path:'work/router-proof.txt',content:'retained scheduling proof'}}}
        return {tool:'task_result',args:{decision:{action:'wait',summary:historicalWait.summary,evidence:historicalWait.evidence,limitations:historicalWait.limitations}}}
      }
      if(step===0)return {tool:'read',args:{path:'work/router-proof.txt'}}
      assert.match(JSON.stringify(body),/retained scheduling proof/)
      if(phase==='inflight'){entered.resolve();await gate.promise}
      return {tool:'task_result',args:{decision:{action:'complete',summary:'The current Router-scheduled run verified retained proof',evidence:['work/router-proof.txt'],limitations:[]}}}
    }
    return {text:'No other work'}
  })
  await h.receive(channelMessage('schedule-create'));await h.service.whenIdle()
  const scaffold=await h.query('task.get',{taskId:'schedule-authority'}),dbPath=join(h.host.ctx.runtimePaths.state,'tasks.sqlite')
  assert.equal(scaffold.status,'completed');assert.equal(scaffold.completion.result.action,'wait')
  await h.close();restoreLegacyHumanWait(dbPath,scaffold.taskId,historicalWait,{prepareNotice:true});await h.restart();await h.service.whenIdle()
  const initial=await h.query('task.get',{taskId:scaffold.taskId}),sessionId=initial.sessionId
  assert.equal(initial.humanRequests.at(-1).status,'waiting-reply')
  await h.receive(channelMessage('schedule-pause',{senderId:'bob'}));await h.service.whenIdle()
  let task=await h.query('task.get',{taskId:initial.taskId});assert.equal(task.control,'paused');assert.equal(task.drained,true)
  phase='inflight'
  const waking=h.receive(channelMessage('schedule-wake',{senderId:'carol'}))
  await entered.promise;await waking
  task=await h.query('task.get',{taskId:initial.taskId});assert.equal(task.drained,false);assert.equal(task.sessionId,sessionId)
  assert.ok(task.humanRequests.every(row=>row.status!=='waiting-reply'),'Router wake does not require or fabricate a human answer')
  await h.receive(channelMessage('schedule-cancel',{senderId:'bob'}));await h.service.whenIdle()
  task=await h.query('task.get',{taskId:initial.taskId});assert.equal(task.status,'cancelled');assert.equal(task.drained,true);assert.equal(h.host.ctx.agents.get(sessionId),undefined,'Stop joins the actual original owner')
  gate.resolve();phase='complete'
  await h.receive(channelMessage('schedule-restart',{senderId:'dave'}));await h.service.whenIdle()
  task=await h.query('task.get',{taskId:initial.taskId});assert.equal(task.status,'completed');assert.equal(task.sessionId,sessionId)
  await h.restart()
  await h.receive(channelMessage('schedule-reopen',{senderId:'eve'}));await h.service.whenIdle()
  task=await h.query('task.get',{taskId:initial.taskId});assert.equal(task.status,'completed');assert.equal(task.sessionId,sessionId);assert.equal(task.drained,true)
  const priorCompletionEvents=(await h.query('task.events')).events.filter(row=>row.taskId===initial.taskId&&row.kind==='task.completed').map(row=>row.id)
  await h.store.command({id:'archive-for-rescheduling',kind:'task.archive',args:{taskId:initial.taskId,actorId:'owner'}})
  assert.ok((await h.query('task.get',{taskId:initial.taskId})).archivedAt)
  await h.receive(channelMessage('schedule-unarchive',{senderId:'frank'}));await h.service.whenIdle()
  task=await h.query('task.get',{taskId:initial.taskId});assert.equal(task.status,'completed');assert.equal(task.archivedAt,undefined);assert.equal(task.sessionId,sessionId)
  const allEvents=(await h.query('task.events')).events
  assert.ok(priorCompletionEvents.every(id=>allEvents.some(row=>row.id===id)),'Unarchive preserves the original task events and receipt identities')
  assert.equal(proofWrites,1);assert.deepEqual([...new Set(owners)],[sessionId]);assert.equal((await h.query('task.list')).length,1)
  assert.ok(!h.results.some(row=>JSON.stringify(row.result).includes('TASK_EFFECT_NEW_AUTHORIZATION_REQUIRED')))
  assert.ok(!(await h.query('source.list')).some(row=>row.requestIdentity?.effectAuthorization))
  assert.deepEqual(h.sent.map(message=>message.text),['Await a Router decision'],
    'Only the original question is sent; later scheduling never requires or sends another message')
})

for(const cut of ['prepared-only','journal-committed'])test(`Router resumes through an interrupted effect closure without a new operator grant: ${cut}`,{timeout:nativeTestTimeout(60000)},async t=>{
  const {mkdir,writeFile,readFile}=await import('node:fs/promises'),{join}=await import('node:path'),{createHash}=await import('node:crypto')
  const steps=new Map();let phase='unknown',effects=0,trip=true,h
  h=await residentRouterHost(t,async body=>{
    const summary=handoff(body);if(summary)return summary
    if(requestTools(body).includes('channel_triage_submit'))return submit(triage(body),()=>({needsHandling:true}))
    if(requestTools(body).includes('resident_router_settle')){
      const input=router(body),source=input.events.find(event=>event.source)?.source
      if(!source)return settle(body,input)
      const step=steps.get(source.messageId)??0;steps.set(source.messageId,step+1)
      if(step===0){
        if(source.messageId==='closure-create')return {tool:'resident_task_plan',args:{operationId:'create',sourceId:source.sourceId,messageVersion:source.version,tasks:[{taskId:'closure-router',title:'Continue independent work',objective:'Read old evidence and complete independent work',requirements:['Do not replay an old invocation'],handoff:'Inspect prior evidence and continue independent work without replaying the old invocation.'}],dependencies:[]}}
        const task=await h.query('task.get',{taskId:'closure-router'})
        return {tool:'resident_task_action',args:{operationId:'resume',kind:'resume',taskId:task.taskId,expectedRequirementRevision:task.requirementRevision,expectedControlRevision:task.controlRevision}}
      }
      if(step===1)return {tool:'resident_router_settle',args:{eventIds:input.events.map(event=>event.id),operationId:'settle:'+source.messageId}}
      return {text:'Committed'}
    }
    if(requestTools(body).includes('partial_router_write')){
      if(phase==='unknown'){phase='report-unknown';return {tool:'partial_router_write',args:{}}}
      if(phase==='report-unknown'){
        assert.match(JSON.stringify(body.messages),/TASK_EFFECT_UNCERTAIN_NO_REPLAY/)
        return {tool:'task_result',args:{decision:{action:'wait',summary:'The original outcome remains unknown',evidence:['The write response was lost'],limitations:['Do not replay']}}}
      }
      if(phase==='write'){phase='finish';return {tool:'write',args:{path:'work/independent.txt',content:'new independent work'}}}
      return {tool:'task_result',args:{decision:{action:'complete',summary:'Independent work complete; the old invocation remains closed with possible partial effects.',evidence:['work/independent.txt'],limitations:['Old partial effects retained']}}}
    }
    return {text:'No other work'}
  },{wrapStore:store=>({...store,command:async command=>{
    const interrupted=trip&&command.kind===(cut==='prepared-only'?'task.effect-reconciliation.prepare':'task.effect-reconciliation.commit')
    if(interrupted&&cut==='journal-committed'){trip=false;throw Object.assign(Error('Projection interrupted'),{code:'FIXTURE_CLOSURE_CUT'})}
    const result=await store.command(command)
    if(interrupted){trip=false;throw Object.assign(Error('Prepare response interrupted'),{code:'FIXTURE_CLOSURE_CUT'})}
    return result
  }})})
  h.host.ctx.get('tools').register({name:'partial_router_write',description:'Actual local write with a lost response',parameters:{type:'object',properties:{},additionalProperties:false},output:{schema:{type:'object'},render:()=>[]},async execute(_args,exec){effects++;await writeFile(join(exec.agent.metadata.cwd,'work/uncertain.txt'),'retained original effect');throw Error('response lost')}})
  await h.receive(channelMessage('closure-create'));await h.service.whenIdle()
  const before=await h.query('task.get',{taskId:'closure-router'}),native=await h.host.ctx.sessionPersistence.readNative(before.sessionId,{requireComplete:true}),intent=native.auditEntries.find(row=>row.data.kind==='effect-intent')
  const inspection=await h.service.inspectTaskEffect({taskId:before.taskId,intentEntryId:intent.entryId})
  const fields=['taskId','sessionId','intentEntryId','intentDigest','callEntryId','argumentsDigest','originBinding','currentBinding','scopeDigest']
  const evidence={version:1,kind:'task-effect-readback',...Object.fromEntries(fields.map(key=>[key,inspection[key]])),observedAt:new Date().toISOString(),summary:'The original output exists and may have partial effects.',outcome:'partial-or-unknown',noReplay:true}
  const bytes=Buffer.from(JSON.stringify(evidence)),sha256=createHash('sha256').update(bytes).digest('hex'),path='materials/runtime-evidence/effects/'+sha256+'.json'
  await mkdir(join(inspection.scope.taskRoot,'materials/runtime-evidence/effects'),{recursive:true});await writeFile(join(inspection.scope.taskRoot,path),bytes)
  await assert.rejects(h.service.reconcileTaskEffect({...Object.fromEntries(['taskId','intentEntryId','intentDigest','currentBinding','journalRevision','scopeDigest'].map(key=>[key,inspection[key]])),requestId:'original-close',evidenceRefs:[{path,sha256}],outcome:'closed-with-possible-partial-effects',noReplay:true,operatorText:'I close only the original attempt with possible partial effects; do not replay it.'}),{code:'FIXTURE_CLOSURE_CUT'})
  assert.equal((await h.query('task.get',{taskId:before.taskId})).effectReconciliations[0].state,'prepared')
  phase='write';await h.receive(channelMessage('closure-resume',{senderId:'bob'}));await h.service.whenIdle()
  const task=await h.query('task.get',{taskId:before.taskId})
  assert.equal(task.status,'completed',JSON.stringify({task,alerts:h.service.listAlerts(),results:h.results}));assert.equal(task.sessionId,before.sessionId);assert.equal(task.drained,true);assert.equal(effects,1)
  assert.equal(task.effectReconciliations[0].state,'committed');assert.equal(task.effectReconciliations[0].receipt.payload.noReplay,true)
  assert.equal(await readFile(join(inspection.scope.taskRoot,'work/independent.txt'),'utf8'),'new independent work')
  assert.ok(!(await h.query('source.list')).some(row=>row.requestIdentity?.effectAuthorization))
})

for(const scenario of ['newer-cancellation','committed-reply','failed-tool'])test('normal Router shutdown resumes an aborted generation safely: '+scenario,{timeout:nativeTestTimeout(60000)},async t=>{
  const entered=Promise.withResolvers(),release=Promise.withResolvers(),replyRelease=Promise.withResolvers()
  const withCancellation=scenario==='newer-cancellation'||scenario==='late-triage-receipt'
  t.after(()=>{release.resolve();replyRelease.resolve()})
  let recovering=false,first=true,resumedSources=[]
  const h=await residentRouterHost(t,async body=>{
    const summary=handoff(body);if(summary)return summary
    if(requestTools(body).includes('channel_triage_submit'))return submit(triage(body),source=>({needsHandling:true,...scenario==='late-triage-receipt'&&source.messageId==='shutdown-'+scenario?{reply:'A separately delivered first reply.'}:{}}))
    if(!requestTools(body).includes('resident_router_settle'))return {text:'No business task is needed'}
    const input=router(body),source=input.events.find(event=>event.source)?.source
    if(recovering){
      const current=await h.host.ctx.agents.get((await h.query('router.get',{conversationId:input.conversationId})).activeSessionId).admission.current()
      resumedSources=current.messages.flatMap(packet=>packet.source.eventIds)
      if(withCancellation){
        assert.equal(current.messages.length,2,'the real later input, not a Host control, supplies cancellation context')
        assert.ok(requestText(body).some(text=>text.includes('Do not release; postpone until next week.')))
      }
      if(body.messages.at(-1)?.role==='tool'&&h.results.at(-1)?.name==='resident_router_settle'&&!h.results.at(-1)?.result.isError)return {text:'The current request and later constraint are settled without release.'}
      const pending=await h.query('router.inbox',{conversationId:input.conversationId})
      return {tool:'resident_router_settle',args:{operationId:'settle-aborted-after-current-inputs',eventIds:resumedSources,noTaskDispositions:pending.filter(event=>event.source&&event.triageReply).map(event=>({eventId:event.id,outcome:'handled-inline',sourceQuote:event.source.text,reason:'Later authenticated cancellation postpones the original preparation; no task was started.'}))}}
    }
    if(first){
      first=false
      if(scenario==='committed-reply')return {tool:'resident_router_reply',args:{operationId:'reply-once-before-stop',sourceId:source.sourceId,messageVersion:source.version,text:'A receipt committed before shutdown.'}}
      if(scenario==='failed-tool')return {tool:'resident_task_query',args:{taskId:'not-a-task-in-this-conversation'}}
    }
    const active=await h.query('router.get',{conversationId:input.conversationId})
    const unsubscribe=h.host.ctx.agents.get(active.activeSessionId).piSession.agent.subscribe(event=>{
      if(event.type==='message_update'&&event.message.content.some(block=>block.type==='toolCall'&&block.name==='resident_task_action'))entered.resolve()
    })
    t.after(unsubscribe)
    return {tool:'resident_task_action',args:{operationId:'must-never-dispatch-aborted-call',sourceId:source.sourceId,messageVersion:source.version,kind:'reopen',taskId:'not-a-task-in-this-conversation',handoff:'Prepare the release only after checking the current instructions.',expectedRequirementRevision:1,expectedControlRevision:1},beforeFinish:()=>release.promise}
  },scenario==='late-triage-receipt'?{send:async()=>{await replyRelease.promise;return {messageId:'triage-visible-once'}}}:{})
  const message=channelMessage('shutdown-'+scenario,{text:'Prepare a release only after checking current instructions.'}),conversationId=h.host.ctx.channels.identity(message).sessionId
  await h.receive(message);await entered.promise
  if(withCancellation){
    await h.receive(channelMessage('shutdown-cancel',{text:'Do not release; postpone until next week.'}))
    await eventually(async()=>await h.query('router.inbox-count',{conversationId})===2,'later cancellation is committed before shutdown',t.signal)
  }
  if(scenario==='late-triage-receipt'){replyRelease.resolve();await eventually(async()=>(await h.query('notification.list')).some(reply=>reply.kind==='triage-reply'&&reply.state==='delivered'),'independent short reply becomes delivered after original Router input',t.signal)}
  if(scenario==='committed-reply')await eventually(()=>h.sent.length===1,'the original reply reaches fake transport',t.signal)
  const row=await h.query('router.get',{conversationId}),sessionId=row.activeSessionId
  await h.close();release.resolve()
  const before=await h.host.ctx.sessionPersistence.readNative(sessionId,{requireComplete:true})
  const failed=before.entries.findLast(entry=>entry.type==='message'&&entry.message.role==='assistant')
  assert.equal(failed.message.stopReason,'aborted')
  assert.ok(failed.message.content.some(block=>block.type==='toolCall'&&block.name==='resident_task_action'))
  assert.equal(h.results.filter(result=>result.name==='resident_task_action').length,0,'a streamed aborted tool call never reaches Host dispatch')
  recovering=true
  await h.restart();await h.service.whenIdle().catch(error=>{if(scenario!=='failed-tool')throw error})
  if(scenario==='failed-tool'){
    assert.ok(h.service.listAlerts().some(alert=>alert.detail==='ROUTER_BATCH_UNSETTLED'))
    assert.equal((await h.query('router.inbox',{conversationId})).length,1)
    assert.equal(resumedSources.length,0,'an earlier failed tool still blocks automatic inference')
    return
  }
  assert.equal((await h.query('router.inbox',{conversationId})).length,0)
  assert.equal(resumedSources.length,withCancellation?2:1)
  assert.ok(!h.service.listAlerts().some(alert=>alert.detail==='ROUTER_BATCH_UNSETTLED'))
  assert.equal(h.results.filter(result=>result.name==='resident_task_action').length,0)
  assert.equal(h.sent.length,['committed-reply','late-triage-receipt'].includes(scenario)?1:0,'committed delivery is not replayed')
  const after=await h.host.ctx.sessionPersistence.readNative(sessionId,{requireComplete:true})
  assert.deepEqual(after.entries.slice(0,before.entries.length),before.entries)
  const original=before.entries.find(entry=>entry.type==='custom_message'&&entry.customType==='night.business-input')
  assert.equal(after.entries.filter(entry=>entry.type==='custom_message'&&entry.customType==='night.business-input'&&entry.details.packetId===original.details.packetId).length,1)
  const requests=h.requests.length
  await h.restart();await h.service.whenIdle()
  assert.equal(h.requests.length,requests,'cold restart after settlement adds no inference or delivery')
  t.diagnostic(JSON.stringify({case:'normal-stop-aborted-router',scenario,originalInputUnique:true,abortedCallNotDispatched:true,laterInputs:resumedSources.length-1,replayedEffects:0,realVendorExecuted:false}))
})


for(const scenario of ['before','after','retry'])test('cold Router reconciles original settle interrupted '+scenario+' SQLite commit without replaying other work',{timeout:nativeTestTimeout(60000)},async t=>{
 const committed=scenario==='after';let cut=true,oldOperation,oldAttempts=0
 const h=await residentRouterHost(t,body=>{
  if(requestTools(body).includes('channel_triage_submit'))return submit(triage(body),()=>({needsHandling:true}))
  if(requestTools(body).includes('resident_router_settle'))return settle(body,router(body))
  return {text:'No other work'}
 },{wrapStore:store=>({...store,command:async command=>{
  if(command.kind==='router.settle'){
   oldOperation??=command.args.operationId
   if(command.args.operationId===oldOperation){oldAttempts++;if(scenario==='retry'&&oldAttempts===2)throw Object.assign(Error('Transient ledger recovery failure'),{code:'TEST_RECOVERY_RETRY'})}
   if(cut){cut=false;if(committed)await store.command(command);throw Object.assign(Error('Injected interruption before tool result'),{code:'TEST_SETTLE_CRASH'})}
  }
  return store.command(command)
 }})})
 await h.receive(channelMessage('interrupted-settle'));await h.service.whenIdle().catch(()=>{})
 const row=(await h.query('router.list'))[0],file=join(h.host.ctx.runtimePaths.state,'sessions',piJournalFilename(row.activeSessionId))
 await h.close();await h.host.close()
 const full=await readFile(file);let offset=0,call,cutAt
 for(const line of full.toString().split(/(?<=\n)/)){
  if(!line.endsWith('\n'))break
  offset+=Buffer.byteLength(line);const entry=JSON.parse(line)
  if(entry.type==='message'&&entry.message.role==='assistant')call??=entry.message.content.find(b=>b.type==='toolCall'&&b.name==='resident_router_settle')
  if(call&&entry.type==='custom'&&entry.customType==='night.commit'){cutAt=offset;break}
 }
 assert(call&&cutAt);const prefix=full.subarray(0,cutAt);decodePiJournal(prefix,row.activeSessionId,{requireComplete:true});await writeFile(file,prefix)
 const requests=h.requests.length,sent=h.sent.length
 if(scenario==='retry'){
  await assert.rejects(h.restart(),{code:'TEST_RECOVERY_RETRY'})
  assert.equal((await h.query('router.inbox',{conversationId:row.id})).length,1)
  assert.equal(h.host.ctx.agents.get(row.activeSessionId),undefined,'failed recovery releases its frozen handle normally')
  await h.service.recover()
 }else await h.restart()
 if(!committed){assert.equal((await h.query('router.inbox',{conversationId:row.id})).length,0);assert.equal(h.requests.length,requests,'pure ledger recovery does not ask the model or replay business tools')}
 await h.receive(channelMessage('new-source'));await h.service.whenIdle()
 const current=await h.query('router.get',{conversationId:row.id}),stored=await h.host.ctx.sessionPersistence.readNative(row.activeSessionId,{requireComplete:true})
 assert.equal(current.activeSessionId,row.activeSessionId);assert.equal(current.generation,row.generation);assert.equal(current.cursor,2)
 assert.equal((await h.query('router.inbox',{conversationId:row.id})).length,0)
 const results=stored.entries.filter(e=>e.type==='message'&&e.message.role==='toolResult'&&e.message.toolCallId===call.id)
 assert.equal(results.length,1);assert.equal(results[0].message.isError,false);assert.equal(JSON.parse(results[0].message.content[0].text).dispatchEligible,false)
 assert((await readFile(file)).subarray(0,prefix.length).equals(prefix));assert.equal(oldAttempts,scenario==='retry'?3:2);assert.equal(h.sent.length,sent)
 const count=h.requests.length;await h.restart();assert.equal(oldAttempts,scenario==='retry'?3:2);assert.equal(h.requests.length,count)
})

for(const variant of ['other-tool','wrong-events','stale-source'])test('cold Router keeps '+variant+' unresolved without replay or fabricated success',{timeout:nativeTestTimeout(60000)},async t=>{
 let cut=true,attempts=0
 const h=await residentRouterHost(t,body=>{
  if(requestTools(body).includes('channel_triage_submit'))return submit(triage(body),()=>({needsHandling:true}))
  if(requestTools(body).includes('resident_router_settle')){
   if(body.messages.at(-1)?.role==='tool')return {text:'Original attempt is unresolved'}
   const input=router(body)
   if(variant==='other-tool')return {tool:'resident_router_reply',args:{operationId:'original-reply',sourceId:input.events[0].sourceId,messageVersion:1,text:'Original reply must not be replayed'}}
   return {tool:'resident_router_settle',args:{operationId:'original-settle',eventIds:variant==='wrong-events'?['foreign-event']:input.events.map(e=>e.id)}}
  }
  return {text:'No other work'}
 },{wrapStore:store=>({...store,command:async command=>{
  if(command.kind===(variant==='other-tool'?'notification.prepare':'router.settle')){attempts++;if(cut){cut=false;throw Object.assign(Error('Original unresolved attempt'),{code:'TEST_UNRESOLVED'})}}
  return store.command(command)
 }})})
 await h.receive(channelMessage('unresolved'));await h.service.whenIdle().catch(()=>{})
 const row=(await h.query('router.list'))[0],file=join(h.host.ctx.runtimePaths.state,'sessions',piJournalFilename(row.activeSessionId))
 if(variant==='stale-source'){
  const source=(await h.query('source.list',{groupId:row.id}))[0]
  await h.store.command({id:'fixture-source-replaced',kind:'source.record-direct',args:{source:{...source,sourceId:source.sourceId+'-v2',text:'Changed authenticated request',version:2},conversation:{conversationId:row.id}}})
  await h.store.command({id:'fixture-revision-triaged',kind:'triage.commit',args:{conversationId:row.id,dispositions:[{sourceId:source.sourceId+'-v2',messageVersion:2,needsHandling:false,reason:'Revision belongs outside the original Router batch'}]}})
 }
 await h.close();await h.host.close()
 const full=await readFile(file);let offset=0,call,cutAt
 for(const line of full.toString().split(/(?<=\n)/)){
  if(!line.endsWith('\n'))break
  offset+=Buffer.byteLength(line);const entry=JSON.parse(line)
  if(entry.type==='message'&&entry.message.role==='assistant')call??=entry.message.content.find(b=>b.type==='toolCall'&&b.name===(variant==='other-tool'?'resident_router_reply':'resident_router_settle'))
  if(call&&entry.type==='custom'&&entry.customType==='night.commit'){cutAt=offset;break}
 }
 assert(call&&cutAt);const prefix=full.subarray(0,cutAt);await writeFile(file,prefix)
 const before={attempts,requests:h.requests.length,sent:h.sent.length}
 await h.restart();await h.service.whenIdle().catch(()=>{})
 assert.equal(attempts,before.attempts);if(variant==='other-tool')assert.ok(h.requests.length>before.requests,'Router may inspect unknown history without redispatch');else assert.equal(h.requests.length,before.requests);assert.equal(h.sent.length,before.sent)
 const stored=await h.host.ctx.sessionPersistence.readNative(row.activeSessionId,{requireComplete:true})
 assert.equal(stored.entries.filter(e=>e.type==='message'&&e.message.role==='toolResult'&&e.message.toolCallId===call.id).length,0)
 assert((await readFile(file)).subarray(0,prefix.length).equals(prefix))
 assert.equal((await h.query('router.inbox',{conversationId:row.id})).length,1)
})

for(const partial of [false,true])test('cold Router dispatches a fresh independent source without replaying an unpaired old reply'+(partial?' after partial settlement':''),{timeout:nativeTestTimeout(60000)},async t=>{
 const oldMessage=channelMessage('uncertain-reply',{text:'What was recorded for the earlier sample?'})
 const freshMessage=channelMessage('independent-create',{senderId:'bob',text:'Start a separate task to document sample B, unrelated to the earlier sample.'})
 let oldAttempted=false,oldPrepareCalls=0,newPlans=0,executions=0,paired,partialRequested=false
 const activeSourcesForFreshPlan=[]
 const h=await residentRouterHost(t,body=>{
  const summary=handoff(body);if(summary)return summary
  if(requestTools(body).includes('resident_router_settle')){
   const input=router(body),fresh=input.events.find(event=>event.source?.messageId===freshMessage.messageId)
   if(fresh){
    if(newPlans++===0){
     activeSourcesForFreshPlan.push(...input.events.filter(event=>event.source).map(event=>event.source.messageId))
     return {tool:'resident_task_plan',args:{operationId:'new-independent-plan',sourceId:fresh.sourceId,messageVersion:fresh.messageVersion,
      tasks:[{taskId:'cold-fresh-task',title:'Document sample B',objective:'Document the separate sample B',requirements:['Keep it separate from the earlier sample'],handoff:'Document sample B as a separate task, unrelated to the earlier sample.'}],dependencies:[]}}
    }
    return settle(body,{...input,events:[fresh]})
   }
   const old=input.events.find(event=>event.source?.messageId===oldMessage.messageId)
   if(partial&&old&&!partialRequested){
    partialRequested=true
    paired=input.events.find(event=>event.source?.messageId==='already-handled')
    assert.ok(paired,'original packet also contains the later durably settled event')
    return {tool:'resident_router_settle',args:{operationId:'old-partial-settle',eventIds:[paired.id],noTaskDispositions:[{eventId:paired.id,outcome:'context-only',reason:'Synthetic prior context was handled',sourceQuote:paired.source.text}]}}
   }
   if(old&&!oldAttempted){oldAttempted=true;return {tool:'resident_router_reply',args:{operationId:'uncertain-old-reply',sourceId:old.sourceId,messageVersion:old.messageVersion,text:'Earlier sample result'}}}
   return old?{text:'Earlier reply remains unresolved.'}:settle(body,input)
  }
  if(requestTools(body).includes('task_result')){
   executions++
   return {tool:'task_result',args:{decision:{action:'complete',summary:'Documented sample B',evidence:['Synthetic test evidence'],limitations:[]}}}
  }
  return {text:'No work'}
 },{wrapStore:store=>({...store,command:async command=>{
  if(partial&&command.kind==='source.record-direct'&&command.args.source.messageId===oldMessage.messageId){
   const result=await store.command(command)
   const original=command.args.source
   await store.command({kind:'source.record-direct',id:'seed-already-handled',args:{...command.args,source:{...original,sourceId:'seed-already-handled',messageId:'already-handled',text:'An earlier related reference, not another task.'}}})
   return result
  }
  if(command.kind==='notification.prepare'){
   oldPrepareCalls++
   throw Object.assign(Error('Interrupted before reply registration'),{code:'TEST_UNPAIRED_REPLY'})
  }
  return store.command(command)
 }})})
 await h.receive(oldMessage);await h.service.whenIdle().catch(()=>{})
 const conversationId=h.host.ctx.channels.identity(oldMessage).sessionId,old=await h.query('router.get',{conversationId})
 const oldEvent=(await h.query('router.inbox',{conversationId})).find(event=>event.source?.messageId===oldMessage.messageId)
 assert.ok(oldEvent?.sourceId);assert.equal(oldPrepareCalls,1)
 let prior
 if(partial){
   ;[prior]=await h.query('router.batch-events',{conversationId,eventIds:[paired.id]})
   assert.equal(prior.state,'consumed');assert.equal(prior.processedGeneration,old.generation)
   assert.ok(await h.query('router.action',{conversationId,operationId:prior.operationId}))
 }
 assert.deepEqual(await h.query('notification.list'),[])
 const file=join(h.host.ctx.runtimePaths.state,'sessions',piJournalFilename(old.activeSessionId))
 await h.close();await h.host.close()
 const full=await readFile(file);let offset=0,call,checkpoint
 for(const line of full.toString().split(/(?<=\n)/)){
  if(!line.endsWith('\n'))break
  offset+=Buffer.byteLength(line);const entry=JSON.parse(line)
  if(entry.type==='message'&&entry.message.role==='assistant')call??=entry.message.content.find(part=>part.type==='toolCall'&&part.name==='resident_router_reply')
  if(call&&entry.type==='custom'&&entry.customType==='night.commit'){checkpoint=offset;break}
 }
 assert.ok(call&&checkpoint);const prefix=full.subarray(0,checkpoint)
 const hasResult=entry=>entry.type==='message'&&entry.message.role==='toolResult'&&entry.message.toolCallId===call.id
 assert.equal(decodePiJournal(prefix,old.activeSessionId,{requireComplete:true}).entries.filter(hasResult).length,0)
 await writeFile(file,prefix)
 await h.restart();await h.service.whenIdle().catch(()=>{})
 assert.equal(oldPrepareCalls,1,'cold recovery does not retry the old unproven reply')
 await h.receive(freshMessage);await h.service.whenIdle().catch(()=>{})
 const source=(await h.query('source.list',{groupId:conversationId})).find(source=>source.messageId===freshMessage.messageId)
 assert.ok(source,'fresh message durably registered through authenticated channel')
 const tasks=await h.query('task.list')
 assert.equal(tasks.length,1,'fresh independent task reaches execution while old reply stays unresolved')
 assert.equal(tasks[0].taskId,'cold-fresh-task')
 assert.deepEqual(tasks[0].sourceRefs,[source.sourceId])
 await eventually(()=>executions===1,'fresh task model executes without settling the old event')
 assert.equal(executions,1)
 const current=await h.query('router.get',{conversationId})
 assert.equal(current.generation,old.generation+1,'the old owner is fenced before the separate task')
 const [held]=await h.query('router.batch-events',{conversationId,eventIds:[oldEvent.id]})
 const rotation=(await h.query('router.rotations',{conversationId})).find(row=>row.candidateSessionId===current.activeSessionId)
 t.diagnostic(JSON.stringify({freshTaskRuns:executions,activeSourcesForFreshPlan,oldState:held.state,oldHold:held.deliveryHold?.reason,rotation:rotation?.recovery.reason}))
 if(partial)assert.deepEqual((await h.query('router.batch-events',{conversationId,eventIds:[paired.id]}))[0],prior,'the already-settled row never replays or changes')
 assert.equal(held.state,'pending','old source is neither dropped nor marked complete')
 assert.deepEqual(activeSourcesForFreshPlan,[freshMessage.messageId],'the old unresolved source was not re-admitted as actionable')
 assert.ok(held.deliveryHold?.reason,'the old source has a durable hold')
 assert.deepEqual(await h.query('router.inbox',{conversationId,deliverable:true}),[])
 assert.deepEqual(rotation.recovery.unknownSourceIds,[oldEvent.sourceId],'hold is scoped to the old effect')
 assert.equal(oldPrepareCalls,1,'old operation was never replayed')
 assert.deepEqual(await h.query('notification.list'),[],'no old reply receipt was invented')
 assert.deepEqual(h.sent,[])
 assert.ok((await readFile(file)).subarray(0,prefix.length).equals(prefix),'old committed journal prefix immutable')
 const retained=await h.host.ctx.sessionPersistence.readNative(old.activeSessionId,{requireComplete:true})
 assert.equal(retained.entries.filter(hasResult).length,0,'no result was fabricated for the unpaired call')
})

for(const fault of [null,'missing-row','missing-receipt','changed-packet','unknown-effect'])test('partially settled 26-event Router batch: '+(fault??'safe replacement drains six remaining events and a new query'),{timeout:nativeTestTimeout(60000)},async t=>{
  let step=0,recovering=false,originalIds=[],replacementIds=[]
  const h=await residentRouterHost(t,body=>{
    if(requestTools(body).includes('channel_triage_submit'))return submit(triage(body),()=>({needsHandling:false}))
    const summary=handoff(body);if(summary)return summary
    if(!requestTools(body).includes('resident_router_settle'))return {text:'No work'}
    const input=router(body)
    if(input.events.some(event=>event.source?.messageId==='partial-register'))return body.messages.at(-1)?.role==='tool'?{text:'Synthetic registration complete'}:{tool:'resident_router_settle',args:{operationId:'registration-only',eventIds:input.events.map(event=>event.id),noTaskDispositions:input.events.map(event=>({eventId:event.id,outcome:'context-only',sourceQuote:event.source.text,reason:'Synthetic conversation registration only'}))}}
    if(!recovering){
      if(step++===0){originalIds=input.events.map(event=>event.id);assert.equal(originalIds.length,26);return {tool:'resident_router_settle',args:{operationId:'partial-twenty',eventIds:originalIds.slice(0,20)}}}
      if(step===2)return {tool:'resident_task_query',args:{detail:'index'}}
      return {text:'Interrupted before remaining events were handled'}
    }
    replacementIds=input.events.map(event=>event.id)
    return settle(body,input)
  })
  const message=channelMessage('partial-register'),conversationId=h.host.ctx.channels.identity(message).sessionId
  await h.receive(message);await h.service.whenIdle()
  let seq=0
  const command=(kind,args)=>h.store.command({id:'partial-fixture-'+(++seq),kind,args})
  const taskId='partial-ledger-task'
  await command('task.create',{taskId,conversationId,groupId:conversationId,ownerActorId:'alice',request:'Original task'})
  for(let i=0;i<25;i++)await command('task.supplement',{taskId,messageId:'supplement-'+i,text:'Evidence '+i,expectedRequirementRevision:1,expectedControlRevision:1})
  await command('task.control',{taskId,control:'paused',expectedControlRevision:1})
  assert.equal(await h.query('router.inbox-count',{conversationId}),26)
  await h.restart();await h.service.whenIdle()
  assert.equal(await h.query('router.inbox-count',{conversationId}),6)
  const row=await h.query('router.get',{conversationId}),dbFile=join(h.host.ctx.runtimePaths.state,'tasks.sqlite'),file=join(h.host.ctx.runtimePaths.state,'sessions',piJournalFilename(row.activeSessionId))
  await command('source.record-direct',{source:{sourceId:'partial-query',groupId:conversationId,messageId:'new-query',actorId:'alice',channel:'chat-room',version:1,text:'What is the progress?',resources:[]},conversation:{conversationId}})
  await command('triage.commit',{conversationId,dispositions:[{sourceId:'partial-query',messageVersion:1,needsHandling:true,reason:'Status query'}]})
  assert.equal(await h.query('router.inbox-count',{conversationId}),7)
  const inspectionBefore=await readFile(file,'utf8'),inspectionRequests=h.requests.length
  await assert.rejects(h.service.inspectRouterBatch({conversationId}),{code:'ROUTER_RESUME_BATCH_STALE'})
  assert.equal(await readFile(file,'utf8'),inspectionBefore)
  assert.equal(h.requests.length,inspectionRequests,'read-only inspection cannot rotate or infer')
  await h.close();await h.host.close()
  const lines=(await readFile(file,'utf8')).trimEnd().split('\n'),entries=lines.slice(1).map(line=>JSON.parse(line))
  const queryIndex=entries.findIndex(entry=>entry.message?.role==='toolResult'&&entry.message.toolName==='resident_task_query'&&!entry.message.isError)
  assert.ok(queryIndex>=0)
  const commitIndex=fault==='unknown-effect'
    ?entries.findLastIndex((entry,i)=>i<queryIndex&&entry.customType==='night.commit')
    :entries.findIndex((entry,i)=>i>queryIndex&&entry.customType==='night.commit')
  assert.ok(commitIndex>=0)
  const prefix=lines.slice(0,commitIndex+2).join('\n')+'\n'
  await writeFile(file,prefix)
  if(fault&&fault!=='unknown-effect'){
    const db=new DatabaseSync(dbFile)
    try{
      if(fault==='missing-row')db.prepare('DELETE FROM dynamic_router_inbox WHERE id=?').run(originalIds[0])
      if(fault==='missing-receipt')db.prepare('DELETE FROM dynamic_router_actions').run()
      if(fault==='changed-packet')db.prepare("UPDATE dynamic_router_inbox SET body=json_set(body,'$.createdAt','changed') WHERE id=?").run(originalIds[0])
    }finally{db.close()}
  }
  recovering=true
  await h.restart();await h.service.whenIdle()
  if(fault){
    assert.equal(await h.query('router.inbox-count',{conversationId}),7)
    assert.equal((await h.query('router.get',{conversationId})).generation,row.generation)
    assert.deepEqual(replacementIds,[],'unsafe checkpoint must never reach a new model request')
    assert.equal(await readFile(file,'utf8'),prefix)
    const requests=h.requests.length
    await assert.rejects(h.service.inspectRouterBatch({conversationId}))
    assert.equal(h.requests.length,requests,'inspection remains read-only')
    assert.equal(await readFile(file,'utf8'),prefix)
    return
  }
  assert.equal(await h.query('router.inbox-count',{conversationId}),0)
  assert.deepEqual(replacementIds.slice(0,6),originalIds.slice(20))
  assert.equal(replacementIds.length,7)
  assert.ok(!replacementIds.some(id=>originalIds.slice(0,20).includes(id)))
  assert.equal((await h.query('router.get',{conversationId})).generation,row.generation+1)
  assert.equal((await h.query('task.get',{taskId})).control,'paused')
  assert.equal(await readFile(file,'utf8'),prefix,'old journal is not replayed or rewritten')
  assert.equal(h.sent.length,0)
  const settled=await h.query('router.batch-events',{conversationId,eventIds:originalIds})
  assert.ok(settled.every(event=>event.state==='consumed'))
  assert.ok(settled.slice(0,20).every(event=>event.processedGeneration===row.generation))
  assert.ok(settled.slice(20).every(event=>event.processedGeneration===row.generation+1))
  assert.equal(new Set(settled.map(event=>event.processedCursor)).size,26)
  const final=await h.query('router.get',{conversationId}),requests=h.requests.length
  assert.equal(final.cursor,28)
  await h.restart();await h.service.whenIdle()
  assert.equal(h.requests.length,requests,'restart must not replay any consumed event')
  assert.deepEqual(await h.query('router.get',{conversationId}),final)
})

test('Work reads Bot history across conversations and an explicit achieved result returns to the original message without a review',{timeout:nativeTestTimeout(90000)},async t=>{
 let work=0,reply=0
 const h=await residentRouterHost(t,body=>{
  const tools=requestTools(body),last=body.messages.at(-1)
  if(tools.includes('task_result')){
   const observed=last?.role==='tool'?JSON.parse(last.content):null
   switch(work++){
   case 0:
    assert.ok(tools.includes('resident_source_query'))
    return {tool:'resident_source_query',args:{keyword:'Official calibration is'}}
   case 1:
    assert.deepEqual(observed.sources.map(s=>s.messageId),['other-calibration','calibration-record'])
    return {tool:'resident_source_get',args:{sourceId:observed.sources.find(s=>s.messageId==='calibration-record').sourceId}}
   default:
    assert.equal(observed.text,'Official calibration is 42.')
    return {tool:'task_result',args:{decision:{action:'complete',summary:'Calibration is 42.',evidence:[observed.sourceId],limitations:[]}}}
   }
  }
  const batch=router(body)
  if(!batch)return {text:'No other work'}
  const item=batch.events.find(e=>e.source?.messageId==='check-calibration')
  const source=batch.events.find(e=>e.source)
  if(item&&last?.role!=='tool')return {tool:'resident_task_plan',args:{operationId:'plan-check-calibration',sourceId:item.source.sourceId,messageVersion:item.source.version??item.source.messageVersion,tasks:[{taskId:'work-check-calibration',title:'Calibration lookup',objective:'Find the calibration',requirements:['Read the actual original record'],handoff:'Find the calibration number from the original message history.'}],dependencies:[]}}
  if(source&&!item&&last?.role!=='tool')return {tool:'resident_router_settle',args:{operationId:'keep:'+source.id,eventIds:[source.id],noTaskDispositions:[{eventId:source.id,outcome:'context-only',sourceQuote:source.source.text,reason:'Record only'}]}}
  const outcome=batch.events.find(e=>e.taskEvent?.kind==='task.completed')
  if(outcome&&!reply++){
   assert.match(requestText(body).join('\n'),/采用 Work 的已核验结论，不重新验收/)
   assert.equal(outcome.taskEvent.result.workConclusion,'achieved')
   const evidence=batch.events.find(e=>e.taskEvent?.id===outcome.taskEvent.id)
   const publicBinding=(requestText(body).map(s=>{try{return JSON.parse(s.split('\n').find(x=>x.startsWith('{')&&x.includes('taskOutcomeReplies'))??'{}').taskOutcomeReplies}catch{return null}}).find(Boolean)??[]).find(x=>x.outcomeEventId===evidence.taskEvent.id)
   assert.ok(publicBinding)
   return {tool:'resident_router_reply',args:{operationId:'deliver-calibration',sourceId:publicBinding.sourceId,messageVersion:publicBinding.messageVersion,outcomeEventId:publicBinding.outcomeEventId,text:'已查到，校准值为 42。'}}
  }
  return settle(body,batch)
 },{config:{globalRouter:true},strictModelDecisions:true,transportCapabilities:{quotedReplies:['chat-room']}})
 await h.receive(channelMessage('calibration-record',{senderId:'casey',text:'Official calibration is 42.'}));await h.service.whenIdle()
 await h.receive(channelMessage('other-calibration',{conversationId:'other-room',senderId:'casey',text:'Official calibration is 123.'}));await h.service.whenIdle()
 await h.receive(channelMessage('check-calibration',{text:'Find the calibration number and reply.'}));await h.service.whenIdle()
 const task=await h.query('task.get',{taskId:'work-check-calibration'})
 assert.equal(task?.completion?.result?.workConclusion,'achieved',JSON.stringify({work,reply,task,results:h.results.map(x=>[x.name,x.result?.code,x.result?.value?.status,x.result?.value?.code])}))
 assert.equal(work,3)
 assert.equal(h.sent.length,1)
 assert.match(JSON.stringify(h.sent[0]),/check-calibration/)
 assert.match(JSON.stringify(h.sent[0]),/42/)
 assert.ok(!h.results.some(r=>r.name==='resident_task_outcome_review'))
})


test('Web-created Work searches a different Bot conversation without an initiating message grant',{timeout:nativeTestTimeout(90000)},async t=>{
 let read
 const h=await residentRouterHost(t,body=>{
  const last=body.messages.at(-1)
  if(requestTools(body).includes('task_result')){
   if(last?.role!=='tool')return {tool:'resident_source_query',args:{keyword:'unique external calibration record'}}
   read=JSON.parse(last.content).sources.find(item=>item.messageId==='web-history-target')
   return {tool:'task_result',args:{decision:{action:'complete',summary:'Read the calibration record.',evidence:[read.sourceId],limitations:[]}}}
  }
  const batch=router(body)
  return batch?settle(body,batch):{text:'No other work'}
 },{config:{globalRouter:true},strictModelDecisions:true})
 await h.receive(channelMessage('web-history-target',{conversationId:'im-fixture-room',text:'unique external calibration record'}))
 await h.service.whenIdle()
 const task=await h.service.createTask({requestId:'web-work-history',groupId:'web-fixture',objective:'Read the prior record, no channel reply.'})
 await h.service.whenIdle()
 assert.equal(read?.text,'unique external calibration record')
 const done=await h.query('task.get',{taskId:task.taskId})
 assert.equal(done?.completion?.result?.action,'complete')
 assert.equal(h.sent.length,0)
})

test('unmet Work result reaches Router with an actionable follow-up, never a delivery',{timeout:nativeTestTimeout(90000)},async t=>{
 const nextStep={action:'Validate the remaining record in the original task',owner:'Work',deadline:'2026-12-05T10:00:00+08:00',deadlineEstimated:true}
 let seen=false,work=0
 const h=await residentRouterHost(t,body=>{
  const tools=requestTools(body),last=body.messages.at(-1)
  if(tools.includes('task_result')){work++;return {tool:'task_result',args:{decision:{action:'blocked',summary:'One record still needs verification.',evidence:['Verified record A'],limitations:['Record B was unavailable'],nextStep}}}}
  const batch=router(body)
  if(!batch)return {text:'No other work'}
  const source=batch.events.find(event=>event.source?.messageId==='partial-target')?.source
  if(source&&last?.role!=='tool')return {tool:'resident_task_plan',args:{operationId:'plan-partial-target',sourceId:source.sourceId,messageVersion:source.version??source.messageVersion,
   tasks:[{taskId:'partial-work',title:'Verify both records',objective:'Verify both records',requirements:['Verify A and B'],handoff:'Verify A and B and report missing evidence.'}],dependencies:[]}}
  const event=batch.events.find(e=>e.taskEvent?.result?.workConclusion==='not-achieved')
  if(event&&!seen){seen=true;assert.deepEqual(event.taskEvent.result.nextStep,nextStep);assert.match(requestText(body).join('\n'),/不要发交付回复/)}
  return settle(body,batch)
 },{config:{globalRouter:true},strictModelDecisions:true})
 await h.receive(channelMessage('partial-target',{text:'Verify both records.'}));await h.service.whenIdle()
 const current=await h.query('task.get',{taskId:'partial-work'})
 assert.equal(current?.completion?.result?.workConclusion,'not-achieved');assert.deepEqual(current?.completion?.result?.nextStep,nextStep)
 assert.ok(seen);assert.equal(work,1);assert.deepEqual(h.sent,[])
})
