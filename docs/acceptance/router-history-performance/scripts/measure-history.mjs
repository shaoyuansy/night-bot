import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdtemp,mkdir,writeFile,appendFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {performance} from 'node:perf_hooks'
import {Context} from '@deepseek-ai/cordis'
import PiPersistence from '../../../../src/pi-session-persistence.js'
import {GLOBAL_ROUTER_SESSION as id,GLOBAL_ROUTER_SCOPE} from '../../../../src/channels/router-identity.js'
import {globalRouterSessionView} from '../../../../packages/web-console/server/session-view.js'

const root=await mkdtemp(join(tmpdir(),'night-router-history-'))
const ctx=new Context(), persistence=new PiPersistence(ctx,{root})
const timestamp='2026-01-01T00:00:00.000Z', file=persistence.path(id)
const rounds=Number(process.argv[2]??4300)
assert.ok(Number.isSafeInteger(rounds)&&rounds>=100)
const hash=text=>createHash('sha256').update(text).digest('hex')
const header=JSON.stringify({type:'session',version:3,id,timestamp,cwd:root})
let parentId=null,previousCommit=null,count=0,auditCount=0,batch=[]
function add(type,fields){
  const entry={type,id: (++count).toString(36),parentId,timestamp,...fields}
  parentId=entry.id;batch.push(JSON.stringify(entry));return entry.id
}
function commit(){
  const entriesHash=hash((previousCommit===null?header+'\n':'')+batch.join('\n'))
  previousCommit=add('custom',{customType:'night.commit',data:{version:2,entryCount:count,auditCount,previousCommit,entriesHash}})
  const text=batch.join('\n')+'\n';batch=[];return text
}
function turn(n){
  const packetId=`packet-${n}`,conversationId='fixture-room',source={kind:'conversation-router',conversationId,generation:1,eventIds:[`event-${n}`]}
  const text=`合成进度 ${n}：`+'本轮只核对示例任务与说明，没有外部操作。'.repeat(18)
  const content=[{type:'text',text:'Router 请求：'+JSON.stringify({conversationId,generation:1,events:[{kind:'source.message',id:`event-${n}`,source:{sourceId:packetId,conversationId,version:1,text}}]})}]
  add('custom',{customType:'night.audit',data:{version:1,domain:'admission',kind:'enqueued',payload:{id:packetId,source,content}}});auditCount++
  const entryId=add('custom_message',{customType:'night.business-input',display:true,details:{source,packetId},content})
  add('custom',{customType:'night.audit',data:{version:1,domain:'admission',kind:'admitted',payload:{id:packetId,entryId}}});auditCount++
  add('message',{message:{role:'assistant',stopReason:'stop',timestamp:1767225600000,content:[{type:'thinking',thinking:text},{type:'text',text:`结果 ${n}`}]}})
  return commit()
}
const options={persistence,proofScope:'fixture-operator',stream:true,limit:200,executionActivity:true}
async function measure(name,extra={}){
  const requestTiming={},start=performance.now()
  const page=await globalRouterSessionView({...options,...extra,requestTiming})
  console.log(JSON.stringify({name,ms:Math.round(performance.now()-start),...Object.fromEntries(Object.entries(requestTiming).map(([k,v])=>[k,Math.round(v)])),total:page.total,returned:page.items.length}))
  assert.equal(page.status,'ready');return page
}
try {
  add('custom',{customType:'night.header',data:{storage:{engine:'pi-native',version:1},header:{id,cwd:root,runtimeOwner:'conversation-router',conversationId:GLOBAL_ROUTER_SCOPE,generation:1}}})
  const initial=[header+'\n',commit(),...Array.from({length:rounds},(_,i)=>turn(i))].join('')
  await mkdir(root,{recursive:true});await writeFile(file,initial)
  console.log(JSON.stringify({node:process.version,bytes:Buffer.byteLength(initial),commits:rounds+1}))
  const latest=await measure('cold')
  assert.equal(latest.total,rounds*3);assert.equal(latest.items.at(-1).text,`结果 ${rounds-1}`)
  assert.equal((await measure('older',{checkpoint:latest.checkpoint,before:latest.before})).items.length,200)
  for(let n=rounds;n<rounds+3;n++){
    await appendFile(file,turn(n))
    const next=await measure('append',{checkpoint:latest.checkpoint})
    assert.equal(next.items.at(-1).text,`结果 ${n}`)
  }
}finally{await ctx.fiber.dispose();await rm(root,{recursive:true,force:true})}
