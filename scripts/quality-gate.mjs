/**
 * 一条命令跑完全部质量门：
 * 行尾 → TypeScript 严格类型检查 → 前端产物一致性校验 → 产物/脚本语法检查 →
 * 全量用例与条数门槛 → ESLint 增量门禁与只读校验 → Prettier 强制面校验。
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import { forward, tapPassCount } from './spawn-util.mjs'

// 门槛只升不降：守的是「不许有人删用例让检查变绿」。
export const MIN_TESTS = 1096
const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const SUPPRESSIONS = path.join(root, 'eslint-suppressions.json')
const TSC_BIN = path.join(root, 'node_modules', 'typescript', 'bin', 'tsc')
const ESLINT_BIN = path.join(root, 'node_modules', 'eslint', 'bin', 'eslint.js')
const PRETTIER_BIN = path.join(root, 'node_modules', 'prettier', 'bin', 'prettier.cjs')
const TARGETS = ['src', 'scripts', 'test']

/** 读抑制清单为 Map（key = '相对路径::规则'）；文件不存在按空基线处理。 */
export function readBaselineSuppressions(file) {
  let raw
  try {
    raw = readFileSync(file, 'utf8')
  } catch {
    return new Map()
  }
  const out = new Map()
  for (const [fileKey, rules] of Object.entries(JSON.parse(raw))) {
    for (const [rule, spec] of Object.entries(rules || {})) {
      out.set(fileKey + '::' + rule, Number(spec && spec.count) || 0)
    }
  }
  return out
}

/** 把 { 'file': { 'rule': n } } 折算成与基线同一套 key。 */
export function flattenViolations(byFile) {
  const out = new Map()
  for (const [fileKey, rules] of Object.entries(byFile)) {
    for (const [rule, count] of Object.entries(rules || {})) {
      out.set(fileKey + '::' + rule, Number(count) || 0)
    }
  }
  return out
}

/** 基线之外出现的新条目、或既有条目的计数增长，都算「新增违规」。 */
export function diffSuppressionBaseline(current, baseline) {
  const growth = []
  for (const [key, count] of current) {
    const allowed = baseline.get(key)
    if (allowed === undefined) growth.push({ key, before: 0, after: count, kind: 'new-entry' })
    else if (count > allowed)
      growth.push({ key, before: allowed, after: count, kind: 'count-growth' })
  }
  return growth
}

/** ESLint --format json → { '相对/路径': { '规则': 条数 } }（只计 severity 2）。 */
export function countErrors(report, rootDir) {
  const byFile = {}
  for (const entry of report) {
    const key = path.relative(rootDir, entry.filePath).split(path.sep).join('/')
    for (const message of entry.messages || []) {
      if (message.severity !== 2) continue
      byFile[key] = byFile[key] || {}
      const rule = message.ruleId || '(parse-error)'
      byFile[key][rule] = (byFile[key][rule] || 0) + 1
    }
  }
  return byFile
}

function shell(cmd, args, options = {}) {
  const result = spawnSync(cmd, args, { cwd: root, encoding: 'utf8', ...options })
  return {
    status: result.status,
    stdout: String(result.stdout || ''),
    stderr: String(result.stderr || ''),
  }
}

const checks = []
function record(name, ok, detail) {
  checks.push({ name, ok, detail })
  forward((ok ? 'PASS' : 'FAIL') + '  ' + name + (detail ? '  — ' + detail : '') + '\n')
}

export async function main() {
  // [1/8] 行尾：dry-run 诊断
  const eol = shell(process.execPath, ['scripts/normalize-eol.mjs'])
  const eolOut = (eol.stdout + eol.stderr).trim()
  const eolMatch = /rewrite (\d+)\/\d+/.exec(eolOut)
  record(
    'eol=lf（normalize-eol.mjs dry-run）',
    eol.status === 0 && eolMatch !== null && Number(eolMatch[1]) === 0,
    eolOut,
  )

  // [2/8] TypeScript 三份配置严格类型检查（只读 --noEmit）
  const tsConfigs = ['tsconfig.build.json', 'tsconfig.client.json', 'tsconfig.test.json']
  const tsFailures = []
  for (const cfg of tsConfigs) {
    const res = shell(process.execPath, [TSC_BIN, '-p', cfg, '--noEmit'])
    if (res.status !== 0) {
      tsFailures.push(cfg + ': ' + (res.stdout + res.stderr).trim().slice(0, 300))
    }
  }
  record(
    'tsc --noEmit（server + client + test）',
    tsFailures.length === 0,
    tsFailures.length === 0 ? '3/3 configs clean' : tsFailures.join(' | '),
  )

  // [3/8] 前端构建产物与源码逐字节一致（只读 --check）
  const clientCheck = shell(process.execPath, ['scripts/build-client.mjs', '--check'])
  const clientOut = (clientCheck.stdout + clientCheck.stderr).trim().replace(/\r?\n/g, '; ')
  record('build-client --check（dist/client.js 一致性）', clientCheck.status === 0, clientOut)

  // [4/8] 逐文件 node --check（dist/、scripts/、examples/）
  const syntax = shell(process.execPath, ['scripts/check-syntax.mjs'])
  const syntaxOut = (syntax.stdout + syntax.stderr).trim().replace(/\r?\n/g, '; ')
  record(
    'node --check（' + syntaxOut + '）',
    syntax.status === 0 && !syntaxOut.includes('CHECK_FAIL'),
    '',
  )

  // [5/8] 全量 TypeScript 用例（原生类型擦除直跑，验证 dist/ 真实产物）
  const tests = shell(process.execPath, ['--test', '--test-reporter=tap', 'test/*.test.ts'])
  const pass = tapPassCount(tests.stdout)
  const failMatch = /^# fail (\d+)$/m.exec(tests.stdout)
  const failed = failMatch === null ? null : Number(failMatch[1])
  record(
    'node --test（pass ' +
      (pass === null ? '?' : pass) +
      ' / fail ' +
      (failed === null ? '?' : failed) +
      '，口径 ≥ ' +
      MIN_TESTS +
      '）',
    tests.status === 0 && pass !== null && pass >= MIN_TESTS && failed === 0,
    tests.status === 0 ? '' : tests.stdout.slice(-400) + tests.stderr.slice(-200),
  )

  // [6/8] ESLint 原始违规扫描与基线增量对账（全程只读）
  const scratch = mkdtempSync(path.join(tmpdir(), 'bazaar-gate-'))
  const emptyLedger = path.join(scratch, 'empty-suppressions.json')
  writeFileSync(emptyLedger, '{}', 'utf8')
  const ledgerBefore = readFileSync(SUPPRESSIONS, 'utf8')

  const raw = shell(
    process.execPath,
    [ESLINT_BIN, ...TARGETS, '--suppressions-location', emptyLedger, '--format', 'json'],
    { maxBuffer: 64 * 1024 * 1024 },
  )
  let growth
  let detail = ''
  try {
    growth = diffSuppressionBaseline(
      flattenViolations(countErrors(JSON.parse(raw.stdout || '[]'), root)),
      readBaselineSuppressions(SUPPRESSIONS),
    )
  } catch (error) {
    growth = undefined
    detail = 'ESLint JSON 解析失败：' + (error && error.message)
  }
  if (growth !== undefined) {
    detail =
      growth.length === 0
        ? '原始违规与 eslint-suppressions.json 逐条相符'
        : growth.map((g) => g.key + ' ' + g.before + '→' + g.after + '(' + g.kind + ')').join('; ')
  }
  record(
    'eslint 抑制清单增量门禁（新增条目必须为 0）',
    growth !== undefined && growth.length === 0,
    detail,
  )

  // [7/8] ESLint 只读检查 + 确认清单未被改写
  const honoring = shell(process.execPath, [
    ESLINT_BIN,
    ...TARGETS,
    '--suppressions-location',
    './eslint-suppressions.json',
  ])
  record(
    'eslint（存量走抑制清单，只读）',
    honoring.status === 0,
    (honoring.stdout + honoring.stderr).trim().slice(0, 400),
  )
  record(
    'eslint-suppressions.json 未被门禁改写',
    ledgerBefore === readFileSync(SUPPRESSIONS, 'utf8'),
    '',
  )

  // [8/8] Prettier 强制面校验
  const pretty = shell(process.execPath, [PRETTIER_BIN, '--check', '.'])
  record(
    'prettier --check（全仓源码强制面）',
    pretty.status === 0,
    (pretty.stdout + pretty.stderr).trim().slice(-500),
  )

  const notOk = checks.filter((c) => !c.ok)
  rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  forward(
    '\nquality gate: ' + (checks.length - notOk.length) + '/' + checks.length + ' checks passed\n',
  )
  if (notOk.length > 0) {
    forward('failed: ' + notOk.map((c) => c.name).join(' | ') + '\n')
    return 1
  }
  forward('OK: 一条命令质量门全绿（npm run check）\n')
  return 0
}

if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  process.exitCode = await main()
}
