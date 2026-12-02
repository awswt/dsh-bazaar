/**
 * 逐文件 node --check：dist/、scripts/、examples/ 下每个 .js/.mjs 全过才算过。
 *
 * 源码在 src/（.ts）由 tsc 类型检查守住，构建后产物落在 dist/（.js）由本脚本逐字节验证
 * Node 可直接解析执行；scripts/ 与 examples/ 的 ESM 脚本同步纳入检查。
 */
import { existsSync, readdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import { forward } from './spawn-util.mjs'

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const dirs = ['dist', 'scripts', 'examples']

/** 递归收集可检查文件，返回相对仓库根的 POSIX 路径。 */
function collect(dir) {
  const abs = path.join(root, dir)
  if (!existsSync(abs)) return []
  const out = []
  for (const entry of readdirSync(abs, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    const relative = dir + '/' + entry.name
    if (entry.isDirectory()) {
      out.push(...collect(relative))
      continue
    }
    if (entry.name.endsWith('.fixture')) continue
    if (entry.name.endsWith('.js') || entry.name.endsWith('.mjs')) out.push(relative)
  }
  return out
}

const files = dirs.flatMap((dir) => collect(dir))

const failures = []
if (!existsSync(path.join(root, 'dist', 'index.js'))) {
  failures.push({ file: 'dist/index.js', detail: 'dist/ not built — run npm run build first' })
}
for (const file of files) {
  try {
    execFileSync(process.execPath, ['--check', file], { cwd: root, stdio: 'pipe' })
  } catch (error) {
    const detail = String((error && error.stderr) || error || '')
      .split('\n')
      .slice(0, 4)
      .join(' | ')
    failures.push({ file, detail })
  }
}

for (const f of failures) forward('CHECK_FAIL ' + f.file + ' :: ' + f.detail + '\n')
forward('checked ' + files.length + ' files, ' + failures.length + ' failed\n')
process.exitCode = failures.length === 0 ? 0 : 1
