// 豆包登录态的存储与解析。
//
// 豆包有两套接口域，登录态要求不一样：
//
//   www.doubao.com  —— 技能市场、连接器市场。只要 `.doubao.com` 的 cookie，
//                       豆包桌面端自己写在 cookie 库里，随时可读。
//   aily.doubao.com —— 伙伴（专家）市场。飞书 aPaaS 的 play API，除了
//                       `.doubao.com` 的 cookie，还要 `LARK_SUITE_ACCESS_TOKEN`。
//                       2026-12 实测：`user_token` 已不再签发，只带 suite token
//                       请求 `runtime_templates` 就是 200 / code 0；旧判据要求
//                       `user_token + LARK_SUITE_ACCESS_TOKEN` 同时存在，会让
//                       「浏览器里明明已登录」被误判成失败。
//
// 所以这里分两条来源：
//   1. 磁盘 cookie 库（cookies.ts）—— 零配置，开箱即用，覆盖技能+连接器。
//   2. provider 自己的 vault —— 由登录动作（login.ts）把浏览器里的全量 cookie
//      存进来，覆盖伙伴（专家）。**不依赖任何其它插件**，落点是本 provider 自己的
//      数据目录，凭据用 secret-seal 加密。
//
// 优先级：vault 优先。用户显式登录过一次，就说明他要的是那份登录态；
// 磁盘库只是「没登录时的保底」。
//
// 纪律：vault 里的 cookie 是凭据，绝不进日志、绝不进错误消息、绝不进返回值里
// 未脱敏的字段。对外只暴露「有哪些域、多少条、什么时候存的」。

import { promises as fs } from 'node:fs'
import path from 'node:path'

import { sealJson, unsealJson } from '../../core/secret-seal.js'
import { ensureDir, nowIso, renameWithRetry } from '../../core/util.js'
import { CODES, fail } from '../../provider/errors.js'
import type { FailEnvelope, LoggerLike } from '../../types/common.js'
import { buildCookieHeader, readDoubaoCookies } from './cookies.js'
import type { DoubaoCookie, ReadDoubaoCookiesOptions, ReadDoubaoCookiesResult } from './cookies.js'

/** vault 里登录态记录的版本号。改结构时递增，旧记录按版本降级处理。 */
const SESSION_VERSION = 1

/** 一次登录的有效期上限：cookie 本身会过期，这里只做一个兜底上限。 */
const SESSION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000

export interface CookieInput {
  host?: unknown
  domain?: unknown
  name?: unknown
  value?: unknown
  path?: unknown
  expiresAt?: unknown
  httpOnly?: unknown
  secure?: unknown
}

export interface CookieHostSummary {
  host: string
  count: number
}

export interface DoubaoSessionPaths {
  vault?: string
  sessionFile?: string
  userDataDir?: string
}

export interface DoubaoSessionOptions {
  paths?: DoubaoSessionPaths
  readCookies?: (options?: ReadDoubaoCookiesOptions) => Promise<ReadDoubaoCookiesResult>
  logger?: LoggerLike
}

export type DoubaoSessionSource = 'vault' | 'disk'

export interface DoubaoActiveSession {
  ok: true
  source: DoubaoSessionSource
  savedAt: string
  accountHint: string
  cookieCount: number
  hosts: CookieHostSummary[]
  hasAily: boolean
  cookieHeaderFor: (host: string) => string
}

export type EnsureSessionResult = DoubaoActiveSession | FailEnvelope

export interface LoginSeedResult {
  source: DoubaoSessionSource | 'none'
  cookies: DoubaoCookie[]
}

export interface SaveSessionPayload {
  cookies?: readonly CookieInput[] | unknown
  accountHint?: string
}

export type SaveSessionResult =
  | {
      ok: true
      savedAt: string
      cookieCount: number
      hosts: CookieHostSummary[]
      hasAily: boolean
    }
  | FailEnvelope

export type ClearSessionResult = { ok: true; cleared: boolean } | FailEnvelope

export interface DescribeSessionResult {
  ok: true
  source: 'vault' | 'none'
  savedAt: string
  cookieCount: number
  hosts: CookieHostSummary[]
  hasAily: boolean
}

export interface DoubaoSession {
  ensureSession: (ensureOptions?: { refresh?: boolean }) => Promise<EnsureSessionResult>
  saveSession: (payload?: SaveSessionPayload) => Promise<SaveSessionResult>
  clearSession: () => Promise<ClearSessionResult>
  describeSession: () => Promise<DescribeSessionResult>
  loginSeed: () => Promise<LoginSeedResult>
}

interface SessionRecord {
  source: DoubaoSessionSource
  cookies: DoubaoCookie[]
  savedAt: string
  accountHint: string
}

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code
    return typeof code === 'string' ? code : undefined
  }
  return undefined
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'object' && error !== null && 'message' in error) {
    return String((error as { message?: unknown }).message)
  }
  return String(error)
}

/**
 * 把 cookie 数组整理成「可安全序列化 + 可判断新鲜度」的形状。
 *
 * 只留发请求真正要用的字段。`expiresAt` 为 0 表示会话 cookie，不参与过期判断。
 */
function normalizeCookies(cookies: unknown): DoubaoCookie[] {
  const rows: DoubaoCookie[] = []
  for (const cookie of Array.isArray(cookies) ? cookies : []) {
    if (cookie === null || typeof cookie !== 'object') continue
    const raw = cookie as CookieInput
    const host = String(raw.host ?? raw.domain ?? '')
    const name = String(raw.name ?? '')
    const value = String(raw.value ?? '')
    if (host === '' || name === '') continue
    const expiresAt = Number(raw.expiresAt ?? 0)
    rows.push({
      host,
      name,
      value,
      path: String(raw.path ?? '/'),
      expiresAt: Number.isFinite(expiresAt) && expiresAt > 0 ? expiresAt : 0,
      httpOnly: raw.httpOnly === true,
      secure: raw.secure !== false,
    })
  }
  return rows
}

/** 统计一份 cookie 集合覆盖了哪些域，用于「登录了什么」的可读描述。 */
export function describeCookieHosts(cookies: unknown): CookieHostSummary[] {
  const counts = new Map<string, number>()
  for (const cookie of Array.isArray(cookies) ? cookies : []) {
    const raw = cookie !== null && typeof cookie === 'object' ? (cookie as CookieInput) : undefined
    const host = String(raw?.host ?? '')
    if (host === '') continue
    counts.set(host, (counts.get(host) ?? 0) + 1)
  }
  return Array.from(counts.entries())
    .sort((left, right) => left[0].localeCompare(right[0]))
    .map(([host, count]) => ({ host, count }))
}

/**
 * 判断一份 cookie 集合是否满足 aily（伙伴市场）的要求。
 *
 * 2026-12-02 实测：`aily.doubao.com/play/api/v1/runtime_templates` 只靠
 * `LARK_SUITE_ACCESS_TOKEN` 就能返回 200（code 0）；`user_token` 这个 cookie
 * 在新版豆包/飞书 SSO 里已经不再签发，旧判据要求两枚同时存在，会让登录动作
 * 永远等不到「成功」——用户浏览器里明明已登录，插件却在 3 分钟后把整份登录态
 * 丢掉。这里改为只认 `LARK_SUITE_ACCESS_TOKEN`。
 *
 * 保留对旧 `user_token` 的兼容：它出现时也不影响判断，只是不再是必要条件。
 */
export function hasAilyCredentials(cookies: unknown): boolean {
  for (const cookie of Array.isArray(cookies) ? cookies : []) {
    const raw = cookie !== null && typeof cookie === 'object' ? (cookie as CookieInput) : undefined
    if (String(raw?.name ?? '') === 'LARK_SUITE_ACCESS_TOKEN') return true
  }
  return false
}

/**
 * 创建豆包登录态管理器。
 */
export function createDoubaoSession(options?: DoubaoSessionOptions): DoubaoSession {
  const paths = options?.paths ?? {}
  const sessionFile = String(paths.sessionFile ?? '')
  const vaultDir = String(paths.vault ?? '')
  const userDataDir = String(paths.userDataDir ?? '')
  const readCookies =
    typeof options?.readCookies === 'function' ? options.readCookies : readDoubaoCookies
  const logger = options?.logger ?? {}

  /** 进程内缓存：同一轮对话里反复列市场不该反复解 vault、反复读 sqlite。 */
  let cached: SessionRecord | null = null

  /** 读 vault 里的登录态；没有、损坏、过期都回 null（不是错误——这是「未登录」）。 */
  async function readVaultSession(): Promise<SessionRecord | null> {
    if (sessionFile === '') return null
    let envelope: unknown
    try {
      const raw = await fs.readFile(sessionFile, 'utf8')
      envelope = JSON.parse(raw)
    } catch (error) {
      if (errorCodeOf(error) === 'ENOENT') return null
      logger.warn?.('[doubao] 读取登录态失败，按未登录处理：' + errorMessageOf(error))
      return null
    }
    if (envelope === null || typeof envelope !== 'object') return null
    const record = envelope as { v?: unknown; savedAt?: unknown; sealed?: unknown }
    if (Number(record.v) !== SESSION_VERSION) return null
    // savedAt 是 ISO 字符串，util 的 isExpired 认的是时间戳，这里自己算。
    const savedAtMs = Date.parse(String(record.savedAt ?? ''))
    if (Number.isFinite(savedAtMs) && Date.now() - savedAtMs > SESSION_MAX_AGE_MS) {
      logger.warn?.('[doubao] 登录态超过 30 天，按过期处理')
      return null
    }
    let payload: unknown
    try {
      payload = await unsealJson(record.sealed, { keyDir: vaultDir })
    } catch (error) {
      logger.warn?.('[doubao] 解开登录态失败（主密钥可能已更换）：' + errorMessageOf(error))
      return null
    }
    const unpacked =
      payload !== null && typeof payload === 'object'
        ? (payload as { cookies?: unknown; accountHint?: unknown })
        : undefined
    const cookies = normalizeCookies(unpacked?.cookies)
    if (cookies.length === 0) return null
    return {
      source: 'vault',
      cookies,
      savedAt: String(record.savedAt ?? ''),
      accountHint: typeof unpacked?.accountHint === 'string' ? unpacked.accountHint : '',
    }
  }

  /** 读磁盘 cookie 库。豆包没装、进程独占、库格式不认识都在这里折成「不可用」。 */
  async function readDiskSession(): Promise<SessionRecord | null> {
    if (userDataDir === '') return null
    const outcome = await readCookies({ userDataDir })
    if (outcome?.ok !== true) {
      logger.warn?.('[doubao] 磁盘 cookie 不可用：' + String(outcome?.message ?? 'unknown'))
      return null
    }
    const cookies = normalizeCookies(outcome.cookies)
    if (cookies.length === 0) return null
    return { source: 'disk', cookies, savedAt: '', accountHint: '' }
  }

  /**
   * 取当前可用的登录态。
   *
   * 返回值里的 `cookieHeaderFor(host)` 是唯一对外的发请求入口——cookie 值本身
   * 也在这个闭包里，调用方拿不到明文集合，避免顺手打进日志。
   */
  async function ensureSession(
    ensureOptions: { refresh?: boolean } = {},
  ): Promise<EnsureSessionResult> {
    if (cached !== null && ensureOptions.refresh !== true) return decorate(cached)

    const fromVault = await readVaultSession()
    if (fromVault !== null) {
      cached = fromVault
      return decorate(cached)
    }
    const fromDisk = await readDiskSession()
    if (fromDisk !== null) {
      cached = fromDisk
      return decorate(cached)
    }
    cached = null
    return fail(
      CODES.AUTH_MISSING,
      '没有读到豆包登录态：本机豆包客户端未登录，且集市里也没有保存过登录态。请先在豆包客户端登录，或在集市面板点「登录豆包」。',
      { userDataDir },
    )
  }

  /**
   * 给登录动作提供种子 cookie：vault 优先，磁盘次之。
   *
   * 只允许 provider 的 `login` 动作在进程内使用；返回值里的 cookie 值绝不进
   * 客户端回执、日志或错误消息。登录动作会把它们注入临时浏览器，换回
   * `LARK_SUITE_ACCESS_TOKEN` 后再整体落盘。
   */
  async function loginSeed(): Promise<LoginSeedResult> {
    const fromVault = await readVaultSession()
    if (fromVault !== null) {
      return { source: 'vault', cookies: fromVault.cookies }
    }
    const fromDisk = await readDiskSession()
    if (fromDisk !== null) {
      return { source: 'disk', cookies: fromDisk.cookies }
    }
    return { source: 'none', cookies: [] }
  }

  /** 把内部记录包装成对外形状（不暴露 cookie 明文数组）。 */
  function decorate(record: SessionRecord): DoubaoActiveSession {
    return {
      ok: true,
      source: record.source,
      savedAt: record.savedAt,
      accountHint: record.accountHint,
      cookieCount: record.cookies.length,
      hosts: describeCookieHosts(record.cookies),
      hasAily: hasAilyCredentials(record.cookies),
      cookieHeaderFor: (host: string) => buildCookieHeader(record.cookies, host),
    }
  }

  /**
   * 把一份 cookie 集合存进 vault（登录动作成功后调用）。
   */
  async function saveSession(payload?: SaveSessionPayload): Promise<SaveSessionResult> {
    const cookies = normalizeCookies(payload?.cookies)
    if (cookies.length === 0) {
      return fail(CODES.PARAM_INVALID, '登录结果里没有任何 cookie，拒绝写入空登录态', {})
    }
    if (sessionFile === '') {
      return fail(CODES.PARAM_INVALID, '没有配置登录态落点（sessionFile 为空）', {})
    }
    const envelope = {
      v: SESSION_VERSION,
      savedAt: nowIso(),
      sealed: await sealJson(
        { cookies, accountHint: String(payload?.accountHint ?? '') },
        { keyDir: vaultDir },
      ),
    }
    await ensureDir(path.dirname(sessionFile))
    const temp = sessionFile + '.tmp-' + process.pid + '-' + Date.now().toString(36)
    await fs.writeFile(temp, JSON.stringify(envelope, null, 2) + '\n', {
      encoding: 'utf8',
      mode: 0o600,
    })
    await renameWithRetry(temp, sessionFile)
    cached = null
    return {
      ok: true,
      savedAt: envelope.savedAt,
      cookieCount: cookies.length,
      hosts: describeCookieHosts(cookies),
      hasAily: hasAilyCredentials(cookies),
    }
  }

  /** 清掉 vault 里的登录态（退回磁盘库）。 */
  async function clearSession(): Promise<ClearSessionResult> {
    cached = null
    if (sessionFile === '') return { ok: true, cleared: false }
    try {
      await fs.unlink(sessionFile)
      return { ok: true, cleared: true }
    } catch (error) {
      if (errorCodeOf(error) === 'ENOENT') return { ok: true, cleared: false }
      return fail(CODES.PARAM_INVALID, '清除豆包登录态失败：' + errorMessageOf(error), {})
    }
  }

  /** 只报告登录态现状，不触发任何读取动作（用于 status 展示）。 */
  async function describeSession(): Promise<DescribeSessionResult> {
    const fromVault = await readVaultSession()
    if (fromVault !== null) {
      return {
        ok: true,
        source: 'vault',
        savedAt: fromVault.savedAt,
        cookieCount: fromVault.cookies.length,
        hosts: describeCookieHosts(fromVault.cookies),
        hasAily: hasAilyCredentials(fromVault.cookies),
      }
    }
    return {
      ok: true,
      source: 'none',
      savedAt: '',
      cookieCount: 0,
      hosts: [],
      hasAily: false,
    }
  }

  return { ensureSession, saveSession, clearSession, describeSession, loginSeed }
}
