import {checkedTextWithLimit,containsSecret} from './format.js'

// Only committed ledger facts enter this input. No transcript expansion, tool
// argument scraping, or inference of missing evidence from task status.
export function reflectionInput(task,event,executions=[],operations=[],progress,acceptTimestamp,learningSource){
 if(acceptTimestamp){
  executions=executions.filter(row=>acceptTimestamp(row.updatedAt??row.completedAt??row.stageProgress?.recordedAt??row.createdAt))
  operations=operations.filter(row=>acceptTimestamp(row.updatedAt??row.recordedAt??row.createdAt))
 }
 const coverage={truncatedFields:[],omittedCounts:{executions:Math.max(0,executions.length-12),operations:Math.max(0,operations.length-24)},taskContext:'unavailable-version-mismatch'}
 let remaining=24000
 const field=(value,path)=>{
  if(typeof value!=='string'||!value.trim())return
  // Check the entire source before clipping, including secrets beyond the budget.
  const clean=checkedTextWithLimit(value,1024*1024),limit=Math.min(1800,remaining)
  if(clean.length>limit)coverage.truncatedFields.push(path)
  if(!limit)return
  const text=clean.slice(0,limit);remaining-=text.length;return text
 }
 const list=(values,path)=>{
  if(!Array.isArray(values))return
  const selected=values.slice(0,8).map((value,index)=>field(value,path+'.'+index)).filter(Boolean)
  coverage.omittedCounts[path]=values.length-selected.length
  return selected
 }
 const result=event.result??(task.completion?.commandId&&task.completion.commandId===event.commandId?task.completion.result:undefined)
 const completed={id:event.id,kind:'task.completed',summary:field(typeof result==='string'?result:result?.summary,'completion.summary')??'completed',verification:'recorded-task-result-not-independent-verification'}
 const limitations=list(result?.limitations,'completion.limitations'),evidence=list(result?.evidence,'completion.evidence')
 if(limitations)completed.limitations=limitations
 if(evidence)completed.evidence=evidence
 const facts=[completed]
 const sameVersion=['requirementRevision','controlRevision','contextRevision','runSequence'].every(key=>Number.isSafeInteger(event[key])&&event[key]===(task[key]??(key==='contextRevision'?0:undefined)))
 if(sameVersion){
  if(!acceptTimestamp||acceptTimestamp(task.createdAt)){completed.request=field(task.request,'task.request');completed.objective=field(task.objective,'task.objective');completed.requirements=list(task.requirements,'task.requirements')}
  if(!acceptTimestamp||acceptTimestamp(task.currentInput?.receivedAt??task.currentInput?.createdAt??task.currentInput?.recordedAt))completed.latestInstruction=field(task.currentInput?.text,'task.currentInput.text')
  if(learningSource&&learningSource.sourceId===task.currentInput?.sourceId&&learningSource.version===task.currentInput?.messageVersion
     &&typeof learningSource.text==='string'&&(!acceptTimestamp||acceptTimestamp(learningSource.receivedAt))&&!containsSecret(learningSource.text)){
    const summary=field(learningSource.text,'task.learningSource.text')
    if(summary)facts.push({id:'source:'+learningSource.sourceId,kind:'recorded-task-source',summary,verification:'recorded-user-input-not-independent-verification'})
  }
  coverage.taskContext='matching-completion-version'
 }
 for(const row of executions.slice(-12)){
  const progressSummary=!acceptTimestamp||acceptTimestamp(row.stageProgress?.recordedAt)?row.stageProgress?.summary:undefined
  facts.push({id:row.executionId,kind:'execution',status:row.status,summary:field(row.result?.summary??row.error??progressSummary,'execution.'+row.executionId)??''})
 }
 for(const row of operations.slice(-24))facts.push({id:row.operationId??row.id,kind:'operation',status:row.state,tool:row.toolName??row.name??''})
 if(progress&&sameVersion){
  const corrections=(task.supplements??[]).filter(row=>(!acceptTimestamp||acceptTimestamp(row.recordedAt??row.createdAt??row.receivedAt??row.at))&&row.requirementRevision===event.requirementRevision&&Number.isSafeInteger(row.contextRevision)&&row.contextRevision<=event.contextRevision)
  coverage.omittedCounts.supplements=Math.max(0,corrections.length-6)
  for(const row of corrections.slice(-6)){
   if(typeof row.id!=='string'||typeof row.text!=='string'||containsSecret(row.text))continue
   const summary=field(row.text,'task-supplement.'+row.id)
   if(summary)facts.push({id:'supplement:'+row.id,kind:'recorded-task-supplement',contextRevision:row.contextRevision,summary,repeatedInputs:new Set(corrections.map(item=>item.contextRevision)).size>=2,verification:'recorded-user-input-not-independent-verification'})
  }
 }
 if(progress){
  coverage.nativeProgress=progress.coverage
  if(progress.hasMore)coverage.nativeProgress='committed-current-run-partial'
  for(const row of (progress.activities??[]).filter(row=>(!acceptTimestamp||acceptTimestamp(row.at))&&row.kind==='toolResult'&&row.verification==='recorded-tool-result'&&row.isError===true).slice(0,12)){
   if(typeof row.entryId!=='string'||typeof row.textPreview!=='string'||containsSecret(row.textPreview))continue
   const summary=field(row.textPreview,'native-tool.'+row.entryId)
   if(summary)facts.push({id:'native:'+row.entryId,kind:'tool-error',status:'failed',tool:row.toolName,summary,verification:row.verification,...row.truncated?{truncated:true}:{}})
  }
 }
 return {taskId:task.taskId,eventId:event.id,facts,coverage}
}
