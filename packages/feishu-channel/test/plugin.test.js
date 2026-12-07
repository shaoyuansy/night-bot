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

function fakeSdk(){
  const state={clients:[],sockets:[],dispatchers:[],createCalls:[],replyCalls:[],getCalls:[],infoCalls:0,messages:new Map()}
  const save=(payload,messageId,chatId)=>{
    state.messages.set(messageId,{message_id:messageId,chat_id:chatId,msg_type:'text',body:{content:payload.data.content},create_time:'1767225600000',sender:{id:'ou_bot',id_type:'open_id',sender_type:'app'},...payload.path?.message_id?{parent_id:payload.path.message_id}:{}})
    return {code:0,msg:'success',data:state.messages.get(messageId)}
  }
  class Client{
    constructor(options){this.options=options;state.clients.push(this);this.im={message:{
      create:async payload=>{state.createCalls.push(payload);return save(payload,'om_created',payload.data.receive_id)},
      reply:async payload=>{state.replyCalls.push(payload);return save(payload,'om_reply','oc_room')},
      get:async payload=>{state.getCalls.push(payload);const item=state.messages.get(payload.path.message_id);return {code:0,data:{items:item?[item]:[]}}}
    }}}
    async request(payload){state.infoCalls++;state.infoPayload=payload;return {code:0,bot:{open_id:'ou_bot'}}}
  }
  class EventDispatcher{
    constructor(options){this.options=options;this.handlers={};state.dispatchers.push(this)}
    register(handlers){Object.assign(this.handlers,handlers);return this}
  }
  class WSClient{
    constructor(options){this.options=options;state.sockets.push(this)}
    async start(options){this.startOptions=options}
    async close(options){this.closeOptions=options}
  }
  state.emit=data=>state.dispatchers.at(-1).handlers.im_message_receive_v1?.(data) ?? state.dispatchers.at(-1).handlers['im.message.receive_v1'](data)
  const lifecycle=()=>state.sockets.at(-1).options
  state.open=()=>lifecycle().onReady();state.reconnecting=()=>lifecycle().onReconnecting();state.reconnected=()=>lifecycle().onReconnected()
  state.handshakeFailed=message=>lifecycle().onError(new Error(message))
  return {state,sdk:{Client,EventDispatcher,WSClient,Domain:{Feishu:0,Lark:1}}}
}

function harness(receive=async()=>({ok:true})){
  const listeners=new Map(),effects=[],transports=new Map()
  const ctx={channels:{receive,registerTransport(id,transport){transports.set(id,transport);return()=>{if(transports.get(id)===transport)transports.delete(id)}}},on(event,listener){const list=listeners.get(event)??[];list.push(listener);listeners.set(event,list)},effect(disposer){effects.push(disposer)}}
  return {ctx,transports,effects,async emit(event){for(const listener of listeners.get(event)??[])await listener()},async dispose(){for(const effect of effects)await effect()()}}
}

test('disabled instances do not read credentials or touch the Host',()=>{
  assert.doesNotThrow(()=>apply(undefined,{enabled:false}))
  assert.throws(()=>apply(harness().ctx,{...config,feishu_app_secret:'not-allowed'},{env}),{code:'FEISHU_CONFIG_INVALID'})
  assert.throws(()=>apply(harness().ctx,config,{env:{}}),{code:'FEISHU_CREDENTIALS_REQUIRED'})
  // SDK 对格式不符的 appId 只打日志并静默返回，不会触发任何连接回调
  assert.throws(()=>apply(harness().ctx,{...config,feishu_app_id:'cli_short'},{env}),{code:'FEISHU_APP_ID_INVALID'})
})

test('websocket ingress authenticates text messages and leaves room replies to the Router',async()=>{
  const {state,sdk}=fakeSdk(),received=[],h=harness(async input=>{received.push(input);return {ok:true}})
  apply(h.ctx,{...config,feishu_bot_open_id:undefined,feishu_listen:true},{sdk,env})
  await h.emit('night/ready');await new Promise(resolve=>setImmediate(resolve))
  assert.equal(state.infoCalls,1);assert.deepEqual(state.infoPayload,{method:'GET',url:'/open-apis/bot/v3/info'})
  assert.equal(state.sockets.length,1);assert.ok(state.sockets[0].startOptions.eventDispatcher)
  assert.equal(h.transports.get('feishu-test').status().state,'connecting');state.open();assert.equal(h.transports.get('feishu-test').status().state,'ready')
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
  await state.emit(messageEvent({message:{chat_type:'group',message_id:'om_room',parent_id:'om_parent',mentions:[{id:{open_id:'ou_bot'}},{id:{open_id:'ou_other'}}]}}))
  assert.equal(received.length,4)
  assert.deepEqual(received[3],{type:'chat-room',channelId:'feishu-test',conversationId:'oc_chat',senderId:'ou_sender',messageId:'om_room',text:'hello',sentAt:'2026-01-01T00:00:00.000Z',quotedMessage:{messageId:'om_parent'},mentions:['ou_bot','ou_other'],mentionedAgent:true})
  await h.emit('night/stopping');await h.dispose()
  assert.deepEqual(state.sockets[0].closeOptions,{force:true});assert.equal(h.transports.size,0)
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
  state.reconnecting();assert.deepEqual(transport.status(),{state:'reconnecting',lastError:undefined})
  state.reconnected();assert.deepEqual(transport.status(),{state:'ready',lastError:undefined})
  t.mock.timers.tick(600000);assert.equal(state.sockets.length,2);assert.equal(warnings.length,1)
  await h.emit('night/stopping');await h.dispose()
  assert.deepEqual(state.sockets[1].closeOptions,{force:true});assert.equal(h.transports.size,0)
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
