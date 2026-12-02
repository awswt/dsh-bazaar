/**
 * 基线守护：用例条数、文件清点、LF 行尾以及 `.prettierignore` 双向强制面对账。
 */
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))

function collectSources(dir: string): string[] {
  const out: string[] = []
  const walk = (rel: string): void => {
    for (const entry of readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const next = `${rel}/${entry.name}`
      if (entry.isDirectory()) walk(next)
      else if (
        entry.name.endsWith('.ts') ||
        entry.name.endsWith('.js') ||
        entry.name.endsWith('.mjs')
      ) {
        out.push(next)
      }
    }
  }
  walk(dir)
  return out.sort()
}

function countCasesPerFile(): Record<string, number> {
  const dir = path.join(root, 'test')
  const out: Record<string, number> = {}
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.test.ts')) continue
    const text = readFileSync(path.join(dir, name), 'utf8')
    out[name] = text.split('\n').filter((line) => /^\s*(test|it)\(/.test(line)).length
  }
  return out
}

test('the suite carries at least the 1096 cases it arrived with', () => {
  const perFile = countCasesPerFile()
  const total = Object.values(perFile).reduce((a, b) => a + b, 0)
  assert.ok(total >= 1096, `expected ≥1096 declared cases, got ${total}`)
})

test('every implementation directory keeps its file inventory as a floor', () => {
  const floors = { src: 50, scripts: 4, test: 100 }
  for (const [dir, floor] of Object.entries(floors)) {
    const files = collectSources(dir)
    const testFiles = dir === 'test' ? files.filter((f) => f.endsWith('.test.ts')) : files
    assert.ok(
      testFiles.length >= floor,
      `${dir}: expected ≥${floor} files, got ${testFiles.length}`,
    )
  }
  const src = collectSources('src')
  for (const nested of ['src/provider/registry.ts', 'src/providers/workbuddy/market.ts']) {
    assert.ok(src.includes(nested), `file inventory missed the nested module ${nested}`)
  }
})

test('no stray CRLF made it into the tracked sources', () => {
  for (const dir of ['src', 'scripts', 'test']) {
    for (const rel of collectSources(dir)) {
      const text = readFileSync(path.join(root, rel), 'utf8')
      assert.ok(
        !text.includes('\r\n'),
        `${rel} contains CRLF — run node scripts/normalize-eol.mjs --write`,
      )
    }
  }
})

function readIgnoreList(): { dirs: string[]; files: string[]; wildcards: string[] } {
  const text = readFileSync(path.join(root, '.prettierignore'), 'utf8')
  const dirs: string[] = []
  const files: string[] = []
  const wildcards: string[] = []
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#')) continue
    if (line.includes('*') || line.includes('{') || line.includes('?')) {
      wildcards.push(line)
      continue
    }
    const normalized = line.replace(/^\//, '')
    if (line.endsWith('/')) dirs.push(normalized)
    else files.push(normalized)
  }
  return { dirs, files, wildcards }
}

function ignoredBy(rel: string, list: { dirs: string[]; files: string[] }): boolean {
  if (list.files.includes(rel)) return true
  return list.dirs.some((dir) => rel === dir.slice(0, -1) || rel.startsWith(dir))
}

/** 关键模块与守卫文件：必须在 prettier 强制面内。 */
const ENFORCED_BY_CONSTRUCTION = [
  'src/index.ts',
  'src/client/index.ts',
  'src/core/webui.ts',
  'src/core/patch-writer.ts',
  'src/core/connectors-shared.ts',
  'src/core/webui-shared.ts',
  'src/provider/status.ts',
  'src/provider/routes.ts',
  'src/provider/registry.ts',
  'src/provider/contract.ts',
  'src/provider/active-set.ts',
  'src/providers/workbuddy/connector-store-shared.ts',
  'src/providers/doubao/index.ts',
  'src/providers/doubao/hosts.ts',
  'src/providers/doubao/paths.ts',
  'src/providers/doubao/cookies.ts',
  'src/providers/doubao/auth.ts',
  'src/providers/doubao/login.ts',
  'src/providers/doubao/http.ts',
  'src/providers/doubao/experts.ts',
  'src/providers/doubao/skills.ts',
  'src/providers/doubao/connectors.ts',
  'src/providers/doubao/connectors-shared.ts',
  'scripts/find-dups.mjs',
  'scripts/quality-gate.mjs',
  'scripts/release.mjs',
  'scripts/e2e.mjs',
  'test/hook-order.test.ts',
  'test/settings-card.test.ts',
  'test/route-lifecycle.test.ts',
  'test/baseline.test.ts',
  'test/ui-harness.ts',
  'test/two-screen-e2e.test.ts',
  'test/temp.ts',
  'test/temp-dirs.test.ts',
  'test/harness-guards.test.ts',
  'test/doubao-cookies.test.ts',
  'test/doubao-experts.test.ts',
  'test/doubao-skills.test.ts',
  'test/doubao-connectors.test.ts',
  'test/doubao-provider.test.ts',
  'test/patch-writer.test.ts',
  'test/connector-domain-status.test.ts',
  'test/connector-auth-kit.test.ts',
  'test/client-name-helpers.test.ts',
  'test/client-skill-actions.test.ts',
  'test/client-expert-actions.test.ts',
  'test/client-providers-fetch.test.ts',
  'test/account-view.test.ts',
  'test/http-gates.test.ts',
  'test/inline-auth-kit.test.ts',
  'test/login-judgement.test.ts',
  'test/find-dups.test.ts',
  'test/panel-renderers.test.ts',
  'test/connector-action-plan.test.ts',
  'test/connector-action-buttons.test.ts',
  'test/optional-injection.test.ts',
  'test/dpapi-shared.test.ts',
  'test/retry-shared.test.ts',
  'test/unknown-provider-shared.test.ts',
  'test/action-sets-shared.test.ts',
  'test/dead-exports.test.ts',
  'test/a11y-semantics.test.ts',
  'test/popover-anchor.test.ts',
  'test/notice-scope.test.ts',
  'test/market-remote-search.test.ts',
  'test/provider-selection.test.ts',
  'test/domain-state.test.ts',
  'test/connector-disabled-ids.test.ts',
  'test/domain-carry.test.ts',
  'test/provider-loader.test.ts',
  'test/panel-loader.test.ts',
  'test/pagination-clamp.test.ts',
  'test/error-message.test.ts',
  'test/url-join.test.ts',
  'test/confirm-dialog.test.ts',
  'test/auth-required-codes.test.ts',
  'test/failure-status.test.ts',
  'test/panel-load-more.test.ts',
  'test/connector-refresh-guard.test.ts',
  'test/market-actions-hook.test.ts',
  'test/session-panel-domain.test.ts',
  'test/connectors-shared.test.ts',
  'test/webui-shared.test.ts',
  'test/connector-store-shared.test.ts',
  'test/connectors-shared-doubao.test.ts',
  'test/settings-panes.test.ts',
  'test/settings-login.test.ts',
  'docs/e2e-baseline.md',
  'docs/connector-market.md',
]

test('新建与重写的文件都在 prettier 强制面内（含反向控制）', () => {
  const list = readIgnoreList()
  assert.deepEqual(list.wildcards, [], '免检名单不接受通配：它必须逐条点名')

  // 反向控制：真实忽略项必须命中，非忽略项必须返回 false。
  assert.equal(ignoredBy('dist/index.js', list), true, '构建产物目录 dist/ 应被忽略')
  assert.equal(ignoredBy('CHANGELOG.md', list), true, 'CHANGELOG.md 应在精确忽略名单内')
  assert.equal(ignoredBy('src/brand-new-module.ts', list), false)

  // 全仓源码（src/、scripts/、test/）已清零存量免检，任何源码文件都不应被忽略。
  const ignoredSources = [
    ...collectSources('src'),
    ...collectSources('scripts'),
    ...collectSources('test'),
  ].filter((rel) => ignoredBy(rel, list))
  assert.deepEqual(ignoredSources, [], '源码目录不应有任何 prettier 免检豁免')

  const missing = ENFORCED_BY_CONSTRUCTION.filter((rel) => {
    assert.equal(existsSync(path.join(root, rel)), true, `${rel} 不存在，登记表已过期`)
    return ignoredBy(rel, list)
  })
  assert.deepEqual(
    missing,
    [],
    `这些文件被 .prettierignore 排除了，等于既没被 prettier 守也没人发现：\n${missing.join('\n')}`,
  )
})

function readGitignoredNames(): Set<string> {
  const text = readFileSync(path.join(root, '.gitignore'), 'utf8')
  const out = new Set<string>()
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#') || line.includes('*')) continue
    out.add(line.replace(/^\//, ''))
  }
  return out
}

function collectDocs(): string[] {
  const out: string[] = []
  const walk = (rel: string): void => {
    for (const entry of readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const next = `${rel}/${entry.name}`
      if (entry.isDirectory()) walk(next)
      else if (entry.name.endsWith('.md')) out.push(next)
    }
  }
  walk('docs')
  return out.sort()
}

test('免检名单与磁盘双向对账：没有漏登记，也没有已重写的死条目', () => {
  const list = readIgnoreList()
  const gitignored = readGitignoredNames()
  const walked = [
    ...collectSources('src'),
    ...collectSources('scripts'),
    ...collectSources('test'),
    ...collectDocs(),
    'README.md',
  ]

  const dead = list.files.filter((rel) => !existsSync(path.join(root, rel)) && !gitignored.has(rel))
  assert.deepEqual(dead, [], `免检名单里有已不存在的文件，请划掉：\n${dead.join('\n')}`)

  const ignored = walked.filter((rel) => ignoredBy(rel, list))
  const named = new Set(list.files)
  const unorthodox = ignored.filter((rel) => !named.has(rel))
  assert.deepEqual(
    unorthodox,
    [],
    `这些文件被某个目录前缀顺手豁免，但没有逐条点名：\n${unorthodox.join('\n')}`,
  )
})
