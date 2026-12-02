import {fork} from 'node:child_process'

const unavailable=()=>Object.assign(new Error('External progress reader unavailable'),{code:'ROUTER_PROGRESS_READER_UNAVAILABLE'})

// A registered module (never model-supplied code) owns the whole read, including
// synchronous work. The process must exit before its concurrency slot is reused.
export function readInProgressProcess(reader,input,signal){
 signal.throwIfAborted()
 return new Promise((resolve,reject)=>{
   const child=fork(new URL('./external-progress-reader-entry.js',import.meta.url),[],{
     stdio:['ignore','ignore','ignore','ipc'],execArgv:[],
   })
   let result,killTimer
   const terminate=()=>child.kill('SIGKILL')
   const onAbort=()=>{
     if(child.connected)child.send({cancel:true},()=>{})
     killTimer=setTimeout(terminate,250)
     killTimer.unref()
   }
   signal.addEventListener('abort',onAbort,{once:true})
   child.once('message',value=>{result=value;terminate()})
   child.on('error',()=>{terminate()})
   child.once('close',()=>{
     clearTimeout(killTimer)
     signal.removeEventListener('abort',onAbort)
     if(signal.aborted)reject(signal.reason)
     else if(!result)reject(unavailable())
     else resolve(result)
   })
   child.send({module:reader.module,options:reader.options,input},error=>{if(error)terminate()})
 })
}
