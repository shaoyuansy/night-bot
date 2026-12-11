import test from 'node:test'
import assert from 'node:assert/strict'
import {fileURLToPath} from 'node:url'
import {tmpdir} from 'node:os'
import {realpath} from 'node:fs/promises'
import {apply,inject} from '../plugin.js'
import {memoryHost} from '../../../test/fixtures/memory-host.js'
import {createHost} from '../../../src/host.js'
import {discoverChannelPlugins} from '../../../src/channels/loader.js'

if(process.platform==='darwin')process.env.TMPDIR=await realpath(tmpdir())

const channelConfig={enabled:true,channelId:'feishu-test',feishu_app_id:'cli_0123456789abcdef',feishu_bot_open_id:'ou_bot',feishu_listen:true,feishu_writes_authorized:false}
const env={FEISHU_APP_SECRET:'test-secret'}
const event={sender:{sender_id:{open_id:'ou_sender'},sender_type:'user',tenant_key:'tenant'},message:{message_id:'om_persistent',chat_id:'oc_private',chat_type:'p2p',message_type:'text',content:JSON.stringify({text:'persist exactly once'}),create_time:'1767225600000'}}

function fakeSdk(){
  let ready
  const started=new Promise(resolve=>{ready=resolve})
  const state={dispatchers:[],sockets:[],started}
  class Client{}
  class EventDispatcher{
    constructor(){this.handlers={};state.dispatchers.push(this)}
    register(handlers){Object.assign(this.handlers,handlers);return this}
  }
  class WSClient{
    async start(options){this.options=options;state.sockets.push(this);ready()}
    async close(options){this.closeOptions=options}
  }
  return {state,sdk:{Client,EventDispatcher,WSClient,Domain:{Feishu:0,Lark:1},defaultHttpInstance:{defaults:{}}}}
}

async function mount(host){
  const fake=fakeSdk()
  await host.ctx.plugin({inject,apply:ctx=>apply(ctx,channelConfig,{sdk:fake.sdk,env})})
  await host.ctx.parallel('night/ready',{config:{resident:{taskSessions:{ingressEpoch:'2026-01-01T00:00:00Z'}}},runtime:{},tasks:{isOwnNotification:()=>false}})
  await fake.state.started
  return fake
}

test('real Channels persists duplicate suppression and conflicts across Host restart',{timeout:20000},async t=>{
  const f=await memoryHost(t),fake=await mount(f.host),receipts=[]
  const receive=f.host.ctx.channels.receive.bind(f.host.ctx.channels)
  f.host.ctx.channels.receive=async input=>{const result=await receive(input);receipts.push(result);return result}
  await fake.state.dispatchers[0].handlers['im.message.receive_v1'](event)
  assert.equal(receipts[0].ok,true);assert.notEqual(receipts[0].duplicate,true)
  const requests=f.requests.length
  await fake.state.dispatchers[0].handlers['im.message.receive_v1'](event)
  assert.equal(receipts[1].duplicate,true);assert.equal(f.requests.length,requests)
  await assert.rejects(fake.state.dispatchers[0].handlers['im.message.receive_v1']({...event,message:{...event.message,content:JSON.stringify({text:'conflicting reuse'})}}),{code:'CHANNEL_MESSAGE_ID_CONFLICT'})
  assert.equal(f.requests.length,requests)
  await f.close();await f.boot()
  const restarted=await mount(f.host),afterRestart=[]
  const restartedReceive=f.host.ctx.channels.receive.bind(f.host.ctx.channels)
  f.host.ctx.channels.receive=async input=>{const result=await restartedReceive(input);afterRestart.push(result);return result}
  await restarted.state.dispatchers[0].handlers['im.message.receive_v1'](event)
  assert.equal(afterRestart[0].duplicate,true);assert.equal(afterRestart[0].ok,true);assert.equal(f.requests.length,requests)
})

test('default discovery loads the real plugin with listening disabled and no network startup',{timeout:15000},async t=>{
  const f=await memoryHost(t);await f.close()
  const previous=process.env.FEISHU_APP_SECRET;process.env.FEISHU_APP_SECRET='test-secret'
  t.after(()=>{if(previous===undefined)delete process.env.FEISHU_APP_SECRET;else process.env.FEISHU_APP_SECRET=previous})
  const host=await createHost({...f.config,channelPluginDirs:[fileURLToPath(new URL('../../',import.meta.url))],channelPlugins:[{type:'feishu',channelId:'feishu-discovery',enabled:true,config:{feishu_app_id:'cli_0123456789abcdef',feishu_listen:false,feishu_writes_authorized:false}}]}),channels=host.ctx.channels
  try{
    const transport=channels.transports.get('feishu-discovery')
    assert.ok(transport);assert.equal(transport.canSend(),false)
    assert.deepEqual(transport.capabilities.conversationTypes,['chat','chat-room'])
    // 默认接线下 Host 的已应用/健康只认 channels.plugins：未开监听时报已就绪、未监听、不健康
    assert.deepEqual(channels.plugins.get('feishu-discovery').health,{healthy:false,state:'ready',listening:false})
    const definitions=await discoverChannelPlugins({channelPluginDirs:[fileURLToPath(new URL('../../',import.meta.url))]},f.config)
    assert.deepEqual(definitions.get('feishu').webConfig.fields.map(field=>[field.name,field.type]),[
      ['feishu_app_id','string'],['feishu_app_secret_env','credential-ref'],['feishu_bot_open_id','string'],
      ['feishu_domain','string'],['feishu_listen','boolean'],['feishu_writes_authorized','boolean'],
    ])
    await host.ctx.parallel('night/ready',{config:{resident:{taskSessions:{ingressEpoch:'2026-01-01T00:00:00Z'}}},runtime:{},tasks:{isOwnNotification:()=>false}})
  }finally{await host.close()}
  assert.equal(channels.transports.size,0);assert.equal(channels.plugins.has('feishu-discovery'),false)
})
