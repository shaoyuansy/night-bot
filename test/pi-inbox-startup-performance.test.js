import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {createServer} from 'node:http'
import {readFile,writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {memoryHost} from './fixtures/memory-host.js'
import * as application from '../src/application.js'
import {residentDomainSpec} from '../packages/dingtalk-core/store.js'

test('resident inbox startup projects old messages via indexed earliest matching Router receipt', {timeout:300000}, async t=>{
 const fixture=await memoryHost(t),groupId='cold-message-projection',at='2026-02-01T00:00:00.000Z'
 const listener=createServer()
 await new Promise(resolve=>listener.listen(0,'127.0.0.1',resolve))
 const port=listener.address().port
 await new Promise(resolve=>listener.close(resolve))
 const config={...fixture.config,resident:{port,taskSessions:{initialize:true,instanceId:'cold-inbox-fixture',ownerActorId:'owner',webActorId:'owner',ingressEpoch:'2026-01-01T00:00:00.000Z',recoveryIntervalMs:600000}}}
 const mount=initialize=>fixture.host.ctx.plugin(application,{...config,resident:{...config.resident,taskSessions:{...config.resident.taskSessions,initialize}}})
 await mount(true)
 const path=join(fixture.host.ctx.runtimePaths.state,'tasks.sqlite'),store=fixture.host.ctx.application.store
 const messageCount=Number(process.env.NIGHT_COLD_INBOX_MESSAGES??64)
 const groupCount=Number(process.env.NIGHT_COLD_INBOX_GROUPS??1)
 const historyCount=Number(process.env.NIGHT_COLD_INBOX_ROWS??800)
 const fills=Number(process.env.NIGHT_COLD_INBOX_BODY_BYTES??4096)
 const benchmark=process.env.NIGHT_COLD_INBOX_MESSAGES!==undefined
 const groupFor=i=>groupId+'-'+i%groupCount
 const residentFile=join(fixture.host.ctx.storageDomain.root,residentDomainSpec.name+'.json')
 for(let g=0;g<groupCount;g++)await store.subscribe({groupId:groupFor(g),name:'Synthetic message history'})
 await fixture.close()
 // Fill the synthetic committed snapshot in one batch instead of making the
 // fixture's own disk writes quadratic. The real Host validates it at boot.
 const snapshot=JSON.parse(await readFile(residentFile,'utf8'))
 for(let g=0;g<groupCount;g++){
  const messages=[]
  for(let i=g;i<messageCount;i+=groupCount)messages.push({messageId:'msg-'+i,messageVersion:1,sourceKind:'channel',
   sequence:messages.length+1,text:'Source '+i,senderOpenDingTalkId:'actor',occurredAt:at,facts:[],routingStatus:'pending',agentDeliveryStatus:'pending'})
  const row=snapshot.tables.groups[groupFor(g)]
  Object.assign(row,{messages,nextSequence:messages.length+1})
 }
 await writeFile(residentFile,JSON.stringify(snapshot))
 const db=new DatabaseSync(path),first=[],fill='x'.repeat(fills)
 try{
  db.exec('DROP INDEX IF EXISTS dynamic_router_inbox_source; BEGIN')
  const sourceRow=db.prepare('INSERT INTO dynamic_sources VALUES (?,?)'),eventRow=db.prepare('INSERT INTO dynamic_router_inbox VALUES (?,?)')
  const insert=(eventId,sourceId,state,payload,conversationId=groupFor(0))=>eventRow.run(eventId,JSON.stringify({id:eventId,eventId,conversationId,kind:'source.message',sourceId,state,payload}))
  for(let i=0;i<historyCount;i++)insert('synthetic-event-'+i,'unrelated-'+i,'consumed',fill)
  for(let i=0;i<messageCount;i++){
   const sourceId='source-'+i,messageId='msg-'+i
   sourceRow.run(sourceId,JSON.stringify({sourceId,messageId,groupId:groupFor(i),version:1,routed:true,actorId:'actor',channel:'chat-room',timestamp:at}))
   insert('first-'+i,sourceId,'consumed',fill,groupFor(i))
   if(i===0)insert('later-'+i,sourceId,'consumed',fill,groupFor(i))
  }
  db.exec('COMMIT')
  if(benchmark)for(let i=0;i<messageCount;i++)first.push('first-'+i)
  else{
   const baseline=db.prepare('SELECT body FROM dynamic_router_inbox'),start=performance.now()
   for(let i=0;i<messageCount;i++)first.push(baseline.all().map(row=>JSON.parse(row.body)).find(row=>row.sourceId==='source-'+i).id)
   t.diagnostic(JSON.stringify({syntheticMessages:messageCount,unrelatedInboxRows:historyCount,oldEventBodiesRead:messageCount*(historyCount+messageCount+1),baselineLookupMs:Math.round(performance.now()-start)}))
  }
 }finally{db.close()}
 const start=performance.now()
 await fixture.boot();await mount(false)
 assert.equal((await fetch('http://127.0.0.1:'+port+'/health')).status,200)
 assert.equal((await fetch('http://127.0.0.1:'+port+'/state/tasks')).status,200)
 const coldMs=Math.round(performance.now()-start),service=fixture.host.ctx.application.tasks
 const query=sourceId=>service.store.query({kind:'router.source-status',sourceId})
 const started=performance.now(),found=[],sample=benchmark?Math.min(25,messageCount):messageCount
 for(let i=0;i<sample;i++)found.push((await query('source-'+i)).event.id)
 assert.deepEqual(found,first.slice(0,sample))
 assert.equal((await query('not-a-source')).event,null)
 const pages=await Promise.all(Array.from({length:groupCount},(_,i)=>service.observerGroupPage(groupFor(i))))
 const projected=pages.reduce((sum,page)=>sum+page.total,0)
 assert.equal(projected,messageCount)
 assert.ok(pages.flatMap(page=>page.items).every(item=>/^Source \d+$/.test(item.text)))
 assert.equal(fixture.requests.length,0,'observer startup must not replay consumed events')
 const plan=new DatabaseSync(path,{readOnly:true})
 try{
  const detail=plan.prepare(`EXPLAIN QUERY PLAN SELECT body FROM dynamic_router_inbox WHERE json_type(body,'$.sourceId')='text'
   AND json_extract(body,'$.sourceId')=? ORDER BY rowid LIMIT 1`).get('source-1').detail
  if(!process.env.NIGHT_COLD_INBOX_UNCHANGED_BASE)assert.match(detail,/SEARCH dynamic_router_inbox USING INDEX dynamic_router_inbox_source/)
 }finally{plan.close()}
 t.diagnostic(JSON.stringify({coldHostAndInboxMs:coldMs,sampleLookupMs:Math.round(performance.now()-started),projected,groups:groupCount,events:historyCount+messageCount+1,inboxPayloadBytes:fills}))
})
