import {reportToolEffect} from '../runtime/tool-effect-feedback.js'
export function memoryToolFailure(error,{mutation=true,fallback='MEMORY_OPERATION_FAILED',readTool='memory_read'}={}){
 const code=error.code??fallback
 const result={ok:false,code,...error.committed?{committed:error.committed}:{}}
 if(code==='MEMORY_REVISION_CONFLICT'&&error.committed===undefined)return reportToolEffect({...result,executionEffect:'not-executed',next:'Read the current entry with '+readTool+' before deciding whether to make the change.'},'not-executed')
 if(error.committed===true)return reportToolEffect({...result,executionEffect:'confirmed',next:'The memory write committed; reread the entry before taking any further action.'},'confirmed')
 return reportToolEffect({...result,executionEffect:'unknown',next:mutation?'Read the current entry before retrying a write; do not replay blindly.':'The lookup failed; this is not evidence that the entry is missing.'},'unknown')
}

// Only a verified persistence receipt confirms a resource change.
export function memoryToolResult(result){
 return result?.ok===true&&result.persisted===true?reportToolEffect(result,'confirmed'):result
}
