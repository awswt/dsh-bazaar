/**
 * 生成 lib/client.js：把 lib/client/ 下的分片按文件名排序后原样拼接。
 *
 * ⚠️ `lib/client.js` 是生成物，不要手改。改代码改 `lib/client/` 里的分片，然后跑
 * `npm run build:client`（= `node scripts/build-client.mjs`）重新生成；提交前用
 * `node scripts/build-client.mjs --check` 或质量门确认产物与分片一致。
 *
 * 为什么是「直接 join('')」而不是套模板：分片是同一个 factory 体按顶层声明切开的
 * 连续字节，首片以 `window.__ModuleLoader__.load({` 开头、末片含 `return module.exports`，
 * 任何拼装装饰（banner、换行、缩进）都会改变产物字节。宿主按 client bundle 的
 * mtime/ctime/size 算 revision，产物一变就是一次重新加载，所以这里只做字节搬运。
 *
 * 零依赖：只用 node:fs / node:path / node:url。
 *
 * 用法：
 *   node scripts/build-client.mjs           写入 lib/client.js（内容已一致则不落盘）
 *   node scripts/build-client.mjs --check   只比较不写入；不一致时打印首个差异的行号
 *                                           与上下文，退出码 1；一致时退出码 0
 */
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const FRAGMENT_DIR = path.join(root, 'lib', 'client')
const OUTPUT_FILE = path.join(root, 'lib', 'client.js')

/** 读分片并按文件名排序：两位数字前缀就是拼接顺序。 */
export function readFragments(dir = FRAGMENT_DIR) {
  return readdirSync(dir)
    .filter((name) => name.endsWith('.js'))
    .sort()
    .map((name) => ({ name, text: readFileSync(path.join(dir, name), 'utf8') }))
}

/** 在内存里拼出完整 bundle；`--check` 与用例都走这一条逻辑。 */
export function buildClient(dir = FRAGMENT_DIR) {
  const fragments = readFragments(dir)
  return { fragments, bundle: fragments.map((fragment) => fragment.text).join('') }
}

/**
 * 逐行找首个差异，返回「行号 + 差异行前后各一行」的可读报告。
 * 与写入逻辑共用同一套比较：先纯文本相等判断，只有不等时才做逐行定位。
 */
export function describeDifference(expected, actual) {
  const expectedLines = expected.split('\n')
  const actualLines = actual.split('\n')
  const total = Math.max(expectedLines.length, actualLines.length)
  let index = 0
  while (index < total && expectedLines[index] === actualLines[index]) index += 1
  const from = Math.max(0, index - 1)
  const to = Math.min(total, index + 2)
  const block = (label, lines) => {
    const rows = ['  ' + label]
    for (let cursor = from; cursor < to; cursor += 1) {
      const mark = cursor === index ? '>' : ' '
      const text = lines[cursor] === undefined ? '<EOF>' : lines[cursor]
      rows.push('  ' + mark + ' ' + String(cursor + 1).padStart(5) + ' | ' + text)
    }
    return rows
  }
  return [
    'client bundle is stale: first difference at line ' + (index + 1),
    ...block('fragments → lib/client.js would be:', expectedLines),
    ...block('current lib/client.js:', actualLines),
  ].join('\n')
}

function main(argv) {
  const { fragments, bundle } = buildClient()
  const bytes = Buffer.byteLength(bundle, 'utf8')
  const checkOnly = argv.includes('--check')
  let current
  try {
    current = readFileSync(OUTPUT_FILE, 'utf8')
  } catch {
    current = null
  }

  if (current === bundle) {
    process.stdout.write(
      'client bundle is up to date (' + fragments.length + ' fragments, ' + bytes + ' bytes)\n',
    )
    return 0
  }
  if (checkOnly) {
    process.stdout.write(describeDifference(bundle, current === null ? '' : current) + '\n')
    return 1
  }
  writeFileSync(OUTPUT_FILE, bundle, 'utf8')
  process.stdout.write(
    'client bundle written (' + fragments.length + ' fragments, ' + bytes + ' bytes)\n',
  )
  return 0
}

if (
  process.argv[1] !== undefined &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
) {
  process.exitCode = main(process.argv.slice(2))
}
