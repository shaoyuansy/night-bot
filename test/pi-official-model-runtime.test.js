import test from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {Context} from '@deepseek-ai/cordis'
import {OfficialPiModelRuntime} from '../src/pi-official-model-runtime.js'
import {registerHooks} from 'node:module'
import {preloadPiProtocols,resolvePiProfiles} from '../src/pi-provider-catalog.js'
import {piAuthentication} from '../src/pi-provider-auth.js'
import {createAgentSession,SessionManager,SettingsManager,DefaultResourceLoader} from '@earendil-works/pi-coding-agent'
import {mkdtemp,mkdir,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
test.afterEach(()=>test.mock.restoreAll())
const declaration=baseURL=>({fixture:{api:'openai-completions',baseURL,apiKeyEnv:'FIXTURE_KEY',headers:{'x-profile':'preserved'},streamIdleTimeoutMs:process.platform==='win32'?5000:1000,models:[{id:'m',maxTokens:64,contextWindow:8192,compat:{supportsDeveloperRole:false}}]}})
function fixture(raw,environment={FIXTURE_KEY:'private-fixture-key'},diagnostics=[]) {
 const write=process.stderr.write
 test.mock.method(process.stderr,'write',function(chunk,...args){
  if(String(chunk).startsWith('NIGHT_MODEL_REQUEST_FAILED ')){diagnostics.push(String(chunk));return true}
  return write.call(this,chunk,...args)
 })
 let profiles=resolvePiProfiles(raw,{deferred:true})
 const auth=piAuthentication({getEnvironment:name=>environment[name],fileExists:async()=>{throw Error('home file access forbidden')}})
 const runtime=new OfficialPiModelRuntime({get:()=>undefined},()=>profiles,auth)
 return {runtime,diagnostics,update(value){profiles=resolvePiProfiles(value,{deferred:true})}}
}
async function serverFixture(t,handler) {const server=createServer(handler);await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>{server.closeAllConnections();return new Promise(resolve=>server.close(resolve))});return `http://127.0.0.1:${server.address().port}/v1`}
function respond(res,text='OFFICIAL_DIRECT') {res.writeHead(200,{'content-type':'text/event-stream'});res.write('data: '+JSON.stringify({id:'native-stream',object:'chat.completion.chunk',model:'m',choices:[{index:0,delta:{role:'assistant',content:text},finish_reason:null}]})+'\n\n');res.write('data: '+JSON.stringify({id:'native-stream',object:'chat.completion.chunk',model:'m',choices:[{index:0,delta:{},finish_reason:'stop'}],usage:{prompt_tokens:2,completion_tokens:3,total_tokens:5}})+'\n\ndata: [DONE]\n\n');res.end()}
test('selected official protocol is really imported once without requests or credential access',async t=>{
 const loaded=[],hook=registerHooks({load(url,context,next){if(/\/api\/(anthropic-messages|openai-completions|openai-responses)\.js$/.test(url))loaded.push(url.split('/').at(-1));return next(url,context)}})
 t.after(()=>hook.deregister())
 const fetch=t.mock.method(globalThis,'fetch',async()=>{throw Error('Preloading must not request a model')})
 const profiles=resolvePiProfiles({selected:{api:'anthropic-messages',baseURL:'http://127.0.0.1:1',models:[{id:'m'}]},unused:declaration('http://127.0.0.1:1').fixture,invalid:{models:[{id:'broken'}]}},{deferred:true})
 Object.defineProperty(profiles.get('selected'),'apiKeyEnv',{get(){throw Error('Credential reference must not be read')}})
 const selections=[{provider:'selected',model:'m'},{provider:'invalid',model:'broken'},{provider:'missing',model:'m'}]
 assert.deepEqual(await preloadPiProtocols(profiles,selections),['anthropic-messages'])
 assert.deepEqual(await preloadPiProtocols(profiles,selections),['anthropic-messages'])
 assert.deepEqual(loaded,['anthropic-messages.js']);assert.equal(fetch.mock.callCount(),0)
})

test('official runtime serves only configured models with explicit controls and no home stores',async()=>{
 const f=fixture(declaration('http://127.0.0.1:1/v1')),resolved=await f.runtime.resolve({provider:'fixture',model:'m'})
 assert.equal(resolved.model.id,'m');assert.equal(resolved.model.compat.supportsDeveloperRole,false);assert.equal(resolved.requestOptions.maxTokens,64);assert.equal(resolved.thinkingLevel,undefined)
 assert.equal(resolved.modelRuntime.getModels('openai').length,0);assert.deepEqual(resolved.modelRuntime.getModels().map(model=>model.provider),['fixture'])
 assert.ok(!JSON.stringify({model:resolved.model,requestOptions:resolved.requestOptions}).includes('private-fixture-key'))
 await assert.rejects(f.runtime.resolve({provider:'fixture',model:'m',maxTokens:65}),{code:'INVALID_MODEL_MAX_TOKENS'})
 await assert.rejects(f.runtime.resolve({provider:'fixture',model:'m',reasoningEffort:'high'}),{code:'UNSUPPORTED_REASONING_EFFORT'})
 await assert.rejects(f.runtime.resolve({provider:'openai',model:'m'}),{code:'NO_ADAPTER'})
 await assert.rejects(f.runtime.resolve({provider:'fixture',model:'m',stop:['unsafe ignored control']}),{code:'UNSUPPORTED_OPTION'})
})
test('official default SDK streams directly through ModelRuntime with scoped auth, compat, headers and output cap',async t=>{
 const received=[],base=await serverFixture(t,async(req,res)=>{let body='';for await(const chunk of req)body+=chunk;received.push({headers:req.headers,body:JSON.parse(body)});respond(res)})
 const f=fixture(declaration(base)),resolved=await f.runtime.resolve({provider:'fixture',model:'m'})
 const root=await mkdtemp(join(tmpdir(),'night-official-runtime-')),agentDir=join(root,'agent');await mkdir(agentDir);t.after(()=>rm(root,{recursive:true,force:true}))
 const settings=SettingsManager.inMemory({compaction:{enabled:false},retry:{enabled:false}}),loader=new DefaultResourceLoader({cwd:root,agentDir,settingsManager:settings,noExtensions:true,disabledBuiltinExtensions:['mcp'],noSkills:true,noPromptTemplates:true,noThemes:true,noContextFiles:true});await loader.reload()
 const {session}=await createAgentSession({cwd:root,agentDir,modelRuntime:resolved.modelRuntime,model:resolved.model,thinkingLevel:resolved.thinkingLevel,settingsManager:settings,resourceLoader:loader,sessionManager:SessionManager.inMemory(root),noTools:'all'})
 t.after(()=>session.dispose());await session.prompt('direct official request')
 assert.equal(session.getLastAssistantText(),'OFFICIAL_DIRECT');assert.equal(received.length,1);assert.equal(received[0].headers.authorization,'Bearer private-fixture-key');assert.equal(received[0].headers['x-profile'],'preserved');assert.ok((received[0].body.max_tokens??received[0].body.max_completion_tokens)>0);assert.ok((received[0].body.max_tokens??received[0].body.max_completion_tokens)<=64)
 await resolved.modelRuntime.streamSimple(resolved.model,{messages:[{role:'user',content:'direct cap',timestamp:1}]},resolved.requestOptions).result();assert.equal(received.at(-1).body.max_tokens??received.at(-1).body.max_completion_tokens,64,JSON.stringify(received.map(item=>({max_tokens:item.body.max_tokens,max_completion_tokens:item.body.max_completion_tokens}))))
})
test('official registry updates replace or remove declared routes and fence an unresolved old configuration',async()=>{
 const f=fixture(declaration('http://127.0.0.1:1/v1')),first=await f.runtime.resolve({provider:'fixture',model:'m'})
 f.update({fixture:{...declaration('http://127.0.0.1:2/v1').fixture,models:[{id:'new',maxTokens:12}]}})
 const stale=await first.modelRuntime.streamSimple(first.model,{messages:[{role:'user',content:'no dispatch',timestamp:1}]}).result();assert.match(stale.errorMessage,/configuration changed/)
 const next=await f.runtime.resolve({provider:'fixture',model:'new'});assert.equal(next.modelRuntime,first.modelRuntime);assert.equal(next.modelRuntime.getModel('fixture','m'),undefined)
 f.update({});await assert.rejects(f.runtime.resolve({provider:'fixture',model:'new'}),{code:'NO_ADAPTER'});assert.equal(next.modelRuntime.getModels('fixture').length,0)
})
test('credential capabilities isolate actors and keys resolve late without entering model metadata',async t=>{
 const seen=[],base=await serverFixture(t,async(req,res)=>{for await(const _ of req){}seen.push(req.headers.authorization);respond(res)})
 const raw=declaration(base),f=fixture(raw),capability=key=>({resolve:async()=>({value:key}),readRecord:async()=>undefined,listRecords:async()=>[]}),a=capability('actor-a-key'),b=capability('actor-b-key')
 const one=await f.runtime.resolve({provider:'fixture',model:'m'},{credentials:a}),two=await f.runtime.resolve({provider:'fixture',model:'m'},{credentials:b})
 assert.notEqual(one.modelRuntime,two.modelRuntime)
 await one.modelRuntime.streamSimple(one.model,{messages:[{role:'user',content:'one',timestamp:1}]}).result();await two.modelRuntime.streamSimple(two.model,{messages:[{role:'user',content:'two',timestamp:1}]}).result()
 assert.deepEqual(seen,['Bearer actor-a-key','Bearer actor-b-key']);a.resolve=async()=>({value:'actor-a-rotated'})
 await one.modelRuntime.streamSimple(one.model,{messages:[{role:'user',content:'rotated',timestamp:1}]}).result();assert.equal(seen.at(-1),'Bearer actor-a-rotated');assert.ok(!JSON.stringify(one.model).includes('actor-a'))
})
test('self-triggered stream idle timeout is retryable, unlike caller cancellation',async t=>{
 const base=await serverFixture(t,async(req,res)=>{for await(const _ of req){}res.writeHead(200,{'content-type':'text/event-stream'});res.flushHeaders()})
 const raw=declaration(base);raw.fixture.streamIdleTimeoutMs=30
 const f=fixture(raw),resolved=await f.runtime.resolve({provider:'fixture',model:'m'}),result=await resolved.modelRuntime.streamSimple(resolved.model,{messages:[{role:'user',content:'stall',timestamp:1}]}).result()
 assert.equal(result.stopReason,'error');assert.equal(result.content.length,0)
 assert.equal(result.errorMessage,'Provider stream idle timeout')
 assert.equal(diagnosticBody(f.diagnostics[0]).timeoutKind,'stream-idle')
})

test('official scripted provider preserves native signatures and requires no file model/auth stores',async()=>{
 const {ModelRuntime}=await import('@earendil-works/pi-coding-agent'),{InMemoryModelsStore,createAssistantMessageEventStream}=await import('@earendil-works/pi-ai')
 const profiles=resolvePiProfiles(declaration('http://127.0.0.1:1/v1')),profile=profiles.get('fixture'),model=profile.models[0]
 delete profile.api
 const final={role:'assistant',provider:'fixture',api:model.api,model:'m',responseId:'opaque-native-response',content:[{type:'text',text:'SCRIPTED_NATIVE',textSignature:'opaque-native-signature'}],stopReason:'stop',timestamp:1,usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}}
 profile.baseProvider={id:'fixture',auth:{},getModels:()=>[model],streamSimple(){const stream=createAssistantMessageEventStream();queueMicrotask(()=>{stream.push({type:'done',reason:'stop',message:final});stream.end(final)});return stream}}
 let options
 const service=new OfficialPiModelRuntime({get:()=>undefined},()=>profiles,piAuthentication({getEnvironment:()=> 'script-only-key'}),{createRuntime:async input=>{options=input;return ModelRuntime.create(input)}})
 const resolved=await service.resolve({provider:'fixture',model:'m'}),events=[]
 const stream=resolved.modelRuntime.streamSimple(resolved.model,{messages:[{role:'user',content:'script',timestamp:1}]})
 for await(const event of stream)events.push(event)
 const result=await stream.result();assert.equal(result,final);assert.equal(events.at(-1).message,final);assert.equal(result.content[0].textSignature,'opaque-native-signature')
 assert.equal(options.modelsPath,null);assert.ok(options.modelsStore instanceof InMemoryModelsStore);assert.equal(options.allowModelNetwork,false);assert.equal(options.refreshOnCreate,false);assert.ok(options.credentials)
})
test('dynamic replacement with the same model id cannot dispatch a stale endpoint descriptor',async()=>{
 const f=fixture(declaration('http://127.0.0.1:1/v1')),old=await f.runtime.resolve({provider:'fixture',model:'m'})
 f.update(declaration('http://127.0.0.1:2/v1'));const fresh=await f.runtime.resolve({provider:'fixture',model:'m'})
 const result=await fresh.modelRuntime.streamSimple(old.model,{messages:[{role:'user',content:'blocked',timestamp:1}]}).result()
 assert.match(result.errorMessage,/configuration changed/);assert.equal(fresh.model.baseUrl,'http://127.0.0.1:2/v1')
})
test('missing actor credentials fail without borrowing a global configured key',async t=>{
 let requests=0;const base=await serverFixture(t,async(req,res)=>{requests++;for await(const _ of req){}respond(res)})
 const f=fixture(declaration(base)),resolved=await f.runtime.resolve({provider:'fixture',model:'m'},{credentials:{resolve:async()=>undefined,readRecord:async()=>undefined,listRecords:async()=>[]}})
 const result=await resolved.modelRuntime.streamSimple(resolved.model,{messages:[{role:'user',content:'denied',timestamp:1}]}).result()
 assert.equal(result.stopReason,'error');assert.equal(requests,0);assert.ok(!JSON.stringify(result).includes('private-fixture-key'))
})

test('official runtime close aborts and joins an admitted direct stream and refuses later resolve',async t=>{
 let entered;const started=new Promise(resolve=>entered=resolve)
 const base=await serverFixture(t,async(req,res)=>{for await(const _ of req){}res.writeHead(200,{'content-type':'text/event-stream'});res.flushHeaders();entered()})
 const f=fixture(declaration(base)),resolved=await f.runtime.resolve({provider:'fixture',model:'m'})
 const result=resolved.modelRuntime.streamSimple(resolved.model,{messages:[{role:'user',content:'close',timestamp:1}]}).result()
 await started;await f.runtime.close();assert.ok(['error','aborted'].includes((await result).stopReason))
 await assert.rejects(f.runtime.resolve({provider:'fixture',model:'m'}),{code:'OFFICIAL_MODEL_RUNTIME_CLOSED'})
})
test('actual Host exposes only the official runtime plus metadata routes',async t=>{
 const {createHost}=await import('../src/host.js')
 const base=await serverFixture(t,async(req,res)=>{for await(const _ of req){}respond(res,'HOST_OFFICIAL_RUNTIME')})
 const root=await mkdtemp(join(tmpdir(),'night-official-host-'));let host
 t.after(async()=>{await host?.close();await rm(root,{recursive:true,force:true})})
 const order=[],hook=registerHooks({resolve(specifier,context,next){if(specifier.startsWith('@earendil-works/pi-ai/api/'))order.push(specifier);return next(specifier,context)}})
 t.after(()=>hook.deregister())
 const source=`export const inject=['officialAgentFactory'];export function apply(ctx){ctx.provide('preloadGateChecked',true)}`
 host=await createHost({stateDir:join(root,'state'),workspaceDir:join(root,'work'),model:{provider:'fixture',model:'m'},providers:{...declaration(base),triage:{api:'anthropic-messages',baseURL:'http://127.0.0.1:1',models:[{id:'triage'}]}},roleModels:{triage:{provider:'triage',model:'triage'}}},{environmentOptions:{cwd:root,home:root,inherited:{FIXTURE_KEY:'host-scoped-fixture-key'}},extraPlugins:[{name:'data:text/javascript,'+encodeURIComponent(source)}]})
 assert.equal(host.ctx.get('preloadGateChecked'),true);assert.ok(order.includes('@earendil-works/pi-ai/api/openai-completions'));assert.ok(!order.includes('@earendil-works/pi-ai/api/anthropic-messages'),'retired triage selection must not preload a protocol')
 const api=host.ctx.nativePiProvider;assert.equal(host.ctx.get('llm'),undefined);assert.equal(host.ctx.get('llmRetry'),undefined);assert.equal(api.adapter,undefined);assert.equal(host.ctx.nativeModelRoutes.stream,undefined);assert.ok(api.profiles);assert.ok(api.official instanceof OfficialPiModelRuntime)
 const resolved=await api.official.resolve({provider:'fixture',model:'m'}),message=await resolved.modelRuntime.streamSimple(resolved.model,{messages:[{role:'user',content:'host-direct',timestamp:1}]}).result()
 assert.equal(message.content[0].text,'HOST_OFFICIAL_RUNTIME')
})

test('official idle budget resets on native event progress rather than becoming a total deadline',async t=>{
 const base=await serverFixture(t,async(req,res)=>{
  for await(const _ of req){}res.writeHead(200,{'content-type':'text/event-stream'})
  let count=0
  const timer=setInterval(()=>{if(count++<6)res.write('data: '+JSON.stringify({id:'progress',object:'chat.completion.chunk',model:'m',choices:[{index:0,delta:{content:'x'},finish_reason:null}]})+'\n\n');else {clearInterval(timer);res.end('data: '+JSON.stringify({id:'progress',object:'chat.completion.chunk',model:'m',choices:[{index:0,delta:{},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n')}},200)
  res.on('close',()=>clearInterval(timer))
 })
 const raw=declaration(base);raw.fixture.streamIdleTimeoutMs=1000
 const f=fixture(raw),resolved=await f.runtime.resolve({provider:'fixture',model:'m'}),started=Date.now()
 const result=await resolved.modelRuntime.streamSimple(resolved.model,{messages:[{role:'user',content:'progress',timestamp:1}]}).result()
 assert.equal(result.stopReason,'stop');assert.equal(result.content[0].text,'xxxxxx');assert.ok(Date.now()-started>1000)
})
test('caller cancellation terminates an official stream without converting it to a Night finish event',async t=>{
 let entered;const started=new Promise(resolve=>entered=resolve),base=await serverFixture(t,async(req,res)=>{for await(const _ of req){}res.writeHead(200,{'content-type':'text/event-stream'});res.flushHeaders();entered()})
 const f=fixture(declaration(base)),resolved=await f.runtime.resolve({provider:'fixture',model:'m'}),abort=new AbortController(),stream=resolved.modelRuntime.streamSimple(resolved.model,{messages:[{role:'user',content:'cancel',timestamp:1}]},{signal:abort.signal})
 const done=stream.result();await started;abort.abort(new Error('caller cancelled'))
 const result=await done;assert.ok(['error','aborted'].includes(result.stopReason));assert.equal(result.role,'assistant');await f.runtime.close()
})

test('official caller header suppression stays null rather than becoming a secret-bearing literal header',async t=>{
 const seen=[],base=await serverFixture(t,async(req,res)=>{for await(const _ of req){}seen.push(req.headers);respond(res)})
 const f=fixture(declaration(base)),resolved=await f.runtime.resolve({provider:'fixture',model:'m'})
 await resolved.modelRuntime.streamSimple(resolved.model,{messages:[{role:'user',content:'headers',timestamp:1}]},{headers:{'x-profile':null}}).result()
 assert.equal(seen[0]['x-profile'],undefined);assert.equal(seen[0].authorization,'Bearer private-fixture-key');await f.runtime.close()
})

test('official runtime shutdown drains an admitted uncooperative credential read before any provider effect',async t=>{
 let blocked=false,entered;const reading=new Promise(resolve=>entered=resolve),release=Promise.withResolvers();let requests=0
 const base=await serverFixture(t,async(req,res)=>{requests++;for await(const _ of req){}respond(res)})
 const profiles=resolvePiProfiles(declaration(base)),authentication=piAuthentication({getEnvironment:async()=>{if(blocked){entered();await release.promise}return 'late-secret-never-dispatched'}}),service=new OfficialPiModelRuntime({get:()=>undefined},()=>profiles,authentication)
 const resolved=await service.resolve({provider:'fixture',model:'m'});blocked=true
 const result=resolved.modelRuntime.streamSimple(resolved.model,{messages:[{role:'user',content:'auth drain',timestamp:1}]}).result()
 await reading;let closed=false;const closing=service.close().then(()=>closed=true);await new Promise(resolve=>setImmediate(resolve));assert.equal(closed,false)
 release.resolve();await closing;assert.equal((await result).stopReason,'error');assert.equal(requests,0)
})

test('unspecified reasoning delegates to official SDK initialization for a high-only model',async t=>{
 const {getSupportedThinkingLevels}=await import('@earendil-works/pi-ai')
 const raw=declaration('http://127.0.0.1:1/never-dispatch');raw.fixture.models[0].reasoningEfforts={high:'enabled'}
 const f=fixture(raw),resolved=await f.runtime.resolve({provider:'fixture',model:'m'})
 assert.equal(resolved.thinkingLevel,undefined);assert.deepEqual(getSupportedThinkingLevels(resolved.model),['high'])
 await assert.rejects(f.runtime.resolve({provider:'fixture',model:'m',reasoningEffort:'medium'}),{code:'UNSUPPORTED_REASONING_EFFORT'})
 assert.equal((await f.runtime.resolve({provider:'fixture',model:'m',reasoningEffort:'high'})).thinkingLevel,'high')
 const root=await mkdtemp(join(tmpdir(),'night-official-thinking-')),agentDir=join(root,'agent');await mkdir(agentDir);t.after(()=>rm(root,{recursive:true,force:true}))
 const settings=SettingsManager.inMemory({retry:{enabled:false},compaction:{enabled:false},cacheWarming:'off'}),loader=new DefaultResourceLoader({cwd:root,agentDir,settingsManager:settings,noExtensions:true,disabledBuiltinExtensions:['mcp'],noSkills:true,noPromptTemplates:true,noThemes:true,noContextFiles:true});await loader.reload()
 const {session}=await createAgentSession({cwd:root,agentDir,modelRuntime:resolved.modelRuntime,model:resolved.model,thinkingLevel:resolved.thinkingLevel,sessionManager:SessionManager.inMemory(root),settingsManager:settings,resourceLoader:loader,noTools:'all'});t.after(()=>session.dispose())
 assert.equal(session.thinkingLevel,'high');assert.ok(getSupportedThinkingLevels(resolved.model).includes(session.thinkingLevel))
})

const diagnosticBody=entry=>JSON.parse(entry.slice('NIGHT_MODEL_REQUEST_FAILED '.length))
test('Anthropic success and overflow diagnostics record the actual outbound shape without its content',async t=>{
 let wire,success=false
 const base=await serverFixture(t,async(req,res)=>{
  let body='';for await(const chunk of req)body+=chunk
  const {messages,system,tools}=JSON.parse(body)
  const bytes=value=>Buffer.byteLength(JSON.stringify(value))
  wire={bodyBytes:Buffer.byteLength(body),messageCount:messages.length,messagesBytes:bytes(messages),systemBytes:bytes(system),toolsBytes:bytes(tools)}
  if(success){
   res.writeHead(200,{'content-type':'text/event-stream'})
   const events=[
    {type:'message_start',message:{id:'m1',type:'message',role:'assistant',model:'m',content:[],usage:{input_tokens:42,cache_read_input_tokens:128,cache_creation_input_tokens:16,output_tokens:0}}},
    {type:'message_delta',delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:1}},
    {type:'message_stop'},
   ]
   return res.end(events.map(e=>`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''))
  }
  res.writeHead(400,{'content-type':'application/json'})
  res.end(JSON.stringify({type:'error',error:{type:'invalid_request_error',message:'prompt is too long: 274574 tokens > 272000 maximum'}}))
 })
 test.mock.restoreAll()
 const output=[]
 const write=process.stderr.write
 t.mock.method(process.stderr,'write',function(chunk,...args){
  if(/^NIGHT_MODEL_REQUEST_(FAILED|SUCCEEDED) /.test(String(chunk))){output.push(String(chunk));return true}
  return write.call(this,chunk,...args)
 })
 const profiles=resolvePiProfiles({fixture:{api:'anthropic-messages',baseURL:base,apiKeyEnv:'FIXTURE_KEY',models:[{id:'m'}]}},{deferred:true})
 const runtime=new OfficialPiModelRuntime(new Context(),()=>profiles,piAuthentication({getEnvironment:()=> 'private-fixture-key'}))
 const f={runtime,diagnostics:output}
 const r=await f.runtime.resolve({provider:'fixture',model:'m'})
 await r.modelRuntime.streamSimple(r.model,{systemPrompt:'fixture-system-private',messages:[{role:'user',content:'fixture-user-private',timestamp:1}],tools:[{name:'fixture_tool',description:'fixture-tool-private',parameters:{type:'object',properties:{}}}]},r.requestOptions).result()
 assert.ok(wire)
 const record=diagnosticBody(f.diagnostics.at(-1))
 assert.deepEqual(record.requestShape,wire)
 assert.equal(record.upstreamInputTokens,274574);assert.equal(record.upstreamInputLimit,272000)
 success=true
 await r.modelRuntime.streamSimple(r.model,{systemPrompt:'fixture-system-private',messages:[{role:'user',content:'fixture-user-private',timestamp:1}],tools:[{name:'fixture_tool',description:'fixture-tool-private',parameters:{type:'object',properties:{}}}]},{...r.requestOptions,sessionId:'fixture-session'}).result()
 assert.equal(output.length,2)
 assert.match(output[1],/^NIGHT_MODEL_REQUEST_SUCCEEDED /)
 const succeeded=JSON.parse(output[1].slice('NIGHT_MODEL_REQUEST_SUCCEEDED '.length))
 assert.deepEqual(succeeded.requestShape,wire)
 assert.deepEqual(succeeded.inputUsage,{input:42,cacheRead:128,cacheWrite:16})
 assert.equal(succeeded.sessionId,'fixture-session')
 assert.doesNotMatch(output.join(''),/fixture-(system|user|tool)-private|private-fixture-key/)
})
test('real HTTP timeout records a correlatable, privacy-safe failed attempt across the SDK',async t=>{
 const seen=[]
 const base=await serverFixture(t,async(req,res)=>{seen.push(req.headers['x-night-request-id']);for await(const _ of req){};void res})
 const raw=declaration(base)
 Object.assign(raw.fixture,{streamIdleTimeoutMs:5000,retry:{provider:{timeoutMs:400,maxRetries:0}}})
 const f=fixture(raw),r=await f.runtime.resolve({provider:'fixture',model:'m'})
 const result=await r.modelRuntime.streamSimple(r.model,{messages:[{role:'user',content:'private-business-payload',timestamp:1}]},{...r.requestOptions,sessionId:'fixture-session'}).result()
 assert.match(result.errorMessage,/timed? out|timeout/i)
 assert.equal(seen.length,1)
 assert.equal(f.diagnostics.length,1)
 const record=diagnosticBody(f.diagnostics[0])
 assert.equal(record.requestId,seen[0]);assert.equal(record.sessionId,'fixture-session')
 assert.equal(record.stage,'awaiting-http-response');assert.equal(record.httpAttempts,1);assert.equal(record.failureCode,'TIMEOUT');assert.ok(record.elapsedMs>=100)
 assert.equal(record.httpStatus,undefined)
 assert.doesNotMatch(f.diagnostics[0],/private-fixture-key|private-business-payload|127\.0\.0\.1/)
})

test('only bounded transport codes and selected response identifiers enter diagnostics',async t=>{
 const raw=declaration('http://127.0.0.1:1/v1');raw.fixture.retry={provider:{maxRetries:0}}
 const f=fixture(raw),r=await f.runtime.resolve({provider:'fixture',model:'m'}),context={messages:[{role:'user',content:'fixture-secret-prompt',timestamp:1}]}
 await r.modelRuntime.streamSimple(r.model,context,{...r.requestOptions,fetch:async()=>{throw new TypeError('private raw error',{cause:Object.assign(new Error('raw gateway route'),{code:'ENOTFOUND'})})}}).result()
 await r.modelRuntime.streamSimple(r.model,context,{...r.requestOptions,fetch:async()=>new Response('fixture-private-upstream-body',{status:504,headers:{'x-request-id':'gateway-432','set-cookie':'private-session-secret'}})}).result()
 assert.equal(f.diagnostics.length,2)
 const [transport, http]=f.diagnostics.map(diagnosticBody)
 assert.equal(transport.transportCode,'ENOTFOUND');assert.equal(transport.stage,'awaiting-http-response')
 assert.equal(http.httpStatus,504);assert.equal(http.upstreamRequestId,'gateway-432');assert.equal(http.stage,'response-headers')
 assert.doesNotMatch(f.diagnostics.join(' '),/private raw error|raw gateway route|fixture-secret-prompt|fixture-private-upstream-body|private-session-secret/)
})

test('wire preflight counts final system prompt, tool schemas and history together',async t=>{
 const seen=[]
 const base=await serverFixture(t,async(req,res)=>{let body='';for await(const chunk of req)body+=chunk;seen.push(JSON.parse(body));respond(res)})
 const f=fixture(declaration(base)),r=await f.runtime.resolve({provider:'fixture',model:'m'})
 const context={systemPrompt:'s'.repeat(10000),tools:[{name:'fixture',description:'d'.repeat(10000),parameters:{type:'object',properties:{}}}],messages:[{role:'user',content:'h'.repeat(11000),timestamp:1}]}
 assert.equal((await r.modelRuntime.streamSimple(r.model,context,r.requestOptions).result()).stopReason,'stop')
 const tooLong={...context,messages:[{role:'user',content:'h'.repeat(14000),timestamp:1}]}
 const result=await r.modelRuntime.streamSimple(r.model,tooLong,r.requestOptions).result()
 assert.equal(result.stopReason,'error');assert.match(result.errorMessage,/context window exceeded before dispatch/i)
 assert.equal(seen.length,1)
 const record=diagnosticBody(f.diagnostics.at(-1))
 assert.equal(record.stage,'before-dispatch');assert.equal(record.httpAttempts,0);assert.ok(record.estimatedInputTokens>record.inputLimit)
})

test('HTTP 400 prompt overflow is not retried unchanged by Pi SDK',async t=>{
 const seen=[]
 const base=await serverFixture(t,async(req,res)=>{let body='';for await(const chunk of req)body+=chunk;seen.push(JSON.parse(body));res.writeHead(400,{'content-type':'application/json','x-request-id':'gateway-overflow'});res.end(JSON.stringify({error:{type:'invalid_request_error',message:'prompt is too long: 483735 tokens > 472000 maximum'}}))})
 const raw=declaration(base);raw.fixture.retry={provider:{maxRetries:2}}
 const f=fixture(raw),r=await f.runtime.resolve({provider:'fixture',model:'m'}),root=await mkdtemp(join(tmpdir(),'night-overflow-sdk-')),agentDir=join(root,'agent');await mkdir(agentDir)
 t.after(()=>rm(root,{recursive:true,force:true}))
 const settings=SettingsManager.inMemory({compaction:{enabled:false},retry:{enabled:true,maxRetries:2,baseDelayMs:1}}),loader=new DefaultResourceLoader({cwd:root,agentDir,settingsManager:settings,noExtensions:true,disabledBuiltinExtensions:['mcp'],noSkills:true,noPromptTemplates:true,noThemes:true,noContextFiles:true});await loader.reload()
 const {session}=await createAgentSession({cwd:root,agentDir,modelRuntime:r.modelRuntime,model:r.model,settingsManager:settings,resourceLoader:loader,sessionManager:SessionManager.inMemory(root),noTools:'all'})
 const retries=[];session.subscribe(event=>{if(event.type==='auto_retry_start')retries.push(event)})
 t.after(()=>session.dispose());await session.prompt('fixture within estimated budget')
 assert.equal(seen.length,1);assert.equal(retries.length,0)
 const record=diagnosticBody(f.diagnostics.at(-1))
 assert.equal(record.failureCode,'CONTEXT_WINDOW_EXCEEDED');assert.equal(record.httpStatus,400);assert.equal(record.upstreamRequestId,'gateway-overflow')
})
