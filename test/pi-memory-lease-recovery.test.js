import test from 'node:test'
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {mkdir,mkdtemp,readdir,readFile,rm,writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath} from 'node:url'
import {acquireLock,isLockStagingName} from '../src/runtime/files.js'

async function temporary(t){
  const root=await mkdtemp(join(tmpdir(),'night-memory-lease-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  return root
}
function run(t,args,options={}){
  const child=spawn(process.execPath,args,{stdio:['ignore','pipe','pipe'],...options})
  let stdout='',stderr=''
  const exit=once(child,'close')
  child.stdout.setEncoding('utf8').on('data',chunk=>stdout+=chunk)
  child.stderr.setEncoding('utf8').on('data',chunk=>stderr+=chunk)
  t.after(async()=>{if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');await exit})
  return {child,exit,stdout:()=>stdout,stderr:()=>stderr}
}
const lockModule=new URL('../src/runtime/files.js',import.meta.url).href
function producer(t,path,phase){
  const processCode=`
    const {createRequire,syncBuiltinESMExports}=await import('node:module');
    if(process.argv[2]==='before'){
      const promises=createRequire(process.cwd()+'/test.cjs')('node:fs/promises');
      promises.link=async()=>{process.stdout.write('READY\\n');await new Promise(()=>setInterval(()=>{},1000))};
      syncBuiltinESMExports();
    }
    const {acquireLock}=await import(${JSON.stringify(lockModule)});
    await acquireLock(process.argv[1],{atomicOwner:true,timeoutMs:0});
    process.stdout.write('READY\\n');
    setInterval(()=>{},1000);
  `
  return run(t,['--input-type=module','-e',processCode,path,phase])
}
async function ready(proc){
  const signal=(async()=>{for await(const chunk of proc.child.stdout){if(String(chunk).includes('READY'))return true}return false})()
  assert.equal(await Promise.race([signal,proc.exit.then(()=>false)]),true,proc.stderr())
}

test('process killed before memory lease publication leaves only a stage; the next process can acquire', {timeout:15000}, async t=>{
  const root=await temporary(t),path=join(root,'.lock'),first=producer(t,path,'before')
  await ready(first)
  assert.equal((await readdir(root)).filter(isLockStagingName).length,1)
  assert.equal((await readdir(root)).includes('.lock'),false)
  first.child.kill('SIGKILL');await first.exit
  const second=producer(t,path,'after');await ready(second)
  assert.equal(JSON.parse(await readFile(path,'utf8')).pid,second.child.pid)
})

test('published memory lease blocks a live competitor and is recoverable after owner exits', {timeout:15000}, async t=>{
  const root=await temporary(t),path=join(root,'.lock'),first=producer(t,path,'after')
  await ready(first)
  await assert.rejects(acquireLock(path,{atomicOwner:true,timeoutMs:0}),{code:'NIGHT_DATA_IN_USE'})
  first.child.kill('SIGKILL');await first.exit
  const release=await acquireLock(path,{atomicOwner:true,timeoutMs:0});await release()
  assert.deepEqual(await readdir(root),[])
})

test('CLI surfaces the original shared memory startup error and preserves unknown legacy lease', {timeout:20000}, async t=>{
  const root=await temporary(t),config=join(root,'config.json'),path=join(root,'data','memory','v2','bot','.lock')
  await mkdir(path,{recursive:true});await writeFile(join(path,'.write-legacy'),'synthetic private marker')
  await writeFile(config,JSON.stringify({installRoot:root,dataDir:'data',model:{provider:'openai',model:'gpt-4.1'},providers:{openai:{apiKeyEnv:'NIGHT_TEST_KEY'}},skillWatch:false,credentialsWatch:false,channelPlugins:[],resident:{taskSessions:{instanceId:'memory-lease-test',ownerActorId:'fixture',webActorId:'fixture',ingressEpoch:new Date().toISOString(),initialize:true}}}))
  const proc=run(t,[fileURLToPath(new URL('../bin/night-bot.js',import.meta.url)),config],{env:{...process.env,NIGHT_TEST_KEY:'synthetic fixture'}})
  assert.deepEqual(await proc.exit,[1,null])
  const output=proc.stdout()+proc.stderr()
  assert.match(output,/NIGHT_BOT_STARTUP_FAILED:memory:NIGHT_LOCK_UNCERTAIN/)
  assert.doesNotMatch(output,/reading 'plugins'|synthetic private marker|synthetic fixture/)
  assert.deepEqual(await readdir(path),['.write-legacy'])
})
