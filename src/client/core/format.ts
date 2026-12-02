/**
 * 前端纯文本格式化、安全剪贴板/外链、登录/授权码判据与可选注入点归一。
 */
import type { ClientRecord } from './http.ts'

export function fmtBytes(bytes: unknown): string {
  const value = Number(bytes)
  if (Number.isFinite(value) !== true || value <= 0) return '0 B'
  if (value < 1024) return value + ' B'
  if (value < 1024 * 1024) return (value / 1024).toFixed(1) + ' KB'
  return (value / (1024 * 1024)).toFixed(1) + ' MB'
}

export function fmtTime(ms: unknown): string {
  const value = Number(ms)
  if (Number.isFinite(value) !== true || value <= 0) return '未知'
  try {
    return new Date(value).toLocaleString()
  } catch {
    return String(value)
  }
}

export function textOf(value: unknown): string {
  return String(value === undefined || value === null ? '' : value).trim()
}

/** 连接器原因文本归一化：兼容字符串与 { code, message } 对象。 */
export function reasonText(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'object') {
    const record = value as ClientRecord
    if (record.message !== undefined && record.message !== null) {
      return reasonText(record.message)
    }
    if (record.code !== undefined && record.code !== null) return textOf(record.code)
    return ''
  }
  return textOf(value)
}

export function copyText(text: unknown): Promise<boolean> {
  const value = String(text === undefined || text === null ? '' : text)
  if (value === '') return Promise.resolve(false)
  try {
    const clipboard = typeof navigator === 'undefined' ? null : navigator.clipboard
    if (
      clipboard !== null &&
      clipboard !== undefined &&
      typeof clipboard.writeText === 'function'
    ) {
      return clipboard.writeText(value).then(() => true)
    }
  } catch {
    return Promise.resolve(false)
  }
  return Promise.resolve(false)
}

export function openExternalUrl(url: unknown): boolean {
  const target = textOf(url)
  if (target === '') return false
  try {
    if (typeof window !== 'undefined' && window !== null && typeof window.open === 'function') {
      window.open(target, '_blank', 'noopener,noreferrer')
      return true
    }
  } catch {
    // ignore
  }
  return false
}

/** 轮询登录的三段式判据：done !== true 是等待，done === true 且有 error/code 才是终态失败。 */
export function pendingLoginError(result: unknown): ClientRecord | null {
  if (result === null || typeof result !== 'object') return null
  const record = result as ClientRecord
  if (record.done !== true) return null
  if (typeof record.error === 'string' && record.error !== '') return record
  if (typeof record.code === 'string' && record.code !== '') return record
  return null
}

/** 前端唯一判定点：与 src/provider/errors.ts 的 AUTH_REQUIRED_CODES 逐字一致。 */
export function isAuthRequiredCode(code: unknown): boolean {
  const value = textOf(code)
  return (
    value === 'BAZAAR_PORTAL_AUTH_REQUIRED' ||
    value === 'BAZAAR_MARKET_AUTH_REQUIRED' ||
    value === 'BAZAAR_AUTH_MISSING'
  )
}

/** 注入点没给就当成返回 fallbackValue 的空实现。 */
export function optional<T = unknown>(
  settings: ClientRecord,
  name: string,
  fallbackValue?: T,
): (...args: unknown[]) => unknown {
  const candidate = settings[name]
  return typeof candidate === 'function'
    ? (candidate as (...args: unknown[]) => unknown)
    : () => fallbackValue
}
