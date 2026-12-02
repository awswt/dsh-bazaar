/**
 * 质量门自身的回归：证明「抑制清单不会吃掉真违规」。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  MIN_TESTS,
  diffSuppressionBaseline,
  flattenViolations,
  readBaselineSuppressions,
} from '../scripts/quality-gate.mjs'

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))

test('the suppression ledger is count-based: growth beyond the baseline is reported', () => {
  const baseline = new Map([['src/index.ts::@typescript-eslint/no-unused-vars', 20]])
  const current = flattenViolations({ 'src/index.ts': { '@typescript-eslint/no-unused-vars': 21 } })
  const growth = diffSuppressionBaseline(current, baseline)
  assert.equal(growth.length, 1)
  assert.equal(growth[0]?.key, 'src/index.ts::@typescript-eslint/no-unused-vars')
  assert.equal(growth[0]?.kind, 'count-growth')
  assert.equal(growth[0]?.before, 20)
  assert.equal(growth[0]?.after, 21)
})

test('a violation in a file the ledger never mentions is reported as a new entry', () => {
  const growth = diffSuppressionBaseline(
    flattenViolations({ 'src/new-module.ts': { eqeqeq: 1 } }),
    new Map(),
  )
  assert.equal(growth.length, 1)
  assert.equal(growth[0]?.kind, 'new-entry')
  assert.equal(growth[0]?.key, 'src/new-module.ts::eqeqeq')
})

test('a suppressed file staying at its recorded count adds nothing (no false alarm)', () => {
  const baseline = flattenViolations({ 'scripts/e2e.mjs': { 'no-console': 2 } })
  assert.deepEqual(diffSuppressionBaseline(baseline, baseline), [])
})

test('a violation the ruleset really catches reaches the gate (end-to-end probe)', async () => {
  const { ESLint } = await import('eslint')
  const eslint = new ESLint({
    cwd: root,
    overrideConfigFile: path.join(root, 'eslint.config.mjs'),
  })
  const [result] = await eslint.lintText(
    'const deliberatelyUnused = 1\nif ((globalThis as Record<string, unknown>).x == null) {}\n',
    {
      filePath: path.join(root, 'src/quality-gate-probe.ts'),
    },
  )
  assert.ok(result !== undefined)
  const rules = result.messages.map((m) => m.ruleId)
  assert.ok(
    rules.includes('@typescript-eslint/no-unused-vars'),
    '@typescript-eslint/no-unused-vars must fire on the probe: ' + rules.join(','),
  )
  assert.ok(rules.includes('eqeqeq'), 'eqeqeq must fire on the probe: ' + rules.join(','))
  const counts: Record<string, Record<string, number>> = {}
  for (const m of result.messages) {
    if (m.severity !== 2) continue
    const ruleId = m.ruleId ?? '(parse-error)'
    counts['src/quality-gate-probe.ts'] = counts['src/quality-gate-probe.ts'] ?? {}
    counts['src/quality-gate-probe.ts']![ruleId] =
      (counts['src/quality-gate-probe.ts']![ruleId] ?? 0) + 1
  }
  assert.ok(
    diffSuppressionBaseline(
      flattenViolations(counts),
      readBaselineSuppressions(path.join(root, 'eslint-suppressions.json')),
    ).length >= 2,
  )
})

test('the committed suppression ledger stays parseable, non-negative, and zeroed out', () => {
  const baseline = readBaselineSuppressions(path.join(root, 'eslint-suppressions.json'))
  assert.equal(baseline.size, 0, '历史 ESLint 抑制基线已清零，不应再出现存量抑制条目')
  for (const [key, count] of baseline) {
    assert.ok(
      Number.isInteger(count) && count >= 0,
      key + ' must carry a non-negative integer count',
    )
  }
})

test('门禁源码里没有「把 --suppress-all 指向仓库清单」的写法', () => {
  const source = readFileSync(path.join(root, 'scripts', 'quality-gate.mjs'), 'utf8')
  const codeLines = source.split('\n').filter((line) => {
    const trimmed = line.trim()
    return (
      trimmed.startsWith('//') === false &&
      trimmed.startsWith('*') === false &&
      trimmed.startsWith('/*') === false
    )
  })
  assert.equal(
    codeLines.some((line) => line.includes('--suppress-all')),
    false,
    '检查路径必须只读：要重建基线只能显式跑 npm run lint:baseline',
  )
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as {
    scripts: Record<string, string>
  }
  assert.ok(
    pkg.scripts['lint:baseline']?.includes('--suppress-all'),
    'lint:baseline 是唯一允许写基线的入口',
  )
  assert.equal(pkg.scripts.lint?.includes('--suppress-all'), false, 'npm run lint 不能改写基线')
  assert.equal(pkg.scripts.check?.includes('--suppress-all'), false, 'npm run check 不能改写基线')
})

test('真实 ESLint 输出对未登记违规报 new-entry，且比对不修改基线文件', async () => {
  const { ESLint } = await import('eslint')
  const ledgerPath = path.join(root, 'eslint-suppressions.json')
  const before = readFileSync(ledgerPath, 'utf8')
  const eslint = new ESLint({
    cwd: root,
    overrideConfigFile: path.join(root, 'eslint.config.mjs'),
  })
  const [result] = await eslint.lintText(
    'const unused = 1\nif ((globalThis as Record<string, unknown>).x == null) {}\n',
    {
      filePath: path.join(root, 'src', '__probe__.ts'),
    },
  )
  assert.ok(result !== undefined)
  const byFile: Record<string, Record<string, number>> = {}
  for (const message of result.messages) {
    if (message.severity !== 2) continue
    const ruleId = message.ruleId ?? '(parse-error)'
    byFile['src/__probe__.ts'] = byFile['src/__probe__.ts'] ?? {}
    byFile['src/__probe__.ts']![ruleId] = (byFile['src/__probe__.ts']![ruleId] ?? 0) + 1
  }
  const growth = diffSuppressionBaseline(
    flattenViolations(byFile),
    readBaselineSuppressions(ledgerPath),
  )
  assert.ok(growth.length >= 1, '未登记的新违规必须被算成增量：' + JSON.stringify(growth))
  assert.equal(growth[0]?.kind, 'new-entry')
  assert.equal(readFileSync(ledgerPath, 'utf8'), before, '比对过程不得改写基线')
})

test('the baseline test-count floor matches what the suite is held to', () => {
  const baseline = readFileSync(path.join(root, 'test', 'baseline.test.ts'), 'utf8')
  const declared = baseline.match(/assert\.ok\(total >= (\d+)/)
  assert.ok(declared !== null, 'baseline.test.ts 里找不到 total >= N 的条数断言')
  assert.equal(MIN_TESTS, Number(declared[1]))
  assert.equal(typeof flattenViolations, 'function')
  assert.equal(process.exitCode !== 1, true, 'importing the gate must not flip the exit code')
})
