// 真实豆包登录冒烟（不进 npm test；会起真实 Edge、读本机豆包 cookie、打真实 aily）。
//
// 用法：node test/real/doubao-login.mjs
// 前置：本机豆包桌面端已登录（桌面端 cookie 库可读）；可选 --timeout 120000。
//
// 输出：stdout 一行 `DOUBAO_LOGIN_RESULT {...}`（脱敏：不含 cookie value），
// 供 `scripts/feature-audit.mjs --layer real` 收集证据。

import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'

import { createDoubaoProvider } from '../../lib/providers/doubao/index.js'

const timeoutArg = process.argv.indexOf('--timeout')
const timeoutMs = timeoutArg === -1 ? 120000 : Number(process.argv[timeoutArg + 1] ?? 120000)
const userDataDir =
  process.argv.indexOf('--user-data-dir') === -1
    ? path.join(process.env.LOCALAPPDATA ?? '', 'Doubao', 'User Data')
    : process.argv[process.argv.indexOf('--user-data-dir') + 1]

const bazaarDir = path.join(os.tmpdir(), 'bz-real-doubao-login-' + String(Date.now()))
await fs.rm(bazaarDir, { recursive: true, force: true })

const provider = createDoubaoProvider({
  config: {
    bazaarDir,
    userDataDir,
    logger: {
      warn: (message) => process.stderr.write('WARN ' + String(message) + '\n'),
    },
  },
})

const started = performance.now()
const login = await provider.actions.login({
  providerId: 'doubao',
  sessionId: 'real-login-smoke',
  timeoutMs,
  onProgress: (stage, detail) =>
    process.stderr.write('STAGE ' + stage + ' ' + JSON.stringify(detail ?? {}) + '\n'),
})
const elapsedMs = Math.round(performance.now() - started)
const described = await provider.actions.describeSession()
const experts =
  login.ok === true && login.hasAily === true
    ? await provider.impl.expertMarket.listExperts({ refresh: true, page: 1, pageSize: 5 })
    : null
const vaultExists = await fs
  .access(provider.actions.paths().sessionFile)
  .then(() => true)
  .catch(() => false)

const result = {
  ok: login.ok === true && login.hasAily === true && experts?.ok === true && vaultExists,
  elapsedMs,
  login: {
    ok: login.ok,
    hasAily: login.hasAily,
    partial: login.partial,
    cookieCount: login.cookieCount,
    seedSource: login.seedSource,
    message: login.message,
    code: login.code,
  },
  describe: {
    ok: described.ok,
    source: described.source,
    cookieCount: described.cookieCount,
    hasAily: described.hasAily,
    hosts: described.hosts,
  },
  experts:
    experts?.ok === true
      ? {
          total: experts.total,
          first: experts.items?.[0]?.name ?? '',
          categories: experts.categories?.length ?? 0,
        }
      : experts,
  vaultExists,
}
await fs.rm(bazaarDir, { recursive: true, force: true }).catch(() => {})
process.stdout.write('DOUBAO_LOGIN_RESULT ' + JSON.stringify(result) + '\n')
process.exitCode = result.ok ? 0 : 1
