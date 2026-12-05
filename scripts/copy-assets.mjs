import { copyFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(fileURLToPath(new URL('../package.json', import.meta.url)))
for (const asset of [join('src', 'core', 'legacy-sse-bridge.mjs')]) {
  const target = join('dist', dirname(asset).slice('src'.length + 1), 'legacy-sse-bridge.mjs')
  const targetAbs = join(root, target)
  mkdirSync(dirname(targetAbs), { recursive: true })
  copyFileSync(join(root, asset), targetAbs)
  process.stdout.write(`copied ${asset} -> ${target}\n`)
}
