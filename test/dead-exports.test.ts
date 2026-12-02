/**
 * 死导出守卫：`export` 出去的运行时符号必须真的有人用。
 *
 * 口径：扫描 `src/` 下的实现文件（不含 `.d.ts`），提取运行时导出（`export const|let|var|function|async function|class`），
 * 判据为该标识符在全仓（`src/` + `test/` + `scripts/` + `examples/`）出现次数 ≤ 1。
 * 类型导出（`export type` / `export interface`）由 TypeScript 编译器守住，不在本运行期扫描面。
 */
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))

/** 已知且接受的外部/宿主契约或测试注入点导出。 */
const ALLOWED = new Map<string, string>([
  [
    'src/core/util.ts::renameWithRetry',
    '测试注入点同款约定（`options.rename`），用例靠它构造瞬时冲突',
  ],
  ['src/index.ts::name', 'DSH 插件顶层元数据（cordis 插件识别字段）'],
  ['src/index.ts::inject', 'DSH 插件顶层依赖注入声明（cordis loader 读取）'],
  ['src/index.ts::Config', 'DSH 插件顶层配置 schema 入口'],
  ['src/client/index.ts::inject', 'DSH 前端模块依赖注入声明（ModuleLoader 读取）'],
  ['src/client/index.ts::apply', 'DSH 前端模块挂载入口（ModuleLoader 调用）'],
])

function collect(dir: string, out: string[] = []): string[] {
  const abs = path.join(root, dir)
  if (!existsSync(abs)) return out
  for (const entry of readdirSync(abs, { withFileTypes: true })) {
    const rel = dir + '/' + entry.name
    if (entry.isDirectory()) {
      collect(rel, out)
    } else if (
      (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) ||
      entry.name.endsWith('.js') ||
      entry.name.endsWith('.mjs')
    ) {
      out.push(rel)
    }
  }
  return out
}

/** 抽出文件里所有运行时导出名（`export const|let|var|function|async function|class NAME`）。 */
function exportedNames(text: string): string[] {
  const out: string[] = []
  const re = /^export\s+(?:const|let|var|function|async function|class)\s+([A-Za-z_$][\w$]*)/gm
  let match: RegExpExecArray | null
  while ((match = re.exec(text)) !== null) {
    if (match[1] !== undefined) out.push(match[1])
  }
  return out
}

test('src/ 里没有零消费的运行时导出（含反向控制）', () => {
  const srcFiles = collect('src')
  const allFiles = [...srcFiles, ...collect('test'), ...collect('scripts'), ...collect('examples')]
  const texts = new Map<string, string>()
  for (const rel of allFiles) texts.set(rel, readFileSync(path.join(root, rel), 'utf8'))

  // 反向控制：先证明计数逻辑真的能判出「只出现一次」——否则扫描器写坏了也照样全绿。
  const probe = 'zzProbeOnly' + 'ExportedHere'
  const probeText = 'export const ' + probe + ' = 1\n'
  let probeHits = 0
  for (const text of [probeText, ...texts.values()]) {
    probeHits += (text.match(new RegExp('\\b' + probe + '\\b', 'g')) ?? []).length
  }
  assert.equal(probeHits, 1, '反向控制失效：探针计数应为 1，实际 ' + String(probeHits))

  const orphans: string[] = []
  for (const rel of srcFiles) {
    const source = texts.get(rel) ?? ''
    for (const name of exportedNames(source)) {
      if (ALLOWED.has(rel + '::' + name)) continue
      const word = new RegExp('\\b' + name.replace(/\$/g, '\\$') + '\\b', 'g')
      let hits = 0
      for (const text of texts.values()) hits += (text.match(word) ?? []).length
      if (hits <= 1) orphans.push(rel + '::' + name)
    }
  }
  assert.deepEqual(
    orphans,
    [],
    '这些导出只出现在自己的声明行上，删掉或登记理由：\n' + orphans.join('\n'),
  )
})
