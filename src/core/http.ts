/**
 * 宿主 HTTP 面的公共底座。
 *
 * 两条路由树（src/core/webui.ts 的扁平路由与 src/provider/routes.ts 的按库路由）
 * 共用此处的 JSON 响应、请求体读取、同源校验、方法闸与 sessionId 校验。
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { PlainObject } from '../types/common.js'
import type { HttpRequestLike, HttpResponseLike } from '../types/dsh-host.js'

export type HttpRequest = IncomingMessage | HttpRequestLike
export type HttpResponse = ServerResponse | HttpResponseLike

/** 请求体上限（64KB）。 */
export const MAX_BODY_BYTES = 64 * 1024

export interface ReadBodyOptions {
  empty?: PlainObject
}

export interface AcceptBodyOptions {
  method?: string
  sameOrigin?: boolean
  empty?: PlainObject
  invalidBody?: unknown
}

export type AcceptBodyResult = { ok: true; body: PlainObject } | { ok: false }

export interface RequireSessionIdOptions {
  status?: number
  message?: string
  extra?: PlainObject
}

/** 写一个 JSON 响应；空体折成 null，避免 JSON.stringify(undefined) 导致请求挂起。 */
export function send(response: HttpResponse, status: number, body: unknown): void {
  try {
    const payload = JSON.stringify(body === undefined ? null : body)
    response.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(payload),
    })
    response.end(payload)
  } catch {
    // The socket may already be gone; there is nothing useful to do.
  }
}

/** 读一个 JSON 请求体；超限时直接 destroy 请求。 */
export function readBody(
  request: HttpRequest,
  options?: ReadBodyOptions,
): Promise<PlainObject | undefined> {
  const empty = options?.empty
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let size = 0
    let failed = false
    request.on('data', (chunk: unknown) => {
      if (failed) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
      size += buf.length
      if (size > MAX_BODY_BYTES) {
        failed = true
        if (typeof request.destroy === 'function') request.destroy()
        resolve(empty)
        return
      }
      chunks.push(buf)
    })
    request.on('end', () => {
      if (failed) return
      const text = Buffer.concat(chunks).toString('utf8')
      if (text.trim() === '') {
        resolve(empty)
        return
      }
      try {
        const parsed: unknown = JSON.parse(text)
        resolve(
          parsed !== null && typeof parsed === 'object' ? (parsed as PlainObject) : undefined,
        )
      } catch {
        resolve(undefined)
      }
    })
    request.on('error', () => {
      if (!failed) {
        failed = true
        resolve(undefined)
      }
    })
  })
}

/** 同源校验：无 Origin 放行；带 Origin 时要求 host === headers.host。 */
export function sameOrigin(request: HttpRequest): boolean {
  const origin = request.headers?.origin
  if (typeof origin !== 'string' || origin === '') return true
  try {
    return new URL(origin).host === request.headers?.host
  } catch {
    return false
  }
}

/** 方法闸：不是期望的方法就发 405 并返回 false。 */
export function requireMethod(
  request: HttpRequest,
  response: HttpResponse,
  method: string,
): boolean {
  if (request.method === method) return true
  send(response, 405, { ok: false, error: 'method not allowed' })
  return false
}

/** 写路由的前两道闸：POST + 同源，不读体。 */
export function requireWrite(request: HttpRequest, response: HttpResponse): boolean {
  if (!requireMethod(request, response, 'POST')) return false
  if (!sameOrigin(request)) {
    send(response, 403, { ok: false, error: 'cross-origin request rejected' })
    return false
  }
  return true
}

/** 写路由的三道前置闸：方法 -> 同源 -> 读体。 */
export async function acceptBody(
  request: HttpRequest,
  response: HttpResponse,
  options?: AcceptBodyOptions,
): Promise<AcceptBodyResult> {
  const settings = options ?? {}
  if (!requireMethod(request, response, settings.method ?? 'POST')) return { ok: false }
  if (settings.sameOrigin !== false && !sameOrigin(request)) {
    send(response, 403, { ok: false, error: 'cross-origin request rejected' })
    return { ok: false }
  }
  const body = await readBody(
    request,
    settings.empty === undefined ? undefined : { empty: settings.empty },
  )
  if (body === undefined) {
    send(response, 400, settings.invalidBody ?? { ok: false, error: 'invalid JSON body' })
    return { ok: false }
  }
  return { ok: true, body }
}

/** 收敛 sessionId：空串、超长、非字符串一律当未传。 */
export function sessionIdOf(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  if (text === '' || text.length > 256) return undefined
  return text
}

/** 「这条路由必须有会话」的闸：缺了就回 400 并返回 undefined。 */
export function requireSessionId(
  response: HttpResponse,
  raw: unknown,
  options?: RequireSessionIdOptions,
): string | undefined {
  const sessionId = sessionIdOf(raw)
  if (sessionId !== undefined) return sessionId
  const settings = options ?? {}
  send(response, settings.status ?? 400, {
    ...(settings.extra ?? {}),
    ok: false,
    error: settings.message ?? 'sessionId is required',
  })
  return undefined
}
