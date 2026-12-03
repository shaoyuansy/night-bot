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
})

test('websocket ingress authenticates text messages and admits rooms only when the bot is mentioned',async()=>{
  const {state,sdk}=fakeSdk(),received=[],h=harness(async input=>{received.push(input);return {ok:true}})
  apply(h.ctx,{...config,feishu_bot_open_id:undefined,feishu_listen:true},{sdk,env})
  await h.emit('night/ready')
  assert.equal(state.infoCalls,1);assert.deepEqual(state.infoPayload,{method:'GET',url:'/open-apis/bot/v3/info'})
  assert.equal(state.sockets.length,1);assert.ok(state.sockets[0].startOptions.eventDispatcher)
  await state.emit(messageEvent())
  assert.equal(received.length,1);assert.equal(received[0].type,'chat');assert.equal(received[0].conversationId,'oc_chat');assert.equal(received[0].senderId,'ou_sender');assert.equal(received[0].text,'hello');assert.equal(received[0].sentAt,'2026-01-01T00:00:00.000Z')
  await state.emit(messageEvent({message:{chat_type:'group',message_id:'om_unmentioned'}}))
  await state.emit(messageEvent({message:{chat_type:'group',message_id:'om_other',mentions:[{id:{open_id:'ou_other'}}]}}))
  await state.emit(messageEvent({message:{message_type:'post',message_id:'om_post'}}))
  await state.emit(messageEvent({sender:{sender_id:{open_id:'ou_other_bot'},sender_type:'app'},message:{message_id:'om_bot'}}))
  assert.equal(received.length,1)
  await state.emit(messageEvent({message:{chat_type:'group',message_id:'om_room',parent_id:'om_parent',mentions:[{id:{open_id:'ou_bot'}},{id:{open_id:'ou_other'}}]}}))
  assert.equal(received.length,2)
  assert.deepEqual(received[1],{type:'chat-room',channelId:'feishu-test',conversationId:'oc_chat',senderId:'ou_sender',messageId:'om_room',text:'hello',sentAt:'2026-01-01T00:00:00.000Z',quotedMessage:{messageId:'om_parent'},mentions:['ou_bot','ou_other'],mentionedAgent:true})
  await h.emit('night/stopping');await h.dispose()
  assert.deepEqual(state.sockets[0].closeOptions,{force:true});assert.equal(h.transports.size,0)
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
  apply(h.ctx,{...config,feishu_listen:true},{sdk,env});await h.emit('night/ready')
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
  apply(h.ctx,{...config,feishu_listen:true},{sdk,env});await h.emit('night/ready')
  state.sockets[0].close=async()=>{throw new Error('close failed')}
  const event=state.emit(messageEvent());await Promise.resolve()
  const stopping=h.emit('night/stopping')
  gate.resolve({ok:true});await event
  await assert.rejects(stopping,{name:'AggregateError'})
  assert.equal(unregistered,1);assert.equal(h.transports.size,0)
})
