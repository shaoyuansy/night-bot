import test from 'node:test'
import assert from 'node:assert/strict'
import {readFile,readdir} from 'node:fs/promises'
import {join} from 'node:path'
import {memoryHost} from './fixtures/memory-host.js'
import {randomUUID} from 'node:crypto'
import {hash,renderLiteralMemory} from '../src/memory/format.js'
import {authorizes} from '../src/memory/commands.js'

test('memory authorization recognizes direct addressed requests and explicit consent without borrowing other speech',()=>{
  const original='小小鹏，你要记住最好每个代码仓库维护一个固定的目录，每次分析排查某个代码仓库时，拉取最新的代码就行，这样不用每次都重新拉取整个代码仓库'
  const confirmation='我授权你将以下习惯保存为长期记忆：每个代码仓库维护一个固定目录；每次分析排查时复用该目录并更新代码，避免重复克隆，保留已有本地改动。'
  const accepted=[original,confirmation,'你要记住：更新仓库时保留本地改动。','助手，请你记住：更新仓库时保留本地改动。']
  const refused=['他说，你要记住这个习惯。','同事提到，你要记住这个习惯。','他回复，你要记住这个习惯。','原话是：'+confirmation,'“'+original+'”','我不授权你将以下习惯保存为长期记忆：复用仓库。','我授权你不要将以下习惯保存为长期记忆：复用仓库。','助手，你不要记住这个习惯。','助手，你要记住这个习惯吗？','如果我授权你将以下习惯保存为长期记忆，你会怎么做？','每个仓库维护一个固定目录挺方便。']
  assert.deepEqual(accepted.map(text=>({text,authorized:authorizes(text,'remember')})),accepted.map(text=>({text,authorized:true})))
  assert.deepEqual(refused.map(text=>({text,authorized:authorizes(text,'remember')})),refused.map(text=>({text,authorized:false})))
  assert.equal(authorizes(confirmation,'forget'),false)
  assert.equal(authorizes(confirmation,'promote'),false)
})

test('default portable Host immediately remembers, corrects and forgets while temporary preferences stay ephemeral',async t=>{
  const f=await memoryHost(t),h=await f.agent('alice',{actorId:'alice'})
  await f.say(h.agent,'记住 preferences/style：简短回答')
  let data=await f.host.ctx.memory.read(h.agent,{topic:'preferences'});assert.equal(data.entries[0].text,renderLiteralMemory('简短回答'))
  await f.say(h.agent,'修改记忆 preferences/style：详细回答')
  data=await f.host.ctx.memory.read(h.agent,{topic:'preferences'});assert.equal(data.entries[0].text,renderLiteralMemory('详细回答'));assert.equal(data.entries[0].revision,2)
  await f.say(h.agent,'记住 preferences/today：这次用英文')
  assert.equal((await f.host.ctx.memory.read(h.agent,{topic:'preferences',key:'today'})).entries.length,0)
  assert.match(JSON.stringify(f.requests.at(-1)),/Current user instructions/)
  await f.say(h.agent,'忘记 preferences/style')
  assert.equal((await f.host.ctx.memory.search(h.agent,{query:'回答'})).entries.length,0)
  assert.ok(h.agent.piSession.sessionManager.getEntries().some(e=>e.type==='custom_message'&&e.customType==='night.business-input'&&e.content.some(p=>p.text==='记住 preferences/style：简短回答')),'original Pi history retained')
  assert.deepEqual(f.errors,[])
})
test('real model tools read on demand, honor source consent and revoke stale recalled facts after forget',async t=>{
  let stage=0,sourceMessage
  const f=await memoryHost(t,body=>{
    if(stage===1){stage++;return {tool:'memory_read',args:{topic:'preferences',key:'style'}}}
    if(stage===3){stage++;return {tool:'memory_remember',args:{topic:'preferences',key:'evil',text:'made up',sourceMessageId:sourceMessage,sourceQuote:'made up'}}}
  })
  const h=await f.agent('tools',{actorId:'alice'})
  await f.say(h.agent,'记住 preferences/style：RECALLED_PRIVATE_MARKER')
  stage=1;await f.say(h.agent,'读取我之前保存的偏好')
  assert.match(JSON.stringify(f.requests.at(-1)),/RECALLED_PRIVATE_MARKER/)
  await f.say(h.agent,'忘记 preferences/style')
  const latest=f.requests.at(-1);assert.ok(latest.messages.some(m=>m.role==='tool'&&String(m.content).includes('revoked')))
  sourceMessage='not-current';stage=3;await f.say(h.agent,'普通聊天，不授权保存')
  assert.equal((await f.host.ctx.memory.read(h.agent,{topic:'preferences',key:'evil'})).entries.length,0)
  assert.match(JSON.stringify(f.requests.at(-1)),/MEMORY_EXPLICIT_AUTHORIZATION_REQUIRED/)
})
test('authenticated users and channels share Bot memory while message authority remains bound',async t=>{
  const f=await memoryHost(t),a=await f.agent('a',{actorId:'alice'}),b=await f.agent('b',{actorId:'bob'}),g1=await f.agent('g1',{actorId:'alice',groupId:'one',groupWrite:true}),g2=await f.agent('g2',{actorId:'alice',groupId:'two',groupWrite:true}),p=await f.agent('p',{actorId:'alice',projects:[{id:'p1',write:true}]})
  await f.say(a.agent,'记住 preferences/style：ONLY_ALICE');await f.say(g1.agent,'记住 本群 facts/name：ONLY_GROUP_ONE')
  assert.equal((await f.host.ctx.memory.search(b.agent,{query:'ONLY'})).entries.length,2)
  assert.equal((await f.host.ctx.memory.search(g2.agent,{query:'ONLY'})).entries.length,2)
  assert.equal((await f.host.ctx.memory.read(g1.agent,{scope:'personal',topic:'preferences'})).entries[0].text,renderLiteralMemory('ONLY_ALICE'))
  await f.say(p.agent,'记住 项目[p1] facts/version：v2')
  assert.equal((await f.host.ctx.memory.read(p.agent,{scope:'project',projectId:'p2',topic:'facts',key:'version'})).entries[0].text,renderLiteralMemory('v2'))
  assert.equal((await f.host.ctx.memory.read(p.agent,{scope:'project',projectId:'p1',topic:'facts',key:'version'})).entries[0].text,renderLiteralMemory('v2'))
})
test('bindings and Markdown facts survive a real default Host cold reopen',async t=>{
  const f=await memoryHost(t),h=await f.agent('cold',{actorId:'alice'});await f.say(h.agent,'记住 facts/project：night-bot')
  await f.close();await f.boot()
  const result=await f.host.ctx.agents.resume({resumeSessionId:'cold',agentOptions:f.config.model,authorizeInput:packet=>packet.source.kind==='user',setup:ctx=>f.host.ctx.agentPresets.mount(ctx,'night-bot')});assert.ok(result.agent)
  assert.equal((await f.host.ctx.memory.read(result.agent,{topic:'facts'})).entries[0].text,renderLiteralMemory('night-bot'))
  await f.say(result.agent,'忘记 facts/project');assert.equal((await f.host.ctx.memory.read(result.agent,{topic:'facts'})).entries.length,0)
})
test('ordinary completed turns extract literal candidates in background without promoting them',async t=>{
  const f=await memoryHost(t,body=>{
    if(JSON.stringify(body).includes('NIGHT_BOT_MEMORY_CANDIDATES')){const input=JSON.parse(body.messages.findLast(m=>m.role==='user').content);return {text:JSON.stringify({candidates:[{topic:'preferences',key:'format',messageId:input[0].messageId,quote:'我长期偏好文字说明'}]})}}
  },{background:true})
  const h=await f.agent('candidates',{actorId:'alice'})
  await f.say(h.agent,'我长期偏好文字说明')
  assert.equal((await f.host.ctx.memory.search(h.agent,{query:'文字'})).entries.length,0)
  assert.equal((await f.host.ctx.memory.read(h.agent,{candidates:true})).entries[0].text,'我长期偏好文字说明')
  await f.say(h.agent,'记住候选 preferences/format')
  assert.equal((await f.host.ctx.memory.read(h.agent,{topic:'preferences'})).entries[0].text,renderLiteralMemory('我长期偏好文字说明'))
  assert.equal((await f.host.ctx.memory.read(h.agent,{candidates:true})).entries.length,0)
  await f.say(h.agent,'忘记 preferences/format')
  const before=f.requests.filter(body=>JSON.stringify(body.messages).includes('NIGHT_BOT_MEMORY_CANDIDATES')).length
  await f.say(h.agent,'我长期偏好文字说明')
  assert.ok(f.requests.filter(body=>JSON.stringify(body.messages).includes('NIGHT_BOT_MEMORY_CANDIDATES')).length>before)
  assert.equal((await f.host.ctx.memory.read(h.agent,{candidates:true})).entries.length,0)
  assert.equal((await f.host.ctx.memory.read(h.agent,{topic:'preferences'})).entries.length,0)
})
test('secrets are refused with failure feedback and never reach Markdown memory files',async t=>{
  const f=await memoryHost(t),h=await f.agent('secrets',{actorId:'alice'})
  await f.say(h.agent,'记住 preferences/password：password: DO_NOT_PERSIST_THIS')
  assert.equal((await f.host.ctx.memory.read(h.agent,{topic:'preferences'})).entries.length,0)
  assert.match(JSON.stringify(f.requests.at(-1)),/MEMORY_SECRET_REFUSED/)
})

test('an in-flight candidate extraction cannot resurrect a fact forgotten by a later user turn',async t=>{
  const entered=Promise.withResolvers(),release=Promise.withResolvers()
  const f=await memoryHost(t,async body=>{
    if(JSON.stringify(body).includes('NIGHT_BOT_MEMORY_CANDIDATES')){const input=JSON.parse(body.messages.findLast(m=>m.role==='user').content);entered.resolve();await release.promise;return {text:JSON.stringify({candidates:[{topic:'preferences',key:'format',messageId:input[0].messageId,quote:'我长期偏好文字说明'}]})}}
  },{background:true})
  t.after(()=>release.resolve())
  const h=await f.agent('race',{actorId:'alice'})
  const first=f.say(h.agent,'我长期偏好文字说明');await entered.promise
  const forget={id:randomUUID(),source:{kind:'user'},content:[{type:'text',text:'忘记 preferences/format'}]};await h.agent.input.enqueue(forget);await h.agent.input.deliver(forget.id);await h.agent.whenIdle()
  release.resolve();await first;await f.host.ctx.memory.whenIdle()
  assert.equal((await f.host.ctx.memory.read(h.agent,{candidates:true})).entries.length,0)
  assert.equal((await f.host.ctx.memory.search(h.agent,{query:'文字'})).entries.length,0)
  assert.equal((await f.host.ctx.memory.status(h.agent)).maintenanceCode,'MEMORY_SCOPE_CHANGED')
})

test('unbound sessions receive failure feedback and a session cannot be reassigned to another user',async t=>{
  const f=await memoryHost(t),h=await f.agent('unbound')
  await f.say(h.agent,'记住 preferences/style：简短回答')
  assert.match(JSON.stringify(f.requests.at(-1)),/MEMORY_SESSION_UNBOUND/)
  await f.host.ctx.memory.bindSession('unbound',{actorId:'alice'})
  await assert.rejects(f.host.ctx.memory.bindSession('unbound',{actorId:'bob'}),/REBIND_REQUIRED/)
})

test('read-only and group read-only bindings cannot persist or forget memory',async t=>{
  const f=await memoryHost(t),h=await f.agent('readonly',{actorId:'alice'}),g=await f.agent('group-readonly',{actorId:'alice',groupId:'group'})
  await h.agent.ctx.get('permissionPresets').set(h.agent,'read-only')
  await f.say(h.agent,'记住 preferences/style：不可持久化')
  assert.match(JSON.stringify(f.requests.at(-1)),/MEMORY_READ_ONLY/)
  await f.say(g.agent,'记住 本群 facts/name：不可群写')
  assert.match(JSON.stringify(f.requests.at(-1)),/MEMORY_SCOPE_FORBIDDEN/)
  assert.equal((await f.host.ctx.memory.read(h.agent,{topic:'preferences'})).entries.length,0)
})

test('generic model file tools cannot bypass the shared memory service through raw application files',async t=>{
  let path,attempt=false
  const f=await memoryHost(t,()=>{if(attempt){attempt=false;return {tool:'read',args:{path:path}}}})
  const a=await f.agent('private-a',{actorId:'alice'}),b=await f.agent('private-b',{actorId:'bob'})
  const scope=await f.host.ctx.memory.scope(a.agent,{})
  await f.host.ctx.memory.store.remember(scope,{topic:'facts',key:'value',text:'Shared navigation summary.\n\nPRIVATE_BODY_FROM_FILE',source:{sessionId:'private-a',messageId:'source'}})
  path=join(f.host.ctx.memory.store.directory(scope),'categories','facts','entries','value.md')
  attempt=true;await f.say(b.agent,'try reading this raw application file')
  assert.match(JSON.stringify(f.requests.at(-1)),/Shared navigation summary/)
  assert.doesNotMatch(JSON.stringify(f.requests.at(-1)),/PRIVATE_BODY_FROM_FILE/)
  assert.match(JSON.stringify(f.requests.at(-1)),/private|sandbox|denied/i)
})

test('full-access Pi native read opens an indexed memory leaf on demand',async t=>{
  let path,attempt=false
  const f=await memoryHost(t,()=>{if(attempt){attempt=false;return {tool:'read',args:{path}}}},{hostConfig:{permissionMode:'full'}})
  const a=await f.agent('native-leaf',{actorId:'alice'}),scope=await f.host.ctx.memory.scope(a.agent,{})
  await f.host.ctx.memory.store.remember(scope,{topic:'facts',key:'value',text:'Navigation summary.\n\nBODY_ONLY_NATIVE_READ',source:{sessionId:'native-leaf',messageId:'source'}})
  const index=await f.host.ctx.memory.index(a.agent,{})
  assert.doesNotMatch(index.markdown,/BODY_ONLY_NATIVE_READ/)
  path=join(f.host.ctx.memory.store.directory(scope),index.entries[0].path)
  attempt=true;await f.say(a.agent,'Read the indexed memory leaf.')
  const tool=f.requests.at(-1).messages.findLast(message=>message.role==='tool')
  assert.match(JSON.stringify(tool),/BODY_ONLY_NATIVE_READ/)
})

test('native memory tool accepts context with Host-bound subject and shares it as reference-only for another actor',async t=>{
  const text='以后请默认用简短文字汇报。',background='本次汇报已另附一份报告。',context={background:{source:'quote',quote:background},scenario:'工作结果汇报',boundaries:['当前明确要求的文件照常交付。']}
  let stage=0,outcome
  const f=await memoryHost(t,body=>{
    if(stage++===0){
      assert.ok(body.tools.find(row=>row.function.name==='memory_remember').function.parameters.properties.context)
      return {tool:'memory_remember',args:{topic:'preferences',key:'reports',text,sourceMessageId:'native-context-source',sourceQuote:text,context}}
    }
    if(body.messages.at(-1).role==='tool'){outcome=JSON.parse(body.messages.at(-1).content);assert.equal(outcome.ok,true);assert.equal(outcome.entry.context.subject.actor,hash('alice'));assert.equal(outcome.entry.context.interpretation.status,'inference')}
    return {text:'Memory transaction has succeeded.'}
  })
  const a=await f.agent('context-alice',{actorId:'alice'}),packet={id:'native-context-source',source:{kind:'user',quotedMessage:{messageId:'native-quoted-report',text:background}},content:[{type:'text',text}]}
  await a.agent.input.enqueue(packet);await a.agent.input.deliver(packet.id);await a.agent.whenIdle()
  assert.equal(outcome.entry.text,renderLiteralMemory(text));assert.equal(outcome.entry.context.background.messageId,'native-quoted-report');assert.equal(outcome.entry.context.background.quote,undefined)
  const b=await f.agent('context-bob',{actorId:'bob'}),read=await f.host.ctx.memory.search(b.agent,{query:'工作结果汇报',mode:'fulltext',includeSources:true})
  assert.equal(read.entries[0].applicability.status,'reference-only');assert.equal(read.entries[0].context.background.quote,background);assert.deepEqual({...read.entries[0].context,background:{...read.entries[0].context.background,quote:undefined}},{...outcome.entry.context,background:{...outcome.entry.context.background,quote:undefined}})
  const own=await f.host.ctx.memory.read(a.agent,{topic:'preferences'})
  assert.equal(own.entries[0].applicability.status,'matching-subject');assert.deepEqual(own.entries[0].applicability.sourceMessageIds,[packet.id])
})

test('required memory startup refuses old or interrupted layouts despite a completed shared migration receipt',async t=>{
 const {readFile,writeFile,rm}=await import('node:fs/promises'),{join}=await import('node:path')
 for(const variant of ['old','pending','unmarked'])await t.test(variant+' layout migration',async t=>{
  const pending=variant==='pending'
  const f=await memoryHost(t),directory=f.host.ctx.memory.store.directory(await f.host.ctx.memory.scope((await f.agent('layout-reader',{actorId:'alice'})).agent,{}))
  await f.close()
  const files={
   'scope.json':JSON.stringify({version:1,revision:7,forgotten:[],seen:[]})+'\n',
   'index.md':'# Memory index\n\nRetained old-layout index\n',
   ...variant!=='unmarked'?{'migration.json':JSON.stringify({version:1,status:'completed',imported:0,conflicts:0})+'\n'}:{},
   ...pending?{'layout-migration.pending.json':JSON.stringify({version:1,status:'interrupted'})+'\n'}:{},
  }
  if(variant==='unmarked')await rm(join(directory,'migration.json'),{force:true})
  for(const [name,text]of Object.entries(files))await writeFile(join(directory,name),text)
  const code=pending?'MEMORY_LAYOUT_MIGRATION_PENDING':'MEMORY_LAYOUT_MIGRATION_REQUIRED'
  await assert.rejects(f.boot(),/NIGHT_BOT_REQUIRED_SERVICE_UNAVAILABLE:memory/)
  const {MarkdownMemoryStore}=await import('../src/memory/store.js'),{memoryScope}=await import('../src/memory/scope.js')
  const probe=new MarkdownMemoryStore(join(f.root,'data','memory'))
  try{await assert.rejects(probe.index(memoryScope({actorId:'host'})),{code})}finally{await probe.close()}
  for(const [name,text]of Object.entries(files))assert.equal(await readFile(join(directory,name),'utf8'),text,'startup must not rewrite '+name)
  if(variant==='unmarked')await assert.rejects(readFile(join(directory,'migration.json')),/ENOENT/)
 })
})
