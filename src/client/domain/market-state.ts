/**
 * 屏 B 集市面板的数据层纯函数：分类、域状态机、分页/重载器、远端检索判据与行规整过滤。
 */
import { ROUTES } from '../core/constants.ts'
import { optional, textOf } from '../core/format.ts'
import { getJson, messageOf, queryOf, type ClientRecord } from '../core/http.ts'
import type { RecentKindId } from './recent.ts'

export interface CategoryOption {
  id: string
  label: string
}

export type DomainPhase = 'loading' | 'ready' | 'error'

export interface DomainGroup {
  providerId?: unknown
  displayName?: unknown
  status?: unknown
  code?: unknown
  message?: unknown
  hasMore?: unknown
  matchedTotal?: unknown
  total?: unknown
  items?: ClientRecord[]
  disabled?: unknown[]
}

export interface DomainCarry {
  groups: DomainGroup[]
  hasMore: boolean
  page: number
  total: number
  remoteQuery: string
  remoteCategory: string
}

export interface DomainState extends DomainCarry {
  phase: DomainPhase
  message: string | null
}

export interface DomainPageRequest {
  page: number
  query: string
  categoryId: string
}

export interface DomainPagerOptions<K extends string = RecentKindId> {
  readDomain: (kind: K) => DomainState | null | undefined
  readProviderIds: () => readonly string[]
  readLoading: () => boolean
  setLoading: (value: boolean) => void
  loadPage: (kind: K, paging: DomainPageRequest) => Promise<unknown>
  onError?: (error: unknown) => void
}

export interface DomainPager<K extends string = RecentKindId> {
  loadMore: (kind: K) => Promise<boolean>
}

export interface DomainReloadOverrides {
  query?: unknown
  categoryId?: unknown
  page?: unknown
}

export interface DomainReloaderOptions<K extends string = RecentKindId, R = unknown> {
  readQuery: (kind: K) => unknown
  readCategory: (kind: K) => unknown
  reloadPage: (kind: K, request: DomainPageRequest) => R
}

export interface DomainReloader<K extends string = RecentKindId, R = unknown> {
  reload: (kind: K, overrides?: DomainReloadOverrides | null) => R
}

export interface FetchDomainOptions {
  page?: unknown
  pageSize?: unknown
  query?: unknown
  categoryId?: unknown
}

export interface MarketRow {
  kind: RecentKindId | string
  id: string
  installId: string
  providerId: string
  providerName: string
  name: string
  displayName: string
  description: string
  source: string
  category: string
  installed: boolean
  installedBy: unknown
  connected: boolean
  authorized?: boolean
  credentialReady?: boolean
  serverName?: string
  authorizing: boolean
  transport: string
  stateKey: string
  sessionDisabled: boolean
  tools: number
  catalogOnly: boolean
  qualifiedName: string
  raw: ClientRecord
}

/** 分类标签：专家不设固定分类（避免不同 provider 分类不通用）；技能与连接器使用固定语义标签。 */
export const CATEGORIES: Record<RecentKindId, readonly CategoryOption[]> = {
  expert: [],
  skill: [
    { id: '', label: '全部' },
    { id: 'skillMarket', label: '技能市场' },
    { id: 'installed', label: '已安装' },
  ],
  connector: [
    { id: '', label: '全部' },
    { id: 'connected', label: '已连接' },
    { id: 'authorize', label: '需授权' },
    { id: 'disabled', label: '本会话停用' },
  ],
}

export const SEARCH_PLACEHOLDER: Record<RecentKindId, string> = {
  expert: '搜索专家名称、专长领域…',
  skill: '搜索技能…',
  connector: '搜索连接器或工具…',
}

/**
 * 分类标签：专家不展示分类过滤；技能与连接器使用固定语义标签。
 */
export function categoriesFor(
  kind: RecentKindId | string,
  panelData?: { categories?: unknown } | null,
): readonly CategoryOption[] {
  void panelData
  if (kind === 'expert') return []
  const fallback = (CATEGORIES as Record<string, readonly CategoryOption[] | undefined>)[kind]
  return fallback === undefined ? [] : fallback
}

/** 把下一页分组按 providerId 追加合并进已有分组（避免重复行）。 */
export function mergeDomainGroups(
  previousGroups: readonly DomainGroup[] | null | undefined,
  nextGroups: readonly DomainGroup[] | null | undefined,
): DomainGroup[] {
  const prev = Array.isArray(previousGroups) ? previousGroups : []
  const next = Array.isArray(nextGroups) ? nextGroups : []
  const out = prev.slice()
  for (let n = 0; n < next.length; n += 1) {
    const incoming = next[n]
    if (incoming === undefined) continue
    let at = -1
    for (let p = 0; p < out.length; p += 1) {
      const existing = out[p]
      if (existing !== undefined && existing.providerId === incoming.providerId) at = p
    }
    if (at === -1) {
      out.push(incoming)
      continue
    }
    const base = out[at]
    if (base === undefined) continue
    const seen: Record<string, boolean> = Object.create(null) as Record<string, boolean>
    const mergedItems: ClientRecord[] = []
    const baseItems = Array.isArray(base.items) ? base.items : []
    const addItems = Array.isArray(incoming.items) ? incoming.items : []
    for (let i = 0; i < baseItems.length; i += 1) {
      const itemA = baseItems[i]
      if (itemA === undefined) continue
      const keyA = textOf(itemA.slug || itemA.id)
      if (keyA !== '') seen[keyA] = true
      mergedItems.push(itemA)
    }
    for (let j = 0; j < addItems.length; j += 1) {
      const itemB = addItems[j]
      if (itemB === undefined) continue
      const keyB = textOf(itemB.slug || itemB.id)
      if (keyB !== '' && seen[keyB] === true) continue
      if (keyB !== '') seen[keyB] = true
      mergedItems.push(itemB)
    }
    out[at] = Object.assign({}, incoming, { items: mergedItems })
  }
  return out
}

/** 域取数状态的唯一构造点（八字段）。 */
export function domainState(phase: DomainPhase, patch?: Partial<DomainState> | null): DomainState {
  const base: DomainState = {
    phase,
    groups: [],
    hasMore: false,
    page: 1,
    total: 0,
    remoteQuery: '',
    remoteCategory: '',
    message: null,
  }
  return patch === undefined || patch === null ? base : Object.assign(base, patch)
}

/** 从已有域状态里取出「翻页与远端证据」这一组字段。 */
export function domainCarry(previous?: Partial<DomainState> | null): DomainCarry {
  const base = previous === null || previous === undefined ? {} : previous
  return {
    groups: Array.isArray(base.groups) ? base.groups : [],
    hasMore: base.hasMore === true,
    page: Number(base.page) > 0 ? Number(base.page) : 1,
    total: Number(base.total) > 0 ? Number(base.total) : 0,
    remoteQuery: textOf(base.remoteQuery),
    remoteCategory: textOf(base.remoteCategory),
  }
}

/** 取数中的域状态：换 `phase`，其余照抄上一个状态。 */
export function domainLoading(previous?: Partial<DomainState> | null): DomainState {
  return domainState('loading', domainCarry(previous))
}

/** 取数失败后的域状态：手上还有内容就退回 ready 保住它，什么都没有才让位给错误页。 */
export function domainFailed(
  previous: Partial<DomainState> | null | undefined,
  message: string | null,
): DomainState {
  const carried = domainCarry(previous)
  if (carried.groups.length > 0) {
    return domainState('ready', Object.assign(carried, { message }))
  }
  return domainState('error', { message })
}

/** 「取下一页」的守卫与收尾只有一份。 */
export function createDomainPager<K extends string = RecentKindId>(
  options: DomainPagerOptions<K>,
): DomainPager<K> {
  const opts = options === undefined || options === null ? ({} as DomainPagerOptions<K>) : options
  const readDomain = opts.readDomain
  const readProviderIds = opts.readProviderIds
  const readLoading = opts.readLoading
  const setLoading = opts.setLoading
  const loadPage = opts.loadPage
  const onError = optional(opts as unknown as ClientRecord, 'onError')

  async function loadMore(kind: K): Promise<boolean> {
    if (readLoading() === true) return false
    const current = readDomain(kind)
    if (current === null || current === undefined || current.hasMore !== true) return false
    if (readProviderIds().length === 0) return false
    setLoading(true)
    try {
      await loadPage(kind, {
        page: (Number(current.page) || 1) + 1,
        query: textOf(current.remoteQuery),
        categoryId: textOf(current.remoteCategory),
      })
      return true
    } catch (error) {
      onError(error)
      return false
    } finally {
      setLoading(false)
    }
  }

  return { loadMore }
}

/** 「按当前筛选条件重取第一页」只写一处；`page` 统一钉回 1。 */
export function createDomainReloader<K extends string = RecentKindId, R = unknown>(
  options: DomainReloaderOptions<K, R>,
): DomainReloader<K, R> {
  const opts =
    options === undefined || options === null ? ({} as DomainReloaderOptions<K, R>) : options
  const readQuery = opts.readQuery
  const readCategory = opts.readCategory
  const reloadPage = opts.reloadPage

  function reload(kind: K, overrides?: DomainReloadOverrides | null): R {
    const patch = overrides === undefined || overrides === null ? {} : overrides
    const request: DomainPageRequest = {
      query: 'query' in patch ? textOf(patch.query) : textOf(readQuery(kind)),
      categoryId: 'categoryId' in patch ? textOf(patch.categoryId) : textOf(readCategory(kind)),
      page: 1,
    }
    return reloadPage(kind, request)
  }

  return { reload }
}

/**
 * 统一的一次域取数：把三组接口折成同一种 `{phase, groups, hasMore, page, total, message}`。
 *
 * `providerIds` 只有一个 id 时会把它作为 `provider` 参数发出去，服务端就只问这一家。
 */
export async function fetchDomain(
  kind: RecentKindId | string,
  sessionId: unknown,
  providerIds: readonly string[],
  options?: FetchDomainOptions | null,
): Promise<DomainState> {
  const opts = options === undefined || options === null ? {} : options
  const page = Number(opts.page) > 0 ? Number(opts.page) : 1
  const pageSize = Number(opts.pageSize) > 0 ? Number(opts.pageSize) : 24
  const query = textOf(opts.query)
  const categoryId = textOf(opts.categoryId)
  const only =
    Array.isArray(providerIds) && providerIds.length === 1 ? (providerIds[0] ?? null) : null
  if (kind === 'expert') {
    const expertQuery: ClientRecord = { sessionId, page, pageSize }
    if (only !== null) expertQuery.provider = only
    if (query !== '') expertQuery.query = query
    if (categoryId !== '' && categoryId !== 'installed') expertQuery.categoryId = categoryId
    const experts = await getJson(ROUTES.experts + queryOf(expertQuery))
    const expertGroups = Array.isArray(experts.groups) ? (experts.groups as DomainGroup[]) : []
    const expertHasMore = experts.hasMore === true || expertGroups.some((g) => g.hasMore === true)
    return {
      phase: 'ready',
      groups: expertGroups,
      hasMore: expertHasMore,
      page,
      total: Number(experts.matchedTotal ?? 0) || 0,
      remoteQuery: query,
      remoteCategory: categoryId,
      message: null,
    }
  }
  if (kind === 'skill') {
    const skillQuery: ClientRecord = { sessionId, page, pageSize }
    if (only !== null) skillQuery.provider = only
    if (query !== '') skillQuery.query = query
    if (categoryId !== '') skillQuery.categoryId = categoryId
    const skills = await getJson(ROUTES.skillMarket + queryOf(skillQuery))
    const skillGroups = Array.isArray(skills.groups) ? (skills.groups as DomainGroup[]) : []
    const skillHasMore = skills.hasMore === true || skillGroups.some((g) => g.hasMore === true)
    const skillTotal = skillGroups.reduce(
      (sum, g) => sum + (Number(g.matchedTotal ?? g.total ?? 0) || 0),
      0,
    )
    return {
      phase: 'ready',
      groups: skillGroups,
      hasMore: skillHasMore,
      page,
      total: skillTotal,
      remoteQuery: query,
      remoteCategory: categoryId,
      message: null,
    }
  }
  // 连接器：按库并发取，单库失败只红它自己；会话停用表来自扁平路由。
  let disabled: unknown[] = []
  try {
    const flat = await getJson(ROUTES.connectors + queryOf({ sessionId, view: 'plugins' }))
    if (Array.isArray(flat.disabled)) disabled = flat.disabled.slice()
  } catch (error) {
    void error
  }
  const settled: DomainGroup[] = await Promise.all(
    providerIds.map((providerId) => {
      // 连接器目录可能有几百条：只取当前页，别把整张表塞进胶囊。
      const connQuery: ClientRecord = { sessionId, page, pageSize }
      if (query !== '') connQuery.query = query
      return getJson(ROUTES.providerConnectors(providerId) + queryOf(connQuery)).then(
        (body): DomainGroup => {
          const first =
            Array.isArray(body.groups) && body.groups.length > 0
              ? (body.groups[0] as ClientRecord | undefined)
              : undefined
          const group = first === undefined ? null : first
          if (group === null) {
            return {
              providerId,
              displayName: providerId,
              status: 'ok',
              items: [],
              total: 0,
              matchedTotal: 0,
              hasMore: false,
              disabled,
            }
          }
          const items = Array.isArray(group.items) ? (group.items as ClientRecord[]) : []
          return {
            providerId,
            displayName: group.displayName === undefined ? providerId : group.displayName,
            status: group.status === undefined ? 'ok' : group.status,
            code: group.code,
            message: group.message,
            items,
            total: Number(group.total ?? items.length) || 0,
            matchedTotal: Number(group.matchedTotal ?? group.total ?? items.length) || 0,
            hasMore: group.hasMore === true,
            disabled,
          }
        },
        (error): DomainGroup => ({
          providerId,
          displayName: providerId,
          status: 'error',
          message: messageOf(error),
          items: [],
          total: 0,
          matchedTotal: 0,
          hasMore: false,
          disabled,
        }),
      )
    }),
  )
  return {
    phase: 'ready',
    groups: settled,
    hasMore: settled.some((group) => group.hasMore === true),
    page,
    total: settled.reduce((sum, group) => {
      const groupTotal = Number(group.matchedTotal ?? group.total ?? 0)
      return sum + (Number.isFinite(groupTotal) ? groupTotal : 0)
    }, 0),
    remoteQuery: query,
    remoteCategory: '',
    message: null,
  }
}

/** 这个域还能不能远程搜索（只有专家与技能两域有远程端点）。 */
export function supportsRemoteSearch(
  kind: unknown,
  domain: Partial<DomainState> | null | undefined,
): boolean {
  if (kind !== 'expert' && kind !== 'skill') return false
  if (domain === null || domain === undefined) return false
  return (
    domain.hasMore === true ||
    textOf(domain.remoteQuery) !== '' ||
    textOf(domain.remoteCategory) !== ''
  )
}

/** 切分类要不要重发请求（技能域切进/切出「技能市场」时实时拉取第三方技能市场源）。 */
export function reloadOnCategory(
  kind: unknown,
  categoryId: unknown,
  domain: Partial<DomainState> | null | undefined,
): boolean {
  if (kind === 'skill') {
    const nextCat = textOf(categoryId)
    const prevCat = domain === null || domain === undefined ? '' : textOf(domain.remoteCategory)
    return nextCat === 'skillMarket' || prevCat === 'skillMarket'
  }
  if (kind !== 'expert') return false
  if (textOf(categoryId) === 'installed') return false
  if (domain === null || domain === undefined) return false
  return domain.hasMore === true || textOf(domain.remoteCategory) !== ''
}

/** 当前结果是不是「远端筛过的」：清空搜索时只有远端筛过才需要再问一次。 */
export function hasRemoteFilter(domain: Partial<DomainState> | null | undefined): boolean {
  if (domain === null || domain === undefined) return false
  return textOf(domain.remoteQuery) !== '' || textOf(domain.remoteCategory) !== ''
}

/** 把 domain 结果拍平成行，并补上 providerId / 稳定 id / 显示名。 */
export function rowsOf(
  kind: RecentKindId | string,
  domain: Partial<DomainState> | null | undefined,
): MarketRow[] {
  const rows: MarketRow[] = []
  if (domain === null || domain === undefined) return rows
  const groups = Array.isArray(domain.groups) ? domain.groups : []
  for (let g = 0; g < groups.length; g += 1) {
    const group = groups[g]
    if (group === undefined) continue
    if (group.status === 'error' || group.status === 'undeclared') continue
    const items = Array.isArray(group.items) ? group.items : []
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]
      if (item === undefined) continue
      const providerId =
        textOf(item.providerId) === ''
          ? typeof group.providerId === 'string'
            ? group.providerId
            : textOf(group.providerId)
          : typeof item.providerId === 'string'
            ? item.providerId
            : String(item.providerId)
      const id =
        kind === 'skill' ? textOf(item.slug === undefined ? item.id : item.slug) : textOf(item.id)
      const installId = kind === 'skill' ? textOf(item.id) || id : id
      const name = textOf(item.name === undefined ? item.displayName : item.name) || id
      const itemState =
        item.state !== undefined && item.state !== null && typeof item.state === 'object'
          ? (item.state as ClientRecord)
          : null
      const rawDescription = textOf(item.description)
      const summary = textOf(item.summary)
      rows.push({
        kind,
        id,
        installId,
        providerId,
        providerName: textOf(group.displayName),
        name,
        displayName: textOf(item.qualifiedName) || name,
        // 连接器目录普遍只给 `summary`，旧代码只读 `description`，于是列表里
        // 明明有简介也显示「无描述」。详情字段优先，缺了再退回摘要。
        description: rawDescription !== '' ? rawDescription : summary,
        source: textOf(item.source),
        category: textOf(item.category === undefined ? item.categoryId : item.category),
        installed: item.installed === true,
        installedBy: item.installedBy === undefined ? null : item.installedBy,
        connected:
          item.stateKey === 'connected' ||
          item.stateKey === 'external' ||
          (itemState !== null ? itemState.connected === true : item.connected === true),
        authorized: item.authorized === true || item.credentialReady === true,
        credentialReady: item.credentialReady === true,
        serverName: textOf(item.serverName),
        authorizing:
          item.stateKey === 'authorizing' ||
          (itemState !== null ? itemState.connecting === true : false),
        transport: textOf(item.transport),
        stateKey: textOf(item.stateKey),
        sessionDisabled: item.stateKey === 'session-disabled',
        tools: Array.isArray(item.tools)
          ? item.tools.length
          : Number(item.tools === undefined ? 0 : item.tools) || 0,
        catalogOnly:
          textOf(item.stateKey) === '' &&
          (item.catalogOnly === true || item.category === 'catalog'),
        qualifiedName: textOf(item.qualifiedName),
        raw: item,
      })
    }
  }
  return rows
}

/**
 * 从域结果里取「本会话停用了哪些连接器」：把各分组挂的全量表取并集去重。
 *
 * 返回空数组是「当前没有停用项」这个有意义的答案，调用方应当无条件写回。
 */
export function disabledIdsOf(
  domain: { groups?: readonly (DomainGroup | null | undefined)[] } | null | undefined,
): string[] {
  const out: string[] = []
  if (domain === null || domain === undefined) return out
  const groups = Array.isArray(domain.groups) ? domain.groups : []
  const seen: Record<string, boolean> = Object.create(null) as Record<string, boolean>
  for (let g = 0; g < groups.length; g += 1) {
    const group = groups[g]
    const list = group === null || group === undefined ? null : group.disabled
    if (Array.isArray(list) !== true) continue
    for (let i = 0; i < list.length; i += 1) {
      const id = textOf(list[i])
      if (id === '' || seen[id] === true) continue
      seen[id] = true
      out.push(id)
    }
  }
  return out
}

export function filterRows(
  kind: RecentKindId | string,
  rows: readonly MarketRow[],
  query: unknown,
  categoryId: unknown,
  disabledIds: readonly string[],
): MarketRow[] {
  void kind
  const needle = textOf(query).toLowerCase()
  const out: MarketRow[] = []
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]
    if (row === undefined) continue
    if (categoryId === 'installed' && row.installed !== true) continue
    if (categoryId === 'skillMarket' && row.source !== 'skillMarket') continue
    if (
      categoryId === 'connected' &&
      (row.connected !== true ||
        row.sessionDisabled === true ||
        row.stateKey === 'session-disabled' ||
        disabledIds.indexOf(row.id) !== -1)
    ) {
      continue
    }
    if (
      categoryId === 'authorize' &&
      (row.connected === true || row.authorized === true || row.stateKey === 'session-disabled')
    ) {
      continue
    }
    if (
      categoryId === 'disabled' &&
      row.sessionDisabled !== true &&
      row.stateKey !== 'session-disabled' &&
      disabledIds.indexOf(row.id) === -1
    ) {
      continue
    }
    if (
      categoryId !== '' &&
      ['installed', 'skillMarket', 'connected', 'authorize', 'disabled'].indexOf(
        String(categoryId),
      ) === -1 &&
      row.category !== categoryId
    ) {
      continue
    }
    if (needle !== '') {
      const hay = (
        row.name +
        ' ' +
        row.displayName +
        ' ' +
        row.description +
        ' ' +
        row.id +
        ' ' +
        row.providerName
      ).toLowerCase()
      if (hay.includes(needle) !== true) continue
    }
    out.push(row)
  }
  return out
}
