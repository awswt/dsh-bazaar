import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { clampPage, clampPageSize } from '../dist/core/util.js'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')

test('clampPage：缺省、空串、非数字一律回默认页，不把「没给」当成第 0 页', () => {
  assert.equal(clampPage(undefined), 1)
  assert.equal(clampPage(null), 1)
  assert.equal(clampPage(''), 1, '`?page=` 拿到的是空串，必须算没给')
  assert.equal(clampPage('abc'), 1)
  assert.equal(clampPage(undefined, 3), 3)
  // 反向控制：`Number('')` 是 0，旧写法靠调用点的 `|| 默认值` 才没塌成第 0 页。
  assert.equal(Number(''), 0, '空串走 Number() 会变 0，这是必须专门挡掉的那条路')
})

test('clampPage：给了数字就夹到 ≥1 的整数，小数向下取整、负数抬到 1', () => {
  assert.equal(clampPage(1), 1)
  assert.equal(clampPage(7), 7)
  assert.equal(clampPage('7'), 7)
  assert.equal(clampPage(3.9), 3)
  assert.equal(clampPage(0), 1)
  assert.equal(clampPage(-5), 1)
})

test('clampPageSize：缺省回默认值，越界夹到 1..max 两端', () => {
  assert.equal(clampPageSize(undefined, 12, 24), 12)
  assert.equal(clampPageSize('', 24, 60), 24)
  assert.equal(clampPageSize('abc', 12, 24), 12)
  assert.equal(clampPageSize(10, 12, 24), 10)
  assert.equal(clampPageSize(100, 12, 24), 24)
  assert.equal(clampPageSize(0, 12, 24), 1)
  assert.equal(clampPageSize(-3, 12, 24), 1)
  assert.equal(clampPageSize(9.7, 12, 24), 9)
})

test('clampPageSize 的上限是调用方给的，不是全局常量', () => {
  // 反向控制：同一个值在两个上限下必须给出两个结果，否则「上限」被写死在函数里，
  // 三处不同上限（workbuddy 24 / 豆包 60 / 目录视图 60）就又会漂回去。
  assert.equal(clampPageSize(100, 12, 24), 24)
  assert.equal(clampPageSize(100, 24, 60), 60)
  assert.equal(clampPageSize(100, 12, 100), 100)
})

test('上限非法时不许把结果夹成 0：max 传 0 或负数按 1 处理', () => {
  assert.equal(clampPageSize(50, 12, 0), 1, 'max=0 时 Math.min 会把 1 压成 0，必须挡住')
  assert.equal(clampPageSize(50, 12, -8), 1)
  assert.equal(clampPageSize(50, 12, 2.7), 2)
})

/**
 * 反向控制的第二种形态：静态扫描。函数抽出来之后，四处旧实现只要有一处没删干净，
 * 「同一个 pageSize 在四个地方各被归一一次」就还在，而这种重复不会自己报错。
 */
test('仓库里不再有第二份页号归一实现', () => {
  const offenders: string[] = []
  const files = [
    'src/providers/workbuddy/index.ts',
    'src/providers/doubao/experts.ts',
    'src/providers/doubao/skills.ts',
    'src/core/webui.ts',
  ]
  for (const rel of files) {
    const text = readFileSync(path.join(root, rel), 'utf8')
    const lines = text.split('\n')
    lines.forEach((line, index) => {
      // 只认「自己定义一份」的形态：`const clampPage = function`、`function clampPageSize(`。
      if (/^\s*(?:const|let|var)\s+clampPage(?:Size)?\s*=/.test(line)) {
        offenders.push(`${rel}:${index + 1} 自己定义了一份 clampPage*`)
      }
      if (/^\s*function\s+clampPage(?:Size)?\s*\(/.test(line)) {
        offenders.push(`${rel}:${index + 1} 自己定义了一份 clampPage*`)
      }
      // 旧的「手写夹取」形态：Math.min(Math.max(...)) 直接出现在调用点。
      if (/Math\.min\(Math\.max\(1, Math\.floor\(/.test(line)) {
        offenders.push(`${rel}:${index + 1} 调用点手写夹取`)
      }
    })
  }
  assert.deepEqual(
    offenders,
    [],
    `页号归一必须只有 src/core/util.ts 一处：\n${offenders.join('\n')}`,
  )

  // 反向控制的另一半：扫描本身得抓得住。拿一段真违规文本跑同一套判据。
  const probe = [
    'const clampPage = function (value) {',
    '  return Math.min(Math.max(1, Math.floor(n)), 24)',
    '}',
  ]
  const caught = probe.filter(
    (line) =>
      /^\s*(?:const|let|var)\s+clampPage(?:Size)?\s*=/.test(line) ||
      /Math\.min\(Math\.max\(1, Math\.floor\(/.test(line),
  )
  assert.equal(caught.length, 2, '扫描器抓不到真违规，这条用例就是空转')
})
