/**
 * src/core/webui-shared.ts — `/dsh-bazaar/*` 路由的纯格式化与视图助手。
 *
 * 只放不依赖 ctx 与路由闭包的映射与投影：失败信封 -> HTTP 状态码、
 * 账号视图投影、目录分类缓存、分页参数归一、本地专家包合并。
 */
import type { PlainObject } from '../types/common.js'
import type { ErrorCode } from '../provider/errors.js'
import { redactAccountView } from './account-view.js'
import { type HttpResponse, send } from './http.js'

export const CATEGORY_TTL_MS = 10 * 60 * 1000

/**
 * 域方法的失败信封 -> HTTP 状态码。
 * 键集通过 `Record<ErrorCode, number>` 在编译期与 `CODES` 强制一一对齐，漏登即编译失败。
 */
export const FAILURE_STATUS: Record<ErrorCode, number> = {
  BAZAAR_PARAM_INVALID: 400,
  BAZAAR_PROVIDER_REQUIRED: 400,
  BAZAAR_PROVIDER_INVALID_ID: 400,
  BAZAAR_PROVIDER_UNKNOWN: 404,
  BAZAAR_PROVIDER_DISABLED: 409,
  BAZAAR_PROVIDER_ID_MISMATCH: 400,
  BAZAAR_CAPABILITY_UNDECLARED: 400,
  BAZAAR_EXPERT_NOT_FOUND: 404,
  BAZAAR_SKILL_NAME_CONFLICT: 409,
  BAZAAR_SKILL_SLUG_INVALID: 400,
  BAZAAR_SKILL_PACKAGE_TOO_LARGE: 413,
  BAZAAR_CONNECTOR_NOT_FOUND: 404,
  BAZAAR_CONNECTOR_ACTION_UNSUPPORTED: 400,
  BAZAAR_MEMORY_UNAVAILABLE: 503,
  BAZAAR_MARKET_UNAVAILABLE: 503,
  BAZAAR_MARKET_RATE_LIMITED: 429,
  BAZAAR_MARKET_AUTH_REQUIRED: 401,
  BAZAAR_PORTAL_AUTH_REQUIRED: 401,
  BAZAAR_AUTH_MISSING: 401,
  BAZAAR_AUTH_INLINE: 400,
  BAZAAR_AUTH_MODE: 400,
  BAZAAR_AUTH_HEADER_MISSING: 400,
  BAZAAR_CREDENTIALS_MISSING: 401,
  BAZAAR_LOGIN_EXPIRED: 401,
  BAZAAR_HOST_DENIED: 403,
  BAZAAR_URL_INVALID: 400,
  BAZAAR_URL_INSECURE: 400,
  BAZAAR_URL_USERINFO: 400,
  BAZAAR_PROVIDER_API_VERSION: 500,
  BAZAAR_PROVIDER_THROWN: 500,
  BAZAAR_PROVIDER_IMPL_MISSING: 503,
  BAZAAR_PROVIDER_DUPLICATE: 409,
  BAZAAR_CONNECTOR_EXTERNAL: 409,
  BAZAAR_CONNECTOR_NOT_INSTALLED: 409,
  BAZAAR_CONNECTOR_HOT_APPLY: 409,
  BAZAAR_CREDENTIAL_INVALID: 400,
  BAZAAR_OAUTH_DISCOVERY: 503,
  BAZAAR_OAUTH_PKCE: 400,
  BAZAAR_OAUTH_DENIED: 401,
  BAZAAR_OAUTH_TIMEOUT: 401,
}

/** 码 -> HTTP 状态码；表外码退回 500。 */
export function failureStatus(code: unknown): number {
  if (typeof code !== 'string') return 500
  return (FAILURE_STATUS as Record<string, number | undefined>)[code] ?? 500
}

export function sendFailure(response: HttpResponse, failure: PlainObject): void {
  const body: PlainObject = { ...failure, ok: false }
  delete body.impl
  send(response, failureStatus(failure.code), body)
}

export function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

export interface RedactedAccountFlatView {
  own: unknown[]
  all: unknown[]
  pending: unknown[]
  summary: unknown
}

/** 从 listAccounts() 分组信封或裸账号视图中提取扁平脱敏账号视图。 */
export function accountViewOf(outcome: PlainObject): RedactedAccountFlatView {
  const usable = (item: unknown): item is PlainObject => item !== null && typeof item === 'object'
  const groups = Array.isArray(outcome.groups) ? outcome.groups : []
  const source: PlainObject =
    groups.length > 0
      ? (groups.find((item): item is PlainObject => usable(item) && item.status === 'ok') ??
        groups.find(usable) ??
        {})
      : usable(outcome)
        ? outcome
        : {}
  const own = Array.isArray(source.own) ? source.own : []
  const all = Array.isArray(source.all)
    ? source.all
    : Array.isArray(source.items)
      ? source.items
      : []
  const pending = Array.isArray(source.pending) ? source.pending : []
  const summary = source.summary === undefined || source.summary === null ? null : source.summary
  return redactAccountView({ own, all, pending, summary }) as RedactedAccountFlatView
}

export interface AccountSnapshotViews {
  listAccounts: (params: { providers: string[] }) => Promise<PlainObject | null | undefined>
}

/** 动作之后的账号快照；取不到就是 null。 */
export async function accountSnapshotOf(
  views: AccountSnapshotViews,
  providerId: string,
): Promise<RedactedAccountFlatView | null> {
  const outcome = await views.listAccounts({ providers: [providerId] })
  if (outcome === undefined || outcome === null || outcome.ok === false) return null
  return accountViewOf(outcome)
}

export function list(value: unknown): string[] | undefined {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : undefined
}

export interface CategorySource {
  categories?: () => Promise<unknown[]> | unknown[]
}

export function createCategoryCache(
  source: CategorySource | null | undefined,
): () => Promise<unknown[]> {
  let cache: { at: number; value: unknown[] } | undefined
  return async () => {
    if (cache !== undefined && Date.now() - cache.at < CATEGORY_TTL_MS) return cache.value
    let value: unknown[]
    try {
      value = typeof source?.categories === 'function' ? await source.categories() : []
    } catch {
      value = []
    }
    cache = { at: Date.now(), value }
    return value
  }
}

/** 分页参数透传给分组返回层：空值折成 undefined，非法字符串原样保留。 */
export function intParam(url: URL, name: string): number | string | undefined {
  const raw = url.searchParams.get(name)
  if (raw === null || raw.trim() === '') return undefined
  const value = Number(raw)
  return Number.isInteger(value) ? value : raw
}

export interface LocalExpertItem extends PlainObject {
  id: string
  plugin?: string
  agentName?: string
  displayName?: string
  profession?: string
  description?: string
  categoryId?: string
}

export interface ExpertGroupLike extends PlainObject {
  providerId: string
  status: string
  items: PlainObject[]
  total: number
  matchedTotal?: number
  hasMore?: boolean
}

export function matchesLocal(
  item: LocalExpertItem,
  query: string,
  categoryId: string | undefined,
): boolean {
  if (categoryId !== undefined && item.categoryId !== categoryId) return false
  if (query === '') return true
  return [item.id, item.plugin, item.agentName, item.displayName, item.profession, item.description]
    .filter((value): value is string => typeof value === 'string' && value !== '')
    .join(' ')
    .toLowerCase()
    .includes(query)
}

/** 本地已装的专家包并进所属内置库的分区。 */
export function withLocalExperts<G extends ExpertGroupLike>(
  groups: G[],
  localItems: LocalExpertItem[],
  builtinProviderId: string | undefined,
  query: string,
  categoryId: string | undefined,
): G[] {
  if (builtinProviderId === undefined) return groups
  const target = groups.find((group) => group.providerId === builtinProviderId)
  if (target === undefined || target.status !== 'ok') return groups
  const remote = groups.flatMap((group) => group.items)
  const localOnly = localItems
    .filter((item) => !remote.some((row) => row.plugin === item.plugin || row.id === item.id))
    .filter((item) => matchesLocal(item, query.toLowerCase(), categoryId))
    .map((item) => ({
      ...item,
      providerId: builtinProviderId,
      qualifiedName: item.displayName ?? item.id,
      source: 'local',
      installed: true,
      marketExpertId: null,
      avatar: null,
    }))
  if (localOnly.length === 0) return groups
  return groups.map((group) =>
    group === target
      ? {
          ...group,
          items: [...localOnly, ...group.items],
          total: group.total + localOnly.length,
        }
      : group,
  )
}
