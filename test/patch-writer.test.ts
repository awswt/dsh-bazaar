import assert from 'node:assert/strict'
import { test } from 'node:test'
import { promises as fsPromise } from 'node:fs'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { tempDirSync } from './temp.ts'
import { CODES } from '../dist/provider/errors.js'
import {
  createPatchWriter,
  staleError,
  type PatchWriterFs,
  type PatchWriterOptions,
} from '../dist/core/patch-writer.js'
import type { LoggerLike } from '../dist/types/common.js'

/**
 * 这些用例守的是 `src/core/patch-writer.ts` 的四条承诺，而不是它的实现细节：
 *
 * 1. **串行**：两次并发写不会互相覆盖（这是整层存在的理由）；
 * 2. **版本校验**：落盘前发现文件被别家改过就失败，不覆盖别人的内容；
 * 3. **幂等短路**：`mutate` 返回 `undefined` 时一个字节都不写；
 * 4. **失败不卡队列**：一次写失败之后，后面的写照常落盘。
 *
 * 每条都配了「如果这道闸被拆掉会怎样」的断言（写盘结果、`code`、文件内容），
 * 不是只断返回值——返回值可以改实现而内容不能骗人。
 */

interface MakeWriterOptions {
  dir?: string
  /** `null` 表示**不预建文件**，用来验「patch 还不存在时按空内容起步」。 */
  content?: string | null
  fs?: PatchWriterFs
  logger?: LoggerLike
}

/**
 * 建一个 writer 与它的 patch 文件。
 */
function makeWriter(options: MakeWriterOptions = {}) {
  const dir = options.dir ?? tempDirSync('bz-patch-')
  const patchPath = path.join(dir, 'cordis.patch.yml')
  if (options.content !== null) {
    writeFileSync(patchPath, options.content ?? '# profile patch\n', 'utf8')
  }
  const writerOptions: PatchWriterOptions = {
    patchPathOf: () => patchPath,
    fs: options.fs,
    logger: options.logger,
  }
  const writer = createPatchWriter(writerOptions)
  return { writer, patchPath, dir }
}

test('patch 写者：两次并发写排进同一条队列，都落盘且不互相覆盖', async () => {
  const { writer, patchPath } = makeWriter({ content: '' })

  // 刻意同时发起：如果写者没有队列，两次「读 → 改 → 写」会读到同一份空内容，
  // 后写的那次把先写的整段盖掉，盘上只剩一行。
  const first = writer.write((content) => content + 'first\n')
  const second = writer.write((content) => content + 'second\n')
  const [a, b] = await Promise.all([first, second])

  assert.equal(a.ok, true, '第一次写应当成功')
  assert.equal(a.ok === true && a.changed, true)
  assert.equal(b.ok, true, '第二次写应当成功')
  assert.equal(b.ok === true && b.changed, true)
  assert.equal(
    readFileSync(patchPath, 'utf8'),
    'first\nsecond\n',
    '两次追加都要在盘上，顺序即入队顺序',
  )
})

test('patch 写者：落盘前发现文件被别家改过，回 CONNECTOR_HOT_APPLY 且不覆盖', async () => {
  const dir = tempDirSync('bz-patch-')
  const patchPath = path.join(dir, 'cordis.patch.yml')
  writeFileSync(patchPath, 'original\n', 'utf8')

  // 第 1 次读是「改之前」，第 2 次读是「落盘前再确认」。在第二次读之前塞一次外部写，
  // 精确制造版本窗口——真实磁盘上复现它只能靠 sleep 赌运气。
  let reads = 0
  const racingFs: PatchWriterFs = {
    async readFile(file, encoding) {
      reads += 1
      if (reads === 2) writeFileSync(patchPath, 'someone else\n', 'utf8')
      return fsPromise.readFile(file, encoding)
    },
    mkdir: (dirPath, options) => fsPromise.mkdir(dirPath, options),
    writeFile: (file, data, encoding) => fsPromise.writeFile(file, data, encoding),
    rename: (from, to) => fsPromise.rename(from, to),
  }
  const { writer } = makeWriter({ dir, content: null, fs: racingFs })

  const written = await writer.write((content) => content + 'mine\n')

  assert.equal(reads, 2, '版本校验必须真的读第二次，否则这道闸等于没有')
  assert.equal(written.ok, false, '内容变了就不能写')
  assert.equal(written.ok === false && written.code, CODES.CONNECTOR_HOT_APPLY)
  assert.equal(
    written.ok === false && written.message,
    staleError(patchPath),
    '错误文案要点名是哪份 patch 变了',
  )
  assert.equal(readFileSync(patchPath, 'utf8'), 'someone else\n', '别家刚写的内容必须原样留着')
})

test('patch 写者：mutate 返回 undefined 表示不写，盘上一个字节都不动', async () => {
  const { writer, patchPath, dir } = makeWriter({ content: '# untouched\n' })

  const written = await writer.write(() => undefined)

  assert.equal(written.ok, true)
  assert.equal(
    written.ok === true && written.changed,
    false,
    '没改动要如实说没改动，调用方据此决定要不要刷新界面',
  )
  assert.equal(readFileSync(patchPath, 'utf8'), '# untouched\n')
  // 反向控制：短路发生在写盘之前，所以临时文件也不该留下。
  const leftovers = readdirSync(dir).filter((name) => name !== 'cordis.patch.yml')
  assert.deepEqual(leftovers, [], '幂等短路不该产生临时文件')
})

test('patch 写者：一次写失败不卡住队列，后面的写照常落盘', async () => {
  let writes = 0
  const flakyFs: PatchWriterFs = {
    readFile: (file, encoding) => fsPromise.readFile(file, encoding),
    mkdir: (dir, options) => fsPromise.mkdir(dir, options),
    rename: (from, to) => fsPromise.rename(from, to),
    async writeFile(file, content, encoding) {
      writes += 1
      if (writes === 1) throw new Error('disk full')
      return fsPromise.writeFile(file, content, encoding)
    },
  }
  const { writer, patchPath } = makeWriter({ content: '', fs: flakyFs })

  const failed = await writer.write((content) => content + 'lost\n')
  assert.equal(failed.ok, false, '写盘抛错必须折成失败信封，不能穿出去当 500')
  assert.equal(failed.ok === false && failed.code, CODES.CONNECTOR_HOT_APPLY)
  assert.equal(failed.ok === false && /写入 profile patch 失败/.test(failed.message), true)

  // 反向控制：如果队列在失败时变 rejected，这一句会拿到 rejected 链上的错误而不是成功。
  const kept = await writer.write((content) => content + 'kept\n')
  assert.equal(kept.ok, true, '失败之后队列必须还能服务')
  assert.equal(readFileSync(patchPath, 'utf8'), 'kept\n')
})

test('patch 写者：patch 还不存在时按空内容起步，写出来是一份新文件', async () => {
  const { writer, patchPath } = makeWriter({ content: null })

  const written = await writer.write((content) => content + 'created\n')

  assert.equal(written.ok, true)
  assert.equal(written.ok === true && written.changed, true)
  assert.equal(readFileSync(patchPath, 'utf8'), 'created\n')
})

test('patch 写者：没有 patchPathOf 就不构造，把配置错误挡在启动期', () => {
  // 反向控制：给一个函数就能构造，说明抛错只因为那一个字段缺失，不是因为别的原因。
  assert.doesNotThrow(() => createPatchWriter({ patchPathOf: () => '/tmp/x.yml' }))
  assert.throws(
    () => createPatchWriter({}),
    /patchPathOf/,
    '缺 patchPathOf 要在构造期就炸，而不是第一次写的时候',
  )
  // 字符串不是函数：运行期会抛同一个错误，这里经 unknown 传入以绕过编译期的字段类型检查。
  assert.throws(
    () => createPatchWriter({ patchPathOf: '/tmp/x.yml' as unknown as () => string }),
    /patchPathOf/,
    '字符串不是函数',
  )
})
