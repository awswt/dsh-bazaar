/**
 * `dist/client.js` 是生成物：由 `scripts/build-client.mjs` 经 esbuild 从 `src/client/` 模块化源码打包而来。
 *
 * 这个文件守四件事：
 * 1. `buildClient()` 实时打包结果与磁盘 `dist/client.js` 逐字节一致，且输入模块数 ≥ 20；
 * 2. 反向控制：产物带宿主 `window.__ModuleLoader__.load` 壳、`return module.exports` 结尾，
 *    保持 `react`/`react-dom` external 不打入包体，且改一字节会被 `describeDifference` 抓出；
 * 3. 三处旧分片免检登记（`.prettierignore` / `eslint.config.mjs` / `check-syntax.mjs`）已全部清理；
 * 4. 源码 `src/client/**` 与测试本身都在 prettier 强制面内，而构建产物目录 `dist/` 被正确排除。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { buildClient, CLIENT_OUTPUT, describeDifference } from '../scripts/build-client.mjs'

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))

function firstDifference(
  expected: string,
  actual: string,
): { line: number; expected: string; actual: string } | null {
  const expectedLines = expected.split('\n')
  const actualLines = actual.split('\n')
  const total = Math.max(expectedLines.length, actualLines.length)
  for (let index = 0; index < total; index += 1) {
    if (expectedLines[index] !== actualLines[index]) {
      return {
        line: index + 1,
        expected: expectedLines[index] ?? '<EOF>',
        actual: actualLines[index] ?? '<EOF>',
      }
    }
  }
  return null
}

test('src/client 经 esbuild 打包产物与 dist/client.js 逐字节相同', async () => {
  const { bundle, inputs } = await buildClient()
  const product = readFileSync(CLIENT_OUTPUT, 'utf8')
  const difference = firstDifference(product, bundle)
  assert.equal(
    difference,
    null,
    difference === null
      ? ''
      : `首个差异在第 ${difference.line} 行\n  产物: ${difference.expected}\n  现算: ${difference.actual}`,
  )
  assert.equal(Buffer.byteLength(bundle, 'utf8'), Buffer.byteLength(product, 'utf8'))
  assert.ok(inputs.length >= 20, `期望前端拆分为 ≥20 个独立模块，实际 ${inputs.length}`)
})

test('反向控制：产物保持 ModuleLoader 壳与 external react，篡改一字节可被检出', async () => {
  const { bundle } = await buildClient()
  const product = readFileSync(CLIENT_OUTPUT, 'utf8')

  assert.ok(product.startsWith('window.__ModuleLoader__.load({'))
  assert.ok(product.includes('factory: function (require) {'))
  assert.ok(product.includes('return module.exports'))
  assert.ok(product.includes('require("react")'), 'react 必须保持 external，不可内联打入产物')
  assert.equal(product.includes('react.production'), false, '不得把 react 运行时打入产物')

  // 反向控制：修改第 1 行必须与原产物不等，且 describeDifference 指出第 1 行差异。
  const mutated = '// mutated\n' + bundle
  assert.notEqual(mutated, product)
  const report = describeDifference(bundle, mutated)
  assert.match(report, /first difference at line 1/)
})

function hasLegacyFragmentExemptionInPrettier(text: string): boolean {
  return text.split('\n').some((line) => line.trim() === '/lib/client/')
}

function hasLegacyFragmentExemptionInEslint(text: string): boolean {
  return text.includes('lib/client/**')
}

function hasLegacyFragmentExemptionInSyntax(text: string): boolean {
  return /CLIENT_FRAGMENT_DIR\s*=\s*'lib\/client'/.test(text)
}

test('三处旧分片免检登记已彻底清零（含反向控制）', () => {
  const prettierIgnore = readFileSync(path.join(root, '.prettierignore'), 'utf8')
  const eslintConfig = readFileSync(path.join(root, 'eslint.config.mjs'), 'utf8')
  const checkSyntax = readFileSync(path.join(root, 'scripts', 'check-syntax.mjs'), 'utf8')

  // 反向控制：三个判定函数在含旧登记的文本上必须为 true。
  assert.equal(hasLegacyFragmentExemptionInPrettier('/lib/client/\n'), true)
  assert.equal(hasLegacyFragmentExemptionInEslint("ignores: ['lib/client/**']"), true)
  assert.equal(hasLegacyFragmentExemptionInSyntax("const CLIENT_FRAGMENT_DIR = 'lib/client'"), true)

  assert.equal(hasLegacyFragmentExemptionInPrettier(prettierIgnore), false)
  assert.equal(hasLegacyFragmentExemptionInEslint(eslintConfig), false)
  assert.equal(hasLegacyFragmentExemptionInSyntax(checkSyntax), false)
})

function readIgnoreList(): { dirs: string[]; files: string[] } {
  const dirs: string[] = []
  const files: string[] = []
  for (const raw of readFileSync(path.join(root, '.prettierignore'), 'utf8').split('\n')) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#')) continue
    const normalized = line.replace(/^\//, '')
    if (line.endsWith('/')) dirs.push(normalized)
    else files.push(normalized)
  }
  return { dirs, files }
}

function isIgnored(relative: string, list: { dirs: string[]; files: string[] }): boolean {
  if (list.files.includes(relative)) return true
  return list.dirs.some((dir) => relative === dir.slice(0, -1) || relative.startsWith(dir))
}

test('前端源码与用例文件均在 prettier 强制面内，构建产物 dist/ 被正确排除', () => {
  const list = readIgnoreList()
  assert.equal(isIgnored('test/client-build.test.ts', list), false)
  assert.equal(isIgnored('src/client/index.ts', list), false)
  assert.equal(isIgnored('src/client/composer/composer-entry.ts', list), false)
  // 反向控制：构建产物目录 dist/ 必须被忽略。
  assert.equal(isIgnored('dist/client.js', list), true)
  // 反向控制：精确文件登记仍然生效。
  assert.equal(isIgnored('CHANGELOG.md', list), true)
})
