/**
 * src/core/net-proxy.ts — 轻量级本机系统代理穿透（纯 Node 内置模块，零第三方依赖）。
 *
 * 为什么需要：Windows 下 Clash / Mihomo / v2rayN 等工具默认只写入 WinINET 系统代理
 * (`HKCU\...\Internet Settings` 的 `ProxyEnable` + `ProxyServer`)，而 Node.js 原生
 * `fetch()` 不会读取 WinINET 注册表。访问 `github.com` 等外部 OAuth 端点时，浏览器走系统
 * 代理秒开，插件主进程直连则会触发 TLS 重置或超时（`fetch failed`）。
 *
 * 本模块：
 *   1. 优先读取 `HTTPS_PROXY` / `https_proxy` / `HTTP_PROXY` / `http_proxy`；
 *   2. Windows 下通过 `reg.exe` 查询 WinINET 注册表（<30ms，30 秒缓存），只传白名单环境变量；
 *   3. 严格遵守 `NO_PROXY` / `ProxyOverride` 与回环跳过规则；
 *   4. 仅对原生 `globalThis.fetch` 生效，单测注入的 mock `fetchImpl` 完全不受影响；
 *   5. 通过标准 HTTP `CONNECT` 隧道发起 `https` 请求，若代理端口不可达自动回落直连。
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import http from 'node:http'
import type { ClientRequest, IncomingHttpHeaders, OutgoingHttpHeaders } from 'node:http'
import https from 'node:https'
import type { Socket } from 'node:net'
import path from 'node:path'

const CACHE_TTL_MS = 30_000
const NATIVE_FETCH = globalThis.fetch

export interface ProxyEndpoint {
  host: string
  port: number
  href: string
}

export interface WinInetProxyInfo {
  enabled: boolean
  server: string
  override: string
}

export interface ResolveSystemProxyOptions {
  env?: Record<string, string | undefined>
  platform?: NodeJS.Platform | string
  queryWinInet?: () => Promise<WinInetProxyInfo | null>
}

export interface ProxyFetchResponse {
  ok: boolean
  status: number
  statusText: string
  headers: Headers
  text: () => Promise<string>
  json: () => Promise<unknown>
}

export type ProxyFallbackFetch = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response | ProxyFetchResponse>

class ProxyConnectError extends Error {
  readonly isProxyConnectError = true

  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause })
  }
}

function isProxyConnectError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'isProxyConnectError' in error &&
    (error as { isProxyConnectError?: unknown }).isProxyConnectError === true
  )
}

let cachedWinProxy: WinInetProxyInfo | null = null
let cachedAt = 0

function regExe(): string {
  const root = process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows'
  const direct = path.join(root, 'System32', 'reg.exe')
  return existsSync(direct) ? direct : 'reg.exe'
}

function childEnvAllowlist(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const key of ['SystemRoot', 'windir', 'PATH', 'ComSpec'] as const) {
    if (process.env[key] !== undefined) env[key] = process.env[key]
  }
  return env
}

/**
 * 解析 WinINET `ProxyServer` 字符串或环境变量代理 URL。
 * 支持 `127.0.0.1:7890`、`http://127.0.0.1:7890`、`http=127.0.0.1:7890;https=127.0.0.1:7890`。
 */
export function parseProxyServer(raw: unknown, scheme = 'https'): ProxyEndpoint | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed === '') return null
  let selected = trimmed
  if (trimmed.includes('=') && !/^https?:\/\//i.test(trimmed)) {
    const entries = trimmed
      .split(';')
      .map((part) => part.trim())
      .filter(Boolean)
    const map = new Map<string, string>()
    for (const entry of entries) {
      const idx = entry.indexOf('=')
      if (idx > 0) {
        map.set(entry.slice(0, idx).trim().toLowerCase(), entry.slice(idx + 1).trim())
      }
    }
    selected = map.get(scheme.toLowerCase()) ?? map.get('https') ?? map.get('http') ?? ''
    if (selected === '') return null
  }
  if (/^socks/i.test(selected)) return null
  const normalized = /^https?:\/\//i.test(selected) ? selected : `http://${selected}`
  try {
    const url = new URL(normalized)
    if (url.protocol !== 'http:') return null
    if (!url.hostname) return null
    return {
      host: url.hostname,
      port: Number(url.port) || 80,
      href: url.href,
    }
  } catch {
    return null
  }
}

/** 判断目标主机是否命中 `NO_PROXY` / `ProxyOverride` 或本机回环。 */
export function shouldBypassProxy(hostname: unknown, rawOverride: unknown = ''): boolean {
  if (typeof hostname !== 'string' || hostname === '') return true
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return true
  const tokens = String(rawOverride ?? '')
    .split(/[;,]/)
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean)
  for (const token of tokens) {
    if (token === '*') return true
    if (token === '<local>' && !host.includes('.')) return true
    const clean = token.replace(/^\*\./, '.')
    if (host === token || host === clean.replace(/^\./, '')) return true
    if (clean.startsWith('.') && host.endsWith(clean)) return true
  }
  return false
}

function queryWinInetRegistry(): Promise<WinInetProxyInfo | null> {
  return new Promise((resolve) => {
    const child = spawn(
      regExe(),
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      {
        env: childEnvAllowlist(),
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      },
    )
    const chunks: Buffer[] = []
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        // ignore
      }
      resolve(null)
    }, 1500)
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk))
    child.once('error', () => {
      clearTimeout(timer)
      resolve(null)
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      if (code !== 0) {
        resolve(null)
        return
      }
      const text = Buffer.concat(chunks).toString('utf8')
      const enableMatch = /^\s*ProxyEnable\s+REG_DWORD\s+0x([0-9a-f]+)/im.exec(text)
      if (!enableMatch || enableMatch[1] === undefined || parseInt(enableMatch[1], 16) !== 1) {
        resolve({ enabled: false, server: '', override: '' })
        return
      }
      const serverMatch = /^\s*ProxyServer\s+REG_SZ\s+(.+)$/im.exec(text)
      const overrideMatch = /^\s*ProxyOverride\s+REG_SZ\s+(.+)$/im.exec(text)
      resolve({
        enabled: true,
        server: serverMatch?.[1]?.trim() ?? '',
        override: overrideMatch?.[1]?.trim() ?? '',
      })
    })
  })
}

/** 解析目标 HTTPS URL 应使用的 HTTP CONNECT 代理；无代理或命中排除名单返回 null。 */
export async function resolveSystemProxy(
  targetUrl: string | URL,
  options: ResolveSystemProxyOptions = {},
): Promise<ProxyEndpoint | null> {
  let parsed: URL
  try {
    parsed = new URL(String(targetUrl))
  } catch {
    return null
  }
  if (parsed.protocol !== 'https:') return null

  const env = options.env ?? process.env
  const noProxy = env.NO_PROXY ?? env.no_proxy ?? ''
  const envRaw = env.HTTPS_PROXY ?? env.https_proxy ?? env.HTTP_PROXY ?? env.http_proxy ?? ''
  if (envRaw.trim() !== '') {
    if (shouldBypassProxy(parsed.hostname, noProxy)) return null
    return parseProxyServer(envRaw, 'https')
  }

  const platform = options.platform ?? process.platform
  if (platform !== 'win32') return null

  const queryRegistry =
    typeof options.queryWinInet === 'function' ? options.queryWinInet : queryWinInetRegistry
  const useCache = typeof options.queryWinInet !== 'function'
  let info = useCache && Date.now() - cachedAt < CACHE_TTL_MS ? cachedWinProxy : null
  if (info === null) {
    info = await queryRegistry()
    if (useCache) {
      cachedWinProxy = info
      cachedAt = Date.now()
    }
  }
  if (!info || info.enabled !== true) return null
  if (shouldBypassProxy(parsed.hostname, `${noProxy};${info.override ?? ''}`)) return null
  return parseProxyServer(info.server, 'https')
}

function buildHeadersObject(rawHeaders: RequestInit['headers']): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {}
  if (rawHeaders instanceof Headers) {
    rawHeaders.forEach((value, key) => {
      out[key] = value
    })
    return out
  }
  if (Array.isArray(rawHeaders)) {
    for (const pair of rawHeaders) {
      const key = pair[0]
      const value = pair[1]
      if (key !== undefined && value !== undefined) out[key] = value
    }
    return out
  }
  if (rawHeaders !== undefined && rawHeaders !== null && typeof rawHeaders === 'object') {
    for (const [k, v] of Object.entries(rawHeaders)) {
      if (v !== undefined) out[k] = v
    }
  }
  return out
}

function toResponse(
  statusCode: number,
  statusMessage: string | undefined,
  headersMap: IncomingHttpHeaders,
  bodyText: string,
): ProxyFetchResponse {
  const headers = new Headers()
  for (const [k, v] of Object.entries(headersMap ?? {})) {
    if (Array.isArray(v)) {
      for (const entry of v) headers.append(k, String(entry))
    } else if (v !== undefined) {
      headers.set(k, String(v))
    }
  }
  return {
    ok: statusCode >= 200 && statusCode < 300,
    status: statusCode,
    statusText: statusMessage ?? '',
    headers,
    async text(): Promise<string> {
      return bodyText
    },
    async json(): Promise<unknown> {
      return JSON.parse(bodyText) as unknown
    },
  }
}

function singleHttpsOverConnect(
  targetUrl: string,
  init: RequestInit | undefined,
  proxy: ProxyEndpoint,
): Promise<ProxyFetchResponse> {
  const parsed = new URL(targetUrl)
  const targetPort = Number(parsed.port) || 443
  const authority = `${parsed.hostname}:${targetPort}`

  return new Promise((resolve, reject) => {
    const signal = init?.signal ?? undefined
    if (signal?.aborted) {
      const abortErr = new Error('The operation was aborted')
      abortErr.name = 'AbortError'
      reject(abortErr)
      return
    }

    let settled = false
    let tunnelReq: ClientRequest | null = null
    let httpsReq: ClientRequest | null = null
    let tunnelSocket: Socket | null = null

    const failRequest = (error: unknown): void => {
      if (settled) return
      settled = true
      signal?.removeEventListener?.('abort', onAbort)
      try {
        tunnelReq?.destroy()
      } catch {
        // ignore
      }
      try {
        httpsReq?.destroy()
      } catch {
        // ignore
      }
      try {
        tunnelSocket?.destroy()
      } catch {
        // ignore
      }
      reject(error)
    }

    const succeedRequest = (value: ProxyFetchResponse): void => {
      if (settled) return
      settled = true
      signal?.removeEventListener?.('abort', onAbort)
      resolve(value)
    }

    const onAbort = (): void => {
      const abortErr = new Error('The operation was aborted')
      abortErr.name = 'AbortError'
      failRequest(abortErr)
    }

    signal?.addEventListener?.('abort', onAbort, { once: true })

    tunnelReq = http.request({
      host: proxy.host,
      port: proxy.port,
      method: 'CONNECT',
      path: authority,
      headers: { Host: authority },
    })

    tunnelReq.once('error', (error) => {
      failRequest(new ProxyConnectError(`proxy connect failed: ${error.message}`, error))
    })

    tunnelReq.once('connect', (res, socket) => {
      tunnelSocket = socket
      if (res.statusCode !== 200) {
        failRequest(new ProxyConnectError(`proxy CONNECT returned HTTP ${res.statusCode}`))
        return
      }
      const headers = buildHeadersObject(init?.headers)
      const bodyStr = typeof init?.body === 'string' ? init.body : undefined
      if (
        bodyStr !== undefined &&
        headers['Content-Length'] === undefined &&
        headers['content-length'] === undefined
      ) {
        headers['Content-Length'] = Buffer.byteLength(bodyStr)
      }
      const reqOptions: https.RequestOptions & { socket: Socket } = {
        socket,
        servername: parsed.hostname,
        host: parsed.hostname,
        port: targetPort,
        method: init?.method ?? 'GET',
        path: `${parsed.pathname}${parsed.search}`,
        headers,
        agent: false,
      }
      httpsReq = https.request(reqOptions, (httpsRes) => {
        const chunks: Buffer[] = []
        httpsRes.on('data', (chunk: Buffer) => chunks.push(chunk))
        httpsRes.once('error', (error) => failRequest(error))
        httpsRes.once('end', () => {
          try {
            socket.destroy()
          } catch {
            // ignore
          }
          const bodyText = Buffer.concat(chunks).toString('utf8')
          succeedRequest(
            toResponse(
              httpsRes.statusCode ?? 0,
              httpsRes.statusMessage,
              httpsRes.headers,
              bodyText,
            ),
          )
        })
      })
      httpsReq.once('error', (error) => failRequest(error))
      if (bodyStr !== undefined) httpsReq.end(bodyStr)
      else httpsReq.end()
    })

    tunnelReq.end()
  })
}

async function httpsViaConnectWithRedirects(
  url: string | URL,
  init: RequestInit | undefined,
  proxy: ProxyEndpoint,
): Promise<ProxyFetchResponse> {
  let currentUrl = String(url)
  for (let hop = 0; hop < 5; hop += 1) {
    const response = await singleHttpsOverConnect(currentUrl, init, proxy)
    if (init?.redirect === 'follow' && [301, 302, 303, 307, 308].includes(response.status)) {
      const loc = response.headers.get('location')
      if (loc) {
        currentUrl = new URL(loc, currentUrl).href
        continue
      }
    }
    return response
  }
  return singleHttpsOverConnect(currentUrl, init, proxy)
}

/**
 * 在使用原生 `globalThis.fetch` 且系统存在活动 HTTP 代理时，自动经代理 CONNECT 隧道发 HTTPS 请求；
 * 若代理不可达（如系统残留已关闭的代理端口），自动回落直连，确保环境切换无感。
 */
export async function fetchWithSystemProxy(
  url: string | URL,
  init: RequestInit = {},
  fallbackFetch: ProxyFallbackFetch = NATIVE_FETCH,
  options: ResolveSystemProxyOptions = {},
): Promise<Response | ProxyFetchResponse> {
  const proxy = await resolveSystemProxy(url, options)
  if (proxy === null) return fallbackFetch(url, init)
  try {
    return await httpsViaConnectWithRedirects(url, init, proxy)
  } catch (error) {
    if (isProxyConnectError(error)) {
      return fallbackFetch(url, init)
    }
    throw error
  }
}

/** 仅用于测试：清空本机系统代理缓存。 */
export function clearSystemProxyCache(): void {
  cachedWinProxy = null
  cachedAt = 0
}
