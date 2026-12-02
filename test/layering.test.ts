/**
 * 分层守护：三条依赖方向规则 + HTTP 层上游零耦合守卫。
 *
 * 三条检查都带反向控制（先证明检查器能抓到违规，再断言当前代码没违规）。
 * `src/core/webui.ts` 历史 6 处 WorkBuddy 私有耦合已通过 `MarketCatalogAdapter` 彻底清零，
 * `WEBUI_DEPS_BASELINE.upstream` 现为空对象，任何上游私有依赖回流都会立即失败。
 */
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))

/** 从源码里取出所有静态 import / re-export 的说明符。 */
export function importSpecifiers(source: string): string[] {
  const out: string[] = []
  const patterns = [
    /(?:^|\n)\s*import\s+(?:type\s+)?[^;'"]*?from\s*['"]([^'"]+)['"]/g,
    /(?:^|\n)\s*import\s*['"]([^'"]+)['"]/g,
    /(?:^|\n)\s*export\s+(?:type\s+)?[^;'"]*?from\s*['"]([^'"]+)['"]/g,
  ]
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      if (match[1] !== undefined) out.push(match[1])
    }
  }
  return out
}

/** 递归收集某目录下的 TypeScript 实现文件（POSIX 相对仓库根，不含 .d.ts）。 */
export function collect(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const relative = dir + '/' + entry.name
    if (entry.isDirectory()) out.push(...collect(relative))
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) out.push(relative)
  }
  return out.sort()
}

/** 规则一：注册层（src/provider/）不认识任何具体上游。 */
export function providerLayerLeaks(sources: Record<string, string>): string[] {
  const leaks: string[] = []
  for (const [file, source] of Object.entries(sources)) {
    for (const specifier of importSpecifiers(source)) {
      if (/(^|\/)providers\//.test(specifier)) leaks.push(file + ' → ' + specifier)
    }
  }
  return leaks
}

/** 规则二：provider 实现（src/providers/**）不得 import 装配层。 */
const ASSEMBLY = new Set([
  'index.js',
  'index.ts',
  'webui.js',
  'webui.ts',
  'client.js',
  'client.ts',
  'session.js',
  'session.ts',
])

export function providerAssemblyLeaks(sources: Record<string, string>): string[] {
  const leaks: string[] = []
  for (const [file, source] of Object.entries(sources)) {
    for (const specifier of importSpecifiers(source)) {
      if (specifier.startsWith('.') === false) continue
      const base = path.posix.basename(specifier)
      const depth = specifier.split('/').filter((part) => part === '..').length
      if (depth >= 2 && (ASSEMBLY.has(base) || /(^|\/)client\//.test(specifier))) {
        leaks.push(file + ' → ' + specifier)
      }
    }
  }
  return leaks
}

export interface WebUiDepsBaseline {
  generic: string[]
  upstream: Record<string, number>
}

/**
 * 规则三：HTTP 层的内置库耦合基线（已清零）。
 *
 * `deps.<name>` 是 webui 认得的全部外部世界；分类/市场/连接器目录/本地专家包已全部收口到
 * 通用的 `deps.marketCatalog` 契约，upstream 基线归零。
 */
const WEBUI_DEPS_BASELINE: WebUiDepsBaseline = {
  generic: [
    'sessions',
    'update',
    'oauthSessions',
    'onWebServer',
    'getViews',
    'getActive',
    'views',
    'active',
    'builtinProviderId',
    'marketCatalog',
    'connector',
    'connectors',
    'mnemon',
    'allowHosts',
    'allowInsecureLoopback',
  ],
  upstream: {},
}

export function countDepsRefs(source: string): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const match of source.matchAll(/\bdeps\.([A-Za-z_$][\w$]*)/g)) {
    const key = match[1]
    if (key !== undefined) counts[key] = (counts[key] ?? 0) + 1
  }
  return counts
}

export function webuiCouplingViolations(
  source: string,
  baseline: WebUiDepsBaseline = WEBUI_DEPS_BASELINE,
): { problems: string[]; stale: string[] } {
  const counts = countDepsRefs(source)
  const known = new Set(baseline.generic)
  const problems: string[] = []
  const stale: string[] = []
  for (const [name, count] of Object.entries(counts)) {
    if (Object.hasOwn(baseline.upstream, name)) {
      const limit = baseline.upstream[name] ?? 0
      if (count > limit) problems.push(`deps.${name} 出现 ${count} 次，超过基线 ${limit}`)
      continue
    }
    if (known.has(name)) continue
    problems.push(`deps.${name} 不在白名单里（新增耦合要写进 test/layering.test.ts 并说明理由）`)
  }
  for (const [name, limit] of Object.entries(baseline.upstream)) {
    if ((counts[name] ?? 0) === 0 && limit > 0) stale.push(`deps.${name} 已经清零，请删掉基线条目`)
  }
  return { problems, stale }
}

test('反向控制：注册层 import 具体上游会被抓到', () => {
  const leaks = providerLayerLeaks({
    'src/provider/registry.ts':
      "import { createWorkBuddy } from '../providers/workbuddy/index.js'\n",
    'src/provider/contract.ts': "import { CODES } from './errors.js'\n",
  })
  assert.deepEqual(leaks, ['src/provider/registry.ts → ../providers/workbuddy/index.js'])
})

test('注册层（src/provider/）不 import 任何具体上游', () => {
  const sources: Record<string, string> = {}
  for (const file of collect('src/provider')) {
    sources[file] = readFileSync(path.join(root, file), 'utf8')
  }
  assert.ok(Object.keys(sources).length >= 10, '扫描面应覆盖全部注册层模块')
  assert.deepEqual(providerLayerLeaks(sources), [])
})

test('反向控制：provider 实现 import 装配层会被抓到', () => {
  const leaks = providerAssemblyLeaks({
    'src/providers/x/index.ts': "import { registerWebUi } from '../../core/webui.js'\n",
    // 同目录兄弟模块不算违规，用反向样例把它钉住，免得规则被写宽。
    'src/providers/x/market.ts': "import { createMarket } from './index.js'\n",
  })
  assert.deepEqual(leaks, ['src/providers/x/index.ts → ../../core/webui.js'])
})

test('provider 实现（src/providers/**）不 import 装配层', () => {
  const sources: Record<string, string> = {}
  for (const file of collect('src/providers')) {
    sources[file] = readFileSync(path.join(root, file), 'utf8')
  }
  assert.ok(Object.keys(sources).length >= 15, '扫描面应覆盖全部内置 provider 模块')
  assert.deepEqual(providerAssemblyLeaks(sources), [])
})

test('反向控制：HTTP 层新增上游依赖 / 超出基线会被抓到', () => {
  const sampleBaseline: WebUiDepsBaseline = {
    generic: WEBUI_DEPS_BASELINE.generic,
    upstream: { portal: 3, market: 2, bundles: 1 },
  }
  const base =
    'deps.portal.a(); deps.portal.b(); deps.portal.c();\n' +
    'deps.market.a(); deps.market.b();\n' +
    'deps.bundles.a();\n'
  const beyond = webuiCouplingViolations(base + 'deps.portal.oneMore()\n', sampleBaseline)
  assert.equal(beyond.problems.length, 1)
  assert.match(beyond.problems[0] ?? '', /deps\.portal 出现 4 次，超过基线 3/)
  assert.deepEqual(beyond.stale, [])

  const fresh = webuiCouplingViolations(base + 'deps.wbVault.read()\n', sampleBaseline)
  assert.equal(fresh.problems.length, 1)
  assert.match(fresh.problems[0] ?? '', /deps\.wbVault 不在白名单里/)

  const cleared = webuiCouplingViolations('deps.sessions.panelState()\n', sampleBaseline)
  assert.equal(cleared.problems.length, 0)
  assert.deepEqual(cleared.stale.sort(), [
    'deps.bundles 已经清零，请删掉基线条目',
    'deps.market 已经清零，请删掉基线条目',
    'deps.portal 已经清零，请删掉基线条目',
  ])

  // 默认基线已归零：历史三处上游名若回流到 webui.ts，必须被立即拦下。
  const regression = webuiCouplingViolations('deps.portal.a(); deps.market.b(); deps.bundles.c()\n')
  assert.equal(regression.problems.length, 3)
})

test('src/core/webui.ts 的内置库耦合已彻底清零（零上游引用）', () => {
  const source = readFileSync(path.join(root, 'src', 'core', 'webui.ts'), 'utf8')
  const { problems, stale } = webuiCouplingViolations(source)
  assert.deepEqual(problems, [])
  assert.deepEqual(stale, [])
})
