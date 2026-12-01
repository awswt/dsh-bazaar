#!/usr/bin/env node
/**
 * 找「同一件事被写了两遍」的候选：两两文件之间的**极大连续相同块**。
 *
 * 为什么不是定长 N 行滑窗：`var xPair = React.useState([])` 这类三行样板在两个屏里天然
 * 相同，N=6 / N=10 的滑窗会把结果淹成几十条噪声（本仓 §6 旧版实测踩过）。这里对每一对
 * 文件求极大块——命中种子块后向两侧扩到不能再扩，再丢掉被更大块完全包含的——所以每一行
 * 输出都是「一整段真的逐字重复」，能直接据此判断该不该收，或按 §2 判成「真差异，不并」。
 *
 * 归一化只比**有效行**（去首尾空白、丢空行与注释）：注释重复不是分叉。阈值 12 行 +
 * 去空白后 ≥180 字符，用来滤掉 `]` / `.join(" ")` 这种偶然同形。排除生成物 `client.js`。
 *
 * 用法：`node scripts/find-dups.mjs [目录]`（目录默认 `lib`）。退出码恒 0——这是侦查工具，
 * 不是门禁；有没有该动的分叉要人读命中块再判。
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { forward } from './spawn-util.mjs'

const argv = process.argv.slice(2)
const positional = argv.filter((a) => !a.startsWith('--'))
const root = positional[0] || 'lib'

const MIN = 12
// 有效字符下限：块去掉空白后至少这么多才算「有内容的重复」，不是巧合同形。
const MIN_SOLID = 180

function walk(dir, out) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') walk(full, out)
    } else if (/\.(js|mjs)$/.test(entry.name) && !/[\\/]client\.js$/.test(full)) {
      out.push(full)
    }
  }
  return out
}

if (!statSync(root).isDirectory()) {
  // 诊断走 process.stderr.write：no-console 对 scripts/ 生效，新文件零新增抑制条目
  // （纪律见 scripts/quality-gate.mjs 头部注释）。
  process.stderr.write('not a directory: ' + root + '\n')
  process.exit(2)
}

const files = walk(root, []).sort()
/** 每个文件的有效行序列（去空白、丢空行与注释——注释重复不算分叉）。 */
const lines = new Map()
for (const f of files) {
  lines.set(
    f,
    readFileSync(f, 'utf8')
      .replace(/\r\n/g, '\n')
      .split('\n')
      .map((s) => s.trim())
      .filter((s) => s !== '' && !s.startsWith('//') && !s.startsWith('*') && !s.startsWith('/*')),
  )
}

const solidOK = (arr) => arr.join('').replace(/\s/g, '').length >= MIN_SOLID

/** 一对文件之间的极大连续相同块（起点是归一化后的下标）。 */
function commonBlocks(a, b) {
  const A = lines.get(a)
  const B = lines.get(b)
  const seed = new Map()
  for (let i = 0; i + MIN <= A.length; i++) {
    if (!solidOK(A.slice(i, i + MIN))) continue
    const g = A.slice(i, i + MIN).join('\n')
    if (!seed.has(g)) seed.set(g, [])
    seed.get(g).push(i)
  }
  const raw = []
  const claimed = new Set()
  for (let j = 0; j + MIN <= B.length; j++) {
    if (!solidOK(B.slice(j, j + MIN))) continue
    const starts = seed.get(B.slice(j, j + MIN).join('\n'))
    if (!starts) continue
    for (const i0 of starts) {
      let back = 0
      while (i0 - back - 1 >= 0 && j - back - 1 >= 0 && A[i0 - back - 1] === B[j - back - 1]) {
        back += 1
      }
      let fwd = MIN
      while (i0 + fwd < A.length && j + fwd < B.length && A[i0 + fwd] === B[j + fwd]) {
        fwd += 1
      }
      const startA = i0 - back
      const startB = j - back
      const id = startA + '/' + startB
      if (claimed.has(id)) continue
      claimed.add(id)
      raw.push({
        startA,
        startB,
        len: fwd + back,
        head: A.slice(startA, startA + Math.min(3, fwd + back)),
      })
    }
  }
  // 丢掉被同对里更大块完全包含的。
  raw.sort((x, y) => y.len - x.len)
  const kept = []
  for (const r of raw) {
    const shadowed = kept.some(
      (k) =>
        k.startA <= r.startA &&
        k.startA + k.len >= r.startA + r.len &&
        k.startB <= r.startB &&
        k.startB + k.len >= r.startB + r.len,
    )
    if (!shadowed) kept.push(r)
  }
  return kept
}

const hits = []
for (let x = 0; x < files.length; x++) {
  for (let y = x + 1; y < files.length; y++) {
    for (const blk of commonBlocks(files[x], files[y])) {
      hits.push({ a: files[x], b: files[y], ...blk })
    }
  }
}

hits.sort((m, n) => n.len - m.len)
forward(
  `files ${files.length} (root: ${root}); seed >= ${MIN} lines, solid >= ${MIN_SOLID} chars\n`,
)
forward(`cross-file exact repeat blocks: ${hits.length}\n`)
for (const h of hits) {
  forward('\n')
  forward(`${String(h.len).padStart(3)}L  ${h.a} @${h.startA + 1}\n`)
  forward(`     ${h.b} @${h.startB + 1}\n`)
  for (const row of h.head) forward('     | ' + row.slice(0, 78) + '\n')
}
if (hits.length === 0) {
  forward(
    '（无命中：跨文件没有 >= ' + MIN + ' 行、且去空白后 >= ' + MIN_SOLID + ' 字符的逐字重复块）\n',
  )
}
