/**
 * `lib/client.js` 是生成物：分片在 `lib/client/`，由 `scripts/build-client.mjs` 拼接。
 *
 * 这个文件守三件事，缺一条都会让「拆分源码」变成静默漂移：
 * 1. 分片按序拼接后与产物**逐字节**相同（附反向控制：对调两片必须不相等）；
 * 2. 分片数 ≥ 8，且首片真是 `window.__ModuleLoader__.load({` 那一端、末片含
 *    `return module.exports`；
 * 3. 三处「分片源不参与单文件检查」的登记（prettier / ESLint / check-syntax）都还在，
 *    并断言用例文件自己在 prettier 强制面内、产物没有被目录前缀顺手豁免。
 *
 * 为什么登记也要用例守：那三行看起来像噪声，删掉后 `npm run check` 仍可能全绿
 * （prettier 会尝试格式化半截作用域、ESLint 会满屏 no-undef、node --check 直接语法错误），
 * 而后人最省事的「修复」就是再删一次登记。这里让删除先变红。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { buildClient } from '../scripts/build-client.mjs'

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const fragmentDir = path.join(root, 'lib', 'client')
const productFile = path.join(root, 'lib', 'client.js')

/** 首个差异：返回行号与两侧内容，断言失败时能直接定位到切坏的字节。 */
function firstDifference(expected, actual) {
  const expectedLines = expected.split('\n')
  const actualLines = actual.split('\n')
  const total = Math.max(expectedLines.length, actualLines.length)
  for (let index = 0; index < total; index += 1) {
    if (expectedLines[index] !== actualLines[index]) {
      return {
        line: index + 1,
        expected: expectedLines[index] === undefined ? '<EOF>' : expectedLines[index],
        actual: actualLines[index] === undefined ? '<EOF>' : actualLines[index],
      }
    }
  }
  return null
}

test('分片按序拼接与 lib/client.js 逐字节相同', () => {
  const { fragments, bundle } = buildClient(fragmentDir)
  const product = readFileSync(productFile, 'utf8')
  const difference = firstDifference(product, bundle)
  assert.equal(
    difference,
    null,
    difference === null
      ? ''
      : `首个差异在第 ${difference.line} 行\n  产物: ${difference.expected}\n  分片: ${difference.actual}`,
  )
  assert.equal(Buffer.byteLength(bundle, 'utf8'), Buffer.byteLength(product, 'utf8'))
  assert.ok(fragments.length > 0, '分片目录为空：构建脚本会把 client.js 写成空文件')
})

test('反向控制：对调两片后必须不等于产物，且首尾分片可识别', () => {
  const { fragments, bundle } = buildClient(fragmentDir)
  const product = readFileSync(productFile, 'utf8')
  assert.ok(fragments.length >= 8, `expected ≥8 fragments, got ${fragments.length}`)
  for (const fragment of fragments) {
    assert.match(fragment.name, /^\d{2}-.+\.js$/, `分片名须以两位数字前缀排序：${fragment.name}`)
  }

  // 反向控制：把第 2、3 片的内容对调。若上一条的比较是恒真（比如拿产物和自己比），
  // 这里会照样相等；真实比较则必然不等。
  const swapped = fragments.map((fragment, index) => {
    if (index === 1) return fragments[2].text
    if (index === 2) return fragments[1].text
    return fragment.text
  })
  assert.notEqual(swapped.join(''), product)
  assert.notEqual(swapped.join(''), bundle)

  // 首尾分片必须真是同一条 factory 的两端：首片有加载入口，末片有导出与闭合。
  assert.ok(fragments[0].text.includes('window.__ModuleLoader__.load({'))
  assert.ok(fragments[fragments.length - 1].text.includes('return module.exports'))
})

/** .prettierignore 里的登记必须是精确目录行 `/lib/client/`（不接受通配）。 */
function prettierIgnoresFragmentDir(text) {
  return text.split('\n').some((line) => line.trim() === '/lib/client/')
}

/** ESLint ignores 里的登记必须是 `lib/client/**`。 */
function eslintIgnoresFragmentDir(text) {
  return text.includes("'lib/client/**'")
}

/** check-syntax 必须按目录名跳过，而不是碰巧没扫到。 */
function syntaxSkipsFragmentDir(text) {
  return (
    /CLIENT_FRAGMENT_DIR\s*=\s*'lib\/client'/.test(text) &&
    /relative === CLIENT_FRAGMENT_DIR/.test(text)
  )
}

test('三处「分片源不参与单文件检查」的登记都还在（含反向控制）', () => {
  const prettierIgnore = readFileSync(path.join(root, '.prettierignore'), 'utf8')
  const eslintConfig = readFileSync(path.join(root, 'eslint.config.js'), 'utf8')
  const checkSyntax = readFileSync(path.join(root, 'scripts', 'check-syntax.mjs'), 'utf8')

  // 反向控制：三个判定函数在「没有登记」的文本上必须为 false，否则下面的 true 不算证据。
  assert.equal(
    prettierIgnoresFragmentDir('# 注释里的 /lib/client/ 不是登记行\n/lib/client.js'),
    false,
  )
  assert.equal(eslintIgnoresFragmentDir("ignores: ['lib/client.js', 'lib/clients/**']"), false)
  assert.equal(syntaxSkipsFragmentDir("const OTHER = 'lib/client'"), false)

  assert.equal(prettierIgnoresFragmentDir(prettierIgnore), true, '.prettierignore 缺 /lib/client/')
  assert.equal(eslintIgnoresFragmentDir(eslintConfig), true, 'eslint.config.js 缺 lib/client/**')
  assert.equal(
    syntaxSkipsFragmentDir(checkSyntax),
    true,
    'scripts/check-syntax.mjs 缺跳过 lib/client 的目录判定',
  )
})

/** .prettierignore 的目录/精确文件两张表（口径同 test/baseline.test.mjs，不实现通配）。 */
function readIgnoreList() {
  const dirs = []
  const files = []
  for (const raw of readFileSync(path.join(root, '.prettierignore'), 'utf8').split('\n')) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#')) continue
    const normalized = line.replace(/^\//, '')
    if (line.endsWith('/')) dirs.push(normalized)
    else files.push(normalized)
  }
  return { dirs, files }
}

function isIgnored(relative, list) {
  if (list.files.includes(relative)) return true
  return list.dirs.some((dir) => relative === dir.slice(0, -1) || relative.startsWith(dir))
}

test('用例文件在 prettier 强制面内，产物没被目录前缀顺手豁免', () => {
  const list = readIgnoreList()
  assert.equal(isIgnored('test/client-build.test.mjs', list), false)
  // 产物必须仍在强制面内：`/lib/client/` 是目录前缀，不能把 `lib/client.js` 一起吞掉。
  assert.equal(isIgnored('lib/client.js', list), false)
  // 反向控制：分片本身必须被判成免检，否则上面的 false 可能只是解析器读空了。
  assert.equal(isIgnored('lib/client/00-header-and-constants.js', list), true)
  // 反向控制：精确文件登记仍然生效。
  assert.equal(isIgnored('lib/auth.js', list), true)
})
