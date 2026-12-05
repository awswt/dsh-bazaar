/**
 * Session state, one file per conversation, grouped by provider.
 *
 * Every conversation selects one expert per library and keeps its own skill
 * scope per library, so the on-disk shape is grouped rather than flat:
 *
 *   { schemaVersion, sessionId, revision, activeProviders, experts, skills, disabledConnectors, updatedAt }
 *
 *   experts.<providerId>  { id, plugin, version, displayName, root, source, ... }
 *   skills.<providerId>   { globalMode, globalNames, expertNames }
 *
 * `saveState()` is the only writer: it bumps `revision`, stamps `updatedAt`
 * and replaces the file atomically through `writeJsonAtomic`. Per-session
 * mutations are serialised by a promise queue, so two panels clicking at the
 * same time cannot interleave a read-modify-write.
 *
 * The child plugin is mounted before the previous one is disposed; its names
 * carry the generation suffix, so a failed switch leaves the previous persona
 * in place instead of tearing it down.
 */

import { existsSync } from 'node:fs'
import path from 'node:path'

import { PROVIDER_ID_PATTERN } from '../provider/contract.js'
import { CODES, fail, ok } from '../provider/errors.js'
import type {
  Disposer,
  FailEnvelope,
  LoggerLike,
  OkEnvelope,
  PlainObject,
} from '../types/common.js'
import type { AgentLike } from '../types/dsh-host.js'
import type { BundleExpertInput, LocalExpertRecord, ParsedBundle } from './bundle.js'
import {
  SessionExpertPlugin,
  type SessionExpertRef,
  type SessionPluginExpertEntry,
  type SessionPluginReadyHandle,
} from './session-plugin.js'
import type { ExpertSkillItem, GlobalSkillsRegistry, MarketSkillRef } from './skill-providers.js'
import { THIRD_PARTY_PROVIDER_ID } from './third-party-markets.js'
import { ensureDir, messageOf, nowIso, readJson, sha256, writeJsonAtomic } from './util.js'

const SCHEMA_VERSION = 3 as const

export type GlobalSkillMode = 'all' | 'selected'

export interface SessionCodedError extends Error {
  code: string
  [key: string]: unknown
}

export interface SessionSkillPartition {
  globalMode: GlobalSkillMode
  globalNames: string[]
  expertNames: string[]
}

export interface SessionMarketSkillRef {
  slug: string
  providerId: string
  skillId?: string
  name: string
  displayName: string
  description: string
  path: string
  installedAt: string
}

export interface SessionState {
  schemaVersion: typeof SCHEMA_VERSION
  sessionId: string
  revision: number
  activeProviders: string[]
  experts: Record<string, SessionExpertRef>
  skills: Record<string, SessionSkillPartition>
  marketSkills: Record<string, SessionMarketSkillRef[]>
  enabledConnectors: string[]
  enabledConnectorServers: Record<string, string>
  disabledConnectors: string[]
  updatedAt: string
}

export interface SessionFiber {
  dispose: () => Promise<unknown> | unknown
}

export interface SessionAgentContext {
  plugin?: (
    plugin: unknown,
    config?: unknown,
  ) => Promise<SessionFiber | Disposer | void> | SessionFiber | Disposer | void
  [key: string]: unknown
}

export interface SessionAgent extends Omit<AgentLike, 'id' | 'session' | 'ctx'> {
  id: string
  session?: {
    id?: string
    cwd?: string
    workspace?: string
    header?: { cwd?: string }
  }
  ctx?: SessionAgentContext
}

export interface SessionSkillsService extends GlobalSkillsRegistry {
  list?: (options?: { cwd?: string; scope?: undefined }) => Promise<unknown> | unknown
  registerProvider?: (factory: unknown) => unknown
}

export interface SessionContext {
  logger?: LoggerLike
  agents?: {
    get?: (id: string) => AgentLike | SessionAgent | undefined
    list?: () => Array<AgentLike | SessionAgent>
  }
  skills?: SessionSkillsService
  [key: string]: unknown
}

export interface ResolvedExpertItem extends BundleExpertInput {
  id?: string
  plugin?: string
  agentName?: string
  version?: string | null
  displayName?: unknown
  root?: string
  prompt?: string
  skills?: ExpertSkillItem[]
  source?: string
}

export interface SessionExpertPackage {
  version: string | null | undefined
  displayName: unknown
  root: string
  prompt: string
  skills: ExpertSkillItem[]
  source: string
}

export interface ResolvedExpertPackage {
  item: ResolvedExpertItem
  pkg: SessionExpertPackage
}

export interface ResolvedMarketExpert {
  expert: ResolvedExpertItem
  stale?: boolean
  marketSource?: string
}

export interface SessionMarketAdapter {
  getExpert: (idOrPlugin: string) => Promise<ResolvedMarketExpert>
}

export interface SessionBundleAdapter {
  ensure: (expert: BundleExpertInput) => Promise<ParsedBundle>
  listLocal: () => Promise<LocalExpertRecord[]>
  findLocal: (expert: BundleExpertInput) => Promise<{ root: string } | undefined>
}

export interface SessionViewsAdapter {
  getExpert: (
    params: { providerId: string; id: string } & PlainObject,
  ) => Promise<OkEnvelope | FailEnvelope>
}

export interface SessionManagerConfig {
  dataDir?: string
  maxSelectedSkills?: number
  providerId?: string
  [key: string]: unknown
}

export interface SessionManagerOptions {
  ctx: SessionContext
  market?: SessionMarketAdapter
  bundles?: SessionBundleAdapter
  config?: SessionManagerConfig
  getViews?: () => SessionViewsAdapter | undefined
}

export interface MountedExpertEntry extends SessionPluginExpertEntry {
  providerId: string
  expert: SessionExpertRef
  prompt: string
  expertSkills: ExpertSkillItem[]
  partition: SessionSkillPartition
}

export interface LiveSessionMount {
  fiber: SessionFiber
  state: SessionState
  entries: MountedExpertEntry[]
  refresh: (() => void) | undefined
  generation: string
}

export interface SessionWarning {
  providerId: string
  message: string
}

export interface SessionExpertView extends SessionExpertRef {
  providerId: string
}

export interface SessionSkillsByProviderView {
  providerId: string
  globalMode: GlobalSkillMode
  globalNames: string[]
  expertNames: string[]
}

export interface SessionView {
  sessionId: string
  revision: number
  applied: boolean
  activeProviders: string[]
  experts: SessionExpertView[]
  expert: SessionExpertView | null
  skills: SessionSkillPartition
  skillsByProvider: SessionSkillsByProviderView[]
  marketSkills: SessionMarketSkillRef[]
  skillCount: number
  warning: string | null
  warnings: SessionWarning[]
}

export interface SessionGlobalSkillRow {
  name: string
  description: string | undefined
  enabled: boolean
}

export interface SessionExpertSkillRow {
  name: string
  description: string
  providerId: string
  enabled: boolean
}

export interface SessionProviderSkillRow {
  providerId: string
  displayName: string
  globalMode: GlobalSkillMode
  globalNames: string[]
  expertNames: string[]
  skills: Array<{
    name: string
    description: string
    enabled: boolean
  }>
}

export interface SessionSkillsListResult {
  globalMode: GlobalSkillMode
  global: SessionGlobalSkillRow[]
  expert: SessionExpertSkillRow[]
  providers: SessionProviderSkillRow[]
}

export interface SessionPanelState extends SessionView {
  globalSkills: SessionGlobalSkillRow[]
  expertSkills: SessionExpertSkillRow[]
}

export interface SetSkillsPatch {
  providerId?: string
  globalMode?: string
  globalNames?: unknown[]
  expertNames?: unknown[]
}

export interface SessionSelectOptions {
  providerId?: string
}

export interface SessionClearOptions {
  keepActive?: boolean
}

function isPlainRecord(value: unknown): value is PlainObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function defaultSkills(): SessionSkillPartition {
  return { globalMode: 'all', globalNames: [], expertNames: [] }
}

function isProviderId(value: unknown): value is string {
  return typeof value === 'string' && PROVIDER_ID_PATTERN.test(value)
}

function codedError(code: string, message: string, details?: PlainObject): SessionCodedError {
  const error = new Error(message) as SessionCodedError
  error.code = code
  if (details !== undefined && details !== null && typeof details === 'object') {
    Object.assign(error, details)
  }
  return error
}

function normalizeSkills(value: unknown): SessionSkillPartition {
  const source: PlainObject =
    value !== null && typeof value === 'object' ? (value as PlainObject) : {}
  return {
    globalMode: source.globalMode === 'selected' ? 'selected' : 'all',
    globalNames: uniqueStrings(Array.isArray(source.globalNames) ? source.globalNames : []),
    expertNames: uniqueStrings(Array.isArray(source.expertNames) ? source.expertNames : []),
  }
}

function normalizeSkillsMap(value: unknown): Record<string, SessionSkillPartition> {
  const source: PlainObject = isPlainRecord(value) ? value : {}
  const skills: Record<string, SessionSkillPartition> = {}
  for (const [providerId, partition] of Object.entries(source)) {
    if (!isProviderId(providerId)) continue
    skills[providerId] = normalizeSkills(partition)
  }
  return skills
}

function normalizeExpertsMap(value: unknown): Record<string, SessionExpertRef> {
  const source: PlainObject = isPlainRecord(value) ? value : {}
  const experts: Record<string, SessionExpertRef> = {}
  for (const [providerId, ref] of Object.entries(source)) {
    if (!isProviderId(providerId)) continue
    if (ref === null || typeof ref !== 'object' || Array.isArray(ref)) continue
    const record = ref as PlainObject
    experts[providerId] = {
      ...record,
      displayName: displayNameOf(record),
    } as SessionExpertRef
  }
  return experts
}

function normalizeMarketSkillsMap(value: unknown): Record<string, SessionMarketSkillRef[]> {
  const source: PlainObject = isPlainRecord(value) ? value : {}
  const map: Record<string, SessionMarketSkillRef[]> = {}
  for (const [providerId, rawList] of Object.entries(source)) {
    if (!isProviderId(providerId) || !Array.isArray(rawList)) continue
    const dedup = new Map<string, SessionMarketSkillRef>()
    for (const entry of rawList) {
      if (!isPlainRecord(entry)) continue
      const slug = typeof entry.slug === 'string' ? entry.slug.trim() : ''
      const skillPath = typeof entry.path === 'string' ? entry.path.trim() : ''
      if (slug === '' || skillPath === '') continue
      const name =
        typeof entry.name === 'string' && entry.name.trim() !== '' ? entry.name.trim() : slug
      const displayName =
        typeof entry.displayName === 'string' && entry.displayName.trim() !== ''
          ? entry.displayName.trim()
          : name
      dedup.set(slug, {
        slug,
        providerId,
        ...(typeof entry.skillId === 'string' && entry.skillId.trim() !== ''
          ? { skillId: entry.skillId.trim() }
          : {}),
        name,
        displayName,
        description: typeof entry.description === 'string' ? entry.description : '',
        path: skillPath,
        installedAt: typeof entry.installedAt === 'string' ? entry.installedAt : nowIso(),
      })
    }
    if (dedup.size > 0) map[providerId] = [...dedup.values()]
  }
  return map
}

function flattenMarketSkills(
  map: Record<string, SessionMarketSkillRef[]> | null | undefined,
): SessionMarketSkillRef[] {
  const result: SessionMarketSkillRef[] = []
  for (const items of Object.values(map ?? {})) {
    for (const item of items) result.push({ ...item })
  }
  return result
}

function toMarketSkillRefs(
  map: Record<string, SessionMarketSkillRef[]> | null | undefined,
): MarketSkillRef[] {
  return flattenMarketSkills(map).map((item) => ({
    slug: item.slug,
    providerId: item.providerId,
    name: item.name,
    displayName: item.displayName,
    description: item.description,
    root: item.path,
  }))
}

function countMarketSkills(
  map: Record<string, SessionMarketSkillRef[]> | null | undefined,
): number {
  let total = 0
  for (const items of Object.values(map ?? {})) total += items.length
  return total
}

function mergedSkills(
  skills: Record<string, SessionSkillPartition> | null | undefined,
): SessionSkillPartition {
  const partitions = Object.entries(skills ?? {})
  if (partitions.length === 1 && partitions[0] !== undefined) return { ...partitions[0][1] }
  const globalNames: string[] = []
  const expertNames: string[] = []
  let selected = false
  for (const [, partition] of partitions) {
    if (partition.globalMode === 'selected') selected = true
    for (const name of partition.globalNames) {
      if (!globalNames.includes(name)) globalNames.push(name)
    }
    for (const name of partition.expertNames) {
      if (!expertNames.includes(name)) expertNames.push(name)
    }
  }
  return { globalMode: selected ? 'selected' : 'all', globalNames, expertNames }
}

function countSkills(skills: Record<string, SessionSkillPartition> | null | undefined): number {
  let total = 0
  for (const partition of Object.values(skills ?? {})) {
    total +=
      (partition.globalMode === 'all' ? 0 : partition.globalNames.length) +
      partition.expertNames.length
  }
  return total
}

function cloneState(state: SessionState): SessionState {
  return {
    schemaVersion: state.schemaVersion,
    sessionId: state.sessionId,
    revision: state.revision,
    activeProviders: state.activeProviders.slice(),
    experts: Object.fromEntries(
      Object.entries(state.experts).map(([key, ref]) => [key, { ...ref }]),
    ),
    skills: Object.fromEntries(
      Object.entries(state.skills).map(([key, partition]) => [
        key,
        {
          globalMode: partition.globalMode,
          globalNames: partition.globalNames.slice(),
          expertNames: partition.expertNames.slice(),
        },
      ]),
    ),
    marketSkills: Object.fromEntries(
      Object.entries(state.marketSkills).map(([key, items]) => [
        key,
        items.map((item) => ({ ...item })),
      ]),
    ),
    enabledConnectors: state.enabledConnectors.slice(),
    enabledConnectorServers: { ...state.enabledConnectorServers },
    disabledConnectors: state.disabledConnectors.slice(),
    updatedAt: state.updatedAt,
  }
}

function restoreState(target: SessionState, snapshot: SessionState): void {
  for (const key of Object.keys(target.experts)) delete target.experts[key]
  for (const key of Object.keys(target.skills)) delete target.skills[key]
  for (const key of Object.keys(target.marketSkills)) delete target.marketSkills[key]
  for (const key of Object.keys(target.enabledConnectorServers)) {
    delete target.enabledConnectorServers[key]
  }
  target.revision = snapshot.revision
  target.activeProviders = snapshot.activeProviders.slice()
  for (const [key, ref] of Object.entries(snapshot.experts)) target.experts[key] = { ...ref }
  for (const [key, partition] of Object.entries(snapshot.skills)) {
    target.skills[key] = {
      globalMode: partition.globalMode,
      globalNames: partition.globalNames.slice(),
      expertNames: partition.expertNames.slice(),
    }
  }
  for (const [key, items] of Object.entries(snapshot.marketSkills)) {
    target.marketSkills[key] = items.map((item) => ({ ...item }))
  }
  target.enabledConnectors = snapshot.enabledConnectors.slice()
  for (const [key, serverName] of Object.entries(snapshot.enabledConnectorServers)) {
    target.enabledConnectorServers[key] = serverName
  }
  target.disabledConnectors = snapshot.disabledConnectors.slice()
  target.updatedAt = snapshot.updatedAt
}

function toFiber(mounted: unknown): SessionFiber {
  if (
    mounted !== null &&
    typeof mounted === 'object' &&
    typeof (mounted as { dispose?: unknown }).dispose === 'function'
  ) {
    return mounted as SessionFiber
  }
  if (typeof mounted === 'function') {
    return { dispose: mounted as Disposer }
  }
  return { dispose: () => undefined }
}

function toGlobalSkillSummary(value: unknown): { name: string; description: string | undefined } {
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    return {
      name: typeof record.name === 'string' ? record.name : String(record.name ?? ''),
      description: typeof record.description === 'string' ? record.description : undefined,
    }
  }
  return { name: '', description: undefined }
}

export class SessionManager {
  ctx: SessionContext
  market: SessionMarketAdapter | undefined
  bundles: SessionBundleAdapter | undefined
  config: SessionManagerConfig
  getViews: () => SessionViewsAdapter | undefined
  sessionsDir: string
  maxSelectedSkills: number
  states: Map<string, SessionState>
  live: Map<string, LiveSessionMount>
  packages: Map<string, ResolvedExpertPackage>
  warnings: Map<string, Map<string, string>>
  queues: Map<string, Promise<unknown>>
  generation: number

  constructor(options: SessionManagerOptions) {
    this.ctx = options.ctx
    this.market = options.market
    this.bundles = options.bundles
    this.config = options.config ?? {}
    // Lazy: the domain views are built after this manager, but only used at
    // request time, so a getter keeps the construction order free.
    this.getViews = typeof options.getViews === 'function' ? options.getViews : () => undefined
    this.sessionsDir = path.join(this.config.dataDir ?? '', 'sessions')
    this.maxSelectedSkills = this.config.maxSelectedSkills ?? 64
    this.states = new Map()
    this.live = new Map()
    this.packages = new Map()
    this.warnings = new Map()
    this.queues = new Map()
    this.generation = 0
  }

  getAgent(sessionId: string): SessionAgent | undefined {
    try {
      return this.ctx.agents?.get?.(sessionId) as SessionAgent | undefined
    } catch {
      return undefined
    }
  }

  listAgents(): SessionAgent[] {
    try {
      const agents = this.ctx.agents?.list?.()
      return Array.isArray(agents) ? (agents as SessionAgent[]) : []
    } catch {
      return []
    }
  }

  defaultState(sessionId: string): SessionState {
    return {
      schemaVersion: SCHEMA_VERSION,
      sessionId,
      revision: 0,
      activeProviders: [],
      experts: {},
      skills: {},
      marketSkills: {},
      enabledConnectors: [],
      enabledConnectorServers: {},
      // 会话级停用的连接器 id（1.1.0）。放在这里而不是连接器自己的库里：
      // 「这次对话不用这个连接器」是会话的属性，换台机器、换个连接器目录都该跟着走。
      disabledConnectors: [],
      updatedAt: nowIso(),
    }
  }

  stateFile(sessionId: string): string {
    return path.join(this.sessionsDir, sha256(sessionId) + '.json')
  }

  async loadState(sessionId: string): Promise<SessionState> {
    const cached = this.states.get(sessionId)
    if (cached !== undefined) return cached
    const stored = await readJson<unknown>(this.stateFile(sessionId))
    const state = this.normalizeState(stored, sessionId)
    this.states.set(sessionId, state)
    return state
  }

  normalizeState(value: unknown, sessionId = ''): SessionState {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return this.defaultState(sessionId)
    }
    const record = value as PlainObject
    return {
      schemaVersion: SCHEMA_VERSION,
      sessionId,
      revision: Number.isFinite(Number(record.revision)) ? Number(record.revision) : 0,
      activeProviders: uniqueStrings(
        Array.isArray(record.activeProviders) ? record.activeProviders : [],
      ).filter((id) => isProviderId(id) && id !== THIRD_PARTY_PROVIDER_ID),
      experts: normalizeExpertsMap(record.experts),
      skills: normalizeSkillsMap(record.skills),
      marketSkills: normalizeMarketSkillsMap(record.marketSkills),
      enabledConnectors: connectorIdList(record.enabledConnectors),
      enabledConnectorServers: normalizeConnectorServerMap(record.enabledConnectorServers),
      disabledConnectors: connectorIdList(record.disabledConnectors),
      updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : nowIso(),
    }
  }

  /** The only writer. Nothing else may touch the sessions directory. */
  async saveState(state: SessionState): Promise<SessionState> {
    state.revision += 1
    state.updatedAt = nowIso()
    await ensureDir(this.sessionsDir)
    await writeJsonAtomic(this.stateFile(state.sessionId), state)
    this.states.set(state.sessionId, state)
    return state
  }

  queue<T>(sessionId: string, task: () => Promise<T> | T): Promise<T> {
    const previous = this.queues.get(sessionId) ?? Promise.resolve()
    const next = previous.then(task, task)
    this.queues.set(
      sessionId,
      next.catch(() => undefined),
    )
    return next
  }

  warn(sessionId: string, providerId: string, message: string): void {
    let bucket = this.warnings.get(sessionId)
    if (bucket === undefined) {
      bucket = new Map()
      this.warnings.set(sessionId, bucket)
    }
    bucket.set(providerId, message)
    this.ctx.logger?.warn?.('bazaar: %s', message)
  }

  clearWarning(sessionId: string, providerId?: string): void {
    const bucket = this.warnings.get(sessionId)
    if (bucket === undefined) return
    if (providerId === undefined) bucket.clear()
    else bucket.delete(providerId)
    if (bucket.size === 0) this.warnings.delete(sessionId)
  }

  warningList(sessionId: string): SessionWarning[] {
    const bucket = this.warnings.get(sessionId)
    if (bucket === undefined) return []
    return [...bucket.entries()].map(([providerId, message]) => ({ providerId, message }))
  }

  packageKey(sessionId: string, providerId: string): string {
    return sessionId + '\u0000' + providerId
  }

  /**
   * Active-library set, read side of the provider registry adaptor.
   *
   * A session that never persisted state answers `undefined`, not `[]`: the
   * registry must tell "the user has not chosen yet" (seed from
   * `defaultProvider`) from "the user chose nothing" (an empty set stays
   * empty, no fallback). Collapsing both into `[]` either resurrects a
   * deselected library or silently swallows a misconfigured defaultProvider.
   */
  async readActive(sessionId: unknown): Promise<string[] | undefined> {
    if (typeof sessionId !== 'string' || sessionId === '') return []
    try {
      const cached = this.states.get(sessionId)
      if (cached !== undefined) {
        // revision === 0 说明只是只读 loadState() 构造的默认空态，从未落盘写入过；
        // 绝不能把它当成「用户显式清空过 []」，否则并发的 /state 请求会把新会话的自动激活截断。
        if (cached.revision === 0 && existsSync(this.stateFile(sessionId)) === false) {
          return undefined
        }
        return cached.activeProviders.filter((id) => id !== THIRD_PARTY_PROVIDER_ID)
      }
      if (existsSync(this.stateFile(sessionId)) === false) return undefined
      const state = await this.loadState(sessionId)
      return state.activeProviders.filter((id) => id !== THIRD_PARTY_PROVIDER_ID)
    } catch {
      return []
    }
  }

  /** Active-library set, write side of the provider registry adaptor. */
  writeActive(
    sessionId: string,
    providerIds: unknown,
  ): Promise<OkEnvelope<{ sessionId: string; activeProviders: string[] }>> {
    return this.queue(sessionId, async () => {
      const state = await this.loadState(sessionId)
      state.activeProviders = uniqueStrings(Array.isArray(providerIds) ? providerIds : []).filter(
        (id) => id !== THIRD_PARTY_PROVIDER_ID,
      )
      await this.saveState(state)
      return ok({ sessionId, activeProviders: state.activeProviders.slice() })
    })
  }

  /**
   * 会话级停用的连接器 id（1.1.0）。
   *
   * 读侧沿用 `readActive` 的同一套语义：**从未落盘**的会话答 `[]`（而不是
   * `undefined`）——连接器门控只需要「这次会话该 deny 谁」，空集就是「都不 deny」，
   * 不存在「用户还没选」这种中间态。一个从没碰过连接器开关的新会话，
   * 与一个明确把所有连接器都打开的会话，在门控上本来就该完全一样。
   */
  async readDisabledConnectors(sessionId: unknown): Promise<string[]> {
    if (typeof sessionId !== 'string' || sessionId === '') return []
    try {
      const state = await this.loadState(sessionId)
      return state.disabledConnectors.slice()
    } catch {
      return []
    }
  }

  /**
   * 写侧：整表替换。
   *
   * 不做「加一项 / 删一项」的增量接口——调用方（连接器门控）本来就持有完整集合，
   * 增量接口只会多出「两端各算一次、结果不一致」的机会。
   */
  writeDisabledConnectors(
    sessionId: unknown,
    connectorIds: unknown,
  ): Promise<OkEnvelope<{ sessionId: string; disabledConnectors: string[] }> | FailEnvelope> {
    const queueKey = typeof sessionId === 'string' ? sessionId : ''
    return this.queue(queueKey, async () => {
      if (typeof sessionId !== 'string' || sessionId === '') {
        return fail(CODES.PARAM_INVALID, 'sessionId 不能为空', { field: 'sessionId' })
      }
      const state = await this.loadState(sessionId)
      state.disabledConnectors = connectorIdList(connectorIds)
      await this.saveState(state)
      return ok({ sessionId, disabledConnectors: state.disabledConnectors.slice() })
    })
  }

  async readEnabledConnectors(
    sessionId: unknown,
  ): Promise<{ ids: string[]; servers: Record<string, string> }> {
    if (typeof sessionId !== 'string' || sessionId === '') return { ids: [], servers: {} }
    try {
      const state = await this.loadState(sessionId)
      return {
        ids: state.enabledConnectors.slice(),
        servers: { ...state.enabledConnectorServers },
      }
    } catch {
      return { ids: [], servers: {} }
    }
  }

  writeEnabledConnectors(
    sessionId: unknown,
    connectorIds: unknown,
    servers?: unknown,
  ): Promise<
    | OkEnvelope<{
        sessionId: string
        enabledConnectors: string[]
        enabledConnectorServers: Record<string, string>
      }>
    | FailEnvelope
  > {
    const queueKey = typeof sessionId === 'string' ? sessionId : ''
    return this.queue(queueKey, async () => {
      if (typeof sessionId !== 'string' || sessionId === '') {
        return fail(CODES.PARAM_INVALID, 'sessionId 不能为空', { field: 'sessionId' })
      }
      const state = await this.loadState(sessionId)
      const ids = connectorIdList(connectorIds)
      const idSet = new Set(ids)
      const normalizedServers = normalizeConnectorServerMap(servers)
      const keptServers: Record<string, string> = {}
      for (const [id, serverName] of Object.entries(normalizedServers)) {
        if (idSet.has(id)) keptServers[id] = serverName
      }
      state.enabledConnectors = ids
      state.enabledConnectorServers = keptServers
      await this.saveState(state)
      return ok({
        sessionId,
        enabledConnectors: state.enabledConnectors.slice(),
        enabledConnectorServers: { ...state.enabledConnectorServers },
      })
    })
  }

  skillsCacheDir(providerId: string): string | undefined {
    const base = typeof this.config.dataDir === 'string' ? this.config.dataDir.trim() : ''
    if (base === '' || !isProviderId(providerId)) return undefined
    return path.join(base, 'skills', providerId)
  }

  needsMount(state: SessionState): boolean {
    return (
      Object.keys(state.experts).length > 0 ||
      countMarketSkills(state.marketSkills) > 0 ||
      mergedSkills(state.skills).globalMode === 'selected'
    )
  }

  async listMarketSkills(sessionId: unknown): Promise<SessionMarketSkillRef[]> {
    if (typeof sessionId !== 'string' || sessionId === '') return []
    const state = await this.loadState(sessionId)
    return flattenMarketSkills(state.marketSkills)
  }

  enableMarketSkill(
    sessionId: string,
    providerId: string,
    input: {
      slug: string
      skillId?: string
      name?: string
      displayName?: string
      description?: string
      path: string
    },
  ): Promise<SessionView> {
    return this.queue(sessionId, async () => {
      if (!isProviderId(providerId)) {
        throw codedError(CODES.PARAM_INVALID, 'providerId 非法：' + JSON.stringify(providerId), {
          field: 'providerId',
        })
      }
      const slug = input.slug.trim()
      const skillPath = input.path.trim()
      if (slug === '' || skillPath === '') {
        throw codedError(CODES.PARAM_INVALID, 'enableMarketSkill 需要有效的 slug 与 path')
      }
      const state = await this.loadState(sessionId)
      const list = state.marketSkills[providerId] ?? []
      const next: SessionMarketSkillRef = {
        slug,
        providerId,
        ...(typeof input.skillId === 'string' && input.skillId.trim() !== ''
          ? { skillId: input.skillId.trim() }
          : {}),
        name: typeof input.name === 'string' && input.name.trim() !== '' ? input.name.trim() : slug,
        displayName:
          typeof input.displayName === 'string' && input.displayName.trim() !== ''
            ? input.displayName.trim()
            : typeof input.name === 'string' && input.name.trim() !== ''
              ? input.name.trim()
              : slug,
        description: typeof input.description === 'string' ? input.description : '',
        path: skillPath,
        installedAt: nowIso(),
      }
      const existingIndex = list.findIndex((item) => item.slug === slug)
      if (existingIndex >= 0) list[existingIndex] = next
      else list.push(next)
      state.marketSkills[providerId] = list
      if (providerId !== THIRD_PARTY_PROVIDER_ID && !state.activeProviders.includes(providerId)) {
        state.activeProviders.push(providerId)
      }
      await this.saveState(state)
      const live = this.live.get(sessionId)
      if (live !== undefined) {
        live.refresh?.()
      } else {
        const agent = this.getAgent(sessionId)
        if (agent !== undefined) {
          await this.mount(agent, state).catch((error: unknown) => {
            this.ctx.logger?.warn?.('bazaar: mount market skill failed: %s', String(error))
          })
        }
      }
      return this.view(sessionId)
    })
  }

  disableMarketSkill(
    sessionId: string,
    providerId: string | undefined,
    slug: string,
  ): Promise<{ removed: boolean; slug: string; providerId: string | null }> {
    return this.queue(sessionId, async () => {
      const targetSlug = slug.trim()
      if (targetSlug === '')
        return { removed: false, slug: targetSlug, providerId: providerId ?? null }
      const state = await this.loadState(sessionId)
      let removed = false
      let matchedProvider: string | null = providerId ?? null
      const keys =
        providerId !== undefined && providerId !== ''
          ? [providerId]
          : Object.keys(state.marketSkills)
      for (const key of keys) {
        const current = state.marketSkills[key]
        if (current === undefined) continue
        const filtered = current.filter((item) => item.slug !== targetSlug)
        if (filtered.length !== current.length) {
          removed = true
          matchedProvider = key
          if (filtered.length === 0) delete state.marketSkills[key]
          else state.marketSkills[key] = filtered
        }
      }
      if (removed) {
        await this.saveState(state)
        const live = this.live.get(sessionId)
        if (live !== undefined) {
          if (this.needsMount(state)) live.refresh?.()
          else await this.disposeLive(sessionId)
        }
      }
      return { removed, slug: targetSlug, providerId: matchedProvider }
    })
  }

  /** Registry hook: drop every trace of one library, keep the others intact. */
  async clearProvider(
    providerId: unknown,
  ): Promise<OkEnvelope<{ providerId: string; cleared: number }> | FailEnvelope> {
    if (!isProviderId(providerId)) {
      return fail(CODES.PARAM_INVALID, 'providerId 非法：' + JSON.stringify(providerId), {
        field: 'providerId',
      })
    }
    const sessions = new Set([...this.states.keys(), ...this.live.keys(), ...this.warnings.keys()])
    let cleared = 0
    for (const sessionId of sessions) {
      const touched = await this.queue(sessionId, async () => {
        const state = await this.loadState(sessionId)
        const hadExpert = Object.hasOwn(state.experts, providerId)
        const hadSkills = Object.hasOwn(state.skills, providerId)
        const hadMarketSkills = Object.hasOwn(state.marketSkills, providerId)
        const hadActive = state.activeProviders.includes(providerId)
        if (!hadExpert && !hadSkills && !hadMarketSkills && !hadActive) return false
        delete state.experts[providerId]
        delete state.skills[providerId]
        delete state.marketSkills[providerId]
        state.activeProviders = state.activeProviders.filter((id) => id !== providerId)
        this.packages.delete(this.packageKey(sessionId, providerId))
        this.clearWarning(sessionId, providerId)
        await this.saveState(state)
        return true
      })
      if (touched !== true) continue
      cleared += 1
      if (!this.live.has(sessionId)) continue
      const state = await this.loadState(sessionId)
      await this.disposeLive(sessionId).catch(() => undefined)
      const agent = this.getAgent(sessionId)
      if (agent !== undefined && this.needsMount(state)) {
        await this.mount(agent, state).catch((error: unknown) => {
          this.ctx.logger?.warn?.('bazaar: remount after unregister failed: %s', String(error))
        })
      }
    }
    return ok({ providerId, cleared })
  }

  /**
   * Resolve the library a request targets.
   *
   * An explicit id wins and is validated on its own. Without one we only
   * accept an unambiguous session: exactly one active library. Everything
   * else is a caller error, because guessing would write into someone else's
   * partition.
   */
  requireProviderId(state: SessionState, explicit?: unknown): string {
    const wanted = typeof explicit === 'string' ? explicit.trim() : ''
    if (wanted !== '') {
      if (!isProviderId(wanted)) {
        throw codedError(CODES.PARAM_INVALID, 'providerId 非法：' + JSON.stringify(explicit), {
          field: 'providerId',
        })
      }
      return wanted
    }
    const active = state.activeProviders
    if (active.length === 1 && active[0] !== undefined) return active[0]
    if (active.length === 0) {
      throw codedError(
        CODES.PROVIDER_REQUIRED,
        '尚未选择专家库：请在会话面板勾选一家库，或调用时传 provider 参数（providers 动作可列举当前集合）',
        { field: 'providerId' },
      )
    }
    throw codedError(
      CODES.PROVIDER_REQUIRED,
      '当前会话有 ' + active.length + ' 个活跃专家库，无法代为选择：请传 provider 参数',
      { field: 'providerId', activeProviders: active.slice() },
    )
  }

  /**
   * Resolve one expert entry and the payload used to mount it.
   *
   * The listing/detail layer already knows how to talk to every provider, so
   * we go through it when it is wired; the market/bundle pair stays as the
   * built-in provider's bundle expander (prompt text and shipped skills).
   */
  async resolveEntry(providerId: string, expertId: string): Promise<ResolvedExpertPackage> {
    const views = this.getViews()
    if (views !== undefined) {
      const detail = await views.getExpert({ providerId, id: expertId })
      if (detail.ok !== true) {
        // 本地包先于「查不到」：市场快照只收录上架条目，用户把专家下载到本地插件目录之后
        // 完全可能离线使用。门户不可达或快照里没有这个 id，都不等于本机没有这个专家。
        // packageFor 对内置库走 bundles.ensure，其中的 findLocal 会直接命中本地目录。
        const local = await this.findLocalEntry(providerId, expertId)
        if (local !== undefined) {
          return { item: local, pkg: await this.packageFor(providerId, local) }
        }
        throw codedError(detail.code ?? CODES.PROVIDER_THROWN, detail.message ?? '专家详情不可用', {
          providerId,
          expertId,
        })
      }
      if (!isPlainRecord(detail.item)) {
        throw codedError(CODES.EXPERT_NOT_FOUND, '专家详情不可用', { providerId, expertId })
      }
      const item = detail.item as ResolvedExpertItem
      return { item, pkg: await this.packageFor(providerId, item) }
    }
    if (this.bundles === undefined) {
      throw new Error('bazaar: bundle store is not configured')
    }
    const resolved = await this.resolveExpert(expertId)
    return { item: resolved.expert, pkg: await this.bundles.ensure(resolved.expert) }
  }

  /**
   * Look an expert up in the local plugin directories of the built-in provider.
   *
   * Only the built-in provider has local roots; a third-party provider owns its
   * own storage and must answer through getExpert. Returns undefined when the
   * id is not on disk, so the caller keeps the original market error.
   */
  async findLocalEntry(
    providerId: string,
    expertId: unknown,
  ): Promise<LocalExpertRecord | undefined> {
    const builtin =
      typeof this.config.providerId === 'string' ? this.config.providerId : 'workbuddy'
    if (providerId !== builtin || this.bundles === undefined) return undefined
    const needle = String(expertId ?? '')
      .trim()
      .toLowerCase()
    if (needle === '') return undefined
    const locals = await this.bundles.listLocal()
    return locals.find((item) => {
      return [item.id, item.plugin, item.agentName]
        .filter((value): value is string => typeof value === 'string' && value !== '')
        .some((value) => value.toLowerCase() === needle)
    })
  }

  /**
   * Expand one provider entry into prompt text and skills.
   *
   * Only the built-in provider ships a downloadable bundle; a provider that
   * hands out its instructions inline (the example provider does) is mounted
   * from what it returned.
   */
  async packageFor(providerId: string, item: ResolvedExpertItem): Promise<SessionExpertPackage> {
    const builtin =
      typeof this.config.providerId === 'string' ? this.config.providerId : 'workbuddy'
    if (providerId === builtin && this.bundles !== undefined) {
      const pkg = await this.bundles.ensure(item)
      return {
        version: pkg.version,
        displayName: pkg.displayName ?? item.displayName,
        root: pkg.root,
        prompt: pkg.prompt,
        skills: Array.isArray(pkg.skills) ? pkg.skills : [],
        source: pkg.source,
      }
    }
    const prompt = typeof item.prompt === 'string' ? item.prompt : ''
    return {
      version: item.version,
      displayName: item.displayName,
      root: typeof item.root === 'string' && item.root !== '' ? item.root : '',
      prompt,
      skills: Array.isArray(item.skills) ? item.skills : [],
      source: typeof item.source === 'string' ? item.source : providerId,
    }
  }

  async resolveExpert(idOrPlugin: unknown): Promise<ResolvedMarketExpert> {
    const needle = typeof idOrPlugin === 'string' ? idOrPlugin.trim() : ''
    if (needle !== '' && !needle.startsWith('ex_') && this.bundles !== undefined) {
      const installed = await this.bundles.listLocal().catch((): LocalExpertRecord[] => [])
      const hit = installed.find((item) =>
        [item.id, item.plugin, item.agentName].some(
          (value) => String(value ?? '').toLowerCase() === needle.toLowerCase(),
        ),
      )
      if (hit !== undefined) return { expert: hit, stale: false, marketSource: 'local' }
    }
    if (this.market === undefined) {
      throw new Error('bazaar: market client is not configured')
    }
    try {
      return await this.market.getExpert(needle)
    } catch (error) {
      const local =
        this.bundles !== undefined
          ? await this.bundles.findLocal({ id: needle, plugin: needle, agentName: needle })
          : undefined
      if (local === undefined) throw error
      return {
        expert: { id: needle, plugin: needle, agentName: needle, displayName: needle },
        marketSource: 'local',
        stale: false,
      }
    }
  }

  /**
   * Select one expert inside one library's partition.
   *
   * `options.providerId` is the explicit library; without it the session must
   * have exactly one active library. A library that is not in the active set
   * is refused instead of silently activated, and a library that is not
   * selected yet becomes active together with its first expert.
   */
  selectExpert(
    sessionId: string,
    expertId: unknown,
    options?: string | SessionSelectOptions,
  ): Promise<SessionView> {
    const explicit = typeof options === 'string' ? options : options?.providerId
    return this.queue(sessionId, async () => {
      const state = await this.loadState(sessionId)
      const before = cloneState(state)
      const providerId = this.requireProviderId(state, explicit)
      if (state.activeProviders.length > 0 && !state.activeProviders.includes(providerId)) {
        throw codedError(
          CODES.PROVIDER_REQUIRED,
          'provider ' +
            providerId +
            ' 不在本会话的活跃集里（当前：' +
            state.activeProviders.join(', ') +
            '）：请先在面板勾选该库',
          { field: 'providerId', providerId, activeProviders: state.activeProviders.slice() },
        )
      }
      const needle = typeof expertId === 'string' ? expertId.trim() : ''
      if (needle === '') {
        throw codedError(CODES.PARAM_INVALID, 'expertId 不能为空', { field: 'expertId' })
      }
      const { item, pkg } = await this.resolveEntry(providerId, needle)
      const partition = state.skills[providerId] ?? defaultSkills()
      const expertNames = (Array.isArray(pkg.skills) ? pkg.skills : [])
        .map((skill) => skill.name)
        .filter((name): name is string => typeof name === 'string' && name !== '')
        .slice(0, this.maxSelectedSkills)
      const prompt = typeof pkg.prompt === 'string' ? pkg.prompt : ''
      const resolvedId = item.id ?? needle
      state.experts[providerId] = {
        id: resolvedId,
        plugin: item.plugin ?? item.agentName ?? resolvedId,
        version: pkg.version ?? item.version,
        displayName: displayNameOf({
          displayName: pkg.displayName ?? item.displayName,
          id: resolvedId,
        }),
        root: pkg.root,
        source: pkg.source,
        promptChars: prompt.length,
        promptTruncated: false,
      }
      state.skills[providerId] = {
        globalMode: partition.globalMode,
        globalNames: partition.globalNames.slice(),
        expertNames,
      }
      if (!state.activeProviders.includes(providerId)) state.activeProviders.push(providerId)
      this.packages.set(this.packageKey(sessionId, providerId), { item, pkg })
      const agent = this.getAgent(sessionId)
      if (agent !== undefined) {
        try {
          await this.mount(agent, state)
        } catch (error) {
          restoreState(state, before)
          this.packages.delete(this.packageKey(sessionId, providerId))
          throw error
        }
      }
      await this.saveState(state)
      this.clearWarning(sessionId, providerId)
      return this.view(sessionId)
    })
  }

  /** Drop every selection of this session and unmount the child plugin. */
  clear(sessionId: string, options: SessionClearOptions = {}): Promise<SessionView> {
    return this.queue(sessionId, async () => {
      const state = await this.loadState(sessionId)
      await this.disposeLive(sessionId)
      if (options?.keepActive !== true) {
        state.activeProviders = []
        state.marketSkills = {}
      }
      state.experts = {}
      state.skills = {}
      for (const key of [...this.packages.keys()]) {
        if (key.startsWith(sessionId + '\u0000')) this.packages.delete(key)
      }
      await this.saveState(state)
      this.clearWarning(sessionId)
      if (this.needsMount(state)) {
        const agent = this.getAgent(sessionId)
        if (agent !== undefined) {
          await this.mount(agent, state).catch((error: unknown) => {
            this.ctx.logger?.warn?.(
              'bazaar: remount market skills after clear failed: %s',
              String(error),
            )
          })
        }
      }
      return this.view(sessionId)
    })
  }

  /**
   * Patch the skill scope of one library's partition.
   *
   * `patch.providerId` selects the library; without it the session must have
   * exactly one active library, so a scope change can never leak across
   * partitions.
   */
  setSkills(
    sessionId: string,
    patch?: SetSkillsPatch,
    options?: string | SessionSelectOptions,
  ): Promise<SessionView> {
    const explicit =
      patch?.providerId ?? (typeof options === 'string' ? options : options?.providerId)
    return this.queue(sessionId, async () => {
      const state = await this.loadState(sessionId)
      const providerId = this.requireProviderId(state, explicit)
      const current = state.skills[providerId] ?? defaultSkills()
      const mode: GlobalSkillMode =
        patch?.globalMode === 'selected'
          ? 'selected'
          : patch?.globalMode === 'all'
            ? 'all'
            : current.globalMode
      const globalNames = Array.isArray(patch?.globalNames)
        ? uniqueStrings(patch.globalNames).slice(0, this.maxSelectedSkills)
        : current.globalNames.slice()
      const expertNames = Array.isArray(patch?.expertNames)
        ? uniqueStrings(patch.expertNames).slice(0, this.maxSelectedSkills)
        : current.expertNames.slice()
      // Mutate the partition in place: a mounted child plugin holds this very
      // object as its live partition, so replacing it would leave that provider
      // reading a stale copy while the panel shows the new scope.
      const partition = state.skills[providerId]
      if (partition === undefined) {
        state.skills[providerId] = { globalMode: mode, globalNames, expertNames }
      } else {
        partition.globalMode = mode
        partition.globalNames = globalNames
        partition.expertNames = expertNames
      }
      if (!state.activeProviders.includes(providerId)) state.activeProviders.push(providerId)
      await this.saveState(state)
      this.live.get(sessionId)?.refresh?.()
      return this.view(sessionId)
    })
  }

  /**
   * Mount the child plugin with every selected library at once.
   *
   * The new fiber is registered before the old one is disposed, and every
   * registered name carries the generation suffix, so the switch is atomic from
   * the model's point of view.
   */
  async mount(agent: SessionAgent, state: SessionState): Promise<void> {
    const sessionId = agent.id
    const generation = String(++this.generation)
    const entries: MountedExpertEntry[] = []
    for (const [providerId, ref] of Object.entries(state.experts)) {
      const cached = this.packages.get(this.packageKey(sessionId, providerId))
      let pkg = cached?.pkg
      if (pkg === undefined) {
        try {
          // The persisted expert entry only carries identity/prompt length. Re-resolve
          // through the provider so a restarted process restores the prompt and skill
          // metadata for every library, not only the built-in bundle-backed one.
          const resolved = await this.resolveEntry(providerId, ref.id)
          pkg = resolved.pkg
          this.packages.set(this.packageKey(sessionId, providerId), {
            item: resolved.item,
            pkg,
          })
        } catch (error) {
          this.warn(
            sessionId,
            providerId,
            'expert "' +
              (ref.displayName ?? ref.id) +
              '" of provider ' +
              providerId +
              ' could not be restored: ' +
              messageOf(error),
          )
          continue
        }
      }
      // The partition must live in the state map: the child plugin keeps the
      // reference and later scope edits mutate that same object.
      let partition = state.skills[providerId]
      if (partition === undefined) {
        partition = defaultSkills()
        state.skills[providerId] = partition
      }
      entries.push({
        providerId,
        expert: ref,
        prompt: typeof pkg.prompt === 'string' ? pkg.prompt : '',
        expertSkills: Array.isArray(pkg.skills) ? pkg.skills : [],
        partition,
      })
    }
    const readyBox: { handle: SessionPluginReadyHandle | undefined } = { handle: undefined }
    const pluginFn = agent.ctx?.plugin
    if (typeof pluginFn !== 'function') {
      throw new Error('bazaar: agent context does not support child plugins')
    }
    const mounted = await pluginFn.call(agent.ctx, SessionExpertPlugin, {
      state,
      experts: entries,
      marketSkills: () => toMarketSkillRefs(state.marketSkills),
      // A thunk, not a snapshot: the merged scope changes on every panel edit
      // while the plugin keeps running, and the provider must see the new one.
      selection: () => mergedSkills(state.skills),
      globalSkills: this.ctx.skills,
      generation,
      onReady(handle: SessionPluginReadyHandle) {
        readyBox.handle = handle
      },
    })
    const fiber = toFiber(mounted)
    const previous = this.live.get(sessionId)
    this.live.set(sessionId, {
      fiber,
      state,
      entries,
      refresh:
        typeof readyBox.handle?.refreshSkills === 'function'
          ? readyBox.handle.refreshSkills
          : undefined,
      generation,
    })
    if (previous !== undefined) {
      try {
        await previous.fiber.dispose()
      } catch (error) {
        this.ctx.logger?.warn?.('bazaar: previous fiber dispose failed: %s', String(error))
      }
    }
  }

  async disposeLive(sessionId: string): Promise<void> {
    const live = this.live.get(sessionId)
    if (live === undefined) return
    this.live.delete(sessionId)
    await live.fiber.dispose()
  }

  view(sessionId: string): SessionView {
    const state = this.states.get(sessionId) ?? this.defaultState(sessionId)
    const live = this.live.get(sessionId)
    const experts: SessionExpertView[] = Object.entries(state.experts).map(([providerId, ref]) => ({
      providerId,
      ...ref,
    }))
    const skillsByProvider: SessionSkillsByProviderView[] = Object.entries(state.skills).map(
      ([providerId, partition]) => ({
        providerId,
        globalMode: partition.globalMode,
        globalNames: partition.globalNames.slice(),
        expertNames: partition.expertNames.slice(),
      }),
    )
    const warnings = this.warningList(sessionId)
    return {
      sessionId,
      revision: state.revision,
      applied: live !== undefined,
      activeProviders: state.activeProviders.slice(),
      experts,
      expert: experts.length === 1 ? (experts[0] ?? null) : null,
      skills: mergedSkills(state.skills),
      skillsByProvider,
      marketSkills: flattenMarketSkills(state.marketSkills),
      skillCount: countSkills(state.skills),
      warning: warnings.length === 0 ? null : warnings.map((item) => item.message).join('; '),
      warnings,
    }
  }

  async listSkills(
    sessionId: string,
    options?: string | SessionSelectOptions,
  ): Promise<SessionSkillsListResult> {
    const agent = this.getAgent(sessionId)
    if (agent === undefined) throw new Error('session is not live: ' + sessionId)
    const state = await this.loadState(sessionId)
    const live = this.live.get(sessionId)
    const cwd = agent.session?.header?.cwd ?? process.cwd()
    const skillsSvc = this.ctx.skills
    if (skillsSvc === undefined || typeof skillsSvc.list !== 'function') {
      throw new Error('bazaar: host skills service is unavailable')
    }
    const rawGlobal = await skillsSvc.list({ cwd, scope: undefined })
    const global = Array.isArray(rawGlobal) ? rawGlobal.map(toGlobalSkillSummary) : []
    const merged = mergedSkills(state.skills)
    const explicit = typeof options === 'string' ? options : options?.providerId
    const providerIds =
      explicit !== undefined && explicit !== ''
        ? [this.requireProviderId(state, explicit)]
        : Object.keys(state.experts)
    return {
      globalMode: merged.globalMode,
      global: global.map((skill) => ({
        name: skill.name,
        description: skill.description,
        enabled: merged.globalMode === 'all' || merged.globalNames.includes(skill.name),
      })),
      expert: this.expertSkillList(live, state, providerIds),
      providers: this.providerSkillList(live, state),
    }
  }

  expertSkillList(
    live: LiveSessionMount | undefined,
    state: SessionState,
    providerIds: string[],
  ): SessionExpertSkillRow[] {
    const rows: SessionExpertSkillRow[] = []
    for (const entry of live?.entries ?? []) {
      if (!providerIds.includes(entry.providerId)) continue
      const partition = state.skills[entry.providerId] ?? defaultSkills()
      for (const skill of entry.expertSkills) {
        rows.push({
          name: skill.name,
          description: skill.description,
          providerId: entry.providerId,
          enabled: partition.expertNames.includes(skill.name),
        })
      }
    }
    return rows
  }

  providerSkillList(
    live: LiveSessionMount | undefined,
    state: SessionState,
  ): SessionProviderSkillRow[] {
    return Object.keys(state.experts).map((providerId) => {
      const entry = (live?.entries ?? []).find((candidate) => candidate.providerId === providerId)
      const partition = state.skills[providerId] ?? defaultSkills()
      return {
        providerId,
        displayName: state.experts[providerId]?.displayName ?? providerId,
        globalMode: partition.globalMode,
        globalNames: partition.globalNames.slice(),
        expertNames: partition.expertNames.slice(),
        skills: (entry?.expertSkills ?? []).map((skill) => ({
          name: skill.name,
          description: skill.description,
          enabled: partition.expertNames.includes(skill.name),
        })),
      }
    })
  }

  /**
   * Read-only snapshot for the composer panel.
   *
   * Unlike `listSkills`, this works before the session has an Agent: a blank
   * conversation can open the panel, pick an expert and toggle global skills.
   */
  async panelState(sessionId: string): Promise<SessionPanelState> {
    const state = await this.loadState(sessionId)
    const live = this.live.get(sessionId)
    const agent = this.getAgent(sessionId)
    const cwd = agent?.session?.header?.cwd ?? process.cwd()
    const merged = mergedSkills(state.skills)
    let global: Array<{ name: string; description: string | undefined }> = []
    try {
      const rawGlobal =
        typeof this.ctx.skills?.list === 'function'
          ? await this.ctx.skills.list({ cwd, scope: undefined })
          : []
      global = Array.isArray(rawGlobal) ? rawGlobal.map(toGlobalSkillSummary) : []
    } catch {
      global = []
    }
    return {
      ...this.view(sessionId),
      globalSkills: global.map((skill) => ({
        name: skill.name,
        description: skill.description,
        enabled: merged.globalMode === 'all' || merged.globalNames.includes(skill.name),
      })),
      expertSkills: this.expertSkillList(live, state, Object.keys(state.experts)),
    }
  }

  async onAgentCreated(agent: SessionAgent): Promise<void> {
    return this.queue(agent.id, async () => {
      const state = await this.loadState(agent.id)
      if (!this.needsMount(state)) return
      await this.mount(agent, state)
    })
  }

  onAgentDisposed(sessionId: string): void {
    const live = this.live.get(sessionId)
    if (live !== undefined) {
      this.live.delete(sessionId)
      void Promise.resolve(live.fiber.dispose()).catch(() => undefined)
    }
  }

  async reconcile(): Promise<void> {
    for (const agent of this.listAgents()) {
      if (!this.live.has(agent.id)) {
        await this.onAgentCreated(agent).catch(() => undefined)
      }
    }
  }

  async disposeAll(): Promise<void> {
    const entries = [...this.live.values()]
    this.live.clear()
    for (const entry of entries) {
      try {
        await entry.fiber.dispose()
      } catch {
        continue
      }
    }
  }
}

function displayNameOf(expert: { displayName?: unknown; id?: unknown }): string {
  const value = expert.displayName
  if (typeof value === 'string') return value
  if (value !== null && typeof value === 'object') {
    const localized = value as Record<string, unknown>
    const picked = localized.zh ?? localized.en ?? expert.id
    return typeof picked === 'string' ? picked : String(picked ?? '')
  }
  return typeof expert.id === 'string' ? expert.id : String(expert.id ?? '')
}

function uniqueStrings(values: readonly unknown[]): string[] {
  return [
    ...new Set(values.filter((item): item is string => typeof item === 'string' && item !== '')),
  ]
}

/**
 * 会话停用连接器 id 列表的归一（1.1.0）。
 *
 * 刻意**不**套 `isProviderId`：连接器 id 的字符面比 providerId 宽得多，
 * 上游目录里就有 `qq-mail`、`tdx-connector` 这类带连字符的取值。
 * 只做四件事：非字符串丢掉、空串丢掉、纯空白丢掉、去重后限量。
 * 限量是防御性的——这个数组只该有几十项，几万项说明有人在拿它当存储用。
 */
function connectorIdList(value: unknown): string[] {
  const list = Array.isArray(value) ? value : []
  return uniqueStrings(list.map((item) => (typeof item === 'string' ? item.trim() : item))).slice(
    0,
    500,
  )
}

function normalizeConnectorServerMap(value: unknown): Record<string, string> {
  if (!isPlainRecord(value)) return {}
  const out: Record<string, string> = {}
  let count = 0
  for (const [key, raw] of Object.entries(value)) {
    const id = key.trim()
    const serverName = typeof raw === 'string' ? raw.trim() : ''
    if (id === '' || serverName === '') continue
    out[id] = serverName
    count += 1
    if (count >= 500) break
  }
  return out
}
