import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createMessageCorrection} from '../src/channels/message-correction.js'

async function fixture(t){
 const stateDirectory=await mkdtemp(join(tmpdir(),'directory-recall-'))
 t.after(()=>rm(stateDirectory,{recursive:true,force:true}))
 const record={id:'notification',kind:'cross-channel-reply',state:'delivered',
  receipt:{messageId:'sent-message',conversationId:'direct-thread'},
  payload:{conversationId:'synthetic-scope',channelDestination:{type:'chat',channelId:'outbound',conversationId:'direct-thread'},
   directRecipient:{accountId:'bot-account',peerId:'person'}}}
 const state={principal:'person',account:'bot-account',confirmed:true,recalled:true}
 const calls=[]
 const transport=identity=>({correctionIdentity:identity,correctMessage(){},readCorrectionTarget(){},directoryDirectRecallNamespace:'dingtalk-dws'})
 const channels={groupContext:group=>group==='ingress'?{type:'chat-room',channelId:'ingress',participants:{requester:state.principal}}:undefined,
  transports:new Map([['ingress',transport(()=>state.account)],['outbound',transport(()=> 'bot-account')]]),
  transportCall:async(method,notification,args)=>{
   assert.equal(notification,record);assert.equal(args.messageId,'sent-message')
   calls.push(method)
   if(method==='readCorrectionTarget')return state.confirmed
   assert.equal(args.action,'recall')
   return {...record.receipt,recalled:state.recalled}
  }}
 const query=async(method,args)=>{
  if(method==='source.get'&&args.sourceId==='original')return state.origin
  if(method==='notification.directory-direct-receipts'){assert.equal(args.accountId,'bot-account');assert.equal(args.peerId,undefined);assert.equal(args.keyword,'catalog');return [record]}
  if(method==='notification.get'&&args.notificationId===record.id)return record
  if(method==='notification.by-message-id'&&args.messageId===record.receipt.messageId)return [record]
  assert.fail('unexpected query '+method)
 }
 const correct=createMessageCorrection({channels,query,stateDirectory,prepareReply:()=>assert.fail('must not resend')})
 const request={source:{groupId:'ingress',actorId:'requester',sourceId:'request',version:1},action:'recall',notificationId:record.id}
 return {record,state,calls,lookup:(options={})=>correct.lookupDirectReceipt({source:request.source,...options}),recall:(options={})=>correct({...request,...options},{},async()=>{})}
}
test('directory DM recalls the exact bot-authored receipt without a subscribed destination and deduplicates retries',async t=>{
 const {recall,calls}=await fixture(t)
 const result=await recall({notificationId:undefined,messageId:'sent-message'})
 assert.deepEqual(result,{state:'recalled',notificationId:'notification'})
 assert.deepEqual(await recall(),result)
 assert.deepEqual(calls,['readCorrectionTarget','correctMessage'])
})
test('directory DM rejects other peers, switched accounts, non-private targets and unbound receipts before contacting provider',async t=>{
 const {recall,calls,state,record}=await fixture(t)
 const mismatch=/CHANNEL_CORRECTION_SOURCE_MISMATCH/
 state.principal='somebody-else';await assert.rejects(recall(),mismatch)
 state.principal='person';state.account='different-account';await assert.rejects(recall(),mismatch)
 state.account='bot-account'
 record.payload.channelDestination.type='chat-room';await assert.rejects(recall(),/CHANNEL_CORRECTION_RECEIPT_MISMATCH/)
 record.payload.channelDestination.type='chat'
 record.receipt.conversationId=undefined;await assert.rejects(recall(),/CHANNEL_CORRECTION_RECEIPT_MISMATCH/)
 record.receipt.conversationId='wrong-thread';await assert.rejects(recall(),/CHANNEL_CORRECTION_RECEIPT_MISMATCH/)
 assert.deepEqual(calls,[])
})
test('sending account owner can recall its own DM addressed to a different peer, from its verified group',async t=>{
 const {state,lookup,recall,calls}=await fixture(t)
 state.principal='bot-account'
 assert.deepEqual(await lookup(),{rows:[]})
 assert.equal((await lookup({keyword:'catalog'})).rows[0].messageId,'sent-message')
 assert.equal((await recall()).state,'recalled')
 assert.deepEqual(calls,['readCorrectionTarget','correctMessage'])
})
test('named private batch covers ordinary replies and previously retracted directory sends',async t=>{
 const stateDirectory=await mkdtemp(join(tmpdir(),'private-batch-recall-'))
 t.after(()=>rm(stateDirectory,{recursive:true,force:true}))
 const old={id:'active',kind:'router-reply',state:'delivered',payload:{conversationId:'dm',sourceId:'original'},receipt:{messageId:'m1',conversationId:'thread'}}
 const other={id:'prior',kind:'cross-channel-reply',state:'delivered',payload:{conversationId:'synthetic',directRecipient:{accountId:'bot',peerId:'person'},channelDestination:{type:'chat',channelId:'dm-channel',conversationId:'thread'}},receipt:{messageId:'m2',conversationId:'thread'}}
 const group={type:'chat-room',channelId:'group',participants:{requester:'bot',guest:'guest'}}
 const dm={type:'chat',channelId:'dm-channel',conversationId:'thread',participants:{recipient:'person'}}
 const transport={correctionIdentity:()=> 'bot',directoryDirectRecallNamespace:'fixture',correctMessage(){},readCorrectionTarget(){}}
 const calls=[]
 const channels={groupContext:id=>id==='group'?group:id==='dm'?dm:undefined,transports:new Map([['group',transport],['dm-channel',transport]]),
  routerDeliveryTargets:()=>[{scopeId:'dm',channelId:'dm-channel',channelName:'Person',conversationId:'thread',conversationType:'chat'}],
  transportCall:async(method,notification,args)=>{calls.push([method,args.messageId]);assert.equal(notification.id,'active');return method==='readCorrectionTarget'?true:{conversationId:'thread',messageId:'m1',recalled:true}}}
 const query=async(method,args)=>{
  if(method==='notification.directory-direct-receipts'){assert.equal(args.scopeId,'dm');assert.equal(args.conversationId,'thread');assert.equal(args.keyword,'catalog');return args.offset?[other]:[old,other]}
  if(method==='notification.private-retraction'){assert.equal(args.scopeId,'dm');return args.messageId==='m2'}
  if(method==='notification.get')return args.notificationId==='active'?old:other
  if(method==='source.get')return {groupId:'dm',actorId:'recipient'}
  assert.fail(method)
 }
 const correct=createMessageCorrection({channels,query,stateDirectory,prepareReply:()=>assert.fail('must not send')})
 const source={groupId:'group',actorId:'requester',sourceId:'incoming',version:1}
 await assert.rejects(correct.lookupDirectReceipt({source:{...source,actorId:'guest'},recipient:'Person',keyword:'catalog'}),/SOURCE_MISMATCH/)
 await assert.rejects(correct.lookupDirectReceipt({source,recipient:'Other',keyword:'catalog'}),/RECIPIENT_UNRESOLVED/)
 const first=await correct.lookupDirectReceipt({source,recipient:'Person',keyword:'catalog',limit:1})
 assert.deepEqual(first.rows.map(x=>[x.notificationId,x.state]),[['active','delivered']]);assert.equal(first.nextOffset,1)
 const second=await correct.lookupDirectReceipt({source,recipient:'Person',keyword:'catalog',limit:1,offset:1})
 assert.deepEqual(second.rows.map(x=>[x.notificationId,x.state]),[['prior','recalled']])
 assert.equal((await correct({source,notificationId:'prior',action:'recall'},{},async()=>{})).state,'recalled')
 assert.equal((await correct({source,notificationId:'active',action:'recall'},{},async()=>{})).state,'recalled')
 assert.equal((await correct.lookupDirectReceipt({source,recipient:'Person',keyword:'catalog'})).rows[0].state,'recalled')
 assert.equal((await correct({source:{...source,sourceId:'next'},notificationId:'active',action:'recall'},{},async()=>{})).state,'recalled')
 assert.deepEqual(calls,[['readCorrectionTarget','m1'],['correctMessage','m1']])
})
test('original requester can undo a send to the wrong peer only with an exact receipt',async t=>{
 const {recall,calls,state,record}=await fixture(t)
 state.principal='actual-requester'
 record.payload.crossChannelRequest={sourceId:'original'}
 state.origin={groupId:'elsewhere',actorId:'requester'}
 await assert.rejects(recall(),/CHANNEL_CORRECTION_SOURCE_MISMATCH/)
 state.origin.groupId='ingress'
 assert.equal((await recall()).state,'recalled')
 assert.deepEqual(calls,['readCorrectionTarget','correctMessage'])
})
test('directory DM does not edit or resend and will not recall without confirmed original identity',async t=>{
 const {recall,calls,state}=await fixture(t)
 await assert.rejects(recall({action:'edit'}),/CHANNEL_CORRECTION_DIRECT_RECALL_ONLY/)
 await assert.rejects(recall({action:'recall-and-resend'}),/CHANNEL_CORRECTION_DIRECT_RECALL_ONLY/)
 state.confirmed=false
 await assert.rejects(recall(),/CHANNEL_CORRECTION_TARGET_UNCONFIRMED/)
 assert.deepEqual(calls,['readCorrectionTarget'])
})
test('directory DM with uncertain platform acknowledgement is not blindly retried',async t=>{
 const {recall,calls,state}=await fixture(t)
 state.recalled=false
 await assert.rejects(recall(),/CHANNEL_CORRECTION_UNCONFIRMED/)
 await assert.rejects(recall(),/CHANNEL_CORRECTION_RECONCILE_REQUIRED/)
 assert.deepEqual(calls,['readCorrectionTarget','correctMessage'])
})
import {residentRouterHost,channelMessage,requestEnvelope} from './fixtures/resident-router-host.js'
import {nativeTestTimeout} from './fixtures/native-lifecycle.js'

test('Router discovers and recalls only an authenticated peer’s own directory DM receipt', {timeout:nativeTestTimeout(30000)}, async t=>{
 const recalled=[]
 let h
 h=await residentRouterHost(t,body=>{
  const event=requestEnvelope(body,'Router \u8bf7\u6c42\uff1a')?.events.find(row=>row.source)
  if(!event)return {text:'Idle'}
  const source=event.source, fix=source.messageId!=='directory-send'
  const last=body.messages.at(-1)?.role==='tool'?h.results.at(-1):undefined
  if(last?.name==='resident_router_settle')return {text:'Done'}
  const identity={sourceId:source.sourceId,messageVersion:source.version}
  if(!last){
   if(!fix)return {tool:'resident_channel_send',args:{eventId:event.id,destination:'person',destinationType:'chat',destinationBy:'id',text:'private initial catalog'}}
   return {tool:'resident_reply_query',args:{directoryDirect:{...identity,keyword:'catalog'}}}
  }
  if(last.name==='resident_reply_query'&&last.result.value?.rows?.length===1&&source.messageId!=='sending-owner-probe')
   return {tool:'resident_router_correct_message',args:{...identity,notificationId:last.result.value.rows[0].notificationId,action:'recall'}}
  return {tool:'resident_router_settle',args:{operationId:'settle:'+event.id,eventIds:[event.id],noTaskDispositions:[{eventId:event.id,sourceQuote:source.text,outcome:fix?'context-only':'handled-inline',reason:'Finished the requested action.'}]}}
 },{config:{globalRouter:true},correctionTransport:{
  directoryDirectRecallNamespace:'dingtalk-dws',correctionIdentity:()=> 'test-bot',
  readCorrectionTarget:async(envelope,_notification,{messageId})=>envelope.conversationId==='native-dm'&&messageId==='visible-1',
  correctMessage:async(envelope,_notification,args)=>{
   recalled.push(args)
   return {messageId:args.messageId,conversationId:envelope.conversationId,recalled:true}
  },
 },readback:envelope=>({messageId:'visible-1',visible:true,conversationId:envelope.conversationId})})
 Object.assign(h.host.ctx.channels.transports.get('resident-fixture'),{resolveRecipient:async()=>({accountId:'test-bot',peerId:'person',conversationId:'native-dm'}),canSend:()=>true})
 await h.receive(channelMessage('directory-send',{text:'Send catalog to the recipient'}));await h.service.whenIdle()
 const [old]=await h.query('notification.list')
 assert.equal(old.state,'delivered');assert.equal(old.receipt.conversationId,'native-dm')
 await h.receive(channelMessage('foreign',{senderId:'different-person',text:'Recall the last catalog message'}));await h.service.whenIdle()
 assert.deepEqual(h.results.filter(r=>r.name==='resident_reply_query').at(-1)?.result.value,{rows:[]})
 assert.equal(recalled.length,0)
 await h.receive(channelMessage('sending-owner-probe',{senderId:'test-bot',text:'Find the catalog that I sent to the other person'}));await h.service.whenIdle()
 const own=h.results.filter(r=>r.name==='resident_reply_query').at(-1)?.result.value.rows
 assert.equal(own?.[0]?.notificationId,old.id)
 assert.equal(recalled.length,0)
 await h.receive(channelMessage('authorized',{senderId:'person',text:'Recall the last catalog message'}));await h.service.whenIdle()
 const rows=h.results.filter(r=>r.name==='resident_reply_query').at(-1)?.result.value.rows
 assert.equal(rows.length,1)
 assert.equal(rows[0].notificationId,old.id)
 assert.equal(rows[0].messageId,'visible-1')
 assert.doesNotMatch(JSON.stringify(rows),/private initial catalog|native-dm|test-bot/)
 assert.equal(h.results.filter(r=>r.name==='resident_router_correct_message').at(-1)?.result.value.state,'recalled')
 assert.deepEqual(recalled,[{action:'recall',messageId:'visible-1',text:undefined}])
 assert.equal(h.sent.length,1)
})
