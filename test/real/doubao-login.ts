// 真实豆包登录冒烟（不进 npm test；会起真实 Edge、读本机豆包 cookie、打真实 aily）。
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'

import { createDoubaoProvider } from '../../dist/providers/doubao/index.js'

const timeoutArg = process.argv.indexOf('--timeout')
const timeoutMs = timeoutArg === -1 ? 120000 : Number(process.argv[timeoutArg + 1] ?? 120000)
const userDataArg = process.argv.indexOf('--user-data-dir')
const userDataDir =
  userDataArg === -1
    ? path.join(process.env.LOCALAPPDATA ?? '', 'Doubao', 'User Data')
    : (process.argv[userDataArg + 1] ?? '')

const bazaarDir = path.join(os.tmpdir(), 'bz-real-doubao-login-' + String(Date.now()))
await fs.rm(bazaarDir, { recursive: true, force: true })

const provider = createDoubaoProvider({
  config: {
    bazaarDir,
    userDataDir,
    logger: {
      warn: (message: unknown) => process.stderr.write('WARN ' + String(message) + '\n'),
    },
  },
})

const started = performance.now()
const login = (await provider.actions.login({
  providerId: 'doubao',
  sessionId: 'real-login-smoke',
  timeoutMs,
  onProgress: (stage: string, detail?: unknown) =>
    process.stderr.write('STAGE ' + stage + ' ' + JSON.stringify(detail ?? {}) + '\n'),
})) as Record<string, unknown>
const elapsedMs = Math.round(performance.now() - started)
const described = await provider.actions.describeSession()
const experts =
  login.ok === true && login.hasAily === true
    ? ((await provider.impl.expertMarket.listExperts({
        refresh: true,
        page: 1,
        pageSize: 5,
      })) as Record<string, unknown>)
    : null
const vaultExists = await fs
  .access(provider.actions.paths().sessionFile)
  .then(() => true)
  .catch(() => false)

const items = Array.isArray(experts?.items) ? (experts.items as Array<{ name?: string }>) : []
const categories = Array.isArray(experts?.categories) ? experts.categories : []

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
          first: items[0]?.name ?? '',
          categories: categories.length,
        }
      : experts,
  vaultExists,
}
await fs.rm(bazaarDir, { recursive: true, force: true }).catch(() => {})
process.stdout.write('DOUBAO_LOGIN_RESULT ' + JSON.stringify(result) + '\n')
process.exitCode = result.ok ? 0 : 1
