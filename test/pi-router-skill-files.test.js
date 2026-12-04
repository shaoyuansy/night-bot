import assert from 'node:assert/strict'
import {test} from 'node:test'
import {mkdtemp,mkdir,readFile,writeFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {routerSkillFiles} from '../src/memory/router-skill-files.js'
import {inspectRouterSkills} from '../src/memory/skill-inventory.js'
import {reportedToolEffect} from '../src/runtime/tool-effect-feedback.js'

const filePath='skills/data/config/skills/alpha/SKILL.md'
const frontmatter=(name='alpha')=>'---\nname: '+name+'\ndescription: Demo procedure\n---\n'
async function setup(t){
 const installRoot=await mkdtemp(join(tmpdir(),'router-skill-file-'))
 t.after(()=>rm(installRoot,{force:true,recursive:true}))
 const config=join(installRoot,'data','config'),skills=join(config,'skills')
 const paths={mode:'portable',installRoot,config,skills,state:join(installRoot,'state')}
 const invalidations=[]
 const files=routerSkillFiles({runtimePaths:paths,get:()=>({invalidateCache:()=>invalidations.push(true)})})
 const exec={callId:'skill-test',signal:new AbortController().signal}
 return {paths,files,invalidations,exec}
}

test('Router reads, writes and edits an owned Skill with ordinary Pi file arguments',async t=>{
 const {paths,files,invalidations,exec}=await setup(t)
 assert.ok(files.matches(filePath))
 assert.equal(files.matches('memory/index.md'),false)
 const value=frontmatter()+'Before edit\n'
 await files.write({path:filePath,content:value},exec)
 const target=join(paths.skills,'alpha','SKILL.md')
 assert.equal(await readFile(target,'utf8'),value)
 assert.equal(invalidations.length,1)
 const index=await inspectRouterSkills(paths,[],'alpha')
 assert.equal(index.items[0].filePath,filePath)
 assert.equal(index.items[0].editable,true)
 const observed=await files.read({path:filePath},exec)
 assert.equal(observed.kind,'night-router-skill-file')
 assert.match(observed.text,/^---\nname: alpha[\s\S]+Before edit/m)
 await files.edit({path:filePath,edits:[{oldText:'Before edit',newText:'After edit'}]},exec)
 assert.equal(await readFile(target,'utf8'),frontmatter()+'After edit\n')
 assert.equal(invalidations.length,2)
})

test('Skill file adapters do not cross into other roots or silently change identity',async t=>{
 const {paths,files,invalidations,exec}=await setup(t)
 const target=join(paths.skills,'alpha','SKILL.md')
 await mkdir(join(paths.skills,'alpha'),{recursive:true})
 const value=frontmatter()+'Before edit\n'
 await writeFile(target,value)
 await assert.rejects(files.read({path:'skills/data/config/skills/%2e%2E/other/SKILL.md'},exec),{code:'SKILL_FILE_PATH_INVALID'})
 await assert.rejects(files.write({path:'skills/data/config/settings.md',content:value},exec),{code:'SKILL_FILE_NOT_OWNED'})
 await assert.rejects(files.write({path:filePath,content:frontmatter('beta')+'Other\n'},exec),{code:'SKILL_FILE_NAME_CHANGED'})
 await assert.rejects(files.write({path:filePath,content:'Invalid body without frontmatter'},exec),{code:'SKILL_FILE_FRONTMATTER_INVALID'})
 assert.equal(await readFile(target,'utf8'),value)
 assert.equal(invalidations.length,0)
})

test('A rejected Router validation does not change the skill or invalidate caches',async t=>{
 const {paths,files,invalidations,exec}=await setup(t)
 const before=frontmatter()+'Original\n'
 const committed=await files.write({path:filePath,content:before},exec)
 assert.equal(reportedToolEffect(committed),'confirmed')
 let validates=0
 await assert.rejects(files.edit({path:filePath,edits:[{oldText:'Original',newText:'Changed'}]},exec,async()=>{
  validates++
  throw Object.assign(new Error('stale turn'),{code:'TEST_STALE'})
 }),error=>error.code==='TEST_STALE'&&reportedToolEffect(error)==='not-executed')
 assert.equal(await readFile(join(paths.skills,'alpha','SKILL.md'),'utf8'),before)
 assert.equal(validates,1)
 assert.equal(invalidations.length,1)
})
