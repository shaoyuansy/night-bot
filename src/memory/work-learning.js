/** Reuse committed evidence; eligibility requests model review, not publication. */
export function workLearningCandidate(task,decision,memorySaved){
  if(typeof memorySaved!=='boolean'||task?.status!=='completed'||!task.completion?.commandId||!task.taskId
    ||task.metadata?.internalReview||task.metadata?.progressReassessment||task.metadata?.work?.parentTaskId
    ||decision?.workConclusion!=='achieved'||!decision.evidence?.some(x=>typeof x==='string'&&x.trim()))return
  return {taskId:task.taskId,commandId:task.completion.commandId}
}

/** One tool-free review at a time. Overflow remains available to the daily
 * durable completion scan. Not a new task, timer, or foreground dependency. */
export function createWorkLearningQueue(review,{capacity=8,onError=()=>{}}={}){
  const queued=new Map(),abort=new AbortController()
  let running,active
  return {
    offer(candidate){
      if(!candidate||abort.signal.aborted||active===candidate.commandId||queued.has(candidate.commandId)||queued.size>=capacity)return false
      queued.set(candidate.commandId,candidate)
      running??=Promise.resolve().then(async()=>{try{
        while(queued.size&&!abort.signal.aborted){
          const [id,next]=queued.entries().next().value
          queued.delete(id)
          active=id
          try{await review(next,abort.signal)}catch(error){if(!abort.signal.aborted)onError(error)}
          finally{active=undefined}
        }
      }finally{running=undefined}})
      return true
    },
    async close(){abort.abort();queued.clear();await running},
    async whenIdle(){await running},
  }
}
