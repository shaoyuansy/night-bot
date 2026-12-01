import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, open, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createDwsAdapter } from '../packages/dingtalk-core/dws-adapter.js'
import { createNodeDwsRunner } from '../packages/dingtalk-core/dws-runner.js'
import { createTaskArtifactFiles } from '../packages/dingtalk-core/task-artifact-files.js'
import { MAX_TASK_ATTACHMENT_BYTES, MAX_TASK_ATTACHMENT_INLINE_BYTES, TASK_ATTACHMENT_TIMEOUT_MS } from '../src/tasks/material-limits.js'
import { openSharedResources } from '../src/shared-resources/store.js'
import { sharedFileInput } from '../src/shared-resources/file-input.js'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

test('600 秒后台补取按原件接收恰好 200 MiB；超限拒绝且不扩大图片预览预算', async t => {
  assert.equal(MAX_TASK_ATTACHMENT_BYTES, 200 * 1024 * 1024)
  assert.equal(TASK_ATTACHMENT_TIMEOUT_MS, 600_000)
  const cwd = await mkdtemp(path.join(tmpdir(), 'task-resource-limits-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const signal = new AbortController().signal
  let size = MAX_TASK_ATTACHMENT_BYTES, inlineOnly = false
  const adapter = createDwsAdapter({ enabled: true, runner: { cwd, async run(args, options) {
    assert.equal(options.signal.aborted, false)
    assert.equal(options.timeoutMs, inlineOnly ? undefined : 600_000)
    const localPath = path.join(args.at(-1), 'report.xlsx')
    const file = await open(path.join(cwd, localPath), 'w')
    try { await file.truncate(size) } finally { await file.close() }
    return { exitCode: 0, stdout: JSON.stringify({ localPath, sizeBytes: size }) }
  } } })
  const download = () => adapter.readMessageResource('group', 'message', { type: 'fileId', resourceId: 'file' }, { signal, inlineOnly })
  const result = await download()
  assert.equal(result.file.data.byteLength, size)
  assert.equal(result.file.mediaType, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  assert.equal(result.text, undefined)
  size++
  await assert.rejects(download, /dws_resource_size_invalid/u)
  inlineOnly = true
  size = MAX_TASK_ATTACHMENT_INLINE_BYTES + 1
  await assert.rejects(download, /dws_resource_size_invalid/u)
  assert.deepEqual(await readdir(cwd), [])
})

test('DWS 下载期间超过自动上限会终止真实子进程；明确保存不受该上限限制', {timeout: 15000}, async t => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'nb-attachment-inflight-'))
  t.after(() => rm(cwd, {recursive:true, force:true}))
  await writeFile(path.join(cwd, 'fake-dws.cjs'), `
    const fs = require('node:fs')
    const path = require('node:path')
    const [dir, size, type] = process.argv.slice(2)
    const partial = path.join(dir, '.report.part-1')
    const final = path.join(dir, 'report.bin')
    fs.writeFileSync(partial, 'initial')
    setTimeout(() => {
      fs.truncateSync(partial, Number(size))
      fs.writeFileSync(type + '.limit-crossed', '')
      setTimeout(() => {
        fs.renameSync(partial, final)
        fs.writeFileSync(type + '.finished', '')
        console.log(JSON.stringify({localPath:final,sizeBytes:Number(size)}))
      }, 700)
    }, 100)
  `)
  const child = createNodeDwsRunner({cwd, executable:process.execPath})
  const size = MAX_TASK_ATTACHMENT_BYTES + 1
  const adapter = createDwsAdapter({enabled:true, runner:{
    cwd,
    run(args, options) {
      return child.run(['fake-dws.cjs', args.at(-1), String(size), args[args.indexOf('--resource-id')+1]], options)
    },
  }})
  const resource = {type:'fileId', resourceId:'automatic'}
  await assert.rejects(adapter.readMessageResource('group', 'message', resource), /dws_resource_size_invalid/u)
  assert.deepEqual(await readdir(cwd).then(files=>files.sort()), ['automatic.limit-crossed','fake-dws.cjs'])
  const result = await adapter.readMessageResource('group', 'message', {...resource,resourceId:'explicit'}, {
    saveFile:async (metadata, chunks)=>{
      let total = 0
      for await (const chunk of chunks) total += chunk.length
      assert.equal(metadata.size, size)
      return {total}
    },
  })
  assert.deepEqual(result,{savedFile:{total:size},complete:true})
  assert.deepEqual(await readdir(cwd).then(files=>files.sort()), ['automatic.limit-crossed','explicit.finished','explicit.limit-crossed','fake-dws.cjs'])
})

test('知识库分块保存和转发超过旧 200 MiB 上限的完整原件，不提高普通任务产物上限', async t => {
  const cwd=await mkdtemp(path.join(tmpdir(),'kb-resource-limits-'))
  t.after(()=>rm(cwd,{recursive:true,force:true}))
  const size=200*1024*1024+1, input=path.join(cwd,'reference.bin'), dbPath=path.join(cwd,'kb.sqlite')
  const sourceFile=await open(input,'wx',0o600)
  try {
    await sourceFile.truncate(size)
    await sourceFile.write(Buffer.from([0x5a]),0,1,size-1)
  } finally { await sourceFile.close() }
  const artifactFiles=createTaskArtifactFiles({root:path.join(cwd,'artifacts'),maxSharedFileBytes:Number.MAX_SAFE_INTEGER})
  const platformSource={sessionId:'session',sourceId:'web:source',requestId:'req',groupId:'g',messageId:'m',messageVersion:1}
  const repository=openSharedResources({dbPath,instanceId:'limit-fixture'})
  const principal={actorId:'test',conversationId:'local'}
  const args={action:'import',name:'Large reference',indexPath:['test'],fileName:'reference.bin'}
  const context={source:{kind:'fixture'},operation:'publish-file'}
  const collected=sharedFileInput(input)
  try{
    const {result}=repository.execute(principal,args,{...context,file:collected})
    assert.equal(repository.verifyImport(result).verified,true)
    const forwarded=repository.execute(principal,{action:'forward',id:result.file.id,version:1},
     {source:context.source,operation:'forward-file',streamFile:true})
    assert.equal(forwarded.bytes,undefined)
    assert.equal(forwarded.file.size,size)
    assert.deepEqual(forwarded.file.slice(size-2,2),Buffer.from([0,0x5a]))
    const artifact=await artifactFiles.registerSharedStream({platformSource,role:'shared-resource',
      fileName:'reference.bin',...forwarded.file})
    assert.equal((await artifactFiles.resolve(artifact)).size,size)
    assert.throws(()=>artifactFiles.describeIdentity({...artifact,role:'artifact'}),{code:'TASK_ARTIFACT_DESCRIPTOR_INVALID'})
    const db=new DatabaseSync(dbPath)
    try{
      const {largest,total}=db.prepare('SELECT max(length(bytes)) AS largest,sum(length(bytes)) AS total FROM shared_file_chunks').get()
      assert.equal(largest,1024*1024);assert.equal(total,size)
    }finally{db.close()}
  }finally{repository.close()}
})

test('旧 SQLite 原件仍可读取；不完整的新流回滚后可用同一操作重试',async t=>{
  const cwd=await mkdtemp(path.join(tmpdir(),'kb-legacy-'))
  t.after(()=>rm(cwd,{recursive:true,force:true}))
  const dbPath=path.join(cwd,'kb.sqlite')
  const repository=openSharedResources({dbPath,instanceId:'legacy-fixture'})
  const principal={actorId:'test',conversationId:'local'},source={kind:'fixture'},operation='publish-file'
  const args={action:'publish',kind:'file',name:'Legacy reference',fileName:'reference.bin'}
  const bytes=Buffer.from('legacy')
  try{
    assert.throws(()=>repository.execute(principal,args,{source,operation,file:{size:7,*chunks(){yield bytes}}}),{code:'SHARED_INTEGRITY'})
    const {result}=repository.execute(principal,args,{source,operation,bytes})
    const db=new DatabaseSync(dbPath)
    try{
      db.exec('DELETE FROM shared_file_payloads; DELETE FROM shared_file_chunks;')
      db.prepare('UPDATE shared_versions SET bytes=? WHERE id=? AND version=1').run(bytes,result.id)
    }finally{db.close()}
    const read={action:'read',id:result.id,version:1}
    assert.deepEqual(repository.execute(principal,read,{source}).bytes,bytes)
    const updated=repository.execute(principal,{action:'update',id:result.id,expectedVersion:1,name:'Moved'},
      {source,operation:'metadata-only',patchExisting:true}).result
    assert.equal(updated.sha256,createHash('sha256').update(bytes).digest('hex'))
    assert.deepEqual(repository.execute(principal,{...read,version:2},{source}).bytes,bytes)
  }finally{repository.close()}
})
