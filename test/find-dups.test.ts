import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'

import { tempDirSync } from './temp.ts'

/**
 * `scripts/find-dups.mjs` 的用例。
 *
 * 它替掉了文档 §6 原先那段内联 N=6 滑窗——那段跑出来全是 `var busyPair =
 * React.useState(null)` 这类样板噪声（两屏天然相同），等于「扫描器写坏了照样全绿」。
 * 既然 §6 现在引用这个路径，它的判据就得可证伪。
 *
 * 用例只喂隔离目录里的构造 fixture，不依赖仓库真实代码（真实代码一改，这类断言就会
 * 假红/假绿）。四件事：
 *   1. 正向 + 极大性：14 行共享块要被报成 **14L**，不是停在种子 12L。
 *      反向控制就在这一条里：断言输出里**没有** `12L`——若极大化写坏了（只报种子），
 *      长度会正好卡在 12，这条立刻红。
 *   2. 阈值挡噪声：只有 6 行样板相同的两文件必须 0 命中（旧版正是在这里淹掉人）。
 *   3. 生成物排除：`client.js` 不进候选（用 `files 1` 反证它被跳过）。
 *   4. 注释不算分叉：两份只差注释、正文各异 → 0 命中。
 *
 * 2/3/4 各带一个「工具没坏」的反证（够长的重复确实会命中），否则 0 命中可能是
 * 扫描逻辑整个失灵。
 */

const SCRIPT = path.resolve('scripts', 'find-dups.mjs')

function run(dir: string): string {
  const res = spawnSync(process.execPath, [SCRIPT, dir], { encoding: 'utf8' })
  assert.equal(res.status, 0, 'find-dups 应以 0 退出（它是侦查工具，不是门禁）：\n' + res.stderr)
  return res.stdout
}

/** 造一段够长的重复正文：每行去空白后都很长，稳定越过 180 字符下限。 */
function rows(tag: string, count: number): string {
  const out: string[] = []
  for (let i = 0; i < count; i++) {
    out.push(
      '  var value_' + tag + '_' + i + ' = computeThing(' + tag + ', ' + i + ', "pad pad pad pad")',
    )
  }
  return out.join('\n')
}

function fixture(name: string, files: Record<string, string>): string {
  const dir = path.join(tempDirSync('bz-dups-'), name)
  mkdirSync(dir, { recursive: true })
  for (const [file, text] of Object.entries(files)) {
    writeFileSync(path.join(dir, file), text)
  }
  return dir
}

test('find-dups：报出极大块（14 行共享段报成 14L 而非种子 12L）', () => {
  const shared = rows('shared', 14)
  const dir = fixture('positive', {
    // 共享段前后各一行独有代码；a.js 的 topOnly/bottomOnly 挡住向两侧再扩，
    // b.js 一侧到函数体边界为止 → 极大长度正好是 14。
    'a.js': 'function a() {\n  var topOnly = 1\n' + shared + '\n  var bottomOnly = 2\n}\n',
    'b.js': 'function b() {\n' + shared + '\n}\n',
  })
  const out = run(dir)
  assert.match(out, /cross-file exact repeat blocks: 1/, out)
  assert.match(out, /\b14L\b/, '应报极大块 14L：\n' + out)
  // 反向控制：极大化写坏时长度会卡在种子 12。
  assert.doesNotMatch(out, /\b12L\b/, '长度不该正好等于种子值，否则向两侧扩没生效：\n' + out)
})

test('find-dups：默认阈值挡住几行 useState 样板重复（反向控制含「工具没坏」）', () => {
  const boiler = [
    '      var disabledPair = React.useState([])',
    '      var disabledConnectors = disabledPair[0]',
    '      var setDisabledConnectors = disabledPair[1]',
    '      var busyPair = React.useState(null)',
    '      var busy = busyPair[0]',
    '      var setBusy = busyPair[1]',
  ].join('\n')
  const dir = fixture('boiler', {
    'p.js': 'function P() {\n' + boiler + '\n  return uniqueOne()\n}\n',
    'q.js': 'function Q() {\n' + boiler + '\n  return uniqueTwo()\n}\n',
  })
  const out = run(dir)
  assert.match(
    out,
    /cross-file exact repeat blocks: 0/,
    '6 行样板不该被当成需要收口的分叉：\n' + out,
  )

  // 反向控制（证明那个 0 来自阈值而不是扫描失灵）：同一形状换成够长的真实重复就应命中。
  const grown = rows('g', 12)
  const dir2 = fixture('grown', {
    'r.js': 'function R() {\n' + grown + '\n}\n',
    's.js': 'function S() {\n' + grown + '\n}\n',
  })
  assert.match(
    run(dir2),
    /cross-file exact repeat blocks: [1-9]/,
    '够长的重复必须命中，否则扫描器坏了',
  )
})

test('find-dups：生成物 client.js 不进候选（反向控制：改名就命中）', () => {
  const shared = rows('gen', 12)
  const dir = fixture('generated', {
    'real.js': shared + '\n',
    // 与 real.js 逐字相同，但文件名是分片产物 client.js。
    'client.js': shared + '\n',
  })
  const out = run(dir)
  assert.match(out, /cross-file exact repeat blocks: 0/, 'client.js 是产物，不该进候选：\n' + out)
  // 排除的证据要在「文件计数」上，而不是只看命中数（0 也可能是两个文件都没读到）。
  assert.match(out, /files 1 /, '应当只统计到 1 个文件，client.js 被跳过：\n' + out)

  // 反向控制：把产物改名成普通源文件，同一段重复立刻成为命中。
  const dir2 = fixture('renamed', {
    'real.js': shared + '\n',
    'other.js': shared + '\n',
  })
  assert.match(run(dir2), /cross-file exact repeat blocks: [1-9]/, '改名后应当命中')
})

test('find-dups：只有注释相同不算分叉（正文才是判据）', () => {
  const dir = fixture('comments', {
    'x.js': '// 一样的注释\n// 第二行\nvar xBody = alpha(beta, gamma) + delta(e)\nvar z = 1\n',
    'y.js': '// 一样的注释\n// 第二行\nvar yBody = zeta(eta) + theta(iota)\nvar w = 2\n',
  })
  const out = run(dir)
  assert.match(out, /cross-file exact repeat blocks: 0/, '注释重复不是分叉，不该命中：\n' + out)
})
