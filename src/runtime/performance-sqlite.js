import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { PERFORMANCE_FILTER_FIELDS, projectAgentObservation, projectPerformanceEvent } from '../../packages/dingtalk-core/performance.js'
import { TRACE_GLOBAL_LIMIT, evictTraceEntries, projectSourceTraceStage, traceEntryTime } from './performance-trace.js'

export const PERFORMANCE_SQLITE_FILE = 'night_performance.sqlite'
export const PERFORMANCE_LEGACY_FILE = 'night_performance.json'
export const PERFORMANCE_RESIDENT_ARCHIVE = 'night_performance-resident-backup'
export const PERFORMANCE_RESIDENT_SOURCE = 'resident-json-v2'
export const isLegacyResidentPerformanceRow = (key, row) => key.startsWith('performance:') && row != null
  && Array.isArray(row.tasks) && row.performanceProjection !== undefined

export function residentPerformanceRemainder(row) {
  const { performanceProjection, ...business } = row
  if (business.tasks.length || Object.keys(business).some(name => name !== 'tasks')) return business
}

export function regularPerformanceFile(file) {
  const entry = lstatSync(file, { throwIfNoEntry: false })
  if (entry && (!entry.isFile() || entry.isSymbolicLink())) throw new Error('performance_storage_not_regular_file')
  return Boolean(entry)
}

const parse = row => row && JSON.parse(row.data)
const statements = {
  migrated: 'SELECT 1 FROM migration_receipts WHERE source=?',
  markMigrated: 'INSERT INTO migration_receipts VALUES (?)',
  partition: 'SELECT observed_since FROM partitions WHERE key=?',
  addPartition: 'INSERT INTO partitions VALUES (?,?) ON CONFLICT(key) DO NOTHING',
  observedSince: 'SELECT min(observed_since) AS value FROM partitions',
  legacy: 'SELECT data FROM legacy_sessions WHERE partition=?',
  saveLegacy: 'INSERT INTO legacy_sessions VALUES (?,?) ON CONFLICT(partition) DO UPDATE SET data=excluded.data',
  bucket: 'SELECT data FROM buckets WHERE partition=? AND key=?',
  saveBucket: `INSERT INTO buckets VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(partition,key) DO UPDATE SET
    data=excluded.data,day=excluded.day,sessionId=excluded.sessionId,groupId=excluded.groupId,taskId=excluded.taskId,
    requestId=excluded.requestId,submissionId=excluded.submissionId,runtimeOwner=excluded.runtimeOwner`,
  remember: 'INSERT INTO observations VALUES (?,?,?) ON CONFLICT DO NOTHING',
  span: 'SELECT data FROM spans WHERE partition=? AND owner=? AND kind=? AND id=?',
  saveSpan: `INSERT INTO spans VALUES (?,?,?,?,?,?,?) ON CONFLICT(partition,owner,kind,id) DO UPDATE SET
    run=excluded.run,completed=excluded.completed,data=excluded.data`,
  openSpans: 'SELECT kind,id,data FROM spans WHERE partition=? AND owner=? AND run=? AND completed=0',
  trace: 'SELECT data FROM traces WHERE partition=?',
  traces: 'SELECT data FROM traces WHERE retained>0 ORDER BY (SELECT rowid FROM partitions WHERE key=traces.partition)',
  saveTrace: `INSERT INTO traces VALUES (?,?,?,?) ON CONFLICT(partition) DO UPDATE SET
    retained=excluded.retained,oldest=excluded.oldest,data=excluded.data`,
  countTraces: 'SELECT coalesce(sum(retained),0) AS count FROM traces WHERE retained>0',
  oldestTrace: `SELECT partition,data,retained FROM traces WHERE retained>0 AND partition<>?
    ORDER BY oldest,(SELECT rowid FROM partitions WHERE key=traces.partition) LIMIT 1`,
}

export function openPerformanceDatabase(root) {
  const file = join(root, PERFORMANCE_SQLITE_FILE)
  for (const suffix of ['', '-wal', '-shm', '-journal']) regularPerformanceFile(file + suffix)
  const db = new DatabaseSync(file)
  const transaction = operation => {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = operation()
      db.exec('COMMIT')
      return result
    } catch (cause) {
      if (db.isTransaction) {
        try { db.exec('ROLLBACK') } catch (rollback) { throw new AggregateError([cause, rollback], 'performance_rollback_failed', { cause }) }
      }
      throw cause
    }
  }
  try {
    const version = db.prepare('PRAGMA user_version').get().user_version
    if (version !== 0 && version !== 1) throw new Error('performance_storage_version_mismatch')
    if (db.prepare('PRAGMA journal_mode=WAL').get().journal_mode !== 'wal') throw new Error('performance_wal_unavailable')
    db.exec('PRAGMA synchronous=FULL')
    if (version === 0) transaction(() => db.exec(`
      CREATE TABLE migration_receipts (source TEXT PRIMARY KEY) STRICT;
      CREATE TABLE partitions (key TEXT PRIMARY KEY, observed_since TEXT NOT NULL) STRICT;
      CREATE TABLE legacy_sessions (partition TEXT PRIMARY KEY, data TEXT NOT NULL) STRICT;
      CREATE TABLE buckets (partition TEXT NOT NULL, key TEXT NOT NULL, data TEXT NOT NULL,
        day TEXT NOT NULL, sessionId TEXT NOT NULL, groupId TEXT, taskId TEXT, requestId TEXT, submissionId TEXT, runtimeOwner TEXT,
        PRIMARY KEY (partition,key)) STRICT;
      ${PERFORMANCE_FILTER_FIELDS.map(field => `CREATE INDEX buckets_${field} ON buckets (${field});`).join('\n')}
      CREATE TABLE observations (partition TEXT NOT NULL, owner TEXT NOT NULL, event TEXT NOT NULL,
        PRIMARY KEY (partition,owner,event)) STRICT, WITHOUT ROWID;
      CREATE TABLE spans (partition TEXT NOT NULL, owner TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL,
        run TEXT NOT NULL, completed INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (partition,owner,kind,id)) STRICT, WITHOUT ROWID;
      CREATE INDEX spans_open ON spans (partition,owner,run) WHERE completed=0;
      CREATE TABLE traces (partition TEXT PRIMARY KEY, retained INTEGER NOT NULL, oldest REAL, data TEXT NOT NULL) STRICT;
      CREATE INDEX traces_active ON traces (oldest) WHERE retained>0;
      PRAGMA user_version=1;
    `))
    const sql = Object.fromEntries(Object.entries(statements).map(([key, text]) => [key, db.prepare(text)]))
    const saveBucket = (partition, key, bucket) => sql.saveBucket.run(partition, key, JSON.stringify(bucket), ...PERFORMANCE_FILTER_FIELDS.map(field => bucket[field] ?? null))
    const saveTrace = (partition, trace) => {
      const count = trace.entries.length
      sql.saveTrace.run(partition, count, count ? trace.entries.reduce((oldest, entry) => Math.min(oldest, traceEntryTime(entry)), Infinity) : null, JSON.stringify(trace))
    }
    const nativeSession = (partition, owner) => ({
      remember: event => sql.remember.run(partition, owner, event).changes === 1,
      getSpan: (kind, id) => parse(sql.span.get(partition, owner, kind, id)),
      putSpan: (kind, id, span) => sql.saveSpan.run(partition, owner, kind, id, span.runId, Number(Boolean(span.completed)), JSON.stringify(span)),
      openSpans: run => sql.openSpans.all(partition, owner, run).map(row => [row.kind, row.id, parse(row)]),
    })
    const migrated = source => Boolean(sql.migrated.get(source))
    return {
      close: () => db.close(),
      migrated,
      importLegacy(source, entries) {
        transaction(() => {
          if (migrated(source)) return
          for (const [partition, projection] of entries) {
            if (!sql.addPartition.run(partition, projection.observedSince).changes) continue
            for (const [key, bucket] of Object.entries(projection.buckets)) saveBucket(partition, key, bucket)
            if (Object.keys(projection.sessions).length) sql.saveLegacy.run(partition, JSON.stringify(projection.sessions))
            for (const [owner, { seen, models, tools }] of Object.entries(projection.nativeSessions ?? {})) {
              const session = nativeSession(partition, owner)
              for (const id of seen) session.remember(id)
              for (const [id, model] of Object.entries(models)) session.putSpan('model', id, model)
              for (const [id, tool] of Object.entries(tools)) session.putSpan('tool', id, tool)
            }
            if (projection.trace) saveTrace(partition, projection.trace)
          }
          sql.markMigrated.run(source)
        })
      },
      observedSince: () => sql.observedSince.get().value,
      *buckets(filter = {}) {
        const keys = PERFORMANCE_FILTER_FIELDS.filter(field => filter[field] !== undefined)
        if (keys.some(field => typeof filter[field] !== 'string')) return
        const where = keys.length ? `WHERE ${keys.map(field => `b.${field}=?`).join(' AND ')}` : ''
        const rows = db.prepare(`SELECT b.data FROM buckets b JOIN partitions p ON p.key=b.partition ${where} ORDER BY p.rowid,b.rowid`)
        for (const row of rows.iterate(...keys.map(field => filter[field]))) yield parse(row)
      },
      traces: () => sql.traces.all().map(row => ({ trace: parse(row) })),
      trace: partition => parse(sql.trace.get(partition)),
      legacy: partition => ({ sessions: parse(sql.legacy.get(partition)) ?? {} }),
      apply(partition, batch) {
        return transaction(() => {
          const projection = { observedSince: sql.partition.get(partition)?.observed_since ?? new Date().toISOString(), buckets: {}, sessions: {} }
          const options = { owned: true, loadBucket: key => parse(sql.bucket.get(partition, key)), openNativeSession: owner => nativeSession(partition, owner) }
          let traceLoaded = false, traceChanged = false, legacyLoaded = false, legacyChanged = false
          const results = batch.map(item => {
            if (item.sourceTrace || item.agentObservation) {
              if (!traceLoaded) { projection.trace = parse(sql.trace.get(partition)); traceLoaded = true }
              const project = item.sourceTrace ? projectSourceTraceStage : projectAgentObservation
              const { created } = project(projection, item.input, options)
              traceChanged ||= created
              return { created }
            }
            if (!legacyLoaded) { projection.sessions = parse(sql.legacy.get(partition)) ?? {}; legacyLoaded = true }
            const { created } = projectPerformanceEvent(projection, item.input, options)
            legacyChanged ||= created
            return { created }
          })
          if (!traceChanged && !legacyChanged) return results
          sql.addPartition.run(partition, projection.observedSince)
          if (legacyChanged) sql.saveLegacy.run(partition, JSON.stringify(projection.sessions))
          for (const [key, bucket] of Object.entries(projection.buckets)) saveBucket(partition, key, bucket)
          if (traceChanged) saveTrace(partition, projection.trace)
          let count = sql.countTraces.get().count
          while (count > TRACE_GLOBAL_LIMIT) {
            const oldest = sql.oldestTrace.get(partition)
            if (!oldest) break
            saveTrace(oldest.partition, evictTraceEntries(parse(oldest)))
            count -= oldest.retained
          }
          return results
        })
      },
    }
  } catch (error) {
    db.close()
    throw error
  }
}

function importLegacyJson(root, signal, diagnostics, resident) {
  return new Promise((resolve, reject) => {
    const { NODE_OPTIONS, NODE_V8_COVERAGE, ...env } = process.env
    const child = spawn(process.execPath, [
      '--max-old-space-size=640', fileURLToPath(new URL('./performance-import-worker.js', import.meta.url)), root,
      String(diagnostics), resident?.name ?? '', String(resident?.version ?? 0), String(resident?.count ?? 0),
    ], { stdio: 'ignore', windowsHide: true, env })
    const cancel = () => child.kill('SIGKILL')
    const timeout = setTimeout(cancel, 120_000)
    signal.addEventListener('abort', cancel, { once: true })
    let error
    child.once('error', cause => { error = cause })
    child.once('close', code => {
      clearTimeout(timeout)
      signal.removeEventListener('abort', cancel)
      if (error || code !== 0) reject(error ?? new Error('performance_import_process_failed'))
      else resolve()
    })
    if (signal.aborted) cancel()
  })
}

export async function openPerformanceStore(root, resident, signal) {
  const store = openPerformanceDatabase(root)
  try {
    const needsDiagnostics = !store.migrated('diagnostics-json')
    const needsResident = !store.migrated(PERFORMANCE_RESIDENT_SOURCE)
    const diagnostics = needsDiagnostics && regularPerformanceFile(join(root, PERFORMANCE_LEGACY_FILE))
    const archived = needsResident && resident.archivePresent
    if (needsDiagnostics && !diagnostics) store.importLegacy('diagnostics-json', [])
    if (diagnostics || archived) {
      // On restart the business file may already be compacted but the child
      // may not have committed; its immutable archive remains the input.
      await importLegacyJson(root, signal, diagnostics, archived ? resident : undefined)
      signal.throwIfAborted()
      if (diagnostics && !store.migrated('diagnostics-json') || archived && !store.migrated(PERFORMANCE_RESIDENT_SOURCE)) {
        throw new Error('performance_import_receipt_missing')
      }
    }
    if (needsResident && !archived) store.importLegacy(PERFORMANCE_RESIDENT_SOURCE, [])
    return store
  } catch (error) {
    store.close()
    throw error
  }
}
