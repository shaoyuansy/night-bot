export const LOOKUP_TIMEOUT_MS=600_000
export const LOOKUP_LINK_EVIDENCE_BYTES=4*1024

export const lookupTaskReadable=(task,scope,conversationId)=>!!task&&scope===conversationId
 &&!task.archivedAt&&!task.archiveRestoreHold&&!task.archiveRestore?.reviewRequired

/** One opportunity per task per round; reserve a fair share for each first
 * candidate before spending the remainder on tasks with more evidence. */
export function lookupLinkEvidence(groups){
 const queue=groups.filter(group=>group.linkEvidence?.length).map(group=>[...group.linkEvidence])
 const linkEvidence=[];let bytes=2,truncated=groups.some(group=>group.linkEvidenceTruncated===true)
 const size=item=>Buffer.byteLength(JSON.stringify(item))+1
 for(let i=0;i<queue.length;i++){
  const candidates=queue[i],share=Math.floor((LOOKUP_LINK_EVIDENCE_BYTES-bytes)/(queue.length-i))
  const index=candidates.findIndex(item=>size(item)<=share)
  if(index>=0){const [item]=candidates.splice(index,1);linkEvidence.push(item);bytes+=size(item)}
 }
 while(queue.some(list=>list.length))for(const list of queue){
  if(!list.length)continue
  const item=list.shift(),length=size(item)
  if(bytes+length<=LOOKUP_LINK_EVIDENCE_BYTES){bytes+=length;linkEvidence.push(item)}
  else truncated=true
 }
 return {linkEvidence,...truncated?{linkEvidenceTruncated:true}:{}}
}
