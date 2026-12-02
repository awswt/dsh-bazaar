// 豆包登录动作：起一个带调试端口的 Edge，让用户在里面完成豆包/飞书登录，
// 然后把它拿到的全量 cookie 收进本 provider 自己的 vault。
//
// 为什么必须这么做：伙伴（专家）市场在 `aily.doubao.com`，那是飞书 aPaaS 的
// play API，要求 `LARK_SUITE_ACCESS_TOKEN`（2026-12-02 实测：只需要这一枚，
// 旧版要求的 `user_token` 已不再签发）。这枚 cookie 只在「浏览器里真的走过
// 一次豆包/飞书 SSO」之后才存在——豆包桌面端的 cookie 库里没有，任何纯 HTTP
// 手段都换不到（试过 6 个换 token 的接口，全部只回 Set-Cookie `bd_sso_hi3jfd`）。
//
// 所以登录是一次真实的浏览器交互：用户扫码/授权，我们把结果收下来。
//
// 两条路径：
//   1. 静默续期：vault/磁盘里已有豆包站点登录态时，把 cookie 注入临时浏览器，
//      打开 www.doubao.com/chat，让 SSO 自动补发 `LARK_SUITE_ACCESS_TOKEN`；
//      拿到就落盘，全程不需要用户再扫一次码。
//   2. 交互登录：没有可用种子 cookie 时，打开豆包登录页等用户扫码；一旦检测到
//      `sessionid`，自动跳到 aily 伙伴市场顶级页，让飞书 SSO 在第一方上下文里
//      完成，再收 `LARK_SUITE_ACCESS_TOKEN`。
//
// 三条纪律：
//
// 1. **不依赖别的插件**。不读 dsh-connect-doubao、不读别的 provider 的 vault。
//    起自己的浏览器、用自己的临时 profile、写自己的 vault。
//
// 2. **用临时 profile，不用用户的日常 profile**。日常 profile 被正在运行的
//    豆包/Edge 独占（实测 `WinError 32`），而且不该把用户的浏览数据卷进来。
//
// 3. **拿到 cookie 立刻关浏览器**。临时 profile 目录也删掉——里面是明文
//    cookie 库，留着没有意义只有风险。

import { spawn, type ChildProcess } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { createServer } from 'node:net'
import os from 'node:os'
import path from 'node:path'

import { sleep } from '../../core/util.js'
import { CODES, fail } from '../../provider/errors.js'
import type { FailEnvelope, LoggerLike, PlainObject } from '../../types/common.js'
import { hasAilyCredentials } from './auth.js'
import { loadCookieKey, readCookiesFromDb } from './cookies.js'
import type { DoubaoCookie } from './cookies.js'

/** 登录页：豆包主站。未登录时这里会给出明确的「登录」入口。 */
const LOGIN_URL = 'https://www.doubao.com/chat'

/** 伙伴市场顶级页：登录成功后跳到这里，让飞书 SSO 在第一方上下文里补 token。 */
const AILY_URL = 'https://aily.doubao.com/doubao/market/buddies'

/**
 * 轮询间隔与总超时。
 *
 * 用户扫码授权通常 20–60 秒，这里给 3 分钟。**不能给 5 分钟**：登录动作是同步等在这条
 * HTTP 请求里的，而 Node HTTP server 的默认 `requestTimeout` 正好也是 300000ms——两个
 * 5 分钟相等意味着「用户刚好在最后几秒完成授权」时，宿主会先掐断连接，前端只能看到
 * 一句「请求没有发出去或没有回应」，而不是我们精心写好的「已读到 N 条 cookie 但缺飞书
 * 凭据」。留出两分钟余量，超时解释权就还在我们自己手里。
 */
const POLL_INTERVAL_MS = 1500
const DEFAULT_TIMEOUT_MS = 3 * 60 * 1000

/**
 * 注入种子 cookie 后，先给豆包主站 6 秒跑完 SSO，再跳伙伴市场。
 *
 * 实测（2026-12-02）：把桌面端 cookie 注入临时 Edge 后直接跳 aily，页面虽然能打开、
 * 但 `LARK_SUITE_ACCESS_TOKEN` 不会出现；先在 www.doubao.com/chat 停 6 秒，
 * 这枚 cookie 就会被 SSO 补发。跳早了等于把「登录成功」误判成「没有凭据」。
 */
const LOGIN_PAGE_GRACE_MS = 6000

/** 跳到 aily 后 8 秒仍没有 suite token，就再 reload 一次（跨站 SSO 偶尔晚一拍）。 */
const AILY_RELOAD_AFTER_MS = 8000

/** 候选浏览器路径（本机只有 Edge 也够用，Chrome 存在时优先用它）。 */
const BROWSER_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
]

export interface CdpCookiePayload {
  name: string
  value: string
  domain: string
  path: string
  secure: boolean
  httpOnly: boolean
  expires?: number
}

export interface CookieLike {
  host?: unknown
  name?: unknown
  value?: unknown
  path?: unknown
  expiresAt?: unknown
  httpOnly?: unknown
  secure?: unknown
}

export interface DoubaoLoginOptions {
  onProgress?: (stage: string, detail?: PlainObject) => void
  timeoutMs?: number
  browserPath?: string
  seedCookies?: readonly CookieLike[]
  logger?: LoggerLike
}

export interface DoubaoLoginSuccess {
  ok: true
  cookies: CookieLike[]
  accountHint: string
  partial?: boolean
  message?: string
}

export type DoubaoLoginResult = DoubaoLoginSuccess | FailEnvelope

interface CdpClient {
  send: (method: string, params?: PlainObject) => Promise<unknown>
  close: () => void
}

interface CdpTarget {
  type?: unknown
  url?: unknown
  webSocketDebuggerUrl?: unknown
}

function asRecord(value: unknown): PlainObject | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  return value as PlainObject
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'object' && error !== null && 'message' in error) {
    return String((error as { message?: unknown }).message)
  }
  return String(error)
}

/** 找一个空闲端口给调试端点用。 */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

/** 定位一个可用的浏览器可执行文件。 */
async function findBrowser(): Promise<string> {
  if (
    typeof process.env.DOUBAO_LOGIN_BROWSER === 'string' &&
    process.env.DOUBAO_LOGIN_BROWSER !== ''
  ) {
    return process.env.DOUBAO_LOGIN_BROWSER
  }
  for (const candidate of BROWSER_CANDIDATES) {
    try {
      await fs.access(candidate)
      return candidate
    } catch {
      continue
    }
  }
  return ''
}

/** 等调试端点起来。 */
async function waitForEndpoint(port: number, timeoutMs: number): Promise<PlainObject | null> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const response = await fetch('http://127.0.0.1:' + port + '/json/version', {
        signal: AbortSignal.timeout(1500),
      })
      if (response.ok) {
        const json: unknown = await response.json()
        return asRecord(json)
      }
    } catch {
      // 还没起来，继续等。
    }
    await sleep(300)
  }
  return null
}

/**
 * 一个极简 CDP 客户端：只用到 cookie 读取、`Page.navigate` 与 `Network.setCookies`。
 *
 * 不用第三方库——仓库的依赖只有 fflate/tar/yaml，为了一次登录加一个 CDP
 * 客户端不合适；Node 22 自带全局 WebSocket，够用。
 */
function connectCdp(wsUrl: string): Promise<CdpClient> {
  return new Promise((resolve, reject) => {
    // 走 globalThis：Node 22 把它挂在全局上，但 eslint 的默认 globals 里没有
    // 这个浏览器名字，直接写裸标识符会被判 no-undef。
    const socket = new globalThis.WebSocket(wsUrl)
    const pending = new Map<
      number,
      { resolve: (value: unknown) => void; reject: (reason: unknown) => void }
    >()
    let nextId = 1
    let closed = false

    const timer = setTimeout(() => {
      if (!closed) {
        closed = true
        try {
          socket.close()
        } catch {
          // 关不掉也无所谓，超时已经算失败。
        }
        reject(new Error('连接调试端点超时'))
      }
    }, 10000)

    socket.addEventListener('open', () => {
      clearTimeout(timer)
      resolve({
        send(method: string, params?: PlainObject) {
          return new Promise((resolveSend, rejectSend) => {
            const id = nextId
            nextId += 1
            pending.set(id, { resolve: resolveSend, reject: rejectSend })
            try {
              socket.send(JSON.stringify({ id, method, params: params ?? {} }))
            } catch (error) {
              pending.delete(id)
              rejectSend(error)
            }
          })
        },
        close() {
          if (closed) return
          closed = true
          try {
            socket.close()
          } catch {
            // 忽略关闭异常。
          }
        },
      })
    })

    socket.addEventListener('message', (event) => {
      let parsed: unknown
      try {
        parsed = JSON.parse(String(event.data))
      } catch {
        return
      }
      const frame = asRecord(parsed)
      if (frame === null || typeof frame.id !== 'number') return
      const entry = pending.get(frame.id)
      if (entry === undefined) return
      pending.delete(frame.id)
      if (frame.error !== undefined) {
        const errRecord = asRecord(frame.error)
        entry.reject(new Error(String(errRecord?.message ?? 'CDP 错误')))
      } else {
        entry.resolve(frame.result)
      }
    })

    socket.addEventListener('error', () => {
      clearTimeout(timer)
      if (!closed) {
        closed = true
        reject(new Error('连不上浏览器调试端点'))
      }
    })

    socket.addEventListener('close', () => {
      clearTimeout(timer)
      closed = true
      for (const entry of pending.values()) entry.reject(new Error('调试连接已断开'))
      pending.clear()
    })
  })
}

/** 从 CDP 的 cookie 形状转成我们内部的 cookie 形状。 */
function toInternalCookie(cookie: unknown): DoubaoCookie {
  const raw = asRecord(cookie)
  return {
    host: String(raw?.domain ?? ''),
    name: String(raw?.name ?? ''),
    value: String(raw?.value ?? ''),
    path: String(raw?.path ?? '/'),
    // CDP 给的是秒；0 或 -1 表示会话 cookie。
    expiresAt: Number(raw?.expires) > 0 ? Math.round(Number(raw?.expires) * 1000) : 0,
    httpOnly: raw?.httpOnly === true,
    secure: raw?.secure === true,
  }
}

/** 从内部 cookie 形状转回 CDP 的 setCookies 形状（用于注入桌面端登录态）。 */
function toCdpCookie(cookie?: CookieLike | null): CdpCookiePayload {
  const expires = Number(cookie?.expiresAt) > 0 ? Math.floor(Number(cookie?.expiresAt) / 1000) : 0
  const shaped: CdpCookiePayload = {
    name: String(cookie?.name ?? ''),
    value: String(cookie?.value ?? ''),
    domain: String(cookie?.host ?? ''),
    path: String(cookie?.path ?? '/'),
    secure: cookie?.secure === true,
    httpOnly: cookie?.httpOnly === true,
  }
  if (expires > 0) shaped.expires = expires
  return shaped
}

/** 只要豆包/飞书相关域的 cookie，别把浏览器里所有站点的凭据收进来。 */
function isRelevantHost(host: string): boolean {
  const lowered = host.toLowerCase()
  return (
    lowered.endsWith('doubao.com') ||
    lowered.endsWith('feishu.cn') ||
    lowered.endsWith('bytedance.com') ||
    lowered.endsWith('snssdk.com')
  )
}

/** 是否已经在豆包主站完成登录。`sessionid` 是登录成功的稳定标志。 */
function hasDoubaoLogin(cookies: readonly CookieLike[]): boolean {
  return cookies.some(
    (cookie) => cookie.name === 'sessionid' && String(cookie.host ?? '').includes('doubao.com'),
  )
}

/**
 * 豆包主站登录的四枚核心 cookie（参考 dsh-connect-doubao 的 `CORE_AUTH_COOKIE_NAMES`）。
 *
 * `sessionid` 单独出现只说明「登录已开始」，`sid_tt`/`uid_tt`/`sessionid_ss` 补齐才代表
 * 这套登录态能被后续请求正常使用。部分成功落盘前必须过这一关，否则会把半截会话
 * 存进 vault，下一次请求仍然 401。
 */
const CORE_DOUBAO_COOKIE_NAMES = ['sessionid', 'sessionid_ss', 'sid_tt', 'uid_tt']

function hasCoreDoubaoLogin(cookies: readonly CookieLike[]): boolean {
  const seen = new Set<string>()
  for (const cookie of cookies) {
    if (String(cookie.host ?? '').includes('doubao.com') && typeof cookie.name === 'string') {
      seen.add(cookie.name)
    }
  }
  return CORE_DOUBAO_COOKIE_NAMES.every((name) => seen.has(name))
}

/**
 * 读浏览器里的 cookie：优先 `Storage.getCookies`（含 partitioned），
 * 失败再退回 `Network.getAllCookies`。
 */
async function readBrowserCookies(cdp: CdpClient, logger: LoggerLike): Promise<DoubaoCookie[]> {
  let raw: unknown[] = []
  try {
    const storage = asRecord(await cdp.send('Storage.getCookies', {}))
    if (Array.isArray(storage?.cookies)) raw = storage.cookies
  } catch (error) {
    logger.warn?.('[doubao] Storage.getCookies 失败：' + errorMessageOf(error))
  }
  if (raw.length === 0) {
    try {
      const network = asRecord(await cdp.send('Network.getAllCookies', {}))
      if (Array.isArray(network?.cookies)) raw = network.cookies
    } catch (error) {
      logger.warn?.('[doubao] Network.getAllCookies 失败：' + errorMessageOf(error))
    }
  }
  return raw.map(toInternalCookie).filter((cookie) => isRelevantHost(cookie.host))
}

/**
 * 浏览器被用户关掉后的兜底：临时 profile 里的 cookie 库已经落盘，
 * 用同一套 DPAPI 解密读出来，避免「登录完顺手关窗口 = 白登录」。
 */
async function readProfileCookies(profileDir: string): Promise<DoubaoCookie[]> {
  try {
    const keyOutcome = await loadCookieKey(profileDir)
    if (keyOutcome.ok !== true) return []
    const dbPath = path.join(profileDir, 'Default', 'Network', 'Cookies')
    const dbOutcome = await readCookiesFromDb(dbPath, keyOutcome.key)
    if (dbOutcome.ok !== true) return []
    return dbOutcome.cookies.filter((cookie) => isRelevantHost(cookie.host))
  } catch {
    return []
  }
}

/** 合并两份 cookie：同一 host+name 以新集合为准，避免登录后只用浏览器子集把旧态变窄。 */
function mergeCookies<T extends CookieLike>(
  seed: readonly T[] | null | undefined,
  fresh: readonly T[] | null | undefined,
): T[] {
  const merged = new Map<string, T>()
  for (const cookie of Array.isArray(seed) ? seed : []) {
    if (cookie === null || typeof cookie !== 'object') continue
    merged.set(String(cookie.host) + '\u0000' + String(cookie.name), cookie)
  }
  for (const cookie of Array.isArray(fresh) ? fresh : []) {
    if (cookie === null || typeof cookie !== 'object') continue
    merged.set(String(cookie.host) + '\u0000' + String(cookie.name), cookie)
  }
  return Array.from(merged.values())
}

/**
 * 仅供单元测试的纯函数出口；不进入 provider 的对外方法面。
 *
 * 登录的浏览器编排无法在单测里真起 Edge，但「cookie 合并 / 登录判定 / CDP 形状」
 * 是纯函数，值得被单独钉住——2026-12-02 的登录失败正是判据与 query 编码两处纯逻辑。
 */
export const loginInternals = {
  mergeCookies,
  hasDoubaoLogin,
  hasCoreDoubaoLogin,
  isRelevantHost,
  toCdpCookie,
}

/**
 * 执行一次登录：起浏览器 → 等用户授权 → 收 cookie → 关浏览器 → 清临时 profile。
 */
export async function performDoubaoLogin(
  options: DoubaoLoginOptions = {},
): Promise<DoubaoLoginResult> {
  const timeoutMs =
    typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs)
      ? Math.max(15000, options.timeoutMs)
      : DEFAULT_TIMEOUT_MS
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {}
  const logger = options.logger ?? {}
  const seedCookies = Array.isArray(options.seedCookies) ? options.seedCookies : []

  const browserPath =
    typeof options.browserPath === 'string' && options.browserPath !== ''
      ? options.browserPath
      : await findBrowser()
  if (browserPath === '') {
    return fail(
      CODES.PARAM_INVALID,
      '本机找不到可用的 Chrome/Edge，无法打开登录页。可用 DOUBAO_LOGIN_BROWSER 指定浏览器路径。',
      { candidates: BROWSER_CANDIDATES },
    )
  }

  const port = await freePort()
  const profileDir = path.join(
    os.tmpdir(),
    'doubao-login-' + process.pid + '-' + Date.now().toString(36),
  )

  let child: ChildProcess | undefined
  let cdp: CdpClient | undefined
  let navigatedAily = false
  let browserClosed = false
  try {
    onProgress('launching', { browserPath, port, seedCount: seedCookies.length })
    child = spawn(
      browserPath,
      [
        '--remote-debugging-port=' + port,
        '--user-data-dir=' + profileDir,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-sync',
        // Edge 新 profile 会先弹「同步你的浏览数据」，那是一个 page target，
        // 会抢走第一屏并且让用户看不到登录页；这里直接关掉这个推广。
        '--disable-features=msEdgeSyncPromo,EdgeSyncPromo,msEdgeIdentityPromo,Translate',
        LOGIN_URL,
      ],
      { detached: false, stdio: 'ignore', windowsHide: false },
    )
    child.once('exit', () => {
      browserClosed = true
    })

    const version = await waitForEndpoint(port, 20000)
    if (version === null) {
      return fail(CODES.MARKET_UNAVAILABLE, '浏览器调试端点没有起来，无法读取登录结果', { port })
    }
    onProgress('waiting-authorization', { browser: version.Browser ?? '' })

    // 找一个 page target 连上去。`/json/list` 里挑 type=page 的第一个；
    // 若只有 edge:// 推广页，仍然用第一个（后面会 Page.navigate 到登录页）。
    const listResponse = await fetch('http://127.0.0.1:' + port + '/json/list', {
      signal: AbortSignal.timeout(3000),
    })
    const targets: unknown = listResponse.ok ? await listResponse.json() : []
    const pages: Array<{ url: string; webSocketDebuggerUrl: string }> = Array.isArray(targets)
      ? targets
          .filter((item): item is CdpTarget => item !== null && typeof item === 'object')
          .filter(
            (item): item is { type: 'page'; url?: unknown; webSocketDebuggerUrl: string } =>
              item.type === 'page' && typeof item.webSocketDebuggerUrl === 'string',
          )
          .map((item) => ({
            url: String(item.url ?? ''),
            webSocketDebuggerUrl: item.webSocketDebuggerUrl,
          }))
      : []
    const page =
      pages.find((item) => item.url.includes('doubao.com')) ??
      pages.find((item) => !item.url.startsWith('edge://')) ??
      pages[0]
    if (page === undefined) {
      return fail(CODES.MARKET_UNAVAILABLE, '浏览器里没有可用的页面，无法读取登录结果', { port })
    }

    cdp = await connectCdp(page.webSocketDebuggerUrl)
    await cdp.send('Network.enable', {})
    await cdp.send('Page.enable', {})

    if (seedCookies.length > 0) {
      try {
        await cdp.send('Network.setCookies', { cookies: seedCookies.map(toCdpCookie) })
        onProgress('silent-login', { seedCount: seedCookies.length })
      } catch (error) {
        logger.warn?.('[doubao] 注入桌面端 cookie 失败：' + errorMessageOf(error))
      }
    }
    await cdp.send('Page.navigate', { url: LOGIN_URL })

    const pageStartedAt = Date.now()
    let navigatedAt = 0
    let reloadedAily = false
    const deadline = Date.now() + timeoutMs
    let best: CookieLike[] = []
    let lastReadError = ''
    while (Date.now() < deadline) {
      await sleep(POLL_INTERVAL_MS)

      // 浏览器被关掉：CDP 已断，先用临时 profile 的 cookie 库补读一次。
      if (browserClosed) {
        const fromProfile = await readProfileCookies(profileDir)
        const merged = mergeCookies<CookieLike>(seedCookies, fromProfile)
        if (hasAilyCredentials(merged)) {
          onProgress('authorized', { cookieCount: merged.length, source: 'profile-db' })
          return { ok: true, cookies: merged, accountHint: 'browser-login' }
        }
        if (hasCoreDoubaoLogin(merged)) {
          return {
            ok: true,
            cookies: merged,
            accountHint: 'browser-login',
            partial: true,
            message:
              '已保存 ' +
              merged.length +
              ' 条豆包 cookie，但浏览器提前关闭，没有拿到伙伴市场凭据。可以再点一次登录补齐。',
          }
        }
        break
      }

      let cookies: DoubaoCookie[]
      try {
        cookies = await readBrowserCookies(cdp, logger)
        lastReadError = ''
      } catch (error) {
        lastReadError = errorMessageOf(error)
        logger.warn?.('[doubao] 读 cookie 失败：' + lastReadError)
        // 连接断了就尝试磁盘兜底；否则继续下一轮。
        if (lastReadError.includes('断开') || lastReadError.includes('closed')) {
          browserClosed = true
        }
        continue
      }

      const merged = mergeCookies<CookieLike>(seedCookies, cookies)
      const grew = merged.length > best.length
      // 每轮都替换 best：cookie 可能「条数不变但值被 SSO 轮换」，只按条数增长更新
      // 会把旧 sessionid 留到最后，超时部分成功时存的是过期会话。
      best = merged
      if (grew) {
        onProgress('collecting', {
          cookieCount: merged.length,
          hasAily: hasAilyCredentials(merged),
        })
      }
      if (hasAilyCredentials(merged)) {
        onProgress('authorized', { cookieCount: merged.length })
        return { ok: true, cookies: merged, accountHint: 'browser-login' }
      }

      // 用户已完成豆包主站登录、但伙伴市场凭据还没出现：先给主站 SSO 6 秒，
      // 再跳到 aily 顶级页，让飞书 SSO 在第一方上下文里补 token。
      if (
        !navigatedAily &&
        hasDoubaoLogin(merged) &&
        Date.now() - pageStartedAt >= LOGIN_PAGE_GRACE_MS
      ) {
        navigatedAily = true
        navigatedAt = Date.now()
        onProgress('authorizing-market', { cookieCount: merged.length })
        try {
          await cdp.send('Page.navigate', { url: AILY_URL })
        } catch (error) {
          logger.warn?.('[doubao] 跳转伙伴市场失败：' + errorMessageOf(error))
        }
      } else if (
        navigatedAily &&
        !reloadedAily &&
        Date.now() - navigatedAt >= AILY_RELOAD_AFTER_MS &&
        hasDoubaoLogin(merged)
      ) {
        // 跨站 SSO 偶尔晚一拍：reload 一次，别把已经登录成功的会话判死。
        reloadedAily = true
        try {
          await cdp.send('Page.reload', { ignoreCache: true })
        } catch (error) {
          logger.warn?.('[doubao] 刷新伙伴市场失败：' + errorMessageOf(error))
        }
      }
    }

    const partial = best.length > 0 && hasCoreDoubaoLogin(best)
    if (partial) {
      return {
        ok: true,
        cookies: best,
        accountHint: 'browser-login',
        partial: true,
        message:
          '已保存 ' +
          best.length +
          ' 条豆包 cookie，但还没有拿到伙伴市场需要的飞书授权凭据。' +
          '请在打开的浏览器里完成「飞书/伙伴市场」授权后重试；普通技能与连接器市场已经可用。',
      }
    }
    if (best.length > 0) {
      return fail(
        CODES.MARKET_AUTH_REQUIRED,
        '登录超时：读到了 ' +
          best.length +
          ' 条豆包 cookie，但没有拿到伙伴市场需要的飞书授权凭据，也没有检测到豆包主站登录。' +
          '请在打开的浏览器里完成「豆包」登录后重试。',
        { cookieCount: best.length, hasAily: false },
      )
    }
    return fail(
      CODES.MARKET_AUTH_REQUIRED,
      '登录超时：没有读到任何豆包 cookie，请确认已在浏览器里完成登录。' +
        (lastReadError === '' ? '' : '（最后一次读取错误：' + lastReadError + '）'),
      {},
    )
  } finally {
    // 顺序很重要：先断开调试连接，再关浏览器，最后删临时 profile。
    try {
      cdp?.close()
    } catch {
      // 忽略。
    }
    try {
      child?.kill()
    } catch {
      // 忽略。
    }
    // 给浏览器一点时间释放 profile 目录里的文件句柄，否则 rm 会 EBUSY。
    await sleep(600)
    try {
      await fs.rm(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    } catch (error) {
      logger.warn?.('[doubao] 临时 profile 没删干净：' + errorMessageOf(error))
    }
  }
}
