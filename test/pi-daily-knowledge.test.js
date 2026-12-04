import test from 'node:test'
import assert from 'node:assert/strict'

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
