import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import test from 'node:test'
import {createExternalProgressLedger,externalProgressSchema,externalProgressTools} from '../src/channels/router-external-progress.js'

test('task collaborators are stored separately from the requester and next-step owner',async t=>{
 const db=new DatabaseSync(':memory:')
 t.after(()=>db.close())
 db.exec(externalProgressSchema)
 const task={taskId:'task-a',ownerActorId:'requester-a',control:'active',status:'active',requirementRevision:1,controlRevision:0,contextRevision:0,objective:'Original goal'}
 const scope='conversation-a'
 const ledger=createExternalProgressLedger({db,changed:result=>({result}),conversationOf:()=>{},
   taskFor:(id,conversation)=>id===task.taskId&&conversation===scope?task:undefined})
 const tool=externalProgressTools({conversationId:scope,generation:1,current:async()=>{},
   command:async(kind,args,id)=>ledger.command(kind,args,id)}).find(value=>value.name==='resident_progress_follow_up')
 assert.ok(tool.parameters.properties.collaborators)
 const follow=(operationId,change)=>tool.execute({operationId,taskId:task.taskId,taskVersion:[1,0,task.contextRevision],...change})
 const collaborators=[{name:'Helper B',responsibility:'Validate the artifact',actorId:'helper-b'}]
 const nextStep={action:'Check acceptance status',owner:'Operator C',expectedAt:'2026-12-07T09:00:00+08:00',estimated:false}
 await follow('set-next-step',{nextStep})
 assert.equal(ledger.followUp(task,scope).collaborators,undefined)
 assert.deepEqual((await follow('record-collaborator',{collaborators})).collaborators,collaborators)
 assert.equal(ledger.followUp(task,scope).nextStep.owner,'Operator C')
 assert.equal(task.ownerActorId,'requester-a')
 assert.equal(ledger.followUp(task,'unrelated-conversation'),undefined)
 await assert.rejects(follow('invalid',{collaborators:[{name:'Helper B'}]}),{code:'ROUTER_PROGRESS_INVALID'})
 await follow('update-time',{nextStep:{...nextStep,expectedAt:'2026-12-08T09:00:00+08:00'}})
 assert.deepEqual(ledger.followUp(task,scope).collaborators,collaborators)
 task.contextRevision++
 assert.deepEqual(ledger.followUp(task,scope).collaborators,collaborators)
 assert.equal(ledger.followUp({...task,objective:'New goal'},scope).collaborators,undefined)
 await follow('clear-collaborators',{collaborators:[]})
 assert.deepEqual(ledger.followUp(task,scope).collaborators,[])
})
