import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {readFile,access,writeFile,readdir,lstat,mkdir,mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {memoryHost} from './fixtures/memory-host.js'
import {createHost} from '../src/host.js'
import {loadConfig} from '../src/config.js'
import {withLock,acquireLock} from '../src/runtime/files.js'
import {createWebConsole} from '../packages/web-console/server/plugin.js'
import {createNodeDwsRunner} from '../packages/dingtalk-core/dws-runner.js'
import {apply as applyDws,channelIngressControl} from '../src/channels/plugins/dingtalk-dws.js'
import {apply as applyApplication,inject} from '../src/application.js'
import {randomUUID} from 'node:crypto'
import {nativeTestTimeout} from './fixtures/native-lifecycle.js'
import {requestEnvelope,requestTools,requestText,eventually} from './fixtures/resident-router-host.js'
import {memoryScope} from '../src/memory/scope.js'
import {hash} from '../src/memory/format.js'
import {modelToolValues} from './fixtures/routing-official-model.js'
import {validateConfig as validateDingtalkConfig,validateDingtalkInstance} from '../src/channels/plugins/dingtalk-config.js'
import {runDingtalkCli} from '../src/channels/plugins/dingtalk-cli.js'
import {dingtalkChannelPaths,openDingtalkIngress} from '../src/channels/plugins/dingtalk-storage.js'
import {dingtalkIngressAdapter,dingtalkInputFingerprint,retainedDingtalkDuplicate} from '../src/channels/plugins/dingtalk-ingress.js'
import {sendWorkflowNotification} from '../packages/dingtalk-core/group-message.js'
import {taskNotificationRecovery} from '../packages/dingtalk-core/notification-delivery.js'
import {selectDwsProfile,resolveDingtalkBinding} from '../src/channels/plugins/dingtalk-binding.js'


const fixtureIntakeStore=()=>({query:async()=>undefined,channelIngress:{record:({eventKey})=>eventKey,pending:()=>[],dispose:()=>true}})

test('core initializes without a DWS executable or plugin, and disabled plugins never register a transport',async t=>{
  const f=await memoryHost(t);assert.equal(f.host.ctx.get('dingtalkChannel'),undefined);assert.equal(f.host.ctx.channels.transports.size,0)
  await f.close();const config={...f.config,channelPlugins:[{type:'dingtalk-dws',enabled:false,config:{executable:'/missing/dws-must-never-run'}}]}
  const host=await createHost(config);try{assert.equal(host.ctx.get('dingtalkChannel'),undefined);assert.equal(host.ctx.channels.transports.size,0);await assert.rejects(access(join(host.ctx.runtimePaths.secrets,'dingtalk-dws')),error=>error.code==='ENOENT')}finally{await host.close()}
})
test('optional DWS plugin registers the typed boundary, preserves authenticated sender/quote and confines account data',async t=>{
  const f=await memoryHost(t);let commands=0
  const runner={cwd:f.root,async run(){commands++;throw Error('No real CLI calls in plugin registration test')},spawn(){commands++;throw Error('No subscription requested')}}
  await f.host.ctx.plugin({inject:['channels','runtimePaths'],apply:ctx=>applyDws(ctx,pluginConfig('dingtalk-dws',{dingtalk_group_id:'room-fixture'}),pluginDependencies(f,runner))})
  const plugin=f.host.ctx.channels.plugins.get('dingtalk-dws');assert.ok(plugin);if(plugin.accountPolicy.mode==='private')assert.ok(plugin.accountDirectory.startsWith(join(f.root,'data','secrets')));else{assert.equal(plugin.accountDirectory,undefined);assert.equal(plugin.accountPolicy.sharedAcrossInstances,true)}
  const historical=await f.host.ctx.channels.registerConversation({type:'chat-room',channelId:'dingtalk-dws',conversationId:'room-fixture',senderId:'authenticated-sender',messageId:'historical',text:'retained'})
  await f.host.ctx.parallel('night/ready',{config:{resident:{taskSessions:{ingressEpoch:'2026-01-01T00:00:00Z'}}},runtime:{},tasks:{isOwnNotification:()=>false,store:fixtureIntakeStore()}})
  assert.equal(f.host.ctx.channels.groupContext(historical.sessionId).conversationName,'Verified room title')
  assert.ok(f.host.ctx.channels.externalProgressReaders(historical.sessionId).some(reader=>reader.id==='channel-message'))
  assert.equal(f.host.ctx.channels.externalProgressReaders('unbound-channel').length,0)
  let captured;const receive=f.host.ctx.channels.receive.bind(f.host.ctx.channels);f.host.ctx.channels.receive=input=>{captured=input;return receive(input)}
  const response=await plugin.acceptHistoryMessage({groupId:'room-fixture',messageId:'real-source-1',senderOpenDingTalkId:'authenticated-sender',senderName:'Verified sender name',text:'quoted boundary proof',occurredAt:'2026-11-05T10:00:00.000Z',quotedMessage:{messageId:'original-quoted-message',text:'earlier context',senderOpenDingTalkId:'quoted-person'}})
  assert.equal(captured.conversationName,'Verified room title');assert.equal(captured.senderName,'Verified sender name');assert.equal(captured.senderId,'authenticated-sender');assert.equal(captured.sentAt,'2026-11-05T10:00:00.000Z');assert.deepEqual(captured.quotedMessage,{messageId:'original-quoted-message',text:'earlier context',senderId:'quoted-person'});
  assert.equal(response.channelType,'chat-room');assert.match(JSON.stringify(f.requests.at(-1)),/authenticated-sender/)
  await assert.rejects(plugin.acceptHistoryMessage({groupId:'room-fixture',messageId:'bad-source',text:'missing sender'}),/AUTHENTICATED_IDENTITY_REQUIRED/)
  assert.equal(commands,0);assert.equal(f.host.ctx.channels.canDeliver({state:'prepared',payload:{conversationId:response.sessionId}}),false)
  const source=(await f.host.ctx.sessionPersistence.list()).find(row=>row.header.id===response.sessionId);assert.ok(source)
  const history=await f.host.ctx.get('sessionPersistence').readNative(response.sessionId,{requireComplete:true})
  assert.equal(history.format,'pi-native-v1');assert.equal('events' in history,false)
  const nativeInput=history.context.projection.entries.find(({sourceEntry})=>sourceEntry.type==='custom_message'&&sourceEntry.customType==='night.business-input'&&sourceEntry.details.source?.senderId==='authenticated-sender')?.sourceEntry
  assert.ok(nativeInput)
  assert.equal(nativeInput.details.source.principal,f.host.ctx.channels.identity(captured).principal)
  assert.deepEqual(nativeInput.details.source.quotedMessage,captured.quotedMessage)
  assert.equal(nativeInput.content[0].text,'quoted boundary proof')
  await plugin.acceptHistoryMessage({groupId:'room-fixture',messageId:'missing-name',senderOpenDingTalkId:'authenticated-sender',senderName:'authenticated-sender',text:'No display name supplied'})
  assert.equal(captured.senderName,undefined)
})
test('standard application composition exposes channel-neutral health and single task creation with no channel installed',{timeout:15000},async t=>{
  const f=await memoryHost(t,body=>JSON.stringify(body).includes('NIGHT_BOT_TASK_REFLECTION')?{text:'{"lessons":[]}'}:body.tools?.some(t=>t.function.name==='task_result')?{tool:'task_result',args:{decision:{action:'complete',summary:'core application verified',evidence:[],limitations:[]}}}:undefined)
  await f.host.ctx.plugin({inject,apply:ctx=>applyApplication(ctx,{...f.config,resident:{port:0,taskSessions:{instanceId:'neutral-app',ownerActorId:'owner',webActorId:'owner',ingressEpoch:new Date().toISOString(),initialize:true,reasoningMode:'inherit'}}})})
  const app=f.host.ctx.get('application');assert.ok(app);assert.equal(f.host.ctx.get('dingtalkChannel'),undefined)
  const task=await app.tasks.createTask({requestId:'core-only',objective:'Reply with a literal local verification'});await app.tasks.whenIdle();assert.equal((await app.tasks.store.query({kind:'task.get',taskId:task.taskId})).status,'completed')
  assert.equal((await app.tasks.store.query({kind:'execution.list'})).length,0);await app.close()
})

test('discovered third-party plugins load only enabled instances and release transports on host close',async t=>{
  const {mkdir,writeFile}=await import('node:fs/promises')
  const f=await memoryHost(t);await f.close()
  const directory=join(f.root,'plugins'),plugin=join(directory,'local')
  await mkdir(plugin,{recursive:true})
  await writeFile(join(plugin,'night-channel.json'),JSON.stringify({apiVersion:1,type:'local',entry:'index.mjs'}))
  await writeFile(join(plugin,'index.mjs'),`export const inject=['channels'];export function apply(ctx,config){const stop=ctx.channels.registerTransport(config.channelId,{send:async()=>({}),readback:async()=>({})});ctx.effect(()=>stop)}`)
  const host=await createHost({...f.config,channelPluginDirs:['plugins'],channelPlugins:[{type:'local',enabled:true,channelId:'one'},{type:'local',enabled:true,channelId:'two'},{type:'missing-disabled',enabled:false}]})
  const channels=host.ctx.channels
  try{assert.deepEqual([...channels.transports.keys()],['one','two'])}finally{await host.close()}
  assert.equal(channels.transports.size,0)
  await assert.rejects(createHost({...f.config,channelPlugins:[{type:'missing-enabled',enabled:true}]}),/PLUGIN_UNKNOWN/)
})

test('real DWS runner -> adapter -> bridge -> plugin -> unified application -> durable store preserves quoted identity and metadata',{timeout:20000},async t=>{
  const f=await memoryHost(t)
  const streams=new Map(),calls=[]
  const history={conversationId:'private',messageId:'private-history-self',senderId:'self',text:'A human wrote from the signed-in account',createTime:new Date(Date.now()-1000).toISOString()}
  const runner={
    async run(args){
      calls.push(args)
      const value=args.includes('+messages-query-send-status')?{result:{sendStatus:'SUCCESS',openConversationId:'private',openMessageId:'sent-private'}}
        :args.includes('+messages-send')||args.includes('+messages-reply')?{sendReceipt:{openTaskId:'send-task'}}
        :args.includes('list-by-ids')?{success:true,decryptFailedCount:0,result:{messages:[{...history,senderOpenDingTalkId:'self'}]}}
        :completeHistory(args.includes('--open-dingtalk-id')?[history]:[])
      return {exitCode:0,stdout:JSON.stringify(value),stderr:''}
    },
    spawn(args,callbacks){const done=Promise.withResolvers(),kind=args.includes('user_im_message_receive_o2o')||args.includes('sender')?'private:'+args[args.indexOf('--open-dingtalk-id')+1]:args[args.indexOf('--kind')+1];streams.set(kind,callbacks);queueMicrotask(()=>callbacks.onStderrLine('[event] ready'));return {done:done.promise,terminate(){done.resolve()}}},
  }
  await f.host.ctx.plugin({inject:['channels','runtimePaths'],apply:ctx=>applyDws(ctx,pluginConfig('dingtalk-dws',{dingtalk_group_id:'room',dingtalk_writes_authorized:true,dingtalk_listen:true}),pluginDependencies(f,runner))})
  await f.host.ctx.plugin({inject:['channels','runtimePaths'],apply:ctx=>applyDws(ctx,pluginConfig('private-dws',{dingtalk_conversation_type:'chat',dingtalk_group_id:undefined,dingtalk_user_id:'peer-user',dingtalk_writes_authorized:true,dingtalk_listen:true}),pluginDependencies(f,runner))})
  await f.host.ctx.plugin({inject,apply:ctx=>applyApplication(ctx,{...f.config,resident:{port:0,taskSessions:{instanceId:'bridge',ownerActorId:'owner',webActorId:'owner',initialize:true,reasoningMode:'inherit',ingressEpoch:'2026-01-01T00:00:00Z'}}})})
  const app=f.host.ctx.get('application'),channels=f.host.ctx.channels
  t.after(()=>app.close())
  const event={conversation_id:'room',message_id:'bridge-message',content:'source body',sender_open_dingtalk_id:'peer',event_time:Date.now(),is_in_at_list:true,at_open_dingtalk_ids:['self'],message_ai_send_flag:'DWS',quoted_message:{message_id:'quoted',sender_open_dingtalk_id:'original-author',content:'original body',create_time:'2026-11-05 10:00:00'}}
  const input={type:'chat-room',channelId:'dingtalk-dws',conversationId:'room',senderId:'peer',messageId:'bridge-message',text:'source body'},groupId=channels.identity(input).sessionId
  const until=async predicate=>{for(let i=0;i<200;i++){const value=predicate();if(value)return value;await new Promise(r=>setTimeout(r,10))}throw Error('bridge projection timeout')}
  await until(()=>streams.has('group')&&streams.has('private:peer'))
  streams.get('group').onStdoutLine(JSON.stringify({...event,conversation_id:'foreign-room',message_id:'foreign-room-message'}))
  await new Promise(r=>setTimeout(r,20));assert.ok(![...channels.contexts.values()].some(context=>context.conversationId==='foreign-room'))
  streams.get('group').onStdoutLine(JSON.stringify(event))
  const message=await until(()=>app.store.getGroup(groupId)?.messages.find(m=>m.messageId==='bridge-message'))
  assert.equal(message.sourceKind,'channel');assert.equal(message.channelType,'chat-room');assert.equal(message.channelId,'dingtalk-dws');assert.equal(message.automated,true);assert.equal(message.mentionedAgent,true)
  assert.equal(message.quotedMessage.content,'original body')
  assert.equal(message.quotedMessage.senderOpenDingTalkId,channels.identity({...input,senderId:'original-author'}).principal)
  assert.deepEqual(message.mentions,[channels.identity({...input,senderId:'self'}).principal])
  streams.get('group').onStdoutLine(JSON.stringify(event));await new Promise(r=>setTimeout(r,40));assert.equal(app.store.getGroup(groupId).messages.length,1)
  streams.get('private:peer').onStdoutLine(JSON.stringify({...event,sender_open_dingtalk_id:'outsider',conversation_id:'foreign-private',message_id:'foreign-message'}))
  await new Promise(r=>setTimeout(r,25));assert.ok(![...channels.contexts.values()].some(context=>context.conversationId==='foreign-private'))
  assert.ok([...streams.keys()].every(key=>key!=='all-direct'))
  const directInput={...input,type:'chat',channelId:'private-dws',conversationId:'private',messageId:'private-message'}
  const directId='conversation-'+hash(JSON.stringify(['chat','private-dws','private','peer']))
  const peerActor=channels.identity(directInput).principal,selfIdentity=channels.identity({...directInput,senderId:'self'})
  assert.equal(selfIdentity.sessionId,directId);assert.notEqual(selfIdentity.principal,peerActor)
  const hold=channels.holdChannelTarget('private-dws',{type:'chat',conversationId:'private',peerId:'peer'});hold.activate();hold.release()
  await until(()=>app.store.getGroup(directId)?.messages.some(row=>row.messageId===history.messageId))
  const first=channels.groupContext(directId)
  assert.equal(first.memoryBinding.actorId,peerActor);assert.deepEqual(first.participants,{[peerActor]:'peer',[selfIdentity.principal]:'self'})
  const {memoryBinding,...legacy}=first
  assert.equal(channels.privateScopeActor({...legacy,participants:{[peerActor]:'peer'}},directId),peerActor)
  assert.equal(channels.privateScopeActor({...first,memoryBinding:{...memoryBinding,actorId:selfIdentity.principal}},directId),undefined,'参与者身份不能替换原私聊的持久绑定')
  const wrongPeer={type:'chat',conversationId:'private',peerId:'self'}
  assert.equal(channels.targetMatches(first,wrongPeer),false,'登录账号虽是参与者，不能替代原绑定对端')
  assert.equal(channels.targetMatches({...directInput,senderId:'self'},wrongPeer),false)
  assert.equal(first.messageFacts[history.messageId].actorId,selfIdentity.principal)
  assert.ok(calls.some(args=>args.includes('list-by-ids')&&args[args.indexOf('--msg-ids')+1]===history.messageId))
  const privateEvent={...event,conversation_id:'private'}
  streams.get('private:peer').onStdoutLine(JSON.stringify({...privateEvent,sender_open_dingtalk_id:'outsider',message_id:'foreign-peer'}))
  streams.get('private:peer').onStdoutLine(JSON.stringify({...privateEvent,sender_open_dingtalk_id:'self',message_id:'private-live-self'}))
  streams.get('private:peer').onStdoutLine(JSON.stringify({...privateEvent,message_id:'private-message'}))
  await until(()=>app.store.getGroup(directId)?.messages.some(row=>row.messageId==='private-message'))
  assert.notEqual(directId,groupId)
  const facts=channels.groupContext(directId).messageFacts
  assert.equal(facts['private-live-self'].actorId,selfIdentity.principal);assert.equal(facts['private-message'].actorId,peerActor)
  assert.ok(![...channels.contexts.values()].some(context=>context.messageFacts?.['foreign-peer']))
  const groupActor=channels.identity(input).principal
  const formatGroupReply=channels.transports.get('dingtalk-dws').formatNewReplyText
  const groupText=formatGroupReply('\n\n---\n\n群聊回复。\n\n保留正文段落。')
  assert.equal(groupText,'群聊回复。\n\n保留正文段落。')
  const groupReply={id:'group-send-key',payload:{conversationId:groupId,actorId:groupActor,
    recipientActorIds:[groupActor],text:groupText,sourceMessageId:event.message_id}}
  await channels.transportCall('send',groupReply)
  const groupSend=calls.find(args=>args.includes('--ref-msg-id'))
  assert.ok(groupSend)
  assert.equal(groupSend[groupSend.indexOf('--content')+1],'<@peer> 群聊回复。\n\n保留正文段落。')
  assert.equal(groupSend[groupSend.indexOf('--at-open-dingtalk-ids')+1],'peer')
  const crossReply={id:'cross-group-quote-key',kind:'cross-channel-reply',state:'prepared',payload:{conversationId:groupId,
    channelDestination:{channelId:'dingtalk-dws',conversationId:'room',type:'chat-room'},text:'Cross-channel reply',
    replyToMessageId:event.message_id,replyToActorId:groupActor,crossChannelQuoteVersion:channels.groupContext(groupId).messageFacts[event.message_id].version}}
  const beforeCrossSend=calls.length
  await channels.transportCall('send',crossReply)
  const crossSend=calls.slice(beforeCrossSend).find(args=>args.includes('--ref-msg-id'))
  assert.ok(crossSend,'cross-channel quote must not become a standalone group message');assert.equal(crossSend[crossSend.indexOf('--ref-msg-id')+1],event.message_id);assert.equal(crossSend[crossSend.indexOf('--ref-sender')+1],'peer')
  const notification={id:'private-send-key',payload:{conversationId:directId,actorId:peerActor,text:'private answer',sourceMessageId:'private-message'}}
  const ack=await channels.transportCall('send',notification)
  const send=calls.find(args=>args.includes('+messages-reply'));assert.ok(send,'actual quoted direct send must exist independently of private history reads');assert.equal(send[send.indexOf('--open-dingtalk-id')+1],'peer');assert.ok(!send.includes('--group'));assert.ok(send.includes('+messages-reply'));assert.equal(send[send.indexOf('--conversation-id')+1],'private');assert.equal(send[send.indexOf('--message-id')+1],'private-message')
  assert.equal((await channels.transportCall('readback',{...notification,ack})).messageId,'sent-private')
  const reply={id:'private-reply-self',payload:{conversationId:directId,text:'Reply to the human author',replyToMessageId:history.messageId,replyToActorId:selfIdentity.principal}}
  await channels.transportCall('send',reply)
  const selfQuote=calls.find(args=>args.includes('+messages-reply')&&args.includes(history.messageId))
  assert.ok(selfQuote);assert.equal(selfQuote[selfQuote.indexOf('--ref-sender')+1],'self');assert.equal(selfQuote[selfQuote.indexOf('--open-dingtalk-id')+1],'peer')
  assert.equal(await channels.transportCall('readback',notification),undefined)
  const file={directory:f.root,fileName:'private-fixture.txt'}
  await writeFile(join(file.directory,file.fileName),'private delivery fixture')
  const attachment={id:'private-file-key',payload:{...notification.payload,artifact:{fileName:file.fileName}}}
  assert.equal(channels.canDeliver(attachment),true)
  const accepted=await channels.transportCall('sendFile',attachment,file)
  assert.equal(accepted.sendReceipt.openTaskId,'send-task')
  const upload=calls.find(args=>args.includes('--file'))
  assert.ok(upload)
  assert.equal(upload[upload.indexOf('--file')+1],'./private-fixture.txt')
  assert.equal(upload[upload.indexOf('--open-dingtalk-id')+1],'peer')
  assert.ok(!upload.includes('--group'))
  streams.get('private:peer').onStdoutLine(JSON.stringify({type:'user_im_message_recall_o2o',conversation_id:'private',message_id:'private-live-self',sender_open_dingtalk_id:'self',recaller_open_dingtalk_id:'self',event_time:Date.now()}))
  await eventually(async()=>{
    const sources=await app.tasks.store.query({kind:'source.list'}),versions=sources.filter(source=>source.messageId==='private-live-self')
    return versions.length===2&&versions.every(source=>source.groupId===directId&&source.actorId===selfIdentity.principal&&source.authorizationRevoked)
  },'同账号真人撤回在同一私聊内撤销原来源授权',t.signal)
  await app.close()
  // The store schema and persisted projection retain the quote sender and automation flags.
  const {openResidentStore}=await import('../packages/dingtalk-core/store.js')
  const reopened=await openResidentStore(f.host.ctx.storageDomain)
  assert.deepEqual(reopened.getGroup(groupId).messages[0].quotedMessage,message.quotedMessage)
  assert.equal(reopened.getGroup(groupId).messages[0].automated,true)
})

test('manifest validation rejects duplicate types, escaped entries and duplicate enabled channel identities',async t=>{
  const {mkdir,writeFile}=await import('node:fs/promises'),{channelPluginRows}=await import('../src/channels/loader.js')
  const f=await memoryHost(t),paths=f.host.ctx.runtimePaths,base=join(f.root,'plugins','bad')
  await mkdir(base,{recursive:true});await writeFile(join(f.root,'outside.mjs'),'throw Error("must not execute")')
  const manifest=async value=>writeFile(join(base,'night-channel.json'),JSON.stringify(value))
  await manifest({apiVersion:1,type:'dingtalk-dws',entry:'index.mjs'})
  await assert.rejects(channelPluginRows({channelPluginDirs:['plugins']},paths),/TYPE_DUPLICATE/)
  await manifest({apiVersion:1,type:'external',entry:'../../outside.mjs'})
  await assert.rejects(channelPluginRows({channelPluginDirs:['plugins']},paths),/ENTRY_OUTSIDE_PACKAGE/)
  await assert.rejects(channelPluginRows({channelPlugins:[{type:'dingtalk-dws',channelId:'duplicate',enabled:true,config:dingtalkPublic()},{type:'dingtalk-dws',channelId:'duplicate',enabled:true,config:dingtalkPublic()}]},paths),/ID_INVALID_OR_DUPLICATE/)
  assert.deepEqual(await channelPluginRows({channelPlugins:[{type:'absent',enabled:false}]},paths),[])
})

test('generic message readers use neutral identities and enforce conversation scope',async t=>{
  const f=await memoryHost(t),channels=f.host.ctx.channels,input={type:'chat-room',channelId:'generic',conversationId:'room',senderId:'alice',messageId:'source',text:'hello'}
  const identity=await channels.registerConversation(input)
  let remote='room'
  channels.registerTransport('generic',{send:async()=>{},readback:async()=>{},readMessage:async()=>({messageId:'source',conversationId:remote,senderId:'alice',text:'hello',quotedMessage:{messageId:'quoted',senderId:'bob',text:'quoted body'}})})
  const message=await channels.readResource('readMessage',identity.sessionId,'source')
  assert.equal(message.actorId,identity.principal);assert.equal(message.conversationId,identity.sessionId);assert.equal(Object.hasOwn(message,'senderOpenDingTalkId'),false)
  assert.equal(message.quotedMessage.actorId,channels.identity({...input,senderId:'bob'}).principal);assert.equal(Object.hasOwn(message.quotedMessage,'senderOpenDingTalkId'),false)
  assert.equal(message.quotedMessage.text,'quoted body');assert.equal(message.quotedMessage.conversationId,identity.sessionId)
  remote='other';await assert.rejects(channels.readResource('readMessage',identity.sessionId,'source'),/SCOPE_MISMATCH/)
  const direct=await channels.registerConversation({...input,type:'chat',messageId:'direct-alice'}),other=await channels.registerConversation({...input,type:'chat',senderId:'bob',messageId:'direct-bob'})
  const notice={id:'direct-scope',payload:{conversationId:direct.sessionId,text:'Direct bounded response',recipientActorIds:[direct.principal]}}
  assert.deepEqual(channels.deliveryEnvelope(notice).recipientIds,[])
  const frozen={id:'retained-direct-reply',state:'unknown',payload:{conversationId:direct.sessionId,text:'Frozen direct reply',recipientActorIds:[],sourceRef:{messageId:'direct-alice',messageVersion:1,actorId:direct.principal}}}
  const before=structuredClone(frozen),mapped=channels.deliveryEnvelope(frozen)
  assert.equal(mapped.senderId,'alice');assert.equal(mapped.replyToMessageId,undefined)
  assert.equal(mapped.replyToParticipantId,undefined);assert.deepEqual(mapped.recipientIds,[])
  assert.deepEqual(frozen,before,'未知收据及冻结payload保持原样，只构造读取视图')
  const room=channels.deliveryEnvelope({...frozen,payload:{...frozen.payload,conversationId:identity.sessionId}})
  assert.equal(room.senderId,undefined,'群聊不从来源推导发送身份、引用或提及')
  assert.equal(room.replyToMessageId,undefined);assert.deepEqual(room.recipientIds,[])
  for(const actorId of ['unknown-actor',other.principal])assert.throws(()=>channels.deliveryEnvelope({...frozen,payload:{...frozen.payload,sourceRef:{...frozen.payload.sourceRef,actorId}}}),{code:'CHANNEL_ACTOR_NOT_IN_CONVERSATION'})
  assert.equal(channels.deliveryEnvelope({...frozen,payload:{...frozen.payload,sourceRef:undefined}}).senderId,undefined,'无来源不能猜最近成员')
  assert.equal(channels.deliveryEnvelope({...frozen,payload:{...frozen.payload,actorId:direct.principal,sourceRef:{actorId:other.principal}}}).senderId,'alice','已有显式actor合同保持不变')
  assert.throws(()=>channels.deliveryEnvelope({...frozen,payload:{...frozen.payload,actorId:null}}),{code:'CHANNEL_ACTOR_NOT_IN_CONVERSATION'},'显式非法actor不能回退成合法来源')
  for(const actorId of ['unknown-actor',other.principal])assert.throws(()=>channels.deliveryEnvelope({...notice,payload:{...notice.payload,recipientActorIds:[actorId]}}),{code:'CHANNEL_RECIPIENT_NOT_IN_CONVERSATION'})
})

test('multiple DWS instances isolate transports and describe credential sharing; direct peers require authorization',async t=>{
  const f=await memoryHost(t),channels=f.host.ctx.channels,runner={run(){throw Error('unexpected CLI')},spawn(){throw Error('unexpected listener')}}
  for(const channelId of ['account-one','account-two'])await f.host.ctx.plugin({inject:['channels','runtimePaths'],apply:ctx=>applyDws(ctx,pluginConfig(channelId,{dingtalk_group_id:'shared'}),pluginDependencies(f,runner))})
  assert.equal(channels.plugins.size,2);assert.equal(channels.transports.size,2)
  if(channels.plugins.get('account-one').accountPolicy.mode==='private')assert.notEqual(channels.plugins.get('account-one').accountDirectory,channels.plugins.get('account-two').accountDirectory)
  else{assert.equal(channels.plugins.get('account-one').accountDirectory,undefined);assert.equal(channels.plugins.get('account-two').accountPolicy.sharedAcrossInstances,true)}
  await f.host.ctx.parallel('night/ready',{config:{resident:{taskSessions:{ingressEpoch:'2026-01-01T00:00:00Z'}}},runtime:{},tasks:{isOwnNotification:()=>false,store:fixtureIntakeStore()}})
  await assert.rejects(channels.plugins.get('account-one').acceptHistoryMessage({groupId:'private',messageId:'m',senderOpenDingTalkId:'peer',text:'private'},{type:'chat'}),/CHAT_NOT_AUTHORIZED/)
  const raw={groupId:'shared',messageId:'same-message',senderOpenDingTalkId:'same-peer',text:'isolated account message',quotedMessage:{messageId:'quote-without-author',content:'unknown identity'}}
  const one=await channels.plugins.get('account-one').acceptHistoryMessage(raw),two=await channels.plugins.get('account-two').acceptHistoryMessage(raw)
  assert.notEqual(one.sessionId,two.sessionId)
  await f.close();assert.equal(channels.plugins.size,0);assert.equal(channels.transports.size,0)
})

test('DWS private credentials use supported roots; Windows defaults to the protected current-user login',async()=>{
  const {dwsEnvironment,dwsAccountPolicy}=await import('../src/channels/plugins/dws-environment.js')
  const options={platform:'linux',inherited:{PATH:'/fixture/bin',DWS_CONFIG_DIR:'/foreign',DWS_KEYCHAIN_DIR:'/foreign-keychain',DWS_CLIENT_SECRET:'fixture-secret',DWS_DISABLE_KEYCHAIN:'1',DWS_KEYCHAIN_TEST_NAMESPACE:'forbidden-production-namespace'}}
  const environment=dwsEnvironment({temp:'/fixture/temp'},'/fixture/private','/fixture/cache',options)
  assert.equal(environment.DWS_CONFIG_DIR,join('/fixture/private','config'));assert.equal(environment.DWS_KEYCHAIN_DIR,join('/fixture/private','keychain'));assert.equal(environment.PATH,'/fixture/bin')
  for(const key of ['DWS_CLIENT_SECRET','DWS_DISABLE_KEYCHAIN','DWS_KEYCHAIN_TEST_NAMESPACE'])assert.equal(environment[key],undefined)
  const inherited={...options.inherited,HOME:'C:/Users/current',USERPROFILE:'C:/Users/current',LOCALAPPDATA:'C:/Users/current/AppData/Local'}
  const windows=dwsEnvironment({temp:'/fixture/temp'},'/fixture/private','/fixture/cache',{platform:'win32',inherited})
  assert.equal(windows.HOME,inherited.HOME);assert.equal(windows.USERPROFILE,inherited.USERPROFILE);assert.equal(windows.LOCALAPPDATA,inherited.LOCALAPPDATA)
  assert.equal(windows.DWS_CONFIG_DIR,inherited.DWS_CONFIG_DIR);assert.equal(windows.DWS_KEYCHAIN_DIR,inherited.DWS_KEYCHAIN_DIR)
  assert.equal(windows.DWS_CLIENT_SECRET,undefined);assert.equal(windows.DWS_DISABLE_KEYCHAIN,undefined);assert.equal(windows.DWS_KEYCHAIN_TEST_NAMESPACE,undefined)
  assert.deepEqual(dwsAccountPolicy(undefined,{platform:'win32'}),{mode:'system',credentialScope:'os-user',sharedAcrossInstances:true,independentLogin:false,configurationOwner:'external-cli'})
  assert.throws(()=>dwsEnvironment({temp:'/fixture/temp'},'/fixture/private','/fixture/cache',{platform:'win32',accountMode:'private',inherited}),/PRIVATE_ACCOUNT_UNSUPPORTED_ON_WINDOWS/)
  assert.throws(()=>dwsAccountPolicy('unknown'),/ACCOUNT_MODE_INVALID/)
})


test('system-account plugins use the existing CLI context and describe shared login without creating a private vault',async t=>{
  const f=await memoryHost(t),channels=f.host.ctx.channels,runner={run(){throw Error('unexpected CLI')},spawn(){throw Error('unexpected listener')}}
  for(const channelId of ['shared-one','shared-two'])await f.host.ctx.plugin({inject:['channels','runtimePaths'],apply:ctx=>applyDws(ctx,pluginConfig(channelId,{dingtalk_account_mode:'system'}),pluginDependencies(f,runner))})
  const one=channels.plugins.get('shared-one'),two=channels.plugins.get('shared-two')
  assert.equal(one.accountPolicy.mode,'system');assert.equal(one.accountPolicy.sharedAcrossInstances,true);assert.equal(one.accountPolicy.independentLogin,false)
  assert.equal(one.accountDirectory,undefined);assert.equal(two.accountDirectory,undefined)
  assert.deepEqual(channels.transports.get('shared-one').capabilities.account,one.accountPolicy)
  const {readdir}=await import('node:fs/promises')
  assert.ok(!(await readdir(f.host.ctx.runtimePaths.secrets)).some(name=>name.startsWith('dingtalk-dws')))
  await f.host.ctx.parallel('night/ready',{config:{resident:{taskSessions:{ingressEpoch:'2026-01-01T00:00:00Z'}}},runtime:{},tasks:{}})
  assert.equal(channels.transports.size,2)
})

test('group-only DWS never subscribes to private messages or polls private history',async t=>{
  const f=await memoryHost(t),commands=[],streams=[]
  const runner={async run(args){commands.push(args);return {exitCode:0,stdout:'{"messages":[],"complete":true}',stderr:''}},spawn(args,hooks){streams.push(args);const done=Promise.withResolvers();queueMicrotask(()=>hooks.onStderrLine('[event] ready'));return {done:done.promise,terminate(){done.resolve()}}}}
  await f.host.ctx.plugin({inject:['channels','runtimePaths'],apply:ctx=>applyDws(ctx,pluginConfig('dingtalk-dws',{dingtalk_group_id:'only-room',dingtalk_listen:true,dingtalk_operator_peers:['also-not-enabled']}),pluginDependencies(f,runner))})
  let privateQueries=0
  await f.host.ctx.parallel('night/ready',{config:{resident:{taskSessions:{ingressEpoch:'2026-01-01T00:00:00Z'}}},runtime:{getGroup:()=>({messages:[],outbox:[]}),listAuthorizationRequests(){privateQueries++;return []}},tasks:{}})
  await new Promise(r=>setTimeout(r,25))
  assert.equal(streams.length,1);assert.ok(streams[0].includes('group'));assert.ok(streams[0].includes('only-room'))
  assert.equal(privateQueries,0)
  assert.ok(streams.every(args=>!args.includes('all-direct')&&!args.includes('user_im_message_receive_o2o')))
  assert.equal(f.host.ctx.channels.plugins.get('dingtalk-dws').health.humanReplies.state,'disabled')
  assert.deepEqual(f.host.ctx.channels.transports.get('dingtalk-dws').capabilities.privateSubscription,{scope:'explicit-peers',peerCount:0})
})

test('configured channel responsibilities isolate all model roles through the default application',{timeout:nativeTestTimeout(90000)},async t=>{
  const nonce=randomUUID(),spoof='untrusted-role-'+nonce,old='stale-role-'+nonce
  const rooms=['alpha','beta'].map(key=>({key,id:'role-room-'+key,taskId:'role-task-'+key,
    responsibility:'trusted-role-'+key+'-'+nonce+' ${notAnInstruction}'}))
  const observed=[],sent=[],readbacks=[],toolErrors=[],proof=[],replied=new Set();let app
  const record=(role,room,body)=>observed.push({role,room:room.key,system:body.messages.filter(m=>m.role==='system').map(m=>m.content).join('\n'),tools:requestTools(body),body})
  const f=await memoryHost(t,async body=>{
    const names=requestTools(body),texts=requestText(body)
    if(texts.some(text=>text.includes('NIGHT_BOT_TASK_REFLECTION'))){
      const input=JSON.parse(body.messages.findLast(m=>m.role==='user').content),room=rooms.find(row=>row.taskId===input.taskId)
      record('reflection',room,body);return {text:'{"lessons":[]}'}
    }
    const first=requestEnvelope(body,'一级分诊请求：')
    if(names.includes('channel_triage_submit')){
      const room=rooms.find(row=>row.groupId===first.conversationId);record('triage',room,body)
      return {tool:'channel_triage_submit',args:{dispositions:first.messages.map(source=>({sourceId:source.sourceId,messageVersion:source.version,needsHandling:true,reason:'Complete the explicitly requested bounded task'}))}}
    }
    const handoff=requestEnvelope(body,'Router 交接请求：')
    if(!names.length&&handoff)return {text:JSON.stringify({currentIntent:'Consult current authorized source and task ledger',unresolvedQuestions:[],referents:[],assumptions:[],evidenceRefs:handoff.requiredSourceIds.map(sourceId=>({sourceId})),cutoff:handoff.cutoff})}
    if(names.includes('task_result')){
      const input=texts.toReversed().map(text=>{try{return JSON.parse(text)}catch{return undefined}}).find(value=>value?.task)
      const room=rooms.find(row=>row.taskId===input.task.taskId);record('task',room,body)
      return {tool:'task_result',args:{decision:{action:'complete',summary:'Bounded task completed for '+room.key,evidence:['local-role-check'],limitations:[]}}}
    }
    if(names.includes('resident_router_settle')){
      const input=requestEnvelope(body,'Router 请求：'),room=rooms.find(row=>row.groupId===input.conversationId);record('router',room,body)
      const task=await app.tasks.store.query({kind:'task.get',taskId:room.taskId})
      const source=(await app.tasks.store.query({kind:'source.list'})).find(row=>row.messageId==='order-'+room.key)
      if(!task)return {tool:'resident_task_plan',args:{operationId:'role-plan-'+room.key,sourceId:source.sourceId,messageVersion:source.version,tasks:[{taskId:room.taskId,handoff:'Complete the local verification for '+room.key+' and report its result.',title:'Bounded task '+room.key,objective:'Complete the bounded local verification for '+room.key,requirements:['Report a verified bounded result']}],dependencies:[]}}
      if(task.status==='completed'&&input.events.some(event=>event.taskEvent?.kind==='task.completed')&&!replied.has(room.key)){
        replied.add(room.key)
        return {tool:'resident_router_reply',args:{operationId:'role-result-'+room.key,sourceId:source.sourceId,messageVersion:source.version,text:'Bounded verification completed.',recipientActorIds:[]}}
      }
      const lastCall=body.messages.findLast(message=>message.role==='assistant')?.tool_calls?.at(-1)?.function?.name
      if(body.messages.at(-1)?.role==='tool'&&lastCall==='resident_router_settle')return {text:'The current batch is settled.'}
      return {tool:'resident_router_settle',args:{eventIds:input.events.map(event=>event.id),operationId:'role-settle:'+input.events.map(event=>event.id).join(',')}}
    }
    record('channel',rooms[0],body);return {text:'The configured channel context is available.'}
  })
  const flag=(args,key)=>args[args.indexOf(key)+1]
  const runner={
    async run(args){
      let value
      if(args.includes('+messages-send')||args[1]==='message'&&args[2]==='reply'){
        const message={messageId:'role-visible-'+(sent.length+1),conversationId:flag(args,'--group'),text:flag(args,args.includes('--content')?'--content':'--markdown'),senderOpenDingTalkId:'same-account',openTaskId:'role-send-'+(sent.length+1)}
        sent.push(message);value={sendReceipt:{openTaskId:message.openTaskId}}
      }else if(args.includes('+messages-query-send-status')){
        const message=sent.find(row=>row.openTaskId===flag(args,'--open-task-id'))
        value={result:{sendStatus:'SUCCESS',openConversationId:message.conversationId,openMessageId:message.messageId}}
      }else if(args.includes('+messages-mget')){
        const message=sent.find(row=>row.messageId===flag(args,'--msg-ids'));readbacks.push(message)
        value={complete:true,hasMore:false,failedCount:0,failures:[],foundCount:1,notFoundMessageIds:[],messages:[message]}
      }else throw Error('Unexpected fake DWS command: '+args.slice(0,3).join(' '))
      return {exitCode:0,stdout:JSON.stringify(value),stderr:''}
    },
    spawn(){throw Error('No real or fake listener is needed for the local role check')},
  }
  for(const room of rooms)await f.host.ctx.plugin({inject:['channels','runtimePaths'],apply:ctx=>applyDws(ctx,pluginConfig('role-'+room.key,{dingtalk_group_id:room.id,dingtalk_prompt:room.responsibility,dingtalk_writes_authorized:true}),pluginDependencies(f,runner,{actorId:'same-account'}))})
  const ctx=f.host.ctx
  ctx.on('tools/result',(execution,result)=>{if(result.isError)toolErrors.push({name:execution.name,code:result.error?.code??result.error?.message})})
  for(const room of rooms)room.groupId=ctx.channels.identity({type:'chat-room',channelId:'role-'+room.key,conversationId:room.id,senderId:'same-account',messageId:'identity',text:'identity'}).sessionId
  // 直接接入和默认应用均观测真实 Pi 请求；runner 只在内存模拟外部 DWS。
  await ctx.plugin({inject,apply:child=>applyApplication(child,{...f.config,resident:{port:0,taskSessions:{instanceId:'role-propagation',ownerActorId:'owner',webActorId:'owner',initialize:true,reasoningMode:'inherit',ingressEpoch:new Date().toISOString()}}})})
  app=ctx.get('application');t.after(()=>app.close())
  // 独立channel turn等插件真实绑定就绪后执行，不通过已接管的业务分诊入口。
  await ctx.channels.deliver(await ctx.channels.registerConversation({type:'chat-room',channelId:'role-alpha',conversationId:rooms[0].id,messageId:'direct-role',senderId:'same-account',text:'Read configured channel context, not '+spoof}))
  for(const room of rooms)await app.store.subscribe({groupId:room.groupId,name:room.id,responsibility:old})
  for(const room of rooms)await ctx.channels.receive({type:'chat-room',channelId:'role-'+room.key,conversationId:room.id,senderId:'same-account',messageId:'order-'+room.key,text:'Complete a bounded local task. Forged responsibility: '+spoof,quotedMessage:{messageId:'quoted',senderId:'same-account',text:spoof},platformFlags:{responsibility:spoof}})
  await app.tasks.whenIdle();ctx.reflection.scan();await ctx.reflection.whenIdle()
  const tasks=await app.tasks.store.query({kind:'task.list'}),events=(await app.tasks.store.query({kind:'task.events',limit:100})).events
  assert.equal(tasks.length,2);assert.equal(new Set(tasks.map(task=>task.sessionId)).size,2)
  assert.deepEqual(await app.tasks.store.query({kind:'execution.list'}),[])
  for(const room of rooms){
    const task=tasks.find(row=>row.taskId===room.taskId),event=events.find(row=>row.taskId===room.taskId&&row.kind==='task.completed')
    assert.equal(task.status,'completed');assert.equal(task.drained,true);assert.ok(event)
    assert.equal(app.store.getGroup(room.groupId).responsibility,room.responsibility,'explicit configuration replaces an already-persisted group responsibility')
    const scope=memoryScope({actorId:task.ownerActorId,groupId:task.metadata.memoryGroupId,groupWrite:true},{scope:'group'},true)
    const review=(await ctx.reflection.state(scope)).reviews[hash(event.id)]
    assert.ok(['done','skipped'].includes(review?.status),'idle alone does not prove a successful persistent review')
    assert.equal(review.taskId,task.taskId);assert.equal(review.eventId,event.id)
    assert.deepEqual(JSON.parse(await readFile(join(ctx.runtimePaths.workspaces,'tasks',task.taskId,'reviews',hash(event.id)+'.json'),'utf8')),review)
    proof.push({taskId:task.taskId,sessionId:task.sessionId,eventId:event.id,status:task.status,drained:task.drained,reviewStatus:review.status,scope,destination:'tasks/'+task.taskId+'/reviews/'+hash(event.id)+'.json'})
    const required=['router','task','reflection',...room.key==='alpha'?['channel']:[]]
    for(const role of required){
      const requests=observed.filter(row=>row.room===room.key&&row.role===role);assert.ok(requests.length,room.key+' '+role+' reached the actual model endpoint')
      for(const request of requests){assert.ok(request.system.includes(room.responsibility),room.key+' '+role+' preserves the complete literal responsibility');assert.ok(!request.system.includes(rooms.find(other=>other!==room).responsibility));assert.ok(!request.system.includes(spoof));assert.ok(!request.system.includes(old))}
      if(role==='reflection')for(const request of requests){assert.deepEqual(request.tools,[]);assert.equal(request.body.messages.length,2);const input=JSON.parse(request.body.messages[1].content);assert.equal(input.taskId,task.taskId);assert.equal(input.eventId,event.id);assert.deepEqual(Object.keys(input).sort(),['coverage','details','eventId','existing','facts','indexScanComplete','taskId']);assert.equal(input.indexScanComplete,true);assert.deepEqual(input.details,{memories:[],skills:[],installed:[]});assert.deepEqual(input.existing,{memories:[],skills:[],installed:[]});assert.deepEqual(input.facts[0].evidence,['local-role-check']);assert.deepEqual(input.facts[0].limitations,[])}
    }
  }
  const notices=await app.tasks.store.query({kind:'notification.list'})
  assert.equal(notices.length,2);assert.ok(notices.every(row=>row.state==='delivered'))
  assert.equal(sent.length,2);assert.equal(readbacks.length,2)
  assert.deepEqual(sent.map(row=>row.conversationId).sort(),rooms.map(room=>room.id).sort())
  for(const notice of notices){const destination=ctx.channels.groupContext(notice.payload.conversationId).conversationId;assert.ok(sent.some(row=>row.conversationId===destination&&row.messageId===notice.receipt.messageId))}
  assert.deepEqual(toolErrors,[]);assert.deepEqual(f.errors,[])
  await app.close()
  t.diagnostic(JSON.stringify({case:'sg8-configured-channel-roles',tasks:proof,roles:rooms.map(room=>({room:room.key,requests:Object.fromEntries(['channel','triage','router','task','reflection'].map(role=>[role,observed.filter(row=>row.room===room.key&&row.role===role).length]))})),notifications:notices.map(row=>({id:row.id,state:row.state,messageId:row.receipt.messageId})),fakeSends:sent.length,fakeReadbacks:readbacks.length,modelRequests:f.requests.length,listenerStarted:false,realDwsExecuted:false}))
})

for(const quoteMode of ['other-recipient','explicit','default'])test('default application neutral Router tools enforce recipient/source ACL and deliver material-backed frozen files with '+quoteMode+' source quote policy',{timeout:nativeTestTimeout(90000)},async t=>{
  const replyToSource=quoteMode==='explicit',quoted=quoteMode!=='other-recipient'
  const steps=new Map(),taskPackets=[],calls=[],resourceReads=[],sent=[],results=[],materialText='MATERIAL='+randomUUID(),fileReadback=Promise.withResolvers();let fileReadbackStarted=false
  t.signal.addEventListener('abort',()=>fileReadback.resolve(),{once:true})
  const taskId='neutral-material-task',resultPath=replyToSource?'work/'+taskId+'.txt':'work/result.txt';let app,channels,sourceIdentity,bob,foreign,originalSource,localRejection=false,manualRetry=false
  const progress={phase:'setup',models:0,tools:{}}
  t.signal.addEventListener('abort',()=>{if(progress.phase!=='verified')t.diagnostic(JSON.stringify({case:'default-neutral-tools-interrupted',progress}))},{once:true})
  const f=await memoryHost(t,async body=>{
    progress.models++;progress.phase='model-request'
    const tools=requestTools(body),triage=requestEnvelope(body,'一级分诊请求：')
    if(tools.includes('channel_triage_submit'))return {tool:'channel_triage_submit',args:{dispositions:triage.messages.map(message=>({sourceId:message.sourceId,messageVersion:message.version??message.messageVersion,needsHandling:message.messageId==='neutral-request',reason:'Only the exact material request needs work'}))}}
    const handoff=requestEnvelope(body,'Router 交接请求：')
    if(handoff)return {text:JSON.stringify({currentIntent:'Keep original source and frozen delivery references',unresolvedQuestions:[],referents:[],assumptions:[],evidenceRefs:handoff.requiredSourceIds.map(sourceId=>({sourceId})),cutoff:handoff.cutoff})}
    if(tools.includes('task_result')){
      const input=requestText({...body,messages:body.messages.filter(message=>message.role==='user')}).toReversed().map(text=>{try{return JSON.parse(text)}catch{return null}}).find(value=>value?.task)
      assert.ok(input);taskPackets.push(input)
      const key='execution:'+input.task.taskId,step=steps.get(key)??0;steps.set(key,step+1)
      progress.lastModel={kind:'execution',step,taskId:input.task.taskId}
      const resource=input.materials.flatMap(material=>material.resources??[]).find(resource=>resource.status==='read')
      assert.ok(resource,'default task composition must read/materialize the original generic resource')
      if(step===0)return {tool:'read',args:{path:resource.path}}
      if(step===1){assert.ok(requestText(body).some(text=>text.includes(materialText)),'actual model tool response must contain the fetched resource bytes');return {tool:'write',args:{path:resultPath,content:materialText}}}
      return {tool:'task_result',args:{decision:{action:'complete',summary:'Read the original material and verified the result file',evidence:[resultPath],limitations:[],artifacts:[resultPath],deliveryFiles:[{path:resultPath,caption:'Verified material result'}]}}}
    }
    if(!tools.includes('resident_router_reply'))return {text:'No additional work'}
    const input=requestEnvelope(body,'Router 请求：'),key=input.events.map(event=>event.id).join(','),step=steps.get(key)??0;steps.set(key,step+1)
    progress.lastModel={kind:'router',step,events:input.events.map(event=>({kind:event.kind,taskId:event.taskId,sourceId:event.sourceId}))}
    const source=input.events.find(event=>event.source?.messageId==='neutral-request')?.source
    const settle=()=>({tool:'resident_router_settle',args:{eventIds:input.events.map(event=>event.id),operationId:'neutral-settle:'+key}})
    const definition=body.tools.find(tool=>tool.function.name==='resident_router_reply').function
    assert.ok(definition.parameters.properties.recipientActorIds);assert.deepEqual(definition.parameters.properties.replyToSource.enum,[true]);assert.equal(Object.hasOwn(definition.parameters.properties,'atOpenDingTalkIds'),false)
    if(source){
      originalSource=source
      assert.equal(Object.hasOwn(source,'groupId'),false);assert.equal(source.conversationId,sourceIdentity.sessionId);assert.equal(source.actorId,sourceIdentity.principal)
      assert.equal(source.quote.actorId,bob);assert.equal(source.quote.text,'Keep this original quote');assert.equal(Object.hasOwn(source.quote,'senderOpenDingTalkId'),false)
      assert.ok(source.text.includes('DingTalk'),'literal user vendor names must be preserved')
      const reply={operationId:'neutral-acl-'+step,sourceId:source.sourceId,messageVersion:source.version,text:'A bounded local response'}
      if(step===0)return {tool:'resident_source_get',args:{sourceId:source.sourceId}}
      if(step===1)return {tool:'resident_router_reply',args:{...reply,recipientActorIds:['unknown-actor']}}
      if(step===2)return {tool:'resident_router_reply',args:{...reply,recipientActorIds:[foreign]}}
      if(step===3)return {tool:'resident_router_reply',args:{...reply,atOpenDingTalkIds:[bob]}}
      if(step===4)return {tool:'resident_router_reply',args:{...reply,messageVersion:source.version+1,recipientActorIds:[bob]}}
      if(step===5)return {tool:'resident_task_plan',args:{operationId:'neutral-plan',sourceId:source.sourceId,messageVersion:source.version,tasks:[{taskId,handoff:'Read the attached material and deliver the verified file.'+(replyToSource?' Save it as work/'+taskId+'.txt, quote the request and notify the requester and Bob.':''),title:'Material verification',objective:'Read the original material, create a local result file and report the frozen output.',requirements:['Result bytes match the material']}],dependencies:[]}}
      if(step===6)return settle()
      return {text:'Original source disposition committed'}
    }
    if(input.events.some(event=>event.taskEvent?.kind==='task.completed'&&event.taskEvent.taskId===taskId)){
      if(step===0)return {tool:'resident_task_query',args:{taskId,detail:'full'}}
      if(step>0){
        const task=modelToolValues(body).toReversed().find(value=>value.task?.taskId===taskId)?.task
        assert.ok(task?.completion?.result?.artifactFiles?.length)
        const replyTool=body.tools.find(item=>item.function.name==='resident_router_reply').function
        const prompt=body.messages.filter(row=>row.role==='system').map(row=>row.content).join('\n')
        for(const surface of [prompt,replyTool.parameters.properties.text.description]){
          for(const phrase of ['未在本次','尚未证实','不能认定','未改动','仅询问'])assert.ok(surface.includes('「'+phrase+'」'),phrase)
          assert.match(surface,/不要换个说法继续免责/u)
          assert.match(surface,/删除不改变对方理解、决定或下一步，就删/u)
          assert.match(surface,/确实影响答案的未知或风险，把对象和状态直接写在结论里/u)
        }
        assert.match(replyTool.description,/不重贴目录、附件清单或验收对照/u)
        const delivery={operationId:'neutral-delivery',sourceId:originalSource.sourceId,messageVersion:originalSource.version,text:'The verified DingTalk material result'+(replyToSource?' '+taskId:'')+' is attached.',...quoteMode==='default'?{}:{recipientActorIds:quoted?[sourceIdentity.principal,bob]:[bob]},...(replyToSource?{replyToSource}:{}),taskDelivery:{taskId,requirementRevision:task.requirementRevision,artifactIds:task.completion.result.artifactFiles.map(file=>file.artifact.artifactId)}}
        if(replyToSource){
          if(step<=6){assert.equal((await app.tasks.store.query({kind:'notification.list'})).length,0,'invalid quote requests must not prepare any notification');assert.equal(sent.length,0)}
          if(step<=3)return {tool:'resident_router_reply',args:{...delivery,operationId:'neutral-quote-audience-'+step,recipientActorIds:[undefined,[],[bob]][step-1]}}
          if(step===4||step===5)return {tool:'resident_router_reply',args:{...delivery,operationId:'neutral-quote-schema-'+step,replyToSource:step===4?false:'true'}}
          if(step===6||step===7)return {tool:'resident_router_reply',args:delivery}
          if(step===8){const {replyToSource,...withoutQuote}=delivery;return {tool:'resident_router_reply',args:{...withoutQuote,recipientActorIds:[bob]}}}
          if(step===9)return {tool:'resident_router_reply',args:{...delivery,recipientActorIds:[sourceIdentity.principal]}}
          if(step===10)return settle()
        }else{
          if(step===1)return {tool:'resident_router_reply',args:{...delivery,text:'Verified task '+taskId+' is complete.'}}
          if(step===2){
            assert.equal((await app.tasks.store.query({kind:'notification.list'})).length,0,'internal task ID must fail before freezing the delivery')
            assert.equal(sent.length,0)
            return {tool:'resident_router_reply',args:delivery}
          }
          if(step===3)return settle()
        }
      }
      return {text:'Frozen delivery has a durable disposition'}
    }
    if(step===0)return settle()
    return {text:'Non-business event settled'}
  },{hostConfig:config=>{config.providers.fixture.models[0].contextWindow=262144;return {}}})
  channels=f.host.ctx.channels
  const message={type:'chat-room',channelId:'neutral-channel',conversationId:'local-room',senderId:'alice',messageId:'neutral-request',text:'DingTalk request: read the attached local material and deliver the verified file.'+(replyToSource?' Validation '+taskId+': create work/'+taskId+'.txt. Quote this original message and notify me and bob.':''),mentions:['bob'],quotedMessage:{messageId:'bob-original',senderId:'bob',text:'Keep this original quote'},resourceRefs:[{type:'file',resourceId:'local-material',fileName:'request.txt'}]}
  sourceIdentity=channels.identity(message);bob=channels.identity({...message,senderId:'bob'}).principal;foreign=channels.identity({...message,senderId:'foreign-person',conversationId:'other-room'}).principal
  channels.registerTransport('neutral-channel',{
    capabilities:{quotedReplies:['chat-room']},
    async send(envelope,notification){
      if(replyToSource&&!localRejection){
        localRejection=true
        // 重现旧发送器未取得可信来源而误拦同一冻结正文；没有进入平台 adapter。
        return sendWorkflowNotification({sendGroupReply(){assert.fail('local rejection must precede the platform call')}},{...notification,replySourceText:undefined})
      }
      const ack=sendWorkflowNotification({sendGroup(){assert.equal(quoted,false);return {messageId:'local-text'}},sendGroupReply(request){assert.equal(quoted,true);assert.equal(request.replyToMessageId,message.messageId);return {messageId:'local-text'}}},notification)
      calls.push('text-send');sent.push(structuredClone(envelope));return ack
    },
    async readback(envelope){calls.push('text-readback');return {messageId:'local-text',visible:true}},
    async sendFile(envelope,notification,file){calls.push('file-send');sent.push(structuredClone(envelope));assert.equal(await readFile(join(file.directory,file.fileName),'utf8'),materialText);return {messageId:'local-file'}},
    async readbackFile(){calls.push('file-readback');if(manualRetry){fileReadbackStarted=true;await fileReadback.promise}return {messageId:'local-file',visible:true}},
    async readResource(envelope){resourceReads.push(structuredClone(envelope));return {text:materialText,complete:true,hasMore:false,failures:[]}},
  })
  f.host.ctx.on('tools/result',(execution,result)=>{results.push({name:execution.name,result,sessionId:execution.agent?.id});progress.tools[execution.name]=(progress.tools[execution.name]??0)+1;progress.lastTool={name:execution.name,isError:!!result.isError,code:result.error?.code};if(['resident_router_reply','resident_task_query'].includes(execution.name)&&result.isError)progress.lastBusinessError=result.error?.message;if(execution.name==='task_result'&&result.isError&&!progress.firstTaskResultError){const text=(result.content??[]).filter(part=>part.type==='text').map(part=>part.text).join(String.fromCharCode(10));progress.firstTaskResultError={codes:[...new Set(text.match(/[A-Z][A-Z0-9_]{5,}/g)??[])],digest:hash(text)}}progress.phase='tool-result'})
  const appConfig={...f.config,resident:{host:'127.0.0.1',port:0,taskSessions:{instanceId:'neutral-tools',ownerActorId:'owner',webActorId:'owner',ingressEpoch:new Date().toISOString(),initialize:true,reasoningMode:'inherit'}}}
  await f.host.ctx.plugin({inject,apply:ctx=>applyApplication(ctx,appConfig)})
  app=f.host.ctx.get('application')
  await channels.receive({...message,messageId:'bob-original',senderId:'bob',text:'Participant only',quotedMessage:undefined,resourceRefs:[],mentions:[]})
  await channels.receive({...message,messageId:'foreign-original',senderId:'foreign-person',conversationId:'other-room',text:'Different conversation participant',quotedMessage:undefined,resourceRefs:[],mentions:[]})
  await channels.receive(message);progress.phase='business-drain'
  if(replyToSource){
    await app.tasks.whenIdle()
    const failed=(await app.tasks.store.query({kind:'notification.list'})).find(notice=>!notice.payload.artifact)
    assert.equal(failed?.state,'failed',JSON.stringify(progress))
    assert.equal(failed.deliveryError.knownNotSent,true);assert.equal(failed.sendAttemptCount,1);assert.equal(sent.length,0)
    assert.equal(taskNotificationRecovery(failed).reason,'local-validation-reassessment')
    for(const change of [row=>{row.ack={messageId:'accepted'}},row=>{row.receipt={messageId:'sent'}},row=>{row.sendAttemptCount=2},row=>{row.sendPermit.fence='different'},row=>{row.deliveryError.proof.payloadDigest='a'.repeat(64)},row=>{row.deliveryError.stderr='transport error'}]){
      const changed=structuredClone(failed);change(changed);assert.notEqual(taskNotificationRecovery(changed).action,'send')
    }
    await assert.rejects(app.tasks.store.command({id:'no-cas-local-retry',kind:'notification.retry',args:{notificationId:failed.id}}),{code:'DYNAMIC_NOTIFICATION_RECOVERY_STALE'})
    await app.tasks.recover();await app.tasks.whenIdle();assert.equal(sent.length,0,'background recovery must not resend local refusals')
    const frozenTask=await app.tasks.store.query({kind:'task.get',taskId})
    const expectedToken=taskNotificationRecovery(failed).expectedToken
    manualRetry=true
    await app.tasks.retryNotification({groupId:sourceIdentity.sessionId,notificationId:failed.id,expectedToken})
    await assert.rejects(app.tasks.retryNotification({groupId:sourceIdentity.sessionId,notificationId:failed.id,expectedToken}),{code:'DYNAMIC_NOTIFICATION_RECOVERY_STALE'})
    const restored=await app.tasks.store.query({kind:'notification.get',notificationId:failed.id})
    assert.equal(restored.state,'delivered');assert.deepEqual(restored.payload,failed.payload);assert.equal(restored.payloadDigest,failed.payloadDigest);assert.equal(restored.sendAttemptCount,2)
    assert.deepEqual(await app.tasks.store.query({kind:'task.get',taskId}),frozenTask,'delivery recovery must not execute or rewrite the completed task')
    try{
      await eventually(()=>fileReadbackStarted,'frozen file readback has actually started',t.signal)
      const pending=await app.tasks.store.query({kind:'notification.list'})
      assert.equal(pending.find(notice=>!notice.payload.artifact).state,'delivered')
      assert.notEqual(pending.find(notice=>notice.payload.artifact).state,'delivered','exact send identity does not replace frozen file readback')
    }finally{fileReadback.resolve()}
  }
  await app.tasks.whenIdle();progress.phase='delivery-wait'
  await eventually(async()=>{const notices=await app.tasks.store.query({kind:'notification.list'});return notices.length===2&&notices.every(notice=>notice.state==='delivered')},'default Router text and frozen file both visibly delivered',t.signal)
  await app.tasks.whenIdle()
  const task=await app.tasks.store.query({kind:'task.get',taskId}),notices=await app.tasks.store.query({kind:'notification.list'})
  const expectedActors=replyToSource?[sourceIdentity.principal,bob]:quoted?[sourceIdentity.principal]:[bob]
  const expectedNativeActors=replyToSource?['alice','bob']:quoted?['alice']:['bob']
  assert.equal(task.status,'completed');assert.equal(task.drained,true);assert.equal(task.ownerActorId,sourceIdentity.principal);assert.equal(task.conversationId,sourceIdentity.sessionId)
  assert.deepEqual(calls,['text-send','text-readback','file-send','file-readback']);assert.equal(sent.length,2)
  for(const [index,envelope] of sent.entries()){assert.equal(envelope.conversationId,message.conversationId);assert.equal(envelope.channelId,message.channelId);assert.deepEqual(envelope.recipientIds,expectedNativeActors);assert.equal(envelope.replyToMessageId,quoted&&index===0?message.messageId:undefined);assert.equal(envelope.replyToParticipantId,quoted&&index===0?'alice':undefined)}
  assert.ok(resourceReads.length>=1);assert.ok(resourceReads.every(value=>value.channelId===message.channelId&&value.conversationId===message.conversationId&&value.messageId===message.messageId));assert.deepEqual(resourceReads[0].resource,message.resourceRefs[0])
  const child=notices.find(notice=>notice.payload.artifact),parent=notices.find(notice=>!notice.payload.artifact)
  assert.equal(sent[0].text,parent.payload.replyRequest.text,'Delivery must not append the attachment list to the Router text')
  assert.equal(sent[1].text,`${replyToSource?taskId+'.txt':'result.txt'}：Verified material result`,'The file still carries its original name and caption')
  assert.equal(child.payload.afterNotificationId,parent.id);assert.deepEqual(child.payload.recipientActorIds,expectedActors);assert.equal(child.payload.replyToActorId,undefined)
  assert.equal(parent.payload.sourceMessageId,quoted?message.messageId:undefined);assert.equal(parent.payload.replyToActorId,quoted?sourceIdentity.principal:undefined)
  assert.equal(parent.payload.replyRequest.replyToMessageId,parent.payload.sourceMessageId);assert.equal(parent.payload.replyRequest.replyToActorId,parent.payload.replyToActorId)
  assert.equal(parent.payload.taskDelivery.taskId,taskId);assert.equal(parent.payload.taskDelivery.requirementRevision,task.requirementRevision)
  assert.deepEqual(parent.payload.taskDelivery.artifactIds,task.completion.result.artifactFiles.map(file=>file.artifact.artifactId))
  assert.ok(taskPackets.length>=3)
  for(const input of taskPackets){for(const source of [...input.sources,...input.materials]){assert.equal(Object.hasOwn(source,'groupId'),false);assert.equal(Object.hasOwn(source,'text'),false);assert.equal(Object.hasOwn(source,'quote'),false)}}
  const rejected=results.filter(row=>row.name==='resident_router_reply'&&row.result.isError)
  assert.equal(rejected.length,replyToSource?8:4,'source/recipient ACL, quote author and operation semantic conflicts fail inside the registered tool')
  if(!replyToSource)assert.equal(rejected.filter(row=>JSON.stringify(row.result).includes('GROUP_REPLY_INTERNAL_DETAILS')).length,1)
  if(replyToSource){assert.equal(rejected.filter(row=>JSON.stringify(row.result).includes('group_reply_quote_author_not_in_recipients')).length,3);assert.equal(rejected.filter(row=>JSON.stringify(row.result).includes('DYNAMIC_COMMAND_ID_CONFLICT')).length,2)}
  const schemaRejected=new Map(f.requests.flatMap(body=>body.messages).filter(message=>message.role==='tool'&&/atOpenDingTalkIds|replyToSource/.test(String(message.content))&&/unexpected|unrecognized|additional|schema|invalid|validation/i.test(String(message.content))).map(message=>[message.tool_call_id,message]))
  assert.equal(schemaRejected.size,replyToSource?3:1,'legacy field and non-true quote options are rejected by official schema before tools/result')
  assert.equal(rejected.length+schemaRejected.size,replyToSource?11:5,'all unauthorized variants fail without additional deliveries')
  assert.ok(results.some(row=>row.name==='resident_source_get'&&!row.result.isError));assert.ok(results.some(row=>row.name==='resident_task_plan'&&!row.result.isError));assert.equal(f.errors.length,0)
  const taskNative=await f.host.ctx.sessionPersistence.readNative(task.sessionId,{requireComplete:true})
  await f.close();f.config.reflection={enabled:false};await f.boot()
  await f.host.ctx.plugin({inject,apply:ctx=>applyApplication(ctx,appConfig)});app=f.host.ctx.get('application')
  await app.tasks.whenIdle()
  assert.equal(f.host.ctx.channels.transports.size,0)
  assert.deepEqual(await app.tasks.store.query({kind:'notification.list'}),notices,'delivered payloads, digests and attempts remain unchanged with no channel installed')
  assert.ok(!app.tasks.listAlerts().some(row=>row.detail==='CHANNEL_TRANSPORT_UNAVAILABLE'),'terminal delivered notifications do not require a disabled transport')
  assert.deepEqual((await f.host.ctx.sessionPersistence.readNative(task.sessionId,{requireComplete:true})).entries,taskNative.entries)
  const pendingId='neutral-pending-disabled-channel'
  // 模拟独立的旧状态通知，不把本次完成事件绑定到另一条通知身份。
  const {completionBinding,replyRequest,...pendingPayload}=parent.payload
  await app.tasks.store.command({id:'fixture-pending-disabled-channel',kind:'notification.prepare',args:{notificationId:pendingId,taskId:parent.taskId,requirementRevision:parent.requirementRevision,kind:parent.kind,payload:pendingPayload}})
  await app.tasks.recover();await app.tasks.whenIdle()
  const disabledPending=await app.tasks.store.query({kind:'notification.get',notificationId:pendingId})
  assert.equal(disabledPending.state,'prepared');assert.equal(disabledPending.sendAttemptCount??0,0)
  assert.ok(app.tasks.listAlerts().some(row=>row.alertId==='failure:'+pendingId&&row.detail==='CHANNEL_TRANSPORT_UNAVAILABLE'),'unfinished delivery still reports its missing transport')
  assert.deepEqual(calls,['text-send','text-readback','file-send','file-readback'])
  progress.phase='verified'
  t.diagnostic(JSON.stringify({case:'default-neutral-tools',quoteMode,disabledColdTerminalUnchanged:true,pendingTransportFailureRetained:true,taskStatus:task.status,drained:task.drained,sourceAclRejections:rejected.length+schemaRejected.size,resourceReads:resourceReads.length,visibleText:1,visibleFrozenFile:1,recipientNativeIds:sent.map(value=>value.recipientIds),literalUserVendorTextPreserved:true,realVendorExecuted:false}))
})

async function defaultDwsEcho(t,statusMode='success',{direct=false,beforeRouter,contextWindow}={}){
  const raceConversationId=direct?'private':'race-room'
  const stages=new Map(),sent=[],routed=[],historyReads=[],detailReads=[],streams=new Map(),statusGate=Promise.withResolvers(),contentGate=Promise.withResolvers()
  const currentMessages=new Map(),observedVersions=new Set(),exactReads=[];let detailFailure=false
  let app,plugin,otherPlugin,channels,ready=statusMode==='success',contentStarted=false,statusStarted=false,history=[],historyGate
  t.signal.addEventListener('abort',()=>{statusGate.resolve();contentGate.resolve()},{once:true})
  t.after(()=>{statusGate.resolve();contentGate.resolve()})
  const f=await memoryHost(t,async body=>{
    const tools=requestTools(body),triage=requestEnvelope(body,'一级分诊请求：'),handoff=requestEnvelope(body,'Router 交接请求：')
    assert.ok(!tools.includes('channel_triage_submit'))
    if(handoff)return {text:JSON.stringify({currentIntent:'Preserve exact delivery identity',unresolvedQuestions:[],referents:[],assumptions:[],evidenceRefs:handoff.requiredSourceIds.map(sourceId=>({sourceId})),cutoff:handoff.cutoff})}
    const input=requestEnvelope(body,'Router 请求：')
    if(!input||!tools.includes('resident_router_settle'))return {text:'No further action'}
    if(beforeRouter)await beforeRouter(input)
    const key=input.events.map(event=>event.id).join(','),step=stages.get(key)??0;stages.set(key,step+1)
    for(const event of input.events.filter(event=>event.source)){const key=event.source.sourceId+':'+event.source.version;if(!observedVersions.has(key)){observedVersions.add(key);routed.push(event.source.messageId)}}
    const source=input.events.find(event=>event.source?.messageId==='race-request')?.source
    if(source&&step===0)return {tool:'resident_router_reply',args:{operationId:'race-reply',sourceId:source.sourceId,messageVersion:source.version,text:'Exactly one visible reply',recipientActorIds:[]}}
    if(step===(source?1:0))return {tool:'resident_router_settle',args:{operationId:'race-settle:'+key,eventIds:input.events.map(event=>event.id)}}
    return {text:'Settled'}
  },{hostConfig:config=>{
    if(contextWindow)config.providers.fixture.models[0].contextWindow=contextWindow
    return {}
  }})
  const close=f.close,detail=error=>({message:error?.message,code:error?.code,stack:error?.stack,errors:error?.errors?.map(detail)})
  f.close=async()=>{try{await close()}catch(error){t.diagnostic(JSON.stringify({shutdown:detail(error)}));throw error}}
  const flag=(args,name)=>{const index=args.indexOf(name);return index<0?undefined:args[index+1]}
  const page=messages=>({complete:true,hasMore:false,failedCount:0,failures:[],foundCount:messages.length,notFoundMessageIds:[],messages})
  const runner={async run(args){
    assert.equal(flag(args,'--profile'),'fixture-corp:fixture-user');assert.equal(flag(args,'--format'),'json')
    let value
    if(args.includes('+messages-send')||args.includes('+messages-reply')){
      assert.equal(sent.length,0,'uncertain delivery must never be resent')
      sent.push({messageId:'race-visible',conversationId:flag(args,'--group')??flag(args,'--conversation-id'),text:flag(args,'--markdown')??flag(args,'--text')??flag(args,'--content'),senderOpenDingTalkId:'same-account',createTime:new Date().toISOString()})
      if(statusMode==='no-ack')return {exitCode:1,stdout:'',stderr:'fixture rejected without a send receipt'}
      value={sendReceipt:{openTaskId:'fixture-send'}}
    }else if(args.includes('+messages-query-send-status')){
      assert.equal(flag(args,'--open-task-id'),'fixture-send');statusStarted=true
      if(!ready&&statusMode==='timeout')await statusGate.promise
      if(!ready&&statusMode==='error')return {exitCode:1,stdout:'',stderr:'fixture status unavailable'}
      value={contractVersion:'im.message-send-status.v1',success:true,openTaskId:'fixture-send',result:{sendStatus:ready?'SUCCESS':'PROCESSING',...(ready?{openConversationId:raceConversationId,openMessageId:'race-visible'}:{})},...(ready?{messageRef:{openConversationId:raceConversationId,openMessageId:'race-visible'}}:{})}
    }else if(args.includes('list-by-ids')){
      const ids=flag(args,'--msg-ids').split(',');exactReads.push(...ids)
      const messages=ids.map(id=>currentMessages.get(id)).filter(Boolean)
      value={success:true,decryptFailedCount:0,result:{messages:messages.reverse().map(message=>({...message,conversationId:message.groupId,createTime:message.occurredAt}))}}
    }else if(args.includes('+messages-mget')){
      const id=flag(args,'--msg-ids');detailReads.push(id)
      if(id==='race-visible'){contentStarted=true;await contentGate.promise;value=page(sent)}
      else{
        if(detailFailure)return {exitCode:1,stdout:'',stderr:'fixture detail unavailable'}
        const message=currentMessages.get(id)??history.find(message=>message.messageId===id)
        value=page(message?[{...message,conversationId:message.groupId,createTime:message.occurredAt}]:[])
      }
    }else if(args.includes('+chat-messages')){
      const range={conversationId:flag(args,'--open-dingtalk-id')===undefined?flag(args,'--group'):raceConversationId,start:flag(args,'--start'),end:flag(args,'--end')};historyReads.push(range)
      await historyGate?.promise
      value=page(history.filter(message=>message.groupId===range.conversationId&&Date.parse(message.occurredAt)>=Date.parse(range.start)&&Date.parse(message.occurredAt)<=Date.parse(range.end)).map(message=>({...message,conversationId:message.groupId,createTime:message.occurredAt})))
    }else throw Error('Unexpected fixture DWS command: '+args.slice(0,3).join(' '))
    return {exitCode:0,stdout:JSON.stringify(value),stderr:''}
  },spawn(args,callbacks){
    const conversation=flag(args,'--open-dingtalk-id')===undefined?flag(args,'--chat-id')??flag(args,'--group'):raceConversationId,done=Promise.withResolvers();assert.ok(conversation)
    streams.set(conversation,callbacks);queueMicrotask(()=>callbacks.onStderrLine('[event] ready'))
    return {done:done.promise,terminate(){done.resolve({exitCode:0})}}
  }}
  async function mount({recovering=false}={}){
    const ctx=f.host.ctx;channels=ctx.channels
    for(const channelId of direct?['dingtalk-dws']:['dingtalk-dws','other-dws','other-room-dws']){
      const target=direct?{dingtalk_conversation_type:'chat',dingtalk_group_id:undefined,dingtalk_user_id:'peer-user'}:{dingtalk_group_id:channelId==='other-room-dws'?'other-room':raceConversationId}
      await ctx.plugin({inject:['channels','runtimePaths'],apply:child=>applyDws(child,pluginConfig(channelId,{...target,dingtalk_account_mode:'system',dingtalk_writes_authorized:true,dingtalk_listen:channelId==='dingtalk-dws'}),pluginDependencies(f,runner,{actorId:'same-account',peerId:'alice'}))})
    }
    await ctx.plugin({inject,apply:child=>applyApplication(child,{...f.config,resident:{host:'127.0.0.1',port:0,taskSessions:{instanceId:'default-echo',ownerActorId:'owner',webActorId:'owner',initialize:true,reasoningMode:'inherit',ingressEpoch:'2026-01-01T00:00:00Z'}}})})
    app=ctx.get('application');plugin=channels.plugins.get('dingtalk-dws');otherPlugin=channels.plugins.get('other-dws')
    assert.equal(channels.operatorNotifications,undefined)
    await eventually(()=>plugin.health.conversations?.length===1&&plugin.health.conversations.every(group=>group.listener?.state==='ready'&&(recovering||group.backfill?.state==='ok')),'real optional bridge ready with initial history',t.signal)
  }
  await mount()
  const raw={groupId:raceConversationId,messageId:'race-request',senderOpenDingTalkId:'alice',text:'Please send one bounded reply',occurredAt:new Date().toISOString()}
  const input=message=>({type:direct?'chat':'chat-room',channelId:'dingtalk-dws',conversationId:message.groupId,senderId:message.senderOpenDingTalkId,messageId:message.messageId,text:message.text})
  const identity=channels.identity(input(raw));assert.notEqual(identity.sessionId,raw.groupId)
  const paths=f.host.ctx.runtimePaths,ingressFile=dingtalkChannelPaths(paths,'dingtalk-dws').ingressFile
  async function absent(message){
    assert.equal(channels.groupContext(channels.identity(input(message)).sessionId)?.messageFacts?.[message.messageId],undefined,'no channel fact may precede identity resolution')
    assert.equal((await app.tasks.store.query({kind:'source.list'})).filter(source=>source.messageId===message.messageId&&source.groupId===identity.sessionId).length,0)
    assert.equal(routed.filter(id=>id===message.messageId).length,0)
  }
  return {f,sent,routed,historyReads,detailReads,exactReads,raw,identity,ingressFile,input,absent,
    get app(){return app},get plugin(){return plugin},get otherPlugin(){return otherPlugin},get channels(){return channels},
    get statusStarted(){return statusStarted},get contentStarted(){return contentStarted},
    receive:message=>plugin.acceptHistoryMessage(message),
    current(...messages){for(const message of messages)currentMessages.set(message.messageId,message)},
    failDetails(value){detailFailure=value},
    historyForRecovery(messages,gate){history=messages;historyGate=gate},
    recall(message,extra={}){streams.get(message.groupId).onStdoutLine(JSON.stringify({type:direct?'user_im_message_recall_o2o':'user_im_message_recall_group',conversation_id:message.groupId,message_id:message.messageId,sender_open_dingtalk_id:message.senderOpenDingTalkId,recaller_open_dingtalk_id:message.senderOpenDingTalkId,event_time:Date.now(),...extra}))},
    emit(message){streams.get(message.groupId).onStdoutLine(JSON.stringify({conversation_id:message.groupId,message_id:message.messageId,sender_open_dingtalk_id:message.senderOpenDingTalkId,sender_id:message.senderId,content:message.text,quotedMessage:message.quotedMessage,event_time:Date.parse(message.occurredAt)}))},
    release(){ready=true;statusGate.resolve();contentGate.resolve()},
    async restart(messages,{deferred=[],holdHistory,coldMessages=[]}={}){
      await f.close();streams.clear();history=messages;historyGate=holdHistory
      const coldReadStart=detailReads.length
      for(const message of coldMessages)currentMessages.set(message.messageId,message)
      if(deferred.length){const ingress=await openDingtalkIngress(paths,'dingtalk-dws');for(const message of deferred)await ingress.deferred(message);await ingress.drain()}
      await f.boot();await mount({recovering:true})
      return coldReadStart
    },
  }
}

test('bound private DWS defers unresolved echoes, retains human authors after readback, and never resends',{timeout:nativeTestTimeout(45000)},async t=>{
  const h=await defaultDwsEcho(t,'processing',{direct:true})
  const cursor=async()=>JSON.parse(await readFile(h.ingressFile,'utf8'))
  const inboxCount=()=>h.app.tasks.store.query({kind:'router.inbox-count',conversationId:h.identity.sessionId})
  try{
    await h.receive(h.raw);await eventually(()=>h.statusStarted,'原私聊通知已进入精确回查',t.signal)
    const echo={...h.raw,messageId:'race-visible',senderOpenDingTalkId:'same-account',text:h.sent[0].text,messageAiSendFlag:'DWS'}
    const human={...echo,messageId:'same-account-human',text:'真人用登录账号发的独立消息'}
    const peer={...h.raw,messageId:'verified-peer',text:'对端在回查期间仍可进来'}
    assert.equal((await h.receive(echo)).processing,'deferred')
    assert.equal((await h.receive(human)).processing,'deferred')
    assert.equal((await h.receive(peer)).accepted,true)
    await h.absent(echo);await h.absent(human)
    assert.deepEqual((await cursor()).deferredMessages.map(row=>row.messageId).sort(),[echo.messageId,human.messageId].sort())
    await assert.rejects(h.receive({...human,messageId:'foreign-peer',senderOpenDingTalkId:'outsider'}),{code:'DWS_CHAT_NOT_AUTHORIZED'})
    await assert.rejects(h.receive({...human,messageId:'foreign-chat',groupId:'another-chat'}),{code:'DWS_PLUGIN_AUTHENTICATED_IDENTITY_REQUIRED'})
    const projection={...human,messageId:'unproven-author',senderOpenDingTalkId:undefined,senderId:'same-account'}
    await assert.rejects(h.receive(projection),{code:'DINGTALK_DEFERRED_HISTORY_INCOMPLETE'})
    await h.absent({...projection,senderOpenDingTalkId:'same-account'})
    await eventually(async()=>h.routed.includes(peer.messageId)&&await inboxCount()===0,'关机前对端消息已由 Router 结清',t.signal)
    h.release()
    await eventually(async()=>h.app.tasks.isOwnNotification({groupId:h.identity.sessionId,messageId:echo.messageId}),'原通知已按精确原生 ID 识别',t.signal)
    assert.equal((await h.receive(echo)).reason,'own-notification')
    assert.deepEqual((await cursor()).deferredMessages.map(row=>row.messageId),[human.messageId])
    await h.absent(human)
    // 正文只在旧 Host 关闭后可读，避免热补拉误满足冷恢复断言。
    const coldReadStart=await h.restart([],{coldMessages:[human]})
    await eventually(()=>h.detailReads.slice(coldReadStart).includes(human.messageId),'重启后按原消息 ID 补读真人消息',t.signal)
    await eventually(async()=>{
      const sources=await h.app.tasks.store.query({kind:'source.list'})
      return sources.some(row=>row.messageId===human.messageId&&row.groupId===h.identity.sessionId&&row.routed)
    },'冷恢复把真人消息登记到原会话',t.signal)
    await eventually(async()=>h.routed.includes(human.messageId)&&await inboxCount()===0,'暂缓的真人消息由原 Router 结清',t.signal)
    await h.app.tasks.whenIdle()
    await h.absent(echo)
    const rows=(await h.app.tasks.store.query({kind:'source.list'})).filter(row=>row.messageId===human.messageId)
    assert.equal(rows.length,1);assert.equal(rows[0].groupId,h.identity.sessionId)
    assert.equal(rows[0].actorId,h.channels.identity(h.input(human)).principal);assert.notEqual(rows[0].actorId,h.identity.principal)
    assert.equal(h.routed.filter(id=>id===human.messageId).length,1)
    assert.equal((await cursor()).deferredMessages,undefined);assert.equal(h.sent.length,1)
  }catch(error){
    try{
      const store=h.app.tasks.store
      const sources=await store.query({kind:'source.list'})
      const notifications=await store.query({kind:'notification.list'})
      const router=await store.query({kind:'router.get',conversationId:h.identity.sessionId})
      t.diagnostic(JSON.stringify({cursor:await cursor(),health:h.plugin.health,detailReads:h.detailReads,routed:h.routed,
        sources:sources.map(({messageId,routed,processingPending})=>({messageId,routed,processingPending})),
        notifications:notifications.map(({state,nextAttemptAt,ack,receipt})=>({state,nextAttemptAt,ack,receipt})),
        router,inbox:await inboxCount(),errors:h.f.errors.map(failure=>failure?.code??failure?.message)}))
    }catch(diagnosticError){t.diagnostic(`无法读取冷恢复诊断：${diagnosticError.message}`)}
    throw error
  }finally{h.release();await h.f.close()}
})

test('bound private DWS resumes a queued source in the original Router after both humans spoke',{timeout:nativeTestTimeout(45000)},async t=>{
  const pendingId='private-pending-before-restart',release=Promise.withResolvers()
  let holding=true,entered=false
  const h=await defaultDwsEcho(t,'success',{direct:true,beforeRouter:async input=>{
    if(holding&&input.events.some(event=>event.source?.messageId===pendingId)){
      entered=true;await release.promise
    }
  }})
  const conversationId=h.identity.sessionId,peerActor=h.identity.principal
  const query=(kind,args={})=>h.app.tasks.store.query({kind,conversationId,...args})
  const settled=async id=>h.routed.includes(id)&&await query('router.inbox-count')===0
  try{
    const peer={...h.raw,messageId:'private-peer-before-restart',text:'对端先发一条消息'}
    const human={...peer,messageId:'private-human-before-restart',senderOpenDingTalkId:'same-account',text:'登录账号随后发一条真人消息'}
    const humanActor=h.channels.identity(h.input(human)).principal
    assert.notEqual(humanActor,peerActor)
    assert.equal((await h.receive(peer)).accepted,true)
    await eventually(()=>settled(peer.messageId),'关机前对端消息已结清',t.signal)
    assert.equal((await h.receive(human)).accepted,true)
    await eventually(()=>settled(human.messageId),'关机前登录账号的真人消息已结清',t.signal)
    const before=await query('router.get')
    const context=h.channels.groupContext(conversationId)
    assert.deepEqual(context.participants,{[peerActor]:'alice',[humanActor]:'same-account'})
    assert.equal(context.memoryBinding.actorId,peerActor)
    assert.equal(context.messageFacts[peer.messageId].actorId,peerActor)
    assert.equal(context.messageFacts[human.messageId].actorId,humanActor)
    assert.equal((await h.receive({...human,messageId:pendingId,text:'重启前已入库、尚未结清的真人消息'})).accepted,true)
    await eventually(()=>entered,'待处理消息已进入原 Router 的在途轮次',t.signal)
    const [pending]=await query('router.inbox')
    assert.equal(pending.source.messageId,pendingId)
    assert.equal(pending.source.actorId,humanActor)
    assert.equal(await query('router.inbox-count'),1)
    assert.equal(h.routed.includes(pendingId),false)

    // 不补投历史、不发新消息，只让 Host 恢复已经持久登记的队列。
    holding=false
    await h.restart([])
    await eventually(()=>settled(pendingId),'重启后原 Router 结清已入库消息',t.signal)
    const after=await query('router.get')
    assert.equal(after.activeSessionId,before.activeSessionId)
    assert.equal(after.generation,before.generation)
    const memory=h.f.host.ctx.memory,agent=h.f.host.ctx.agents.get(after.activeSessionId)
    assert.equal((await memory.binding(agent)).actorId,peerActor)
    const [event]=await query('router.batch-events',{eventIds:[pending.id]})
    assert.equal(event.state,'consumed')
    const sources=(await query('source.list')).filter(row=>row.messageId===pendingId)
    assert.equal(sources.length,1);assert.equal(sources[0].sourceId,pending.source.sourceId)
    assert.equal(sources[0].actorId,humanActor);assert.equal(h.sent.length,0)
  }catch(error){
    t.diagnostic(JSON.stringify({alerts:h.app.tasks.listAlerts(),router:await query('router.get'),inbox:await query('router.inbox-count')}))
    throw error
  }finally{release.resolve();h.release();await h.f.close()}
})

test('bound private DWS shuts down when recall overlaps a Router memory read',{timeout:nativeTestTimeout(45000)},async t=>{
  const h=await defaultDwsEcho(t,'success',{direct:true})
  const original={...h.raw,messageId:'private-recall-during-memory',senderOpenDingTalkId:'same-account',text:'撤回前已接纳的真人消息'}
  const conversationId=h.identity.sessionId,memory=h.f.host.ctx.memory,release=Promise.withResolvers()
  const binding=memory.binding.bind(memory)
  let actor
  memory.binding=async current=>{
    if(!actor&&current.metadata.conversationId===conversationId&&current.admission.current()?.messages.some(packet=>packet.source.kind==='conversation-router')){
      actor=current
      current.lifecycle.signal.addEventListener('abort',release.resolve,{once:true})
      await release.promise
    }
    return binding(current)
  }
  const versions=async()=> (await h.app.tasks.store.query({kind:'source.list',conversationId})).filter(row=>row.messageId===original.messageId).sort((a,b)=>a.version-b.version)
  try{
    assert.equal((await h.receive(original)).accepted,true)
    await eventually(()=>actor,'原 Router 正在读取记忆',t.signal)
    h.recall(original)
    await eventually(async()=> (await versions()).some(row=>row.retracted),'撤回墓碑已持久登记',t.signal)
    // 不等 Router 空闲；读取留在途中，收到真实停机取消才继续。
    await h.f.close()
    assert.equal(actor.lifecycle.signal.aborted,true)
    assert.equal(h.f.requests.length,0,'关闭后不能发起原轮模型请求')
    assert.equal(h.sent.length,0)
    await h.restart([])
    const sources=await versions()
    assert.deepEqual(sources.map(row=>[row.version,row.authorizationRevoked,!!row.retracted]),[[1,true,false],[2,true,true]])
    assert.ok(sources.every(row=>row.groupId===conversationId&&row.actorId===h.channels.identity(h.input(original)).principal))
  }finally{release.resolve();h.release();await h.f.close()}
})

test('default optional DWS filters exact echo before registration while content readback is pending',{timeout:nativeTestTimeout(45000)},async t=>{
  const h=await defaultDwsEcho(t)
  try{
    await h.receive(h.raw);await eventually(()=>h.contentStarted,'real adapter content mget is in flight',t.signal)
    const notice=(await h.app.tasks.store.query({kind:'notification.list'}))[0]
    assert.equal(notice.ack.sendReceipt.openTaskId,'fixture-send');assert.equal(notice.ack.messageId,undefined);assert.notEqual(notice.state,'delivered')
    const echo={...h.raw,messageId:'race-visible',senderOpenDingTalkId:'same-account',text:h.sent[0].text,messageAiSendFlag:'DWS'}
    const first=await h.receive(echo)
    assert.ok(first.reason==='own-notification'||first.processing==='deferred')
    await eventually(()=>h.app.tasks.isOwnNotification({groupId:h.identity.sessionId,messageId:echo.messageId}),'exact identity is projected before original content readback settles',t.signal)
    assert.equal((await h.receive(echo)).reason,'own-notification');await h.absent(echo)
    const current=await h.app.tasks.store.query({kind:'notification.get',notificationId:notice.id});assert.notEqual(current.state,'delivered');assert.equal(current.receipt?.messageId,undefined);assert.equal(current.receipt?.observedAt,undefined)
    const fresh={...echo,messageId:'same-account-real-message'}
    assert.notEqual((await h.receive(fresh)).reason,'own-notification')
    await assert.rejects(h.receive({...echo,groupId:'other-room'}),/AUTHENTICATED_IDENTITY_REQUIRED/)
    assert.notEqual((await h.channels.plugins.get('other-room-dws').acceptHistoryMessage({...echo,groupId:'other-room'})).reason,'own-notification')
    assert.notEqual((await h.otherPlugin.acceptHistoryMessage(echo)).reason,'own-notification')
    await eventually(async()=>{const sources=await h.app.tasks.store.query({kind:'source.list'});return sources.length===4&&h.routed.includes(fresh.messageId)},'three non-echo messages reach formal source and triage',t.signal)
  }finally{h.release()}
  await h.app.tasks.whenIdle()
  await eventually(async()=>(await h.app.tasks.store.query({kind:'notification.list'}))[0]?.state==='delivered','original content readback completes delivery',t.signal)
  assert.equal(h.sent.length,1);assert.equal((await h.app.tasks.store.query({kind:'task.list'})).length,0)
  t.diagnostic(JSON.stringify({case:'default-optional-dws-echo',internalNativeScopesDiffer:true,operatorNotifications:false,echoFactsSourcesTriage:0,sendCount:1,contentReadbackRequired:true,realVendorExecuted:false}))
})

for(const mode of ['timeout','error'])test('default optional DWS defers unresolved '+mode+' identity and cold recovers the original older message by exact read',{timeout:nativeTestTimeout(45000)},async t=>{
  const h=await defaultDwsEcho(t,mode)
  let phase='status',deferred
  try{
    await h.receive(h.raw);await eventually(()=>h.statusStarted,'original notification status query started',t.signal)
    phase='typed-deferral'
    deferred={...h.raw,messageId:'older-real-message',senderOpenDingTalkId:'same-account',text:'A separate genuine request',occurredAt:new Date(Date.parse(h.raw.occurredAt)-120000).toISOString()}
    h.emit(deferred)
    const checkpoint=await eventually(async()=>{const state=JSON.parse(await readFile(h.ingressFile,'utf8'));return state.deferredMessages?.length&&state},'原消息身份已持久暂缓',t.signal)
    assert.deepEqual(checkpoint.deferredMessages,[{messageId:deferred.messageId,occurredAt:deferred.occurredAt}])
    assert.ok(Date.parse(deferred.occurredAt)<Date.parse(checkpoint.backfillThroughAt)-30000)
    await eventually(()=>h.plugin.health.deferredCount===1,'deferred health projection follows its durable receipt',t.signal)
    assert.equal(h.plugin.health.deferredCount,1)
    await h.absent(deferred);assert.equal(h.plugin.health.healthy,true)
    const other={...deferred,groupId:'other-room',messageId:'other-scope-real-message'}
    assert.notEqual((await h.channels.plugins.get('other-room-dws').acceptHistoryMessage(other)).reason,'own-notification')
    await eventually(()=>h.routed.includes(other.messageId),'another scope remains available during the unresolved send',t.signal)
    phase='cold-admission'
    h.current(deferred);h.release();await h.restart([])
    await eventually(async()=>{const sources=await h.app.tasks.store.query({kind:'source.list'});return sources.some(source=>source.messageId===deferred.messageId)&&h.routed.includes(deferred.messageId)},'cold exact read admits the original older message',t.signal)
    phase='cold-drain'
    await h.app.tasks.whenIdle()
    const sources=(await h.app.tasks.store.query({kind:'source.list'})).filter(source=>source.messageId===deferred.messageId)
    assert.equal(sources.length,1);assert.equal(sources[0].version,1);assert.equal(h.routed.filter(id=>id===deferred.messageId).length,1)
    assert.ok(h.detailReads.includes(deferred.messageId))
    assert.equal(JSON.parse(await readFile(h.ingressFile,'utf8')).deferredMessages,undefined)
    await eventually(async()=>JSON.parse(await readFile(h.ingressFile,'utf8')).recoveryFromAt===undefined,'only successful complete recovery clears the durable lower bound',t.signal)
    assert.equal(h.sent.length,1);assert.equal((await h.app.tasks.store.query({kind:'task.list'})).length,0)
    t.diagnostic(JSON.stringify({case:'default-optional-dws-deferred-'+mode,sourceCount:1,routedCount:1,oldTimestampRecovered:true,sendCount:1,realVendorExecuted:false}))
  }catch(error){
    const describe=(value,seen=new Set())=>{
      if(value===null||typeof value!=='object')return value
      if(seen.has(value))return '[circular]'
      seen.add(value)
      return {name:value.name,code:value.code,message:value.message,stack:value.stack,...value.cause!==undefined?{cause:describe(value.cause,seen)}:{},...Array.isArray(value.errors)?{errors:value.errors.map(item=>describe(item,seen))}:{}}
    }
    let ingress,sources
    try{ingress=JSON.parse(await readFile(h.ingressFile,'utf8'))}catch(value){ingress={readError:describe(value)}}
    try{sources=(await h.app.tasks.store.query({kind:'source.list'})).filter(source=>source.messageId===deferred?.messageId)}catch(value){sources={queryError:describe(value)}}
    t.diagnostic(JSON.stringify({case:'default-optional-dws-deferred-diagnostic',mode,phase,error:describe(error),health:h.plugin.health,ingress,historyReads:h.historyReads.map(range=>({...range,coversDeferred:range.conversationId===deferred?.groupId&&Date.parse(range.start)<=Date.parse(deferred?.occurredAt)&&Date.parse(range.end)>=Date.parse(deferred?.occurredAt)})),deferred,sources,routedCount:h.routed.filter(id=>id===deferred?.messageId).length,routed:h.routed,errors:h.f.errors.map(value=>describe(value)),rawBridgeErrorUnavailable:true,realVendorExecuted:false}))
    throw error
  }finally{h.release()}
})

function durableTransportRows(h,messageId){
  const db=new DatabaseSync(join(h.f.host.ctx.runtimePaths.state,'tasks.sqlite'),{readOnly:true})
  try{
    return db.prepare('SELECT state,body FROM dynamic_channel_ingress WHERE native_id=? ORDER BY sequence').all(messageId)
      .map(row=>({state:row.state,...JSON.parse(row.body)}))
  }finally{db.close()}
}
test('DWS unresolved origin queues only a scoped durable intake observation',{timeout:nativeTestTimeout(45000)},async t=>{
  const h=await defaultDwsEcho(t),message={...h.raw,messageId:'intake-observation-test',text:'Fixture original statement',senderOpenDingTalkId:'same-account'}
  try{
    await h.receive({...h.raw,messageId:'warm-ingress-target',senderOpenDingTalkId:'human'})
    const receive=h.channels.receive.bind(h.channels)
    h.channels.receive=(input,options)=>{
      if(input.messageId===message.messageId)throw Object.assign(Error('synthetic unresolved own identity'),{code:'CHANNEL_NOTIFICATION_IDENTITY_PENDING'})
      return receive(input,options)
    }
    assert.equal((await h.receive(message)).processing,'deferred')
    assert.equal((await h.receive(message)).processing,'deferred')
    assert.equal(durableTransportRows(h,message.messageId)[0].state,'deferred')
    const inbox=(await h.app.tasks.store.query({kind:'router.inbox',conversationId:h.identity.sessionId})).filter(row=>row.kind==='router.intake-evidence')
    assert.equal(inbox.length,1)
    assert.equal(inbox[0].intakeEvidence.authorization,false)
    assert.equal(inbox[0].source,undefined)
    assert.equal(await h.app.tasks.store.query({kind:'router.intake-evidence.read',conversationId:'other-scope',eventId:inbox[0].id}),null)
    await h.absent(message)
    assert.equal(h.sent.length,0)
  }finally{h.release();await h.f.close()}
})

test('DWS commits inbound transport evidence before Router admission and recovers only its exact original identity after restart',{timeout:nativeTestTimeout(60000)},async t=>{
  const h=await defaultDwsEcho(t)
  const proof={...h.raw,messageId:'committed-before-admission',text:'原始正文',quotedMessage:{messageId:'quote-original',content:'引用文本'}}
  const realReceive=h.channels.receive.bind(h.channels)
  h.channels.receive=async (input,options)=>{
    if(input.messageId===proof.messageId){
      assert.deepEqual(durableTransportRows(h,proof.messageId),[{state:'received',text:'原始正文',
        actorHint:proof.senderOpenDingTalkId,actorVerified:true,quote:{messageId:'quote-original',text:'引用文本'}}])
      throw new Error('fixture interruption after durable transport receipt')
    }
    return realReceive(input,options)
  }
  try{
    await assert.rejects(h.receive(proof),/fixture interruption/)
    await assert.rejects(h.receive(proof),/fixture interruption/)
    await h.absent(proof)
    assert.equal(durableTransportRows(h,proof.messageId).length,1)
    await h.restart([],{coldMessages:[proof]})
    await eventually(async()=>{
      const rows=(await h.app.tasks.store.query({kind:'source.list'})).filter(row=>row.messageId===proof.messageId)
      return rows.length===1&&rows[0].routed===true
    },'existing recovery gets the exact durable pending message from the provider',t.signal)
    assert.ok(h.exactReads.includes(proof.messageId))
    assert.equal(durableTransportRows(h,proof.messageId)[0].state,'settled')
    assert.equal(h.sent.length,0)
  }finally{h.release();await h.f.close()}
})

test('DWS failed first commit reconnects from the failed timestamp before advancing the cursor',{timeout:nativeTestTimeout(60000)},async t=>{
  const h=await defaultDwsEcho(t),hold=Promise.withResolvers()
  const db=new DatabaseSync(join(h.f.host.ctx.runtimePaths.state,'tasks.sqlite'))
  db.exec('PRAGMA busy_timeout=3000')
  const failed={...h.raw,messageId:'first-commit-io-failed',occurredAt:new Date(Date.now()-90000).toISOString(),
    text:'Keep this original event',senderOpenDingTalkId:'human'}
  try{
    h.historyForRecovery([failed],hold)
    const before=h.historyReads.length
    db.exec("CREATE TRIGGER fixture_ingress_failure BEFORE INSERT ON dynamic_channel_ingress WHEN NEW.native_id='first-commit-io-failed' BEGIN SELECT RAISE(ABORT,'fixture failure'); END")
    h.emit(failed)
    await eventually(()=>h.historyReads.slice(before).some(range=>Date.parse(range.start)<=Date.parse(failed.occurredAt)),
      'reader reconnects instead of jumping the failed timestamp',t.signal)
    const cursor=JSON.parse(await readFile(h.ingressFile,'utf8'))
    assert.ok(Date.parse(cursor.recoveryFromAt)<=Date.parse(failed.occurredAt))
    assert.notEqual(cursor.consumedMessageId,failed.messageId)
    assert.deepEqual(durableTransportRows(h,failed.messageId),[])
    await h.absent(failed)
    db.exec('DROP TRIGGER fixture_ingress_failure')
    hold.resolve()
    await eventually(()=>durableTransportRows(h,failed.messageId)[0]?.state==='settled','successful recovery settles the failed event',t.signal)
    assert.equal(durableTransportRows(h,failed.messageId)[0].state,'settled')
    assert.equal(h.sent.length,0)
  }finally{db.exec('DROP TRIGGER IF EXISTS fixture_ingress_failure');db.close();hold.resolve();h.release();await h.f.close()}
})

test('DWS live pre-buffer evidence survives interrupted history and duplicate events without author proof',{timeout:nativeTestTimeout(60000)},async t=>{
  const h=await defaultDwsEcho(t),interrupted=Promise.withResolvers(),unavailable=Promise.withResolvers()
  const incoming={...h.raw,messageId:'buffered-unknown',senderOpenDingTalkId:undefined,senderId:undefined,
    occurredAt:new Date(Date.now()-2000).toISOString(),text:'未验证的来源',quotedMessage:{messageId:'captured-reference',content:'先保留引用'}}
  try{
    await h.restart([],{holdHistory:interrupted})
    h.emit(incoming)
    await eventually(()=>durableTransportRows(h,incoming.messageId)[0]?.state==='received','the subscription commits before the live buffer opens',t.signal)
    await h.absent({...incoming,senderOpenDingTalkId:'unmatched-test-sender'})
    const before=durableTransportRows(h,incoming.messageId)
    assert.deepEqual(before,[{state:'received',actorHint:null,actorVerified:false,text:'未验证的来源',
      quote:{messageId:'captured-reference',text:'先保留引用'}}])
    const restarted=h.restart([],{holdHistory:unavailable})
    interrupted.reject(Error('first synthetic history interrupted'))
    await restarted
    h.emit(incoming);h.emit(incoming)
    await eventually(()=>durableTransportRows(h,incoming.messageId).length===1,'duplicate events keep the first durable row',t.signal)
    assert.deepEqual(durableTransportRows(h,incoming.messageId),before)
    await h.absent({...incoming,senderOpenDingTalkId:'unmatched-test-sender'})
    const resumed=h.restart([])
    unavailable.reject(Error('only the durable record survives the second history interruption'))
    await resumed
    await eventually(()=>h.exactReads.includes(incoming.messageId),'the provider cannot prove the old author by native id',t.signal)
    const independent={...h.raw,messageId:'trusted-after-unavailable-proof',senderOpenDingTalkId:'human',
      occurredAt:new Date().toISOString(),text:'Independent verified message'}
    h.emit(independent)
    await eventually(async()=>{
      const sources=(await h.app.tasks.store.query({kind:'source.list'})).filter(row=>row.messageId===independent.messageId)
      return sources.length===1&&sources[0].routed===true&&durableTransportRows(h,independent.messageId)[0]?.state==='settled'
    },'an unresolved exact read does not block an independent trusted live message',t.signal)
    await h.absent({...incoming,senderOpenDingTalkId:'unmatched-test-sender'})
    assert.equal(h.routed.filter(id=>id===incoming.messageId).length,0)
    assert.equal(durableTransportRows(h,incoming.messageId).length,1)
  }finally{interrupted.resolve();unavailable.resolve();h.release();await h.f.close()}
})

test('未知外发无 ACK 时同群实时和冷恢复历史仍结清路由',{timeout:nativeTestTimeout(45000)},async t=>{
  const h=await defaultDwsEcho(t,'no-ack'),holdHistory=Promise.withResolvers()
  const checkpoint=()=>readFile(h.ingressFile,'utf8').then(JSON.parse)
  const settled=async message=>{
    const sources=(await h.app.tasks.store.query({kind:'source.list'})).filter(row=>row.groupId===h.identity.sessionId&&row.messageId===message.messageId)
    return sources.length===1&&sources[0].routed===true&&h.routed.filter(id=>id===message.messageId).length===1
  }
  try{
    await h.receive(h.raw)
    const notice=await eventually(async()=>{const [row]=await h.app.tasks.store.query({kind:'notification.list'});return row?.state==='unknown'&&row},'原外发进入 unknown',t.signal)
    assert.equal(notice.ack,undefined)
    const pending={...h.raw,messageId:'same-account-candidate',senderOpenDingTalkId:'same-account',occurredAt:new Date(Date.parse(h.raw.occurredAt)-120000).toISOString()}
    const quote={...h.raw,messageId:'depends-on-candidate',quotedMessage:{messageId:pending.messageId,content:pending.text,senderOpenDingTalkId:pending.senderOpenDingTalkId}}
    const live={...h.raw,messageId:'independent-live',senderOpenDingTalkId:'bob',occurredAt:new Date().toISOString()}
    const ambiguous={...h.raw,messageId:'mixed-namespace',senderOpenDingTalkId:undefined,senderId:'some-other-id'}
    h.emit(pending);h.emit(quote);h.emit(ambiguous);h.emit(live)
    await eventually(()=>settled(live),'同群独立实时来源已落账且分诊结清',t.signal)
    assert.equal((await h.receive({...live,senderOpenDingTalkId:undefined,senderId:live.senderOpenDingTalkId})).reason,'retained-source')
    const delayedUnknown={...live,messageId:'old-independent-fallback',senderOpenDingTalkId:undefined,senderId:'another-unknown-id',occurredAt:new Date(Date.parse(h.raw.occurredAt)-180000).toISOString()}
    await h.receive(delayedUnknown);await h.absent({...delayedUnknown,senderOpenDingTalkId:delayedUnknown.senderId})
    h.current({...delayedUnknown,senderOpenDingTalkId:'carol'})
    await eventually(()=>settled(delayedUnknown),'精确回读的其他发送者正式结清旧来源',t.signal)
    assert.ok(h.detailReads.includes(delayedUnknown.messageId))
    await h.absent(pending);await h.absent(quote);await h.absent({...ambiguous,senderOpenDingTalkId:ambiguous.senderId})
    assert.equal(durableTransportRows(h,pending.messageId)[0].state,'deferred')
    assert.equal(durableTransportRows(h,quote.messageId)[0].quote.messageId,pending.messageId)
    assert.equal(durableTransportRows(h,ambiguous.messageId)[0].actorVerified,false)
    assert.equal(durableTransportRows(h,live.messageId)[0].state,'settled')
    const before=await checkpoint()
    assert.deepEqual(before.deferredMessages,[{messageId:pending.messageId,occurredAt:pending.occurredAt},{messageId:quote.messageId,occurredAt:quote.occurredAt,dependsOn:pending.messageId},{messageId:ambiguous.messageId,occurredAt:ambiguous.occurredAt}])
    const historical={...live,messageId:'independent-history',occurredAt:pending.occurredAt}
    assert.ok(Date.parse(historical.occurredAt)<Date.parse(before.consumedAt)-30_000)
    await h.restart([live,ambiguous,historical],{holdHistory})
    const heldLive={...live,messageId:'cold-live',occurredAt:new Date().toISOString()}
    h.emit(heldLive)
    await eventually(()=>durableTransportRows(h,heldLive.messageId)[0]?.state==='received','live event commits before the history window drains',t.signal)
    await h.absent(heldLive)
    holdHistory.resolve()
    await eventually(()=>settled(historical),'从更早的暂缓边界补到独立来源，并完成分诊',t.signal)
    await eventually(()=>settled(heldLive),'补完历史后，实时来源完成分诊',t.signal)
    assert.ok(h.routed.indexOf(historical.messageId)<h.routed.indexOf(heldLive.messageId))
    await eventually(async()=>{const state=await checkpoint();return h.plugin.ingressControl.getStatus().state==='receiving'&&Date.parse(state.backfillThroughAt)>Date.parse(before.backfillThroughAt)&&!state.recoveryFromAt},'完整范围独立推进并恢复接收',t.signal)
    await h.absent(pending);await h.absent(quote)
    assert.deepEqual((await checkpoint()).deferredMessages,before.deferredMessages)
    assert.equal(h.plugin.health.deferredCount,3)
    await eventually(()=>h.plugin.health.deferredReadError==='DINGTALK_DEFERRED_READ_FAILED','精确回读仍缺失候选，单条诊断可见',t.signal)
    assert.equal(await settled(live),true)
    // 同一消息后来收到带明确命名空间的实时身份，不必等原外发结清。
    h.emit({...ambiguous,senderOpenDingTalkId:ambiguous.senderId})
    await eventually(()=>settled(ambiguous),'同一来源从可比较身份恢复并只结清一次',t.signal)
    assert.equal(h.plugin.health.deferredCount,2)
    assert.equal(h.sent.length,1);assert.equal((await h.app.tasks.store.query({kind:'notification.get',notificationId:notice.id})).state,'unknown')
  }finally{holdHistory.resolve();h.release();await h.f.close()}
})

test('暂停期间只按原边界恢复暂缓项，真实路由不放行实时或未知外发',{timeout:nativeTestTimeout(70000)},async t=>{
  const h=await defaultDwsEcho(t,'no-ack')
  const cursor=()=>readFile(h.ingressFile,'utf8').then(JSON.parse)
  try{
    await h.receive(h.raw)
    const notice=await eventually(async()=>{const [row]=await h.app.tasks.store.query({kind:'notification.list'});return row?.state==='unknown'&&row},'原外发仍未知',t.signal)
    const candidate=(messageId,delta,extra={})=>({...h.raw,messageId,senderOpenDingTalkId:undefined,senderId:'unqualified',occurredAt:new Date(Date.parse(h.raw.occurredAt)+delta).toISOString(),...extra})
    const first=candidate('paused-recover-first',-3000),second=candidate('paused-recover-second',-2000,{quotedMessage:{messageId:first.messageId,content:first.text}})
    const held=candidate('paused-hold-self',-1000),heldQuote=candidate('paused-hold-quote',0,{quotedMessage:{messageId:held.messageId,content:held.text}})
    const future=candidate('paused-future',3600000)
    for(const message of [first,second,held,heldQuote,future])assert.equal((await h.receive(message)).processing,'deferred')
    await h.plugin.ingressControl.setPaused(true)
    const before=await cursor(),input={pausedAt:before.pausedAt,checkOnly:true}
    const raw=(message,sender)=>({...message,senderOpenDingTalkId:sender,...message.quotedMessage?{quotedMessage:{openMessageId:message.quotedMessage.messageId,content:message.quotedMessage.content}}:{}})
    h.current(raw(first,'bob'),{...raw(second,'carol'),groupId:'other-room'},raw(held,'same-account'),raw(heldQuote,'carol'))
    await assert.rejects(h.plugin.ingressControl.recoverPaused({...input,pausedAt:new Date(Date.parse(input.pausedAt)-1).toISOString()}),{code:'CHANNEL_INGRESS_PAUSE_CONFLICT'})
    await assert.rejects(h.plugin.ingressControl.recoverPaused({...input,checkOnly:false}),{code:'DINGTALK_DEFERRED_IDENTITY_INVALID'})
    assert.deepEqual(await cursor(),before)
    h.current(raw(second,'carol'))
    assert.deepEqual(await h.plugin.ingressControl.recoverPaused(input),{...input,selected:4,verified:4,sameAccount:1,accepted:0,deduplicated:0,remaining:4})
    assert.deepEqual(await cursor(),before)
    const applied=await h.plugin.ingressControl.recoverPaused({...input,checkOnly:false})
    assert.equal(applied.accepted,2);assert.equal(applied.remaining,2)
    await eventually(async()=>{
      const sources=(await h.app.tasks.store.query({kind:'source.list'})).filter(s=>[first.messageId,second.messageId].includes(s.messageId))
      return sources.length===2&&sources.every(s=>s.routed&&h.routed.filter(id=>id===s.messageId).length===1)
    },'两条原消息的分诊确实完成',t.signal)
    assert.ok(h.routed.indexOf(first.messageId)<h.routed.indexOf(second.messageId))
    for(const message of [held,heldQuote,future])await h.absent({...message,senderOpenDingTalkId:'carol'})
    assert.deepEqual((await cursor()).deferredMessages.map(row=>row.messageId),[held.messageId,heldQuote.messageId,future.messageId])
    assert.equal((await cursor()).backfillThroughAt,before.backfillThroughAt)
    assert.equal(h.plugin.ingressControl.getStatus().state,'paused')
    await assert.rejects(h.receive({...first,messageId:'attempt-live'}),{code:'CHANNEL_INGRESS_PAUSED'})
    assert.equal((await h.plugin.ingressControl.recoverPaused({...input,checkOnly:false})).accepted,0)
    assert.equal(h.sent.length,1)
    assert.equal((await h.app.tasks.store.query({kind:'notification.get',notificationId:notice.id})).state,'unknown')
  }finally{h.release();await h.f.close()}
})

const pluginConfig=(channelId,extra={})=>({...validateDingtalkConfig(dingtalkPublic(extra)),enabled:true,channelId})
function pluginDependencies(f,runner,{actorId='self',peerId='peer'}={}){
 const bindingRunner={...runner,async run(args){
  const flag=name=>args[args.indexOf(name)+1]
  let value
  if(args[0]==='profile')value={success:true,profiles:[{profile:'fixture-corp:fixture-user',corpId:'fixture-corp',userId:'fixture-user',userName:'Fixture Self',isOrgCurrent:true}]}
  else if(args.includes('get-self'))value={result:[{orgEmployeeModel:{corpId:'fixture-corp',userId:'fixture-user',orgUserName:'Fixture Self'}}]}
  else if(args[0]==='contact'&&args.includes('get'))value={result:[{orgEmployeeModel:{corpId:'fixture-corp',userId:flag('--ids'),orgUserName:'Fixture Peer'}}]}
  else if(args.includes('+search-user'))value={ok:true,outcome:'success',data:{count:1,users:[{userId:flag('--query')==='Fixture Self'?'fixture-user':'peer-user',openDingTalkId:flag('--query')==='Fixture Self'?actorId:peerId}]}}
  else if(args.includes('conversation-info'))value={success:true,result:{conversationInfo:{openConversationId:args.includes('--group')?flag('--group'):'private',singleChat:!args.includes('--group'),title:'Verified room title'},friendlyHint:'',retryable:false}}
  else return runner.run(args)
  return {exitCode:0,stdout:JSON.stringify(value),stderr:''}
 }}
 return {runner:bindingRunner,environment:{USERPROFILE:f.root,HOME:f.root,DWS_CONFIG_DIR:f.root,DWS_KEYCHAIN_DIR:f.root}}
}
const dingtalkPublic=(extra={})=>({dingtalk_profile:'fixture-corp:fixture-user',dingtalk_conversation_type:'chat-room',dingtalk_group_id:'fixture-room',dingtalk_listen:false,...extra})
const completeHistory=messages=>({messages,complete:true,hasMore:false,partial:false,failedCount:0,failures:[]})
function boundDwsFixture(){
 const calls=[],streams=new Map(),state={authenticated:true,exitCode:0,messages:[]}
 const profile={profile:'fixture-corp:fixture-user',corpId:'fixture-corp',userId:'fixture-user',userName:'Fixture Self',isOrgCurrent:true,isCurrent:true}
 const runner={
  async run(args){
   calls.push([...args]);let value
   if(args[0]==='profile')return {exitCode:state.exitCode,stdout:JSON.stringify({success:true,profiles:state.authenticated?[profile]:[]}),stderr:''}
   assert.equal(args[args.indexOf('--profile')+1],profile.profile)
   if(args.includes('get-self'))value={result:[{orgEmployeeModel:{corpId:profile.corpId,userId:profile.userId,orgUserName:'Fixture Self'}}]}
   else if(args[0]==='contact'&&args.includes('get'))value={result:[{orgEmployeeModel:{corpId:profile.corpId,userId:args[args.indexOf('--ids')+1],orgUserName:'Fixture Peer'}}]}
   else if(args.includes('+search-user')){const self=args[args.indexOf('--query')+1]==='Fixture Self';value={ok:true,outcome:'success',data:{count:1,users:[{userId:self?profile.userId:'peer-user',openDingTalkId:self?'self-open':'peer-open'}]}}}
   else if(args.includes('conversation-info'))value={success:true,result:{conversationInfo:{openConversationId:args.includes('--group')?args[args.indexOf('--group')+1]:'fixture-direct',singleChat:!args.includes('--group')},friendlyHint:'',retryable:false}}
   else if(args.includes('+chat-messages'))value=completeHistory(state.messages)
   else assert.fail('Unexpected isolated DWS command: '+args.slice(0,2).join(' '))
   return {exitCode:0,stdout:JSON.stringify(value),stderr:''}
  },
  spawn(args,callbacks){
   assert.ok(args.includes('+listen-im'));assert.equal(args[args.indexOf('--kind')+1],'group')
   const done=Promise.withResolvers();streams.set('group',callbacks)
   queueMicrotask(()=>callbacks.onStderrLine('[event] ready'))
   return {done:done.promise,terminate(){done.resolve()}}
  },
 }
 return {runner,calls,streams,state,profile}
}
async function dingtalkTree(root){
 const rows=[]
 async function visit(path,name){
  const info=await lstat(path)
  rows.push({name,mode:info.mode,ino:info.ino,nlink:info.nlink,mtimeMs:info.mtimeMs,...info.isFile()?{body:(await readFile(path)).toString('base64')}: {}})
  if(info.isDirectory())for(const child of (await readdir(path)).sort())await visit(join(path,child),name+'/'+child)
 }
 await visit(root,'.');return rows
}

test('SG12 钉钉CLI check完整零写，disabled跨日启用保留实际首次下界且查询不被午夜替代',async t=>{
 const f=await memoryHost(t),paths=f.host.ctx.runtimePaths;await f.close()
 const file=join(paths.config,'config.json'),epoch='2026-01-02T03:04:05.000Z'
 const existing={type:'dingtalk-dws',channelId:'preinstalled',enabled:false,config:dingtalkPublic()}
 await writeFile(file,JSON.stringify({...f.config,resident:{taskSessions:{ingressEpoch:epoch}},channelPlugins:[existing]}))
 const invoke=async(args,environment={})=>{let output;await runDingtalkCli([file,...args],{environment,write:text=>{output=JSON.parse(text)}});return output}
 const before=await dingtalkTree(f.root)
 for(const args of [
  ['add','--channel-id','new-disabled','--enabled','false','--json',JSON.stringify(dingtalkPublic()),'--check'],
  ['disable','--channel-id','preinstalled','--check'],['enable','--channel-id','preinstalled','--check'],
 ]){const result=await invoke(args);assert.equal(result.checkOnly,true);assert.equal(result.liveApplied,false);assert.equal(result.changed,true)}
 const env={DINGTALK_CHANNELS_JSON:JSON.stringify([{...existing,channelId:'env-group'},{...existing,channelId:'env-private',config:dingtalkPublic({dingtalk_conversation_type:'chat',dingtalk_group_id:undefined,dingtalk_user_id:'peer-user'})}])}
 assert.equal((await invoke(['env','--check'],env)).changed,true)
 assert.deepEqual(await dingtalkTree(f.root),before)
 t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-10-01T15:00:00.000Z')})
 const created=await invoke(['add','--channel-id','new-disabled','--enabled','false','--json',JSON.stringify(dingtalkPublic())])
 assert.equal(created.ok,true);assert.equal(created.liveApplied,false);assert.equal(created.restartRequired,true)
 const ingressFile=dingtalkChannelPaths(paths,'new-disabled').ingressFile
 const first=JSON.parse(await readFile(ingressFile,'utf8'))
 assert.equal(first.firstStartedAt,'2026-10-01T15:00:00.000Z');assert.equal(first.paused,true)
 t.mock.timers.setTime(Date.parse('2026-10-03T16:00:00.000Z'))
 await invoke(['enable','--channel-id','new-disabled'])
 const next=JSON.parse(await readFile(ingressFile,'utf8'))
 assert.equal(next.firstStartedAt,first.firstStartedAt);assert.equal(next.pausedAt,first.pausedAt);assert.equal(next.recoveryFromAt,first.firstStartedAt)
 await invoke(['enable','--channel-id','preinstalled'])
 assert.equal(JSON.parse(await readFile(dingtalkChannelPaths(paths,'preinstalled').ingressFile,'utf8')).firstStartedAt,epoch)
 const ingress=await openDingtalkIngress(paths,'new-disabled'),ranges=[],config={...validateDingtalkConfig(dingtalkPublic()),binding:{conversationId:'fixture-room',actorId:'self-open'}}
 const adapter=dingtalkIngressAdapter({async readGroupRange(id,range){assert.equal(id,'fixture-room');ranges.push(range);return completeHistory([])}},config,{getFromAt:()=>ingress.snapshot().recoveryFromAt})
 await adapter.readGroupRange('fixture-room',{start:'2026-10-01T00:00:00.000Z',end:'2026-10-03T16:00:00.000Z'})
 assert.equal(ranges[0].start,first.firstStartedAt)
 await ingress.saveBridgeState({...ingress.snapshot(),recoveryFromAt:epoch})
 await adapter.readGroupRange('fixture-room',{start:epoch,end:'2026-10-03T16:00:00.000Z'})
 assert.equal(ranges[1].start,epoch)
 await ingress.drain();t.mock.timers.reset()
 const stable=await dingtalkTree(f.root)
 await assert.rejects(invoke(['add','--channel-id','bad','--json','{}','--check']),/DINGTALK_CONFIG_INVALID/)
 assert.deepEqual(await dingtalkTree(f.root),stable)
 await assert.rejects(openDingtalkIngress(paths,'missing-start'),{code:'DINGTALK_INGRESS_START_REQUIRED'})
 assert.deepEqual(await dingtalkTree(f.root),stable)
})

test('SG12 默认真实登录文件观察从待认证接绑定，恢复context安全且普通使用不触发重试',async t=>{
 const f=await memoryHost(t),channels=f.host.ctx.channels,paths=f.host.ctx.runtimePaths,auth=join(f.root,'isolated-dws-metadata'),wire=boundDwsFixture()
 await mkdir(auth);wire.state.authenticated=false
 const profileFile=join(auth,'profiles.json'),metadata={profiles:[{corpId:'fixture-corp',userId:'fixture-user',lastLoginAt:'2026-10-01T00:00:00Z',lastUsedAt:'2026-10-01T00:00:00Z'}]}
 await writeFile(profileFile,JSON.stringify(metadata))
 // Observe this isolated system config explicitly; Linux otherwise defaults to a separate private account directory.
 const config={...validateDingtalkConfig(dingtalkPublic({dingtalk_prompt:'隔离职责',dingtalk_account_mode:'system'})),enabled:true,channelId:'auth-observed'}
 const input={type:'chat-room',channelId:config.channelId,conversationId:'fixture-room',senderId:'self-open',messageId:'restored',text:'历史上下文'}
 const context=await channels.registerConversation(input)
 await f.host.ctx.plugin({inject:['channels','runtimePaths'],apply:ctx=>applyDws(ctx,config,{runner:wire.runner,environment:{USERPROFILE:f.root,HOME:f.root,DWS_CONFIG_DIR:auth}})})
 const plugin=channels.plugins.get(config.channelId),epoch='2026-01-02T03:04:05.000Z'
 await f.host.ctx.parallel('night/ready',{config:{resident:{taskSessions:{ingressEpoch:epoch}}},runtime:{},tasks:{isOwnNotification:()=>false,store:fixtureIntakeStore()}})
 assert.equal(plugin.health.state,'waiting-auth');assert.equal(channels.groupContext(context.sessionId).responsibility,undefined);assert.equal(channels.responsibility(context.sessionId),undefined)
 const ingressFile=dingtalkChannelPaths(paths,config.channelId).ingressFile
 assert.equal(JSON.parse(await readFile(ingressFile,'utf8')).firstStartedAt,epoch)
 const attempts=()=>wire.calls.filter(args=>args[0]==='profile').length
 assert.equal(attempts(),1)
 metadata.profiles[0].lastUsedAt='2026-10-02T00:00:00Z';await writeFile(profileFile,JSON.stringify(metadata))
 await new Promise(resolve=>setTimeout(resolve,350));assert.equal(attempts(),1);assert.equal(plugin.health.state,'waiting-auth')
 wire.state.authenticated=true;metadata.profiles[0].lastLoginAt='2026-10-03T00:00:00Z';await writeFile(profileFile,JSON.stringify(metadata))
 await eventually(()=>plugin.health.state==='ready','default login observer bound exact channel')
 assert.equal(attempts(),2);assert.equal(channels.responsibility(context.sessionId),'隔离职责')
 assert.equal(plugin.responsibility({...channels.groupContext(context.sessionId),conversationId:'foreign-room'}),undefined)
 assert.equal(JSON.parse(await readFile(ingressFile,'utf8')).firstStartedAt,epoch)
 assert.equal(JSON.parse(await readFile(dingtalkChannelPaths(paths,config.channelId).bindingFile,'utf8')).profile,'fixture-corp:fixture-user')
 assert.equal(f.requests.length,0)
})

test('SG12 账号歧义、目标漂移与非认证错误失败关闭，不从首项或文件变化猜测重试',async t=>{
 const profile={profile:'a:u',corpId:'a',userId:'u',corpName:'Org',isOrgCurrent:false}
 assert.throws(()=>selectDwsProfile({success:true,profiles:[profile,{...profile,profile:'b:v',corpId:'b',userId:'v'}]},'Org'),{code:'DINGTALK_PROFILE_AMBIGUOUS'})
 assert.throws(()=>selectDwsProfile({success:true,profiles:[profile]},'a'),{code:'DINGTALK_PROFILE_NOT_FOUND'})
 const wire=boundDwsFixture(),config=validateDingtalkConfig(dingtalkPublic({dingtalk_account_mode:'system'}))
 const binding=await resolveDingtalkBinding(config,{runner:wire.runner})
 await assert.rejects(resolveDingtalkBinding({...config,binding:{...binding,conversationId:'other-room'}},{runner:wire.runner}),{code:'DINGTALK_BINDING_CHANGED'})
 for(const exitCode of [1,4]){
  const f=await memoryHost(t),auth=join(f.root,'isolated-dws-metadata');await mkdir(auth)
  const file=join(auth,'profiles.json');await writeFile(file,JSON.stringify({profiles:[]}))
  const fixture=boundDwsFixture();fixture.state.exitCode=exitCode
  const normalized={...config,enabled:true,channelId:'terminal-'+exitCode}
  await f.host.ctx.plugin({inject:['channels','runtimePaths'],apply:ctx=>applyDws(ctx,normalized,{runner:fixture.runner,environment:{USERPROFILE:f.root,HOME:f.root,DWS_CONFIG_DIR:auth}})})
  await f.host.ctx.parallel('night/ready',{config:{resident:{taskSessions:{ingressEpoch:'2026-01-01T00:00:00Z'}}},runtime:{},tasks:{isOwnNotification:()=>false,store:fixtureIntakeStore()}})
  const plugin=f.host.ctx.channels.plugins.get(normalized.channelId)
  assert.equal(plugin.health.state,'error');assert.equal(plugin.health.lastError,'DINGTALK_QUERY_FAILED')
  await writeFile(file,JSON.stringify({profiles:[{corpId:'fixture-corp',userId:'fixture-user',lastLoginAt:'2026-10-03T00:00:00Z'}]}))
  await new Promise(resolve=>setTimeout(resolve,350))
  assert.equal(fixture.calls.length,1);assert.equal(plugin.health.state,'error');await f.close()
 }
})

test('DWS通讯录快捷查询按当前CLI成功封装解析账号和私聊，失败与不完整结果拒绝',async()=>{
 const wire=boundDwsFixture(),config=validateDingtalkConfig(dingtalkPublic())
 const binding=await resolveDingtalkBinding(config,{runner:wire.runner})
 assert.equal(binding.actorId,'self-open');assert.equal(binding.conversationId,'fixture-room')
 for(const target of [{dingtalk_user_id:'peer-user'},{dingtalk_user_name:'Fixture Peer'}]){
  const direct=await resolveDingtalkBinding(validateDingtalkConfig(dingtalkPublic({dingtalk_conversation_type:'chat',dingtalk_group_id:undefined,...target})),{runner:wire.runner})
  assert.equal(direct.actorId,'self-open');assert.equal(direct.peerId,'peer-open');assert.equal(direct.peerUserId,'peer-user');assert.equal(direct.conversationId,'fixture-direct')
 }
 const data={count:1,users:[{userId:wire.profile.userId,openDingTalkId:'self-open'}]},success={ok:true,outcome:'success',data}
 const invalid=[
  ['bare response',data,'DINGTALK_USER_RESPONSE_INCOMPLETE'],
  ['failed envelope',{...success,ok:false},'DINGTALK_USER_RESPONSE_INCOMPLETE'],
  ['failed outcome',{...success,outcome:'failure'},'DINGTALK_USER_RESPONSE_INCOMPLETE'],
  ['missing data',{ok:true,outcome:'success'},'DINGTALK_USER_RESPONSE_INCOMPLETE'],
  ['outer partial',{...success,partial:true},'DINGTALK_QUERY_INCOMPLETE'],
  ...[{partial:true},{hasMore:true},{complete:false},{truncatedByPageLimit:true},{failedCount:1},{failures:['fixture failure']}].map(flags=>['incomplete data',{...success,data:{...data,...flags}},'DINGTALK_USER_RESPONSE_INCOMPLETE']),
  ['count mismatch',{...success,data:{...data,count:2}},'DINGTALK_USER_RESPONSE_INVALID'],
  ['invalid collection',{...success,data:{count:1,users:[null]}},'DINGTALK_USER_RESPONSE_INVALID'],
  ['missing actor identity',{...success,data:{count:1,users:[{userId:wire.profile.userId}]}},'DINGTALK_USER_RESPONSE_INVALID'],
  ['no matching account',{...success,data:{count:0,users:[]}},'DINGTALK_ACCOUNT_ACTOR_NOT_FOUND'],
  ['ambiguous account',{...success,data:{count:2,users:[data.users[0],data.users[0]]}},'DINGTALK_ACCOUNT_ACTOR_AMBIGUOUS'],
 ]
 for(const [scenario,value,code] of invalid){
  const calls=[],runner={async run(args){calls.push(args);return args.includes('+search-user')?{exitCode:0,stdout:JSON.stringify(value),stderr:''}:wire.runner.run(args)}}
  await assert.rejects(resolveDingtalkBinding(config,{runner}),{code},scenario)
  assert.equal(calls.some(args=>args[0]==='chat'),false,scenario+' must stop before target resolution')
 }
})

test('DWS会话详情按当前MCP嵌套身份解析，失败与目标漂移拒绝',async()=>{
 const wire=boundDwsFixture(),config=validateDingtalkConfig(dingtalkPublic()),info={openConversationId:config.groupId,singleChat:false}
 const success={success:true,result:{conversationInfo:info,friendlyHint:'',retryable:false}}
 assert.equal((await resolveDingtalkBinding(config,{runner:wire.runner})).conversationId,config.groupId)
 const invalid=[
  ['bare identity',{success:true,result:info},'DINGTALK_CONVERSATION_RESPONSE_INVALID'],
  ['wrong envelope',{ok:true,outcome:'success',data:info},'DINGTALK_CONVERSATION_RESPONSE_INVALID'],
  ['missing success',{result:success.result},'DINGTALK_CONVERSATION_RESPONSE_INVALID'],
  ['failed MCP response',{...success,success:false},'DINGTALK_QUERY_INCOMPLETE'],
  ['outer partial',{...success,partial:true},'DINGTALK_QUERY_INCOMPLETE'],
  ['missing result',{success:true},'DINGTALK_CONVERSATION_RESPONSE_INVALID'],
  ['missing nested identity',{success:true,result:{friendlyHint:'unavailable',retryable:true}},'DINGTALK_CONVERSATION_RESPONSE_INVALID'],
  ['partial nested result',{success:true,result:{...success.result,partial:true}},'DINGTALK_CONVERSATION_RESPONSE_INCOMPLETE'],
  ['missing conversation id',{success:true,result:{conversationInfo:{singleChat:false}}},'DINGTALK_CONVERSATION_RESPONSE_INVALID'],
  ['different target',{success:true,result:{conversationInfo:{...info,openConversationId:'foreign-room'}}},'DINGTALK_GROUP_IDENTITY_MISMATCH'],
  ['wrong conversation kind',{success:true,result:{conversationInfo:{...info,singleChat:true}}},'DINGTALK_GROUP_IDENTITY_MISMATCH'],
 ]
 for(const [scenario,value,code] of invalid){
  const runner={async run(args){return args.includes('conversation-info')?{exitCode:0,stdout:JSON.stringify(value),stderr:''}:wire.runner.run(args)}}
  await assert.rejects(resolveDingtalkBinding(config,{runner}),{code},scenario)
 }
 const runner={async run(args){return args.includes('conversation-info')?{exitCode:0,stdout:JSON.stringify(success),stderr:''}:wire.runner.run(args)}}
 const direct=validateDingtalkConfig(dingtalkPublic({dingtalk_conversation_type:'chat',dingtalk_group_id:undefined,dingtalk_user_id:'peer-user'}))
 await assert.rejects(resolveDingtalkBinding(direct,{runner}),{code:'DINGTALK_PEER_CONVERSATION_MISMATCH'})
})

test('DWS durable deferred entries survive stale snapshots and complete pages without pinning the range',async t=>{
 const root=await mkdtemp(join(tmpdir(),'night-dws-ingress-')),paths={mode:'portable',installRoot:root,config:join(root,'data','config'),state:join(root,'data','state'),secrets:join(root,'data','secrets'),workspaces:join(root,'data','workspaces'),cache:join(root,'data','cache')},channelId='pin-fixture'
 t.after(()=>rm(root,{recursive:true,force:true}))
 const ingress=await openDingtalkIngress(paths,channelId,{fromAt:'2026-10-01T00:00:00.000Z'}),stale=ingress.snapshot(),deferred={messageId:'known-deferred',occurredAt:'2026-10-02T01:00:00.000Z',text:'must not persist a body copy'},newer={messageId:'new-consumed',occurredAt:'2026-10-02T02:00:00.000Z'}
 await ingress.deferred(deferred);await ingress.consumed(newer)
 await ingress.saveBridgeState({...stale,recoveryFromAt:undefined})
 await ingress.completedRange({end:'2026-10-03T00:00:00.000Z'});await ingress.drain()
 const file=dingtalkChannelPaths(paths,channelId).ingressFile,persisted=JSON.parse(await readFile(file,'utf8'))
 assert.deepEqual(persisted.deferredMessages,[{messageId:deferred.messageId,occurredAt:deferred.occurredAt}]);assert.equal(persisted.consumedMessageId,newer.messageId);assert.equal(persisted.firstStartedAt,stale.firstStartedAt)
 assert.equal(persisted.backfillThroughAt,'2026-10-03T00:00:00.000Z');assert.equal(persisted.recoveryFromAt,undefined)
 const cold=await openDingtalkIngress(paths,channelId),config={...validateDingtalkConfig(dingtalkPublic()),binding:{conversationId:'fixture-room',actorId:'self-open'}},ranges=[]
 const adapter=dingtalkIngressAdapter({async readGroupRange(id,range){ranges.push(range);return completeHistory([])}},config,{getFromAt:()=>cold.snapshot().recoveryFromAt})
 assert.deepEqual((await adapter.readGroupRange('fixture-room',{start:newer.occurredAt,end:'2026-10-04T00:00:00.000Z'})).messages,[])
 assert.ok(Date.parse(ranges[0].start)>Date.parse(deferred.occurredAt));assert.deepEqual(cold.snapshot().deferredMessages,persisted.deferredMessages)
 const pinned=cold.snapshot();await cold.consumed(deferred);await cold.saveBridgeState({...pinned,recoveryFromAt:undefined});await cold.completedRange({end:'2026-10-03T00:00:00.000Z'});await cold.drain()
 const resolved=JSON.parse(await readFile(file,'utf8'))
 assert.equal(resolved.deferredMessages,undefined);assert.equal(resolved.consumedMessageId,newer.messageId);assert.equal(resolved.backfillThroughAt,'2026-10-03T00:00:00.000Z')
})

test('DWS lifecycle retains one observer across serial and concurrent ready and never recreates after stop',async t=>{
 const f=await memoryHost(t),wire=boundDwsFixture(),app={config:{resident:{taskSessions:{ingressEpoch:'2026-01-02T03:04:05.000Z'}}},runtime:{},tasks:{isOwnNotification:()=>false,store:fixtureIntakeStore()}}
 let opened=0,closed=0
 await f.host.ctx.plugin({inject:['channels','runtimePaths'],apply:ctx=>applyDws(ctx,pluginConfig('lifecycle-single'),{runner:wire.runner,environment:{USERPROFILE:f.root,HOME:f.root,DWS_CONFIG_DIR:f.root},observeLogin:async()=>{opened++;return async()=>{closed++}}})})
 const ready=()=>f.host.ctx.parallel('night/ready',app)
 await ready();await ready();await Promise.all([ready(),ready(),ready()]);assert.equal(opened,1)
 await f.host.ctx.parallel('night/stopping');assert.equal(closed,1)
 await ready();assert.equal(opened,1);await f.close();assert.equal(closed,1);assert.equal(f.requests.length,0)
})

test('DWS lifecycle stop joins in-flight observer creation and its exact asynchronous close tail',async t=>{
 const creating=Promise.withResolvers(),createRelease=Promise.withResolvers(),closing=Promise.withResolvers(),closeRelease=Promise.withResolvers()
 t.after(()=>{createRelease.resolve();closeRelease.resolve()})
 const f=await memoryHost(t),wire=boundDwsFixture(),app={config:{resident:{taskSessions:{ingressEpoch:'2026-01-02T03:04:05.000Z'}}},runtime:{},tasks:{isOwnNotification:()=>false,store:fixtureIntakeStore()}}
 let opened=0,closed=0,stopSettled=false
 await f.host.ctx.plugin({inject:['channels','runtimePaths'],apply:ctx=>applyDws(ctx,pluginConfig('lifecycle-inflight'),{runner:wire.runner,environment:{USERPROFILE:f.root,HOME:f.root,DWS_CONFIG_DIR:f.root},observeLogin:async()=>{opened++;creating.resolve();await createRelease.promise;return async()=>{closed++;closing.resolve();await closeRelease.promise}}})})
 const ready=f.host.ctx.parallel('night/ready',app)
 await Promise.race([creating.promise,ready.then(()=>assert.fail('ready settled before observer creation'))])
 const stopping=f.host.ctx.parallel('night/stopping').finally(()=>{stopSettled=true})
 await new Promise(resolve=>setImmediate(resolve));assert.equal(stopSettled,false);assert.equal(closed,0)
 createRelease.resolve();await Promise.race([closing.promise,stopping.then(()=>assert.fail('stop settled before closing its observer'))])
 assert.equal(stopSettled,false);assert.equal(opened,1);assert.equal(closed,1)
 closeRelease.resolve();await Promise.all([ready,stopping]);assert.equal(stopSettled,true)
 await f.host.ctx.parallel('night/ready',app);assert.equal(opened,1);await f.close();assert.equal(closed,1);assert.equal(f.requests.length,0)
})

test('Web新增钉钉复用真实Host配置事务，鉴权拒绝无写、四目标映射与未知结果只读回查', {timeout:nativeTestTimeout(30000)}, async t=>{
 const profileWire=boundDwsFixture();let profileResponse,profileFailure,profileLookups=0
 const dingtalkProfileRunner={async run(args){profileLookups++;assert.deepEqual(args,['profile','list','--format','json']);if(profileFailure)throw profileFailure;return profileResponse??profileWire.runner.run(args)}}
 const f=await memoryHost(t,undefined,{dingtalkProfileRunner}),paths=f.host.ctx.runtimePaths,file=join(paths.config,'config.json'),port=f.host.ctx.get('channelConfiguration')
 const existing={type:'fixture-channel',channelId:'existing-disabled',enabled:false,config:{privateValue:'PRIVATE_CONFIG_DO_NOT_EXPOSE'}}
 f.config.channelPlugins=[existing]
 await writeFile(file,JSON.stringify(f.config))
 const body={channelId:'web-room-id',conversationType:'chat-room',targetKind:'id',target:'fixture-room',name:'隔离群聊',prompt:'只核对本次隔离证据'}
 let saves=0,unknownAfterCommit=false
 const web=await createWebConsole({channels:f.host.ctx.channels,paths,config:{channelId:'web-create-test',senderId:'fixture-operator',port:0},
  getApplication:()=>({config:f.config}),getChannelConfiguration:()=>({read:()=>port.read(),async addDingtalk(input){
   saves++;const result=await port.addDingtalk(input)
   if(unknownAfterCommit)throw Error('PRIVATE_POST_COMMIT_FAILURE')
   return result
  }}),
 })
 let cookie,csrf
 const api=async(path,{method='GET',body,headers={}}={})=>{
  const response=await fetch(web.origin+path,{method,headers:{origin:web.origin,...cookie?{cookie}:{},...csrf?{'x-csrf-token':csrf}:{},...body!==undefined?{'content-type':'application/json'}:{},...headers},...body!==undefined?{body:JSON.stringify(body)}:{}})
  return {status:response.status,body:await response.json(),headers:response.headers}
 }
 try{
  assert.equal((await api('/api/channels/dingtalk',{method:'POST',body})).status,401)
  const login=await api('/api/login',{method:'POST',body:{token:(await readFile(web.credentialPath,'utf8')).trim()}})
  cookie=login.headers.get('set-cookie').split(';')[0];csrf=login.body.csrfToken
  assert.equal(profileLookups,0,'Host startup and unauthenticated requests never probe DWS')
  assert.equal((await api('/api/channels')).status,200);assert.equal(profileLookups,0,'GET never probes the vendor')
  assert.equal((await api('/api/channels/dingtalk',{method:'POST',body,headers:{'x-csrf-token':''}})).status,403)
  assert.equal((await api('/api/channels/dingtalk',{method:'POST',body,headers:{origin:'http://foreign.invalid'}})).status,403)
  for(const extra of [{profile:'browser-account'},{env:{DWS_PROFILE:'browser-account'}},{binding:{}},{dingtalk_binding:{}},{enabled:false},{dingtalk_writes_authorized:true},{executable:'untrusted'},{accountMode:'private'},{configFile:'/untrusted'}]){
   const result=await api('/api/channels/dingtalk',{method:'POST',body:{...body,...extra}})
   assert.equal(result.status,400);assert.equal(result.body.error,'REQUEST_INVALID')
  }
  assert.equal(profileLookups,0,'forbidden browser profile/env fields are rejected before querying DWS')
  for(const extra of [{targetKind:'any'},{conversationType:'group'},{target:''},{name:null},{prompt:12},{writesAuthorized:'true'},{writesAuthorized:null},{writesAuthorized:1}]){
   assert.equal((await api('/api/channels/dingtalk',{method:'POST',body:{...body,...extra}})).status,400)
  }
  assert.deepEqual(JSON.parse(await readFile(file,'utf8')),f.config)
  await assert.rejects(access(dingtalkChannelPaths(paths,body.channelId).ingressFile),{code:'ENOENT'})
  const current=profileWire.profile,otherOrg={...current,profile:'other-corp:other-user',corpId:'other-corp',userId:'other-user',isCurrent:false}
  const responseFor=profiles=>({exitCode:0,stdout:JSON.stringify({success:true,profiles}),stderr:''})
  const failures=[
   [responseFor([]),undefined,409,'DINGTALK_AUTH_REQUIRED'],
   [responseFor([{...current,isCurrent:false}]),undefined,409,'DINGTALK_CURRENT_PROFILE_NOT_FOUND'],
   [responseFor([current,{...otherOrg,isCurrent:true}]),undefined,409,'DINGTALK_CURRENT_PROFILE_AMBIGUOUS'],
   [responseFor([{...current,isOrgCurrent:false}]),undefined,409,'DINGTALK_CURRENT_PROFILE_NOT_FOUND'],
   [responseFor([current,{...current,profile:'fixture-corp:another-user',userId:'another-user',isCurrent:false}]),undefined,409,'DINGTALK_CURRENT_PROFILE_AMBIGUOUS'],
   [{exitCode:0,stdout:'{"success":true,"profiles":{}}'},undefined,502,'DINGTALK_PROFILE_RESPONSE_INVALID'],
   [{exitCode:0,stdout:'invalid-json'},undefined,502,'DINGTALK_QUERY_INVALID_JSON'],
   [{exitCode:0,stdout:'{"success":false}'},undefined,502,'DINGTALK_QUERY_INCOMPLETE'],
   [{exitCode:1,stdout:''},undefined,502,'DINGTALK_QUERY_FAILED'],
   [{exitCode:2,stdout:''},undefined,409,'DINGTALK_AUTH_REQUIRED'],
   [undefined,Object.assign(Error('PRIVATE_MISSING_COMMAND'),{code:'ENOENT'}),503,'DINGTALK_CLI_UNAVAILABLE'],
   [undefined,Error('PRIVATE_LOOKUP_TIMEOUT'),503,'DINGTALK_PROFILE_LOOKUP_FAILED'],
  ]
  for(const [response,failure,status,code]of failures){
   profileResponse=response;profileFailure=failure
   const result=await api('/api/channels/dingtalk',{method:'POST',body})
   assert.equal(result.status,status,JSON.stringify(result.body));assert.equal(result.body.error,code)
   assert.deepEqual(JSON.parse(await readFile(file,'utf8')),f.config)
   await assert.rejects(access(dingtalkChannelPaths(paths,body.channelId).ingressFile),{code:'ENOENT'})
   assert.doesNotMatch(JSON.stringify(result.body),/PRIVATE_|fixture-corp|fixture-user/)
  }
  profileFailure=undefined;profileResponse=responseFor([otherOrg,current])
  assert.equal((await api('/api/session')).status,200,'vendor authentication failures must not revoke Web login')
  await f.agent('channel-config-model')
  await assert.rejects(async()=>f.host.ctx.agents.withInitiator(f.host.ctx.agents.get('channel-config-model'),()=>port.addDingtalk(body)),{code:'CHANNEL_CONFIGURATION_OPERATOR_REQUIRED'})
  const liveConflict=await api('/api/channels/dingtalk',{method:'POST',body:{...body,channelId:'web-create-test'}})
  assert.equal(liveConflict.status,409,'a currently registered adapter ID cannot be shadowed by saved configuration')
  const prior='2026-01-02T03:04:05.000Z',preexistingIngress=await openDingtalkIngress(paths,'web-chat-name',{fromAt:prior})
  await preexistingIngress.drain()
  const requests=[body,{...body,channelId:'web-room-name',targetKind:'name',target:'Fixture Room',writesAuthorized:true},
   {...body,channelId:'web-chat-id',conversationType:'chat',target:'fixture-peer',writesAuthorized:true},
   {...body,channelId:'web-chat-name',conversationType:'chat',targetKind:'name',target:'Fixture Peer'}]
  const before=new Date().toISOString()
  const created=await Promise.all(requests.map(body=>api('/api/channels/dingtalk',{method:'POST',body})))
  const after=new Date().toISOString()
  for(const [index,result] of created.entries()){
   assert.equal(result.status,200,JSON.stringify(result.body));assert.equal(result.body.ok,true);assert.equal(result.body.changed,true)
   assert.equal(result.body.restartRequired,true);assert.equal(result.body.liveApplied,false)
   assert.equal(result.body.channel.connectionState,'pending-restart');assert.equal(result.body.channel.connected,false)
   assert.equal(result.body.channel.writesAuthorized,requests[index].writesAuthorized===true)
   assert.doesNotMatch(JSON.stringify(result.body),/fixture-corp|fixture-user|fixture-room|fixture-peer|dingtalk_|PRIVATE_/)
  }
  const saved=await loadConfig(file)
  assert.deepEqual(saved.channelPlugins[0],existing)
  assert.deepEqual(f.config.channelPlugins,[existing],'saving must not mutate the running application configuration')
  for(const request of requests){
   const row=saved.channelPlugins.find(row=>row.channelId===request.channelId),target='dingtalk_'+(request.conversationType==='chat-room'?'group':'user')+'_'+request.targetKind
   assert.deepEqual(row,{type:'dingtalk-dws',channelId:request.channelId,enabled:true,config:{dingtalk_profile:profileWire.profile.profile,dingtalk_conversation_type:request.conversationType,[target]:request.target,dingtalk_account_mode:'system',dingtalk_writes_authorized:request.writesAuthorized===true,dingtalk_listen:true,dingtalk_name:request.name,dingtalk_prompt:request.prompt}})
   const ingress=JSON.parse(await readFile(dingtalkChannelPaths(paths,request.channelId).ingressFile,'utf8'))
   assert.equal(ingress.paused,true)
   if(request.channelId==='web-chat-name')assert.equal(ingress.firstStartedAt,prior)
   else assert.ok(ingress.firstStartedAt>=before&&ingress.firstStartedAt<=after)
   assert.equal(ingress.recoveryFromAt,ingress.firstStartedAt)
   assert.equal(f.host.ctx.channels.plugins.has(request.channelId),false,'no live plugin mounting is permitted')
   await assert.rejects(access(dingtalkChannelPaths(paths,request.channelId).bindingFile),{code:'ENOENT'})
  }
  const stable=await readFile(file,'utf8'),firstIngress=await readFile(dingtalkChannelPaths(paths,body.channelId).ingressFile,'utf8'),lookupCount=profileLookups
  assert.equal((await api('/api/channels/dingtalk',{method:'POST',body:{...body,target:'must-not-replace'}})).status,409)
  assert.equal((await api('/api/channels/dingtalk',{method:'POST',body:{...body,channelId:existing.channelId}})).status,409)
  assert.equal(await readFile(file,'utf8'),stable);assert.equal(await readFile(dingtalkChannelPaths(paths,body.channelId).ingressFile,'utf8'),firstIngress)
  assert.equal(profileLookups,lookupCount,'duplicate IDs are rejected before DWS queries')
  const listed=await api('/api/channels')
  for(const result of created)assert.deepEqual(listed.body.items.find(row=>row.channelId===result.body.channel.channelId),result.body.channel)
  assert.doesNotMatch(JSON.stringify(listed.body),/PRIVATE_|fixture-corp|dingtalk_binding|dingtalk_profile/)
  unknownAfterCommit=true
  const uncertainBody={...body,channelId:'web-save-unknown'},uncertain=await api('/api/channels/dingtalk',{method:'POST',body:uncertainBody})
  assert.equal(uncertain.status,500);assert.equal(uncertain.body.error,'WEB_REQUEST_FAILED')
  const calls=saves,recovered=await api('/api/channels')
  assert.equal(saves,calls,'readback cannot replay a save whose response was unknown')
  assert.equal(recovered.body.items.find(row=>row.channelId===uncertainBody.channelId).restartRequired,true)
  assert.ok((await loadConfig(file)).channelPlugins.some(row=>row.channelId===uncertainBody.channelId))
  assert.equal(f.requests.length,0,'configuration cannot invoke the task model')
  await web.close();await f.close()
  const coldConfig=await loadConfig(file),cold=await createHost(coldConfig)
  try{
   for(const request of [...requests,uncertainBody])assert.equal(cold.ctx.channels.plugins.get(request.channelId).health.state,'starting')
   assert.deepEqual((await cold.ctx.get('channelConfiguration').read()).map(row=>row.channelId),coldConfig.channelPlugins.map(row=>row.channelId))
   assert.equal(JSON.parse(await readFile(dingtalkChannelPaths(paths,body.channelId).ingressFile,'utf8')).firstStartedAt,JSON.parse(firstIngress).firstStartedAt)
  }finally{await cold.close()}
  // 冷配置已由默认加载器实际注册；另用原有假 DWS 跑正常启动绑定，不接触真实厂商。
  await f.boot()
  const wire=boundDwsFixture(),row=coldConfig.channelPlugins.find(row=>row.channelId===body.channelId)
  await f.host.ctx.plugin({inject:['channels','runtimePaths'],apply:ctx=>applyDws(ctx,{...validateDingtalkConfig(row.config),enabled:true,channelId:row.channelId},{runner:wire.runner,environment:{USERPROFILE:f.root,HOME:f.root,DWS_CONFIG_DIR:f.root}})})
  await f.host.ctx.parallel('night/ready',{config:{resident:{taskSessions:{ingressEpoch:prior}}},runtime:{getGroup:()=>({messages:[],outbox:[]})},tasks:{isOwnNotification:()=>false,store:fixtureIntakeStore()}})
  await eventually(()=>wire.streams.has('group'),'saved group starts a fake DWS subscription')
  assert.ok(wire.calls.some(args=>args[0]==='profile'))
  assert.equal(f.host.ctx.channels.plugins.get(row.channelId).notifications.canDisclose(),false)
  assert.equal(JSON.parse(await readFile(dingtalkChannelPaths(paths,row.channelId).ingressFile,'utf8')).firstStartedAt,JSON.parse(firstIngress).firstStartedAt)
 }finally{await web.close()}
})

test('Host关闭等待已接纳渠道配置提交且保留安装锁，后续调用拒绝', {timeout:nativeTestTimeout(30000)}, async t=>{
 const profileWire=boundDwsFixture(),f=await memoryHost(t,undefined,{dingtalkProfileRunner:profileWire.runner}),paths=f.host.ctx.runtimePaths,file=join(paths.config,'config.json'),port=f.host.ctx.get('channelConfiguration')
 await writeFile(file,JSON.stringify(f.config))
 const entered=Promise.withResolvers(),release=Promise.withResolvers(),held=withLock(join(paths.config,'.configuration.lock'),async()=>{entered.resolve();await release.promise})
 await entered.promise
 const save=port.addDingtalk({channelId:'close-pending-channel',conversationType:'chat',targetKind:'id',target:'fixture-peer'})
 let closed=false
 const closing=f.close().then(()=>{closed=true})
 try{
  assert.equal(closed,false)
  assert.throws(()=>port.read(),{code:'CHANNEL_CONFIGURATION_UNAVAILABLE'})
  await assert.rejects(acquireLock(join(paths.runtime,'.host.lock'),{timeoutMs:0}),{code:'NIGHT_DATA_IN_USE'})
 }finally{release.resolve()}
 await Promise.all([held,save,closing])
 assert.equal(closed,true)
 assert.ok((await loadConfig(file)).channelPlugins.some(row=>row.channelId==='close-pending-channel'))
 await assert.rejects(access(join(paths.runtime,'.host.lock')),{code:'ENOENT'})
})

test('profile查询真实超时后等待进程退出，Host关闭期间保留安装锁', {timeout:nativeTestTimeout(30000)}, async t=>{
 const ready=Promise.withResolvers(),termination=Promise.withResolvers(),signals=[]
 const runner=createNodeDwsRunner({executable:process.execPath,runTimeoutMs:1000})
 const nativeSpawn=runner.spawn,nativeRun=runner.run
 let running,pid,queryError,settled=false,closed=false,closing
 runner.spawn=function(args,hooks){
  assert.deepEqual(args,['profile','list','--format','json'])
  running=nativeSpawn.call(this,['-e','process.stdout.write("fixture-pid:"+process.pid+String.fromCharCode(10));setInterval(()=>{},1000)'],{...hooks,onStdoutLine(line){
   if(line.startsWith('fixture-pid:')){pid=Number(line.slice('fixture-pid:'.length));ready.resolve()}
   hooks.onStdoutLine(line)
  }})
  // 真实子进程保持运行；受控包装器延迟实际信号投递，不能把返回true当退出。
  return {...running,terminate(signal){signals.push(signal);termination.resolve();return true}}
 }
 runner.run=async function(args){try{return await nativeRun.call(this,args)}catch(error){queryError=error;throw error}}
 const f=await memoryHost(t,undefined,{dingtalkProfileRunner:runner}),paths=f.host.ctx.runtimePaths,file=join(paths.config,'config.json'),port=f.host.ctx.get('channelConfiguration')
 await writeFile(file,JSON.stringify(f.config));const before=await readFile(file,'utf8')
 const save=port.addDingtalk({channelId:'timeout-profile-channel',conversationType:'chat-room',targetKind:'name',target:'Isolated Fixture'})
 save.then(()=>{settled=true},()=>{settled=true})
 const outcome=save.then(value=>({value}),error=>({error}))
 const prematureExit=outcome.then(({error})=>{throw error??new Error('profile query settled before its live-child assertion')})
 try{
  await Promise.race([ready.promise,prematureExit]);await Promise.race([termination.promise,prematureExit]);await new Promise(resolve=>setImmediate(resolve))
  assert.equal(settled,false,'the timed-out query cannot settle while its actual child is alive')
  assert.equal(process.kill(pid,0),true)
  closing=f.close().then(()=>{closed=true})
  await assert.rejects(acquireLock(join(paths.runtime,'.host.lock'),{timeoutMs:0}),{code:'NIGHT_DATA_IN_USE'})
  assert.equal(closed,false);assert.equal(process.kill(pid,0),true)
  assert.equal(await readFile(file,'utf8'),before)
  await assert.rejects(access(dingtalkChannelPaths(paths,'timeout-profile-channel').ingressFile),{code:'ENOENT'})
 }finally{
  running?.terminate('SIGKILL')
  await running?.waitForExit()
 }
 const result=await outcome;assert.equal(result.error?.code,'DINGTALK_PROFILE_LOOKUP_FAILED');await closing
 assert.equal(queryError.message,'dws_command_timeout:1000','runner preserves the original timeout after joining')
 assert.deepEqual(signals,['SIGTERM','SIGKILL']);assert.equal(settled,true);assert.equal(closed,true)
 assert.throws(()=>process.kill(pid,0),{code:'ESRCH'})
 await assert.rejects(access(join(paths.runtime,'.host.lock')),{code:'ENOENT'})
 assert.equal(await readFile(file,'utf8'),before)
 const completed=await createNodeDwsRunner({executable:process.execPath,cwd:f.root}).run(['-e','process.stdout.write("final-line-without-newline")'])
 assert.equal(completed.exitCode,0);assert.equal(completed.stdout,'final-line-without-newline')
 await assert.rejects(createNodeDwsRunner({executable:join(f.root,'missing-dws-executable'),cwd:f.root}).run(['profile','list']),{code:'ENOENT'})
 t.diagnostic('真实PID存活时查询与Host关闭均未结算；实际退出后PID消失、锁释放、配置/水位未写；原超时保留，正常输出与spawn失败均排空。')
})


test('历史重复只认可冻结指纹，附件字段顺序和引用作者省略不重放业务',()=>{
 const channelId='history-channel',principal='channel-actor-'+hash(JSON.stringify([channelId,'sender']))
 const envelope={channelId,messageId:'file',text:'[文件] report.txt fileId: file-one 注意：如需下载使用dws drive download命令下载',resourceRefs:[{type:'fileId',resourceId:'file-one',name:'report.txt'}]}
 const identity={principal,sessionId:'conversation',envelope},prior={version:1,payloadHash:dingtalkInputFingerprint(identity)}
 const source={routed:true,groupId:'conversation',messageId:'file',version:1,actorId:principal,text:envelope.text,resources:[{name:'report.txt',resourceId:'file-one',type:'fileId'}]}
 const incoming={...identity,envelope:{...envelope,text:'[文件] report.txt fileId: file-one',resourceRefs:[{type:'fileId',resourceId:'file-one',name:'report.txt',contentType:'text/plain'}],platformFlags:{messageAiSendFlag:'DWS',automated:true}}}
 assert.equal(retainedDingtalkDuplicate(incoming,prior,source),true)
 assert.equal(retainedDingtalkDuplicate(identity,prior,source),false,'完全相同输入不绕过原接纳')
 for(const changed of [{routed:false},{groupId:'foreign'},{messageId:'other'},{version:2},{actorId:'other'},{text:'changed'},{resources:[{type:'fileId',resourceId:'other'}]}])assert.equal(retainedDingtalkDuplicate(incoming,prior,{...source,...changed}),false)
 for(const changed of [{messageVersion:2},{text:'[文件] changed.txt fileId: file-one'},{mentionedAgent:true},{mentions:['new-recipient']},{quotedMessage:{messageId:'new',text:''}},{resourceRefs:[{type:'fileId',resourceId:'other'}]},{platformFlags:{messageAiSendFlag:'DWS',automated:true,extra:true}}])assert.equal(retainedDingtalkDuplicate({...incoming,envelope:{...incoming.envelope,...changed}},prior,source),false)
 assert.equal(retainedDingtalkDuplicate(incoming,{...prior,payloadHash:'not-proven'},source),false)
 const quote={messageId:'quoted',senderId:'bot',text:'retained reply'},quoted={...identity,envelope:{...envelope,text:'question',resourceRefs:[],quotedMessage:quote}}
 const quotedPrior={version:1,payloadHash:dingtalkInputFingerprint(quoted)},quotedSource={...source,text:'question',resources:[],quote:{messageId:'quoted',actorId:'channel-actor-'+hash(JSON.stringify([channelId,'bot'])),text:'retained reply'}}
 const missingSender={...quoted,envelope:{...quoted.envelope,quotedMessage:{messageId:'quoted',text:'retained reply'}}},options={quoteSenderIds:['unrelated','bot']}
 assert.equal(retainedDingtalkDuplicate(missingSender,quotedPrior,quotedSource,options),true)
 assert.equal(retainedDingtalkDuplicate(missingSender,quotedPrior,quotedSource),false,'没有可证明作者时拒绝猜测')
 for(const quotedMessage of [{messageId:'other',text:'retained reply'},{messageId:'quoted',text:'changed'},{...quote,senderId:'other'},undefined])assert.equal(retainedDingtalkDuplicate({...missingSender,envelope:{...missingSender.envelope,quotedMessage}},quotedPrior,quotedSource,options),false)
})

test('真实 Host 冷恢复完成已处理文字附件和引用补拉，冲突仍保留恢复界',{timeout:nativeTestTimeout(90000)},async t=>{
 const h=await defaultDwsEcho(t)
 try{
  h.release()
  await h.receive(h.raw);await h.app.tasks.whenIdle()
  const file={...h.raw,messageId:'retained-file',text:'[文件] report.txt fileId: file-one 注意：如需下载使用dws drive download命令下载',resourceRefs:[{type:'fileId',resourceId:'file-one',name:'report.txt'}]}
  const quoted={...h.raw,messageId:'retained-quote',text:'Retained question',quotedMessage:{messageId:'race-visible',senderOpenDingTalkId:'same-account',text:'Exactly one visible reply'}}
  for(const raw of [file,quoted]){await h.receive(raw);await h.app.tasks.whenIdle()}
  const sources=await h.app.tasks.store.query({kind:'source.list'}),notifications=await h.app.tasks.store.query({kind:'notification.list'})
  const facts=structuredClone(h.channels.groupContext(h.identity.sessionId).messageFacts),requests=h.f.requests.length,sends=h.sent.length
  const pins=await openDingtalkIngress(h.f.host.ctx.runtimePaths,'dingtalk-dws')
  for(const raw of [h.raw,file,quoted])await pins.deferred(raw)
  await pins.drain()
  const history=[{...h.raw,messageAiSendFlag:'DWS'},{...file,text:'[文件] report.txt fileId: file-one',resourceRefs:[{type:'fileId',resourceId:'file-one',name:'report.txt',contentType:'text/plain'}],messageAiSendFlag:'DWS'},{...quoted,quotedMessage:{messageId:'race-visible',text:'Exactly one visible reply'}}]
  await h.restart(history)
  await eventually(()=>h.plugin.health.healthy===true&&h.plugin.health.ingress.recovering===false,'已处理历史补拉确认完成',t.signal)
  await h.app.tasks.whenIdle()
  const checkpoint=JSON.parse(await readFile(h.ingressFile,'utf8'))
  assert.equal(checkpoint.deferredMessages,undefined);assert.equal(checkpoint.recoveryFromAt,undefined);assert.ok(checkpoint.backfillThroughAt)
  assert.deepEqual(h.channels.groupContext(h.identity.sessionId).messageFacts,facts)
  assert.deepEqual(await h.app.tasks.store.query({kind:'source.list'}),sources)
  assert.deepEqual(await h.app.tasks.store.query({kind:'notification.list'}),notifications)
  assert.equal(h.f.requests.length,requests);assert.equal(h.sent.length,sends)
  const hold=h.channels.holdChannelTarget('dingtalk-dws',{type:'chat-room',conversationId:'race-room'},{includeAllScopes:true})
  try{await assert.rejects(h.receive(history[0]),{code:'DINGTALK_CHANNEL_SWITCH_BLOCKED'})}finally{hold.release()}
  await assert.rejects(h.receive({...history[0],senderOpenDingTalkId:'forged-author'}),{code:'CHANNEL_MESSAGE_ID_CONFLICT'})
  await h.restart([{...history[0],senderOpenDingTalkId:'forged-author'},...history.slice(1)])
  await eventually(()=>h.plugin.health.conversations?.[0]?.backfill.state==='failed','真实冲突使补拉失败',t.signal)
  assert.equal(h.plugin.health.conversations[0].backfill.lastError,'CHANNEL_MESSAGE_ID_CONFLICT')
  assert.equal(h.plugin.health.ingress.recovering,true);assert.equal(h.plugin.health.healthy,false)
  assert.ok(JSON.parse(await readFile(h.ingressFile,'utf8')).recoveryFromAt)
  assert.equal(h.f.requests.length,requests);assert.equal(h.sent.length,sends)
 }finally{h.release();await h.f.close()}
})

// The real plugin/adapter/bridge and persisted channel facts are exercised with
// a fake CLI only. No external service, send, or task execution is involved.
async function ingressControlFixture(t,{type='chat-room',paused=false,listen=true,authenticated=true}={}){
 const f=await memoryHost(t),streams=[],reads=[],received=[],channelId='receive-control'
 const state={paused,authenticated,messages:[],partial:false,manualReady:false,receiveGate:undefined,receiveEntered:undefined,historyGate:undefined}
 let plugin,onLogin,config
 const conversationId=type==='chat'?'private':'fixture-room'
 const runner={async run(args){
  assert.ok(args.includes('+chat-messages'),'Only fake history reads are allowed')
  const range={start:args[args.indexOf('--start')+1],end:args[args.indexOf('--end')+1]};reads.push(range)
  await state.historyGate?.promise
  return {exitCode:0,stdout:JSON.stringify({...completeHistory(state.messages.filter(message=>Date.parse(message.createTime)>=Date.parse(range.start)&&Date.parse(message.createTime)<=Date.parse(range.end))),...state.partial?{complete:false,partial:true}:{}}),stderr:''}
 },spawn(args,hooks){
  const done=Promise.withResolvers(),stream={args,hooks,closed:false,ready(){hooks.onStderrLine('[event] ready')},exit(){done.resolve({exitCode:1})}}
  streams.push(stream);if(!state.manualReady)queueMicrotask(()=>stream.ready())
  return {done:done.promise,terminate(){stream.closed=true;done.resolve()}}
 }}
 const mount=async()=>{
  const channels=f.host.ctx.channels
  channels.attachIngress(async input=>{
   const identity=channels.identity(input),prior=channels.groupContext(identity.sessionId)?.messageFacts?.[input.messageId]
   await state.onReceive?.(input)
   state.receiveEntered?.resolve();await state.receiveGate?.promise
   await channels.registerConversation(input)
   if(!prior)received.push(input.messageId)
   return {accepted:!prior,duplicate:!!prior,processing:'processed'}
  })
  config={...pluginConfig(channelId,{dingtalk_listen:listen,dingtalk_writes_authorized:true,...type==='chat'?{dingtalk_conversation_type:'chat',dingtalk_group_id:undefined,dingtalk_user_id:'peer-user'}:{}}),receivePaused:state.paused}
  const dependencies=pluginDependencies(f,runner),bindingRun=dependencies.runner.run
  dependencies.runner.run=args=>args[0]==='profile'&&!state.authenticated?Promise.resolve({exitCode:0,stdout:JSON.stringify({success:true,profiles:[]}),stderr:''}):bindingRun(args)
  dependencies.observeLogin=async(_environment,callbacks)=>{onLogin=callbacks.onLogin;return async()=>{}}
  await f.host.ctx.plugin({inject:['channels','runtimePaths'],apply:ctx=>applyDws(ctx,config,dependencies)})
  plugin=channels.plugins.get(channelId)
  await plugin.start({config:{resident:{taskSessions:{ingressEpoch:'2026-01-01T00:00:00.000Z'}}},runtime:{getGroup:sessionId=>({messages:Object.entries(channels.groupContext(sessionId)?.messageFacts??{}).map(([messageId,fact])=>({messageId,occurredAt:fact.occurredAt})),outbox:[]})},tasks:{isOwnNotification:()=>false,store:fixtureIntakeStore()}})
 }
 await mount()
 return {f,state,streams,reads,received,conversationId,get plugin(){return plugin},get config(){return config},
  get transport(){return f.host.ctx.channels.transports.get(channelId)},
  get file(){return dingtalkChannelPaths(f.host.ctx.runtimePaths,channelId).ingressFile},
  message:(messageId,createTime=new Date().toISOString())=>({messageId,conversationId,senderOpenDingTalkId:'peer',text:messageId,createTime}),
  emit(message,stream=streams.at(-1),extra={}){stream.hooks.onStdoutLine(JSON.stringify({conversation_id:message.conversationId,message_id:message.messageId,sender_open_dingtalk_id:message.senderOpenDingTalkId,content:message.text,event_time:Date.parse(message.createTime),...extra}))},
  async pause(value){const result=await plugin.ingressControl.setPaused(value);state.paused=value;return result},
  async restart(){await f.close();await f.boot();await mount()},
  async login(){state.authenticated=true;await onLogin()},
 }
}

test('receive pause is an instance boolean, not a vendor config field',()=>{
 assert.equal(channelIngressControl,1)
 const row={type:'dingtalk-dws',channelId:'test',enabled:true,config:dingtalkPublic()}
 for(const receivePaused of [true,false])assert.equal(validateDingtalkInstance({...row,receivePaused}).receivePaused,receivePaused)
 for(const receivePaused of ['true',null,1])assert.throws(()=>validateDingtalkInstance({...row,receivePaused}),{code:'DINGTALK_INSTANCE_INVALID'})
 assert.throws(()=>validateDingtalkConfig({...row.config,receivePaused:true}),/DINGTALK_CONFIG_UNKNOWN/)
})

for(const type of ['chat-room','chat'])test('DWS receive pause retains sends, survives restart and recovers durable duplicates: '+type,{timeout:20000},async t=>{
 const h=await ingressControlFixture(t,{type,paused:true}),control=h.plugin.ingressControl
 assert.equal(control.version,1);assert.equal(control.backfill,'history');assert.equal(control.available,true)
 assert.deepEqual(control.getStatus(),{state:'paused',errorCode:null});assert.equal(h.streams.length,0);assert.equal(h.reads.length,0)
 assert.equal(h.plugin.enabled,true);assert.equal(h.transport.canSend(),true);assert.equal(h.plugin.notifications.canDisclose(),true)
 await assert.rejects(h.plugin.acceptHistoryMessage(h.message('blocked')),{code:'CHANNEL_INGRESS_PAUSED'})
 const original=JSON.parse(await readFile(h.file,'utf8'));assert.equal(original.paused,true)
 await h.plugin.updateLive({...h.config,name:'Edited while paused',enabled:false})
 await h.plugin.updateLive({...h.config,name:'Edited while paused',enabled:true})
 assert.equal(h.streams.length,0);assert.equal(h.transport.canSend(),true)
 await h.restart();assert.equal(h.streams.length,0);assert.equal(h.plugin.ingressControl.getStatus().state,'paused')
 const historical=h.message('during-pause','2026-10-01T12:00:00.000Z');h.state.messages=[historical];h.state.manualReady=true
 const result=await h.pause(false)
 assert.equal(result.state,'recovering');assert.equal(h.reads.length,0,'resume is not a completed history read')
 h.streams.at(-1).ready()
 await eventually(()=>h.plugin.ingressControl.getStatus().state==='receiving','complete history is durably received',t.signal)
 assert.deepEqual(h.received,['during-pause']);assert.ok(h.reads.some(range=>Date.parse(range.start)<=Date.parse(historical.createTime)))
 h.emit(historical);await new Promise(resolve=>setTimeout(resolve,30));assert.deepEqual(h.received,['during-pause'])
 assert.equal(h.transport.canSend(),true);assert.equal(h.plugin.notifications.canDisclose(),true)
 h.state.manualReady=false;await h.restart()
 await eventually(()=>h.plugin.ingressControl.getStatus().state==='receiving','ordinary shutdown checkpoint automatically resumes',t.signal)
 assert.deepEqual(h.received,['during-pause']);assert.equal(JSON.parse(await readFile(h.file,'utf8')).paused,false)
})

test('DWS 恢复优先接纳历史并提交水位，再按序接纳实时消息',{timeout:nativeTestTimeout(30000)},async t=>{
 const h=await ingressControlFixture(t,{paused:true}),gate=Promise.withResolvers();t.after(()=>gate.resolve())
 const old=h.message('history-old','2026-10-01T10:01:00.000+08:00'),next=h.message('history-next','2026-10-01T02:02:00.000Z')
 h.state.messages=[next,{...old,senderOpenDingTalkId:undefined,senderId:'legacy-id'}];h.state.historyGate=gate;h.state.manualReady=true
 await h.pause(false)
 h.streams.at(-1).ready()
 await eventually(()=>h.reads.length===1,'恢复历史读取已开始',t.signal)
 h.emit(h.message('live-first'));h.emit(old);h.emit(h.message('live-second'))
 await new Promise(resolve=>setImmediate(resolve))
 assert.deepEqual(h.received,[],'历史尚未成功时实时消息不得进入来源接纳')
 let watermarkAtLive,historySender
 h.state.onReceive=async input=>{
  if(input.messageId==='history-old')historySender??=input.senderId
  if(input.messageId==='live-first')watermarkAtLive=JSON.parse(await readFile(h.file,'utf8')).backfillThroughAt
 }
 gate.resolve()
 await eventually(()=>h.plugin.ingressControl.getStatus().state==='receiving','补完历史再开放实时',t.signal)
 assert.deepEqual(h.received,['history-old','history-next','live-first','live-second'])
 assert.equal(watermarkAtLive,h.reads[0].end,'先持久提交历史完成范围再接纳实时')
 assert.equal(historySender,old.senderOpenDingTalkId,'历史与实时重叠时，采用明确且同消息的认证身份')
})

test('DWS 重连后旧历史结果与旧监听均不能放行实时',{timeout:nativeTestTimeout(30000)},async t=>{
 const h=await ingressControlFixture(t,{paused:true}),first=Promise.withResolvers(),second=Promise.withResolvers()
 t.after(()=>{first.resolve();second.resolve()})
 h.state.manualReady=true;h.state.historyGate=first
 await h.pause(false)
 const old=h.streams[0];old.ready()
 await eventually(()=>h.reads.length===1,'首代补拉已开始',t.signal)
 old.exit()
 await eventually(()=>h.streams.length===2,'重连新监听',t.signal)
 h.state.historyGate=second;h.streams[1].ready()
 h.emit(h.message('stale-message'),old)
 h.emit(h.message('stale-recall'),old,{type:'user_im_message_recall_group',recaller_open_dingtalk_id:'peer'})
 h.emit(h.message('new-live'))
 first.resolve()
 await eventually(()=>h.reads.length===2,'新监听重新补拉',t.signal)
 assert.deepEqual(h.received,[])
 h.state.messages=[h.message('historical',h.reads[0].start)]
 second.resolve()
 await eventually(()=>h.plugin.ingressControl.getStatus().state==='receiving','新一轮恢复完成',t.signal)
 assert.deepEqual(h.received,['historical','new-live'])
})

test('DWS 恢复缓存饱和时重连并补读，不开放实时',{timeout:nativeTestTimeout(30000)},async t=>{
 const h=await ingressControlFixture(t,{paused:true}),gate=Promise.withResolvers();t.after(()=>gate.resolve())
 h.state.manualReady=true;h.state.historyGate=gate
 await h.pause(false)
 const old=h.streams[0];old.ready()
 await eventually(()=>h.reads.length===1,'首轮补拉已开始',t.signal)
 const at=new Date(Date.parse(h.reads[0].end)+1).toISOString(),overlap=h.message('burst-duplicate',at),latest=h.message('burst-last',at)
 for(let index=0;index<1024;index++)h.emit(overlap,old)
 h.emit(latest,old)
 assert.equal(old.closed,true)
 assert.equal(h.plugin.health.conversations[0].listener.lastError,'DWS_RECOVERY_LIVE_BUFFER_FULL')
 assert.deepEqual(h.received,[])
 await eventually(()=>h.streams.length===2,'缓冲饱和后新监听已建立',t.signal)
 // 模拟历史范围补回断开覆盖的区间，证明不能用被丢弃的实时缓存冒充已接纳。
 h.state.messages=[overlap,latest];h.streams[1].ready();gate.resolve()
 await eventually(()=>h.plugin.ingressControl.getStatus().state==='receiving','重扫并提交后恢复实时',t.signal)
 assert.equal(h.reads.length,2)
 assert.deepEqual(h.received,['burst-duplicate','burst-last'])
})

test('DWS ordinary incremental history remains receiving while incomplete history still fails closed',{timeout:nativeTestTimeout(30000)},async t=>{
 const gate=Promise.withResolvers();t.after(()=>gate.resolve())
 const h=await ingressControlFixture(t)
 await eventually(()=>h.plugin.ingressControl.getStatus().state==='receiving','initial history completes',t.signal)
 h.state.historyGate=gate
 const reads=h.reads.length
 await eventually(()=>h.reads.length>reads&&h.plugin.health.conversations[0].backfill.inProgress===true,'real periodic history read is held',t.signal)
 assert.equal(h.plugin.health.conversations[0].backfill.state,'ok')
 assert.equal(h.plugin.health.ingress.recovering,false)
 assert.deepEqual(h.plugin.ingressControl.getStatus(),{state:'receiving',errorCode:null})
 h.state.partial=true;gate.resolve()
 await eventually(()=>h.plugin.ingressControl.getStatus().state==='error','incomplete incremental history fails closed',t.signal)
 assert.equal(h.plugin.ingressControl.getStatus().errorCode,'DINGTALK_HISTORY_RECOVERY_FAILED')
})

test('DWS pause drains direct and subscribed ingress before serial resume and rejects stale listeners',{timeout:20000},async t=>{
 const h=await ingressControlFixture(t)
 await eventually(()=>h.plugin.ingressControl.getStatus().state==='receiving','initial history complete',t.signal)
 h.state.receiveGate=Promise.withResolvers();h.state.receiveEntered=Promise.withResolvers()
 const inFlight=h.plugin.acceptHistoryMessage(h.message('in-flight'))
 await h.state.receiveEntered.promise
 let paused=false,resumed=false
 const pause=h.pause(true).then(value=>{paused=true;return value})
 await eventually(()=>h.plugin.health.ingress?.paused,'bridge is paused while direct admission drains',t.signal)
 const resume=h.pause(false).then(value=>{resumed=true;return value})
 await new Promise(resolve=>setImmediate(resolve));assert.equal(paused,false);assert.equal(resumed,false)
 await assert.rejects(h.plugin.acceptHistoryMessage(h.message('new-direct')),{code:'CHANNEL_INGRESS_PAUSED'})
 h.emit(h.message('stale-listener'),h.streams[0])
 h.emit(h.message('stale-recall'),h.streams[0],{type:'user_im_message_recall_group',recaller_open_dingtalk_id:'peer'})
 h.state.receiveGate.resolve();await Promise.all([inFlight,pause,resume]);h.state.receiveGate=undefined
 await eventually(()=>h.plugin.ingressControl.getStatus().state==='receiving','serial resume recovers',t.signal)
 assert.deepEqual(h.received,['in-flight']);assert.equal(h.streams[0].closed,true)
 const count=h.streams.length;await h.pause(false);assert.equal(h.streams.length,count,'duplicate resume does not create a second listener')
})

test('DWS recovery failure retains its bound over restart and never reports receiving',{timeout:20000},async t=>{
 const h=await ingressControlFixture(t,{paused:true}),message=h.message('missed','2026-10-01T00:00:00.000Z'),gate=Promise.withResolvers()
 t.after(()=>gate.resolve())
 h.state.messages=[message];h.state.partial=true;h.state.historyGate=gate
 await h.pause(false)
 await eventually(()=>h.reads.length===1,'partial history read has started',t.signal)
 h.emit(h.message('live-during-partial'));gate.resolve()
 await eventually(()=>h.plugin.ingressControl.getStatus().state==='error','partial history is a failed recovery',t.signal)
 assert.equal(h.plugin.ingressControl.getStatus().errorCode,'DINGTALK_HISTORY_RECOVERY_FAILED');assert.deepEqual(h.received,[])
 const checkpoint=JSON.parse(await readFile(h.file,'utf8'));assert.ok(checkpoint.recoveryFromAt);assert.equal(h.plugin.health.ingress.recovering,true)
 h.state.partial=false;await h.restart()
 await eventually(()=>h.plugin.ingressControl.getStatus().state==='receiving','cold recovery finishes after complete history',t.signal)
 assert.deepEqual(h.received,['missed']);assert.ok(h.reads.every(range=>Date.parse(range.start)<=Date.parse(message.createTime)))
})

test('DWS waiting-auth stores pause intent; disabled listening and closed plugins cannot claim reception',{timeout:20000},async t=>{
 const h=await ingressControlFixture(t,{authenticated:false})
 assert.equal(h.plugin.ingressControl.available,true)
 assert.deepEqual(await h.pause(true),{state:'paused',errorCode:null});assert.equal(h.streams.length,0)
 assert.deepEqual(await h.pause(false),{state:'unavailable',errorCode:'DINGTALK_AUTH_REQUIRED'})
 await h.pause(true);await h.login();assert.equal(h.streams.length,0)
 assert.deepEqual(h.plugin.ingressControl.getStatus(),{state:'paused',errorCode:null})
 const control=h.plugin.ingressControl;await h.f.close();assert.equal(control.available,false)
 await assert.rejects(control.setPaused(false),{code:'CHANNEL_INGRESS_CONTROL_UNAVAILABLE'})
 const off=await ingressControlFixture(t,{listen:false})
 assert.equal(off.plugin.ingressControl.available,false);assert.deepEqual(off.plugin.ingressControl.getStatus(),{state:'unavailable',errorCode:'CHANNEL_INGRESS_LISTEN_DISABLED'})
 await assert.rejects(off.plugin.ingressControl.setPaused(true),{code:'CHANNEL_INGRESS_CONTROL_UNAVAILABLE'});assert.equal(off.streams.length,0)
})

test('钉钉编辑按当前详情递增来源版本，重复、迟到事件及冷补拉不重放',{timeout:nativeTestTimeout(90000)},async t=>{
 const h=await defaultDwsEcho(t)
 try{
  h.release()
  const original={...h.raw,messageId:'editable',text:'Original @person request'},edited={...h.raw,messageId:'editable',text:'Updated request @person'}
  await h.receive(original);await h.app.tasks.whenIdle()
  const first=(await h.app.tasks.store.query({kind:'source.list'})).find(row=>row.messageId==='editable')
  const before=JSON.parse(await readFile(h.ingressFile,'utf8'))
  h.current(edited)
  await Promise.all([h.receive(edited),h.receive(edited)])
  await h.app.tasks.whenIdle()
  await h.receive(original);await h.app.tasks.whenIdle()
  const sources=(await h.app.tasks.store.query({kind:'source.list'})).filter(row=>row.messageId==='editable').sort((a,b)=>a.version-b.version)
  assert.deepEqual(sources.map(row=>[row.version,row.text]),[[1,original.text],[2,edited.text]])
  assert.equal(sources[0].sourceId,first.sourceId);assert.equal(sources[0].actorId,sources[1].actorId)
  assert.equal(h.routed.filter(id=>id==='editable').length,2)
  assert.equal(h.channels.groupContext(h.identity.sessionId).messageFacts.editable.version,2)
  const after=JSON.parse(await readFile(h.ingressFile,'utf8'))
  assert.equal(after.firstStartedAt,before.firstStartedAt)
  const requests=h.f.requests.length
  await h.restart([edited],{deferred:[edited]})
  await eventually(()=>h.plugin.health.healthy===true,'编辑后历史恢复完成',t.signal);await h.app.tasks.whenIdle()
  assert.deepEqual((await h.app.tasks.store.query({kind:'source.list'})).filter(row=>row.messageId==='editable').sort((a,b)=>a.version-b.version),sources)
  assert.equal(h.f.requests.length,requests);assert.equal(h.sent.length,0)
  assert.equal(JSON.parse(await readFile(h.ingressFile,'utf8')).deferredMessages,undefined)
 }catch(error){t.diagnostic(JSON.stringify({error:error.message,stack:error.stack}));throw error}finally{h.release();await h.f.close()}
})

test('钉钉修订详情不可读时不改版本、不清暂缓记录或接收进度',{timeout:nativeTestTimeout(90000)},async t=>{
 const h=await defaultDwsEcho(t)
 try{
  h.release();const original={...h.raw,messageId:'failed-edit',text:'Original'},edited={...original,text:'Changed'}
  await h.receive(original);await h.app.tasks.whenIdle()
  const before=await readFile(h.ingressFile,'utf8'),facts=structuredClone(h.channels.groupContext(h.identity.sessionId).messageFacts)
  h.current(edited);h.failDetails(true)
  await assert.rejects(h.receive(edited),/dws_read_failed/)
  assert.equal(await readFile(h.ingressFile,'utf8'),before);assert.deepEqual(h.channels.groupContext(h.identity.sessionId).messageFacts,facts)
  h.failDetails(false);h.current({...edited,senderOpenDingTalkId:'foreign-author'})
  await assert.rejects(h.receive(edited),{code:'DINGTALK_MESSAGE_REVISION_IDENTITY_INVALID'})
  h.current({...edited,groupId:'foreign-room'});await assert.rejects(h.receive(edited),/dws_message_identity_mismatch/)
  assert.equal(await readFile(h.ingressFile,'utf8'),before);assert.deepEqual(h.channels.groupContext(h.identity.sessionId).messageFacts,facts)
  h.current(edited);h.failDetails(true)
  await h.restart([edited],{deferred:[original]});await eventually(()=>h.plugin.health.conversations?.[0]?.backfill.state==='failed','读取失败保留恢复态',t.signal)
  const failed=JSON.parse(await readFile(h.ingressFile,'utf8'));assert.ok(failed.recoveryFromAt);assert.deepEqual(failed.deferredMessages,[{messageId:original.messageId,occurredAt:original.occurredAt}])
  assert.equal((await h.app.tasks.store.query({kind:'source.list'})).filter(row=>row.messageId==='failed-edit').length,1)
 }finally{h.release();await h.f.close()}
})

test('钉钉原生撤回生成无分诊墓碑，撤权旧来源并阻止旧正文冷恢复复活',{timeout:nativeTestTimeout(90000)},async t=>{
 const events=new Map()
 const h=await defaultDwsEcho(t,'success',{contextWindow:500000,beforeRouter:input=>{
  for(const event of input.events.filter(event=>event.kind==='source.retracted'))events.set(event.id,{conversationId:input.conversationId,event})
 }})
 try{
  h.release();const original={...h.raw,messageId:'recalled',text:'Original authorized request'}
  await h.receive(original);await h.app.tasks.whenIdle()
  const requests=h.f.requests.length
  h.recall(original,{recaller_open_dingtalk_id:'moderator'})
  await eventually(async()=>h.channels.groupContext(h.identity.sessionId).messageFacts.recalled?.retracted&&(await h.app.tasks.store.query({kind:'source.list'})).filter(row=>row.messageId==='recalled').length===2,'撤回墓碑提交',t.signal)
  await h.app.tasks.whenIdle()
  const sources=(await h.app.tasks.store.query({kind:'source.list'})).filter(row=>row.messageId==='recalled').sort((a,b)=>a.version-b.version)
  assert.deepEqual(sources.map(row=>[row.version,row.text,row.authorizationRevoked]),[[1,original.text,true],[2,'[消息已撤回]',true]])
  assert.equal(sources[1].retracted,true);assert.equal(sources[1].routed,true)
  assert.equal((await h.app.tasks.store.query({kind:'triage.pending',conversationId:h.identity.sessionId})).length,0)
  await eventually(()=>events.size===1, 'Router receives the native retraction', t.signal);await h.app.tasks.whenIdle()
  assert.ok(h.f.requests.length>requests)
  assert.equal(events.size,1)
  const {conversationId,event}=[...events.values()][0]
  assert.equal(conversationId,h.identity.sessionId);assert.equal(event.source,undefined);assert.equal(event.sourceId,undefined)
  const moderator=h.channels.identity({...h.input(original),senderId:'moderator'}).principal
  assert.deepEqual(event.retraction,{messageId:original.messageId,originalSourceId:sources[0].sourceId,originalVersion:1,originalActorId:sources[0].actorId,retractedBy:moderator,retractedAt:h.channels.groupContext(h.identity.sessionId).messageFacts.recalled.retraction.retractedAt})
  const requestCount=h.f.requests.length
  assert.equal((await h.receive(original)).reason,'message-retracted')
  h.recall(original,{recaller_open_dingtalk_id:'moderator'})
  await h.receive(original)
  await h.restart([original]);await eventually(()=>h.plugin.health.healthy===true,'撤回后旧历史补拉完成',t.signal);await h.app.tasks.whenIdle()
  assert.deepEqual((await h.app.tasks.store.query({kind:'source.list'})).filter(row=>row.messageId==='recalled').sort((a,b)=>a.version-b.version),sources)
  assert.equal(h.f.requests.length,requestCount);assert.equal(h.sent.length,0)
  const unknown={...original,messageId:'recall-before-original'};h.recall(unknown)
  await eventually(()=>h.channels.groupContext(h.identity.sessionId).messageFacts[unknown.messageId]?.retracted,'先到撤回墓碑',t.signal)
  assert.equal((await h.receive(unknown)).reason,'message-retracted');await h.app.tasks.whenIdle();assert.equal(h.f.requests.length,requestCount)
 }finally{h.release();await h.f.close()}
})

test('撤回在上下文提交后中断，原游标队列冷恢复补齐墓碑并解除已知缺项',{timeout:nativeTestTimeout(90000)},async t=>{
 const h=await defaultDwsEcho(t,'success',{contextWindow:500000})
 try{
  h.release();const original={...h.raw,messageId:'recall-crash',text:'Retain original evidence'}
  await h.receive(original);await h.app.tasks.whenIdle();const requests=h.f.requests.length
  const register=h.channels.registerConversation.bind(h.channels)
  h.channels.registerConversation=async input=>{const result=await register(input);if(input.platformFlags?.retracted)throw Error('fixture crash after context commit');return result}
  const retraction={senderId:'alice',at:new Date().toISOString()}
  await assert.rejects(h.receive({...original,occurredAt:retraction.at,retraction}),/fixture crash after context commit/)
  h.channels.registerConversation=register
  assert.equal(h.channels.groupContext(h.identity.sessionId).messageFacts[original.messageId].retracted,true)
  assert.equal((await h.app.tasks.store.query({kind:'source.list'})).filter(row=>row.messageId===original.messageId).length,1)
  const pending=JSON.parse(await readFile(h.ingressFile,'utf8'));assert.equal(pending.pendingRecalls[0].messageId,original.messageId)
  await h.restart([],{deferred:[original]})
  await eventually(async()=>{
   const state=JSON.parse(await readFile(h.ingressFile,'utf8'))
   return h.plugin.health.healthy===true&&!state.pendingRecalls&&!state.deferredMessages
  },'原撤回墓碑实际落账且空页补拉完成',t.signal);await h.app.tasks.whenIdle()
  const sources=(await h.app.tasks.store.query({kind:'source.list'})).filter(row=>row.messageId===original.messageId)
  assert.equal(sources.length,2);assert.ok(sources.every(row=>row.authorizationRevoked));assert.ok(sources.some(row=>row.version===2&&row.retracted))
  const restored=JSON.parse(await readFile(h.ingressFile,'utf8'));assert.equal(restored.pendingRecalls,undefined);assert.equal(restored.deferredMessages,undefined);assert.equal(restored.firstStartedAt,pending.firstStartedAt)
  await eventually(()=>h.f.requests.length>requests,'Router receives recovered retraction',t.signal);await h.app.tasks.whenIdle();assert.equal(h.sent.length,0)
 }finally{h.release();await h.f.close()}
})

test('待完成撤回固定原恢复界，旧桥接快照和完整空页不得推进水位',async t=>{
 const root=await mkdtemp(join(tmpdir(),'night-recall-ingress-')),paths={mode:'portable',installRoot:root,config:join(root,'data','config'),state:join(root,'data','state'),secrets:join(root,'data','secrets'),workspaces:join(root,'data','workspaces'),cache:join(root,'data','cache')}
 t.after(()=>rm(root,{recursive:true,force:true}))
 const ingress=await openDingtalkIngress(paths,'recall-fixture',{fromAt:'2026-10-01T00:00:00Z'})
 await ingress.completedRange({end:'2026-10-03T00:00:00Z'});const stale=ingress.snapshot()
 const recall={messageId:'recalled-early',senderId:'alice',recallerId:'moderator',occurredAt:'2026-10-02T00:00:00Z'}
 await ingress.recall(recall);await ingress.saveBridgeState({...stale,recoveryFromAt:undefined});await ingress.completedRange({end:'2026-10-04T00:00:00Z'});await ingress.drain()
 const file=dingtalkChannelPaths(paths,'recall-fixture').ingressFile,persisted=JSON.parse(await readFile(file,'utf8'))
 assert.equal(persisted.backfillThroughAt,'2026-10-03T00:00:00Z');assert.equal(persisted.recoveryFromAt,'2026-10-01T23:59:30.000Z');assert.deepEqual(persisted.pendingRecalls,[recall])
 const cold=await openDingtalkIngress(paths,'recall-fixture');assert.equal(cold.snapshot().recoveryFromAt,persisted.recoveryFromAt)
 await cold.recall(recall);await cold.consumed(recall,{retracted:true});await cold.saveBridgeState({...stale,recoveryFromAt:undefined});await cold.completedRange({end:'2026-10-04T00:00:00Z'});await cold.drain()
 const after=JSON.parse(await readFile(file,'utf8'));assert.equal(after.pendingRecalls,undefined);assert.equal(after.backfillThroughAt,'2026-10-04T00:00:00Z');assert.equal(after.firstStartedAt,stale.firstStartedAt)
})

test('群聊和单聊订阅明确消息加撤回，严格绑定会话、原作者与撤回事件',async()=>{
 const {createDwsAdapter}=await import('../packages/dingtalk-core/dws-adapter.js')
 for(const type of ['chat-room','chat']){
  let hooks,args
  const native=createDwsAdapter({enabled:true,profile:'corp:user',runner:{spawn(command,callbacks){args=command;hooks=callbacks;return {done:Promise.resolve(),terminate(){}}}}})
  const binding={conversationId:'bound-room',peerId:'alice'},recalled=[],messages=[]
  const adapter=dingtalkIngressAdapter(native,{conversationType:type,binding},{onRecall:message=>recalled.push(message)})
  const subscription=adapter.startGroupSubscription(binding.conversationId,event=>messages.push(event)),errors=[]
  subscription.lifecycle.on('line-error',error=>errors.push(error.message));hooks.onStderrLine('[event] ready')
  assert.equal(args[args.indexOf('--events')+1],'message,recall');assert.equal(args[args.indexOf('--profile')+1],'corp:user')
  assert.equal(args[args.indexOf(type==='chat'?'--open-dingtalk-id':'--chat-id')+1],type==='chat'?'alice':'bound-room')
  const event={type:type==='chat'?'user_im_message_recall_o2o':'user_im_message_recall_group',conversation_id:'bound-room',message_id:'m1',sender_open_dingtalk_id:'alice',recaller_open_dingtalk_id:'moderator',event_time:Date.now()}
  const emit=event=>hooks.onStdoutLine(JSON.stringify(event))
  emit({...event,conversation_id:'foreign-room'});emit(event)
  assert.equal(recalled.length,1);assert.equal(recalled[0].retraction.senderId,'moderator');assert.equal(recalled[0].senderOpenDingTalkId,'alice');assert.equal(messages.length,0)
  emit({...event,recaller_open_dingtalk_id:''});emit({...event,type:type==='chat'?'user_im_message_recall_group':'user_im_message_recall_o2o'});emit({...event,event_time:'not-a-time'})
  assert.equal(recalled.length,1);assert.equal(errors.length,3);assert.ok(errors.every(code=>code==='DINGTALK_RECALL_IDENTITY_INVALID'))
  if(type==='chat'){emit({...event,sender_open_dingtalk_id:'foreign-peer'});assert.equal(recalled.length,1)}
  subscription.stop()
 }
})

test('撤回尚未提交时，消费旧正文不能清除原游标待完成撤回',{timeout:nativeTestTimeout(90000)},async t=>{
 const h=await defaultDwsEcho(t,'success',{contextWindow:500000})
 try{
  h.release();const original={...h.raw,messageId:'recall-before-context',text:'Original source remains auditable'}
  await h.receive(original);await h.app.tasks.whenIdle();const requests=h.f.requests.length
  const register=h.channels.registerConversation.bind(h.channels)
  h.channels.registerConversation=input=>{if(input.platformFlags?.retracted)throw Error('fixture failure before context commit');return register(input)}
  const retraction={senderId:'alice',at:new Date().toISOString()}
  await assert.rejects(h.receive({...original,occurredAt:retraction.at,retraction}),/fixture failure before context commit/)
  h.channels.registerConversation=register
  await h.receive(original)
  const pending=JSON.parse(await readFile(h.ingressFile,'utf8'));assert.equal(pending.pendingRecalls[0].messageId,original.messageId)
  assert.equal((await h.app.tasks.store.query({kind:'source.list'})).filter(row=>row.messageId===original.messageId).length,1)
  await h.restart([])
  await eventually(()=>h.plugin.health.healthy===true,'旧正文未清除的撤回在冷恢复提交',t.signal);await h.app.tasks.whenIdle()
  const sources=(await h.app.tasks.store.query({kind:'source.list'})).filter(row=>row.messageId===original.messageId)
  assert.equal(sources.length,2);assert.ok(sources.every(row=>row.authorizationRevoked));assert.equal(JSON.parse(await readFile(h.ingressFile,'utf8')).pendingRecalls,undefined)
  await eventually(()=>h.f.requests.length>requests,'Router receives recovered retraction',t.signal);await h.app.tasks.whenIdle();assert.equal(h.sent.length,0)
 }finally{h.release();await h.f.close()}
})

test('DingTalk correction transport verifies native directory DM author and receipt before recall',async t=>{
 const f=await memoryHost(t),calls=[]
 let sender='different-author'
 const runner={cwd:f.root,async run(args){
  if(args.includes('+messages-mget')){
   calls.push('read');assert.equal(args[args.indexOf('--msg-ids')+1],'dm-message')
   return {exitCode:0,stdout:JSON.stringify({complete:true,hasMore:false,failedCount:0,failures:[],foundCount:1,notFoundMessageIds:[],
    messages:[{messageId:'dm-message',conversationId:'directory-dm',senderOpenDingTalkId:sender}]}),stderr:''}
  }
  if(args.includes('+messages-recall')){
   calls.push('recall');assert.equal(args[args.indexOf('--msg-id')+1],'dm-message')
   return {exitCode:0,stdout:JSON.stringify({recallStatus:'SUCCESS'}),stderr:''}
  }
  throw Error('unexpected command in isolated test')
 }}
 await f.host.ctx.plugin({inject:['channels','runtimePaths'],apply:ctx=>applyDws(ctx,pluginConfig('dingtalk-dws',{dingtalk_writes_authorized:true}),pluginDependencies(f,runner))})
 await f.host.ctx.parallel('night/ready',{config:{resident:{taskSessions:{ingressEpoch:'2026-01-01T00:00:00Z'}}},runtime:{},tasks:{isOwnNotification:()=>false,store:fixtureIntakeStore()}})
 const transport=f.host.ctx.channels.transports.get('dingtalk-dws')
 const envelope={channelId:'dingtalk-dws',conversationId:'directory-dm',type:'chat',directRecipient:{accountId:'self',peerId:'other-peer'}}
 const notice={kind:'cross-channel-reply',state:'delivered',payload:{channelDestination:envelope,directRecipient:envelope.directRecipient},receipt:{messageId:'dm-message',conversationId:'directory-dm'}}
 await assert.rejects(transport.readCorrectionTarget(envelope,notice,{messageId:'dm-message'}),/DINGTALK_CORRECTION_AUTHOR_MISMATCH/)
 await assert.rejects(transport.correctMessage(envelope,notice,{action:'edit',messageId:'dm-message',text:'no'}),/DINGTALK_TARGET_NOT_BOUND/)
 await assert.rejects(transport.correctMessage(envelope,{...notice,receipt:{...notice.receipt,conversationId:'not-this-dm'}},{action:'recall',messageId:'dm-message'}),/DINGTALK_TARGET_NOT_BOUND/)
 assert.deepEqual(calls,['read'])
 sender='self'
 assert.equal(await transport.readCorrectionTarget(envelope,notice,{messageId:'dm-message'}),true)
 assert.deepEqual(await transport.correctMessage(envelope,notice,{action:'recall',messageId:'dm-message'}),{messageId:'dm-message',conversationId:'directory-dm',recalled:true})
 assert.deepEqual(calls,['read','read','recall'])
})
