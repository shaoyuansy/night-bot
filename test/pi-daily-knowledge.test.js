import test from 'node:test'
import assert from 'node:assert/strict'
import {randomBytes} from 'node:crypto'
import {channelMessage,eventually,requestEnvelope,requestText,residentRouterHost} from './fixtures/resident-router-host.js'

test('daily Router knowledge uses current group evidence, works off the normal inbox, and updates the same entry', {timeout:60000}, async t=>{
 const release=Promise.withResolvers()
 t.after(()=>release.resolve())
 const fact='合成 A03：已确认按勾选项导出 Excel。'
 const extra='合成 A03：已确认空清单导出包含表头。'
 const revoked='合成 A03：待撤回的原文。'
 let scans=0,plans=0,knowledge,lookupSeen=false,afterDaySeen=false
 const h=await residentRouterHost(t,async body=>{
  const texts=requestText(body).join('\n')
  const data=()=>JSON.parse(body.messages.findLast(row=>row.role==='user').content)
  if(texts.includes('NIGHT_BOT_DAILY_KNOWLEDGE_SCAN')){
   scans++
   const {messages}=data()
   assert.equal(body.tools,undefined)
   assert.ok(messages.every(row=>[fact,extra,revoked].includes(row.text)),JSON.stringify(messages))
   if(scans===1){assert.deepEqual(messages.map(row=>row.text),[fact,extra,revoked]);await release.promise}
   return {text:JSON.stringify({candidates:messages.map(row=>({source:row.source,quote:row.text,search:'合成 A03'}))})}
  }
  if(texts.includes('NIGHT_BOT_DAILY_KNOWLEDGE_PLAN')){
   plans++
   const {entries,source}=data()
   assert.notEqual(source.quote,revoked)
   if(entries.length){
    assert.match(entries[0].body,/按勾选项导出 Excel/)
    return {text:JSON.stringify({action:'update',target:1,body:source.quote===fact?'按勾选项导出 Excel。':'空清单导出包含表头。'})}
   }
   assert.equal(source.quote,fact)
   return {text:JSON.stringify({action:'publish',name:'合成 A03 验收',indexPath:['项目'],body:'按勾选项导出 Excel。'})}
  }
  if(texts.includes('NIGHT_BOT_MEMORY_MAINTENANCE_INDEX'))return {text:'{"groups":[],"deferred":[]}'}
  const packet=requestEnvelope(body,'Router 请求：')
  if(!packet)return {text:'处理完成'}
  const events=packet.events
  const last=body.messages.at(-1),prior=body.messages.findLast(row=>row.role==='assistant')?.tool_calls?.at(-1)?.function?.name
  if(last.role==='tool'&&prior==='resident_router_settle')return {text:'已处理'}
  const source=events.find(row=>row.source)?.source
  if(source?.messageId==='query'){
   assert.match(texts,/缺少必要背景时，先按对象或别名搜索知识库/)
   if(last.role==='tool'&&prior==='resident_knowledge_query'){
    const result=JSON.parse(last.content)
    if(result.status==='read'){lookupSeen=true;knowledge=result}
    else if(!lookupSeen){const {id,version}=result.matches[0];return {tool:'resident_knowledge_query',args:{action:'read',id,version}}}
   }else if(!lookupSeen)return {tool:'resident_knowledge_query',args:{action:'search',query:'合成 A03'}}
  }
  if(source?.messageId==='next-day')afterDaySeen=true
  return {tool:'resident_router_settle',args:{operationId:'settle-'+events[0].id,eventIds:events.map(row=>row.id),noTaskDispositions:events.filter(row=>row.source).map(row=>({eventId:row.id,outcome:'context-only',reason:'测试背景',sourceQuote:row.source.text}))}}
 },{config:{globalRouter:true},strictModelDecisions:true})
 const now=Date.now(),day=new Date(now).toISOString().slice(0,10),cutoff=Date.parse(day+'T23:59:59.999Z')
 const seed=(id,text,extra={})=>h.receive(channelMessage(id,{text,sentAt:new Date(now).toISOString(),...extra}))
 await seed('fact',fact)
 await seed('extra',extra,{conversationId:'another-group'})
 await seed('revoked',revoked)
 await seed('automated','合成 A03 自动消息',{platformFlags:{automated:true}})
 // Generate synthetic credential-shaped input at runtime. No credential is stored in source.
 const syntheticSecret='sk-'+randomBytes(18).toString('hex')
 await seed('secret','api_key: '+syntheticSecret)
 await seed('private','合成 A03 私聊原文',{type:'chat',conversationId:'alice-private'})
 await h.service.whenIdle()
 const window={day,timezone:'UTC',cutoff}
 const run=h.service.curateChannelKnowledge(window)
 try{
  await eventually(()=>scans===1,'daily knowledge model is waiting')
  await seed('revoked',revoked,{messageVersion:2,platformFlags:{retracted:true}})
  await seed('next-day','下一日事实',{sentAt:new Date(cutoff+1).toISOString()})
  await eventually(()=>afterDaySeen,'foreground Router processes before knowledge is released')
 }finally{release.resolve();await run}
 assert.equal(plans,2)
 await h.service.curateChannelKnowledge(window)
 await seed('query','合成 A03 怎么验收？',{conversationId:'other-room'})
 await eventually(()=>lookupSeen,'knowledge read from another channel conversation')
 assert.equal(knowledge.version,2)
 assert.equal(knowledge.body,'按勾选项导出 Excel。\n\n空清单导出包含表头。')
 assert.deepEqual(knowledge.indexPath,['项目'])
 assert.equal(h.sent.length,0)
})

test('daily knowledge rereads a concurrent update before adding a fact and never replaces ambiguous text', async()=>{
 const {curateDailyKnowledge}=await import('../src/work-log/knowledge-curation.js')
 const date='2026-12-01T10:00:00Z',original='旧口径。\n另一段仍用旧口径。'
 const latest=original+'\n负责人刚确认了新内容。'
 const sources=['已确认补充产品面积单位。','已确认更正旧口径。','原文不含其他结论。','已确认补充导出格式。'].map((text,i)=>({text,sourceId:String(i+1),version:1,timestamp:date}))
 let writes=0,plans=0
 await curateDailyKnowledge({day:'2026-12-01',sources,check:async()=>true,resolve:async()=>({}),
  read:async request=>request.action==='search'?{matches:[{id:'entry',version:2+writes}]}:
   {id:'entry',version:request.version,name:'产品',body:request.version===2?original:latest,indexPath:[]},
  infer:async(_,value)=>{
   if(value.messages)return JSON.stringify({candidates:value.messages.map(row=>({source:row.source,quote:row.source===3?'不存在的证据不能作为来源':row.text,search:'产品'}))})
   plans++
   if(value.source.quote===sources[0].text)return JSON.stringify({action:'skip'})
   if(value.source.quote===sources[1].text)return JSON.stringify({action:'update',target:1,before:'旧口径。',body:'改成新口径。'})
   assert.equal(value.entries[0].body,writes===0?original:latest)
   return JSON.stringify({action:'update',target:1,body:'支持 Excel。'})
  },
  write:async (request,options)=>{
   await options.validate()
   assert.equal(options.source.sourceId,'4')
   assert.deepEqual(request,{action:'update',kind:'knowledge',id:'entry',expectedVersion:2+writes,body:(writes===0?original:latest)+'\n\n支持 Excel。'})
   if(writes++===0)throw Object.assign(Error('another write won'),{code:'SHARED_VERSION_CONFLICT'})
  },
 })
 assert.equal(plans,4)
 assert.equal(writes,2)
})

test('daily knowledge keeps a repeatedly conflicting page eligible for retry',async()=>{
 const {curateDailyKnowledge}=await import('../src/work-log/knowledge-curation.js')
 const source={sourceId:'repeated-conflict',version:1,timestamp:'2026-12-01T09:00:00Z',text:'确认产品支持 Excel 导出。'}
 let searches=0,writes=0
 await assert.rejects(curateDailyKnowledge({day:'2026-12-01',sources:[source],check:async()=>true,resolve:async()=>({}),
  read:async request=>request.action==='search'
   ?{matches:[{id:'entry',version:++searches}]}
   :{id:'entry',version:request.version,name:'产品',body:'已有知识。',indexPath:[]},
  infer:async(_,value)=>JSON.stringify(value.messages
   ?{candidates:[{source:1,quote:source.text,search:'产品'}]}
   :{action:'update',target:1,body:'支持 Excel 导出。'}),
  write:async()=>{
   writes++
   throw Object.assign(Error('another write won'),{code:'SHARED_VERSION_CONFLICT'})
  },
 }),{code:'SHARED_VERSION_CONFLICT'})
 assert.equal(searches,2)
 assert.equal(writes,2)
})

test('an existing long item exposes bounded passages and appends to the intact version',async()=>{
 const {curateDailyKnowledge}=await import('../src/work-log/knowledge-curation.js')
 const source={sourceId:'long',version:1,timestamp:'2026-12-01T09:00:00Z',text:'已确认产品新增 CSV 导出。'}
 const previous='已有范围。\n'+('保留原有说明。'.repeat(680))+'\n末尾原段落。'
 let writes=0
 await curateDailyKnowledge({day:'2026-12-01',sources:[source],check:async()=>true,resolve:async()=>({}),
  read:async request=>request.action==='search'?{matches:[{id:'long-item',version:4}]}:{id:'long-item',version:4,name:'产品',indexPath:[],body:previous},
  infer:async(_,input)=>input.messages?JSON.stringify({candidates:[{source:1,quote:source.text,search:'产品'}]}):(()=>{
   assert.equal(input.entries[0].truncated,true)
   assert.ok(input.entries[0].body.length<1900)
   assert.match(input.entries[0].body,/末尾原段落/)
   return JSON.stringify({action:'update',target:1,body:'新增 CSV 导出。'})
  })(),
  write:async(request,options)=>{writes++;await options.validate();assert.equal(request.expectedVersion,4);assert.equal(request.body,previous+'\n\n新增 CSV 导出。')},
 })
 assert.equal(writes,1)
})
