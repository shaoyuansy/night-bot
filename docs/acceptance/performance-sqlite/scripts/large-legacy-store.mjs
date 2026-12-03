import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdtemp, open, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openNativeDomains } from '../../../../src/native-domain.js'
import { makeAgentObservation } from '../../../../src/runtime/pi-agent-observation.js'
import { openResidentStore } from '../../../../packages/dingtalk-core/store.js'
import { PERFORMANCE_LEGACY_FILE, PERFORMANCE_SQLITE_FILE } from '../../../../src/runtime/performance-sqlite.js'

const base = Date.parse('2026-11-12T02:00:00Z'), partition = 'bench-0', daily = '2026-11-12'
const oldId = i => i.toString(16).padStart(64, '0')
const observation = i => makeAgentObservation({ ownerId: partition, runId: 'run', entryId: null, spanId: oldId(i),
  kind: 'phase-completed', timestamp: base + i, summary: {phase:'skills', elapsedMs:1, outcome:'completed'} })
const size = path => stat(path).then(result => result.size)
const digest = async path => {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}
const measure = async (label, root, fill, duplicate) => {
  const domains = await openNativeDomains({ root })
  let store, db
  try {
    const start = performance.now()
    store = await openResidentStore(domains)
    const startupMs = performance.now() - start
    await store.whenPerformanceReady()
    const diagnosticsReadyMs = performance.now() - start
    assert.equal(store.listPerformance().diagnostics.available, true)
    if (duplicate) assert.deepEqual(await store.recordAgentObservation({ observation: duplicate }), { created:false })
    if (fill) await store.recordAgentObservation({ observation:observation(100) })
    const path = join(root, PERFORMANCE_SQLITE_FILE)
    db = new DatabaseSync(path)
    const migratedIds = db.prepare('SELECT count(*) AS n FROM observations').get().n
    assert.equal(db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy, 0)
    const samples = []
    for (let i = 0; i < 40; i++) {
      const startWrite = performance.now()
      assert.deepEqual(await store.recordAgentObservation({ observation:observation(1000+i) }), { created:true })
      samples.push(performance.now() - startWrite)
    }
    const walBytes = await size(path+'-wal')
    const startRead = performance.now()
    const matched = store.listPerformance({ sessionId:partition, day:daily })
    const readMs = performance.now()-startRead
    assert.equal(matched.rows[0].phaseMs.skills.sum, fill ? 41 : 40)
    assert.deepEqual(store.listPerformance({ sessionId:'foreign' }).rows, [])
    assert.equal(db.prepare('SELECT count(*) AS n FROM observations').get().n, migratedIds + 40)
    samples.sort((a,b)=>a-b)
    return { label, startupMs, diagnosticsReadyMs, migratedIds, sqlBytes:await size(path), walBytes, writeMedianMs:samples[19], writeP95Ms:samples[37], readMs }
  } finally { db?.close(); await store?.close(); await domains.closeAll() }
}

const small = await mkdtemp(join(tmpdir(),'night-perf-small-')), large = await mkdtemp(join(tmpdir(),'night-perf-large-'))
try {
  const path = join(large, PERFORMANCE_LEGACY_FILE), file = await open(path, 'wx', 0o600)
  const duplicate = observation(1), owners = 6, ids = 450000
  try {
    await file.writeFile('{"unit":{"name":"night_performance","version":1},"global":null,"tables":{"scheduler":{\n')
    for (let owner = 0; owner < owners; owner++) {
      const session = `bench-${owner}`
      await file.writeFile(`${owner?',\n':''}"performance:${session}":{"tasks":[],"performanceProjection":{"observedSince":"2026-11-12T02:00:00.000Z","buckets":{},"sessions":{},"nativeSessions":{"${session}":{"models":{},"tools":{},"seen":[`)
      for (let offset = 0; offset < ids; offset += 10000) {
        const lines = Array.from({length:10000},(_,i)=>`              "${oldId(owner*ids+offset+i)}"`)
        await file.writeFile((offset?',\n':'\n')+lines.join(',\n'))
      }
      if (owner===0) await file.writeFile(',\n'+JSON.stringify(duplicate.eventId))
      await file.writeFile(']}}}}')
    }
    await file.writeFile('}}}\n')
  } finally { await file.close() }
  const legacyBytes=await size(path), before=await digest(path)
  assert.ok(legacyBytes >= 200*1024**2)
  const empty=await measure('small',small,true), full=await measure('large',large,false,duplicate)
  assert.equal(full.migratedIds,owners*ids+1)
  assert.equal(await digest(path),before)
  const domains=await openNativeDomains({root:large});let store
  try {
    // Invalidating the old fixture after import proves restart uses its receipt, not the old file.
    const previous = await open(path,'r+')
    try { await previous.write('!',0) } finally { await previous.close() }
    const start=performance.now()
    store=await openResidentStore(domains)
    const restartMs=performance.now()-start
    assert.equal(store.listPerformance({sessionId:partition,day:daily}).rows[0].phaseMs.skills.sum,40)
    assert.deepEqual(await store.recordAgentObservation({observation:duplicate}),{created:false})
    console.log(JSON.stringify({legacyBytes,empty,full,restartMs,oldFileUnchangedByMigration:true},null,2))
  } finally { await store?.close(); await domains.closeAll() }
} finally { await rm(small,{recursive:true,force:true}); await rm(large,{recursive:true,force:true}) }
