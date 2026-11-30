import test from 'node:test'
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {join} from 'node:path'
import {channelMessage,eventually,requestEnvelope,requestText,residentRouterHost} from './fixtures/resident-router-host.js'
import {memoryScope} from '../src/memory/scope.js'
import {hash,renderLiteralMemory,checkedMemoryContent} from '../src/memory/format.js'
import {recordUsage} from '../src/memory/evolution.js'
import {atomicWrite} from '../src/runtime/files.js'

const scope=memoryScope({actorId:'host'})
const merged={summary:'只用于已核验的 CSV 表头。',why:'有明确的表头核验证据。',howToApply:'不适用于 XLSX。'}
const reply=value=>({text:JSON.stringify(value)})
const input=body=>JSON.parse(body.messages.findLast(row=>row.role==='user').content)
test('two-hour Router wake curates shared memory and learned skills once, without blocking Router or replay on restart',{timeout:45000},async t=>{
 const hold=Promise.withResolvers();t.after(()=>hold.resolve())
 let h,indexCalls=0,planCalls=0,routerWakes=0
 h=await residentRouterHost(t,async body=>{
  const text=requestText(body).join('\n')
  if(text.includes('NIGHT_BOT_MEMORY_MAINTENANCE_INDEX')){
   const data=input(body);indexCalls++
   assert.equal(body.tools,undefined)
   assert.equal(data.reason,'router-self-check')
   assert.equal(data.items.some(row=>row.key==='keep-preference'||row.key==='legacy-router-bad'),false)
   assert.ok(data.usage.skillEntryTrackingSince)
   assert.equal(data.usage.skills.find(row=>row.id==='skill:rare-but-valid').loadCount,1)
   assert.equal(data.usage.skills.find(row=>row.id==='skill:redundant').loadCount,0)
   await hold.promise
   return reply({groups:[data.items.map(row=>row.id)],deferred:[]})
  }
  if(text.includes('NIGHT_BOT_MEMORY_MAINTENANCE_PLAN')){
   planCalls++
   const {items}=input(body),id=key=>items.find(row=>row.key===key).id
   return reply({actions:[
    {kind:'memory',operation:'merge',sources:[id('original'),id('duplicate')],evidence:[id('original'),id('duplicate')],reason:'明确生效条件',outputs:[{topic:'experience',key:'original',content:merged}]},
    {kind:'skill',operation:'delete',sources:[id('redundant')],evidence:[id('redundant'),id('rare-but-valid')],reason:'与已保留的可用 Skill 完全重复',outputs:[]},
    {kind:'skill',operation:'merge',sources:[id('router-copy'),id('router-guide')],evidence:[id('router-copy'),id('router-guide')],reason:'同一触发条件、同一方法和边界',outputs:[{key:'router-guide',guidance:'当且仅当只核对 CSV 表头时，逐列核对原目录，确认列名及顺序。不要用于 XLSX。',reason:'同一 CSV 验证方法',applicability:'核对 CSV 表头，不用于 XLSX',evidenceBacked:true}]},
   ],deferred:[]})
  }
  const envelope=requestEnvelope(body,'Router 请求：')
  if(!envelope||body.messages.at(-1)?.role==='tool')return {text:'已处理'}
  routerWakes+=Number(envelope.events.some(row=>row.kind==='router.self-check'))
  return {tool:'resident_router_settle',args:{operationId:'settle-'+envelope.events[0].id,eventIds:envelope.events.map(row=>row.id),noTaskDispositions:envelope.events.filter(row=>row.source).map(row=>({eventId:row.id,outcome:'context-only',reason:'仅背景',sourceQuote:row.source.text}))}}
 },{config:{globalRouter:true}})
 const reflection=h.host.ctx.reflection,m=reflection.maintenance,store=h.host.ctx.memory.store
 for(const [topic,key,text]of [['experience','original','只用于已核验的 CSV 表头。'],['experience','duplicate','只用于已核验的 CSV 表头。'],['preferences','keep-preference','关键场景仍要确认版本。']])
  await store.remember(scope,{topic,key,text:renderLiteralMemory(text),source:{sessionId:'fixture',messageId:key}})
 await store.remember(scope,{topic:'projects',key:'legacy-router-bad',text:'没有结构的旧 Router 记忆。',source:{sessionId:'router-global-v1',messageId:'legacy'}})
 await store.remember(scope,{topic:'standing-instructions',key:'keep-real-rule',text:renderLiteralMemory('汇总务必写明日期。'),instructionScope:{kind:'actor',id:scope.actor},expectedRevision:0,source:{sessionId:'router-global-v1',messageId:'original-rule'}})
 const initial=await reflection.state(scope)
 for(const key of ['rare-but-valid','redundant','absorbed-only'])initial.skills[key]={active:true,steps:['核查 CSV 表头'],reason:'已核验证据',applicability:'CSV 检查',revision:1,updatedAt:new Date().toISOString(),supports:[{taskId:'fixture',memoryKey:'original'}]}
 const skillBody='已独立核查的 Skill 正文'
 initial.skills['absorbed-only'].body=skillBody
 initial.skills['absorbed-only'].supports=[{taskId:'old-task',memoryKey:'duplicate'}]
 initial.skills['absorbed-only'].memoryKeys=['duplicate']
 initial.skills['rare-but-valid'].supports.push({taskId:'fixture',memoryKey:'duplicate'})
 initial.skills['rare-but-valid'].memoryKeys=['original','duplicate']
 for(const key of ['router-guide','router-copy'])initial.skills[key]={active:true,steps:['仅核对 CSV 表头，不适用于 XLSX'],reason:'合成核验证据',applicability:'核对 CSV 表头，不用于 XLSX',revision:1,updatedAt:new Date().toISOString(),origin:'router',source:{sessionId:'router-global-v1',messageId:key,actor:scope.actor,quoteSha256:hash(key)},supports:[],taskIds:[],memoryKeys:[]}
 const historical=hash('historical')
 initial.reviews[historical]={memoryKeyVersion:1,status:'done',eventId:'historical',taskId:'old-task',lessons:[{memoryKey:'duplicate'}],destinations:[{memory:{topic:'experience',key:'duplicate'}}]}
 await atomicWrite(join(m.directory,'state.json'),JSON.stringify(initial))
 await recordUsage(store,scope,'loadCount',{skillKey:'rare-but-valid'})
 const installed=join(h.host.ctx.runtimePaths.skills,'manual','SKILL.md')
 await atomicWrite(installed,'INSTALLER_MANAGED')
 const now=Date.now()
 await h.service.routerSelfCheck(now);const {nextAt}=await h.query('router.self-check.clock')
 await h.service.routerSelfCheck(nextAt-1);assert.equal(indexCalls,0)
 try{
  await h.service.routerSelfCheck(nextAt)
  await eventually(()=>routerWakes===1&&indexCalls===1,'Router and background maintenance both run')
  await h.receive(channelMessage('live-during-maintenance'))
  await h.service.whenIdle()
  assert.equal(planCalls,0)
  assert.equal(h.sent.length,0)
 }finally{hold.resolve()}
 await reflection.whenIdle()
 assert.equal(planCalls,1)
 assert.deepEqual((await store.read(scope,{topic:'experience'})).entries.map(row=>row.text),[checkedMemoryContent(merged)])
 assert.equal((await store.read(scope,{topic:'preferences'})).entries[0].key,'keep-preference')
 assert.deepEqual((await store.read(scope,{topic:'projects',key:'legacy-router-bad'})).entries,[])
 assert.equal((await store.read(scope,{topic:'standing-instructions',key:'keep-real-rule'})).entries[0].text,renderLiteralMemory('汇总务必写明日期。'))
 const evolved=await reflection.state(scope)
 assert.deepEqual(Object.keys(evolved.skills).sort(),['absorbed-only','rare-but-valid','router-guide'])
 assert.equal(evolved.skills['router-guide'].revision,2)
 assert.deepEqual(evolved.skills['router-guide'].origins.map(row=>row.source.messageId).sort(),['router-copy','router-guide'])
 assert.equal(evolved.skills['router-guide'].source.messageId,'router-guide')
 assert.equal(evolved.skillRevisions['router-copy'],2)
 assert.deepEqual(evolved.skills['absorbed-only'].supports,[{taskId:'old-task',memoryKey:'original'}])
 assert.deepEqual(evolved.skills['absorbed-only'].memoryKeys,['original'])
 assert.equal(evolved.skills['absorbed-only'].body,skillBody)
 assert.equal(evolved.skills['absorbed-only'].revision,1)
 assert.deepEqual(evolved.skills['rare-but-valid'].supports,[{taskId:'fixture',memoryKey:'original'}])
 assert.deepEqual(evolved.skills['rare-but-valid'].memoryKeys,['original'])
 assert.equal(evolved.reviews[historical].lessons[0].memoryKey,'original')
 assert.equal(evolved.reviews[historical].destinations[0].memory.key,'original')
 assert.notEqual(evolved.reviews[historical].forgotten,true)
 assert.equal(await readFile(installed,'utf8'),'INSTALLER_MANAGED')
 assert.equal((await m.state()).lastSelfCheckAt,nextAt)
 await h.restart();await h.host.ctx.reflection.whenIdle()
 assert.equal(indexCalls,1)
})

test('a restart after the self-check clock commits but before the cleaner starts picks up that occurrence',{timeout:45000},async t=>{
 let indexCalls=0
 const h=await residentRouterHost(t,body=>{
  if(requestText(body).join('\n').includes('NIGHT_BOT_MEMORY_MAINTENANCE_INDEX')){
   indexCalls++;return reply({groups:[],deferred:[]})
  }
  const envelope=requestEnvelope(body,'Router 请求：')
  return envelope&&body.messages.at(-1)?.role!=='tool'?{tool:'resident_router_settle',args:{operationId:'recover-'+envelope.events[0].id,eventIds:envelope.events.map(row=>row.id)}}:{text:'完成'}
 },{config:{globalRouter:true}})
 await h.host.ctx.memory.store.remember(scope,{topic:'experience',key:'check',text:renderLiteralMemory('核对版本号。'),source:{sessionId:'fixture',messageId:'source'}})
 const now=Date.now()
 await h.service.routerSelfCheck(now-2*60*60*1000)
 const {nextAt}=await h.query('router.self-check.clock')
 // Simulate losing the in-process handoff after the durable wake was committed.
 h.host.ctx.reflection.maintenance.scheduleSelfCheck=()=>{}
 await h.service.routerSelfCheck(nextAt)
 await h.service.whenIdle()
 assert.equal(indexCalls,0)
 assert.equal((await h.query('router.self-check.clock')).lastOccurrenceAt,nextAt)
 await h.restart()
 await h.host.ctx.reflection.whenIdle()
 assert.equal(indexCalls,1)
 assert.equal((await h.host.ctx.reflection.maintenance.state()).lastSelfCheckAt,nextAt)
})

test('scheduled curation defers an ambiguous split of experience still used by a Skill',{timeout:30000},async t=>{
 const h=await residentRouterHost(t,body=>{
  const text=requestText(body).join('\n')
  if(text.includes('NIGHT_BOT_MEMORY_MAINTENANCE_INDEX'))return reply({groups:[[input(body).items.find(row=>row.key==='combined').id]],deferred:[]})
  if(text.includes('NIGHT_BOT_MEMORY_MAINTENANCE_PLAN')){
   const id=input(body).items[0].id
   return reply({actions:[{kind:'memory',operation:'split',sources:[id],evidence:[id],reason:'有两个不同适用场景',outputs:[{topic:'experience',key:'csv',content:{...merged,summary:'核对 CSV。'}},{topic:'experience',key:'xlsx',content:{...merged,summary:'核对 XLSX。'}}]}],deferred:[]})
  }
  const envelope=requestEnvelope(body,'Router 请求：')
  return envelope&&body.messages.at(-1)?.role!=='tool'?{tool:'resident_router_settle',args:{operationId:'split-'+envelope.events[0].id,eventIds:envelope.events.map(row=>row.id)}}:{text:'完成'}
 },{config:{globalRouter:true}})
 const r=h.host.ctx.reflection,m=r.maintenance,store=h.host.ctx.memory.store
 await store.remember(scope,{topic:'experience',key:'combined',text:renderLiteralMemory('核对 CSV 和 XLSX。'),source:{sessionId:'fixture',messageId:'source'}})
 const initial=await r.state(scope)
 initial.skills['file-check']={active:true,steps:['核对文件'],reason:'已有证据',applicability:'文件核对',revision:1,supports:[{taskId:'fixture',memoryKey:'combined'}],memoryKeys:['combined']}
 await atomicWrite(join(m.directory,'state.json'),JSON.stringify(initial))
 await h.service.routerSelfCheck(Date.now()-2*60*60*1000)
 await h.service.routerSelfCheck((await h.query('router.self-check.clock')).nextAt)
 await r.whenIdle()
 assert.equal(m.status().status,'deferred')
 assert.equal(m.status().deferredCount,1)
 assert.deepEqual((await store.read(scope,{topic:'experience'})).entries.map(row=>row.key),['combined'])
 assert.deepEqual((await r.state(scope)).skills,initial.skills)
})

for(const variant of ['plain-text','wrong-topic'])test('invalid '+variant+' plan cannot preserve any unformatted memory',{timeout:45000},async t=>{
 let planReads=0
 const h=await residentRouterHost(t,body=>{
  const text=requestText(body).join('\n')
  if(text.includes('NIGHT_BOT_MEMORY_MAINTENANCE_INDEX'))return reply({groups:[input(body).items.map(row=>row.id)]})
  if(text.includes('NIGHT_BOT_MEMORY_MAINTENANCE_PLAN')){
   planReads++;assert.deepEqual(input(body).items.map(row=>row.key),['keep-clean'])
   const id=input(body).items[0].id
   const output=variant==='plain-text'?{topic:'projects',key:'keep-clean',text:'不能重新引入单段记忆。'}:{topic:'facts',key:'keep-clean',content:merged}
   return reply({actions:[{kind:'memory',operation:'update',sources:[id],evidence:[id],reason:'错误示例',outputs:[output]}]})
  }
  const envelope=requestEnvelope(body,'Router 请求：')
  return envelope&&body.messages.at(-1)?.role!=='tool'?{tool:'resident_router_settle',args:{operationId:'invalid-plan-'+envelope.events[0].id,eventIds:envelope.events.map(row=>row.id)}}:{text:'完成'}
 },{config:{globalRouter:true}})
 const reflection=h.host.ctx.reflection,m=reflection.maintenance,store=h.host.ctx.memory.store
 await store.remember(scope,{topic:'projects',key:'old-layout',text:'没有三段的旧正文。',source:{sessionId:'router-global-v1',messageId:'old'}})
 await store.remember(scope,{topic:'standing-instructions',key:'old-instruction',text:'单段旧指令。',instructionScope:{kind:'actor',id:scope.actor},expectedRevision:0,source:{sessionId:'router-global-v1',messageId:'old-rule'}})
 await store.remember(scope,{topic:'preferences',key:'old-preference',text:'单段旧偏好。',source:{sessionId:'fixture',messageId:'old-pref'}})
 await store.remember(scope,{topic:'projects',key:'keep-clean',text:'Summary: 核对有效日期。\n\n**Why:** 日期可能变更。\n\n**How to apply:** 查看最新版。',source:{sessionId:'router-global-v1',messageId:'clean'}})
 await h.service.routerSelfCheck(Date.now()-2*60*60*1000)
 const {nextAt}=await h.query('router.self-check.clock');await h.service.routerSelfCheck(nextAt);await reflection.whenIdle()
 const isSchemaError=variant==='plain-text'
 assert.equal(planReads,isSchemaError?2:1)
 const saved=await m.state()
 assert.equal(saved.status,'applied-cleanup-only');assert.equal(saved.code,isSchemaError?'MEMORY_MAINTENANCE_PLAN_INVALID':'MEMORY_MAINTENANCE_TARGET_INVALID');assert.equal(saved.lastSelfCheckAt,nextAt)
 assert.deepEqual((await store.read(scope,{topic:'projects'})).entries.map(row=>row.key),['keep-clean'])
 const receipt=JSON.parse(await readFile(join(m.directory,'maintenance',saved.lastRunId+'.json'),'utf8'))
 assert.equal(receipt.failure.stage,isSchemaError?'plan':'apply')
 assert.equal(receipt.failure.problem,isSchemaError?'schema':undefined)
 for(const topic of ['standing-instructions','preferences'])assert.deepEqual((await store.read(scope,{topic})).entries,[])
 assert.equal(receipt.changes.length,3);assert.ok(receipt.changes.every(change=>change.operation==='delete'))
 await h.restart();assert.deepEqual((await h.host.ctx.memory.store.index(scope)).entries.map(row=>row.key),['keep-clean'])
})
