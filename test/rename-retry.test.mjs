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
  // 反向控制：裸 io.rename 必须被这条检查抓到（`io` 是 patch 写入口的文件操作注入口，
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

  // 闸在 1.2.12 从 `connector-provision.js` 的闭包里提成了独立模块：
  // `lib/connectors.js` 与 `connector-provision.js` 现在共用同一个写者，
  // 所以换名重试与注入点都在 `lib/patch-writer.js` 里，两处调用方都不再自己换名。
  const writer = await fs.readFile(path.join(ROOT, 'lib/patch-writer.js'), 'utf8')
  assert.deepEqual(
    offenders(writer),
    [],
    'lib/patch-writer.js must replace the patch atomically through renameWithRetry',
  )
  // 注入点仍然生效：换名走重试循环，但真正执行的 rename 是 `io.rename`（测试可以替换它）。
  assert.match(writer, /renameWithRetry\(tmp, patchPath, \{/)
  assert.match(writer, /rename: typeof io\.rename === 'function' \? io\.rename : undefined/)

  // 反向控制：调用方不许把闸抄回去。两处 patch 调用方都只表达「改成什么」。
  for (const caller of ['lib/connectors.js', 'lib/connector-provision.js']) {
    const source = await fs.readFile(path.join(ROOT, caller), 'utf8')
    assert.equal(
      /renameWithRetry\(tmp, patchPath/.test(source),
      false,
      `${caller} must not replace the patch itself: the writer owns that step`,
    )
  }
})

/**
 * 全仓扫描：`lib/` 里任何一次「写临时文件再换名」的原子替换都必须走 `renameWithRetry`。
 *
 * 为什么从「点名两个文件」扩到全目录：裸 `fs.rename` 会在 Windows 上以 `EPERM` 随机失败，
 * 而失败点在原子替换这一步——一次失败就等于这次落盘整份丢掉。此前只守 `bundle.js` 与
 * `connector-provision.js`，于是 `connectors.js` 的 `writePatch` / `saveStore`、
 * `wb-vault.js`、`secret-seal.js`、两个 provider 的 store 与缓存、豆包会话文件、偏好文件
 * 一共十处裸调用全都潜伏着。点名式守卫只能守住写的时候想到的那两个文件。
 */
test('lib/ 里不存在裸 rename，原子替换一律走 renameWithRetry（含反向控制）', async () => {
  // 反向控制：检查器必须抓得到两种裸调用形态（`fs.rename` 与注入式 `io.rename`），
  // 也要抓得到 `fsImpl.rename` 这种换了变量名的同一件事。
  const offenders = (source) =>
    source
      .split('\n')
      .map((line, index) => [line, index + 1])
      .filter(([line]) => /(^|[^.\w])(fs|fsImpl|io)\.rename\s*\(/.test(line))
      .filter(([line]) => !/^\s*(\/\/|\*)/.test(line))
  assert.equal(offenders('await fs.rename(tmp, target)\n').length, 1)
  assert.equal(offenders('await fsImpl.rename(temp, file)\n').length, 1)
  assert.equal(offenders('await io.rename(tmp, patchPath)\n').length, 1)
  assert.equal(offenders('await renameWithRetry(tmp, target)\n').length, 0)
  // 注入点写法：`rename:` 是对象字面量的键，不是调用，不该被误判。
  assert.equal(
    offenders('  rename: typeof io.rename === "function" ? io.rename : undefined,\n').length,
    0,
  )

  const files = []
  const walk = async (dir) => {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) await walk(full)
      else if (entry.name.endsWith('.js')) files.push(full)
    }
  }
  await walk(path.join(ROOT, 'lib'))

  const violations = []
  for (const file of files) {
    // 产物是十片源码拼出来的，扫描源码分片即可；产物里的同一次调用会在构建后同步。
    if (file === path.join(ROOT, 'lib', 'client.js')) continue
    const source = await fs.readFile(file, 'utf8')
    for (const [line, number] of offenders(source)) {
      violations.push(
        `${path.relative(ROOT, file).split(path.sep).join('/')}:${number} ${line.trim()}`,
      )
    }
  }
  assert.deepEqual(violations, [], 'these atomic replaces bypass renameWithRetry')
})
