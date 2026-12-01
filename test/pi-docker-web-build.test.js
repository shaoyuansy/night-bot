import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, stat } from 'node:fs/promises'

const root = new URL('../', import.meta.url)

test('Docker Web build stage includes the shared attachment limits JS and types before compiling', async () => {
  const dockerfile = await readFile(new URL('Dockerfile', root), 'utf8')
  const instructions = dockerfile.split(/\r?\n/).map(line => line.trim())
  const from = instructions.findIndex(line => /^FROM\b.*\bAS build$/i.test(line))
  const build = instructions.findIndex((line, i) => i > from && line === 'RUN pnpm --dir packages/web-console build')
  assert.ok(from >= 0 && build > from)
  const stage = instructions.slice(from + 1, build)
  assert.ok(!stage.some(line => /^FROM\b/i.test(line)), 'compilation must be in the build stage')
  const copied = new Set(stage.flatMap(line => {
    const [instruction, ...paths] = line.split(/\s+/)
    return instruction === 'COPY' && paths.at(-1) === './src/tasks/' ? paths.slice(0, -1) : []
  }))
  const frontEnd = await readFile(new URL('packages/web-console/src/compose-attachments.ts', root), 'utf8')
  const imported = frontEnd.match(/from ['"]\.\.\/\.\.\/\.\.\/(src\/tasks\/material-limits\.js)['"]/)?.[1]
  assert.ok(imported, 'the Web build should use the shared limit')
  for (const path of [imported, imported.replace(/\.js$/, '.d.ts')]) {
    assert.ok((await stat(new URL(path, root))).isFile())
    assert.ok(copied.has(path), `${path} must be available before the Web build runs`)
  }
})
