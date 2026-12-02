// 豆包市场接口的 HTTP 客户端。
//
// 这一层只干三件事：拼公共参数、拼 header、把「网络失败 / 业务失败 / 登录失效」
// 三种情况折成 provider 契约认的信封。它不认识任何具体接口的语义——那是
// experts.ts / skills.ts / connectors.ts 的事。
//
// 三个必须写对的细节，都是实测踩出来的：
//
// 1. 公共 query 参数缺一个就失败。豆包网关靠 `aid`/`device_platform`/`pc_version`
//    这套参数判定调用方是自家客户端，缺项直接拒。所以做成常量模板整体拼接，
//    而不是让每个调用点自己拼。
//
// 2. 出网必须先过 `assertAllowedUrl()`。仓库只有这一个闸门（`src/core/auth.ts`），
//    绕过它等于把 allowHosts 降级成建议。这里所有请求都走它，没有例外。
//
// 3. 登录失效要和「网络故障」分开。豆包登录失效时回 401 + `{"code":99991641}`，
//    而网络故障是 fetch 抛错。前者应该让上层回 MARKET_AUTH_REQUIRED（提示用户
//    去登录），后者应该回 MARKET_UNAVAILABLE（提示稍后重试）。混在一起用户会
//    在「明明登录着」的情况下被要求反复登录。

import { randomUUID } from 'node:crypto'

import { assertAllowedUrl } from '../../core/auth.js'
import { sleep } from '../../core/util.js'
import { CODES, fail } from '../../provider/errors.js'
import type { FailEnvelope, LoggerLike, PlainObject } from '../../types/common.js'

/** 豆包网页端的固定公共参数。缺任一项上游会拒。 */
export const PUBLIC_QUERY = Object.freeze({
  version_code: '20800',
  language: 'zh',
  device_platform: 'web',
  doubao_device_platform: 'web',
  aid: '497858',
  os: 'windows',
  real_aid: '497858',
  pkg_type: 'release_version',
  device_id: '7713525456716908047',
  pc_version: '3.47.4',
  doubao_pc_version: '3.47.4',
  web_id: '7713525486869055019',
  tea_uuid: '7713525486869055019',
  region: 'CN',
  sys_region: 'CN',
  samantha_web: '1',
  web_platform: 'browser',
  'use-olympus-account': '1',
})

/** 网页端 UA。上游对非浏览器 UA 会走另一套风控。 */
export const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36'

/** 豆包自家 API 的固定 header。 */
const API_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'X-App-Id': '497858',
  'X-Api-Version': '1.0.28',
  'X-Terminal-Type': '8',
  'X-Device-Info': 'platform=websdk',
  'Content-Type': 'application/json;charset=UTF-8',
})

/** 豆包登录失效时上游返回的业务码。 */
const LOGIN_INVALID_CODES = new Set([99991641, 99991663, 1000001])

/** 上游限流时返回的业务码。 */
const RATE_LIMIT_CODES = new Set([1000008, 710020005])

export type CookieProviderResult =
  { ok: true; cookieHeaderFor: (host: string) => string } | FailEnvelope

export type DoubaoFetchLike = (url: URL, init?: RequestInit) => Promise<Response>

export interface DoubaoHttpOptions {
  allowHosts?: readonly string[]
  allowInsecureLoopback?: boolean
  cookieProvider: () => Promise<CookieProviderResult> | CookieProviderResult
  timeoutMs?: number
  retries?: number
  fetchImpl?: DoubaoFetchLike
  logger?: LoggerLike
}

export interface DoubaoHttpRequest {
  url: string
  method?: string
  body?: unknown
  headers?: Record<string, string>
  authRequired?: boolean
  host?: string
}

export interface DoubaoPostExtra {
  query?: PlainObject
  headers?: Record<string, string>
  authRequired?: boolean
}

export interface DoubaoAilyGetOptions {
  svcMethod?: string
  query?: PlainObject
  referer?: string
}

export type DoubaoHttpResult = { ok: true; data: unknown; status: number } | FailEnvelope

export interface DoubaoHttpClient {
  send: (request: DoubaoHttpRequest) => Promise<DoubaoHttpResult>
  post: (apiPath: string, body?: unknown, extra?: DoubaoPostExtra) => Promise<DoubaoHttpResult>
  ailyGet: (apiPath: string, options?: DoubaoAilyGetOptions) => Promise<DoubaoHttpResult>
}

function asRecord(value: unknown): PlainObject | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  return value as PlainObject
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
 * 把公共参数拼成 query string。
 *
 * 每次请求都带一个新的 `web_tab_id`：上游用它做同标签页内的请求关联，
 * 复用同一个值会让并发请求看起来像同一个标签页在刷，触发限流。
 */
export function buildQuery(extra: PlainObject = {}): string {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(PUBLIC_QUERY)) params.set(key, value)
  params.set('web_tab_id', randomUUID())
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined || value === null) continue
    params.set(key, String(value))
  }
  return params.toString()
}

/** 判断响应体是不是「登录失效」。 */
function isLoginInvalid(body: unknown): boolean {
  const record = asRecord(body)
  if (record === null) return false
  const code = Number(record.code)
  if (Number.isFinite(code) && LOGIN_INVALID_CODES.has(code)) return true
  const errObj = asRecord(record.error)
  const statusCode = Number(errObj?.Code ?? record.status_code)
  if (Number.isFinite(statusCode) && (statusCode === 4101 || statusCode === 4100)) return true
  return false
}

/** 判断响应体是不是「被限流」。 */
function isRateLimited(body: unknown): boolean {
  const record = asRecord(body)
  if (record === null) return false
  const code = Number(record.code)
  return Number.isFinite(code) && RATE_LIMIT_CODES.has(code)
}

/**
 * 创建一个绑定好登录态与出网配置的豆包 HTTP 客户端。
 */
export function createDoubaoHttp(options: DoubaoHttpOptions): DoubaoHttpClient {
  const allowHosts = Array.isArray(options?.allowHosts) ? options.allowHosts : []
  const allowInsecureLoopback = options?.allowInsecureLoopback === true
  const timeoutMs =
    typeof options?.timeoutMs === 'number' && Number.isFinite(options.timeoutMs)
      ? Math.max(1000, options.timeoutMs)
      : 20000
  const retries =
    typeof options?.retries === 'number' && Number.isFinite(options.retries)
      ? Math.max(0, Math.floor(options.retries))
      : 1
  const fetchImpl: DoubaoFetchLike =
    typeof options?.fetchImpl === 'function' ? options.fetchImpl : fetch
  const cookieProvider = options?.cookieProvider
  const logger = options?.logger ?? {}

  if (typeof cookieProvider !== 'function') {
    throw new Error('createDoubaoHttp 需要 cookieProvider（返回当前登录态的函数）')
  }

  /** 取当前登录态并拼出目标 host 的 Cookie 头。 */
  async function resolveCookieHeader(
    host: string,
  ): Promise<{ ok: true; value: string } | FailEnvelope> {
    let session: unknown
    try {
      session = await cookieProvider()
    } catch (error) {
      return fail(CODES.AUTH_MISSING, '读取豆包登录态失败：' + errorMessageOf(error), { host })
    }
    if (session === null || typeof session !== 'object') {
      return fail(CODES.AUTH_MISSING, '没有可用的豆包登录态', { host })
    }
    const resolved = session as CookieProviderResult
    if (resolved.ok !== true) {
      return fail(resolved.code ?? CODES.AUTH_MISSING, resolved.message ?? '豆包登录态不可用', {
        host,
      })
    }
    const header = resolved.cookieHeaderFor(host)
    if (typeof header !== 'string' || header === '') {
      return fail(
        CODES.AUTH_MISSING,
        '本机豆包登录态里没有 ' + host + ' 的 cookie，请先在本机豆包客户端登录',
        { host },
      )
    }
    return { ok: true, value: header }
  }

  /**
   * 发一次请求（含重试）。
   */
  async function send(request: DoubaoHttpRequest): Promise<DoubaoHttpResult> {
    let url: URL
    try {
      // 唯一闸门：host 不在 allowHosts 就 BAZAAR_HOST_DENIED，非 https 就 BAZAAR_URL_INSECURE。
      url = assertAllowedUrl(request.url, { allowHosts, allowInsecureLoopback })
    } catch (error) {
      return fail(
        errorCodeOf(error) === 'BAZAAR_HOST_DENIED' ? CODES.HOST_DENIED : CODES.PARAM_INVALID,
        errorMessageOf(error),
        { url: request.url },
      )
    }

    const host = url.hostname.toLowerCase()
    const cookieHeader =
      request.authRequired === false
        ? ({ ok: true, value: '' } as const)
        : await resolveCookieHeader(host)
    if (cookieHeader.ok !== true) return cookieHeader

    const headers: Record<string, string> = {
      ...API_HEADERS,
      Accept: 'application/json, text/plain, */*',
      'Accept-Language': 'zh-CN,zh;q=0.9',
      Origin: url.origin,
      Referer: url.origin + '/',
      'User-Agent': USER_AGENT,
      ...(request.headers ?? {}),
    }
    if (cookieHeader.value !== '') headers.Cookie = cookieHeader.value

    const init: RequestInit = {
      method: request.method ?? 'POST',
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    }
    if (request.body !== undefined) init.body = JSON.stringify(request.body)

    let lastError: unknown
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      try {
        const response = await fetchImpl(url, init)
        const text = await response.text()
        let body: unknown
        try {
          body = text === '' ? null : JSON.parse(text)
        } catch {
          body = null
        }

        const bodyRecord = asRecord(body)
        if (isLoginInvalid(body)) {
          // 登录失效重试没有意义：同一个 cookie 再打一次还是 401。
          return fail(CODES.MARKET_AUTH_REQUIRED, '豆包登录态已失效，请在集市面板重新登录豆包', {
            status: response.status,
            upstreamCode: bodyRecord?.code ?? null,
            host,
          })
        }
        if (isRateLimited(body)) {
          return fail(CODES.MARKET_RATE_LIMITED, '豆包接口限流，请稍后重试', {
            status: response.status,
            host,
          })
        }
        if (response.status === 401 || response.status === 403) {
          return fail(
            CODES.MARKET_AUTH_REQUIRED,
            '豆包拒绝了这个请求（HTTP ' + response.status + '），登录态可能已过期',
            { status: response.status, host },
          )
        }
        if (!response.ok) {
          // 5xx 值得重试，4xx 不值得。
          if (response.status >= 500 && attempt < retries) {
            await sleep(300 * (attempt + 1))
            continue
          }
          return fail(CODES.MARKET_UNAVAILABLE, '豆包接口返回 HTTP ' + response.status, {
            status: response.status,
            host,
          })
        }
        if (body === null) {
          return fail(CODES.MARKET_UNAVAILABLE, '豆包接口返回了非 JSON 响应', {
            status: response.status,
            host,
          })
        }
        // 业务失败：HTTP 200 但 body.code 非 0。
        const code = Number(bodyRecord?.code)
        if (Number.isFinite(code) && code !== 0) {
          return fail(
            CODES.MARKET_UNAVAILABLE,
            '豆包接口业务失败：' + String(bodyRecord?.msg ?? bodyRecord?.message ?? code),
            {
              status: response.status,
              upstreamCode: code,
              host,
            },
          )
        }
        return { ok: true, data: body, status: response.status }
      } catch (error) {
        lastError = error
        if (attempt < retries) {
          await sleep(300 * (attempt + 1))
          continue
        }
      }
    }

    const lastMessage = errorMessageOf(lastError)
    logger.warn?.('[doubao] 请求失败：' + lastMessage)
    return fail(CODES.MARKET_UNAVAILABLE, '连不上豆包接口：' + lastMessage, {
      host,
    })
  }

  /**
   * POST 一个豆包自家接口（`www.doubao.com/alice/...`）。
   */
  function post(
    apiPath: string,
    body: unknown = {},
    extra: DoubaoPostExtra = {},
  ): Promise<DoubaoHttpResult> {
    const query = buildQuery(extra.query ?? {})
    const url = 'https://www.doubao.com' + apiPath + '?' + query
    return send({
      url,
      method: 'POST',
      body,
      headers: extra.headers,
      authRequired: extra.authRequired,
    })
  }

  /**
   * GET 一个 aily 接口（`aily.doubao.com/play/...`）。
   *
   * aily 是飞书 aPaaS 的 play API，header 与豆包自家接口不同：它靠
   * `x-svc-method` 指明要调的服务方法，并且**不接受** `Authorization: Bearer`——
   * 实测带上就 401，必须走 Cookie 头。
   */
  function ailyGet(apiPath: string, options?: DoubaoAilyGetOptions): Promise<DoubaoHttpResult> {
    const params = new URLSearchParams()
    for (const [key, value] of Object.entries(options?.query ?? {})) {
      if (value === undefined || value === null) continue
      // aily 的 `recommendation_types` 是重复 key（`?a=1&a=2`），不是逗号拼接。
      // `String(['personal_agent','agent_squad'])` 会得到 `personal_agent,agent_squad`，
      // 上游回 `recommendation type is invalid`（130002）。数组必须逐项 append。
      if (Array.isArray(value)) {
        for (const item of value) {
          if (item === undefined || item === null) continue
          params.append(key, String(item))
        }
        continue
      }
      params.append(key, String(value))
    }
    const suffix = params.toString() === '' ? '' : '?' + params.toString()
    const url = 'https://aily.doubao.com' + apiPath + suffix
    const headers: Record<string, string> = {
      'x-svc-method': options?.svcMethod ?? '',
      'x-lang': 'zh-CN',
      lang: 'zh-CN',
      Referer: options?.referer ?? 'https://aily.doubao.com/doubao/market/buddies',
    }
    return send({ url, method: 'GET', headers })
  }

  return { send, post, ailyGet }
}
