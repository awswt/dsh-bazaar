// 功能审计运行器（开发工具，不进入宿主运行期）。
//
// 用法：
//   node scripts/feature-audit.mjs --layer offline
//   node scripts/feature-audit.mjs --layer all --report docs/feature-audit.md
//   node scripts/feature-audit.mjs --only F76,F77 --layer offline
//   node scripts/feature-audit.mjs --no-run              # 只按上次 JSON 重算报告
//
// 设计约束：
// - 编号只在 `docs/feature-audit.map.mjs` 里写一次；
// - offline 用例逐文件跑，任何文件非 0 退出 → 引用它的组全部 FAIL；
// - host/real 层没有证据时记 SKIP（带原因），绝不把「没跑」写成 PASS；
// - 报告同时落 `docs/feature-audit.md`（人读）与 `docs/feature-audit.json`（机读）。

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { FEATURES } from '../docs/feature-audit.map.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const DEFAULT_REPORT_MD = path.join(ROOT, 'docs', 'feature-audit.md')
const DEFAULT_REPORT_JSON = path.join(ROOT, 'docs', 'feature-audit.json')
const HOST_EVIDENCE = path.join(ROOT, 'docs', 'feature-audit-host.json')
const REAL_EVIDENCE = path.join(ROOT, 'docs', 'feature-audit-real.json')

function parseArgs(argv) {
  const args = { layer: 'offline', only: null, report: null, noRun: false }
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i]
    if (item === '--layer') args.layer = argv[++i] ?? 'offline'
    else if (item === '--only') args.only = argv[++i] ?? ''
    else if (item === '--report') args.report = argv[++i] ?? ''
    else if (item === '--no-run') args.noRun = true
  }
  if (!['offline', 'host', 'real', 'all'].includes(args.layer)) {
    throw new Error('--layer 只能是 offline / host / real / all')
  }
  return args
}

function selectedFeatures(args) {
  if (args.only === null || args.only.trim() === '') return FEATURES
  const ids = new Set(
    args.only
      .split(',')
      .map((id) => id.trim().toUpperCase())
      .filter((id) => id !== ''),
  )
  const picked = FEATURES.filter((feature) => ids.has(feature.id))
  if (picked.length === 0) throw new Error('--only 没有匹配到任何 F 编号：' + args.only)
  return picked
}

/** 跑一个测试文件，返回 {file, ok, tests, pass, fail, output}。失败重试一次，抵消端口/临时目录抖动。 */
function runOneTest(file, attempts = 2) {
  const abs = path.join(ROOT, 'test', file + '.test.mjs')
  if (!existsSync(abs)) {
    return { file, ok: false, tests: 0, pass: 0, fail: 0, output: 'MISSING ' + abs }
  }
  let last = null
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const result = spawnSync(process.execPath, ['--test', abs], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 180000,
      maxBuffer: 32 * 1024 * 1024,
    })
    const output = String(result.stdout ?? '') + String(result.stderr ?? '')
    const pass = Number(/^# pass (\d+)/m.exec(output)?.[1] ?? 0)
    const fail = Number(/^# fail (\d+)/m.exec(output)?.[1] ?? 0)
    const tests = Number(/^# tests (\d+)/m.exec(output)?.[1] ?? 0)
    last = { file, ok: result.status === 0 && fail === 0, tests, pass, fail, output }
    if (last.ok) return last
  }
  return last
}

function runOffline(features) {
  const files = Array.from(new Set(features.flatMap((feature) => feature.files))).sort()
  const results = new Map()
  const started = Date.now()
  for (const file of files) {
    const result = runOneTest(file)
    results.set(file, result)
    process.stdout.write(
      (result.ok ? 'PASS ' : 'FAIL ') +
        file +
        ' (' +
        String(result.pass) +
        ' pass / ' +
        String(result.fail) +
        ' fail)' +
        '\n',
    )
  }
  return {
    files: Object.fromEntries(
      Array.from(results.entries()).map(([file, result]) => [
        file,
        {
          ok: result.ok,
          tests: result.tests,
          pass: result.pass,
          fail: result.fail,
        },
      ]),
    ),
    elapsedMs: Date.now() - started,
  }
}

function readJson(file) {
  if (!existsSync(file)) return null
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function statusOf(feature, offline, host, real, args) {
  if (feature.layer === 'offline') {
    if (args.layer === 'real' || args.layer === 'host') {
      return { status: 'SKIP', reason: '本次只跑 ' + args.layer + ' 层；离线层未执行' }
    }
    const missing = feature.files.filter((file) => offline?.files?.[file] === undefined)
    const failed = feature.files.filter((file) => offline?.files?.[file]?.ok === false)
    if (failed.length > 0) {
      return { status: 'FAIL', reason: '失败用例文件：' + failed.join(', ') }
    }
    if (missing.length > 0) {
      return { status: 'SKIP', reason: '缺少测试文件结果：' + missing.join(', ') }
    }
    return { status: 'PASS', reason: '全部用例通过：' + feature.files.join(', ') }
  }
  if (feature.layer === 'host') {
    if (args.layer === 'offline' || args.layer === 'real') {
      return { status: 'SKIP', reason: '需要隔离宿主 e2e；本次只跑 ' + args.layer + ' 层' }
    }
    if (host?.ok !== true) {
      return {
        status: 'SKIP',
        reason: host?.reason ?? '宿主 e2e 本轮没有成功证据（SKIP，不计 PASS）',
      }
    }
    return {
      status: 'PASS',
      reason: '宿主 e2e 通过：' + String(host.command ?? 'node scripts/e2e.mjs'),
    }
  }
  if (feature.layer === 'real') {
    if (args.layer !== 'real' && args.layer !== 'all') {
      return { status: 'SKIP', reason: '需要真实 DSH / 浏览器；本次只跑 ' + args.layer + ' 层' }
    }
    const evidence = real?.features?.[feature.id]
    if (evidence?.status === 'SKIP') {
      return { status: 'SKIP', reason: String(evidence.reason ?? '真机证据标记为 SKIP') }
    }
    if (evidence?.ok === true)
      return { status: 'PASS', reason: String(evidence.evidence ?? '真机套件通过') }
    if (evidence?.ok === false && evidence?.status !== 'SKIP') {
      return {
        status: 'FAIL',
        reason: String(evidence.reason ?? evidence.evidence ?? '真机套件失败'),
      }
    }
    return { status: 'SKIP', reason: '真机套件没有该编号的证据（SKIP，不计 PASS）' }
  }
  return { status: 'SKIP', reason: '未知 layer：' + feature.layer }
}

function renderMarkdown(report) {
  const lines = []
  lines.push('# dsh-bazaar 功能审计报告')
  lines.push('')
  lines.push(
    '> 本报告由 `node scripts/feature-audit.mjs` 生成；编号定义在 `docs/feature-audit.map.mjs`。',
  )
  lines.push(
    '> 生成时间：' +
      report.generatedAt +
      '；层级：`' +
      report.layer +
      '`；命令：`' +
      report.command +
      '`。',
  )
  lines.push('')
  lines.push('## 总览')
  lines.push('')
  lines.push('| 状态 | 数量 |')
  lines.push('| --- | --- |')
  for (const [status, count] of Object.entries(report.summary)) {
    lines.push('| ' + status + ' | ' + String(count) + ' |')
  }
  lines.push('')
  lines.push(
    '**判定口径**：`PASS` 必须有本轮命令证据；`SKIP` 不计入通过，必须写原因；`FAIL` 表示该组引用的用例文件非 0 退出。',
  )
  lines.push('')
  lines.push('## 明细')
  lines.push('')
  lines.push('| 编号 | 组 | 检查项 | 状态 | 证据 / 原因 |')
  lines.push('| --- | --- | --- | --- | --- |')
  for (const row of report.features) {
    lines.push(
      '| ' +
        row.id +
        ' | ' +
        row.group +
        ' ' +
        row.groupName +
        ' | ' +
        row.title +
        ' | ' +
        row.status +
        ' | ' +
        String(row.reason).replace(/\|/g, '\\|') +
        ' |',
    )
  }
  lines.push('')
  if (report.offline?.files !== undefined) {
    lines.push('## 离线用例文件')
    lines.push('')
    lines.push('| 文件 | 结果 | tests | pass | fail |')
    lines.push('| --- | --- | --- | --- | --- |')
    for (const [file, result] of Object.entries(report.offline.files)) {
      lines.push(
        '| ' +
          file +
          ' | ' +
          (result.ok ? 'PASS' : 'FAIL') +
          ' | ' +
          String(result.tests) +
          ' | ' +
          String(result.pass) +
          ' | ' +
          String(result.fail) +
          ' |',
      )
    }
    lines.push('')
  }
  lines.push('## 已知边界')
  lines.push('')
  lines.push(
    '- `host` 层依赖本机 `dsh` CLI 与隔离 `DSH_HOME`，不是每个 CI 环境都能跑；没跑就记 SKIP。',
  )
  lines.push('- `real` 层依赖真实 DSH 与 CDP 端口；需要先带 `--remote-debugging-port` 启动。')
  lines.push('- 离线用例里仍有假上游/假宿主；真实上游结果只作为 `real` 层证据，不混写。')
  lines.push('')
  return lines.join('\n')
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  const features = selectedFeatures(args)
  const offline = args.noRun
    ? readJson(DEFAULT_REPORT_JSON)?.offline
    : runOffline(features.filter((feature) => feature.layer === 'offline'))
  if (args.noRun && offline === undefined)
    throw new Error('--no-run 需要先有一份 docs/feature-audit.json')
  const host = readJson(HOST_EVIDENCE)
  const real = readJson(REAL_EVIDENCE)

  const rows = features.map((feature) => {
    const verdict = statusOf(feature, offline, host, real, args)
    return { ...feature, ...verdict }
  })
  const summary = { PASS: 0, FAIL: 0, SKIP: 0 }
  for (const row of rows) summary[row.status] += 1

  const report = {
    generatedAt: new Date().toISOString(),
    layer: args.layer,
    command: process.argv.join(' '),
    summary,
    features: rows,
    offline,
    host,
    real,
  }

  const mdPath =
    args.report === null || args.report === '' ? DEFAULT_REPORT_MD : path.resolve(args.report)
  for (const file of [DEFAULT_REPORT_JSON, mdPath])
    mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(DEFAULT_REPORT_JSON, JSON.stringify(report, null, 2) + '\n', 'utf8')
  writeFileSync(mdPath, renderMarkdown(report) + '\n', 'utf8')
  process.stdout.write(
    '审计完成：PASS ' +
      String(summary.PASS) +
      ' / FAIL ' +
      String(summary.FAIL) +
      ' / SKIP ' +
      String(summary.SKIP) +
      '\n',
  )
  process.stdout.write('报告：' + mdPath + '\nJSON：' + DEFAULT_REPORT_JSON + '\n')
  if (summary.FAIL > 0) process.exitCode = 1
}

main()
