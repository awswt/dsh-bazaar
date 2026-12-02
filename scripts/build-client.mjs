/**
 * 构建 dist/client.js：经 esbuild 将 src/client/ 模块化 TS/CSS 源码打包为
 * 符合 DSH 宿主 ModuleLoader 契约的单产物工厂脚本。
 *
 * 纪律：
 * - react / react-dom 必须保持 external，绝不打入产物；
 * - 产物包裹为 window.__ModuleLoader__.load({ id: 'dsh-bazaar', factory: function (require) { ... } })；
 * - 内容一致时不覆写磁盘文件（保持 mtime 稳定，避免宿主无谓重载）；
 * - 支持 `--check` 只读一致性校验，打印首个差异行号与上下文。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as esbuild from 'esbuild'

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
export const CLIENT_ENTRY = path.join(root, 'src', 'client', 'index.ts')
export const CLIENT_OUTPUT = path.join(root, 'dist', 'client.js')
export const MODULE_ID = 'dsh-bazaar'

/** 在内存里将 src/client 打包为单产物字符串；`--check` 与测试共用同一管线。 */
export async function buildClient(options = {}) {
  const entry = typeof options.entry === 'string' ? options.entry : CLIENT_ENTRY
  const result = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    metafile: true,
    format: 'cjs',
    platform: 'browser',
    target: 'es2020',
    external: ['react', 'react-dom'],
    loader: { '.css': 'text' },
    legalComments: 'none',
    charset: 'utf8',
    logLevel: 'silent',
  })
  const outputFile = result.outputFiles[0]
  if (outputFile === undefined) {
    throw new Error('esbuild produced no output for client bundle')
  }
  const inner = outputFile.text.replace(/\r\n/g, '\n').trimEnd()
  const bundle = [
    'window.__ModuleLoader__.load({',
    `  id: '${MODULE_ID}',`,
    '  factory: function (require) {',
    '    var module = { exports: {} }',
    '    var exports = module.exports',
    inner,
    '    return module.exports',
    '  },',
    '})',
    '',
  ].join('\n')
  const inputs = Object.keys(result.metafile?.inputs ?? {}).sort()
  return {
    bundle,
    bytes: Buffer.byteLength(bundle, 'utf8'),
    inputs,
    metafile: result.metafile,
  }
}

/** 逐行找首个差异，返回「行号 + 差异行前后各一行」的可读报告。 */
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
    ...block('src/client → dist/client.js would be:', expectedLines),
    ...block('current dist/client.js:', actualLines),
  ].join('\n')
}

async function main(argv) {
  const { bundle, bytes, inputs } = await buildClient()
  const checkOnly = argv.includes('--check')
  let current
  try {
    current = readFileSync(CLIENT_OUTPUT, 'utf8')
  } catch {
    current = null
  }

  if (current === bundle) {
    process.stdout.write(
      'client bundle is up to date (' + inputs.length + ' modules, ' + bytes + ' bytes)\n',
    )
    return 0
  }
  if (checkOnly) {
    process.stdout.write(describeDifference(bundle, current === null ? '' : current) + '\n')
    return 1
  }
  mkdirSync(path.dirname(CLIENT_OUTPUT), { recursive: true })
  writeFileSync(CLIENT_OUTPUT, bundle, 'utf8')
  process.stdout.write(
    'client bundle written (' + inputs.length + ' modules, ' + bytes + ' bytes)\n',
  )
  return 0
}

if (
  process.argv[1] !== undefined &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
) {
  process.exitCode = await main(process.argv.slice(2))
}
