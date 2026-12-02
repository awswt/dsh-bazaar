/**
 * 旧名残留扫描（任务 1.7）。
 *
 * 纪律：旧名字面量一律由片段拼装，本文件因此不含任何旧名——它自己也在扫描面内。
 */
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))

const join = (...parts: string[]): string => parts.join('')

export const FORBIDDEN = [
  { label: '旧包名', token: join('dsh-', 'workbuddy', '-helper') },
  { label: '旧模型工具名', token: join('workbuddy', '_', 'helper') },
  {
    label: '旧命令名/路由前缀/设置项与入口 id/旧数据目录/bundle 元文件名',
    token: join('workbuddy', '-helper'),
  },
  { label: '旧错误码前缀', token: join('WORKBUDDY', '_', 'HELPER', '_') },
  { label: '旧凭据名', token: join('WB_', 'EXPERT_TOKEN') },
  { label: '旧 e2e 环境变量', token: join('WBH', '_LIB_ROOT') },
  { label: '旧 CSS 前缀', token: join('wb', 'h-') },
  { label: '旧登录 id 前缀', token: join('wb', 'h_') },
  { label: '旧军械库桥接取值', token: join('remote', '.', 'mcpManager') },
]

export const ALLOWED_FACTS = [
  join('workbuddy'),
  join('www.workbuddy.cn'),
  join('www.workbuddy.ai'),
  join('www.codebuddy.cn'),
  join('www.codebuddy.ai'),
  join('openplatform-cdn.codebuddy.cn'),
  join('.workbuddy-plugin'),
  join('.codebuddy-plugin'),
  join('BAZAAR_', 'WORKBUDDY_TOKEN'),
  join('providers/workbuddy'),
]

const SCAN_DIRS = ['src', 'scripts', 'test', 'examples']
const SCAN_ROOT_FILES = [
  'README.md',
  'AGENTS.md',
  'DESIGN.md',
  'package.json',
  'cordis.patch.yml',
  '.gitignore',
  '.prettierignore',
  'eslint.config.mjs',
]
const SCAN_EXTRA_FILES = [
  'docs/provider-integration.md',
  'docs/architecture.md',
  'docs/e2e-baseline.md',
  'docs/connector-market.md',
]

export interface ForbiddenHit {
  label: string
  token: string
  at: number
}

export function findForbidden(text: string): ForbiddenHit[] {
  const hits: ForbiddenHit[] = []
  for (const entry of FORBIDDEN) {
    let at = text.indexOf(entry.token)
    while (at !== -1) {
      hits.push({ label: entry.label, token: entry.token, at })
      at = text.indexOf(entry.token, at + entry.token.length)
    }
  }
  return hits
}

function collect(dir: string, out: string[]): string[] {
  const abs = path.join(root, dir)
  if (!existsSync(abs)) return out
  const entries = readdirSync(abs, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )
  for (const entry of entries) {
    const rel = path.posix.join(dir.split(path.sep).join('/'), entry.name)
    if (entry.isDirectory()) {
      collect(rel, out)
      continue
    }
    if (
      !entry.name.endsWith('.ts') &&
      !entry.name.endsWith('.js') &&
      !entry.name.endsWith('.mjs') &&
      !entry.name.endsWith('.css')
    ) {
      continue
    }
    out.push(rel)
  }
  return out
}

function collectFiles(): string[] {
  const out = SCAN_DIRS.reduce<string[]>((acc, dir) => collect(dir, acc), [])
  for (const rel of [...SCAN_ROOT_FILES, ...SCAN_EXTRA_FILES]) {
    const abs = path.join(root, rel)
    if (existsSync(abs) && statSync(abs).isFile()) out.push(rel)
  }
  return out
}

test('no legacy identity survives in src/, scripts/, test/ or the root config docs', () => {
  const files = collectFiles()
  const offenders: string[] = []
  for (const rel of files) {
    const text = readFileSync(path.join(root, rel), 'utf8')
    for (const hit of findForbidden(text)) {
      const line = text.slice(0, hit.at).split('\n').length
      offenders.push(rel + ':' + String(line) + ' ' + hit.label)
    }
  }
  assert.deepEqual(offenders, [], 'legacy identifiers still present:\n' + offenders.join('\n'))
  assert.ok(
    files.length >= 80,
    'expected the scan surface to cover the shipped sources, got ' + String(files.length),
  )
  for (const deep of ['src/provider/contract.ts', 'examples/minimal-provider/index.mjs']) {
    assert.ok(files.includes(deep), 'the scan surface must reach ' + deep)
  }
})

test('the scan is not vacuous: every forbidden identity is actually caught', () => {
  for (const entry of FORBIDDEN) {
    const sample = 'const route = /' + entry.token + '/state'
    const hits = findForbidden(sample)
    assert.ok(hits.length > 0, 'the scanner must flag ' + entry.label)
    assert.equal(hits[0]?.label, entry.label)
  }
})

test('the armory bridge read is caught on the real client bundle (reverse control)', () => {
  const rel = path.posix.join('dist', 'client.js')
  const clean = readFileSync(path.join(root, rel), 'utf8')
  const armory = FORBIDDEN.find((entry) => entry.label === '旧军械库桥接取值')
  assert.ok(armory !== undefined, 'the armory bridge entry must stay registered in FORBIDDEN')
  assert.deepEqual(findForbidden(clean), [], rel + ' must not read the armory bridge')

  const probe = '\nconst armory = ctx.get(' + JSON.stringify(armory.token) + ')\n'
  const combined = clean + probe
  const hits = findForbidden(combined)
  assert.equal(hits.length, 1, 'appending an armory read must turn the scan red')
  assert.equal(hits[0]?.label, '旧军械库桥接取值')
  const line = combined.slice(0, hits[0]!.at).split('\n').length
  assert.ok(
    line > clean.split('\n').length,
    'the only hit must land on the appended probe line, got line ' + String(line),
  )
  assert.deepEqual(findForbidden(clean), [], rel + ' must be clean again once the probe is gone')
})

test('the allowed upstream facts are never reported (reverse assertion)', () => {
  const fixture = [
    "const PROVIDER_ID = '" + ALLOWED_FACTS[0]! + "'",
    "const portal = 'https://" + ALLOWED_FACTS[1]! + "/portal'",
    "const cdn = '" + ALLOWED_FACTS[4]! + "'",
    "const dirs = ['" + ALLOWED_FACTS[6]! + "', '" + ALLOWED_FACTS[7]! + "']",
    "const ref = '" + ALLOWED_FACTS[8]! + "'",
    "const data = 'providers/" + ALLOWED_FACTS[0]! + "/vault'",
  ].join('\n')
  assert.deepEqual(
    findForbidden(fixture),
    [],
    'upstream facts must not be mistaken for legacy identities',
  )
  const indexText = readFileSync(path.join(root, 'src', 'index.ts'), 'utf8')
  assert.match(indexText, new RegExp('www\\.' + ALLOWED_FACTS[0]! + '\\.cn'))
  const bundleText = readFileSync(path.join(root, 'src', 'core', 'bundle.ts'), 'utf8')
  assert.match(bundleText, /\.workbuddy-plugin|\.codebuddy-plugin/)
})

test('obsolete docs/ material is gone and docs/ keeps only the live baseline', () => {
  const removed = [
    'INSTALLATION-AND-TEST-REPORT.md',
    'connector-upgrade-test-report.md',
    join('dsh-', 'workbuddy', '-helper-design.md'),
    'workbuddy-connector-reverse-engineering.md',
    'workbuddy-own-login.md',
    'ui-13-assistant-panel.png',
    'ui-14-connector-market.png',
    'ui-15-skill-market.png',
    'ui-16-armory-market.png',
    'ui-17-skill-markets.png',
  ]
  const dir = path.join(root, 'docs')
  const present = existsSync(dir) ? readdirSync(dir) : []
  for (const name of removed) {
    assert.ok(!present.includes(name), 'docs/' + name + ' should have been deleted in 1.7')
  }
  const stale = present.filter(
    (name) =>
      name.endsWith('.png') ||
      /-report|-REPORT|reverse-engineering|own-login|design\.md/.test(name),
  )
  assert.deepEqual(stale, [], 'unexpected leftovers in docs/: ' + stale.join(', '))
  for (const name of ['architecture.md', 'e2e-baseline.md', 'provider-integration.md']) {
    assert.ok(present.includes(name), 'docs/' + name + ' must stay in the repo')
  }
  assert.ok(present.includes('connector-market.md'), 'docs/connector-market.md must exist')
})
