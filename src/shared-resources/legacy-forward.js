import {DatabaseSync} from 'node:sqlite'

// Only already-journaled files may reach here. This reader never creates,
// updates or opens a product knowledge service.
export function verifyLegacyForwardReceipt(path,instanceId,operation,{conversationId,sourceId,version,sha256}){
 const fail=()=>{throw Object.assign(new Error('SHARED_HISTORICAL_FORWARD_UNAVAILABLE'),{code:'SHARED_HISTORICAL_FORWARD_UNAVAILABLE'})}
 if(!path)fail()
 const db=new DatabaseSync(path,{readOnly:true})
 try{
  const owner=db.prepare('SELECT instance_id FROM shared_instance LIMIT 2').all()
  if(owner.length!==1||owner[0].instance_id!==instanceId)fail()
  const receipt=db.prepare("SELECT actor,scope,source,result FROM shared_audit WHERE operation=? AND action='forward'").get(operation)
  if(!receipt||receipt.scope!==conversationId)fail()
  const source=JSON.parse(receipt.source),file=JSON.parse(receipt.result)
  if(source.sourceId!==sourceId||source.version!==version||file.sha256!==sha256)fail()
  const saved=db.prepare("SELECT 1 FROM shared_items i JOIN shared_versions v ON v.id=i.id AND v.version=? WHERE i.id=? AND i.kind='file' AND i.withdrawn=0").get(file.version,file.id)
  if(!saved)fail()
  return receipt.actor
 }finally{db.close()}
}
