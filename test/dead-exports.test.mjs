/**
 * 死导出守卫：`export` 出去的符号必须真的有人用。
 *
 * 为什么值得单独守：一个导出的常量/函数看起来「是契约的一部分」，实际零消费时
 * 它会一直是「看起来能用」的假接口——下一个人照着它写第二套词表，就是又一次漂移的
 * 起点（`CONNECTOR_STATES` 在 1.2.13 被改成转发注册层词表后仍然零 import，直到
 * 1.2.23 才删；`providerRouteOf` 同样从写下的那天起没人调过）。
 *
 * 口径：只查 `lib/` 下的实现文件，判据是「该标识符在全仓（`lib/` + `test/`）出现
 * 次数 ≤ 1」，也就是只出现在它自己的 `export` 声明行上。
 *
 * 为什么不是「别的文件里出现过」：只在本文件内部使用的常量（如 `MAX_BODY_BYTES`）
 * 根本不需要 `export`，那种情形是「导出面比使用面宽」，属于同一类问题；反过来，
 * 只被 `test/` 消费的常量是合法契约（测试要断言清单没漏），不能判死。
 *
 * 例外必须写在 `ALLOWED` 里并写明理由，不接受「加一条白名单」当修复。
 */
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))

/**
 * 已知且接受的不消费导出。
 *
 * 加条目前先问：这个导出是给谁用的？答不上来就删掉它，别登记。
 */
const ALLOWED = new Map([
  ['lib/util.js::renameWithRetry', '测试注入点同款约定（`options.rename`），用例靠它构造瞬时冲突'],
])

function collect(dir, out = []) {
  for (const entry of readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const rel = dir + '/' + entry.name
    if (entry.isDirectory()) {
      // 分片按前缀拼接进 `lib/client.js`，符号消费跨分片发生，静态扫不出来。
      if (rel === 'lib/client') continue
      collect(rel, out)
    } else if (entry.name.endsWith('.js') || entry.name.endsWith('.mjs')) {
      out.push(rel)
    }
  }
  return out
}

/** 抽出文件里所有 `export const|let|function|class NAME` 的 NAME。 */
function exportedNames(text) {
  const out = []
  const re = /^export\s+(?:const|let|var|function|async function|class)\s+([A-Za-z_$][\w$]*)/gm
  let match
  while ((match = re.exec(text)) !== null) out.push(match[1])
  return out
}

test('lib/ 里没有零消费的导出（含反向控制）', () => {
  const allFiles = collect('lib').concat(collect('test'))
  const texts = new Map()
  for (const rel of allFiles) texts.set(rel, readFileSync(path.join(root, rel), 'utf8'))

  // 反向控制：先证明计数逻辑真的能判出「只出现一次」——否则扫描器写坏了也照样全绿。
  // 探针名拆开拼：写成整串的话它自己就出现在本文件里，计数永远 ≥ 2。
  const probe = 'zzProbeOnly' + 'ExportedHere'
  const probeText = 'export const ' + probe + ' = 1\n'
  let probeHits = 0
  for (const text of [probeText, ...texts.values()]) {
    probeHits += (text.match(new RegExp('\\b' + probe + '\\b', 'g')) || []).length
  }
  assert.equal(probeHits, 1, '反向控制失效：探针计数应为 1，实际 ' + probeHits)

  const orphans = []
  for (const rel of collect('lib')) {
    for (const name of exportedNames(texts.get(rel))) {
      if (ALLOWED.has(rel + '::' + name)) continue
      const word = new RegExp('\\b' + name.replace(/\$/g, '\\$') + '\\b', 'g')
      let hits = 0
      for (const text of texts.values()) hits += (text.match(word) || []).length
      if (hits <= 1) orphans.push(rel + '::' + name)
    }
  }
  assert.deepEqual(
    orphans,
    [],
    '这些导出只出现在自己的声明行上，删掉或登记理由：\n' + orphans.join('\n'),
  )
})
