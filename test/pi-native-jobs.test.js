import {test} from 'node:test'
import assert from 'node:assert/strict'
import {Context} from '@deepseek-ai/cordis'
import {createScope} from '../src/native-scope.js'
import NativeJobs from '../src/native-jobs.js'
const deferred=()=>{let resolve;return{promise:new Promise(r=>resolve=r),resolve:v=>resolve(v)}}
async function fixture(t,Impl=NativeJobs,config={}){const ctx=new Context();ctx.logger={warn(){}};new Impl(ctx,{maxConcurrentJobsPerOwner:2,retainBytes:8,settledRetainBytes:3,pumpPollMs:2,...config});t.after(()=>ctx.fiber.dispose());ctx.jobs.attachController('test');return ctx}
async function contract(t,Impl){const ctx=await fixture(t,Impl),events=[];ctx.jobs.events.subscribe({owners:'all'},e=>events.push(e.type));const done=deferred();let face,cancelled;const id=ctx.jobs.start({kind:'shell',label:'one',run:h=>{face=h;h.append('abc');return{done:done.promise,cancel:r=>cancelled=r}}});assert.equal(id,'shell-1');assert.deepEqual(ctx.jobs.readAt(id,0),{chunks:[{at:0,text:'abc'}],next:3,lossy:false});face.append('中文汉字');assert.equal(ctx.jobs.readAt(id,0).lossy,true);const wait=ctx.jobs.wait(id,1000);assert.equal(ctx.jobs.kill(id,undefined,'stop'),'requested');assert.equal(cancelled,'stop');assert.equal(ctx.jobs.get(id).status,'stopping');done.resolve({status:'killed',result:{ok:true},detail:'terminated'});assert.equal((await wait).status,'killed');assert.deepEqual(ctx.jobs.read(id).result,{ok:true});assert.equal(ctx.jobs.read(id).result,undefined);assert.equal(ctx.jobs.kill(id),'already-finished');ctx.jobs.remove(id);assert.deepEqual(ctx.jobs.list(),[]);return events}
test('application jobs preserve output, cancellation, settlement and removal ordering',async t=>{assert.deepEqual(await contract(t,NativeJobs),['registered','output','stopping','settled','output','removed'])})
test('native jobs enforce controller admission, limits and startup rollback',async t=>{const ctx=await fixture(t);const done=deferred(),spec={kind:'x',label:'x',run:()=>({done:done.promise,cancel(){done.resolve({status:'killed'})}})};ctx.jobs.start(spec);ctx.jobs.start(spec);assert.throws(()=>ctx.jobs.start(spec),/limit/);assert.throws(()=>ctx.jobs.start({...spec,kind:''}),/non-empty/);done.resolve({status:'completed'});await ctx.jobs.wait('x-1',1000);assert.throws(()=>ctx.jobs.start({...spec,run(){throw Error('startup')}}),/startup/);assert.equal(ctx.jobs.list().length,2)})
test('native jobs pump final source bytes, retain spill and contain observers',async t=>{const ctx=await fixture(t),done=deferred();let text='a';ctx.jobs.events.subscribe({owners:'all'},()=>{throw Error('observer')});const id=ctx.jobs.start({kind:'pump',label:'pump',output:[{channel:'stdout',read:from=>({text:text.slice(from),nextOffset:text.length,lossy:false,spillPath:'/fixture/spill'})}],run:()=>({done:done.promise,cancel(){done.resolve({status:'killed'})}})});text='abcdef';done.resolve({status:'completed'});await ctx.jobs.wait(id,1000);assert.equal(ctx.jobs.read(id).chunks.map(c=>c.text).join(''),'abcdef');assert.deepEqual(ctx.jobs.get(id).output.spillPaths,['/fixture/spill'])})
test('native jobs wait abort detaches without cancelling producer',async t=>{
 const ctx=await fixture(t)
 for(const timeout of [undefined,1000]){
  const done=deferred();let cancelled=false,settled=false
  const id=ctx.jobs.start({kind:'wait',label:'wait',run:()=>({done:done.promise,cancel(){cancelled=true;done.resolve({status:'killed'})}})})
  const controller=new AbortController(),original=setTimeout,delays=[]
  const timer=t.mock.method(globalThis,'setTimeout',(...args)=>{delays.push(args[1]);return Reflect.apply(original,globalThis,args)})
  const wait=ctx.jobs.wait(id,timeout,undefined,controller.signal).finally(()=>{settled=true});timer.mock.restore()
  assert.deepEqual(delays,timeout===undefined?[]:[timeout])
  await new Promise(resolve=>setImmediate(resolve));assert.equal(settled,false)
  controller.abort();await assert.rejects(wait,/aborted/);assert.equal(cancelled,false)
  assert.equal((await ctx.jobs.wait(id,2)).status,'running')
  for(const invalid of [null,0,-1,NaN,Infinity])await assert.rejects(ctx.jobs.wait(id,invalid),/invalid wait timeout/)
  const joined=ctx.jobs.wait(id,undefined);done.resolve({status:'completed'});assert.equal((await joined).status,'completed')
 }
})
test('owned job ids enforce session access and owner disposal drains production',async t=>{const ctx=await fixture(t),owners=new Map();ctx.provide('agents',{get:id=>owners.get(id)});const ownerCtx=new Context(),owner={id:'owner',ctx:ownerCtx};owners.set(owner.id,owner);const done=deferred();let cancelled=false;const id=ctx.jobs.start({kind:'owned',label:'owned',owner:owner.id,run:()=>({done:done.promise,cancel(){cancelled=true}})});assert.throws(()=>ctx.jobs.get(id),/another session/);assert.throws(()=>ctx.jobs.kill(id,'other'),/another session/);await assert.rejects(ctx.jobs.wait(id,undefined,'other'),/another session/);assert.deepEqual(ctx.jobs.list('other'),[]);let ended=false;const disposal=ownerCtx.fiber.dispose().then(()=>ended=true);await new Promise(r=>setImmediate(r));assert.equal(cancelled,true);assert.equal(ended,false);done.resolve({status:'killed'});await disposal;assert.deepEqual(ctx.jobs.list(owner.id),[])})
test('job starts fail closed without reachable controller',async t=>{const ctx=new Context();ctx.logger={warn(){}};new NativeJobs(ctx);t.after(()=>ctx.fiber.dispose());let ran=false;assert.throws(()=>ctx.jobs.start({kind:'blocked',label:'blocked',run(){ran=true}}),/controller/);assert.equal(ran,false)})
test('scoped controllers and subscriptions serve only their owner composition',async t=>{const ctx=new Context();ctx.logger={warn(){}};new NativeJobs(ctx);t.after(()=>ctx.fiber.dispose());const a={id:'a'},b={id:'b'},sa=createScope(ctx,a),sb=createScope(ctx,b);a.ctx=sa.ctx;b.ctx=sb.ctx;ctx.provide('agents',{get:id=>id==='a'?a:id==='b'?b:undefined});sa.ctx.jobs.attachController('a-controller');const seen=[];sa.ctx.jobs.events.subscribe({owners:'scope'},e=>seen.push(e.type));let ran=false;assert.throws(()=>ctx.jobs.start({kind:'wrong',label:'wrong',owner:'b',run(){ran=true}}),/controller/);assert.equal(ran,false);const done=deferred(),id=ctx.jobs.start({kind:'a',label:'a',owner:'a',run:()=>({done:done.promise,cancel(){done.resolve({status:'killed'})}})});done.resolve({status:'completed'});await ctx.jobs.wait(id,1000,'a');assert.ok(seen.includes('settled'));await sa.dispose();await sb.dispose()})
test('throwing teardown cancellation reports orphan uncertainty and never replays producer',async t=>{
 const ctx=await fixture(t),done=deferred();let starts=0,producerFinished=false
 const events=[];ctx.jobs.events.subscribe({owners:'all'},event=>events.push(event))
 const id=ctx.jobs.start({kind:'orphan',label:'orphan',run(){starts++;return{done:done.promise.then(value=>{producerFinished=true;return value}),cancel(){throw Error('cannot stop')}}}})
 const uncertain=error=>error instanceof AggregateError&&error.errors.some(cause=>cause.message==='NIGHT_JOB_PRODUCER_DRAIN_UNCERTAIN')
 ctx.logger.error=error=>assert.ok(uncertain(error),'teardown may log only the already observed producer uncertainty')
 try{
  await assert.rejects(ctx.jobs.disposeAll(),uncertain);assert.equal(producerFinished,false)
  assert.equal((await ctx.jobs.wait(id,undefined)).status,'failed');assert.throws(()=>ctx.jobs.remove(id),error=>error.code==='NIGHT_JOB_PRODUCER_DRAIN_UNCERTAIN');assert.equal(ctx.jobs.records.has(id),true)
  assert.equal(ctx.jobs.records.get(id).drainUncertain,true)
  const settled=events.find(event=>event.type==='settled');assert.equal(settled.cause,'teardown');assert.equal(settled.job.status,'failed');assert.equal(settled.producerReported,false);assert.match(settled.job.detail,/may be orphaned/)
  done.resolve({status:'completed'});await new Promise(resolve=>setImmediate(resolve));assert.equal(producerFinished,true)
  assert.equal(starts,1);assert.equal(events.filter(event=>event.type==='settled').length,1)
  await assert.rejects(ctx.jobs.disposeAll(),uncertain);assert.equal(ctx.jobs.records.get(id).drainUncertain,true)
  assert.throws(()=>ctx.jobs.start({kind:'late',label:'late',run(){starts++}}),/closing/);assert.equal(starts,1)
 }finally{done.resolve({status:'completed'});await done.promise}
 const early=await fixture(t),earlyDone=deferred();let earlyStarts=0,earlyFinished=false
 early.logger.error=error=>assert.ok(uncertain(error),'only the retained early cancellation uncertainty is expected')
 const normal=early.jobs.start({kind:'normal',label:'settled removable producer',run:()=>({done:Promise.resolve({status:'completed'}),cancel(){}})})
 await new Promise(resolve=>setImmediate(resolve));early.jobs.remove(normal);assert.equal(early.jobs.records.has(normal),false)
 const earlyId=early.jobs.start({kind:'early',label:'reentrant early cancellation',run({id}){earlyStarts++;early.jobs.kill(id,undefined,'during startup');return{done:earlyDone.promise.then(value=>{earlyFinished=true;return value}),cancel(){throw Error('early cancellation failed')}}}})
 try{
  assert.equal(early.jobs.get(earlyId).status,'failed');assert.equal(earlyFinished,false);assert.equal((await early.jobs.wait(earlyId,undefined)).status,'failed');assert.equal(earlyFinished,false);assert.equal(early.jobs.records.get(earlyId).drainUncertain,true)
  assert.throws(()=>early.jobs.remove(earlyId),error=>error.code==='NIGHT_JOB_PRODUCER_DRAIN_UNCERTAIN')
  assert.equal(early.jobs.records.has(earlyId),true);await assert.rejects(early.jobs.disposeAll(),uncertain)
  earlyDone.resolve({status:'killed'});await new Promise(resolve=>setImmediate(resolve));assert.equal(earlyFinished,true)
  assert.throws(()=>early.jobs.remove(earlyId),error=>error.code==='NIGHT_JOB_PRODUCER_DRAIN_UNCERTAIN');assert.equal(earlyStarts,1)
 }finally{earlyDone.resolve({status:'killed'});await earlyDone.promise}
})

test('trusted NativeJobs deadline queue expires waiting jobs and drains cancelled reads without launching more',async t=>{
 const ctx=await fixture(t),blocked=deferred(),timers=[],runs=[],results=[]
 const queue=ctx.jobs.createDeadlineQueue({kind:'read',label:'read-only fixture',concurrency:1,timeoutMs:30,now:()=>100,
  setTimer:fn=>{timers.push(fn);return fn},clearTimer(){}})
 const submit=(id,deadlineAt)=>queue.enqueue(id,{deadlineAt,run:signal=>{runs.push({id,signal});return blocked.promise},
  settle:result=>{results.push({id,...result})}})
 assert.equal(submit('working',130),true)
 assert.equal(submit('working',130),true)
 assert.equal(submit('waiting',130),true)
 assert.equal(submit('already-expired',100),true)
 assert.deepEqual(runs.map(r=>r.id),['working'])
 assert.equal(queue.has('working'),true)
 timers[0]()
 await new Promise(resolve=>setImmediate(resolve))
 assert.ok(runs[0].signal.aborted)
 assert.deepEqual(results,[{id:'already-expired',status:'timed-out'},{id:'working',status:'timed-out'}])
 assert.equal(queue.has('working'),true,'producer exit, not timeout publication, releases its slot')
 await ctx.jobs.disposeAll()
 assert.equal(submit('late',130),false)
 assert.deepEqual(ctx.jobs.list(),[])
 assert.deepEqual(results.at(-1),{id:'waiting',status:'interrupted'})
 blocked.resolve('late result')
 await new Promise(resolve=>setImmediate(resolve))
 assert.equal(results.length,3)
 assert.equal(runs.length,1)
})

test('uncapped trusted deadline jobs neither consume nor inherit ordinary registry slots',async t=>{
 const ctx=await fixture(t,NativeJobs,{maxConcurrentJobsPerOwner:1})
 const gate=deferred(),started=[],settled=[]
 const queue=ctx.jobs.createDeadlineQueue({kind:'trusted',label:'trusted reads',concurrency:Infinity,timeoutMs:30000})
 for(let i=0;i<12;i++)queue.enqueue(String(i),{deadlineAt:Date.now()+30000,run:()=>{started.push(i);return gate.promise},settle:result=>settled.push(result)})
 assert.equal(started.length,12)
 const ordinary={kind:'ordinary',label:'ordinary job',run:()=>({done:gate.promise,cancel(){}})}
 const id=ctx.jobs.start(ordinary);assert.throws(()=>ctx.jobs.start(ordinary),/limit/)
 await queue.close()
 assert.equal(settled.length,12)
 assert.ok(settled.every(row=>row.status==='interrupted'))
 gate.resolve({status:'completed'});await ctx.jobs.wait(id)
})

test('the default ordinary Job cap is fifteen per execution owner',async t=>{
 const ctx=new Context();ctx.logger={warn(){}};new NativeJobs(ctx);t.after(()=>ctx.fiber.dispose())
 const a={id:'owner-a'},b={id:'owner-b'},sa=createScope(ctx,a),sb=createScope(ctx,b)
 a.ctx=sa.ctx;b.ctx=sb.ctx
 ctx.provide('agents',{get:id=>id===a.id?a:id===b.id?b:undefined})
 sa.ctx.jobs.attachController('controller-a');sb.ctx.jobs.attachController('controller-b')
 const done=deferred(),spec={kind:'ordinary',label:'fixture',run:()=>({done:done.promise,cancel(){done.resolve({status:'killed'})}})}
 try{
  for(let i=0;i<15;i++)ctx.jobs.start({...spec,owner:a.id})
  assert.throws(()=>ctx.jobs.start({...spec,owner:a.id}),/limit reached/)
  assert.ok(ctx.jobs.start({...spec,owner:b.id}))
 }finally{done.resolve({status:'completed'});await sa.dispose();await sb.dispose()}
})
