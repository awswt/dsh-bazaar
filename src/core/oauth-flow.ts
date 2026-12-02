/**
 * 连接器 OAuth 2.1 授权流程（`docs/connector-market.md` §8）。
 *
 * 本模块只做协议，不碰 HTTP 服务器、不碰凭据落盘、不碰 loader：
 *
 *   发现（RFC 9728）→ 发现授权服务器（RFC 8414）→ 动态注册（RFC 7591）
 *   → PKCE S256（RFC 7636）→ 拼授权 URL → 换令牌 → 刷新
 *
 * 出网校验：不走 `assertAllowedUrl`（那一层仅面向 provider 市场域名）；
 * 这里的等价约束是同源绑定：只允许访问「连接器 URL 自己的 origin」与其元数据里声明的
 * issuer，任何跨源跳转都拒绝。
 */

import { createHash, randomBytes } from 'node:crypto'

import type { PlainObject } from '../types/common.js'
import { CODES } from '../provider/errors.js'
import { fetchWithSystemProxy } from './net-proxy.js'

const NATIVE_FETCH = globalThis.fetch

export interface OAuthHeadersLike {
  get?: (name: string) => string | null
}

export interface OAuthResponseLike {
  ok: boolean
  status: number
  text: () => Promise<string>
  headers?: OAuthHeadersLike
}

export type OAuthFetchLike = (input: string | URL, init?: RequestInit) => Promise<OAuthResponseLike>

export interface OriginAnchor {
  origin: string
  issuers?: readonly string[]
}

export interface OAuthRequestOptions {
  fetchImpl?: OAuthFetchLike
  timeoutMs?: number
}

export interface DiscoverAuthServerOptions extends OAuthRequestOptions {
  issuers?: readonly string[]
}

export interface ProtectedResourceMetadata {
  resource: string
  authorizationServers: string[]
  scopesSupported: string[]
  metadataUrl: string
}

export interface AuthorizationServerMetadata {
  issuer: string
  authorizationEndpoint: string
  tokenEndpoint: string
  registrationEndpoint: string | null
  deviceAuthorizationEndpoint: string | null
  revocationEndpoint: string | null
  scopesSupported: string[]
  grantTypesSupported: string[]
  codeChallengeMethodsSupported: string[]
  tokenEndpointAuthMethodsSupported: string[]
  metadataUrl: string
}

export interface PkcePair {
  verifier: string
  challenge: string
  method: 'S256'
}

export interface BuildAuthorizeUrlParams {
  metadata: Pick<AuthorizationServerMetadata, 'authorizationEndpoint'>
  clientId: string
  redirectUri: string
  state: string
  challenge: string
  scope?: string
  resource?: string
}

export interface RegisterClientParams {
  registrationEndpoint: string
  redirectUri: string
  clientName?: string
  options?: OAuthRequestOptions
}

export interface RegisteredClient {
  clientId: string
  clientSecret: string | null
}

export interface TokenResponse {
  accessToken: string
  refreshToken: string | null
  tokenType: string
  scope: string | null
  expiresAt: number | null
}

export interface ExchangeCodeParams {
  metadata: Pick<AuthorizationServerMetadata, 'tokenEndpoint'>
  clientId: string
  clientSecret?: string | null
  code: string
  redirectUri: string
  verifier: string
  resource?: string
  options?: OAuthRequestOptions
}

export interface RefreshAccessTokenParams {
  metadata: Pick<AuthorizationServerMetadata, 'tokenEndpoint'>
  clientId: string
  clientSecret?: string | null
  refreshToken: string
  options?: OAuthRequestOptions
}

export interface RequestDeviceCodeParams {
  metadata?: Pick<Partial<AuthorizationServerMetadata>, 'deviceAuthorizationEndpoint' | 'issuer'>
  clientId: string
  scope?: string
  options?: OAuthRequestOptions
}

export interface DeviceCodeResponse {
  deviceCode: string
  userCode: string
  verificationUri: string
  verificationUriComplete: string | null
  expiresIn: number
  interval: number
}

export interface PollDeviceTokenParams {
  metadata?: Pick<Partial<AuthorizationServerMetadata>, 'tokenEndpoint'>
  clientId: string
  deviceCode: string
  options?: OAuthRequestOptions
}

export type PollDeviceTokenResult =
  | { status: 'pending'; slowDown: boolean; interval?: number }
  | { status: 'granted'; tokens: TokenResponse }

function sendFetch(
  fetchImpl: OAuthFetchLike,
  url: string | URL,
  init?: RequestInit,
): Promise<OAuthResponseLike> {
  return fetchImpl === (NATIVE_FETCH as OAuthFetchLike)
    ? fetchWithSystemProxy(url, init, NATIVE_FETCH)
    : fetchImpl(url, init)
}

function errorMessageOf(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'message' in error) {
    const msg = (error as { message?: unknown }).message
    if (msg !== undefined && msg !== null) return String(msg)
  }
  return String(error)
}

function errorNameOf(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'name' in error) {
    const name = (error as { name?: unknown }).name
    return typeof name === 'string' ? name : undefined
  }
  return undefined
}

function errorDetailText(error: unknown): string {
  const msg = errorMessageOf(error)
  let causeText: unknown
  if (typeof error === 'object' && error !== null && 'cause' in error) {
    const cause = (error as { cause?: unknown }).cause
    if (typeof cause === 'object' && cause !== null) {
      const rec = cause as Record<string, unknown>
      causeText = rec.code ?? rec.message
    }
  }
  return typeof causeText === 'string' && causeText !== '' && !msg.includes(causeText)
    ? `${msg} (${causeText})`
    : msg
}

/** 单次 HTTP 请求的默认超时。授权服务器通常很快，15 秒足够且不会让人干等。 */
const DEFAULT_TIMEOUT_MS = 15_000

/** 授权码换令牌 / 刷新令牌的默认超时——这两步偶发慢，给宽一点。 */
const DEFAULT_TOKEN_TIMEOUT_MS = 20_000

/** 客户端名会出现在用户的授权页面上，写清楚是谁要访问。 */
export const DEFAULT_CLIENT_NAME = 'DeepSeek Harness - 连接器'

/**
 * 带错误码的授权失败。
 *
 * 保持 `{ code, message, details }` 形状，让 `src/provider/errors.ts` 的信封能直接承接。
 */
export class OAuthError extends Error {
  readonly code: string
  readonly details: PlainObject | undefined

  constructor(code: string, message: string, details?: PlainObject) {
    super(message)
    this.name = 'OAuthError'
    this.code = code
    this.details = details
  }
}

/**
 * 校验一个 OAuth 端点 URL：必须 https、不带 userinfo、有 host。
 *
 * 回环地址破例放行 http——本地假授权服务器（用例与自建 provider）需要它，
 * 而回环流量出不了本机。
 */
export function assertEndpointUrl(raw: unknown, where: string): URL {
  let url: URL
  try {
    url = new URL(String(raw))
  } catch {
    throw new OAuthError(CODES.PARAM_INVALID, `${where} 不是合法 URL：${String(raw)}`)
  }
  if (url.username !== '' || url.password !== '') {
    throw new OAuthError(CODES.URL_USERINFO, `${where} 不允许带用户名或密码`)
  }
  const loopback =
    url.hostname === '127.0.0.1' || url.hostname === '[::1]' || url.hostname === 'localhost'
  if (url.protocol !== 'https:' && (url.protocol !== 'http:' || loopback === false)) {
    throw new OAuthError(CODES.URL_INSECURE, `${where} 必须是 https（回环地址除外）：${url.href}`)
  }
  return url
}

/**
 * 同源绑定：这个 URL 要么与 `anchor` 同源，要么是 `issuers` 里列出的 issuer。
 *
 * 这是本模块替代 `allowHosts` 的那道闸。少了它，一个被篡改的
 * `WWW-Authenticate` 就能把授权码引到任意主机。
 */
export function assertSameOrigin(raw: unknown, anchor: OriginAnchor, where: string): URL {
  const url = assertEndpointUrl(raw, where)
  if (url.origin === anchor.origin) return url
  for (const issuer of anchor.issuers ?? []) {
    try {
      if (new URL(issuer).origin === url.origin) return url
    } catch {
      // 元数据里的 issuer 不合法就当没声明。
    }
  }
  throw new OAuthError(
    CODES.HOST_DENIED,
    `${where} 指向了非预期的源：${url.origin}（期望 ${anchor.origin}）`,
  )
}

/**
 * 从 `WWW-Authenticate` 头里取一个参数值。
 */
export function parseWwwAuthenticateParam(
  header: string | null | undefined,
  name: string,
): string | null {
  if (typeof header !== 'string' || header === '') return null
  const pattern = new RegExp(`${name}\\s*=\\s*"([^"]*)"`, 'i')
  const quoted = pattern.exec(header)
  if (quoted && quoted[1] !== undefined) return quoted[1]
  const bare = new RegExp(`${name}\\s*=\\s*([^,\\s]+)`, 'i').exec(header)
  return bare && bare[1] !== undefined ? bare[1] : null
}

/**
 * 从 stream 端点推导 protected-resource 元数据地址（RFC 9728 §3.1 的回退）。
 */
export function resourceMetadataCandidates(streamUrl: string): string[] {
  const url = new URL(streamUrl)
  const pathname = url.pathname.replace(/\/+$/, '')
  const origin = url.origin
  const out: string[] = []
  if (pathname === '') {
    out.push(`${origin}/.well-known/oauth-protected-resource`)
  } else {
    out.push(`${origin}/.well-known/oauth-protected-resource${pathname}`)
    out.push(`${origin}/.well-known/oauth-protected-resource`)
    out.push(`${origin}${pathname}/.well-known/oauth-protected-resource`)
  }
  return [...new Set(out)]
}

/**
 * 授权服务器元数据的候选地址（RFC 8414 §3 / OIDC Discovery）。
 */
export function authorizationServerCandidates(issuer: string): string[] {
  const url = new URL(issuer)
  const pathname = url.pathname.replace(/\/+$/, '')
  const origin = url.origin
  return [
    `${origin}/.well-known/oauth-authorization-server${pathname}`,
    `${origin}/.well-known/openid-configuration${pathname}`,
    `${origin}${pathname}/.well-known/openid-configuration`,
  ]
}

interface RequestJsonSpec {
  fetchImpl: OAuthFetchLike
  url: URL | string
  timeoutMs: number
  init?: RequestInit
}

/**
 * 超时脚手架的共用实现。
 *
 * 发一次带 AbortController 超时的 HTTP 请求，返回原始 response、响应原文与宽松解析后的 JSON。
 */
async function requestJsonWithTimeout(
  spec: RequestJsonSpec,
): Promise<{ response: OAuthResponseLike; text: string; json: PlainObject }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), spec.timeoutMs)
  try {
    const response = await sendFetch(spec.fetchImpl, spec.url, {
      ...spec.init,
      signal: controller.signal,
    })
    const text = await response.text()
    let json: PlainObject = {}
    try {
      const parsed: unknown = text === '' ? {} : JSON.parse(text)
      json = parsed !== null && typeof parsed === 'object' ? (parsed as PlainObject) : {}
    } catch {
      json = {}
    }
    return { response, text, json }
  } finally {
    clearTimeout(timer)
  }
}

interface WrapOAuthFailureSpec {
  error: unknown
  code: string
  timeoutMs: number
  timeoutMessage: string
  failureMessage: string
  errorText?: (error: unknown) => string
  details?: PlainObject
}

/**
 * 把下层错误（网络失败 / 超时）折成带错误码的 `OAuthError`。
 */
function wrapOAuthFailure(spec: WrapOAuthFailureSpec): never {
  const { error } = spec
  if (error instanceof OAuthError) throw error
  const aborted = errorNameOf(error) === 'AbortError'
  throw new OAuthError(
    spec.code,
    aborted
      ? spec.timeoutMessage.replace('{timeoutMs}', String(spec.timeoutMs))
      : `${spec.failureMessage}${(spec.errorText ?? errorDetailText)(error)}`,
    spec.details,
  )
}

interface FetchJsonOptions extends OAuthRequestOptions {
  where?: string
}

/**
 * 发一次 GET 并解析 JSON；失败一律折成 `OAuthError`。
 */
async function fetchJson(url: string, options: FetchJsonOptions = {}): Promise<PlainObject> {
  const {
    fetchImpl = globalThis.fetch,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    where = 'OAuth 请求',
  } = options
  try {
    const { response, text } = await requestJsonWithTimeout({
      fetchImpl,
      url,
      timeoutMs,
      init: { headers: { Accept: 'application/json' }, redirect: 'follow' },
    })
    if (response.ok !== true) {
      throw new OAuthError(CODES.OAUTH_DISCOVERY, `${where}失败：HTTP ${response.status}`, {
        url,
        status: response.status,
      })
    }
    if (text === '') return {}
    try {
      const parsed: unknown = JSON.parse(text)
      return parsed !== null && typeof parsed === 'object' ? (parsed as PlainObject) : {}
    } catch {
      throw new OAuthError(CODES.OAUTH_DISCOVERY, `${where}返回的不是 JSON`, { url })
    }
  } catch (error) {
    wrapOAuthFailure({
      error,
      code: CODES.OAUTH_DISCOVERY,
      timeoutMs,
      timeoutMessage: `${where}超时（{timeoutMs}ms）`,
      failureMessage: `${where}失败：`,
      details: { url },
    })
  }
}

/**
 * 发现受保护资源元数据（RFC 9728）。
 *
 * 优先看 `WWW-Authenticate` 里的 `resource_metadata`——上游自己指的地址最准；
 * 拿不到再按规范推导。两处都失败才报错。
 */
export async function discoverProtectedResource(
  streamUrl: string,
  options: OAuthRequestOptions = {},
): Promise<ProtectedResourceMetadata> {
  const origin = new URL(streamUrl).origin
  const anchor: OriginAnchor = { origin }
  const candidates: string[] = []

  // ① 先对 stream 端点发一次 initialize，读 WWW-Authenticate。
  //    很多服务器只在 401 上才给出 resource_metadata。
  const challenge = await probeChallenge(streamUrl, options)
  const advertised = parseWwwAuthenticateParam(challenge, 'resource_metadata')
  if (advertised !== null) candidates.push(advertised)
  candidates.push(...resourceMetadataCandidates(streamUrl))

  let lastError: unknown
  let lastHttpStatus: number | null = null
  let sawValidJson = false
  for (const candidate of candidates) {
    try {
      const url = assertSameOrigin(candidate, anchor, 'protected-resource 元数据地址')
      const metadata = await fetchJson(url.href, { ...options, where: '发现授权元数据' })
      sawValidJson = true
      const servers = Array.isArray(metadata.authorization_servers)
        ? metadata.authorization_servers.filter((item): item is string => typeof item === 'string')
        : []
      if (servers.length === 0) {
        // 规范允许省略 authorization_servers，此时 issuer 就是授权服务器。
        if (typeof metadata.issuer !== 'string') {
          throw new OAuthError(
            CODES.OAUTH_DISCOVERY,
            '授权元数据里既没有 authorization_servers 也没有 issuer',
          )
        }
        servers.push(metadata.issuer)
      }
      return {
        resource: typeof metadata.resource === 'string' ? metadata.resource : streamUrl,
        authorizationServers: servers,
        scopesSupported: Array.isArray(metadata.scopes_supported)
          ? metadata.scopes_supported.filter((item): item is string => typeof item === 'string')
          : [],
        metadataUrl: url.href,
      }
    } catch (error) {
      lastError = error
      const status =
        error instanceof OAuthError
          ? error.details?.status
          : typeof error === 'object' && error !== null && 'details' in error
            ? (error as { details?: { status?: unknown } }).details?.status
            : undefined
      if (typeof status === 'number') lastHttpStatus = status
    }
  }
  // 实测如 ima.qq.com/mcp：没有 WWW-Authenticate 且所有 .well-known 候选均回 401/404，
  // 根本原因不是「发现阶段自己 401」，而是服务商未公开标准 OAuth 发现端点。
  // 给出友好中文诊断，并标记 fallbackToToken=true 让面板弹出「改用手动令牌连接」。
  if (
    advertised === null &&
    sawValidJson === false &&
    (lastHttpStatus === 401 || lastHttpStatus === 404)
  ) {
    throw new OAuthError(
      CODES.OAUTH_DISCOVERY,
      '该连接器未公开标准 OAuth 授权端点，无法发起浏览器一键授权；如果您已有访问令牌，可改用手动填写令牌连接。',
      {
        fallbackToToken: true,
        reason: 'oauth-unsupported',
        status: lastHttpStatus,
      },
    )
  }
  throw lastError instanceof OAuthError
    ? lastError
    : new OAuthError(CODES.OAUTH_DISCOVERY, '无法发现该服务的授权端点')
}

/**
 * 对 stream 端点发一次 `initialize`，把 401 的 `WWW-Authenticate` 头捞出来。
 */
async function probeChallenge(
  streamUrl: string,
  options: OAuthRequestOptions = {},
): Promise<string | null> {
  const { fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = options
  try {
    const { response } = await requestJsonWithTimeout({
      fetchImpl,
      url: streamUrl,
      timeoutMs,
      init: {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'dsh-bazaar', version: '1' },
          },
        }),
      },
    })
    return response.headers?.get?.('www-authenticate') ?? null
  } catch {
    // 端点连不上不是「发现失败」：后面还有规范推导那条路。
    return null
  }
}

/**
 * 取授权服务器元数据（RFC 8414 / OIDC Discovery）。
 */
export async function discoverAuthorizationServer(
  issuer: string,
  options: DiscoverAuthServerOptions = {},
): Promise<AuthorizationServerMetadata> {
  const anchor: OriginAnchor = { origin: new URL(issuer).origin, issuers: options.issuers ?? [] }
  let lastError: unknown
  for (const candidate of authorizationServerCandidates(issuer)) {
    try {
      const url = assertSameOrigin(candidate, anchor, '授权服务器元数据地址')
      const metadata = await fetchJson(url.href, { ...options, where: '发现授权服务器' })
      return normalizeServerMetadata(metadata, url.href)
    } catch (error) {
      lastError = error
    }
  }
  throw lastError instanceof OAuthError
    ? lastError
    : new OAuthError(CODES.OAUTH_DISCOVERY, `无法发现授权服务器 ${issuer}`)
}

/**
 * 校验并规范化授权服务器元数据。
 *
 * 缺 `authorization_endpoint` / `token_endpoint` 直接判不可用：这两个是流程的
 * 骨架，缺了没法「降级猜测」——猜出来的地址发过去的授权码只会被拒。
 */
export function normalizeServerMetadata(
  metadata: unknown,
  metadataUrl: string,
): AuthorizationServerMetadata {
  const record: Record<string, unknown> =
    metadata !== null && typeof metadata === 'object' ? (metadata as Record<string, unknown>) : {}
  const requireString = (key: string): string => {
    const value = record[key]
    if (typeof value !== 'string' || value === '') {
      throw new OAuthError(CODES.OAUTH_DISCOVERY, `授权服务器元数据缺少 ${key}`, { metadataUrl })
    }
    return value
  }
  const authorizationEndpoint = requireString('authorization_endpoint')
  const tokenEndpoint = requireString('token_endpoint')
  const methods = Array.isArray(record.code_challenge_methods_supported)
    ? record.code_challenge_methods_supported
    : []
  return {
    issuer: typeof record.issuer === 'string' ? record.issuer : new URL(metadataUrl).origin,
    authorizationEndpoint,
    tokenEndpoint,
    registrationEndpoint:
      typeof record.registration_endpoint === 'string' ? record.registration_endpoint : null,
    deviceAuthorizationEndpoint:
      typeof record.device_authorization_endpoint === 'string'
        ? record.device_authorization_endpoint
        : null,
    revocationEndpoint:
      typeof record.revocation_endpoint === 'string' ? record.revocation_endpoint : null,
    scopesSupported: Array.isArray(record.scopes_supported)
      ? record.scopes_supported.filter((item): item is string => typeof item === 'string')
      : [],
    grantTypesSupported: Array.isArray(record.grant_types_supported)
      ? record.grant_types_supported.filter((item): item is string => typeof item === 'string')
      : [],
    codeChallengeMethodsSupported: methods.filter(
      (item): item is string => typeof item === 'string',
    ),
    tokenEndpointAuthMethodsSupported: Array.isArray(record.token_endpoint_auth_methods_supported)
      ? record.token_endpoint_auth_methods_supported.filter(
          (item): item is string => typeof item === 'string',
        )
      : [],
    metadataUrl,
  }
}

/** base64url 编码（不带 padding）。 */
function base64Url(buffer: Buffer): string {
  return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/**
 * 生成 PKCE 的 verifier 与 challenge（RFC 7636，S256）。
 */
export function pkcePair(bytes = 32): PkcePair {
  const verifier = base64Url(randomBytes(bytes))
  const challenge = base64Url(createHash('sha256').update(verifier).digest())
  return { verifier, challenge, method: 'S256' }
}

/**
 * 生成 `state`。用 32 字节随机再哈希，保证足够熵避免 CSRF 猜测。
 */
export function generateState(): string {
  return base64Url(createHash('sha256').update(randomBytes(32)).digest())
}

/**
 * 拼授权 URL。
 */
export function buildAuthorizeUrl(params: BuildAuthorizeUrlParams): string {
  const url = assertEndpointUrl(params.metadata.authorizationEndpoint, '授权端点')
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('client_id', params.clientId)
  url.searchParams.set('redirect_uri', params.redirectUri)
  url.searchParams.set('state', params.state)
  url.searchParams.set('code_challenge', params.challenge)
  url.searchParams.set('code_challenge_method', 'S256')
  if (typeof params.scope === 'string' && params.scope !== '') {
    url.searchParams.set('scope', params.scope)
  }
  // RFC 8707：告诉授权服务器这个令牌是给哪个资源用的。
  if (typeof params.resource === 'string' && params.resource !== '') {
    url.searchParams.set('resource', params.resource)
  }
  return url.href
}

/**
 * 动态注册客户端（RFC 7591）。
 *
 * 公开客户端（`token_endpoint_auth_method: 'none'`）是 MCP 生态的常态：
 * 没有 client_secret，安全性由 PKCE 承担。
 */
export async function registerClient(params: RegisterClientParams): Promise<RegisteredClient> {
  const url = assertEndpointUrl(params.registrationEndpoint, '动态注册端点')
  const { fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = params.options ?? {}
  const body = {
    client_name: params.clientName ?? DEFAULT_CLIENT_NAME,
    redirect_uris: [params.redirectUri],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  }
  try {
    const { response, text, json } = await requestJsonWithTimeout({
      fetchImpl,
      url: url.href,
      timeoutMs,
      init: {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(body),
      },
    })
    if (response.ok !== true) {
      // 把上游的原话带上：DCR 拒绝最常见的原因是 redirect_uri 不在受信任平台白名单，
      // 识别后给出中文诊断并允许手动令牌降级。
      const nestedErr =
        json.error !== null && typeof json.error === 'object'
          ? (json.error as Record<string, unknown>)
          : null
      const upstreamError =
        typeof json.error === 'string'
          ? json.error
          : typeof nestedErr?.error === 'string'
            ? nestedErr.error
            : ''
      const upstreamDesc =
        typeof json.error_description === 'string'
          ? json.error_description
          : typeof nestedErr?.error_description === 'string'
            ? nestedErr.error_description
            : ''
      const combined = `${upstreamError} ${upstreamDesc} ${text}`.toLowerCase()
      const dcrRestricted =
        response.status === 403 ||
        /redirect_uri|trusted platform|workbuddy:\/\/|invalid_redirect_uri|access_denied/.test(
          combined,
        )
      if (dcrRestricted) {
        const upstreamHint = [upstreamError, upstreamDesc].filter(Boolean).join(': ')
        throw new OAuthError(
          CODES.OAUTH_DISCOVERY,
          `该连接器的 OAuth 服务商拒绝了本机客户端注册（HTTP ${response.status}${upstreamHint ? ` ${upstreamHint}` : ''}：回调地址不在受信任平台白名单内）。当前无法直接发起浏览器一键授权；如已有访问令牌，可改用手动填写令牌连接。`,
          {
            status: response.status,
            body: text.slice(0, 2000),
            fallbackToToken: true,
            reason: 'dcr-rejected',
            upstreamError: upstreamError || undefined,
          },
        )
      }
      throw new OAuthError(
        CODES.OAUTH_DISCOVERY,
        `客户端注册失败：HTTP ${response.status} ${text.slice(0, 300)}`,
        {
          status: response.status,
          body: text.slice(0, 2000),
        },
      )
    }
    if (typeof json.client_id !== 'string' || json.client_id === '') {
      throw new OAuthError(CODES.OAUTH_DISCOVERY, '客户端注册返回里没有 client_id')
    }
    return {
      clientId: json.client_id,
      clientSecret: typeof json.client_secret === 'string' ? json.client_secret : null,
    }
  } catch (error) {
    wrapOAuthFailure({
      error,
      code: CODES.OAUTH_DISCOVERY,
      timeoutMs,
      timeoutMessage: '客户端注册超时（{timeoutMs}ms）',
      failureMessage: '客户端注册失败：',
      errorText: errorMessageOf,
    })
  }
}

/**
 * 解析令牌响应。
 *
 * `expires_in` 是相对秒数，这里换算成绝对毫秒。
 */
export function parseTokenResponse(json: unknown, now = Date.now()): TokenResponse {
  const record: Record<string, unknown> =
    json !== null && typeof json === 'object' ? (json as Record<string, unknown>) : {}
  const accessToken = record.access_token
  if (typeof accessToken !== 'string' || accessToken === '') {
    const desc =
      record.error_description !== undefined &&
      record.error_description !== null &&
      record.error_description !== ''
        ? `：${String(record.error_description)}`
        : ''
    const hint = typeof record.error === 'string' ? `（${record.error}${desc}）` : ''
    throw new OAuthError(CODES.OAUTH_DENIED, `令牌响应里没有 access_token${hint}`)
  }
  const seconds = Number(record.expires_in)
  return {
    accessToken,
    refreshToken:
      typeof record.refresh_token === 'string' && record.refresh_token !== ''
        ? record.refresh_token
        : null,
    tokenType: typeof record.token_type === 'string' ? record.token_type : 'Bearer',
    scope: typeof record.scope === 'string' ? record.scope : null,
    expiresAt: Number.isFinite(seconds) && seconds > 0 ? now + seconds * 1000 : null,
  }
}

/**
 * 表单编码（令牌端点要 `application/x-www-form-urlencoded`）。
 */
function formEncode(fields: Record<string, string | undefined | null>): string {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null || value === '') continue
    params.set(key, String(value))
  }
  return params.toString()
}

/**
 * 向令牌端点发一次表单 POST 并解析。
 */
async function postToken(
  endpoint: string,
  fields: Record<string, string | undefined | null>,
  options: OAuthRequestOptions = {},
): Promise<PlainObject> {
  const url = assertEndpointUrl(endpoint, '令牌端点')
  const { fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TOKEN_TIMEOUT_MS } = options
  try {
    const { response, text, json } = await requestJsonWithTimeout({
      fetchImpl,
      url: url.href,
      timeoutMs,
      init: {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: formEncode(fields),
      },
    })
    if (response.ok !== true) {
      // 400 + `invalid_grant` 是刷新令牌过期；401 是 client 不认。两者都归到
      // OAUTH_DENIED，但把上游原话留住，否则用户只看到「授权失败」四个字。
      throw new OAuthError(
        CODES.OAUTH_DENIED,
        `令牌请求被拒绝：HTTP ${response.status} ${text.slice(0, 300)}`,
        {
          status: response.status,
          body: text.slice(0, 2000),
        },
      )
    }
    return json
  } catch (error) {
    wrapOAuthFailure({
      error,
      code: CODES.OAUTH_TIMEOUT,
      timeoutMs,
      timeoutMessage: '令牌请求超时（{timeoutMs}ms）',
      failureMessage: '令牌请求失败：',
    })
  }
}

/**
 * 用授权码换令牌。
 */
export async function exchangeCode(params: ExchangeCodeParams): Promise<TokenResponse> {
  const json = await postToken(
    params.metadata.tokenEndpoint,
    {
      grant_type: 'authorization_code',
      code: params.code,
      redirect_uri: params.redirectUri,
      client_id: params.clientId,
      client_secret: params.clientSecret ?? undefined,
      code_verifier: params.verifier,
      resource: params.resource,
    },
    params.options,
  )
  return parseTokenResponse(json)
}

/**
 * 用刷新令牌换新的访问令牌。
 */
export async function refreshAccessToken(params: RefreshAccessTokenParams): Promise<TokenResponse> {
  const json = await postToken(
    params.metadata.tokenEndpoint,
    {
      grant_type: 'refresh_token',
      refresh_token: params.refreshToken,
      client_id: params.clientId,
      client_secret: params.clientSecret ?? undefined,
    },
    params.options,
  )
  const parsed = parseTokenResponse(json)
  // RFC 6749 §6：刷新响应可以不回新的 refresh_token，此时旧的那个仍然有效。
  if (parsed.refreshToken === null) parsed.refreshToken = params.refreshToken
  return parsed
}

/** 令牌是不是已经过期（留 60 秒余量，避免「刚好在请求途中过期」）。 */
export function isTokenExpired(expiresAt: unknown, now = Date.now(), skewMs = 60_000): boolean {
  if (typeof expiresAt !== 'number' || Number.isFinite(expiresAt) === false) return false
  return now + skewMs >= expiresAt
}

/** RFC 8628 设备码授权 grant type 常量。 */
export const DEVICE_CODE_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code'

/**
 * 发起 RFC 8628 设备码授权（无需 redirect_uri 回调服务器）。
 */
export async function requestDeviceCode(
  params: RequestDeviceCodeParams,
): Promise<DeviceCodeResponse> {
  const endpoint = params?.metadata?.deviceAuthorizationEndpoint
  if (typeof endpoint !== 'string' || endpoint === '') {
    throw new OAuthError(CODES.OAUTH_DISCOVERY, '该授权服务器未提供 device_authorization_endpoint')
  }
  if (typeof params.clientId !== 'string' || params.clientId.trim() === '') {
    throw new OAuthError(CODES.OAUTH_DISCOVERY, '设备码授权缺少 clientId')
  }
  const url = assertEndpointUrl(endpoint, '设备码授权端点')
  if (typeof params.metadata?.issuer === 'string' && params.metadata.issuer !== '') {
    assertSameOrigin(
      url.href,
      { origin: new URL(params.metadata.issuer).origin, issuers: [params.metadata.issuer] },
      '设备码授权端点',
    )
  }
  const { fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = params.options ?? {}
  try {
    const { response, text, json } = await requestJsonWithTimeout({
      fetchImpl,
      url: url.href,
      timeoutMs,
      init: {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: formEncode({
          client_id: params.clientId.trim(),
          scope: typeof params.scope === 'string' ? params.scope.trim() : '',
        }),
      },
    })
    if (response.ok !== true) {
      throw new OAuthError(
        CODES.OAUTH_DISCOVERY,
        `申请设备授权码失败：HTTP ${response.status} ${text.slice(0, 300)}`,
        { status: response.status, body: text.slice(0, 2000), fallbackToToken: true },
      )
    }
    const deviceCode = typeof json.device_code === 'string' ? json.device_code : ''
    const userCode = typeof json.user_code === 'string' ? json.user_code : ''
    const verificationUri = typeof json.verification_uri === 'string' ? json.verification_uri : ''
    if (deviceCode === '' || userCode === '' || verificationUri === '') {
      throw new OAuthError(
        CODES.OAUTH_DISCOVERY,
        '设备码响应缺少必要字段（device_code / user_code）',
        {
          fallbackToToken: true,
        },
      )
    }
    const expiresIn = Math.max(60, Number(json.expires_in) || 900)
    const interval = Math.max(2, Number(json.interval) || 5)
    return {
      deviceCode,
      userCode,
      verificationUri: assertEndpointUrl(verificationUri, '设备授权验证地址').href,
      verificationUriComplete:
        typeof json.verification_uri_complete === 'string' && json.verification_uri_complete !== ''
          ? assertEndpointUrl(json.verification_uri_complete, '设备授权直达地址').href
          : null,
      expiresIn,
      interval,
    }
  } catch (error) {
    wrapOAuthFailure({
      error,
      code: CODES.OAUTH_TIMEOUT,
      timeoutMs,
      timeoutMessage: '申请设备码超时（{timeoutMs}ms）',
      failureMessage: '申请设备码失败：',
      details: { fallbackToToken: true },
    })
  }
}

/**
 * 轮询一次 RFC 8628 设备码换令牌结果。
 * `authorization_pending` / `slow_down` 返回 `{ status: 'pending' }`；
 * `expired_token` / `access_denied` 抛出可诊断的 `OAuthError`。
 */
export async function pollDeviceToken(
  params: PollDeviceTokenParams,
): Promise<PollDeviceTokenResult> {
  const url = assertEndpointUrl(params?.metadata?.tokenEndpoint, '设备码令牌端点')
  const { fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TOKEN_TIMEOUT_MS } =
    params.options ?? {}
  try {
    const { response, json } = await requestJsonWithTimeout({
      fetchImpl,
      url: url.href,
      timeoutMs,
      init: {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: formEncode({
          client_id: params.clientId,
          device_code: params.deviceCode,
          grant_type: DEVICE_CODE_GRANT_TYPE,
        }),
      },
    })
    if (typeof json.access_token === 'string' && json.access_token !== '') {
      return { status: 'granted', tokens: parseTokenResponse(json) }
    }
    const errCode = typeof json.error === 'string' ? json.error : ''
    if (errCode === 'authorization_pending') {
      return { status: 'pending', slowDown: false }
    }
    if (errCode === 'slow_down') {
      const interval = Number(json.interval)
      return {
        status: 'pending',
        slowDown: true,
        interval: Number.isFinite(interval) ? interval : undefined,
      }
    }
    if (errCode === 'expired_token') {
      throw new OAuthError(CODES.OAUTH_TIMEOUT, '设备授权码已过期，请重新发起授权', {
        terminal: true,
        reason: 'expired_token',
      })
    }
    if (errCode === 'access_denied') {
      throw new OAuthError(CODES.OAUTH_DENIED, '已在授权页面拒绝本次设备授权', {
        terminal: true,
        reason: 'access_denied',
      })
    }
    if (response.ok !== true || errCode !== '') {
      const desc =
        json.error_description !== undefined &&
        json.error_description !== null &&
        json.error_description !== ''
          ? `（${String(json.error_description)}）`
          : ''
      throw new OAuthError(
        CODES.OAUTH_DENIED,
        `设备授权失败：${errCode || `HTTP ${response.status}`}${desc}`,
        { terminal: true, reason: errCode || `http-${response.status}` },
      )
    }
    return { status: 'pending', slowDown: false }
  } catch (error) {
    wrapOAuthFailure({
      error,
      code: CODES.OAUTH_TIMEOUT,
      timeoutMs,
      timeoutMessage: '查询设备授权超时（{timeoutMs}ms）',
      failureMessage: '查询设备授权失败：',
      details: { terminal: false, transient: true },
    })
  }
}
