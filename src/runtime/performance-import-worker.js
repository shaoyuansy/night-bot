import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { performanceProjectionSchema } from '../../packages/dingtalk-core/performance.js'
import { openPerformanceDatabase, PERFORMANCE_LEGACY_FILE, PERFORMANCE_RESIDENT_ARCHIVE, PERFORMANCE_RESIDENT_SOURCE, isLegacyResidentPerformanceRow, regularPerformanceFile } from './performance-sqlite.js'

const documentSchema = (name, version) => z.object({
  unit: z.object({ name: z.literal(name), version: z.literal(version) }),
  tables: z.object({ scheduler: z.record(z.string(), z.unknown()).default({}) }),
})
const rowSchema = z.object({ tasks: z.array(z.never()), performanceProjection: performanceProjectionSchema })

function* projections(rows) {
  for (const [key, row] of Object.entries(rows)) {
    const { performanceProjection } = rowSchema.parse(row)
    if (key.startsWith('performance:')) yield [key, performanceProjection]
  }
}

// Bound the read even if the file grows between stat and read. A rejected
// migration leaves the source and the transaction receipt untouched.
function readLegacy(file) {
  if (!regularPerformanceFile(file)) throw new Error('performance_legacy_file_missing')
  const fd = openSync(file, 'r')
  try {
    const { size, mtimeMs } = fstatSync(fd)
    if (size > 256 * 1024 * 1024) throw new Error('performance_legacy_file_too_large')
    // This is an admission estimate, not a process RSS ceiling. V8's old
    // heap limit does not account for input buffers, SQLite, or native memory.
    if (process.availableMemory() < size * 4 + 64 * 1024 * 1024) throw new Error('performance_legacy_memory_unavailable')
    const bytes = Buffer.allocUnsafe(size + 1)
    let read = 0
    while (read < bytes.length) {
      const size = readSync(fd, bytes, read, Math.min(bytes.length - read, 64 * 1024), null)
      if (!size) break
      read += size
    }
    const after = fstatSync(fd)
    if (read !== size || after.size !== size || after.mtimeMs !== mtimeMs) throw new Error('performance_legacy_file_changed')
    return JSON.parse(bytes.toString('utf8', 0, read))
  } finally { closeSync(fd) }
}
// Filter the resident document before validating individual performance
// rows. Business state remains the native domain's responsibility.
function* residentProjections(rows, expectedCount) {
  let count = 0
  for (const [key, row] of Object.entries(rows)) {
    if (!isLegacyResidentPerformanceRow(key,row)) continue
    yield [key, performanceProjectionSchema.parse(row.performanceProjection)]
    count++
  }
  if (!count || expectedCount && count !== expectedCount) throw new Error('performance_resident_snapshot_changed')
}

const [root, diagnostics, residentName, residentVersion, residentCount] = process.argv.slice(2)
const store = openPerformanceDatabase(root)
try {
  if (diagnostics === 'true') {
    const { tables } = documentSchema('night_performance', 1).parse(readLegacy(join(root, PERFORMANCE_LEGACY_FILE)))
    store.importLegacy('diagnostics-json', projections(tables.scheduler))
  }
  if (residentName) {
    const { tables } = documentSchema(residentName, Number(residentVersion)).parse(readLegacy(join(root, PERFORMANCE_RESIDENT_ARCHIVE + '.json')))
    store.importLegacy(PERFORMANCE_RESIDENT_SOURCE, residentProjections(tables.scheduler, Number(residentCount)))
  }
} finally { store.close() }
