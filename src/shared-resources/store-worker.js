import {parentPort,workerData} from 'node:worker_threads'
import {openSharedResources} from './store.js'
import {sharedFileInput} from './file-input.js'

const cleanError=error=>({message:error.message,code:error.code})
const reply=(id,value)=>parentPort.postMessage({id,value})
const reject=(id,error)=>parentPort.postMessage({id,error:cleanError(error)})
const guards=new Map(),streams=new Map()
const allowed=new Set(['resolveNaturalForward','verifyForwardReceipt','metadataForUpdate','verifyImport','close'])
let store
try{store=openSharedResources(workerData);reply(0,true)}
catch(error){reject(0,error);parentPort.close()}
if(store){
 let queue=Promise.resolve()
 parentPort.on('message',message=>{
  const {id,method,args,guard,cancel}=message
  if(method==='guard'){
   const current=guards.get(id)
   if(!current)return
   guards.delete(id)
   const error=args[0]
   if(error)current.reject(Object.assign(new Error(error.message),{code:error.code}))
   else current.resolve()
   return
  }
  queue=queue.then(async()=>{
   try{
    let value
    if(method==='execute'){
     const [principal,input,options]=args
     const signal=cancel&&{throwIfAborted(){if(Atomics.load(cancel,0)!==0)throw Object.assign(new Error('SHARED_CANCELLED'),{code:'SHARED_CANCELLED'})}}
     signal?.throwIfAborted()
     if(options.bytes!==undefined)options.bytes=Buffer.from(options.bytes)
     if(options.file)options.file=sharedFileInput(options.file.path,signal,options.file.snapshot)
     const output=guard||signal?await store.executeGuarded(principal,input,options,async()=>{
      signal?.throwIfAborted()
      if(guard)await new Promise((resolve,reject)=>{
       guards.set(id,{resolve,reject});parentPort.postMessage({id,guard:true})
      })
      signal?.throwIfAborted()
     }):store.execute(principal,input,options)
     const {file,...rest}=output
     value=file?{...rest,file:{id:output.result.id,version:output.result.version,size:file.size,sha256:file.sha256}}:rest
    }else if(method==='chunk'){
     const [streamId,snapshot]=args
     const chunks=streams.get(streamId)??store.fileSnapshot(snapshot).chunks()
     const step=chunks.next()
     if(step.done)streams.delete(streamId)
     else streams.set(streamId,chunks)
     value=step.value
    }else if(method==='finish'){
     streams.get(args[0])?.return()
     streams.delete(args[0])
    }else if(method==='slice')value=store.fileSnapshot(args[0]).slice(args[1],args[2])
    else if(allowed.has(method))value=store[method](...args)
    else throw new Error('SHARED_INVALID')
    reply(id,value)
    if(method==='close')parentPort.close()
   }catch(error){reject(id,error)}
  })
 })
}
