import { AuthError, assertAllowedUrl, type ResolvedAuth } from '../../core/auth.js'
import type { TokenResponse } from '../../core/oauth-flow.js'
import { joinUrl } from '../../core/util.js'
import type { PlainObject, UrlConfig } from '../../types/common.js'
import { requestWithRetry, throwForStatus } from './retry.js'

const DEFAULT_BASE = 'https://www.workbuddy.cn'
const DEFAULT_PREFIX = '/portal'

export interface PortalFetchResponse {
  ok: boolean
  status: number
  headers: { get: (name: string) => string | null }
  json: () => Promise<unknown>
}

export type PortalFetchLike = (
  input: string | URL,
  init?: RequestInit,
) => Promise<PortalFetchResponse>

export interface PortalAuthProviderOptions {
  excludeAccountIds?: string[]
}

export type PortalAuthProvider = (
  options?: PortalAuthProviderOptions,
) => Promise<ResolvedAuth | null | undefined> | ResolvedAuth | null | undefined

export interface PortalMarketOptions {
  baseUrl?: string
  prefix?: string
  timeoutMs?: number
  retries?: number
  baseDelayMs?: number
  maxDelayMs?: number
  allowHosts?: readonly string[]
  allowInsecureLoopback?: boolean
  authProvider?: PortalAuthProvider
  fetchImpl?: PortalFetchLike
}

export interface PortalExpertCategory {
  id: string
  name: string
}

export interface PortalExpert {
  id: string
  marketExpertId: string
  plugin: string
  agentName: string
  expertType: string
  displayName: string
  profession: string
  description: string
  version: string | null
  avatar: string | null
  categoryId: string | null
  categories: PortalExpertCategory[]
  tags: string[]
  useCount: number
  developer: string | null
  bundleUrl: string | null
  source: 'portal'
}

export interface PortalListExpertsOptions {
  query?: unknown
  page?: unknown
  pageSize?: unknown
  limit?: unknown
  sortBy?: string
  sortOrder?: string
  categories?: Array<string | number>
  categoryId?: unknown
  expertType?: string
  needPayAssets?: boolean
}

export interface PortalExpertListResult {
  total: number
  matched: number
  page: number
  pageSize: number
  hasMore: boolean
  source: 'portal'
  stale: boolean
  fetchedAt: string
  items: PortalExpert[]
  warning?: string
}

export interface PortalCategory {
  id: string
  name: string
  count: number
}

export interface PortalSkill {
  id: string
  slug: string | null
  name: string
  displayName: string | null
  description: string
  icon: string | null
  version: string | null
  lifecycle: string | null
  source: 'portal'
}

export interface PortalListSkillsOptions {
  query?: unknown
  page?: unknown
  pageSize?: unknown
  limit?: unknown
}

export interface PortalSkillListResult {
  total: number
  page: number
  pageSize: number
  hasMore: boolean
  source: 'portal'
  items: PortalSkill[]
}

export interface PortalBuddyConnector {
  id: string
  name: string
  vendor: string | null
  category: string | null
  tags: string[]
  summary: string
  icon: string | null
  authType: string | null
  authMode: string | null
  version: string | null
  homepage: string | null
  tools: number
  connected: boolean
  pluginDir: string | null
  pluginSha256: string | null
  pluginSize: number
  serverConnectorName: string | null
  platform: string | null
  lifecycleStatus: string | null
  minWorkbuddyVersion: string | null
  examplesZh: string[]
  examplesEn: string[]
  source: 'workbuddy'
}

export interface PortalListConnectorsOptions {
  platform?: string
  pageSize?: unknown
  limit?: unknown
  query?: unknown
  cursor?: unknown
  start?: unknown
  page?: unknown
}

export interface PortalConnectorListResult {
  total: number
  pageSize: number
  start: number
  nextCursor: number | null
  hasMore: boolean
  source: 'workbuddy'
  items: PortalBuddyConnector[]
}

export interface PortalListAllConnectorsOptions extends PortalListConnectorsOptions {
  maxPages?: unknown
}

export interface PortalConnectorAllResult {
  total: number
  pages: number
  items: PortalBuddyConnector[]
  source: 'workbuddy'
}

export interface PortalDownloadInfo {
  url: string
  kind: 'zip' | 'tar'
  filename: string | null
  expiresAt: number
}

export interface PortalServerSideAuthStartResult {
  authorizeUrl: string
  requestId: string | null
}

export interface PortalServerSideAuthStatusResult {
  status: string
  connected: boolean
}

export interface PortalRequestInit {
  method?: string
  body?: string
}

export interface PortalRequestExtra {
  noPrefix?: boolean
  excludeAccountIds?: string[]
}

export interface PortalApiPayload {
  code?: unknown
  msg?: unknown
  requestId?: unknown
  data?: PlainObject
  [key: string]: unknown
}

function asRecord(value: unknown): PlainObject | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  return value as PlainObject
}

function pick(zh: unknown, en: unknown): string {
  const zhText = typeof zh === 'string' ? zh.trim() : ''
  if (zhText !== '') return zhText
  return typeof en === 'string' ? en.trim() : ''
}

function pickFirst(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return null
}

function localizedList(zh: unknown, en: unknown): string[] {
  return [zh, en].filter(
    (value): value is string => typeof value === 'string' && value.trim() !== '',
  )
}

function normalizePortalSkill(rawItem: unknown): PortalSkill {
  const item = asRecord(rawItem)
  // 市场记录里 `name` 是技能 slug（`delivery-no-pseudoblock`），中文标题在
  // `display_name_zh`。两者都要保留：slug 决定安装目录名，标题给人看。
  const slug = typeof item?.name === 'string' && item.name.trim() !== '' ? item.name.trim() : null
  const displayName = pick(item?.display_name_zh, item?.display_name_en)
  return {
    id: String(item?.skill_id ?? item?.id ?? ''),
    slug,
    name: displayName || slug || '',
    displayName: displayName || null,
    description: pick(item?.description_zh, item?.description_en) || '',
    icon: typeof item?.icon === 'string' ? item.icon : null,
    version: typeof item?.version === 'string' ? item.version : null,
    lifecycle: typeof item?.lifecycle_status === 'string' ? item.lifecycle_status : null,
    source: 'portal',
  }
}

/**
 * `auth_type` 归一。
 *
 * 上游实测四种取值（1200 条样本）：`oauth` 3 条、`token` 385 条、`server-side`
 * 557 条、空串 255 条。这里刻意**不**把 `server-side` 猜成 `none`——它到底靠
 * 什么鉴权没验证过（`docs/connector-market.md` §8.4），维持独立取值，让上层按
 * 「未知」处理而不是按「免鉴权」放行。
 */
const AUTH_MODES: Readonly<Record<string, string>> = Object.freeze({
  oauth: 'oauth2-pkce',
  token: 'token',
  'server-side': 'server-side',
})

function normalizeBuddyConnector(rawItem: unknown): PortalBuddyConnector {
  const item = asRecord(rawItem)
  const publisher = asRecord(item?.publisher)
  const pluginDir = pickFirst(item?.name, item?.connector_id)
  const rawAuth = typeof item?.auth_type === 'string' ? item.auth_type.trim() : ''
  const mappedAuth = Object.hasOwn(AUTH_MODES, rawAuth) ? AUTH_MODES[rawAuth] : undefined
  return {
    id: String(item?.connector_id ?? item?.name ?? ''),
    name:
      pick(item?.display_name_zh, item?.display_name_en) ||
      String(item?.name ?? item?.connector_id ?? ''),
    vendor: pickFirst(publisher?.nickname, item?.publisher_name, item?.vendor),
    category: pickFirst(item?.category, item?.category_name),
    tags: Array.isArray(item?.tags) ? item.tags.map(String) : [],
    summary: pickFirst(item?.description_zh, item?.description_en, item?.description) ?? '',
    icon: typeof item?.icon === 'string' ? item.icon : null,
    authType: rawAuth === '' ? null : rawAuth,
    // 归一后的取值；未识别的 auth_type 原样透传，绝不默认成「不用鉴权」。
    authMode: rawAuth === '' ? null : (mappedAuth ?? rawAuth),
    version: typeof item?.version === 'string' ? item.version : null,
    homepage: typeof item?.homepage === 'string' ? item.homepage : null,
    tools: Number(item?.tool_count ?? 0) || 0,
    connected: item?.connected === true || item?.is_connected === true,
    // 以下字段 1.1.0 新增：pluginDir 指向包内 `connectors/<dir>/`，
    // 是去插件包里取真实 mcp.json 的唯一键；pluginSha256/pluginSize
    // 用于判断包内条目有没有换过（缓存失效的最便宜判据）。
    pluginDir,
    pluginSha256: pickFirst(item?.plugin_sha256),
    pluginSize: Number(item?.plugin_size ?? 0) || 0,
    serverConnectorName: pickFirst(item?.server_connector_name),
    platform: pickFirst(item?.platform),
    lifecycleStatus: pickFirst(item?.lifecycle_status),
    minWorkbuddyVersion: pickFirst(item?.min_workbuddy_version),
    examplesZh: Array.isArray(item?.examples_zh) ? item.examples_zh.map(String) : [],
    examplesEn: Array.isArray(item?.examples_en) ? item.examples_en.map(String) : [],
    source: 'workbuddy',
  }
}

/**
 * Map one `operation-platform` market record to the shape used by this plugin.
 *
 * The live market calls the plugin slug `plugin_name`; the COS manifest calls
 * it `plugin`. Both end up as `plugin` so the session layer does not care
 * which source produced the record.
 */
export function normalizePortalExpert(rawItem: unknown): PortalExpert {
  const item = asRecord(rawItem)
  const developer = asRecord(item?.developer)
  const id = String(item?.expert_id ?? item?.id ?? '').trim()
  const plugin = String(item?.plugin_name ?? item?.agent_name ?? id).trim()
  const categories = Array.isArray(item?.categories_detail)
    ? item.categories_detail.map((rawCategory) => {
        const category = asRecord(rawCategory)
        return {
          id: String(category?.id ?? ''),
          name: pick(category?.name_zh, category?.name_en),
        }
      })
    : []
  return {
    id,
    marketExpertId: id,
    plugin,
    agentName: String(item?.agent_name ?? plugin),
    expertType: String(item?.expert_type ?? 'agent'),
    displayName: pick(item?.display_name_zh, item?.display_name_en),
    profession: pick(item?.profession_zh, item?.profession_en),
    description: pick(item?.description_zh, item?.description_en),
    version:
      typeof item?.plugin_version === 'string'
        ? item.plugin_version
        : typeof item?.version === 'string'
          ? item.version
          : null,
    avatar: typeof item?.icon === 'string' ? item.icon : null,
    categoryId:
      Array.isArray(item?.categories) && item.categories.length > 0
        ? String(item.categories[0])
        : null,
    categories,
    tags: localizedList(item?.tags_zh, item?.tags_en),
    useCount: Number(item?.use_count ?? 0),
    developer: typeof developer?.display_nickname === 'string' ? developer.display_nickname : null,
    bundleUrl: typeof item?.download_url === 'string' ? item.download_url : null,
    source: 'portal',
  }
}

/**
 * Client for the live WorkBuddy expert marketplace.
 *
 * The public COS manifest is a periodically published snapshot (429 experts at
 * the time of writing). The app itself reads the live market from
 * `POST /portal/operation-platform/market/expert/list`, which requires a
 * signed-in WorkBuddy account. This client talks to that endpoint with the
 * token from this plugin's own account store (falling back to a
 * `dsh-connect-workbuddy` vault when one exists), resolved by `auth.ts`.
 */
export class PortalMarket {
  baseUrl: string
  prefix: string
  timeoutMs: number
  retries: number
  baseDelayMs: number
  maxDelayMs: number
  allowHosts: string[]
  allowInsecureLoopback: boolean
  authProvider: PortalAuthProvider
  fetchImpl: PortalFetchLike
  sizeCache: { value: number; at: number } | undefined

  constructor(options: PortalMarketOptions = {}) {
    this.baseUrl = String(options.baseUrl ?? DEFAULT_BASE).replace(/\/+$/, '')
    this.prefix = String(options.prefix ?? DEFAULT_PREFIX).replace(/\/+$/, '')
    this.timeoutMs = options.timeoutMs ?? 20000
    this.retries = options.retries ?? 1
    this.baseDelayMs = options.baseDelayMs ?? 400
    this.maxDelayMs = options.maxDelayMs ?? 4000
    this.allowHosts = (options.allowHosts ?? []).map((host) => String(host).toLowerCase())
    this.allowInsecureLoopback = options.allowInsecureLoopback === true
    this.authProvider = options.authProvider ?? (async () => undefined)
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.sizeCache = undefined
  }

  get urlConfig(): UrlConfig {
    return { allowHosts: this.allowHosts, allowInsecureLoopback: this.allowInsecureLoopback }
  }

  async available(): Promise<boolean> {
    try {
      const auth = await this.authProvider()
      return auth !== undefined && auth !== null
    } catch {
      return false
    }
  }

  async listExperts(options: PortalListExpertsOptions = {}): Promise<PortalExpertListResult> {
    const pageSize = Math.max(1, Math.min(Number(options.pageSize ?? options.limit ?? 50), 100))
    const page = Math.max(1, Number(options.page ?? 1))
    const payload: PlainObject = {
      page,
      page_size: pageSize,
      sort_by: options.sortBy ?? 'reco_rank',
      sort_order: options.sortOrder ?? 'desc',
    }
    const query = String(options.query ?? '').trim()
    if (query !== '') payload.keyword = query
    if (Array.isArray(options.categories) && options.categories.length > 0) {
      payload.categories = options.categories
    } else if (
      options.categoryId !== undefined &&
      options.categoryId !== null &&
      String(options.categoryId).trim() !== ''
    ) {
      const rawCat = String(options.categoryId).trim()
      payload.categories = [/^\d+$/.test(rawCat) ? Number(rawCat) : rawCat]
    }
    if (typeof options.expertType === 'string' && options.expertType !== '') {
      payload.expert_type = options.expertType
    }
    if (options.needPayAssets === true) payload.need_pay_assets = true

    const response = await this.post('/operation-platform/market/expert/list', payload)
    const data = asRecord(response.data) ?? {}
    const experts = Array.isArray(data.experts)
      ? data.experts
      : Array.isArray(data.items)
        ? data.items
        : []
    const total = Number(data.total_count ?? data.total ?? experts.length)
    return {
      total,
      matched: experts.length,
      page,
      pageSize,
      hasMore: page * pageSize < total,
      source: 'portal',
      stale: false,
      fetchedAt: new Date().toISOString(),
      items: experts.map(normalizePortalExpert),
    }
  }

  /**
   * Total number of published experts, independent of any keyword filter.
   *
   * `total_count` in the list response counts the current filter, so an
   * unfiltered one-row query is the only reliable way to read the market size.
   */
  async marketSize(options: { ttlMs?: number } = {}): Promise<number> {
    const ttl = options.ttlMs ?? 10 * 60 * 1000
    if (this.sizeCache !== undefined && Date.now() - this.sizeCache.at < ttl) {
      return this.sizeCache.value
    }
    const response = await this.post('/operation-platform/market/expert/list', {
      page: 1,
      page_size: 1,
      sort_by: 'reco_rank',
      sort_order: 'desc',
    })
    const value = Number(asRecord(response.data)?.total_count ?? 0)
    this.sizeCache = { value, at: Date.now() }
    return value
  }

  async categories(): Promise<PortalCategory[]> {
    const response = await this.get('/operation-platform/market/expert-categories')
    const data = asRecord(response.data)
    const items = Array.isArray(data?.items) ? data.items : []
    return items
      .slice()
      .sort((a, b) => Number(asRecord(a)?.sort_order ?? 0) - Number(asRecord(b)?.sort_order ?? 0))
      .map((rawItem) => {
        const item = asRecord(rawItem)
        return {
          id: String(item?.id ?? ''),
          name: pick(item?.name_zh, item?.name_en),
          count: Number(item?.expert_count ?? 0),
        }
      })
  }

  /**
   * WorkBuddy 技能市场（/portal/operation-platform/market/skill/list）。
   * 与专家市场同一个鉴权来源：WorkBuddy 连接器账号池的 Bearer。
   */
  async listSkills(options: PortalListSkillsOptions = {}): Promise<PortalSkillListResult> {
    const pageSize = Math.max(1, Math.min(Number(options.pageSize ?? options.limit ?? 24), 50))
    const page = Math.max(1, Number(options.page ?? 1))
    const payload: PlainObject = { page, page_size: pageSize }
    const query = String(options.query ?? '').trim()
    if (query !== '') payload.keyword = query
    const response = await this.post('/operation-platform/market/skill/list', payload)
    const data = asRecord(response.data) ?? {}
    const skills = Array.isArray(data.skills)
      ? data.skills
      : Array.isArray(data.items)
        ? data.items
        : []
    const total = Number(data.total_count ?? data.total ?? skills.length)
    return {
      total,
      page,
      pageSize,
      hasMore: page * pageSize < total,
      source: 'portal',
      items: skills.map(normalizePortalSkill),
    }
  }

  /**
   * WorkBuddy 连接器市场（/api/v2/open-platform/buddy/connector/{list,search}）。
   * 与技能市场同一 Bearer；无 keyword 用 list，有关键字用 search。
   *
   * 翻页只认 `start` 游标：实测传 `page` 无效（永远回第一页），`page_size`
   * 硬上限 20（传 200 也只回 20）。`page` 参数保留只为兼容既有调用方，
   * 真正的分页信号是入参 `cursor` / 出参 `nextCursor`。
   */
  async listBuddyConnectors(
    options: PortalListConnectorsOptions = {},
  ): Promise<PortalConnectorListResult> {
    const platform =
      typeof options.platform === 'string' && options.platform !== '' ? options.platform : 'desktop'
    const pageSize = Math.max(1, Math.min(Number(options.pageSize ?? options.limit ?? 20), 20))
    const keyword = String(options.query ?? '').trim()
    const route =
      keyword !== ''
        ? '/api/v2/open-platform/buddy/connector/search'
        : '/api/v2/open-platform/buddy/connector/list'
    const cursor = Number(options.cursor ?? options.start ?? 0)
    const start = Number.isFinite(cursor) && cursor > 0 ? Math.floor(cursor) : 0
    const payload: PlainObject = { platform, page_size: pageSize }
    if (start > 0) payload.start = start
    if (keyword !== '') payload.keyword = keyword
    const response = await this.postPath(route, payload)
    const data = asRecord(response.data) ?? {}
    const connectors = Array.isArray(data.list)
      ? data.list
      : Array.isArray(data.connectors)
        ? data.connectors
        : []
    const nextCursor = Number(data.next_start ?? NaN)
    return {
      total: Number(data.total_count ?? data.total ?? connectors.length),
      pageSize,
      start,
      // nextCursor 是唯一可信的续页信号：has_more 为真但 next_start 缺失时，
      // 用「本页条数」推进，避免上层把 null 当成「没有下一页」。
      nextCursor: Number.isFinite(nextCursor)
        ? nextCursor
        : data.has_more === true
          ? start + connectors.length
          : null,
      hasMore: data.has_more === true || Number.isFinite(nextCursor),
      source: 'workbuddy',
      items: connectors.map(normalizeBuddyConnector),
    }
  }

  /**
   * 拉全量目录（带游标翻页与去重）。
   *
   * `maxPages` 是硬闸门：上游目录 1200 条 = 60 页，没有上限的 while 就是一个
   * 可能永远转下去的循环。到这里仍然只做「读」，不做授权、不写盘。
   */
  async listAllBuddyConnectors(
    options: PortalListAllConnectorsOptions = {},
  ): Promise<PortalConnectorAllResult> {
    const maxPages = Math.max(1, Math.min(Number(options.maxPages ?? 80), 500))
    const seen = new Set<string>()
    const items: PortalBuddyConnector[] = []
    let cursor = Number(options.cursor ?? 0) || 0
    let pages = 0
    let total = 0
    for (;;) {
      pages += 1
      const page = await this.listBuddyConnectors({ ...options, cursor })
      total = Math.max(total, page.total)
      for (const item of page.items) {
        const key = String(item.id ?? item.pluginDir ?? '')
        if (key === '' || seen.has(key)) continue
        seen.add(key)
        items.push(item)
      }
      if (page.nextCursor === null || page.nextCursor === undefined) break
      if (page.nextCursor <= cursor) break
      if (pages >= maxPages) break
      cursor = page.nextCursor
    }
    return { total: Math.max(total, items.length), pages, items, source: 'workbuddy' }
  }

  async getExpert(idOrSlug: unknown): Promise<PortalExpert> {
    const needle = String(idOrSlug ?? '').trim()
    if (needle === '') throw new Error('expert id is required')

    if (needle.startsWith('ex_')) {
      const expert = await this.getById(needle)
      if (expert !== undefined) return expert
    }

    const search = await this.listExperts({ query: needle, pageSize: 20 })
    const exact = search.items.find((item) => {
      return [item.id, item.plugin, item.agentName]
        .filter(Boolean)
        .some((value) => String(value).toLowerCase() === needle.toLowerCase())
    })
    if (exact !== undefined) return exact
    throw new Error(`expert not found: ${String(idOrSlug)}`)
  }

  async getById(expertId: string): Promise<PortalExpert | undefined> {
    const response = await this.post('/operation-platform/market/expert/get-by-ids', {
      expert_ids: [expertId],
      include_invisible: true,
    })
    const data = asRecord(response.data)
    const items = Array.isArray(data?.experts)
      ? data.experts
      : Array.isArray(data?.items)
        ? data.items
        : []
    const found =
      items.find((rawItem) => {
        const item = asRecord(rawItem)
        return String(item?.expert_id ?? item?.id ?? '') === expertId
      }) ?? items[0]
    return found === undefined ? undefined : normalizePortalExpert(found)
  }

  async downloadInfo(expertId: string): Promise<PortalDownloadInfo> {
    const response = await this.post('/operation-platform/market/expert/download-url', {
      expert_id: expertId,
    })
    const data = asRecord(response.data)
    const url = data?.download_url
    if (typeof url !== 'string' || url.trim() === '') {
      throw new Error(`market returned no download URL for ${expertId}`)
    }
    return {
      url: url.trim(),
      kind: /\.zip(?:$|\?)/i.test(url) ? 'zip' : 'tar',
      filename: typeof data?.filename === 'string' ? data.filename : null,
      expiresAt: Number(data?.expires_at ?? 0),
    }
  }

  async post(route: string, payload: unknown): Promise<PortalApiPayload> {
    return this.request(route, { method: 'POST', body: JSON.stringify(payload) })
  }

  /** POST a base-relative route (bypasses the /portal prefix), for open-platform endpoints. */
  async postPath(route: string, payload: unknown): Promise<PortalApiPayload> {
    return this.request(
      route,
      { method: 'POST', body: JSON.stringify(payload) },
      { noPrefix: true },
    )
  }

  /** GET a base-relative route (bypasses the /portal prefix). */
  async getPath(route: string): Promise<PortalApiPayload> {
    return this.request(route, { method: 'GET' }, { noPrefix: true })
  }

  /**
   * 发起 WorkBuddy 官方服务端代管连接器授权（`/v2/as/connector/oauth/<name>/start`）。
   * 用于 `server-side` 类未公开第三方 DCR 的连接器（如 ima-mcp、通达信等）。
   */
  async startServerSideConnectorAuth(oauthName: unknown): Promise<PortalServerSideAuthStartResult> {
    const name = encodeURIComponent(String(oauthName ?? '').trim())
    if (name === '') throw new Error('oauthName is required')
    const response = await this.postPath(`/v2/as/connector/oauth/${name}/start`, {})
    const data = asRecord(response?.data) ?? {}
    const authorizeUrl = pickFirst(data.authorize_url, data.authorizeUrl)
    if (authorizeUrl === null) {
      throw new Error('WorkBuddy 服务端未返回连接器授权地址')
    }
    return {
      authorizeUrl,
      requestId: pickFirst(data.request_id, data.requestId, response.requestId),
    }
  }

  /** 查询 WorkBuddy 官方服务端代管连接器的授权状态。 */
  async serverSideConnectorStatus(oauthName: unknown): Promise<PortalServerSideAuthStatusResult> {
    const name = encodeURIComponent(String(oauthName ?? '').trim())
    if (name === '') throw new Error('oauthName is required')
    const response = await this.getPath(`/v2/as/connector/oauth/${name}/status`)
    const status = String(asRecord(response?.data)?.status ?? 'not_connected')
    return { status, connected: status === 'connected' }
  }

  /** 拉取已完成授权的 WorkBuddy 服务端代管连接器访问令牌。 */
  async fetchServerSideConnectorToken(oauthName: unknown): Promise<TokenResponse> {
    const name = encodeURIComponent(String(oauthName ?? '').trim())
    if (name === '') throw new Error('oauthName is required')
    const response = await this.getPath(`/v2/as/connector/oauth/${name}/accesstoken`)
    const data = asRecord(response?.data) ?? {}
    const accessToken = pickFirst(
      data.mcp_token,
      data.mcpToken,
      data.access_token,
      data.accessToken,
    )
    if (accessToken === null) {
      throw new Error('WorkBuddy 服务端未返回可用连接器令牌')
    }
    const rawExp = Number(data.mcp_token_expire_at ?? data.expire_at ?? data.expires_at ?? 0)
    const expiresAt =
      Number.isFinite(rawExp) && rawExp > 0 ? (rawExp > 1e12 ? rawExp : rawExp * 1000) : null
    return {
      accessToken,
      refreshToken: null,
      tokenType: 'Bearer',
      scope: null,
      expiresAt,
    }
  }

  /** 撤销 WorkBuddy 官方服务端代管连接器授权（best effort）。 */
  async revokeServerSideConnectorAuth(oauthName: unknown): Promise<{ ok: boolean }> {
    const name = encodeURIComponent(String(oauthName ?? '').trim())
    if (name === '') return { ok: false }
    await this.postPath(`/v2/as/connector/oauth/${name}/revoke`, {})
    return { ok: true }
  }

  async get(route: string): Promise<PortalApiPayload> {
    return this.request(route, { method: 'GET' })
  }

  async request(
    route: string,
    options: PortalRequestInit = {},
    extra: PortalRequestExtra = {},
  ): Promise<PortalApiPayload> {
    const noPrefix = extra.noPrefix === true
    const excludeAccountIds = extra.excludeAccountIds ?? []
    const auth =
      excludeAccountIds.length > 0
        ? await this.authProvider({ excludeAccountIds })
        : await this.authProvider()
    if (auth === undefined || auth === null) {
      throw new AuthError(
        'BAZAAR_PORTAL_AUTH_REQUIRED',
        '尚未完成 WorkBuddy 市场认证，请点击「立即登录认证」完成网页授权',
      )
    }
    const base =
      auth.baseUrl === undefined ? this.baseUrl : String(auth.baseUrl).replace(/\/+$/, '')
    const url = joinUrl(base, noPrefix ? route : `${this.prefix}${route}`)
    assertAllowedUrl(url, this.urlConfig)

    return requestWithRetry({
      retries: this.retries,
      timeoutMs: this.timeoutMs,
      baseDelayMs: this.baseDelayMs,
      maxDelayMs: this.maxDelayMs,
      run: (signal) => this.requestFollowingRedirects(url, auth, options, signal),
      onAuthError: async (error) => {
        // 当前账号被上游 401/403 拒绝时，若账号池还有其他可用账号，最多自动换号重试一次。
        void error
        if (
          excludeAccountIds.length !== 0 ||
          typeof auth.accountId !== 'string' ||
          auth.accountId === ''
        ) {
          return undefined
        }
        const fallbackAuth = await Promise.resolve()
          .then(() =>
            this.authProvider({
              excludeAccountIds: [auth.accountId as string],
            }),
          )
          .catch(() => undefined)
        if (
          fallbackAuth === undefined ||
          fallbackAuth === null ||
          fallbackAuth.accountId === auth.accountId
        ) {
          return undefined
        }
        return {
          value: await this.request(route, options, {
            noPrefix,
            excludeAccountIds: [auth.accountId],
          }),
        }
      },
    })
  }

  async requestFollowingRedirects(
    input: string | URL,
    auth: ResolvedAuth,
    options: PortalRequestInit,
    signal: AbortSignal,
    depth = 0,
  ): Promise<PortalApiPayload> {
    if (depth > 3) throw new Error('too many redirects')
    const url = assertAllowedUrl(input, this.urlConfig)
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...(options.method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
      [auth.header]: auth.value,
    }
    const response = await this.fetchImpl(url, {
      method: options.method ?? 'GET',
      headers,
      body: options.body,
      redirect: 'manual',
      signal,
    })
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location')
      if (location === null || location === '') throw new Error('redirect without location')
      const next = new URL(location, url).toString()
      assertAllowedUrl(next, this.urlConfig)
      return this.requestFollowingRedirects(next, auth, options, signal, depth + 1)
    }
    throwForStatus(response, {
      authMessage: `WorkBuddy 市场认证凭证已失效（HTTP ${response.status}），请重新登录认证`,
    })
    const rawPayload = await response.json().catch(() => undefined)
    const payload = asRecord(rawPayload)
    if (payload === undefined) {
      throw new Error('market returned a non-JSON response')
    }
    if (Number(payload.code ?? 0) !== 0) {
      throw new Error(`market error ${String(payload.code)}: ${String(payload.msg ?? 'unknown')}`)
    }
    return payload as PortalApiPayload
  }
}
