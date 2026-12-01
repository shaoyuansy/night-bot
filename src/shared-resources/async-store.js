import {Worker} from 'node:worker_threads'

const unavailable=()=>Object.assign(new Error('SHARED_UNAVAILABLE'),{code:'SHARED_UNAVAILABLE'})

/** Own the SQLite connection and bulk hashing in one worker. The main loop
 * retains authority: validate immediately before the worker commits. */
export async function openAsyncSharedResources(options){
 const worker=new Worker(new URL('./store-worker.js',import.meta.url),{workerData:options})
 const pending=new Map()
 let serial=0,failure,closing
 const failed=error=>{
  failure??=error
  for(const call of pending.values())call.reject(failure)
  pending.clear()
  worker.unref()
 }
 worker.on('error',failed)
 worker.on('exit',()=>failed(unavailable()))
 worker.on('message',({id,value,error,guard})=>{
  const call=pending.get(id)
  if(!call)return
  if(guard){
   void Promise.resolve().then(call.validate).then(()=>undefined,error=>({message:String(error?.message??error),code:error?.code}))
    .then(error=>{if(pending.has(id))worker.postMessage({id,method:'guard',args:[error]})}).catch(failed)
   return
  }
  pending.delete(id)
  if(!pending.size)worker.unref()
  if(error)call.reject(Object.assign(new Error(error.message),{code:error.code}))
  else call.resolve(value)
 })
 await new Promise((resolve,reject)=>pending.set(0,{resolve,reject}))
 const invoke=(method,args,{validate,signal}={})=>{
  if(failure||closing&&method!=='close')return Promise.reject(failure??unavailable())
  signal?.throwIfAborted()
  const id=++serial,cancel=signal?new Int32Array(new SharedArrayBuffer(4)):undefined
  const abort=()=>Atomics.store(cancel,0,1)
  signal?.addEventListener('abort',abort,{once:true})
  const result=new Promise((resolve,reject)=>{
   pending.set(id,{resolve,reject,validate})
   worker.ref()
   try{worker.postMessage({id,method,args,guard:!!validate,cancel})}
   catch(error){pending.delete(id);if(!pending.size)worker.unref();reject(error)}
  })
  return result.finally(()=>signal?.removeEventListener('abort',abort))
 }
 async function execute(principal,args,{file,signal=file?.signal,validate,...other}={}){
  if(file&&(!file.path||!file.snapshot))throw Object.assign(new Error('SHARED_INVALID'),{code:'SHARED_INVALID'})
  const result=await invoke('execute',[principal,args,{...other,...file?{file:{path:file.path,snapshot:file.snapshot}}:{}}],{validate,signal})
  if(result.bytes)result.bytes=Buffer.from(result.bytes)
  const snapshot=result.file
  if(snapshot)result.file={size:snapshot.size,sha256:snapshot.sha256,
   async *chunks(){
    const id=++serial
    let done=false
    try{
     for(;;){
      const chunk=await invoke('chunk',[id,snapshot],{signal})
      if(chunk===undefined){done=true;return}
      yield chunk
     }
    }finally{if(!done&&!closing&&!failure)await invoke('finish',[id])}
   },
   async slice(offset,length){return Buffer.from(await invoke('slice',[snapshot,offset,length],{signal}))},
  }
  return result
 }
 return {execute,
  resolveNaturalForward:(...args)=>invoke('resolveNaturalForward',args),
  verifyForwardReceipt:(...args)=>invoke('verifyForwardReceipt',args),
  metadataForUpdate:(...args)=>invoke('metadataForUpdate',args),
  verifyImport:(...args)=>invoke('verifyImport',args),
  close:()=>closing??=(invoke('close',[]).finally(()=>worker.terminate())),
 }
}
