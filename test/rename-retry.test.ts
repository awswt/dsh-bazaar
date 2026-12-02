import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { renameWithRetry } from '../dist/core/util.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function errorWithCode(code: string): Error & { code: string } {
  const error = new Error(`injected ${code}`) as Error & { code: string }
  error.code = code
  return error
}

test('transient refusal is retried and then succeeds', async () => {
  const calls: Array<[string, string]> = []
  const pending = [errorWithCode('EPERM'), errorWithCode('EBUSY')]
  await renameWithRetry('from', 'to', {
    attempts: 6,
    stepMs: 0,
    rename: async (from, to) => {
      calls.push([from, to])
      const next = pending.shift()
      if (next !== undefined) throw next
    },
  })
  assert.equal(calls.length, 3, 'should take exactly three attempts: two refusals + one success')
  assert.deepEqual(calls[0], ['from', 'to'])
})

test('exhausted retries rethrow the native error so callers keep the code', async () => {
  const calls: number[] = []
  await assert.rejects(
    () =>
      renameWithRetry('from', 'to', {
        attempts: 4,
        stepMs: 0,
        rename: async () => {
          calls.push(1)
          throw errorWithCode('EPERM')
        },
      }),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, 'EPERM')
      return true
    },
  )
  assert.equal(calls.length, 4, 'attempts must be respected, not exceeded')
})

test('non-transient errors are thrown immediately', async () => {
  const calls: number[] = []
  await assert.rejects(
    () =>
      renameWithRetry('from', 'to', {
        attempts: 6,
        stepMs: 0,
        rename: async () => {
          calls.push(1)
          throw errorWithCode('ENOENT')
        },
      }),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, 'ENOENT')
      return true
    },
  )
  assert.equal(calls.length, 1, 'ENOENT must not be retried')
})

test('real rename still works through the default path', async () => {
  const dir = path.join(ROOT, '.tmp-rename-retry')
  const from = path.join(dir, 'from.json')
  const to = path.join(dir, 'to.json')
  await fs.rm(dir, { recursive: true, force: true })
  await fs.mkdir(dir, { recursive: true })
  try {
    await fs.writeFile(from, '{"ok":true}\n')
    await renameWithRetry(from, to, { stepMs: 0 })
    assert.equal(await fs.readFile(to, 'utf8'), '{"ok":true}\n')
    await assert.rejects(() => fs.access(from), 'source must be gone after a successful rename')
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('directory promotes go through renameWithRetry, not a bare fs.rename', async () => {
  const clean = 'await renameWithRetry(staging, root)\n'
  const dirty = 'await fs.rename(staging, root)\n'
  const offenders = (source: string) =>
    source
      .split('\n')
      .map((line, index): [string, number] => [line, index + 1])
      .filter(([line]) => /(^|[^.\w])fs\.rename\s*\(/.test(line))
  assert.equal(offenders(clean).length, 0)
  assert.equal(offenders(dirty).length, 1, 'the check must catch a bare fs.rename')

  const bundle = await fs.readFile(path.join(ROOT, 'src/core/bundle.ts'), 'utf8')
  assert.deepEqual(offenders(bundle), [], 'src/core/bundle.ts must not call fs.rename directly')
  assert.match(bundle, /renameWithRetry\(staging, root\)/)
  assert.match(bundle, /renameWithRetry\(sourceRoot, root\)/)
})

test('profile patch 的原子替换也走 renameWithRetry，注入的 io.rename 不被绕过', async () => {
  const offenders = (source: string) =>
    source
      .split('\n')
      .map((line, index): [string, number] => [line, index + 1])
      .filter(([line]) => /(^|[^.\w])io\.rename\s*\(/.test(line) && !/^\s*\/\//.test(line))
  assert.equal(
    offenders('await renameWithRetry(tmp, patchPath, { rename: io.rename })\n').length,
    0,
  )
  assert.equal(
    offenders('await io.rename(tmp, patchPath)\n').length,
    1,
    'the check must catch a bare io.rename',
  )

  const writer = await fs.readFile(path.join(ROOT, 'src/core/patch-writer.ts'), 'utf8')
  assert.deepEqual(
    offenders(writer),
    [],
    'src/core/patch-writer.ts must replace the patch atomically through renameWithRetry',
  )
  assert.match(writer, /renameWithRetry\(tmp, patchPath, \{/)
  assert.match(writer, /rename: typeof io\.rename === 'function' \? io\.rename : undefined/)

  for (const caller of ['src/core/connectors.ts', 'src/core/connector-provision.ts']) {
    const source = await fs.readFile(path.join(ROOT, caller), 'utf8')
    assert.equal(
      /renameWithRetry\(tmp, patchPath/.test(source),
      false,
      `${caller} must not replace the patch itself: the writer owns that step`,
    )
  }
})

test('src/ 里不存在裸 rename，原子替换一律走 renameWithRetry（含反向控制）', async () => {
  const offenders = (source: string) =>
    source
      .split('\n')
      .map((line, index): [string, number] => [line, index + 1])
      .filter(([line]) => /(^|[^.\w])(fs|fsImpl|io)\.rename\s*\(/.test(line))
      .filter(([line]) => !/^\s*(\/\/|\*)/.test(line))
  assert.equal(offenders('await fs.rename(tmp, target)\n').length, 1)
  assert.equal(offenders('await fsImpl.rename(temp, file)\n').length, 1)
  assert.equal(offenders('await io.rename(tmp, patchPath)\n').length, 1)
  assert.equal(offenders('await renameWithRetry(tmp, target)\n').length, 0)
  assert.equal(
    offenders('  rename: typeof io.rename === "function" ? io.rename : undefined,\n').length,
    0,
  )

  const files: string[] = []
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) await walk(full)
      else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) files.push(full)
    }
  }
  await walk(path.join(ROOT, 'src'))
  assert.ok(files.length >= 50, `扫描面过小：${files.length}`)

  const violations: string[] = []
  for (const file of files) {
    const source = await fs.readFile(file, 'utf8')
    for (const [line, number] of offenders(source)) {
      violations.push(
        `${path.relative(ROOT, file).split(path.sep).join('/')}:${number} ${line.trim()}`,
      )
    }
  }
  assert.deepEqual(violations, [], 'these atomic replaces bypass renameWithRetry')
})
