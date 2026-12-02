// 真机 UI 运行器（开发测试用，不发布）。
//
// 用法：先带调试端口启动 DSH：
//   "D:\Program Files\deepseek harness\DeepSeek Harness.exe" --remote-debugging-port=9222
// 再运行：
//   node test/real/run.mjs --port 9222
//
// 只读写 `.workbuddy/audit/`，不改 DSH 配置、不动用户数据。

import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { CdpClient, waitForTargets } from './cdp-client.mjs'
import { runUiSuite } from './ui-suite.mjs'

const args = { port: 9222, out: null }
for (let i = 2; i < process.argv.length; i += 1) {
  if (process.argv[i] === '--port') args.port = Number(process.argv[++i] ?? 9222)
  else if (process.argv[i] === '--out') args.out = process.argv[++i] ?? null
}

const outDir = args.out ?? path.resolve(process.cwd(), '.workbuddy', 'audit')
const shotsDir = path.join(outDir, 'shots')
mkdirSync(shotsDir, { recursive: true })

const target = await waitForTargets(
  args.port,
  (item) =>
    item?.type === 'page' &&
    typeof item?.webSocketDebuggerUrl === 'string' &&
    (String(item.title).includes('豆包工作会话测试') ||
      String(item.title).includes('DeepSeek Harness')),
)
process.stdout.write('TARGET ' + JSON.stringify({ title: target.title, url: target.url }) + '\n')

const cdp = await new CdpClient(target.webSocketDebuggerUrl).connect()
let result
try {
  result = await runUiSuite({ cdp, shotsDir })
} finally {
  cdp.close()
}

const evidence = {
  checkedAt: new Date().toISOString(),
  target: { title: target.title, url: target.url },
  ok: result.ok,
  meta: result.meta,
  checks: result.checks,
  consoleErrors: result.consoleErrors,
  hostNetworkErrors: result.hostNetworkErrors,
  pluginErrors: result.pluginErrors,
  features: {},
}
for (const [id, value] of Object.entries(result.features)) {
  evidence.features[id] =
    value.skip === true
      ? { status: 'SKIP', ok: false, reason: value.evidence.join('；') }
      : { status: value.ok ? 'PASS' : 'FAIL', ok: value.ok, evidence: value.evidence.join('；') }
}
writeFileSync(path.join(outDir, 'ui-suite.json'), JSON.stringify(evidence, null, 2) + '\n', 'utf8')
process.stdout.write('UI_RESULT ' + JSON.stringify(evidence) + '\n')
process.exitCode = result.ok ? 0 : 1
