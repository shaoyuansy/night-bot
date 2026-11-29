import test from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {memoryHost} from './fixtures/memory-host.js'
import {memoryScope} from '../src/memory/scope.js'
import {atomicWrite} from '../src/runtime/files.js'
import {hash} from '../src/memory/format.js'
import {readEvolutionInventory} from '../packages/web-console/server/evolution-inventory.js'

test('upgrade gives an old colliding Skill a usable name without changing its storage identity', async t=>{
 const f=await memoryHost(t),scope=memoryScope({actorId:'host'}),key='work-log-writing'
 const state=await f.host.ctx.reflection.state(scope)
 state.skills[key]={active:true,origin:'router',source:{sessionId:'router',messageId:'im:fixture',actor:scope.actor,quoteSha256:hash('fixture')},revision:1,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString(),applicability:'Custom research workflow',steps:['Use the saved research checklist.'],supports:[]}
 await atomicWrite(join(f.host.ctx.reflection.directory(scope),'state.json'),JSON.stringify(state))
 await f.close();await f.boot()
 const ctx=f.host.ctx,a=await f.agent('collision-review',{actorId:'host'})
 assert.equal((await ctx.skills.get(key,{scope:a.agent})).provider,'filesystem')
 const renamed=await ctx.skills.get(key+'-bot',{scope:a.agent})
 assert.equal(renamed.provider,'learned')
 assert.match(renamed.content,/saved research checklist/)
 assert.doesNotMatch(renamed.content,/im:fixture|name: learned-/)
 const saved=await ctx.reflection.state(scope)
 assert.equal(saved.skills[key].publicName,key+'-bot')
 assert.equal(saved.skills[key].revision,1)
 assert.equal((await ctx.reflection.readSkills(scope,{key:key+'-bot'})).entries[0].key,key)
 const view=await readEvolutionInventory({memory:ctx.memory,reflection:ctx.reflection,binding:{actorId:'host'}})
 assert.equal(view.items.find(row=>row.name===key+'-bot'&&row.origin==='learned').status,'applied')
 await assert.rejects(ctx.reflection.ensureSkillNameAvailable(saved,key),{code:'REFLECTION_SKILL_TARGET_EXISTS'})
 await assert.rejects(ctx.reflection.ensureSkillNameAvailable(saved,key+'-bot'),{code:'REFLECTION_SKILL_TARGET_EXISTS'})
})
