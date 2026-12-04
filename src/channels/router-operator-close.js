const fail=code=>Object.assign(new Error(code),{code})
const identity=['scope','taskId','completionCommandId']
const revisions=['expectedRequirementRevision','expectedControlRevision','expectedContextRevision','expectedRunSequence','expectedLeaseEpoch']
const key=(value,name)=>typeof value[name]==='string'&&value[name].trim()===value[name]&&value[name].length>0&&value[name].length<=512

// Existing local operator capability only. The caller verifies from the
// original record that there is no identifiable next owner; Host validates
// the exact snapshot and never selects tasks based on a missing field.
export function normalizeHistoricalClose({items,reason,operatorStop}={}){
 if((operatorStop!==undefined&&operatorStop!==true)||!Array.isArray(items)||!items.length||items.length>40||typeof reason!=='string'||!reason.trim()||reason.length>1024
  ||items.some(item=>!item||typeof item!=='object'||Array.isArray(item)||Object.keys(item).length!==identity.length+revisions.length
   ||identity.some(name=>!key(item,name))||revisions.some(name=>!Number.isSafeInteger(item[name])||item[name]<0))
  ||new Set(items.map(item=>item.taskId)).size!==items.length)fail('ROUTER_HISTORICAL_CLOSE_ARGUMENT_INVALID')
 return {reason:reason.trim(),...operatorStop?{operatorStop}:{},items:items.map(item=>Object.fromEntries([...identity,...revisions].map(name=>[name,item[name]])))
  .sort((a,b)=>a.taskId<b.taskId?-1:a.taskId>b.taskId?1:0)}
}
