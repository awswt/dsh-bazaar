/**
 * Provider 名称与冲突归属、会话活跃集切换、Provider/Panel 加载器及设置页能力判定。
 */
import { ROUTES } from '../core/constants.ts'
import { textOf } from '../core/format.ts'
import {
  getJson,
  messageOf,
  postJson,
  queryOf,
  type ClientRecord,
  type PaneEntriesResult,
} from '../core/http.ts'
import type { NoticePayload } from '../core/scopes.ts'
import { RECENT_KINDS, type RecentKindId } from './recent.ts'

export interface ProviderLike {
  id?: unknown
  displayName?: unknown
  enabled?: unknown
  capabilities?: unknown
  actions?: unknown
}

export interface ConflictRowLike {
  providerId?: unknown
  installedBy?: unknown
}

export interface ProvidersPayload {
  items: ClientRecord[]
  activeProviders: string[]
  initialized: boolean
  defaultProvider: string | null
}

export interface ProvidersState {
  phase: 'loading' | 'ready' | 'error'
  items: ClientRecord[]
  activeProviders: string[]
  message: string | null
}

export interface AutoActivateBodyLike {
  initialized?: unknown
  activeProviders?: unknown
  items?: unknown
}

export interface ActiveSwitcherDeps {
  getSessionId: () => string
  setProviders: (updater: (previous: ProvidersState) => ProvidersState) => void
  setTick: (updater: (previous: number) => number) => void
  showNotice: (text: string, kind?: string) => unknown
  resetDomains?: () => void
}

export interface ActiveSwitcherOptions {
  silent?: boolean
}

export interface ActiveSwitcher {
  apply: (nextIds: string[], options?: ActiveSwitcherOptions | null) => Promise<void>
}

export interface ProviderLoaderDeps {
  getSessionId: () => string
  setProviders: (next: ProvidersState) => void
  readAutoActivated: () => boolean
  markAutoActivated: () => void
  autoActivate: (ids: string[]) => Promise<void>
}

export interface ProviderLoader {
  load: () => Promise<ProvidersPayload | null>
}

export interface PanelState {
  phase: 'loading' | 'ready' | 'error'
  data: ClientRecord | null
  message: string | null
}

export interface PanelLoaderDeps {
  getSessionId: () => string
  setPanel: (next: PanelState) => void
  onStateChange?: (payload: ClientRecord | null) => void
}

export interface PanelLoader {
  load: (options?: PanelLoadOptions) => Promise<ClientRecord | null>
}

export interface PanelLoadOptions {
  /** 动作刚改过连接器/技能/市场时跳过 `/state` 的汇总缓存。 */
  fresh?: boolean
}

export interface ProviderPaneState {
  phase: 'loading' | 'ready' | 'error'
  status: ClientRecord | null
  accounts: PaneEntriesResult | null
  connectors: PaneEntriesResult | null
  message: string | null
}

export interface ProviderUiLogin {
  loginId: string
  url: string | null
  region?: unknown
}

export interface ProviderUiState {
  busy: string | null
  notice: NoticePayload | null
  login?: ProviderUiLogin | null
}

/**
 * providerId → 人能读的显示名。找不到就退回 id 本身。
 *
 * 两屏都要在跨库冲突徽标里写「谁装过」，判据收敛到这里，调用方只负责把
 * 「候选列表」按自己的语义排好序传进来。
 */
export function providerNameOf(
  items: readonly (ProviderLike | null | undefined)[] | null | undefined,
  providerId: unknown,
): string {
  const wanted = textOf(providerId)
  const list = Array.isArray(items) ? items : []
  for (let index = 0; index < list.length; index += 1) {
    const entry = list[index]
    if (entry !== null && entry !== undefined && entry.id === wanted) {
      return textOf(entry.displayName) === '' ? wanted : String(entry.displayName)
    }
  }
  return wanted
}

/**
 * 「按哪个候选列表给 providerId 取显示名」的策略，只写一处。
 *
 * 先按已启用列表、再退回全量列表：冲突归属 (`installedBy`) 与报错来源都可能是
 * 当前已禁用的库，必须兜底查全量列表。
 */
export function providerNamer(
  enabled: readonly (ProviderLike | null | undefined)[] | null | undefined,
  all: readonly (ProviderLike | null | undefined)[] | null | undefined,
): (providerId: unknown) => string {
  const enabledList = Array.isArray(enabled) ? enabled : []
  const allList = Array.isArray(all) ? all : []
  const candidates = enabledList.concat(allList)
  return function nameOf(providerId: unknown): string {
    return providerNameOf(candidates, providerId)
  }
}

/**
 * 技能被别的库装过 → 返回那家的显示名，否则返回空串。
 *
 * 判据只看 `installedBy` 与自身 providerId 是否不同：同一家库自己装的属于「已安装」，
 * 不是冲突。
 */
export function conflictOwnerNameOf(
  row: ConflictRowLike | null | undefined,
  nameOf?: ((providerId: string) => string) | null,
): string {
  if (row === null || row === undefined) return ''
  const owner =
    row.installedBy === null || row.installedBy === undefined ? '' : textOf(row.installedBy)
  if (owner === '' || owner === row.providerId) return ''
  return typeof nameOf === 'function' ? nameOf(owner) : owner
}

/**
 * 拉一次 `ROUTES.providers` 并归一成 `{items, activeProviders, initialized, defaultProvider}`。
 *
 * 抛错语义保持原样：非 2xx / 网络错误直接抛给调用方，由各屏决定怎么落 error 态。
 */
export async function fetchProviders(sessionId: unknown): Promise<ProvidersPayload> {
  const body = await getJson(ROUTES.providers + queryOf({ sessionId }))
  return {
    items: Array.isArray(body.items) ? (body.items as ClientRecord[]) : [],
    activeProviders: Array.isArray(body.activeProviders) ? (body.activeProviders as string[]) : [],
    initialized: body.initialized !== false,
    defaultProvider:
      body.defaultProvider === undefined ? null : (body.defaultProvider as string | null),
  }
}

/** 按 key 改一份 map 型 state，返回新对象（不就地改入参）。 */
export function patchMapState<T>(
  previous: Record<string, T> | null | undefined,
  key: string,
  value: T,
): Record<string, T>
export function patchMapState<T, V>(
  previous: Record<string, T> | null | undefined,
  key: string,
  value: V,
): Record<string, T | V>
export function patchMapState(
  previous: unknown,
  key: string,
  value: unknown,
): Record<string, unknown>
export function patchMapState(
  previous: unknown,
  key: string,
  value: unknown,
): Record<string, unknown> {
  const base =
    previous === null || previous === undefined || typeof previous !== 'object'
      ? {}
      : (previous as Record<string, unknown>)
  const next = Object.assign({}, base)
  next[key] = value
  return next
}

/** 三域（专家/技能/连接器）各自那份 state 的空值，键集由 `RECENT_KINDS` 唯一决定。 */
export function domainMap<T>(empty: T): Record<RecentKindId, T> {
  const result = {} as Record<RecentKindId, T>
  for (let index = 0; index < RECENT_KINDS.length; index += 1) {
    const entry = RECENT_KINDS[index]
    if (entry !== undefined) result[entry.id] = empty
  }
  return result
}

/** 在「本会话启用的库」这份 id 列表上切一个 id，返回新数组，不修改入参。 */
export function toggleInList(list: readonly string[] | null | undefined, id: string): string[] {
  const next = Array.isArray(list) ? list.slice() : []
  const at = next.indexOf(id)
  if (at === -1) next.push(id)
  else next.splice(at, 1)
  return next
}

/** 从 `providers` 这份 state 里取出「本会话启用了哪几家库」，只认字段本身不认 phase。 */
export function activeProviderIds(
  providers: { activeProviders?: unknown } | null | undefined,
): string[] {
  if (providers === null || providers === undefined || typeof providers !== 'object') return []
  if (!Array.isArray(providers.activeProviders)) return []
  return providers.activeProviders as string[]
}

/**
 * 新会话要不要自动启用「所有已就绪的库」，以及启用哪几家。
 *
 * `initialized === false` 才是「这个会话还没定过」，缺字段按已初始化处理。
 */
export function autoActivatePlan(body: AutoActivateBodyLike | null | undefined): string[] | null {
  if (body === null || body === undefined || typeof body !== 'object') return null
  if (body.initialized !== false) return null
  const active = Array.isArray(body.activeProviders) ? body.activeProviders : []
  if (active.length !== 0) return null
  const items = Array.isArray(body.items) ? (body.items as unknown[]) : []
  const ids: string[] = []
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]
    if (item === null || item === undefined || typeof item !== 'object') continue
    const record = item as ProviderLike
    if (record.enabled === false) continue
    if (textOf(record.id) === '') continue
    ids.push(typeof record.id === 'string' ? record.id : String(record.id))
  }
  return ids.length === 0 ? null : ids
}

/**
 * 「切换本会话启用的库」这一件事的唯一实现：POST + 本地回填 + 提示 + tick。
 *
 * 本地回填必须保留 `previous.message` 与 `previous.phase`。
 */
export function createActiveSwitcher(deps: ActiveSwitcherDeps): ActiveSwitcher {
  async function apply(nextIds: string[], options?: ActiveSwitcherOptions | null): Promise<void> {
    const opts = options === undefined || options === null ? {} : options
    try {
      await postJson(ROUTES.providersActive, {
        sessionId: deps.getSessionId(),
        activeProviders: nextIds,
      })
      deps.setProviders((previous) => ({
        phase: previous.phase,
        items: previous.items,
        message: previous.message,
        activeProviders: nextIds.slice(),
      }))
      if (typeof deps.resetDomains === 'function') deps.resetDomains()
      if (opts.silent !== true) {
        deps.showNotice(
          nextIds.length === 0
            ? '已清空本会话的来源：全不勾选是合法空态，勾选任意一家即可继续浏览。'
            : '已在当前会话启用 ' + String(nextIds.length) + ' 个来源。',
        )
      }
      deps.setTick((previous) => previous + 1)
    } catch (error) {
      if (opts.silent === true) return
      deps.showNotice('切换失败：' + messageOf(error), 'error')
    }
  }
  return { apply }
}

/** 「把 Provider 集合读进 state」这一件事的唯一实现。 */
export function createProviderLoader(deps: ProviderLoaderDeps): ProviderLoader {
  async function load(): Promise<ProvidersPayload | null> {
    let body: ProvidersPayload
    try {
      body = await fetchProviders(deps.getSessionId())
    } catch (error) {
      deps.setProviders({
        phase: 'error',
        items: [],
        activeProviders: [],
        message: messageOf(error),
      })
      return null
    }
    deps.setProviders({
      phase: 'ready',
      items: body.items,
      activeProviders: body.activeProviders,
      message: null,
    })
    const autoIds =
      textOf(deps.getSessionId()) !== '' && deps.readAutoActivated() !== true
        ? autoActivatePlan(body)
        : null
    if (autoIds === null) return body
    deps.markAutoActivated()
    await deps.autoActivate(autoIds)
    return body
  }

  return { load }
}

/** 「把本会话的面板状态读进 state」这一件事的唯一实现。 */
export function createPanelLoader(deps: PanelLoaderDeps): PanelLoader {
  async function load(options?: PanelLoadOptions | null): Promise<ClientRecord | null> {
    let body: ClientRecord
    try {
      const query =
        options?.fresh === true
          ? { sessionId: deps.getSessionId(), fresh: 1 }
          : { sessionId: deps.getSessionId() }
      body = await getJson(ROUTES.state + queryOf(query))
    } catch (error) {
      deps.setPanel({ phase: 'error', data: null, message: messageOf(error) })
      return null
    }
    const payload = body.state === undefined ? body : (body.state as ClientRecord | null)
    deps.setPanel({ phase: 'ready', data: payload, message: null })
    if (typeof deps.onStateChange === 'function') deps.onStateChange(payload)
    return payload
  }

  return { load }
}

// ── 能力域判定（契约字段的唯一解读点）────────────────────────────────────

export function declares(capabilities: unknown, domain: string): boolean {
  return (
    capabilities !== null &&
    capabilities !== undefined &&
    typeof capabilities === 'object' &&
    (capabilities as ClientRecord)[domain] === true
  )
}

/** provider 级自定义动作（契约里的 `actions`，投影后是键名数组）。 */
export function hasProviderAction(provider: unknown, name: string): boolean {
  if (provider === null || provider === undefined || typeof provider !== 'object') return false
  const actions = (provider as ProviderLike).actions
  if (!Array.isArray(actions)) return false
  return actions.indexOf(name) !== -1
}

/** 在 provider 列表里按 id 找一条；找不到返 null（调用方一律按「没有这个库」处理）。 */
export function providerById<T extends ProviderLike>(
  items: readonly (T | null | undefined)[] | null | undefined,
  providerId: unknown,
): T | null {
  if (!Array.isArray(items)) return null
  for (let index = 0; index < items.length; index += 1) {
    const entry = items[index]
    if (entry !== null && entry !== undefined && entry.id === providerId) return entry
  }
  return null
}

// ── 屏 A：设置页状态读兜底 ────────────────────────────────────────────────

export function paneOf(
  panes: Record<string, ProviderPaneState | undefined>,
  providerId: string,
): ProviderPaneState {
  const pane = panes[providerId]
  if (pane !== undefined) return pane
  return { phase: 'loading', status: null, accounts: null, connectors: null, message: null }
}

export function uiOf(
  ui: Record<string, ProviderUiState | undefined>,
  providerId: string,
): ProviderUiState {
  const state = ui[providerId]
  if (state !== undefined) return state
  return { busy: null, notice: null }
}

// ── 跨屏同步：设置页启停 Provider 实时通知会话页与完整面板 ────────────────

export interface ProvidersChangedDetail {
  providerId: string
  enabled: boolean
}

const PROVIDERS_CHANGED_EVENT = 'bz:providers-changed'
const pendingEnabledProviders = new Set<string>()

/**
 * 设置页切换某家库的全局启用态后调用：
 * - 启用时记入待同步激活集合（即使会话页当时未挂载，切回重挂后仍会自动并入当前会话活跃集）；
 * - 禁用时从待激活集合移除；
 * - 向同窗口广播事件，唤醒当前已挂载的会话胶囊与完整面板立即重拉。
 */
export function notifyProvidersChanged(detail: ProvidersChangedDetail): void {
  const id = textOf(detail.providerId)
  if (id !== '') {
    if (detail.enabled === true) pendingEnabledProviders.add(id)
    else pendingEnabledProviders.delete(id)
  }
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return
  try {
    const EventCtor = typeof CustomEvent === 'function' ? CustomEvent : null
    if (EventCtor !== null) {
      window.dispatchEvent(new EventCtor(PROVIDERS_CHANGED_EVENT, { detail }))
    }
  } catch {
    // 离线测试环境没有完整 DOM Event 构造器时静默跳过。
  }
}

/** 订阅设置页发起的 Provider 启停变更事件。 */
export function onProvidersChanged(listener: (detail: ProvidersChangedDetail) => void): () => void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
    return () => {}
  }
  const handler = (event: Event): void => {
    const raw = (event as { detail?: unknown }).detail
    if (raw !== null && raw !== undefined && typeof raw === 'object') {
      const rec = raw as { providerId?: unknown; enabled?: unknown }
      listener({ providerId: textOf(rec.providerId), enabled: rec.enabled === true })
      return
    }
    listener({ providerId: '', enabled: false })
  }
  window.addEventListener(PROVIDERS_CHANGED_EVENT, handler)
  return () => {
    if (typeof window.removeEventListener === 'function') {
      window.removeEventListener(PROVIDERS_CHANGED_EVENT, handler)
    }
  }
}

/**
 * 消费设置页刚启用的供应方列表：返回那些当前已全局启用、但尚未在当前会话激活的 providerId。
 */
export function consumePendingEnabledProviders(
  enabledIds: readonly string[],
  currentActiveIds: readonly string[],
): string[] {
  if (pendingEnabledProviders.size === 0) return []
  const toAdd: string[] = []
  for (const id of Array.from(pendingEnabledProviders)) {
    if (enabledIds.indexOf(id) === -1) continue
    pendingEnabledProviders.delete(id)
    if (currentActiveIds.indexOf(id) === -1) toAdd.push(id)
  }
  return toAdd
}
