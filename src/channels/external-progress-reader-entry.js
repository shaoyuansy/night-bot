import {containsSecret} from '../memory/format.js'

const controller=new AbortController()
process.on('disconnect',()=>controller.abort())
process.on('message',async input=>{
 if(input.cancel){controller.abort();return}
 const {module,options,input:request}=input
 try {
   const {readExternalProgress}=await import(module)
   const result=await readExternalProgress(request,options,{signal:controller.signal})
   const safe=(value,max)=>typeof value==='string'&&value.length<=max&&value.trim()&&!containsSecret(value)
   const response=result?.complete===true&&safe(result.cursor,400)&&safe(result.evidence,1800)
     ?{complete:true,cursor:result.cursor,evidence:result.evidence}:{complete:false}
   if(process.connected)process.send(response,()=>process.disconnect())
 }catch{
   process.exitCode=1
   if(process.connected)process.disconnect()
 }
})
