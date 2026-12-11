import test from 'node:test'
import assert from 'node:assert/strict'
import {apply} from '../plugin.js'

const config={enabled:true,channelId:'feishu-test',feishu_app_id:'cli_0123456789abcdef',feishu_bot_open_id:'ou_bot',feishu_listen:false,feishu_writes_authorized:false}
const env={FEISHU_APP_SECRET:'test-secret'}
const messageEvent=(overrides={})=>({
  sender:{sender_id:{open_id:'ou_sender'},sender_type:'user',tenant_key:'tenant'},
  message:{message_id:'om_input',chat_id:'oc_chat',chat_type:'p2p',message_type:'text',content:JSON.stringify({text:'hello'}),create_time:'1767225600000',...overrides.message},
  ...overrides.sender?{sender:overrides.sender}:{}
})

// SDK 重连间隔用固定值代替随机 nonce；ping 周期取 WSConfig 的默认值
const pingIntervalMs=120000,retryDelayMs=1000

// 假 SDK 只复刻插件依赖的锁定版本契约：start() 不等握手就返回；握手卡住时只有传入 handshakeTimeoutMs
// 才会放弃并按 SDK 自己的间隔重试；连上后立即 ping，pingTimeout（秒）内没有任何入站帧就断开，先
// onReconnecting 再重试，成功后 onReconnected；入站帧清掉看门狗，下一次 ping 再武装；HTTP 实例默认无超时。
function fakeSdk(){
  const state={clients:[],sockets:[],dispatchers:[],createCalls:[],replyCalls:[],getCalls:[],listCalls:[],history:[],chatCalls:[],userCalls:[],chatResponse:{code:0,data:{name:'测试群'}},userResponse:{code:0,data:{user:{name:'张三'}}},infoCalls:0,messages:new Map(),handshakes:[],attempts:0,hungInfo:0}
  const http={defaults:{}}
  const save=(payload,messageId,chatId)=>{
    state.messages.set(messageId,{message_id:messageId,chat_id:chatId,msg_type:'text',body:{content:payload.data.content},create_time:'1767225600000',sender:{id:'ou_bot',id_type:'open_id',sender_type:'app'},...payload.path?.message_id?{parent_id:payload.path.message_id}:{}})
    return {code:0,msg:'success',data:state.messages.get(messageId)}
  }
  class Client{
    constructor(options){this.options=options;state.clients.push(this);this.im={message:{
      create:async payload=>{state.createCalls.push(payload);return save(payload,'om_created',payload.data.receive_id)},
      reply:async payload=>{state.replyCalls.push(payload);return save(payload,'om_reply','oc_room')},
      list:async payload=>{state.listCalls.push(payload);return {code:0,data:{items:state.history.filter(item=>item.chat_id===payload.params.container_id)}}},
      get:async payload=>{state.getCalls.push(payload);const item=state.messages.get(payload.path.message_id);return {code:0,data:{items:item?[item]:[]}}}
    },chat:{get:async payload=>{state.chatCalls.push(payload);return state.chatResponse}}}
    this.contact={v3:{user:{get:async payload=>{state.userCalls.push(payload);return state.userResponse}}}}
  }
    async request(payload){
      state.infoCalls++;state.infoPayload=payload
      if(state.hungInfo===0)return {code:0,bot:{open_id:'ou_bot'}}
      state.hungInfo--
      const timeout=http.defaults.timeout
      return timeout>0?new Promise((resolve,reject)=>{setTimeout(()=>reject(Object.assign(new Error(`timeout of ${timeout}ms exceeded`),{code:'ECONNABORTED'})),timeout)}):new Promise(()=>{})
    }
  }
  class EventDispatcher{
    constructor(options){this.options=options;this.handlers={};state.dispatchers.push(this)}
    register(handlers){Object.assign(this.handlers,handlers);return this}
  }
  class WSClient{
    constructor(options){this.options=options;state.sockets.push(this)}
    async start(options){this.startOptions=options;this.connect()}
    // 每次尝试消费一个脚本结果：stall 表示握手一直不返回，open 表示握手成功，缺省等待测试调用 state.open()
    connect=()=>{
      state.attempts++;const outcome=state.handshakes.shift()??'pending',timeoutMs=this.options.handshakeTimeoutMs
      if(outcome==='open')queueMicrotask(()=>this.open())
      if(outcome!=='stall'||!(timeoutMs>0))return
      this.handshake=setTimeout(()=>{this.handshake=undefined;this.retry=setTimeout(()=>{this.retry=undefined;this.connect()},retryDelayMs)},timeoutMs)
    }
    open(){const reconnected=this.connected;this.connected=true;reconnected?this.options.onReconnected?.():this.options.onReady?.();this.ping()}
    ping=()=>{
      this.pingTimer=setTimeout(this.ping,pingIntervalMs)
      const seconds=this.options.wsConfig?.pingTimeout
      if(!(seconds>0))return
      this.liveness=setTimeout(()=>{
        this.liveness=undefined;this.connected=false;this.options.onReconnecting?.()
        this.retry=setTimeout(()=>{this.retry=undefined;this.connect()},retryDelayMs)
      },seconds*1000)
    }
    inbound(){clearTimeout(this.liveness);this.liveness=undefined}
    async close(options){this.closeOptions=options;for(const timer of [this.handshake,this.pingTimer,this.liveness,this.retry])clearTimeout(timer)}
  }
  state.emit=data=>{state.sockets.at(-1).inbound();return state.dispatchers.at(-1).handlers.im_message_receive_v1?.(data) ?? state.dispatchers.at(-1).handlers['im.message.receive_v1'](data)}
  const lifecycle=()=>state.sockets.at(-1).options
  state.open=()=>state.sockets.at(-1).open();state.reconnecting=()=>lifecycle().onReconnecting();state.reconnected=()=>lifecycle().onReconnected()
  state.handshakeFailed=message=>lifecycle().onError(new Error(message))
  return {state,sdk:{Client,EventDispatcher,WSClient,Domain:{Feishu:0,Lark:1},defaultHttpInstance:http}}
}

function harness(receive=async()=>({ok:true})){
  const listeners=new Map(),effects=[],transports=new Map(),plugins=new Map()
  const ctx={channels:{receive,registerTransport(id,transport){transports.set(id,transport);return()=>{if(transports.get(id)===transport)transports.delete(id)}},registerPlugin(id,plugin){plugins.set(id,plugin);return()=>plugins.delete(id)}},on(event,listener){const list=listeners.get(event)??[];list.push(listener);listeners.set(event,list)},effect(disposer){effects.push(disposer)}}
  return {ctx,transports,plugins,effects,async emit(event){for(const listener of listeners.get(event)??[])await listener()},async dispose(){for(const effect of effects)await effect()()}}
}

test('disabled instances do not read credentials or touch the Host',()=>{
  assert.doesNotThrow(()=>apply(undefined,{enabled:false}))
  assert.throws(()=>apply(harness().ctx,{...config,feishu_app_secret:'not-allowed'},{env}),{code:'FEISHU_CONFIG_INVALID'})
  assert.throws(()=>apply(harness().ctx,config,{env:{}}),{code:'FEISHU_CREDENTIALS_REQUIRED'})
  // SDK 对格式不符的 appId 只打日志并静默返回，不会触发任何连接回调
  assert.throws(()=>apply(harness().ctx,{...config,feishu_app_id:'cli_short'},{env}),{code:'FEISHU_APP_ID_INVALID'})
})

test('websocket ingress authenticates text messages and leaves room replies to the Router',async()=>{
  const {state,sdk}=fakeSdk(),received=[],logs=[],h=harness(async input=>{received.push(input);return input.messageId==='om_ignored'?{ok:false,accepted:false,processing:'ignored',reason:'own-notification'}:{ok:true}})
  h.ctx.logger={info:message=>logs.push(message),warn:message=>logs.push(message),error:message=>logs.push(message)}
  const lines=code=>logs.filter(message=>message.startsWith(`FEISHU_${code} `)).map(message=>JSON.parse(message.slice(`FEISHU_${code} `.length)))
  apply(h.ctx,{...config,feishu_bot_open_id:undefined,feishu_listen:true},{sdk,env})
  await h.emit('night/ready');await new Promise(resolve=>setImmediate(resolve))
  assert.equal(state.infoCalls,1);assert.deepEqual(state.infoPayload,{method:'GET',url:'/open-apis/bot/v3/info'})
  assert.equal(state.sockets.length,1);assert.ok(state.sockets[0].startOptions.eventDispatcher)
  assert.equal(h.transports.get('feishu-test').status().state,'connecting')
  // 已应用与健康发布在 channels.plugins：握手成功前不算健康，onReady 后才是 ready
  assert.deepEqual(h.plugins.get('feishu-test').health,{healthy:false,state:'starting',listening:false})
  state.open();assert.equal(h.transports.get('feishu-test').status().state,'ready');assert.deepEqual(h.plugins.get('feishu-test').health,{healthy:true,state:'ready',listening:true})
  assert.deepEqual(lines('CHANNEL_READY'),[{channelId:'feishu-test'}])
  await state.emit(messageEvent())
  assert.equal(received.length,1);assert.equal(received[0].type,'chat');assert.equal(received[0].conversationId,'oc_chat');assert.equal(received[0].senderId,'ou_sender');assert.equal(received[0].text,'hello');assert.equal(received[0].sentAt,'2026-01-01T00:00:00.000Z')
  await state.emit(messageEvent({message:{chat_type:'group',message_id:'om_unmentioned'}}))
  await state.emit(messageEvent({message:{chat_type:'group',message_id:'om_other',mentions:[{id:{open_id:'ou_other'}}]}}))
  assert.equal(received.length,3)
  assert.deepEqual(received[1],{type:'chat-room',channelId:'feishu-test',conversationId:'oc_chat',senderId:'ou_sender',messageId:'om_unmentioned',text:'hello',sentAt:'2026-01-01T00:00:00.000Z',mentions:[],mentionedAgent:false})
  assert.deepEqual(received[2],{type:'chat-room',channelId:'feishu-test',conversationId:'oc_chat',senderId:'ou_sender',messageId:'om_other',text:'hello',sentAt:'2026-01-01T00:00:00.000Z',mentions:['ou_other'],mentionedAgent:false})
  await state.emit(messageEvent({message:{message_type:'post',message_id:'om_post'}}))
  await state.emit(messageEvent({sender:{sender_id:{open_id:'ou_other_bot'},sender_type:'app'},message:{message_id:'om_bot'}}))
  assert.equal(received.length,3)
  assert.deepEqual(lines('EVENT_SKIPPED'),[
    {channelId:'feishu-test',reason:'unsupported',messageType:'post',chatType:'p2p',senderType:'user',messageId:'om_post'},
    {channelId:'feishu-test',reason:'unsupported',messageType:'text',chatType:'p2p',senderType:'app',messageId:'om_bot'},
  ])
  await state.emit(messageEvent({message:{chat_type:'group',message_id:'om_room',parent_id:'om_parent',mentions:[{id:{open_id:'ou_bot'}},{id:{open_id:'ou_other'}}]}}))
  assert.equal(received.length,4)
  assert.deepEqual(received[3],{type:'chat-room',channelId:'feishu-test',conversationId:'oc_chat',senderId:'ou_sender',messageId:'om_room',text:'hello',sentAt:'2026-01-01T00:00:00.000Z',quotedMessage:{messageId:'om_parent'},mentions:['ou_bot','ou_other'],mentionedAgent:true})
  await state.emit(messageEvent({message:{message_id:'om_ignored'}}))
  assert.equal(received.length,5)
  // 事件留痕只含标识与处理结果：正文不进日志，Host 的忽略结论原样可见。
  assert.deepEqual(lines('EVENT_RECEIVED').map(({ingress,...row})=>{assert.equal(ingress,'live');return row}),[
    {channelId:'feishu-test',type:'chat',conversationId:'oc_chat',messageId:'om_input',senderId:'ou_sender',ok:true},
    {channelId:'feishu-test',type:'chat-room',conversationId:'oc_chat',messageId:'om_unmentioned',senderId:'ou_sender',ok:true},
    {channelId:'feishu-test',type:'chat-room',conversationId:'oc_chat',messageId:'om_other',senderId:'ou_sender',ok:true},
    {channelId:'feishu-test',type:'chat-room',conversationId:'oc_chat',messageId:'om_room',senderId:'ou_sender',ok:true},
    {channelId:'feishu-test',type:'chat',conversationId:'oc_chat',messageId:'om_ignored',senderId:'ou_sender',ok:false,accepted:false,processing:'ignored',reason:'own-notification'},
  ])
  await state.emit(messageEvent({message:{content:JSON.stringify({text:'   '})}}))
  assert.deepEqual(lines('EVENT_SKIPPED').at(-1),{channelId:'feishu-test',reason:'empty',messageType:'text',chatType:'p2p',senderType:'user',messageId:'om_input'})
  assert.ok(!logs.some(message=>message.includes('hello')))
  await h.emit('night/stopping');await h.dispose()
  assert.deepEqual(state.sockets[0].closeOptions,{force:true});assert.equal(h.transports.size,0)
})

test('conversation names resolve in the background and pausing drains admitted work and restores missed incoming text',async t=>{
  const {state,sdk}=fakeSdk(),received=[],logs=[],release={}
  state.chatResponse={code:0,data:{name:'  夜班群  '}}
  // 通讯录权限未开时平台以业务码拒绝：名称保持未命名，接收不受影响
  state.userResponse={code:99991672,msg:'no permission'}
  const h=harness(async input=>{received.push(input);return input.messageId==='om_held'?new Promise(resolve=>{release.receive=()=>resolve({ok:true})}):{ok:true}})
  h.ctx.logger={info:message=>logs.push(message),warn:()=>{},error:()=>{}}
  const lines=code=>logs.filter(message=>message.startsWith(`FEISHU_${code} `)).length
  apply(h.ctx,{...config,feishu_bot_open_id:undefined,feishu_listen:true},{sdk,env})
  await h.emit('night/ready');await new Promise(resolve=>setImmediate(resolve));state.open()
  const plugin=h.plugins.get('feishu-test'),control=plugin.ingressControl
  assert.equal(control.version,1);assert.equal(control.backfill,'history');assert.equal(control.available,true)
  assert.deepEqual(control.getStatus(),{state:'receiving',errorCode:null})
  assert.equal(plugin.conversationDisplayName({conversationId:'oc_chat'}),undefined)
  await state.emit(messageEvent());await new Promise(resolve=>setImmediate(resolve))
  assert.deepEqual(state.userCalls,[{path:{user_id:'ou_sender'},params:{user_id_type:'open_id'}}])
  assert.equal(plugin.conversationDisplayName({conversationId:'oc_chat'}),undefined)
  await state.emit(messageEvent({message:{chat_type:'group',chat_id:'oc_room'}}));await new Promise(resolve=>setImmediate(resolve))
  assert.deepEqual(state.chatCalls,[{path:{chat_id:'oc_room'}}])
  assert.equal(plugin.conversationDisplayName({conversationId:'oc_room'}),'夜班群');assert.equal(plugin.conversationDisplayName({conversationId:'oc_unknown'}),undefined)
  // 同一会话在缓存有效期内不重复查询
  await state.emit(messageEvent({message:{chat_type:'group',chat_id:'oc_room',message_id:'om_again'}}));await new Promise(resolve=>setImmediate(resolve))
  assert.equal(state.chatCalls.length,1);assert.equal(state.userCalls.length,1)
  assert.equal(received.length,3)
  // 暂停等已接纳的接收跑完；新事件暂不投递。
  const held=state.emit(messageEvent({message:{message_id:'om_held'}}))
  await new Promise(resolve=>setImmediate(resolve))
  let settled=false;const pausing=control.setPaused(true).then(value=>{settled=true;return value})
  await new Promise(resolve=>setImmediate(resolve));assert.equal(settled,false)
  release.receive();await held;assert.deepEqual(await pausing,{state:'paused',errorCode:null})
  assert.deepEqual(plugin.health,{healthy:true,state:'ready',listening:true})
  await state.emit(messageEvent({message:{message_id:'om_paused'}}))
  assert.equal(received.length,4);assert.equal(lines('EVENT_PAUSED'),1);assert.equal(lines('EVENT_RECEIVED'),4)
  state.history=[{message_id:'om_paused',chat_id:'oc_chat',msg_type:'text',body:{content:JSON.stringify({text:'hello'})},create_time:'1767225600000',sender:{id:'ou_sender',id_type:'open_id',sender_type:'user'}}]
  assert.deepEqual(await control.setPaused(false),{state:'recovering',errorCode:null})
  await new Promise(resolve=>setImmediate(resolve))
  assert.deepEqual(control.getStatus(),{state:'receiving',errorCode:null})
  assert.equal(received.at(-1).messageId,'om_paused');assert.equal(state.listCalls.length,2)
  await state.emit(messageEvent({message:{message_id:'om_resumed'}}));assert.equal(received.length,6)
  state.history=[]
  state.reconnecting();assert.deepEqual(control.getStatus(),{state:'recovering',errorCode:null});state.reconnected()
  await assert.rejects(control.setPaused('yes'),{code:'FEISHU_CONFIG_INVALID'})
  await h.emit('night/stopping');await h.dispose()
  assert.deepEqual(control.getStatus(),{state:'unavailable',errorCode:'CHANNEL_PLUGIN_NOT_READY'})
})

test('a paused configuration holds before the first event and a non-listening channel reports ingress unavailable',async()=>{
  const {state,sdk}=fakeSdk(),received=[],h=harness(async input=>{received.push(input);return {ok:true}})
  apply(h.ctx,{...config,feishu_bot_open_id:undefined,feishu_listen:true,receivePaused:true},{sdk,env})
  await h.emit('night/ready');await new Promise(resolve=>setImmediate(resolve));state.open()
  assert.deepEqual(h.plugins.get('feishu-test').ingressControl.getStatus(),{state:'paused',errorCode:null})
  await state.emit(messageEvent());assert.equal(received.length,0)
  await h.emit('night/stopping');await h.dispose()
  const quiet=harness()
  apply(quiet.ctx,{...config,feishu_listen:false},{sdk,env})
  const control=quiet.plugins.get('feishu-test').ingressControl
  assert.equal(control.available,false);assert.deepEqual(control.getStatus(),{state:'unavailable',errorCode:'CHANNEL_INGRESS_LISTEN_DISABLED'})
  await assert.rejects(control.setPaused(true),{code:'CHANNEL_INGRESS_CONTROL_UNAVAILABLE'})
})

test('a receive failure is logged with its platform ids and still reported to the SDK',async()=>{
  const {state,sdk}=fakeSdk(),logs=[],h=harness(async()=>{throw Object.assign(new Error('router down'),{code:'CHANNEL_CLOSED'})})
  h.ctx.logger={info:message=>logs.push(message),warn:message=>logs.push(message),error:message=>logs.push(message)}
  apply(h.ctx,{...config,feishu_listen:true},{sdk,env})
  await h.emit('night/ready');await new Promise(resolve=>setImmediate(resolve))
  state.open()
  await assert.rejects(state.emit(messageEvent()),{code:'CHANNEL_CLOSED'})
  assert.deepEqual(logs.filter(message=>message.startsWith('FEISHU_EVENT_FAILED ')).map(message=>JSON.parse(message.slice('FEISHU_EVENT_FAILED '.length))),[
    {channelId:'feishu-test',type:'chat',conversationId:'oc_chat',messageId:'om_input',senderId:'ou_sender',code:'CHANNEL_CLOSED'},
  ])
  await h.emit('night/stopping');await h.dispose()
})

test('setup failure stays in channel state, never blocks startup and is retried with backoff',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const {state,sdk}=fakeSdk(),warnings=[],h=harness()
  h.ctx.logger={warn:message=>warnings.push(message)}
  sdk.Client.prototype.request=async function(){state.infoCalls++;return state.infoCalls===1?{code:99991663,msg:'tenant access token missing'}:{code:0,bot:{open_id:'ou_bot'}}}
  apply(h.ctx,{...config,feishu_bot_open_id:undefined,feishu_listen:true},{sdk,env})
  await h.emit('night/ready');await new Promise(resolve=>setImmediate(resolve))
  const transport=h.transports.get('feishu-test'),lastError={code:'FEISHU_API_ERROR',message:'FEISHU_API_ERROR: read bot info (99991663: tenant access token missing)'}
  assert.equal(state.sockets.length,0);assert.equal(h.transports.size,1)
  assert.deepEqual(transport.status(),{state:'error',lastError})
  assert.deepEqual(h.plugins.get('feishu-test').health,{healthy:false,state:'error',listening:false,lastError:'FEISHU_API_ERROR'})
  assert.equal(warnings.length,1);assert.match(warnings[0],/feishu-test unavailable: FEISHU_API_ERROR: read bot info \(99991663: tenant access token missing\); re-establishing in 5000ms/u)
  t.mock.timers.tick(5000);await new Promise(resolve=>setImmediate(resolve))
  assert.equal(state.infoCalls,2);assert.equal(state.sockets.length,1)
  // start() 返回只表示已发起连接；握手完成前不显示 ready，插件也不会重复重建会话
  assert.deepEqual(transport.status(),{state:'connecting',lastError})
  t.mock.timers.tick(600000);assert.equal(state.sockets.length,1);assert.deepEqual(transport.status(),{state:'connecting',lastError})
  state.open();assert.deepEqual(transport.status(),{state:'ready',lastError:undefined})
  await h.emit('night/stopping');await h.dispose()
  assert.deepEqual(state.sockets[0].closeOptions,{force:true});assert.equal(h.transports.size,0)
})

test('a terminal handshake failure after start() returns reports error instead of ready and rebuilds the session',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const {state,sdk}=fakeSdk(),warnings=[],h=harness()
  h.ctx.logger={warn:message=>warnings.push(message)}
  apply(h.ctx,{...config,feishu_listen:true},{sdk,env})
  await h.emit('night/ready');await new Promise(resolve=>setImmediate(resolve))
  const transport=h.transports.get('feishu-test')
  assert.equal(state.sockets.length,1);assert.deepEqual(transport.status(),{state:'connecting',lastError:undefined});assert.equal(warnings.length,0)
  state.handshakeFailed('pullConnectConfig failed: code=10014, msg=app secret invalid')
  const lastError={code:'FEISHU_WS_FAILED',message:'pullConnectConfig failed: code=10014, msg=app secret invalid'}
  assert.deepEqual(transport.status(),{state:'error',lastError})
  assert.equal(warnings.length,1);assert.match(warnings[0],/feishu-test long connection stopped: pullConnectConfig failed: code=10014, msg=app secret invalid; re-establishing in 5000ms/u)
  assert.deepEqual(state.sockets[0].closeOptions,{force:true})
  t.mock.timers.tick(5000);await new Promise(resolve=>setImmediate(resolve))
  assert.equal(state.sockets.length,2);assert.deepEqual(transport.status(),{state:'connecting',lastError})
  state.open();assert.deepEqual(transport.status(),{state:'ready',lastError:undefined})
  // 会话存活期间的断线重连由 SDK 负责，插件只跟随状态，不再重建会话
  state.reconnecting();assert.deepEqual(transport.status(),{state:'reconnecting',lastError:undefined});assert.deepEqual(h.plugins.get('feishu-test').health,{healthy:false,state:'recovering',listening:false})
  state.reconnected();assert.deepEqual(transport.status(),{state:'ready',lastError:undefined});assert.deepEqual(h.plugins.get('feishu-test').health,{healthy:true,state:'ready',listening:true})
  t.mock.timers.tick(600000);assert.equal(state.sockets.length,2);assert.equal(warnings.length,1)
  await h.emit('night/stopping');await h.dispose()
  assert.deepEqual(state.sockets[1].closeOptions,{force:true});assert.equal(h.transports.size,0);assert.equal(h.plugins.size,0);assert.deepEqual(h.plugins.get('feishu-test'),undefined)
})

test('a handshake that never returns is abandoned by the SDK timeout and recovered by its own retry',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const {state,sdk}=fakeSdk(),received=[],warnings=[],h=harness(async input=>{received.push(input);return {ok:true}})
  h.ctx.logger={warn:message=>warnings.push(message)}
  state.handshakes.push('stall','open')
  apply(h.ctx,{...config,feishu_listen:true},{sdk,env})
  await h.emit('night/ready');await new Promise(resolve=>setImmediate(resolve))
  const transport=h.transports.get('feishu-test')
  // SDK 只有显式传入 handshakeTimeoutMs 才会放弃无响应的握手；超时前既不报 ready 也不报 error
  assert.equal(state.sockets.length,1);assert.equal(state.sockets[0].options.handshakeTimeoutMs,15000);assert.equal(state.attempts,1)
  assert.deepEqual(transport.status(),{state:'connecting',lastError:undefined})
  t.mock.timers.tick(14999);await new Promise(resolve=>setImmediate(resolve))
  assert.equal(state.attempts,1);assert.deepEqual(transport.status(),{state:'connecting',lastError:undefined})
  // 到期后由 SDK 按自己的间隔重试，插件不另起定时器重建会话；第二次握手成功才记 ready
  t.mock.timers.tick(1);await new Promise(resolve=>setImmediate(resolve))
  assert.equal(state.attempts,1);assert.deepEqual(transport.status(),{state:'connecting',lastError:undefined})
  t.mock.timers.tick(1000);await new Promise(resolve=>setImmediate(resolve))
  assert.equal(state.attempts,2);assert.deepEqual(transport.status(),{state:'ready',lastError:undefined})
  assert.equal(state.sockets.length,1);assert.equal(warnings.length,0)
  await state.emit(messageEvent())
  assert.equal(received.length,1);assert.equal(received[0].messageId,'om_input')
  await h.emit('night/stopping');await h.dispose()
  assert.deepEqual(state.sockets[0].closeOptions,{force:true});assert.equal(h.transports.size,0)
})

test('a ready session that stops receiving frames is reconnected by the SDK heartbeat watchdog and keeps receiving',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const {state,sdk}=fakeSdk(),received=[],warnings=[],h=harness(async input=>{received.push(input);return {ok:true}})
  h.ctx.logger={warn:message=>warnings.push(message)}
  state.handshakes.push('open','open')
  apply(h.ctx,{...config,feishu_listen:true},{sdk,env})
  await h.emit('night/ready');await new Promise(resolve=>setImmediate(resolve))
  const transport=h.transports.get('feishu-test')
  // 看门狗单位是秒，未设置时 SDK 不检测静默断线：连上后报 ready 却再也收不到消息
  assert.equal(state.sockets[0].options.wsConfig.pingTimeout,30);assert.deepEqual(transport.status(),{state:'ready',lastError:undefined})
  t.mock.timers.tick(29999);await new Promise(resolve=>setImmediate(resolve))
  assert.deepEqual(transport.status(),{state:'ready',lastError:undefined})
  // 到期后 SDK 断开并重连，插件只跟随 reconnecting/ready，不重建会话
  t.mock.timers.tick(1);await new Promise(resolve=>setImmediate(resolve))
  assert.deepEqual(transport.status(),{state:'reconnecting',lastError:undefined})
  t.mock.timers.tick(1000);await new Promise(resolve=>setImmediate(resolve))
  assert.equal(state.attempts,2);assert.deepEqual(transport.status(),{state:'ready',lastError:undefined})
  assert.equal(state.sockets.length,1);assert.equal(warnings.length,0)
  // 恢复后继续收消息；入站帧清掉看门狗，下一次 ping 才重新武装
  await state.emit(messageEvent({message:{message_id:'om_after'}}))
  assert.equal(received.length,1);assert.equal(received[0].messageId,'om_after')
  t.mock.timers.tick(29999);await new Promise(resolve=>setImmediate(resolve))
  assert.deepEqual(transport.status(),{state:'ready',lastError:undefined})
  t.mock.timers.tick(90001);await new Promise(resolve=>setImmediate(resolve))
  assert.deepEqual(transport.status(),{state:'ready',lastError:undefined})
  t.mock.timers.tick(30000);await new Promise(resolve=>setImmediate(resolve))
  assert.deepEqual(transport.status(),{state:'reconnecting',lastError:undefined})
  assert.equal(state.sockets.length,1);assert.equal(warnings.length,0)
  await h.emit('night/stopping');await h.dispose()
  assert.deepEqual(state.sockets[0].closeOptions,{force:true});assert.equal(h.transports.size,0)
})

test('a hung bot info request is bounded by the SDK http timeout and recovers with backoff',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const {state,sdk}=fakeSdk(),warnings=[],h=harness()
  h.ctx.logger={warn:message=>warnings.push(message)}
  state.hungInfo=1
  apply(h.ctx,{...config,feishu_bot_open_id:undefined,feishu_listen:true},{sdk,env})
  await h.emit('night/ready');await new Promise(resolve=>setImmediate(resolve))
  const transport=h.transports.get('feishu-test'),lastError={code:'ECONNABORTED',message:'timeout of 15000ms exceeded'}
  // SDK 默认 HTTP 实例没有超时，黑洞连接会让渠道无限停在 connecting；插件统一设 15 秒
  assert.equal(sdk.defaultHttpInstance.defaults.timeout,15000)
  t.mock.timers.tick(14999);await new Promise(resolve=>setImmediate(resolve))
  assert.equal(state.infoCalls,1);assert.deepEqual(transport.status(),{state:'connecting',lastError:undefined});assert.equal(warnings.length,0)
  t.mock.timers.tick(1);await new Promise(resolve=>setImmediate(resolve))
  assert.deepEqual(transport.status(),{state:'error',lastError});assert.equal(state.sockets.length,0)
  assert.equal(warnings.length,1);assert.match(warnings[0],/feishu-test unavailable: timeout of 15000ms exceeded; re-establishing in 5000ms/u)
  t.mock.timers.tick(5000);await new Promise(resolve=>setImmediate(resolve))
  assert.equal(state.infoCalls,2);assert.equal(state.sockets.length,1);assert.deepEqual(transport.status(),{state:'connecting',lastError})
  state.open();assert.deepEqual(transport.status(),{state:'ready',lastError:undefined})
  await h.emit('night/stopping');await h.dispose()
  assert.deepEqual(state.sockets[0].closeOptions,{force:true});assert.equal(h.transports.size,0)
})

test('explicit platform rejections carry bound not-sent evidence while unknown outcomes stay unknown',async()=>{
  const {state,sdk}=fakeSdk(),h=harness()
  apply(h.ctx,{...config,feishu_writes_authorized:true},{sdk,env})
  const transport=h.transports.get('feishu-test'),envelope={type:'chat-room',channelId:'feishu-test',conversationId:'oc_room',deliveryKey:'delivery-rejected',text:'hello'}
  assert.equal((await transport.send(envelope,{})).messageId,'om_created')
  const api=state.clients[0].im.message
  api.create=async()=>({code:230002,msg:'Bot/User can NOT be out of the chat.'})
  await assert.rejects(transport.send(envelope,{}),error=>{
    assert.equal(error.code,'CHANNEL_SEND_REJECTED');assert.equal(error.knownNotSent,true);assert.equal(error.retryable,false);assert.equal(error.serverErrorCode,'230002')
    assert.deepEqual(error.proof,{kind:'channel-send-rejected',origin:'feishu_api',operation:'im.message.create',platformCode:230002,platformMessage:'Bot/User can NOT be out of the chat.',httpStatus:200,conversationId:'oc_room',replyToMessageId:null,idempotencyKey:'delivery-rejected'})
    return true
  })
  api.reply=async()=>{throw Object.assign(new Error('Request failed with status code 403'),{response:{status:403,data:{code:230001,msg:'App has no accessibility to this user'}}})}
  await assert.rejects(transport.send({...envelope,replyToMessageId:'om_source'},{}),error=>{
    assert.equal(error.code,'CHANNEL_SEND_REJECTED');assert.equal(error.proof.operation,'im.message.reply');assert.equal(error.proof.httpStatus,403)
    assert.equal(error.proof.replyToMessageId,'om_source');return true
  })
  api.create=async()=>{throw Object.assign(new Error('timeout of 5000ms exceeded'),{code:'ETIMEDOUT'})}
  await assert.rejects(transport.send(envelope,{}),error=>{assert.equal(error.code,'FEISHU_SEND_UNKNOWN');assert.equal(error.knownNotSent,undefined);assert.equal(error.proof,undefined);assert.equal(error.cause.code,'ETIMEDOUT');return true})
  api.create=async()=>{throw Object.assign(new Error('Request failed with status code 503'),{response:{status:503,data:{code:99991663,msg:'service unavailable'}}})}
  await assert.rejects(transport.send(envelope,{}),{code:'FEISHU_SEND_UNKNOWN'})
  api.create=async()=>({code:11232,msg:'request timeout'})
  await assert.rejects(transport.send(envelope,{}),{code:'FEISHU_API_ERROR'})
  await h.dispose()
})

test('send and quoted reply preserve delivery UUID, mentions, receipts and readback scope',async()=>{
  const {state,sdk}=fakeSdk(),h=harness()
  apply(h.ctx,{...config,feishu_writes_authorized:true},{sdk,env})
  const transport=h.transports.get('feishu-test'),envelope={type:'chat-room',channelId:'feishu-test',conversationId:'oc_room',deliveryKey:'delivery-one',text:'hello',recipientIds:['ou_peer'],replyToParticipantId:'ou_author'}
  assert.equal(transport.canSend(),true)
  const ack=await transport.send(envelope,{})
  assert.deepEqual(ack,{messageId:'om_created',conversationId:'oc_room'})
  const first=state.createCalls[0];assert.match(first.data.uuid,/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/)
  assert.deepEqual(JSON.parse(first.data.content),{text:'<at user_id="ou_peer"></at><at user_id="ou_author"></at> hello'})
  await transport.send(envelope,{})
  assert.equal(state.createCalls[1].data.uuid,first.data.uuid)
  const reply={...envelope,deliveryKey:'delivery-two',replyToMessageId:'om_source',text:'quoted',recipientIds:[],replyToParticipantId:undefined}
  assert.equal((await transport.send(reply,{})).messageId,'om_reply')
  assert.equal(state.replyCalls[0].path.message_id,'om_source');assert.equal(typeof state.replyCalls[0].data.uuid,'string')
  const before=state.getCalls.length
  assert.equal(await transport.readback(envelope,{id:'delivery-one'}),undefined);assert.equal(state.getCalls.length,before)
  const readback=await transport.readback(envelope,{id:'delivery-one',ack})
  assert.equal(readback.messageId,'om_created');assert.equal(readback.conversationId,'oc_room');assert.equal(readback.senderId,'ou_bot');assert.equal(readback.text,'<at user_id="ou_peer"></at><at user_id="ou_author"></at> hello')
  const read=await transport.readMessage({conversationId:'oc_room',messageId:'om_reply'})
  assert.deepEqual(read.quotedMessage,{messageId:'om_source'})
  await assert.rejects(transport.readMessage({conversationId:'oc_other',messageId:'om_reply'}),{code:'FEISHU_MESSAGE_SCOPE_MISMATCH'})
  await h.dispose()
  await assert.rejects(transport.send(envelope,{}),{code:'FEISHU_CHANNEL_WRITES_DISABLED',knownNotSent:true})
})

test('stop closes ingress and drains admitted receive work exactly once',async()=>{
  const {state,sdk}=fakeSdk(),gate=Promise.withResolvers();let unregistered=0
  const h=harness(()=>gate.promise),original=h.ctx.channels.registerTransport
  h.ctx.channels.registerTransport=(id,transport)=>{const unregister=original(id,transport);return()=>{unregistered++;unregister()}}
  apply(h.ctx,{...config,feishu_listen:true},{sdk,env});await h.emit('night/ready');await new Promise(resolve=>setImmediate(resolve))
  const event=state.emit(messageEvent());await Promise.resolve()
  let stopped=false;const stopping=h.emit('night/stopping').then(()=>{stopped=true})
  await new Promise(resolve=>setImmediate(resolve));assert.equal(stopped,false);assert.deepEqual(state.sockets[0].closeOptions,{force:true})
  gate.resolve({ok:true});await event;await stopping;await h.dispose()
  assert.equal(stopped,true);assert.equal(unregistered,1);assert.equal(h.transports.size,0)
  await assert.rejects(state.emit(messageEvent({message:{message_id:'om_after_close'}})),{code:'FEISHU_CHANNEL_CLOSED'})
})

test('stop still drains and unregisters when the websocket close rejects',async()=>{
  const {state,sdk}=fakeSdk(),gate=Promise.withResolvers();let unregistered=0
  const h=harness(()=>gate.promise),original=h.ctx.channels.registerTransport
  h.ctx.channels.registerTransport=(id,transport)=>{const unregister=original(id,transport);return()=>{unregistered++;unregister()}}
  apply(h.ctx,{...config,feishu_listen:true},{sdk,env});await h.emit('night/ready');await new Promise(resolve=>setImmediate(resolve))
  state.sockets[0].close=async()=>{throw new Error('close failed')}
  const event=state.emit(messageEvent());await Promise.resolve()
  const stopping=h.emit('night/stopping')
  gate.resolve({ok:true});await event
  await assert.rejects(stopping,{name:'AggregateError'})
  assert.equal(unregistered,1);assert.equal(h.transports.size,0)
})
