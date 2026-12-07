import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {link,mkdtemp,mkdir,rm,symlink,writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import test from 'node:test'
import {verifyDependencyArtifact} from '../src/tasks/dependency-artifact.js'

test('dependency artifact verification rejects files outside the prerequisite, links and oversized input',async t=>{
  const root=await mkdtemp(join(tmpdir(),'dependency-artifact-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const work=join(root,'tasks','prepare','work')
  await mkdir(work,{recursive:true})
  const file=join(work,'sample.txt'),other=join(root,'outside.txt')
  await writeFile(file,'sample')
  await writeFile(other,'outside')
  assert.equal(verifyDependencyArtifact(root,'prepare',file),createHash('sha256').update('sample').digest('hex'))
  assert.equal(verifyDependencyArtifact(root,'wrong-task',file),undefined)
  assert.equal(verifyDependencyArtifact(root,'prepare',other),undefined)
  const hard=join(work,'hard-link')
  await link(other,hard)
  assert.equal(verifyDependencyArtifact(root,'prepare',hard),undefined)
  if(process.platform!=='win32'){
    const soft=join(work,'soft-link')
    await symlink(other,soft)
    assert.equal(verifyDependencyArtifact(root,'prepare',soft),undefined)
  }
  await writeFile(file,Buffer.alloc(1024*1024+1))
  assert.equal(verifyDependencyArtifact(root,'prepare',file),undefined)
})
