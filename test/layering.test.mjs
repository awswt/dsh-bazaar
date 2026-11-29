/**
 * 分层守护：三条依赖方向规则 + 一条「只减不增」的耦合基线。
 *
 * 为什么需要它：AGENTS.md 里写着「依赖只能向下，不能成环」，但那条话此前只是文档。
 * 具体上游（workbuddy / doubao）被注册层 import 一次、装配层被 provider import 一次，
 * 编译和用例都不会红——真正的代价要到「新增第三家库」或「拆 provider」时才爆出来。
 * 这里把三条方向用静态扫描钉住，并给 HTTP 层的现存耦合记一份可对账的基线。
 *
 * 三条检查都带反向控制（先证明检查器能抓到违规，再断言当前代码没违规）：
 * 只会打印「全部通过」的扫描器，和没有扫描器一样危险。
 *
 * 耦合基线只减不增：C3（把 lib/webui.js 的扁平路由改成走 provider 域视图）每收口一处，
 * 就同批把下面的数字下调；清零的条目必须整条删掉，否则「清零后又加回来」永远不会红。
 */
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))

/** 从源码里取出所有静态 import / re-export 的说明符（相对路径按调用方给的目录解析）。 */
export function importSpecifiers(source) {
  const out = []
  const patterns = [
    /(?:^|\n)\s*import\s+[^;'"]*?from\s*['"]([^'"]+)['"]/g,
    /(?:^|\n)\s*import\s*['"]([^'"]+)['"]/g,
    /(?:^|\n)\s*export\s+[^;'"]*?from\s*['"]([^'"]+)['"]/g,
  ]
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) out.push(match[1])
  }
  return out
}

/** 递归收集某目录下的实现文件（POSIX 相对仓库根）。 */
export function collect(dir) {
  const out = []
  for (const entry of readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const relative = dir + '/' + entry.name
    if (entry.isDirectory()) out.push(...collect(relative))
    else if (entry.name.endsWith('.js') || entry.name.endsWith('.mjs')) out.push(relative)
  }
  return out.sort()
}

/**
 * 规则一：注册层不认识任何具体上游。
 * 注册层的全部意义是「换一家库不用改它」，所以它一旦 import 了 `providers/<id>`，
 * 新增第三家库就得回来改它——契约缺口被当成特例塞进去了。
 */
export function providerLayerLeaks(sources) {
  const leaks = []
  for (const [file, source] of Object.entries(sources)) {
    for (const specifier of importSpecifiers(source)) {
      if (/(^|\/)providers\//.test(specifier)) leaks.push(file + ' → ' + specifier)
    }
  }
  return leaks
}

/**
 * 规则二：provider 实现不得 import 装配层。
 * 上游库只该认识「共享基建 + 注册层契约」，认识 `lib/index.js` / `webui.js` / `client.js`
 * 就等于把 HTTP 面与前端形态焊进了上游实现，卸载那层时上游跟着一起坏。
 */
const ASSEMBLY = new Set(['index.js', 'webui.js', 'client.js', 'session.js'])

export function providerAssemblyLeaks(sources) {
  const leaks = []
  for (const [file, source] of Object.entries(sources)) {
    for (const specifier of importSpecifiers(source)) {
      if (specifier.startsWith('.') === false) continue
      const base = path.posix.basename(specifier)
      // 只认「指回 lib 根的那一层」：`./index.js` 指同目录的兄弟模块，`../../index.js`
      // 才是指装配层。用层级差判断，避免把 `providers/doubao/index.js` 自己算成违规。
      const depth = specifier.split('/').filter((part) => part === '..').length
      if (depth >= 2 && ASSEMBLY.has(base)) leaks.push(file + ' → ' + specifier)
    }
  }
  return leaks
}

/**
 * 规则三：HTTP 层的内置库耦合基线（只减不增）。
 *
 * `deps.<name>` 是 webui 认得的全部外部世界。名单外的名字一律判红：新增一个 deps 键
 * 就是新增一处耦合，必须同批写进这里并说明它为什么是通用的。
 * 四个 leak 名（portal / market / bundles / accounts）指向 WorkBuddy 的私有服务，
 * 计数是今天的存量，C3 每改走一条就下调一次。
 */
const WEBUI_DEPS_BASELINE = {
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
    'connector',
    'connectors',
    'mnemon',
    'allowHosts',
    'allowInsecureLoopback',
  ],
  // 存量耦合：值只许变小；清零即删条。
  upstream: { portal: 3, market: 2, bundles: 1, accounts: 11 },
}

export function countDepsRefs(source) {
  const counts = {}
  for (const match of source.matchAll(/\bdeps\.([A-Za-z_$][\w$]*)/g)) {
    counts[match[1]] = (counts[match[1]] ?? 0) + 1
  }
  return counts
}

export function webuiCouplingViolations(source, baseline = WEBUI_DEPS_BASELINE) {
  const counts = countDepsRefs(source)
  const known = new Set(baseline.generic)
  const problems = []
  const stale = []
  for (const [name, count] of Object.entries(counts)) {
    if (Object.hasOwn(baseline.upstream, name)) {
      const limit = baseline.upstream[name]
      if (count > limit) problems.push(`deps.${name} 出现 ${count} 次，超过基线 ${limit}`)
      continue
    }
    if (known.has(name)) continue
    problems.push(`deps.${name} 不在白名单里（新增耦合要写进 test/layering.test.mjs 并说明理由）`)
  }
  // 反向一半：清零的条目必须删掉，否则「清零后又被加回来」永远不会红。
  for (const [name, limit] of Object.entries(baseline.upstream)) {
    if ((counts[name] ?? 0) === 0 && limit > 0) stale.push(`deps.${name} 已经清零，请删掉基线条目`)
  }
  return { problems, stale }
}

test('反向控制：注册层 import 具体上游会被抓到', () => {
  const leaks = providerLayerLeaks({
    'lib/provider/registry.js':
      "import { createWorkBuddy } from '../providers/workbuddy/index.js'\n",
    'lib/provider/contract.js': "import { CODES } from './errors.js'\n",
  })
  assert.deepEqual(leaks, ['lib/provider/registry.js → ../providers/workbuddy/index.js'])
})

test('注册层（lib/provider/）不 import 任何具体上游', () => {
  const sources = {}
  for (const file of collect('lib/provider'))
    sources[file] = readFileSync(path.join(root, file), 'utf8')
  assert.deepEqual(providerLayerLeaks(sources), [])
})

test('反向控制：provider 实现 import 装配层会被抓到', () => {
  const leaks = providerAssemblyLeaks({
    'lib/providers/x/index.js': "import { registerWebUi } from '../../webui.js'\n",
    // 同目录兄弟模块不算违规，用反向样例把它钉住，免得规则被写宽。
    'lib/providers/x/market.js': "import { createMarket } from './index.js'\n",
  })
  assert.deepEqual(leaks, ['lib/providers/x/index.js → ../../webui.js'])
})

test('provider 实现（lib/providers/**）不 import 装配层', () => {
  const sources = {}
  for (const file of collect('lib/providers'))
    sources[file] = readFileSync(path.join(root, file), 'utf8')
  assert.deepEqual(providerAssemblyLeaks(sources), [])
})

test('反向控制：HTTP 层新增上游依赖 / 超出基线会被抓到', () => {
  // 先摆一份「正好等于基线」的样例，再在上面加违规——这样每一条反向控制
  // 都只多出一处差异，断言的失败原因不会被基线本身的零值条目搅浑。
  const base =
    'deps.portal.a(); deps.portal.b(); deps.portal.c();\n' +
    'deps.market.a(); deps.market.b();\n' +
    'deps.bundles.a();\n' +
    'deps.accounts.a()\n'.repeat(11)
  const beyond = webuiCouplingViolations(base + 'deps.portal.oneMore()\n')
  assert.equal(beyond.problems.length, 1)
  assert.match(beyond.problems[0], /deps\.portal 出现 4 次，超过基线 3/)
  assert.deepEqual(beyond.stale, [])

  const fresh = webuiCouplingViolations(base + 'deps.wbVault.read()\n')
  assert.equal(fresh.problems.length, 1)
  assert.match(fresh.problems[0], /deps\.wbVault 不在白名单里/)

  const cleared = webuiCouplingViolations('deps.sessions.panelState()\n')
  assert.equal(cleared.problems.length, 0)
  assert.deepEqual(cleared.stale.sort(), [
    'deps.accounts 已经清零，请删掉基线条目',
    'deps.bundles 已经清零，请删掉基线条目',
    'deps.market 已经清零，请删掉基线条目',
    'deps.portal 已经清零，请删掉基线条目',
  ])
})

test('lib/webui.js 的内置库耦合不超过基线（只减不增）', () => {
  const source = readFileSync(path.join(root, 'lib', 'webui.js'), 'utf8')
  const { problems, stale } = webuiCouplingViolations(source)
  assert.deepEqual(problems, [])
  assert.deepEqual(stale, [])
})
