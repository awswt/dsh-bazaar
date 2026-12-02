/**
 * BAZAAR_* 错误码登记表与统一信封封装。
 *
 * 本表是全仓唯一错误码清单，五域、注册表与路由层共用；
 * ErrorCode 联合类型直接由 CODES 派生，禁止在第二处手写。
 */
import type { FailEnvelope, OkEnvelope, PlainObject } from '../types/common.js'

export const CODES = Object.freeze({
  PROVIDER_API_VERSION: 'BAZAAR_PROVIDER_API_VERSION',
  PROVIDER_INVALID_ID: 'BAZAAR_PROVIDER_INVALID_ID',
  PROVIDER_DUPLICATE: 'BAZAAR_PROVIDER_DUPLICATE',
  PROVIDER_IMPL_MISSING: 'BAZAAR_PROVIDER_IMPL_MISSING',
  PROVIDER_REQUIRED: 'BAZAAR_PROVIDER_REQUIRED',
  PROVIDER_UNKNOWN: 'BAZAAR_PROVIDER_UNKNOWN',
  PROVIDER_DISABLED: 'BAZAAR_PROVIDER_DISABLED',
  PROVIDER_ID_MISMATCH: 'BAZAAR_PROVIDER_ID_MISMATCH',
  PROVIDER_THROWN: 'BAZAAR_PROVIDER_THROWN',
  CAPABILITY_UNDECLARED: 'BAZAAR_CAPABILITY_UNDECLARED',
  PARAM_INVALID: 'BAZAAR_PARAM_INVALID',
  EXPERT_NOT_FOUND: 'BAZAAR_EXPERT_NOT_FOUND',
  MARKET_AUTH_REQUIRED: 'BAZAAR_MARKET_AUTH_REQUIRED',
  MARKET_RATE_LIMITED: 'BAZAAR_MARKET_RATE_LIMITED',
  MARKET_UNAVAILABLE: 'BAZAAR_MARKET_UNAVAILABLE',
  PORTAL_AUTH_REQUIRED: 'BAZAAR_PORTAL_AUTH_REQUIRED',
  MEMORY_UNAVAILABLE: 'BAZAAR_MEMORY_UNAVAILABLE',
  SKILL_NAME_CONFLICT: 'BAZAAR_SKILL_NAME_CONFLICT',
  SKILL_SLUG_INVALID: 'BAZAAR_SKILL_SLUG_INVALID',
  SKILL_PACKAGE_TOO_LARGE: 'BAZAAR_SKILL_PACKAGE_TOO_LARGE',
  CONNECTOR_NOT_FOUND: 'BAZAAR_CONNECTOR_NOT_FOUND',
  CONNECTOR_ACTION_UNSUPPORTED: 'BAZAAR_CONNECTOR_ACTION_UNSUPPORTED',
  CONNECTOR_EXTERNAL: 'BAZAAR_CONNECTOR_EXTERNAL',
  CONNECTOR_NOT_INSTALLED: 'BAZAAR_CONNECTOR_NOT_INSTALLED',
  CONNECTOR_HOT_APPLY: 'BAZAAR_CONNECTOR_HOT_APPLY',
  CREDENTIAL_INVALID: 'BAZAAR_CREDENTIAL_INVALID',
  OAUTH_DISCOVERY: 'BAZAAR_OAUTH_DISCOVERY',
  OAUTH_PKCE: 'BAZAAR_OAUTH_PKCE',
  OAUTH_DENIED: 'BAZAAR_OAUTH_DENIED',
  OAUTH_TIMEOUT: 'BAZAAR_OAUTH_TIMEOUT',
  AUTH_MISSING: 'BAZAAR_AUTH_MISSING',
  AUTH_INLINE: 'BAZAAR_AUTH_INLINE',
  AUTH_MODE: 'BAZAAR_AUTH_MODE',
  AUTH_HEADER_MISSING: 'BAZAAR_AUTH_HEADER_MISSING',
  CREDENTIALS_MISSING: 'BAZAAR_CREDENTIALS_MISSING',
  LOGIN_EXPIRED: 'BAZAAR_LOGIN_EXPIRED',
  HOST_DENIED: 'BAZAAR_HOST_DENIED',
  URL_INVALID: 'BAZAAR_URL_INVALID',
  URL_INSECURE: 'BAZAAR_URL_INSECURE',
  URL_USERINFO: 'BAZAAR_URL_USERINFO',
} as const)

export type ErrorCode = (typeof CODES)[keyof typeof CODES]

export interface UnknownProviderOptions {
  subject?: string
  list?: boolean
  hint?: boolean
  details?: PlainObject
}

export interface EnvelopeContext {
  providerId?: string
  domain?: string
  method?: string
}

export class BazaarError extends Error {
  readonly code: string
  readonly details?: PlainObject

  constructor(code: string, message?: unknown, details?: PlainObject) {
    super(message === undefined || message === null ? String(code) : String(message))
    this.name = 'BazaarError'
    this.code = code
    if (details !== undefined && details !== null) this.details = details
  }
}

/** 失败信封：{ ok:false, code, message }，details 平铺在同一层。 */
export function fail(code: string, message?: unknown, details?: PlainObject): FailEnvelope {
  const envelope: FailEnvelope = {
    ok: false,
    code,
    message: message === undefined || message === null ? String(code) : String(message),
  }
  if (details !== undefined && details !== null) {
    for (const [key, value] of Object.entries(details)) envelope[key] = value
  }
  return envelope
}

/** 成功信封：把领域返回体平铺到 { ok:true } 之下，不另立 DTO。 */
export function ok(): { ok: true }
export function ok<T>(payload: T[]): { ok: true; items: T[] }
export function ok<T extends object>(payload: T): OkEnvelope<T>
export function ok(payload: unknown): OkEnvelope
export function ok(payload?: unknown): OkEnvelope {
  if (payload === undefined || payload === null) return { ok: true }
  if (typeof payload !== 'object') return { ok: true, result: payload }
  if (Array.isArray(payload)) return { ok: true, items: payload }
  return { ok: true, ...(payload as PlainObject) }
}

/** 未注册 provider 的失败信封唯一构造点。 */
export function unknownProviderFailure(
  providerId: unknown,
  registered?: readonly string[],
  options?: UnknownProviderOptions,
): FailEnvelope {
  const opts = options === undefined || options === null ? {} : options
  const subject =
    typeof opts.subject === 'string' ? opts.subject : 'provider ' + JSON.stringify(providerId)
  const list = Array.isArray(registered) ? registered.slice() : undefined
  const listed = list !== undefined && opts.list !== false
  let message = subject + ' 未注册'
  if (listed) {
    message += '（当前已注册：' + (list.length === 0 ? '无' : list.join(', '))
    if (opts.hint === true) message += '，可用 providers 动作重新列举'
    message += '）'
  }
  const details: PlainObject = { providerId }
  if (list !== undefined) details.registered = list
  if (opts.details !== undefined && opts.details !== null) Object.assign(details, opts.details)
  return fail(CODES.PROVIDER_UNKNOWN, message, details)
}

/** 把抛出来的异常折算成契约要求的失败信封。 */
export function toEnvelope(error: unknown, context?: EnvelopeContext): FailEnvelope {
  const errObj =
    typeof error === 'object' && error !== null ? (error as Record<string, unknown>) : undefined
  const hasCode = typeof errObj?.code === 'string' && errObj.code.length > 0
  const code = hasCode ? (errObj.code as string) : CODES.PROVIDER_THROWN
  const message = String(errObj?.message ?? error ?? 'provider call failed')
  const details: PlainObject = {}
  if (context !== undefined && context !== null) {
    if (context.providerId !== undefined) details.providerId = context.providerId
    if (context.domain !== undefined) details.domain = context.domain
    if (context.method !== undefined) details.method = context.method
  }
  if (
    typeof errObj?.details === 'object' &&
    errObj.details !== null &&
    !Array.isArray(errObj.details)
  ) {
    Object.assign(details, errObj.details)
  }
  return Object.keys(details).length === 0 ? fail(code, message) : fail(code, message, details)
}

const AUTH_REQUIRED_CODES: readonly string[] = Object.freeze([
  CODES.PORTAL_AUTH_REQUIRED,
  CODES.MARKET_AUTH_REQUIRED,
  CODES.AUTH_MISSING,
])

/** 唯一判定点：该错误码是否属于「需要人再来授权一次」。 */
export function isAuthRequiredCode(code: unknown): boolean {
  if (typeof code !== 'string' || code === '') return false
  return AUTH_REQUIRED_CODES.includes(code)
}

/** 是不是失败信封（只认 ok===false 且有码有文案的对象）。 */
export function isFailure(value: unknown): value is FailEnvelope {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return (
    record.ok === false && typeof record.code === 'string' && typeof record.message === 'string'
  )
}
