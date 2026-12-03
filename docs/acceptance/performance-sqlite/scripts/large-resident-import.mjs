import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdtemp, open, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openNativeDomains } from '../../../../src/native-domain.js'
import { makeAgentObservation } from '../../../../src/runtime/pi-agent-observation.js'
import { openResidentStore, residentDomainSpec } from '../../../../packages/dingtalk-core/store.js'
import { PERFORMANCE_SQLITE_FILE, PERFORMANCE_RESIDENT_ARCHIVE, PERFORMANCE_RESIDENT_SOURCE } from '../../../../src/runtime/performance-sqlite.js'

const count = Number(process.argv[2] ?? 1_000_000)
const mixed = process.argv[3] === '--mixed'
assert.ok(Number.isSafeInteger(count) && count >= 10_000)
const root = await mkdtemp(join(tmpdir(), 'night-perf-resident-'))
const file = join(root, residentDomainSpec.name + '.json')
const archive = join(root, PERFORMANCE_RESIDENT_ARCHIVE + '.json')
const observation = makeAgentObservation({ownerId:'bench',runId:'run',entryId:null,spanId:'a'.repeat(64),kind:'phase-completed',timestamp:Date.parse('2026-11-12T02:00:00Z'),summary:{phase:'skills',elapsedMs:1,outcome:'completed'}})
const digest = async path => {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}
let domains, store, heartbeat
try {
  const fd = await open(file, 'wx', 0o600)
  try {
    const header = JSON.stringify({ unit: { name: residentDomainSpec.name, version: residentDomainSpec.version }, global: null })
    await fd.writeFile(header.slice(0, -1) + ',"tables":{"scheduler":{"runtime":{"tasks":[]},"performance:bench":{"tasks":[]' + (mixed ? ',"timezone":"UTC"' : '') + ',"performanceProjection":{"observedSince":"2026-11-12T02:00:00.000Z","buckets":{},"sessions":{},"nativeSessions":{"bench":{"models":{},"tools":{},"seen":[')
    for (let offset = 0; offset < count; offset += 10000) {
      const lines = Array.from({ length: Math.min(10000, count - offset) }, (_, i) =>
        JSON.stringify(offset+i===0?observation.eventId:(offset + i).toString(16).padStart(64, '0')))
      await fd.writeFile((offset ? ',' : '') + lines.join(','))
    }
    await fd.writeFile(']}}}}}}}')
  } finally { await fd.close() }
  const legacyBytes=(await stat(file)).size, before = await digest(file)
  domains = await openNativeDomains({ root })
  const start = performance.now()
  store = await openResidentStore(domains)
  const storeReadyMs = performance.now() - start
  assert.equal(store.listPerformance().diagnostics.reason, 'diagnostic-storage-migrating')
  let beats = 0, maxIntervalMs = 0, heartbeatAt = performance.now()
  heartbeat = setInterval(() => {
    const now = performance.now()
    maxIntervalMs = Math.max(maxIntervalMs, now - heartbeatAt)
    heartbeatAt = now
    assert.deepEqual(domains.get(residentDomainSpec.name).table('scheduler').get('runtime').tasks, [])
    beats++
  }, 10)
  await store.subscribe({groupId:'room',responsibility:'business write before migration finished'})
  await store.whenPerformanceReady()
  clearInterval(heartbeat)
  const diagnosticsReadyMs = performance.now() - start
  assert.ok(beats > 0, 'business reads must run while the legacy snapshot is being imported')
  assert.equal(store.listPerformance().diagnostics.available, true)
  const db = new DatabaseSync(join(root, PERFORMANCE_SQLITE_FILE), { readOnly: true })
  try {
    assert.equal(db.prepare('SELECT count(*) AS n FROM observations').get().n, count)
    assert.deepEqual(db.prepare('SELECT source FROM migration_receipts ORDER BY source').all().map(row => row.source),
      ['diagnostics-json', PERFORMANCE_RESIDENT_SOURCE])
  } finally { db.close() }
  assert.deepEqual(await store.recordAgentObservation({observation}),{created:false})
  const writeStarted = performance.now()
  await store.subscribe({groupId:'ordinary-group',responsibility:'ordinary write after import'})
  const businessWriteMs = performance.now()-writeStarted
  const current=JSON.parse(await readFile(file,'utf8'))
  assert.equal(current.tables.groups['ordinary-group'].responsibility,'ordinary write after import')
  assert.equal(current.tables.groups.room.responsibility,'business write before migration finished')
  assert.deepEqual(current.tables.scheduler['performance:bench'], mixed ? {tasks:[],timezone:'UTC'} : undefined)
  assert.equal(await digest(archive), before)
  await store.close()
  await domains.closeAll()
  domains = await openNativeDomains({ root })
  const restartStarted = performance.now()
  store=await openResidentStore(domains);await store.whenPerformanceReady()
  const restartMs=performance.now()-restartStarted
  assert.equal(store.listPerformance().diagnostics.available,true)
  assert.deepEqual(await store.recordAgentObservation({observation}),{created:false})
  assert.equal(domains.get(residentDomainSpec.name).table('groups').get('ordinary-group').responsibility,'ordinary write after import')
  console.log(JSON.stringify({ legacyBytes, compactedBytes:(await stat(file)).size, migrated: count, storeReadyMs,
    diagnosticsReadyMs, beats, maxIntervalMs, businessWriteMs, restartMs, archiveUnchanged: true }, null, 2))
} finally {
  clearInterval(heartbeat)
  await store?.close()
  await domains?.closeAll()
  await rm(root, { recursive: true, force: true })
}
