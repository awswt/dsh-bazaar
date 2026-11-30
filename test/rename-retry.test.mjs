import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { renameWithRetry } from '../lib/util.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/**
 * Windows 的瞬时共享冲突（EPERM/EBUSY/EACCES/ENOTEMPTY）是可重试的，其余错误不是。
 * 这份用例盯三件事，缺一条就等于没测：
 *
 * 1. 可重试的错误**真的会被重试**（注入 rename，前两次抛 EPERM，第三次成功）；
 * 2. 用尽次数后抛的是**原生错误**（code 不变，调用方还能按 code 分支）；
 * 3. 不可重试的错误**立刻抛**（ENOENT 不许被重试掩盖，否则「文件不见了」会被拖成超时）。
 *
 * 反向控制：先把每一个判定函数喂给「本该被抓到」的输入，再断言当前代码没违规。
 * 直接信任正向断言会让「重试循环写坏了」也全绿。
 */

function errorWithCode(code) {
  const error = new Error(`injected ${code}`)
  error.code = code
  return error
}

test('transient refusal is retried and then succeeds', async () => {
  const calls = []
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
  const calls = []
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
    (error) => {
      assert.equal(error.code, 'EPERM')
      return true
    },
  )
  assert.equal(calls.length, 4, 'attempts must be respected, not exceeded')
})

test('non-transient errors are thrown immediately', async () => {
  const calls = []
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
    (error) => {
      assert.equal(error.code, 'ENOENT')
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
  // 反向控制：检查器必须真的抓得到裸调用。
  const clean = 'await renameWithRetry(staging, root)\n'
  const dirty = 'await fs.rename(staging, root)\n'
  const offenders = (source) =>
    source
      .split('\n')
      .map((line, index) => [line, index + 1])
      .filter(([line]) => /(^|[^.\w])fs\.rename\s*\(/.test(line))
  assert.equal(offenders(clean).length, 0)
  assert.equal(offenders(dirty).length, 1, 'the check must catch a bare fs.rename')

  // 正向断言：解压后「换目录」这一步（整棵树 rename，Windows 上最容易被共享冲突打到）
  // 只允许走 renameWithRetry；裸 fs.rename 会让一次解压整包失败。
  const bundle = await fs.readFile(path.join(ROOT, 'lib/bundle.js'), 'utf8')
  assert.deepEqual(offenders(bundle), [], 'lib/bundle.js must not call fs.rename directly')
  assert.match(bundle, /renameWithRetry\(staging, root\)/)
  assert.match(bundle, /renameWithRetry\(sourceRoot, root\)/)
})

test('profile patch 的原子替换也走 renameWithRetry，注入的 io.rename 不被绕过', async () => {
  // 反向控制：裸 io.rename 必须被这条检查抓到（`io` 是 connector-provision 的文件操作注入口，
  // 上面那条只查 `fs.rename`，抓不到 `io.rename`——这正是它能潜伏到偶发红的原因）。
  const offenders = (source) =>
    source
      .split('\n')
      .map((line, index) => [line, index + 1])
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

  const provision = await fs.readFile(path.join(ROOT, 'lib/connector-provision.js'), 'utf8')
  assert.deepEqual(
    offenders(provision),
    [],
    'lib/connector-provision.js must replace the patch atomically through renameWithRetry',
  )
  // 注入点仍然生效：换名走重试循环，但真正执行的 rename 是 `io.rename`（测试可以替换它）。
  assert.match(provision, /renameWithRetry\(tmp, patchPath, \{/)
  assert.match(provision, /rename: typeof io\.rename === 'function' \? io\.rename : undefined/)
})
