import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,open,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createHash} from 'node:crypto'
import {sharedFileInput} from '../src/shared-resources/file-input.js'
import {openAsyncSharedResources} from '../src/shared-resources/async-store.js'

const principal={actorId:'operator',conversationId:'local'}
const source={kind:'fixture'}

test('unlimited KB upload/read leave foreground callbacks runnable; stale authority rolls back the whole publication',async t=>{
 const cwd=await mkdtemp(join(tmpdir(),'kb-worker-'))
 const store=await openAsyncSharedResources({dbPath:join(cwd,'db'),instanceId:'fixture'})
 t.after(async()=>{await store.close();await rm(cwd,{recursive:true,force:true})})
 const size=201*1024*1024+1,path=join(cwd,'large.bin')
 const handle=await open(path,'wx')
 try{
  await handle.truncate(size)
  await handle.write(Buffer.from('X'),0,1,size-1)
 }finally{await handle.close()}
 const request={action:'publish',kind:'file',name:'Large fixture',fileName:'large.bin'}
 const options={source,operation:'large-kb',file:sharedFileInput(path)}
 let pulses=0,admitted=false,result
 const ticker=setInterval(()=>{pulses++},20)
 try{
  await assert.rejects(store.execute(principal,request,{...options,validate(){
   assert.ok(pulses>=3,'upload kept the host event loop free')
   throw Object.assign(new Error('stale'),{code:'SHARED_SOURCE_STALE'})
  }}),{code:'SHARED_SOURCE_STALE'})
  assert.deepEqual((await store.execute(principal,{action:'search',query:'Large fixture'},{source})).result.matches,[])
  ;({result}=await store.execute(principal,request,{...options,validate(){admitted=true}}))
  const beforeRead=pulses
  const {file}=await store.execute(principal,{action:'read',id:result.id,version:1},{source,streamFile:true})
  assert.ok(pulses>beforeRead,'read verification kept the host event loop free')
  assert.equal(file.size,size)
  assert.equal((await file.slice(size-1,1)).toString(),'X')
  const hash=createHash('sha256')
  for await(const chunk of file.chunks())hash.update(chunk)
  assert.equal(hash.digest('hex'),file.sha256)
 }finally{clearInterval(ticker)}
 assert.ok(admitted)
 assert.equal(result.size,size)
})

test('cancelling a validated upload rolls back and releases the worker',async t=>{
 const cwd=await mkdtemp(join(tmpdir(),'kb-worker-cancel-'))
 const store=await openAsyncSharedResources({dbPath:join(cwd,'db'),instanceId:'fixture'})
 t.after(async()=>{await store.close();await rm(cwd,{recursive:true,force:true})})
 const request={action:'publish',kind:'file',name:'cancel fixture',fileName:'data.txt'}
 const options={source,operation:'cancel-kb',bytes:Buffer.from('original')}
 const cancel=new AbortController()
 await assert.rejects(store.execute(principal,request,{...options,signal:cancel.signal,validate(){cancel.abort()}}),{code:'SHARED_CANCELLED'})
 const next=await store.execute(principal,request,options)
 assert.equal(next.duplicate,undefined)
 assert.equal(next.result.size,8)
 const {file}=await store.execute(principal,{action:'read',id:next.result.id,version:1},{source,streamFile:true})
 for await(const chunk of file.chunks()){assert.equal(Buffer.from(chunk).toString(),'original');break}
 assert.equal((await store.execute(principal,{action:'search',query:'cancel fixture'},{source})).result.matches.length,1)
})
