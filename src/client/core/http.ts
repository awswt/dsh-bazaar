/**
 * 前端 HTTP 通信、错误归一与面板分组解包。
 */

export type ClientRecord = Record<string, unknown>

export interface ClientHttpError extends Error {
  code: string
  detail?: unknown
  field?: string
}

export type SettleResult<T = ClientRecord> = { ok: true; body: T } | { ok: false; error: unknown }

export interface PaneEntriesResult {
  phase: 'ready' | 'error'
  items: ClientRecord[]
  undeclared?: boolean
  pending?: ClientRecord[]
  message: string | null
}

export function apiUrl(routePath: unknown): string {
  const base = typeof document !== 'undefined' && document !== null ? document.baseURI : undefined
  const text = String(routePath === undefined || routePath === null ? '' : routePath)
  try {
    return new URL(text.replace(/^\/+/, ''), base).toString()
  } catch {
    return text
  }
}

export function messageOf(error: unknown): string {
  if (error === null || error === undefined) return '未知错误'
  if (typeof error === 'string') return error
  if (typeof error === 'object' && 'message' in error) {
    const msg = (error as { message?: unknown }).message
    if (typeof msg === 'string' && msg !== '') return msg
  }
  return String(error)
}

export function httpError(code: string, message: string, detail?: unknown): ClientHttpError {
  const error = new Error(message) as ClientHttpError
  error.code = code
  if (detail !== undefined) error.detail = detail
  if (detail !== null && typeof detail === 'object' && 'field' in detail) {
    const field = (detail as { field?: unknown }).field
    if (typeof field === 'string') error.field = field
  }
  return error
}

/** 把非 2xx 与 {ok:false} 统一折成带 code/field 的异常。 */
export async function requestJson(routePath: string, init?: RequestInit): Promise<ClientRecord> {
  const options = init === undefined || init === null ? {} : init
  let response: Response
  try {
    response = await fetch(apiUrl(routePath), options)
  } catch (error) {
    throw httpError('BAZAAR_NETWORK', '请求没有发出去或没有回应：' + messageOf(error))
  }
  let body: unknown
  try {
    body = await response.json()
  } catch {
    body = null
  }
  if (body !== null && typeof body === 'object' && (body as ClientRecord).ok === false) {
    const record = body as ClientRecord
    throw httpError(
      typeof record.code === 'string' && record.code !== ''
        ? record.code
        : 'HTTP_' + response.status,
      messageOf(record.error === undefined ? record.message : record.error),
      body,
    )
  }
  if (response.ok !== true) {
    throw httpError('HTTP_' + response.status, 'HTTP ' + response.status, body)
  }
  return body === null || typeof body !== 'object' ? {} : (body as ClientRecord)
}

export function getJson(routePath: string): Promise<ClientRecord> {
  return requestJson(routePath, {
    method: 'GET',
    headers: { accept: 'application/json' },
    credentials: 'same-origin',
  })
}

export function postJson(routePath: string, payload?: unknown): Promise<ClientRecord> {
  return requestJson(routePath, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify(payload === undefined || payload === null ? {} : payload),
  })
}

export function settle<T = ClientRecord>(promise: Promise<T>): Promise<SettleResult<T>> {
  return promise.then(
    (body): SettleResult<T> => ({ ok: true, body }),
    (error): SettleResult<T> => ({ ok: false, error }),
  )
}

/** 把 {groups:[...]} / {items:[...]} 折成一个 provider 的条目 + 相位。 */
export function paneEntries(result: SettleResult<ClientRecord>): PaneEntriesResult {
  if (result.ok !== true) return { phase: 'error', items: [], message: messageOf(result.error) }
  const body: ClientRecord = result.body === undefined || result.body === null ? {} : result.body
  const groups = Array.isArray(body.groups) ? (body.groups as ClientRecord[]) : []
  const firstGroup = groups[0]
  if (firstGroup !== undefined && firstGroup.status === 'error') {
    return { phase: 'error', items: [], message: messageOf(firstGroup.message) }
  }
  if (firstGroup !== undefined && firstGroup.status === 'undeclared') {
    return {
      phase: 'ready',
      items: [],
      undeclared: true,
      message: messageOf(firstGroup.message),
    }
  }
  let items: ClientRecord[] = []
  if (groups.length > 0) {
    for (let index = 0; index < groups.length; index += 1) {
      const group = groups[index]
      if (group !== undefined && Array.isArray(group.items)) {
        items = items.concat(group.items as ClientRecord[])
      }
    }
  } else if (Array.isArray(body.items)) {
    items = body.items as ClientRecord[]
  }
  const pending =
    firstGroup !== undefined && Array.isArray(firstGroup.pending)
      ? (firstGroup.pending as ClientRecord[])
      : Array.isArray(body.pending)
        ? (body.pending as ClientRecord[])
        : []
  return { phase: 'ready', items, pending, message: null }
}

export function queryOf(params?: ClientRecord | null): string {
  const pairs: string[] = []
  const source = params === undefined || params === null ? {} : params
  const keys = Object.keys(source)
  for (let index = 0; index < keys.length; index += 1) {
    const key = keys[index]
    if (key === undefined) continue
    const value = source[key]
    if (value === undefined || value === null || value === '') continue
    pairs.push(encodeURIComponent(key) + '=' + encodeURIComponent(String(value)))
  }
  return pairs.length === 0 ? '' : '?' + pairs.join('&')
}
