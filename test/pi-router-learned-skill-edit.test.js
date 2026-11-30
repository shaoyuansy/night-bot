import {learnedTemperatureId,readTemperature,resourceTemperature,setResourceTemperature} from '../src/memory/temperature.js'
import {mkdir, readFile, writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'
import {hash} from '../src/memory/format.js'
import {nativeTestTimeout} from './fixtures/native-lifecycle.js'
import {residentRouterHost,channelMessage,requestEnvelope,requestTools} from './fixtures/resident-router-host.js'

test('authenticated channel Router edits a learned Skill through the existing tool without creating a task', {timeout:nativeTestTimeout(90000)},async t=>{
 const key='fixture-repository-check',newKey='fixture-verify-checkout'
 const description='Use before changing a local repository to protect existing edits'
 const instructions='# Verify the checkout\n\nRead the current status, preserve existing changes, and confirm the target branch.'
 const sources=[
  {id:'seed',text:'把在更改前检查本地仓库整理成复用技能。',patch:{key,expectedRevision:0,steps:['先检查本地改动'],reason:'避免覆盖现有改动',applicability:'本地仓库操作'}},
  {id:'edit',text:'调整刚才的技能名称、触发描述和正文，强调核对目标分支并保护已有改动。',patch:{key,newKey,expectedRevision:1,description,body:instructions}},
  {id:'read',text:'核对刚修改的技能。',query:{key:newKey}},
 ]
 const steps=new Map(),outcomes=new Map()
 const h=await residentRouterHost(t,request=>{
  if(!requestTools(request).includes('resident_router_settle'))return {text:'No additional action'}
  const {events}=requestEnvelope(request,'Router 请求：'),event=events.find(item=>item.source)
  const source=event?.source,plan=sources.find(item=>item.id===source?.messageId)
  assert.ok(plan)
  const step=steps.get(plan.id)??0;steps.set(plan.id,step+1)
  if(step===0)return plan.query?{tool:'resident_skill_query',args:plan.query}:{tool:'resident_skill_mutate',args:{action:'upsert',operationId:'fixture:'+plan.id,sourceId:source.sourceId,messageVersion:source.version,sourceQuote:source.text,...plan.patch}}
  if(step===1){
   outcomes.set(plan.id,JSON.parse(request.messages.at(-1).content))
   return {tool:'resident_router_reply',args:{operationId:'reply:'+plan.id,sourceId:source.sourceId,messageVersion:source.version,text:'学习技能维护已结束。'}}
  }
  if(step===2){return {tool:'resident_router_settle',args:{operationId:'settle:'+plan.id,eventIds:events.map(item=>item.id),noTaskDispositions:[{eventId:event.id,outcome:'handled-inline',reason:'直接维护并回读学习技能，不需建任务。',sourceQuote:source.text}]}}
  }
  return {text:'Completed directly'}
 },{strictModelDecisions:true})
 const scope={kind:'bot',id:hash('bot:shared')}
 const ctx=h.host.ctx,store=ctx.memory.store
 let temperatureId
 for(const {id,text}of sources){
  await h.receive(channelMessage(id,{text}));await h.service.whenIdle()
  if(id==='seed'){
   const value=(await ctx.reflection.state(scope)).skills[key]
   temperatureId=learnedTemperatureId(key,value)
   await setResourceTemperature(store,temperatureId,'cold','fixture-cold',async()=>{})
  }
 }
 const renamed=(await ctx.reflection.state(scope)).skills[newKey]
 assert.equal(learnedTemperatureId(newKey,renamed),temperatureId)
 assert.equal(resourceTemperature(await readTemperature(store),temperatureId,[renamed.createdAt]),'cold')
 assert.equal(outcomes.get('seed')?.persisted,true)
 assert.equal(outcomes.get('edit')?.persisted,true)
 assert.equal(outcomes.get('edit')?.previousKey,key)
 assert.equal(outcomes.get('seed')?.generation.creator.name,'skill-creator')
 assert.equal(outcomes.get('edit')?.generation,undefined,'an exact edit does not ask a second model to draft it')
 const edited=outcomes.get('read')?.entries[0]
 assert.equal(edited?.name,newKey)
 assert.equal(edited?.applicability,description)
 assert.equal(edited?.body,instructions)
 assert.equal((await h.host.ctx.reflection.readSkills(scope,{key})).entries.length,0)
 assert.deepEqual(await h.query('task.list'),[])
})

test('Router edits an installed Skill using the inventory identity and revision', {timeout:nativeTestTimeout(90000)},async t=>{
 const key='fixture-installed-review',body='# Review\n\nAdd comments to new columns.'
 let step=0,result
 const h=await residentRouterHost(t,request=>{
  if(!requestTools(request).includes('resident_router_settle'))return {text:'No additional action'}
  const {events}=requestEnvelope(request,'Router 请求：'),event=events.find(item=>item.source),source=event.source
  switch(step++){
   case 0:return {tool:'resident_skill_query',args:{inventory:true,key}}
   case 1:{
    const item=JSON.parse(request.messages.at(-1).content).items.find(x=>x.name===key)
    assert.equal(item.editable,true)
    return {tool:'resident_skill_mutate',args:{action:'upsert',operationId:'installed-edit',installedId:item.id,expectedSha256:item.revision,body}}
   }
   case 2:result=JSON.parse(request.messages.at(-1).content);return {tool:'resident_router_reply',args:{operationId:'installed-reply',sourceId:source.sourceId,messageVersion:source.version,text:'技能维护已结束。'}}
   case 3:return {tool:'resident_router_settle',args:{operationId:'installed-settle',eventIds:events.map(x=>x.id),noTaskDispositions:[{eventId:event.id,outcome:'handled-inline',reason:'直接维护技能',sourceQuote:source.text}]}}
   default:return {text:'Completed directly'}
  }
 },{strictModelDecisions:true})
 const dir=join(h.host.ctx.runtimePaths.skills,key),path=join(dir,'SKILL.md')
 await mkdir(dir,{recursive:true})
 const header=`---\nname: ${key}\ndescription: Review database changes\n---\n`
 await writeFile(path,header+'# Original\n')
 await h.receive(channelMessage('installed-edit',{text:'更新已安装的审查技能，要求新增字段写备注。'}));await h.service.whenIdle()
 assert.equal(result?.persisted,true)
 assert.equal(await readFile(path,'utf8'),header+body+'\n')
})
