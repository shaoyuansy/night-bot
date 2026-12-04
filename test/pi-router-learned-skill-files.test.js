import assert from 'node:assert/strict'
import {test} from 'node:test'
import {routerLearnedSkillFiles} from '../src/memory/router-learned-skill-files.js'
import {reportToolEffect,reportedToolEffect} from '../src/runtime/tool-effect-feedback.js'

const root='skills/learned/index.md',path='skills/learned/example/SKILL.md',scope={kind:'bot',id:'a'.repeat(64)}
const marker='NIGHT_LEARNED_SCOPE='+scope.kind+'/'+scope.id+';revision=7;key=example;fingerprint='+'b'.repeat(64)
function create(){
 const agent={id:'router'}
 const exec={agent,callId:'same',signal:new AbortController().signal}
 const current={candidate:{name:'public-example',description:'Use it',locator:{scope,key:'example'}},value:{revision:7,body:'Current vetted guidance',applicability:'Use it',supports:['original'],source:{id:'source'}}}
 const reflection={authorizedSkills:async actor=>{assert.equal(actor,agent);return [current]},skillMarker:()=>marker}
 const memory={host:{get:()=>reflection},scope:async()=>scope}
 return {memory,exec,current}
}

test('native read lists and selects learned Markdown, retaining revocation marker on partial reads',async()=>{
 const {memory,exec}=create()
 const files=routerLearnedSkillFiles(memory,()=>assert.fail('Unexpected mutation'))
 assert.ok(files.matches(path))
 assert.equal(files.matches('skills/data/config/skills/example/SKILL.md'),false)
 const listing=await files.read({path:root},exec)
 assert.match(listing.text,/\[public-example\]\(skills\/learned\/example\/SKILL\.md\)/)
 const read=await files.read({path},exec)
 assert.match(read.text,/name: public-example/)
 assert.match(read.text,/Current vetted guidance/)
 assert.ok(read.text.endsWith('<!-- '+marker+' -->'))
 const partial=await files.read({path,limit:1},exec)
 assert.doesNotMatch(partial.text,/Current vetted guidance/)
 assert.ok(partial.text.endsWith('<!-- '+marker+' -->'))
 await assert.rejects(files.read({path:'skills/learned/private/SKILL.md'},exec),{code:'LEARNED_SKILL_FILE_NOT_FOUND'})
})

test('native edit and write delegate versioned changes with original scope and never duplicate a no-op',async()=>{
 const {memory,exec,current}=create()
 const changes=[]
 const files=routerLearnedSkillFiles(memory,async(args,actor)=>{
  assert.equal(actor.agent,exec.agent)
  changes.push(args)
  if(args.body)current.value.body=args.body
  if(args.description)current.value.applicability=args.description
  current.value.revision++
  return {ok:true,persisted:true}
 })
 const result=await files.edit({path,edits:[{oldText:'Current vetted guidance',newText:'Improved vetted guidance'}]},exec)
 assert.equal(reportedToolEffect(result),'confirmed')
 assert.equal(changes[0].key,'example')
 assert.equal(changes[0].expectedRevision,7)
 assert.equal(changes[0].body,'Improved vetted guidance')
 assert.equal(changes[0].description,undefined)
 assert.match(changes[0].operationId,/^learned-skill-file:/)
 const {text}=await files.read({path},exec)
 const noChange=await files.write({path,content:text},exec)
 assert.match(noChange.text,/No change/)
 assert.equal(changes.length,1)
 await files.write({path,content:text.replace('description: "Use it"','description: "When needed"')},{...exec,callId:'second'})
 assert.equal(changes[1].description,'When needed')
 assert.equal(changes[1].expectedRevision,8)
 assert.equal(changes[1].body,undefined)
 assert.deepEqual(current.value.supports,['original'])
 assert.deepEqual(current.value.source,{id:'source'})
})

test('native learned file writes propagate refusal and reject stale/out-of-scope targets',async()=>{
 const {memory,exec}=create()
 let writes=0
 const files=routerLearnedSkillFiles(memory,async()=>{writes++;return reportToolEffect({ok:false,code:'REFLECTION_REVISION_CONFLICT'},'not-executed')})
 const {text}=await files.read({path},exec)
 await assert.rejects(files.write({path,content:text.replace('Current vetted guidance','Different guidance')},exec),error=>error.code==='REFLECTION_REVISION_CONFLICT'&&reportedToolEffect(error)==='not-executed')
 memory.scope=async()=>({kind:'bot',id:'different'})
 await assert.rejects(files.write({path,content:text},exec),{code:'LEARNED_SKILL_FILE_SCOPE_CHANGED'})
 assert.equal(writes,1)
})
