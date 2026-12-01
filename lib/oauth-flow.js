/**
 * 连接器 OAuth 2.1 授权流程（`docs/connector-market.md` §8）。
 *
 * 为什么必须自建：`@deepseek-ai/dsh-mcp-client` 的传输层只认静态
 * `headers`，没有 authProvider 回调，所以令牌必须在**建立连接之前**就拿到手。
 * 而 WorkBuddy 自己的令牌**不是**连接器令牌——实测拿它去 initialize
 * `api.mail.qq.com` 与 `txmcp.tdx.com.cn` 都是 401（§8.6 记了三条探测）。
 * 每个连接器跑自己的 RFC 9728 / 8414 流程是唯一可行的路。
 *
 * 本模块只做协议，不碰 HTTP 服务器、不碰凭据落盘、不碰 loader：
 *
 *   发现（RFC 9728）→ 发现授权服务器（RFC 8414）→ 动态注册（RFC 7591）
 *   → PKCE S256（RFC 7636）→ 拼授权 URL → 换令牌 → 刷新
 *
 * 服务器、落盘、挂载分别由 `oauth-session.js`、`connector-credentials.js`、
 * `connector-provision.js` 负责。这样协议部分能用假 fetch 完整离线测。
 *
 * 出网校验：**不走** `assertAllowedUrl`（`lib/auth.js:256`）。那一层是
 * 「只准去 provider 的市场域名」，而 OAuth 端点由每个连接器自己的 MCP 服务器
 * 声明，事先不可能列进白名单。这里的等价约束是**同源绑定**：只允许访问
 * 「连接器 URL 自己的 origin」与其元数据里声明的 issuer，任何跨源跳转都拒绝。
 */

import { createHash, randomBytes } from 'node:crypto'

import { fetchWithSystemProxy } from './net-proxy.js'
import { CODES } from './provider/errors.js'

const NATIVE_FETCH = globalThis.fetch

function sendFetch(fetchImpl, url, init) {
  return fetchImpl === NATIVE_FETCH
    ? fetchWithSystemProxy(url, init, fetchImpl)
    : fetchImpl(url, init)
}

function errorDetailText(error) {
  const msg = String(error?.message ?? error)
  const cause = error?.cause?.code ?? error?.cause?.message
  return typeof cause === 'string' && cause !== '' && !msg.includes(cause)
    ? `${msg} (${cause})`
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
 * 不直接抛 `AuthError`（那个类在 `lib/auth.js` 里绑了「凭据解析」的语义），
 * 但保持同样的 `{code, message}` 形状，让 `provider/errors.js` 的信封能直接收。
 */
export class OAuthError extends Error {
  constructor(code, message, details) {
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
 * @param {string} raw 待校验的 URL。
 * @param {string} where 出错时用来说明「在哪一步」。
 * @returns {URL}
 */
export function assertEndpointUrl(raw, where) {
  let url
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
 * 同源绑定：这个 URL 要么与 `anchor` 同源，要么是 `allowed` 里列出的 issuer。
 *
 * 这是本模块替代 `allowHosts` 的那道闸。少了它，一个被篡改的
 * `WWW-Authenticate` 就能把授权码引到任意主机。
 * @param {string} raw 待校验的 URL。
 * @param {{origin: string, issuers?: string[]}} anchor 连接器自己的 origin 与已声明的 issuer。
 * @param {string} where 出错时用来说明「在哪里」。
 * @returns {URL}
 */
export function assertSameOrigin(raw, anchor, where) {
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
 * @param {string|null} header 头原文。
 * @param {string} name 参数名（大小写不敏感）。
 * @returns {string|null}
 */
export function parseWwwAuthenticateParam(header, name) {
  if (typeof header !== 'string' || header === '') return null
  const pattern = new RegExp(`${name}\\s*=\\s*"([^"]*)"`, 'i')
  const quoted = pattern.exec(header)
  if (quoted) return quoted[1]
  const bare = new RegExp(`${name}\\s*=\\s*([^,\\s]+)`, 'i').exec(header)
  return bare ? bare[1] : null
}

/**
 * 从 stream 端点推导 protected-resource 元数据地址（RFC 9728 §3.1 的回退）。
 *
 * 规范给的变换很绕（路径要整体保留、再前置 `/.well-known/oauth-protected-resource`），
 * 实测上游两种写法都出现过，所以两个候选都返回，按顺序试。
 * @param {string} streamUrl MCP 服务器地址。
 * @returns {string[]}
 */
export function resourceMetadataCandidates(streamUrl) {
  const url = new URL(streamUrl)
  const path = url.pathname.replace(/\/+$/, '')
  const origin = url.origin
  const out = []
  if (path === '') {
    out.push(`${origin}/.well-known/oauth-protected-resource`)
  } else {
    out.push(`${origin}/.well-known/oauth-protected-resource${path}`)
    out.push(`${origin}/.well-known/oauth-protected-resource`)
    out.push(`${origin}${path}/.well-known/oauth-protected-resource`)
  }
  return [...new Set(out)]
}

/**
 * 授权服务器元数据的候选地址（RFC 8414 §3 / OIDC Discovery）。
 * @param {string} issuer 授权服务器标识。
 * @returns {string[]}
 */
export function authorizationServerCandidates(issuer) {
  const url = new URL(issuer)
  const path = url.pathname.replace(/\/+$/, '')
  const origin = url.origin
  return [
    `${origin}/.well-known/oauth-authorization-server${path}`,
    `${origin}/.well-known/openid-configuration${path}`,
    `${origin}${path}/.well-known/openid-configuration`,
  ]
}

/**
 * 超时脚手架的共用实现（本文件 6 处调用）。
 *
 * 发一次带 AbortController 超时的 HTTP 请求，返回原始 response、响应原文
 * 与宽松解析后的 JSON。超时时钟在 finally 里清理；错误包装交给
 * `wrapOAuthFailure`，这里只负责把请求发出去。
 *
 * @param {object} spec 请求描述。
 * @param {Function} spec.fetchImpl 注入的 fetch（测试点）。
 * @param {URL|string} spec.url 目标地址。
 * @param {number} spec.timeoutMs 超时毫秒。
 * @param {object} [spec.init] 额外的 fetch init（method/headers/body）。
 * @returns {Promise<{response: Response, text: string, json: object}>}
 *   `json` 是宽松解析：响应为空或非 JSON 时给空对象，不抛错。
 */
async function requestJsonWithTimeout(spec) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), spec.timeoutMs)
  try {
    const response = await sendFetch(spec.fetchImpl, spec.url, {
      ...spec.init,
      signal: controller.signal,
    })
    const text = await response.text()
    let json = {}
    try {
      json = text === '' ? {} : JSON.parse(text)
    } catch {
      json = {}
    }
    return { response, text, json }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 把下层错误（网络失败 / 超时）折成带错误码的 `OAuthError`。
 *
 * 调用方（面板）靠 `code` 分支，不会去 catch 一个
 * `TypeError: fetch failed`。`OAuthError` 原样透传；超时（AbortError）
 * 用 `timeoutMessage`，其它用 `failureMessage` 接上 `errorDetailText`。
 *
 * @param {object} spec 包装描述。
 * @param {unknown} spec.error 正在处理的错误。
 * @param {string} spec.code 折成后的错误码（CODES.*）。
 * @param {number} spec.timeoutMs 超时毫秒（写进超时文案）。
 * @param {string} spec.timeoutMessage 超时文案（含 `${timeoutMs}` 占位）。
 * @param {string} spec.failureMessage 其它失败文案前缀。
 * @param {Function} [spec.errorText] 自定义错误原文函数（缺省 `errorDetailText`）——
 *   动态注册沿用旧文案形状（`String(error?.message ?? error)`，不附加 cause）。
 * @param {object} [spec.details] 附加 details（如 fallbackToToken）。
 * @returns {never} 总是抛出。
 */
function wrapOAuthFailure(spec) {
  const { error } = spec
  if (error instanceof OAuthError) throw error
  const aborted = error?.name === 'AbortError'
  throw new OAuthError(
    spec.code,
    aborted
      ? spec.timeoutMessage.replace('{timeoutMs}', String(spec.timeoutMs))
      : `${spec.failureMessage}${(spec.errorText ?? errorDetailText)(error)}`,
    spec.details,
  )
}

/**
 * 发一次 GET 并解析 JSON。
 *
 * 失败一律折成 `OAuthError`：调用方（面板）靠 `code` 分支，不会去 catch 一个
 * `TypeError: fetch failed`。
 * @param {string} url 目标地址。
 * @param {object} options
 * @returns {Promise<object>}
 */
/**, * 发一次 GET 并解析 JSON。, *, * 失败一律折成 `OAuthError`：调用方（面板）靠 `code` 分支，不会去 catch 一个, * `TypeError: fetch failed`。, * @param {string} url 目标地址。, * @param {object} options, * @returns {Promise<object>}, */
async function fetchJson(url, options = {}) {
  const {
    fetchImpl = globalThis.fetch,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    where = 'OAuth 请求',
  } = options
  try {
    // fetchJson 是严格 JSON 语义（空响应也算「返回的不是 JSON」的兄弟场景由
    // `text === ''` 分支单独处理），只从公共脚手架里拿 response 与原文。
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
      return JSON.parse(text)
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
 * @param {string} streamUrl MCP 服务器地址。
 * @param {object} options 注入点（`fetchImpl`）与超时。
 * @returns {Promise<{resource: string, authorizationServers: string[], scopesSupported: string[], metadataUrl: string}>}
 */
export async function discoverProtectedResource(streamUrl, options = {}) {
  const origin = new URL(streamUrl).origin
  const anchor = { origin }
  const candidates = []

  // ① 先对 stream 端点发一次 initialize，读 WWW-Authenticate。
  //    很多服务器只在 401 上才给出 resource_metadata。
  const challenge = await probeChallenge(streamUrl, options)
  const advertised = parseWwwAuthenticateParam(challenge, 'resource_metadata')
  if (advertised !== null) candidates.push(advertised)
  candidates.push(...resourceMetadataCandidates(streamUrl))

  let lastError
  let lastHttpStatus = null
  let sawValidJson = false
  for (const candidate of candidates) {
    try {
      const url = assertSameOrigin(candidate, anchor, 'protected-resource 元数据地址')
      const metadata = await fetchJson(url.href, { ...options, where: '发现授权元数据' })
      sawValidJson = true
      const servers = Array.isArray(metadata.authorization_servers)
        ? metadata.authorization_servers.filter((item) => typeof item === 'string')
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
          ? metadata.scopes_supported.filter((item) => typeof item === 'string')
          : [],
        metadataUrl: url.href,
      }
    } catch (error) {
      lastError = error
      const status = error?.details?.status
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
 *
 * 拿不到就当没有（返回 null）——这是「优化」，不是「必需」：规范推导的回退
 * 同样能定位元数据。用 POST 是因为 MCP 的 initialize 就是 POST。
 * @param {string} streamUrl MCP 服务器地址。
 * @param {object} options 注入点与超时。
 * @returns {Promise<string|null>}
 */
/**, * 对 stream 端点发一次 `initialize`，把 401 的 `WWW-Authenticate` 头捞出来。, *, * 拿不到就当没有（返回 null）——这是「优化」，不是「必需」：规范推导的回退, * 同样能定位元数据。用 POST 是因为 MCP 的 initialize 就是 POST。, * @param {string} streamUrl MCP 服务器地址。, * @param {object} options 注入点与超时。, * @returns {Promise<string|null>}, */
async function probeChallenge(streamUrl, options = {}) {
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
 * @param {string} issuer 授权服务器标识。
 * @param {object} options 注入点、超时、允许的源。
 * @returns {Promise<object>} 规范化后的元数据。
 */
export async function discoverAuthorizationServer(issuer, options = {}) {
  const anchor = { origin: new URL(issuer).origin, issuers: options.issuers ?? [] }
  let lastError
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
 * @param {object} metadata 上游返回的 JSON。
 * @param {string} metadataUrl 来源地址（错误信息里带上）。
 * @returns {object}
 */
export function normalizeServerMetadata(metadata, metadataUrl) {
  const requireString = (key) => {
    const value = metadata?.[key]
    if (typeof value !== 'string' || value === '') {
      throw new OAuthError(CODES.OAUTH_DISCOVERY, `授权服务器元数据缺少 ${key}`, { metadataUrl })
    }
    return value
  }
  const authorizationEndpoint = requireString('authorization_endpoint')
  const tokenEndpoint = requireString('token_endpoint')
  const methods = Array.isArray(metadata.code_challenge_methods_supported)
    ? metadata.code_challenge_methods_supported
    : []
  return {
    issuer: typeof metadata.issuer === 'string' ? metadata.issuer : new URL(metadataUrl).origin,
    authorizationEndpoint,
    tokenEndpoint,
    registrationEndpoint:
      typeof metadata.registration_endpoint === 'string' ? metadata.registration_endpoint : null,
    deviceAuthorizationEndpoint:
      typeof metadata.device_authorization_endpoint === 'string'
        ? metadata.device_authorization_endpoint
        : null,
    revocationEndpoint:
      typeof metadata.revocation_endpoint === 'string' ? metadata.revocation_endpoint : null,
    scopesSupported: Array.isArray(metadata.scopes_supported)
      ? metadata.scopes_supported.filter((item) => typeof item === 'string')
      : [],
    grantTypesSupported: Array.isArray(metadata.grant_types_supported)
      ? metadata.grant_types_supported.filter((item) => typeof item === 'string')
      : [],
    /** 上游显式声明的 PKCE 方法。空数组表示「没声明」——不等于不支持。 */
    codeChallengeMethodsSupported: methods.filter((item) => typeof item === 'string'),
    tokenEndpointAuthMethodsSupported: Array.isArray(metadata.token_endpoint_auth_methods_supported)
      ? metadata.token_endpoint_auth_methods_supported.filter((item) => typeof item === 'string')
      : [],
    metadataUrl,
  }
}

/** base64url 编码（不带 padding）。 */
function base64Url(buffer) {
  return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/**
 * 生成 PKCE 的 verifier 与 challenge（RFC 7636，S256）。
 * @param {number} [bytes] verifier 的随机字节数（43..128 字符的 base64url 由 32 字节得来）。
 * @returns {{verifier: string, challenge: string, method: 'S256'}}
 */
export function pkcePair(bytes = 32) {
  const verifier = base64Url(randomBytes(bytes))
  const challenge = base64Url(createHash('sha256').update(verifier).digest())
  return { verifier, challenge, method: 'S256' }
}

/**
 * 生成 `state`。用 32 字节随机再哈希：`state` 会被放进 URL，熵不足就可能被猜到，
 * 而猜到 `state` 等于可以往别人的授权会话里塞自己的授权码。
 * @returns {string}
 */
export function generateState() {
  return base64Url(createHash('sha256').update(randomBytes(32)).digest())
}

/**
 * 拼授权 URL。
 * @param {object} params
 * @param {object} params.metadata `discoverAuthorizationServer` 的结果。
 * @param {string} params.clientId 动态注册拿到的 client_id。
 * @param {string} params.redirectUri 回调地址。
 * @param {string} params.state CSRF 校验值。
 * @param {string} params.challenge PKCE challenge。
 * @param {string} [params.scope] 以空格分隔的 scope。
 * @param {string} [params.resource] RFC 8707 的 resource 指示器。
 * @returns {string}
 */
export function buildAuthorizeUrl(params) {
  const url = assertEndpointUrl(params.metadata.authorizationEndpoint, '授权端点')
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('client_id', params.clientId)
  url.searchParams.set('redirect_uri', params.redirectUri)
  url.searchParams.set('state', params.state)
  url.searchParams.set('code_challenge', params.challenge)
  url.searchParams.set('code_challenge_method', 'S256')
  if (typeof params.scope === 'string' && params.scope !== '')
    url.searchParams.set('scope', params.scope)
  // RFC 8707：告诉授权服务器这个令牌是给哪个资源用的。多资源服务器共用一套
  // 授权端点时（WorkBuddy 的网关就是这样）不带它，拿回来的令牌往往不被接受。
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
 * @param {object} params
 * @param {string} params.registrationEndpoint 注册端点。
 * @param {string} params.redirectUri 回调地址。
 * @param {string} [params.clientName] 展示名。
 * @param {object} [params.options] 注入点与超时。
 * @returns {Promise<{clientId: string, clientSecret: string|null}>}
 */
export async function registerClient(params) {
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
      // 实测如 wx.mail.qq.com (403) / stockbuddy.qq.com (400)。识别后给出中文诊断并允许手动令牌降级。
      const nestedErr =
        json !== null &&
        typeof json === 'object' &&
        json.error !== null &&
        typeof json.error === 'object'
          ? json.error
          : null
      const upstreamError =
        typeof json?.error === 'string'
          ? json.error
          : typeof nestedErr?.error === 'string'
            ? nestedErr.error
            : ''
      const upstreamDesc =
        typeof json?.error_description === 'string'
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
      errorText: (err) => String(err?.message ?? err),
    })
  }
}

/**
 * 解析令牌响应。
 *
 * `expires_in` 是相对秒数，这里换算成绝对毫秒——存相对值的话，每次读回来
 * 都得知道「当时是什么时候」，那正是过期判断出错的经典来源。
 * @param {object} json 令牌端点的 JSON。
 * @param {number} [now] 当前时刻（注入点，便于用例断言）。
 * @returns {{accessToken: string, refreshToken: string|null, tokenType: string, scope: string|null, expiresAt: number|null}}
 */
export function parseTokenResponse(json, now = Date.now()) {
  const accessToken = json?.access_token
  if (typeof accessToken !== 'string' || accessToken === '') {
    const hint =
      typeof json?.error === 'string'
        ? `（${json.error}${json.error_description ? '：' + json.error_description : ''}）`
        : ''
    throw new OAuthError(CODES.OAUTH_DENIED, `令牌响应里没有 access_token${hint}`)
  }
  const seconds = Number(json?.expires_in)
  return {
    accessToken,
    refreshToken:
      typeof json.refresh_token === 'string' && json.refresh_token !== ''
        ? json.refresh_token
        : null,
    tokenType: typeof json.token_type === 'string' ? json.token_type : 'Bearer',
    scope: typeof json.scope === 'string' ? json.scope : null,
    expiresAt: Number.isFinite(seconds) && seconds > 0 ? now + seconds * 1000 : null,
  }
}

/**
 * 表单编码（令牌端点要 `application/x-www-form-urlencoded`）。
 * @param {Record<string, string>} fields
 * @returns {string}
 */
function formEncode(fields) {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null || value === '') continue
    params.set(key, String(value))
  }
  return params.toString()
}

/**
 * 向令牌端点发一次表单 POST 并解析。
 * @param {string} endpoint 令牌端点。
 * @param {Record<string, string>} fields 表单字段。
 * @param {object} options
 * @returns {Promise<object>}
 */
/**, * 向令牌端点发一次表单 POST 并解析。, * @param {string} endpoint 令牌端点。, * @param {Record<string, string>} fields 表单字段。, * @param {object} options, * @returns {Promise<object>}, */
async function postToken(endpoint, fields, options = {}) {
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
 * @param {object} params
 * @param {object} params.metadata 授权服务器元数据。
 * @param {string} params.clientId 客户端 id。
 * @param {string} [params.clientSecret] 机密客户端的 secret（公开客户端为 null）。
 * @param {string} params.code 授权码。
 * @param {string} params.redirectUri 与授权请求里完全一致的回调地址。
 * @param {string} params.verifier PKCE verifier。
 * @param {string} [params.resource] RFC 8707 资源指示器。
 * @param {object} [params.options] 注入点与超时。
 * @returns {Promise<object>} `parseTokenResponse` 的形状。
 */
export async function exchangeCode(params) {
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
 * @param {object} params
 * @param {object} params.metadata 授权服务器元数据。
 * @param {string} params.clientId 客户端 id。
 * @param {string} [params.clientSecret] 机密客户端的 secret。
 * @param {string} params.refreshToken 刷新令牌。
 * @param {object} [params.options] 注入点与超时。
 * @returns {Promise<object>} `parseTokenResponse` 的形状；上游没回新 refresh_token 时保留旧的。
 */
export async function refreshAccessToken(params) {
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
export function isTokenExpired(expiresAt, now = Date.now(), skewMs = 60_000) {
  if (typeof expiresAt !== 'number' || Number.isFinite(expiresAt) === false) return false
  return now + skewMs >= expiresAt
}

/** RFC 8628 设备码授权 grant type 常量。 */
export const DEVICE_CODE_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code'

/**
 * 发起 RFC 8628 设备码授权（无需 redirect_uri 回调服务器）。
 * 适用于如 GitHub 等支持 `urn:ietf:params:oauth:grant-type:device_code` 且未开放 DCR 的服务商。
 *
 * @param {object} params
 * @param {object} params.metadata 授权服务器元数据（含 deviceAuthorizationEndpoint / issuer）。
 * @param {string} params.clientId 公开 OAuth App / GitHub App client_id（非密钥）。
 * @param {string} [params.scope] 以空格分隔的权限范围。
 * @param {object} [params.options] 注入点与超时。
 * @returns {Promise<{deviceCode: string, userCode: string, verificationUri: string, verificationUriComplete: string|null, expiresIn: number, interval: number}>}
 */
/**, * 发起 RFC 8628 设备码授权（无需 redirect_uri 回调服务器）。, * 适用于如 GitHub 等支持 `urn:ietf:params:oauth:grant-type:device_code` 且未开放 DCR 的服务商。, *, * @param {object} params, * @param {object} params.metadata 授权服务器元数据（含 deviceAuthorizationEndpoint / issuer）。, * @param {string} params.clientId 公开 OAuth App / GitHub App client_id（非密钥）。, * @param {string} [params.scope] 以空格分隔的权限范围。, * @param {object} [params.options] 注入点与超时。, * @returns {Promise<{deviceCode: string, userCode: string, verificationUri: string, verificationUriComplete: string|null, expiresIn: number, interval: number}>}, */
export async function requestDeviceCode(params) {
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
 *
 * @param {object} params
 * @param {object} params.metadata 授权服务器元数据。
 * @param {string} params.clientId 公开 client_id。
 * @param {string} params.deviceCode 设备码。
 * @param {object} [params.options] 注入点与超时。
 * @returns {Promise<{status: 'pending', slowDown?: boolean, interval?: number}|{status: 'granted', tokens: object}>}
 */
/**, * 轮询一次 RFC 8628 设备码换令牌结果。, * `authorization_pending` / `slow_down` 返回 `{ status: 'pending' }`；, * `expired_token` / `access_denied` 抛出可诊断的 `OAuthError`。, *, * @param {object} params, * @param {object} params.metadata 授权服务器元数据。, * @param {string} params.clientId 公开 client_id。, * @param {string} params.deviceCode 设备码。, * @param {object} [params.options] 注入点与超时。, * @returns {Promise<{status: 'pending', slowDown?: boolean, interval?: number}|{status: 'granted', tokens: object}>}, */
export async function pollDeviceToken(params) {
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
      return {
        status: 'pending',
        slowDown: true,
        interval: Number.isFinite(Number(json.interval)) ? Number(json.interval) : undefined,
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
      throw new OAuthError(
        CODES.OAUTH_DENIED,
        `设备授权失败：${errCode || `HTTP ${response.status}`}${json.error_description ? `（${json.error_description}）` : ''}`,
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
