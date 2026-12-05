/**
 * src/core/connectors.ts — 连接器注册表、连接动作与会话级工具门控。
 *
 * 这一版把连接器管理对齐到 WorkBuddy 的数据模型（逆向结论见
 * docs/workbuddy-connector-reverse-engineering.md）：
 *
 *   配置（config）  连接器的静态描述：id / 名称 / 图标 / 认证方式 / server 列表。
 *   状态（state）   运行时视图：bound / enabled / connected / connecting / pending /
 *                   reason / tools。UI 只读状态，不读配置去推断。
 *   动作（action）  connect / repairConnect / reauthorize / disconnect / unbind /
 *                   cancelConnect / updateHeaders / updateEnv。同一条连接单飞。
 *
 * 两个来源（source）：
 *   catalog  来自本机 `storages/mcp_connector.json` 的连接器目录。真正落地靠把
 *            server 写进 profile 的 cordis patch 层，由宿主的
 *            `@deepseek-ai/dsh-mcp-client` 去连（见 src/core/mcp-patch.ts）。
 *   plugin   已装在本 profile 的 DSH 连接器插件，工具已经由宿主注册过，只需按会话
 *            决定可见性。
 *
 * 会话门控走 `tools.restrict({ deny })`——和 `dsh-windows-mcp` 的 Computer Use
 * 开关同一机制，只在当前 agent 的工具视图上收窄，不改全局注册。
 */

import { existsSync, promises as fs } from 'node:fs'
import path from 'node:path'

import type { Disposer, LoggerLike, PlainObject } from '../types/common.js'
import type { HostContext } from '../types/dsh-host.js'
import {
  connectorUiUrl as connectorUiUrlFor,
  createOperationRegistry,
  credentialFieldsOf,
  credentialsRequired,
  credentialsSatisfied,
  detectConnectorUiDeepLink,
  normalizeConnectResult,
  oauthHandoffAction,
  tokenConfigAction,
} from './connector-flow.js'
import type { NormalizedConnectResult, OAuthHandoffAction } from './connector-flow.js'
import {
  MCP_PREFIX,
  authOf,
  connectorToolOwner,
  findProfileDir,
  isConnectorPackage,
  mcpPrefixOf,
  nowMs,
  packageRootFromModuleUrl,
  plainStringMap,
  readSharedConnectorState,
  scanPackageLib,
  serverNameOf,
  toolNamesForPrefix,
} from './connectors-shared.js'
import type {
  ConnectorAuthSpec,
  ConnectorPackageJson,
  SharedConnectorState,
} from './connectors-shared.js'
import {
  removeMcpServer,
  setMcpDisabled,
  upsertMcpServers,
  validateServerName,
} from './mcp-patch.js'
import type { McpServerSpec } from './mcp-patch.js'
import { createPatchWriter } from './patch-writer.js'
import { messageOf, renameWithRetry, resolveDshHome } from './util.js'

const PLUGIN_CACHE_TTL_MS = 60 * 1000
const CATALOG_CACHE_TTL_MS = 10 * 60 * 1000
const DEFAULT_PROBE_TIMEOUT_MS = 8000
const DEFAULT_PROBE_INTERVAL_MS = 250
const PATCH_FILE = 'cordis.patch.yml'
const STORE_FILE = 'connectors.json'
/** 对方存储（mcp_connector.json + grant journal）的读取缓存：134 条状态共用一次读盘。 */
const SHARED_STATE_TTL_MS = 5000
/** 管理页深链能力的探测缓存：升级 `dsh-mcp-connector` 后一分钟内自动生效。 */
const UI_CAPABILITY_TTL_MS = 60 * 1000
/** `handoff()` 里"不要深链"的哨兵值，与真实参数名区分开。 */
const DEEP_LINK_PARAM_OFF = '\u0000off'

export interface ConnectorToolDefinition {
  name: string
  description?: string | null
  [key: string]: unknown
}

export interface ConnectorToolsServiceLike {
  definitions?: () => readonly unknown[]
  schemas?: () => readonly unknown[]
  restrict?: (options: { deny?: string[]; allow?: string[] }) => Disposer | void
}

export interface ConnectorAgentContextLike {
  get?: (name: string) => unknown
  tools?: ConnectorToolsServiceLike
}

export interface ConnectorAgentLike {
  id?: string
  ctx?: ConnectorAgentContextLike
  [key: string]: unknown
}

export interface ConnectorControllerContext {
  logger?: LoggerLike
  tools?: ConnectorToolsServiceLike
  get?: (name: string) => unknown
  inject?: (
    deps: readonly string[],
    callback: (scoped: { tools?: ConnectorToolsServiceLike }) => void | Disposer,
  ) => Disposer | void
  on?: (event: string, listener: (...args: unknown[]) => unknown) => Disposer | void
}

export interface ConnectorProviderGate {
  defaultProviderId: string
  activeProvidersOf: (
    sessionId: string | undefined,
  ) => Promise<readonly string[] | undefined> | readonly string[] | undefined
}

export interface ConnectorSessionStore {
  read: (
    sessionId: string,
  ) => Promise<readonly string[] | undefined> | readonly string[] | undefined
  write: (sessionId: string, ids: string[]) => Promise<unknown> | unknown
}

export interface ConnectorSessionEnabledSnapshot {
  ids: readonly string[]
  servers?: Record<string, string>
}

export interface ConnectorSessionEnabledStore {
  read: (
    sessionId: string,
  ) =>
    | Promise<ConnectorSessionEnabledSnapshot | readonly string[] | undefined>
    | ConnectorSessionEnabledSnapshot
    | readonly string[]
    | undefined
  write: (
    sessionId: string,
    ids: string[],
    servers: Record<string, string>,
  ) => Promise<unknown> | unknown
}

export interface ConnectorProvisionerLike {
  connect: (params: {
    id: string
    spec: McpServerSpec
  }) => Promise<{ ok?: boolean; applied?: boolean; code?: string; message?: string } | undefined>
  disconnect: (params: {
    id: string
    serverName: string
  }) => Promise<{ ok?: boolean; code?: string; message?: string } | undefined>
  setPatchDisabled: (
    serverName: string,
    disabled: boolean,
  ) => Promise<{ ok?: boolean; code?: string; message?: string } | undefined>
}

export interface ConnectorControllerOptions {
  profileDir?: string
  dataDir?: string
  patchFile?: string
  catalogFile?: string
  connectorUiPath?: string
  publicOrigin?: string
  probeTimeoutMs?: number
  probeIntervalMs?: number
  dshHome?: string
  deepLinkParam?: string | false
  providerGate?: ConnectorProviderGate
  sessionStore?: ConnectorSessionStore | null
  sessionEnabledStore?: ConnectorSessionEnabledStore | null
  provisioner?: ConnectorProvisionerLike | null
}

export type UiCapability =
  | { supported: true; param: string; evidence: string }
  | { supported: false; param: null; evidence: null }

export type ConnectorReason = {
  code: string
  message: string
}

export type ConnectorUiOpenEntry = {
  configId: string
  serverName: string
  sessionId: string
  count: number
  at: number
}

export type RecordUiOpenParams = {
  serverName?: unknown
  sessionId?: unknown
}

export type ConnectorConfigRecord = {
  bound: boolean
  enabled: boolean
  headers: PlainObject
  env: PlainObject
  credentials: Record<string, string>
  token: string
  patchManaged: boolean
  patchName?: string
  lastReason?: ConnectorReason
  updatedAt: number
}

type ConnectorStore = {
  version: 1
  configs: Record<string, ConnectorConfigRecord>
  sessions: PlainObject
  uiOpens: Record<string, ConnectorUiOpenEntry>
}

export type ConnectorPluginInfo = {
  id: string
  name: string
  packageName: string
  version: string | null
  description: string
  prefixes: string[]
  connector: boolean
}

export type CatalogServerEntry = {
  serverKey: string
  serverName: string | null
  transport: string | null
  url: string | null
  command: string | null
  args: string[]
  cwd: string | null
  env: Record<string, string>
  headers: Record<string, string>
  credentialBindings: Record<string, string>
  headerCredentialBindings: Record<string, string>
}

export type CatalogConnectorItem = {
  id: string
  name: string
  vendor: string
  category: string
  icon: string | null
  featured: boolean
  tags: string[]
  summary: string
  homepage: string | null
  auth: string
  authDetail: ConnectorAuthSpec
  serverName: string | null
  servers: CatalogServerEntry[]
  tools: number
  connected: boolean
  source: 'catalog'
}

export type ConnectorCatalogResult = {
  items: CatalogConnectorItem[]
  total: number
  categories: string[]
  raw: Map<string, PlainObject>
}

export type ConnectorConfigItem = {
  id: string
  name: string
  description: string
  summary: string
  icon: string | null
  vendor: string
  category: string
  tags: string[]
  homepage: string | null
  auth: ConnectorAuthSpec
  servers: CatalogServerEntry[]
  serverName: string | null
  tools: number
  skills: unknown[]
  examples: unknown[]
  source: 'catalog' | 'plugin'
  prefix: string | undefined
  providerId?: string
  packageName?: string
  version?: string | null
  prefixes?: string[]
}

export type ConnectorExternalView = {
  via: 'connector-ui'
  serverName: string
  key: string
  kind: string
  transport: string | null
  authMode: string
  authorized: boolean
  grantExpiresAt: number | null
  grantExpired: boolean
  pendingAuthorization: boolean
  lastError: string | null
}

export type ConnectorState = {
  configId: string
  source: 'catalog' | 'plugin' | 'shared'
  bound: boolean
  enabled: boolean
  connected: boolean
  connecting: boolean
  pending: boolean
  reason: ConnectorReason | null
  toolCount: number
  tools: string[]
  authMode: string
  credentialReady: boolean
  updatedAt: number
  uiOpen: ConnectorUiOpenEntry | null
  external?: ConnectorExternalView
}

export type ConnectorConnectResult = {
  requestId: string | undefined
  status: NormalizedConnectResult['status']
  success: boolean
  cancelled: boolean
  connecting: boolean
  needsAuth: boolean
  needsTokenConfig: boolean
  viaForm: boolean
  action?: NormalizedConnectResult['action']
  state?: PlainObject
  authStart?: NormalizedConnectResult['authStart']
  error?: NormalizedConnectResult['error']
}

export type ConnectInput = {
  action?: unknown
  sessionId?: unknown
  credentials?: unknown
  token?: unknown
  header?: unknown
  headers?: unknown
  env?: unknown
  [key: string]: unknown
}

export type SetEnabledResult = {
  id: string
  enabled: boolean
  disabled: string[]
}

export type SetPatchedDisabledResult = {
  id: string
  disabled: boolean
}

export type ConnectorConfigWithState = ConnectorConfigItem & {
  state: ConnectorState | undefined
}

export type GatewayListOptions = {
  query?: string
  category?: string
  page?: number
  pageSize?: number
  includeStateful?: boolean
  sessionId?: string
}

export type GatewayListPageOptions = {
  includeStateful?: boolean
  sessionId?: string
}

export type GatewaySearchOptions = {
  limit?: number
  sessionId?: string
}

export type GatewayLookupOptions = {
  sessionId?: string
}

export interface ConnectorCatalogGateway {
  list: (options?: GatewayListOptions) => Promise<{
    items: Array<ConnectorConfigItem | ConnectorConfigWithState>
    total: number
    page: number
    pageSize: number
    hasMore: boolean
  }>
  listPage: (
    start?: number,
    limit?: number,
    options?: GatewayListPageOptions,
  ) => Promise<{
    items: Array<ConnectorConfigItem | ConnectorConfigWithState>
    total: number
    start: number
    limit: number
    hasMore: boolean
  }>
  search: (
    query: unknown,
    options?: GatewaySearchOptions,
  ) => Promise<{ items: ConnectorConfigWithState[]; total: number }>
  lookup: (
    ids: unknown,
    options?: GatewayLookupOptions,
  ) => Promise<{ items: ConnectorConfigWithState[]; total: number }>
}

export type ConnectorPluginView = {
  id: string
  name: string
  packageName: string
  version: string | null
  description: string
  toolCount: number
  sampleTool: { name: string; description: string | null } | null
  prefixes: string[]
}

export type StateChangePayload = {
  id: string
  at: number
}

export type StateChangeListener = (payload: StateChangePayload) => void

export interface ConnectorController {
  init: () => void
  dispose: () => void
  readonly profileDir: string
  readonly patchPath: string
  readonly dataDir: string
  listPlugins: () => Promise<ConnectorPluginInfo[]>
  connectorViews: () => Promise<{ items: ConnectorPluginView[]; total: number }>
  catalog: () => Promise<ConnectorCatalogResult>
  configs: () => Promise<{ items: ConnectorConfigItem[]; total: number }>
  states: (sessionId?: string) => Promise<Record<string, ConnectorState>>
  disabledOfPersisted: (sessionId?: string) => Promise<string[]>
  enabledOfPersisted: (sessionId?: string) => Promise<string[]>
  enabledOf: (sessionId?: string) => Set<string>
  isManagedSessionEnabled: (sessionId: string | undefined, connectorId: string) => boolean
  setSessionConnectorEnabled: (
    sessionId: string,
    connectorId: string,
    enabled: boolean,
    serverName?: string,
  ) => Promise<{ enabled: string[]; disabled: string[] }>
  shared: () => Promise<SharedConnectorState>
  uiCapability: () => Promise<UiCapability>
  stateOf: (
    id: string,
    sessionId?: string,
    overrides?: Partial<ConnectorState>,
  ) => Promise<ConnectorState | undefined>
  gateway: () => ConnectorCatalogGateway
  connect: (id: string, input?: ConnectInput) => Promise<ConnectorConnectResult>
  repairConnect: (id: string, input?: ConnectInput) => Promise<ConnectorConnectResult>
  cancelConnect: (id: string) => Promise<ConnectorConnectResult>
  disconnect: (id: string) => Promise<ConnectorConnectResult>
  unbind: (id: string) => Promise<ConnectorConnectResult>
  updateHeaders: (id: string, headers: unknown) => Promise<ConnectorConnectResult>
  updateEnv: (id: string, env: unknown) => Promise<ConnectorConnectResult>
  setEnabled: (id: string, enabled?: boolean, sessionId?: string) => Promise<SetEnabledResult>
  setPatchedDisabled: (id: string, disabledFlag: boolean) => Promise<SetPatchedDisabledResult>
  recordUiOpen: (
    configId: unknown,
    params?: RecordUiOpenParams,
  ) => Promise<ConnectorUiOpenEntry | null>
  onStateChange: (listener: unknown) => Disposer
  pendingOperations: () => string[]
  disabledOf: (sessionId?: string) => Set<string>
  setSession: (sessionId: string, ids: unknown) => string[]
  reapply: (agent?: ConnectorAgentLike) => Promise<void> | undefined
}

function isPlainObject(value: unknown): value is PlainObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function asToolsService(value: unknown): ConnectorToolsServiceLike | null {
  if (value !== null && typeof value === 'object') {
    return value as ConnectorToolsServiceLike
  }
  return null
}

function agentFromPayload(payload: unknown): ConnectorAgentLike | undefined {
  if (!isPlainObject(payload)) return undefined
  const agent = payload.agent
  return agent !== null && typeof agent === 'object' ? (agent as ConnectorAgentLike) : undefined
}

export function createConnectorController(
  ctx: ConnectorControllerContext | HostContext | null | undefined,
  options: ConnectorControllerOptions = {},
): ConnectorController {
  const profileDir = options.profileDir ?? findProfileDir() ?? packageRootFromModuleUrl()
  const dataDir = options.dataDir ?? path.join(resolveDshHome(), 'bazaar')
  const patchPath = options.patchFile ?? path.join(profileDir, PATCH_FILE)
  const catalogFile =
    typeof options.catalogFile === 'string' && options.catalogFile !== ''
      ? options.catalogFile
      : undefined
  const connectorUiPath = options.connectorUiPath ?? '/mcp-connector/ui'
  const probeTimeoutMs =
    typeof options.probeTimeoutMs === 'number' && Number.isFinite(options.probeTimeoutMs)
      ? options.probeTimeoutMs
      : DEFAULT_PROBE_TIMEOUT_MS
  const probeIntervalMs =
    typeof options.probeIntervalMs === 'number' && Number.isFinite(options.probeIntervalMs)
      ? options.probeIntervalMs
      : DEFAULT_PROBE_INTERVAL_MS
  const dshHome = options.dshHome ?? resolveDshHome()
  /**
   * provider 级门控依赖（4.4）：注入后，连接器工具按「所属 provider 在本会话是否活跃」
   * 决定 deny。不注入时保持旧行为（仅本会话停用 + 全局停用），兼容单 provider 与旧测试。
   *
   * - defaultProviderId：本 catalog 的连接器归属的 provider（内置 workbuddy）。
   * - activeProvidersOf(sessionId)：会话活跃 provider id 列表；空数组 = 无活跃 provider，
   *   按 spec 不产生任何停用项（避免空活跃集把所有工具藏掉）。
   */
  const providerGate = options.providerGate

  /**
   * 会话停用表的持久化后端（1.1.0）。
   *
   * 内存表 `disabled` 是**缓存**，磁盘才是真相：面板关掉一个连接器，重启 DSH 之后
   * 它还得是关着的，否则用户会以为「设置没生效」。注入形状刻意只有三个方法，
   * 不把整个 `SessionManager` 传进来——门控只需要读、写、以及「这个会话存在吗」。
   *
   * 不注入时退化为纯内存（旧测试夹具、单会话场景），行为与 1.0.x 一致。
   */
  const sessionStore = options.sessionStore ?? null
  const sessionEnabledStore = options.sessionEnabledStore ?? null

  /**
   * 挂载通道（1.1.0）。
   *
   * 注入后 `connect` / `disconnect` 走「落盘 + `ctx.loader` 热挂载」，
   * 不再等 HMR 或重启。不注入时退回旧行为（只写 patch），这是给旧测试夹具
   * 与拿不到 `ctx.loader` 的宿主留的降级路径，不是推荐路径。
   */
  const provisioner = options.provisioner ?? null

  /**
   * `dsh-mcp-connector` 的 UI 目录。它可能被装在当前 profile 的 node_modules
   * （常见），也可能被提到 profiles 层共享（pnpm hoisting），两处都看。
   */
  function connectorUiHtmlDir(): string {
    const primary = path.join(profileDir, 'node_modules', 'dsh-mcp-connector', 'ui')
    const candidates = [
      primary,
      path.join(dshHome, 'profiles', 'node_modules', 'dsh-mcp-connector', 'ui'),
      path.join(dshHome, 'profiles', 'desktop', 'node_modules', 'dsh-mcp-connector', 'ui'),
    ]
    for (const candidate of candidates) {
      if (existsSync(path.join(candidate, 'index.html'))) return candidate
    }
    return primary
  }

  /**
   * 连接器管理页的深链能力探测。
   *
   * 上游 `dsh-mcp-connector` 现在的 UI 不读 `?connector=`，但这件事会变，而本插件
   * 不该为了它改两次代码。做法：装 `dsh-mcp-connector` 时顺手读一次它的
   * `ui/index.html`，用 `detectConnectorUiDeepLink()` 找确凿的读取证据；找到就把
   * 参数名记下来，`connectorUiUrl()` 自动换成深链，找不到就保持"跳过去 + 让用户搜"。
   *
   * 探测是惰性且失败的（读不到 HTML 就当不支持），因为这条信息只影响体验，不该
   * 让面板打不开。结果缓存 `UI_CAPABILITY_TTL_MS`，升级包后一分钟内自动生效。
   */
  let uiCapabilityCache: { at: number; value: UiCapability | undefined } = {
    at: 0,
    value: undefined,
  }
  async function uiCapability(): Promise<UiCapability> {
    if (options.deepLinkParam === false) return { supported: false, param: null, evidence: null }
    if (typeof options.deepLinkParam === 'string' && options.deepLinkParam !== '') {
      return { supported: true, param: options.deepLinkParam, evidence: 'injected' }
    }
    const now = nowMs()
    if (
      uiCapabilityCache.value !== undefined &&
      now - uiCapabilityCache.at < UI_CAPABILITY_TTL_MS
    ) {
      return uiCapabilityCache.value
    }
    let value: UiCapability = { supported: false, param: null, evidence: null }
    try {
      const html = await fs.readFile(path.join(connectorUiHtmlDir(), 'index.html'), 'utf8')
      value = detectConnectorUiDeepLink(html)
    } catch {
      // 没装 dsh-mcp-connector，或它的 UI 不在预期路径：当作不支持。
    }
    uiCapabilityCache = { at: now, value }
    return value
  }

  /**
   * 连接器管理页（`dsh-mcp-connector`）那边的状态视图，带短 TTL 缓存：
   * 一次 `states()` 会问 134 次"对方连了吗"，不能每次都把那 480KB 的表读一遍。
   */
  let sharedCache: { at: number; value: SharedConnectorState | undefined } = {
    at: 0,
    value: undefined,
  }
  async function sharedState(force = false): Promise<SharedConnectorState> {
    const now = nowMs()
    if (
      force !== true &&
      sharedCache.value !== undefined &&
      now - sharedCache.at < SHARED_STATE_TTL_MS
    ) {
      return sharedCache.value
    }
    let value: SharedConnectorState
    try {
      value = await readSharedConnectorState(dshHome)
    } catch (error) {
      ctx?.logger?.warn?.(`[bazaar] 读取连接器管理页状态失败: ${messageOf(error)}`)
      value = {
        available: false,
        file: path.join(dshHome, 'storages', 'mcp_connector.json'),
        journalDir: '',
        connections: new Map(),
        grants: new Map(),
        byConnector: new Map(),
      }
    }
    sharedCache = { at: now, value }
    return value
  }

  const disabled = new Map<string, Set<string>>() // sessionId -> Set(connector id)
  const enabled = new Map<string, Set<string>>() // sessionId -> Set(connector id)
  const enabledServers = new Map<string, Map<string, string>>() // sessionId -> (connector id -> serverName)
  /**
   * 哪些 sessionId 已经从磁盘回灌过（1.1.0）。
   *
   * `disabled` 是缓存，磁盘才是真相。但回灌不能放进 `disabledOf()`——那个函数
   * 被 `sessionEnabledFor()` 这类**同步**回调拿着用，改成 async 会一路传染到
   * provider 的视图层。所以：同步读一律读缓存，需要准的地方（门控判定、面板列表、
   * 工具查询）先 `await hydrate(sessionId)` 一次，此后的同步读就是对的。
   */
  const hydrated = new Set<string>()
  const hydrating = new Map<string, Promise<void>>() // sessionId -> Promise<...>
  const hydratedEnabled = new Set<string>()
  const hydratingEnabled = new Map<string, Promise<void>>() // sessionId -> Promise<...>
  /**
   * 每次 `setSession()` 自增；回灌完成时用它判断「读盘期间内存是否已经被改过」。
   * 没有它就会出现「刚关掉一个连接器，0.2 秒后又自己打开」——只在慢盘上复现，
   * 排查成本极高。
   */
  const epochs = new Map<string, number>() // sessionId -> number
  const enabledEpochs = new Map<string, number>() // sessionId -> number
  const sessionWriteQueues = new Map<string, Promise<void>>() // sessionId -> serialized write tail
  const applied = new Map<ConnectorAgentLike, { key: string; dispose: Disposer }>() // agent -> { key, dispose }
  const live = new Set<ConnectorAgentLike>()
  const operations = createOperationRegistry()
  const stateListeners = new Set<StateChangeListener>()
  const applyQueue = new WeakMap<object, Promise<void>>() // agent -> Promise（串行化 restrict 重放）
  // tools 服务的获取有两条路：`ctx.tools` / `ctx.get('tools')` 是同步直取，
  // `ctx.inject(['tools'], …)` 是 cordis 的按需注入（宿主里更常见）。
  // 只走 inject 会让没有 ctx.inject 的环境（单元测试、老宿主）拿不到服务，
  // 于是 toolCount 恒为 0、连接器永远显示"未连接"——真实踩过这个坑。
  let toolsService: ConnectorToolsServiceLike | null = (() => {
    try {
      const direct = ctx?.tools ?? ctx?.get?.('tools')
      return asToolsService(direct)
    } catch {
      return null
    }
  })()
  let pluginsCache: { at: number; value: ConnectorPluginInfo[] } | undefined
  let catalogCache: { at: number; value: ConnectorCatalogResult } | undefined
  let storeCache: ConnectorStore | undefined
  let storeQueue: Promise<void> = Promise.resolve()
  let disposed = false

  if (toolsService === null) {
    try {
      ctx?.inject?.(['tools'], (scoped) => {
        toolsService = asToolsService(scoped?.tools)
      })
    } catch {
      toolsService = null
    }
  }
  void listPlugins().catch(() => {})

  // ---------------------------------------------------------------- 存储

  function storePath(): string {
    return path.join(dataDir, STORE_FILE)
  }

  function emptyStore(): ConnectorStore {
    return { version: 1, configs: {}, sessions: {}, uiOpens: {} }
  }

  async function loadStore(): Promise<ConnectorStore> {
    if (storeCache !== undefined) return storeCache
    try {
      const parsed: unknown = JSON.parse(await fs.readFile(storePath(), 'utf8'))
      const obj = isPlainObject(parsed) ? parsed : null
      const configs =
        obj !== null && isPlainObject(obj.configs)
          ? (obj.configs as Record<string, ConnectorConfigRecord>)
          : {}
      const sessions = obj !== null && isPlainObject(obj.sessions) ? obj.sessions : {}
      // uiOpens 是埋点记录，重启后必须还在，否则"上次去过管理页"永远读不到。
      const uiOpens =
        obj !== null && isPlainObject(obj.uiOpens)
          ? (obj.uiOpens as Record<string, ConnectorUiOpenEntry>)
          : {}
      storeCache = { version: 1, configs, sessions, uiOpens }
    } catch {
      storeCache = emptyStore()
    }
    return storeCache
  }

  /** 串行化写入：并发点击不会交错覆盖，写临时文件后 rename 保持原子性。 */
  function saveStore(): Promise<void> {
    const snapshot = JSON.stringify(storeCache ?? emptyStore(), null, 2)
    storeQueue = storeQueue
      .then(async () => {
        await fs.mkdir(dataDir, { recursive: true }).catch(() => {})
        const tmp = `${storePath()}.${process.pid}.tmp`
        await fs.writeFile(tmp, snapshot, 'utf8')
        // Windows 上刚写完的文件可能还被扫描器/索引器持有，裸 rename 抛一次 EPERM
        // 就等于这次落盘整份丢掉（且 catch 只 warn，没人会知道）。走重试循环。
        await renameWithRetry(tmp, storePath())
      })
      .catch((error) => {
        ctx?.logger?.warn?.('bazaar: could not persist connector store: %s', String(error))
      })
    return storeQueue
  }

  /**
   * 状态字段写回的共同尾：时间戳 + 落盘。六个动作入口的写回判据只写这一处。
   */
  async function touchAndSave(record: ConnectorConfigRecord): Promise<void> {
    record.updatedAt = nowMs()
    await saveStore()
  }

  function defaultRecord(): ConnectorConfigRecord {
    return {
      bound: false,
      enabled: true,
      headers: {},
      env: {},
      credentials: {},
      token: '',
      patchManaged: false,
      updatedAt: 0,
    }
  }

  /** 只读：不往存储里塞空记录，避免只为渲染状态就把 134 条目录全落盘。 */
  async function peekRecord(id: string): Promise<ConnectorConfigRecord> {
    const store = await loadStore()
    const record = store.configs[id]
    return record === undefined ? defaultRecord() : { ...defaultRecord(), ...record }
  }

  /** 读写：真正要改状态时才落一条记录。 */
  async function configRecord(id: string): Promise<ConnectorConfigRecord> {
    const store = await loadStore()
    let record = store.configs[id]
    if (record === undefined) {
      record = defaultRecord()
      store.configs[id] = record
    }
    return record
  }

  function emitState(id: string): void {
    if (stateListeners.size === 0) return
    const payload: StateChangePayload = { id, at: nowMs() }
    for (const listener of [...stateListeners]) {
      try {
        listener(payload)
      } catch {
        // A listener must never break a state transition.
      }
    }
  }

  // ------------------------------------------------------------ 管理页跳转埋点

  /**
   * 记一次「去连接器管理页」的跳转。
   *
   * 为什么要落盘：管理页（`dsh-mcp-connector`）不接受深链，用户点完跳转就离开了
   * 本面板；回到面板时如果没有任何痕迹，用户和排查者都无法知道"这一行已经去授权
   * 过了"，只能再点一次。所以把 `{configId, serverName, at, sessionId}` 记进
   * 本插件自己的 store（**不写对方的表**），面板下次读
   * `connectors/state` 就能显示"上次去过管理页 / 已授权"。
   *
   * 只保留每个连接器最近一次，写在 `store.uiOpens` 里；条目本身是幂等的，
   * 不改变 bound/enabled/connected 任何语义。
   */
  async function recordUiOpen(
    configId: unknown,
    params: RecordUiOpenParams = {},
  ): Promise<ConnectorUiOpenEntry | null> {
    const id = String(configId ?? '').trim()
    if (id === '') return null
    const store = await loadStore()
    if (
      store.uiOpens === undefined ||
      store.uiOpens === null ||
      typeof store.uiOpens !== 'object'
    ) {
      store.uiOpens = {}
    }
    const entry: ConnectorUiOpenEntry = {
      configId: id,
      serverName: typeof params.serverName === 'string' ? params.serverName : '',
      sessionId: typeof params.sessionId === 'string' ? params.sessionId : '',
      count: Number(store.uiOpens[id]?.count ?? 0) + 1,
      at: nowMs(),
    }
    store.uiOpens[id] = entry
    await saveStore()
    emitState(id)
    return entry
  }

  function uiOpenOf(id: string): ConnectorUiOpenEntry | null {
    return storeCache?.uiOpens?.[id] ?? null
  }

  // ---------------------------------------------------------------- 插件与目录

  async function listPlugins(): Promise<ConnectorPluginInfo[]> {
    if (pluginsCache !== undefined && Date.now() - pluginsCache.at < PLUGIN_CACHE_TTL_MS) {
      return pluginsCache.value
    }
    const root = path.join(profileDir, 'node_modules')
    const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => [])
    const plugins: ConnectorPluginInfo[] = []
    for (const entry of entries) {
      if (!entry.name.startsWith('dsh-')) continue
      // pnpm links every dependency as a junction/symlink, so accept both.
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
      const pkgPath = path.join(root, entry.name, 'package.json')
      let pkg: ConnectorPackageJson
      try {
        const parsed: unknown = JSON.parse(await fs.readFile(pkgPath, 'utf8'))
        if (!isPlainObject(parsed)) continue
        pkg = parsed as ConnectorPackageJson
      } catch {
        continue
      }
      if (!isConnectorPackage(entry.name, pkg)) continue
      const prefixes = await scanPackageLib(path.join(root, entry.name, 'lib'))
      plugins.push({
        id: entry.name,
        name: String(pkg.displayName ?? pkg.name ?? entry.name),
        packageName: entry.name,
        version: typeof pkg.version === 'string' ? pkg.version : null,
        description: String(pkg.description ?? ''),
        prefixes,
        connector: pkg.dsh?.connector === true,
      })
    }
    pluginsCache = { at: Date.now(), value: plugins }
    return plugins
  }

  /**
   * 枚举当前注册的工具定义。
   *
   * 宿主 `tools` 服务的公开面是 `register/restrict/guard/view/get/schemas/schemaOf`，
   * 没有 `definitions()`（早期版本有）。只按 `definitions` 探测会让 toolCount 恒为 0、
   * 连接器永远显示"未连接"——真实踩过这个坑，这里按可用性依次回退。
   */
  function definitionsOf(): ConnectorToolDefinition[] {
    const service = toolsService
    if (service === null || service === undefined) return []
    try {
      if (typeof service.definitions === 'function') {
        const defs = service.definitions()
        return Array.isArray(defs)
          ? defs.filter(
              (def): def is ConnectorToolDefinition =>
                def !== null &&
                typeof def === 'object' &&
                typeof (def as { name?: unknown }).name === 'string',
            )
          : []
      }
      if (typeof service.schemas === 'function') {
        const schemas = service.schemas()
        return Array.isArray(schemas)
          ? schemas.filter(
              (schema): schema is ConnectorToolDefinition =>
                schema !== null &&
                typeof schema === 'object' &&
                typeof (schema as { name?: unknown }).name === 'string',
            )
          : []
      }
    } catch {
      return []
    }
    return []
  }

  async function readCatalog(): Promise<ConnectorCatalogResult> {
    if (catalogCache !== undefined && Date.now() - catalogCache.at < CATALOG_CACHE_TTL_MS) {
      return catalogCache.value
    }
    const file = catalogFile ?? path.join(resolveDshHome(), 'storages', 'mcp_connector.json')
    let connectors: PlainObject[]
    const connectedIds = new Set<string>()
    try {
      const parsed: unknown = JSON.parse(await fs.readFile(file, 'utf8'))
      const tables =
        isPlainObject(parsed) && isPlainObject(parsed.tables) ? parsed.tables : undefined
      const catalog =
        tables !== undefined && isPlainObject(tables.catalog) ? tables.catalog : undefined
      const remote =
        catalog !== undefined && isPlainObject(catalog.remote) ? catalog.remote : undefined
      connectors = Array.isArray(remote?.connectors)
        ? remote.connectors.filter((item): item is PlainObject => isPlainObject(item))
        : []
      const table = tables?.connections
      if (isPlainObject(table)) {
        for (const record of Object.values(table)) {
          if (isPlainObject(record) && typeof record.connectorId === 'string') {
            connectedIds.add(record.connectorId)
          }
        }
      }
    } catch {
      connectors = []
    }
    const categories = [
      ...new Set(connectors.map((item) => String(item.category ?? '')).filter(Boolean)),
    ].sort()
    const raw = new Map<string, PlainObject>(
      connectors.map((item) => [String(item.id ?? ''), item]),
    )
    const value: ConnectorCatalogResult = {
      items: connectors.map((item) => {
        const auth = authOf(item)
        const rawServers = Array.isArray(item.servers) ? item.servers : []
        const servers: CatalogServerEntry[] = rawServers.map((entry) => {
          const server = isPlainObject(entry) ? entry : {}
          return {
            serverKey: typeof server.serverKey === 'string' ? server.serverKey : 'main',
            serverName: typeof server.serverName === 'string' ? server.serverName : null,
            transport: typeof server.transport === 'string' ? server.transport : null,
            url: typeof server.url === 'string' && server.url !== '' ? server.url : null,
            // stdio 连接器靠 command/args/env 启动，凭据通过 credentialBindings 注入 env。
            command:
              typeof server.command === 'string' && server.command !== '' ? server.command : null,
            args: Array.isArray(server.args) ? server.args.map(String) : [],
            cwd: typeof server.cwd === 'string' && server.cwd !== '' ? server.cwd : null,
            env: plainStringMap(server.env),
            headers: plainStringMap(server.headers),
            credentialBindings: plainStringMap(server.credentialBindings),
            headerCredentialBindings: plainStringMap(server.headerCredentialBindings),
          }
        })
        const toolsCount = Array.isArray(item.toolsSnapshot)
          ? item.toolsSnapshot.length
          : isPlainObject(item.toolsSnapshot)
            ? Object.keys(item.toolsSnapshot).length
            : 0
        return {
          id: String(item.id ?? ''),
          name: String(item.name ?? item.id ?? ''),
          vendor: String(item.vendor ?? ''),
          category: String(item.category ?? ''),
          icon: typeof item.icon === 'string' ? item.icon : null,
          featured: item.featured === true,
          tags: Array.isArray(item.tags) ? item.tags.map(String) : [],
          summary: String(item.summary ?? item.description ?? ''),
          homepage: typeof item.homepage === 'string' ? item.homepage : null,
          auth: auth.mode,
          authDetail: auth,
          serverName: serverNameOf(item) ?? null,
          servers,
          tools: toolsCount,
          connected: connectedIds.has(String(item.id ?? '')),
          source: 'catalog',
        }
      }),
      total: connectors.length,
      categories,
      raw,
    }
    catalogCache = { at: Date.now(), value }
    return value
  }

  // ---------------------------------------------------------------- 配置与状态

  /** 目录 + 插件合成一份配置表；插件优先，避免同名时被目录覆盖掉本地工具。 */
  async function configMap(): Promise<Map<string, ConnectorConfigItem>> {
    const [catalog, plugins] = await Promise.all([readCatalog(), listPlugins()])
    const map = new Map<string, ConnectorConfigItem>()
    for (const item of catalog.items) {
      if (item.id === '') continue
      map.set(item.id, {
        id: item.id,
        name: item.name,
        description: item.summary,
        summary: item.summary,
        icon: item.icon,
        vendor: item.vendor,
        category: item.category,
        tags: item.tags,
        homepage: item.homepage,
        auth: item.authDetail,
        servers: item.servers,
        serverName: item.serverName,
        tools: item.tools,
        skills: [],
        examples: [],
        source: 'catalog',
        prefix: mcpPrefixOf(catalog.raw.get(item.id)),
      })
    }
    for (const plugin of plugins) {
      map.set(plugin.id, {
        id: plugin.id,
        name: plugin.name,
        description: plugin.description,
        summary: plugin.description,
        icon: null,
        vendor: 'DSH 插件',
        category: '已装插件',
        tags: [plugin.packageName],
        homepage: null,
        auth: { mode: 'none' },
        servers: [],
        serverName: null,
        tools: 0,
        skills: [],
        examples: [],
        source: 'plugin',
        packageName: plugin.packageName,
        version: plugin.version,
        prefixes: plugin.prefixes,
        prefix: plugin.prefixes[0],
      })
    }
    return map
  }

  async function configs(): Promise<{ items: ConnectorConfigItem[]; total: number }> {
    const map = await configMap()
    return { items: [...map.values()], total: map.size }
  }

  /**
   * patch 的写入口。**读-改-写这道闸只在 `src/core/patch-writer.ts` 里判定**：写队列、
   * 内容 sha256 版本校验、原子换名重试都在那儿。本控制器只表达「要改成什么」。
   *
   * 这里曾经有一对 `readPatch()` / `writePatch()`：无锁、无版本校验，与
   * `connector-provision.ts` 的 `withPatchWrite` 长得几乎一样却少了两道闸。
   * patch 是全 profile 共享的一份文档（`dsh-mcp-connector` / `dsh-market` 也在写），
   * 抄错一次就是互相覆盖，所以两边共用同一个 writer。
   */
  const patchWriter = createPatchWriter({
    patchPathOf: () => patchPath,
    logger: ctx?.logger,
  })

  /** 选中要落地的 server：优先带 url 或 command 的那条。 */
  function pickServer(config: ConnectorConfigItem): Partial<CatalogServerEntry> {
    const servers = Array.isArray(config.servers) ? config.servers : []
    return (
      servers.find(
        (item) =>
          (typeof item.url === 'string' && item.url !== '') ||
          (typeof item.command === 'string' && item.command !== ''),
      ) ??
      servers[0] ??
      {}
    )
  }

  /**
   * 把目录条目 + 本地凭据折叠成一条 MCP server 配置（armory 的 patch 约定）。
   *
   * 凭据投放位置由目录声明决定，不是猜的：
   *   stdio   → server.credentialBindings {ENV_NAME: fieldKey} 注入 env
   *   http    → server.headerCredentialBindings {Header: fieldKey} 注入 headers
   *             没有绑定表时按 auth.mode 落到 apiKeyHeader 或 Authorization: Bearer
   */
  function specFor(config: ConnectorConfigItem, record: ConnectorConfigRecord): McpServerSpec {
    const server = pickServer(config)
    const auth = config.auth ?? { mode: 'none' }
    const fieldKeys = credentialFieldsOf(config).map((field) => field.key)
    const primaryKey = fieldKeys[0] ?? 'token'

    const credentials: Record<string, string> = { ...(record.credentials ?? {}) }
    if (
      typeof record.token === 'string' &&
      record.token !== '' &&
      typeof credentials[primaryKey] !== 'string'
    ) {
      credentials[primaryKey] = record.token
    }
    const primary = typeof credentials[primaryKey] === 'string' ? credentials[primaryKey] : ''

    const name = validateServerName(
      server.serverName ?? config.serverName ?? config.id.replace(/[^A-Za-z0-9_-]/g, '-'),
    )

    if (typeof server.command === 'string' && server.command !== '') {
      const env: Record<string, string> = {
        ...plainStringMap(server.env),
        ...plainStringMap(record.env),
      }
      for (const [envName, fieldKey] of Object.entries(plainStringMap(server.credentialBindings))) {
        const value = credentials[fieldKey]
        if (typeof value === 'string' && value !== '') env[envName] = value
      }
      const spec: McpServerSpec = {
        name,
        transport: 'stdio',
        command: server.command,
        args: Array.isArray(server.args) ? server.args.map(String) : [],
        env,
      }
      if (typeof server.cwd === 'string' && server.cwd !== '') spec.cwd = server.cwd
      return spec
    }

    if (typeof server.url === 'string' && server.url !== '') {
      const headers: Record<string, string> = {
        ...plainStringMap(server.headers),
        ...plainStringMap(record.headers),
      }
      delete headers.__headerName
      const bindings = plainStringMap(server.headerCredentialBindings)
      if (Object.keys(bindings).length > 0) {
        for (const [headerName, fieldKey] of Object.entries(bindings)) {
          const value = credentials[fieldKey]
          if (typeof value === 'string' && value !== '') headers[headerName] = value
        }
      } else if (primary !== '') {
        const override =
          typeof record.headers?.__headerName === 'string' ? record.headers.__headerName : ''
        if (auth.mode === 'bearer') {
          headers.Authorization = `Bearer ${primary.replace(/^Bearer\s+/i, '')}`
        } else {
          const headerName =
            override !== ''
              ? override
              : typeof auth.apiKeyHeader === 'string' && auth.apiKeyHeader !== ''
                ? auth.apiKeyHeader
                : 'X-Api-Key'
          headers[headerName] = primary
        }
      }
      return {
        name,
        transport: server.transport ?? 'streamable-http',
        url: server.url,
        headers,
      }
    }

    throw new Error(`连接器 ${config.id} 的目录条目既没有 url 也没有 command`)
  }

  function toolNamesFor(
    config: ConnectorConfigItem,
    definitions: readonly ConnectorToolDefinition[],
  ): string[] {
    if (config.source === 'plugin') {
      const names: string[] = []
      for (const definition of definitions) {
        const owner = connectorToolOwner(definition.name, [
          { id: config.id, prefixes: config.prefixes ?? [] },
        ])
        if (owner !== undefined) names.push(definition.name)
      }
      return names
    }
    const prefix = config.prefix
    if (typeof prefix === 'string' && prefix !== '') {
      return definitions
        .filter((definition) => definition.name.startsWith(prefix))
        .map((definition) => definition.name)
    }
    return []
  }

  function isSessionEnabled(sessionId: string | undefined, id: string): boolean {
    return !disabledOf(sessionId).has(id)
  }

  async function stateOf(
    id: string,
    sessionId?: string,
    overrides?: Partial<ConnectorState>,
  ): Promise<ConnectorState | undefined> {
    const state = await computeState(id, sessionId)
    if (state === undefined || overrides === undefined) return state
    return { ...state, ...overrides }
  }

  async function computeState(
    id: string,
    sessionId?: string,
    provided?: readonly ConnectorToolDefinition[],
    shared?: SharedConnectorState,
  ): Promise<ConnectorState | undefined> {
    const map = await configMap()
    const config = map.get(id)
    if (config === undefined) return undefined
    const record = await peekRecord(id)
    // 一次 states() 会算 134 条，definitions 与 shared 由调用方共享，避免重复深拷贝/重复读盘。
    const definitions = Array.isArray(provided) ? provided : definitionsOf()
    const tools = toolNamesFor(config, definitions)
    const op = operations.pending().includes(id)
    const enabled = record.enabled !== false && isSessionEnabled(sessionId, id)
    const base: ConnectorState = {
      configId: id,
      source: config.source,
      bound: record.bound === true,
      enabled: record.enabled !== false,
      connected: false,
      connecting: op,
      pending: op,
      reason: null,
      toolCount: tools.length,
      tools: tools.slice(0, 12),
      authMode: config.auth?.mode ?? 'none',
      credentialReady: credentialsSatisfied(config, record.credentials),
      updatedAt: record.updatedAt ?? 0,
      // 用户上次从本面板跳到连接器管理页的记录（没有就是 null）。管理页不接受
      // 深链，所以"去过没有"只能由我们自己记；这条不参与 connected 判定。
      uiOpen: uiOpenOf(id),
    }
    if (!enabled) {
      return {
        ...base,
        reason: {
          code: record.enabled === false ? 'disabled' : 'session-disabled',
          message: record.enabled === false ? '连接器已停用' : '本会话已停用该连接器',
        },
      }
    }
    if (config.source === 'plugin') {
      const connected = tools.length > 0
      return {
        ...base,
        connected,
        reason: connected ? null : { code: 'no-tools', message: '插件已安装但宿主尚未注册工具' },
      }
    }
    // 桥接：连接可能由 `dsh-mcp-connector` 的管理页建立（OAuth 也在那边完成）。
    // 本插件没写过 patch，但对方已经连上——按对方声明的 serverName 数工具，
    // 让"管理页已连接"这件事在同一个状态视图里显形，而不是显示"尚未连接"。
    const sharedView = shared ?? (await sharedState())
    const externalEntry = record.bound === true ? undefined : sharedView?.byConnector?.get(id)
    if (externalEntry !== undefined && externalEntry.enabled) {
      const externalTools = toolNamesForPrefix(
        definitions,
        `${MCP_PREFIX}${externalEntry.serverName}__`,
      )
      const connected = externalTools.length > 0
      const external: ConnectorExternalView = {
        via: 'connector-ui',
        serverName: externalEntry.serverName,
        key: externalEntry.key,
        kind: externalEntry.kind,
        transport: externalEntry.transport,
        authMode: externalEntry.authMode,
        authorized: externalEntry.authorized,
        grantExpiresAt: externalEntry.grantExpiresAt,
        grantExpired: externalEntry.grantExpired,
        pendingAuthorization: externalEntry.pendingAuthorization,
        lastError: externalEntry.lastError,
      }
      let reason: ConnectorReason | null = null
      if (externalEntry.pendingAuthorization) {
        reason = { code: 'authorize', message: '连接器管理页正在等待授权完成' }
      } else if (externalEntry.lastError !== null) {
        reason = { code: 'error', message: externalEntry.lastError }
      } else if (!externalEntry.authorized && externalEntry.authMode === 'oauth') {
        reason = { code: 'authorize', message: '连接器管理页里还没有有效授权，去那边完成授权' }
      } else if (!connected) {
        reason = {
          code: 'no-tools',
          message: '连接器管理页已连接，但宿主当前没有暴露它的工具（可能处于按会话激活模式）',
        }
      }
      return {
        ...base,
        source: 'shared',
        bound: true,
        connected,
        authMode: externalEntry.authMode,
        toolCount: externalTools.length,
        tools: externalTools.slice(0, 12),
        external,
        reason,
      }
    }
    // 工具已经出现在宿主视图里就是真的连上了：运行时的注册结果比本地 record 更权威。
    // record.bound 只表示"我们写过连接意图"，patch 可能由别的 profile/上一次会话落地。
    if (tools.length > 0) return { ...base, connected: true, reason: null }
    if (record.bound !== true) return { ...base, reason: { code: 'unbound', message: '尚未连接' } }
    return {
      ...base,
      reason: { code: 'restart-required', message: '连接配置已写入 profile，重启 DSH 后生效' },
    }
  }

  async function states(sessionId?: string): Promise<Record<string, ConnectorState>> {
    // 面板/门控读停用表之前，先把它从磁盘灌进内存：`disabledOf()` 是同步的，
    // 读盘只能在这里做。漏掉这一句的表现是「重启后面板显示已停用，但工具
    // 仍然能被调用」。
    await ensureSession(sessionId)
    const map = await configMap()
    const definitions = definitionsOf()
    const shared = await sharedState()
    const out: Record<string, ConnectorState> = {}
    for (const id of map.keys()) {
      const state = await computeState(id, sessionId, definitions, shared)
      if (state !== undefined) out[id] = state
    }
    return out
  }

  // ---------------------------------------------------------------- 会话门控

  /**
   * 会话停用表的读侧（1.1.0）。
   *
   * `disabled` 是缓存，磁盘才是真相，但门控的调用链全是同步的
   * （`connectorNamesFor()` 被 `agent/pre-step` 钩子同步驱动），所以这里做成
   * 「同步答缓存 + 后台回灌」：
   *
   * - 缓存命中就直接答，不产生额外 IO；
   * - 未命中先答空集，同时发一次读盘，读回来后写缓存并 `reapply()`——
   *   第一次 `pre-step` 可能短暂放行，紧接着的重放会把它收回去。
   *
   * 反过来做（同步等待读盘）会把每次工具调用都变成一次磁盘往返，而 `pre-step`
   * 在长会话里每轮都跑。
   */
  function disabledOf(sessionId?: string): Set<string> {
    void ensureSession(sessionId)
    return sessionId !== undefined ? (disabled.get(sessionId) ?? new Set()) : new Set()
  }

  /**
   * 把一个会话的停用表从磁盘灌进内存。
   *
   * 用 `epoch` 防覆盖：`setSession()` 在回灌进行中改过内存时，epoch 会变，
   * 晚到的旧磁盘内容直接丢弃——否则「刚关掉一个连接器，0.2 秒后又自己打开」
   * 这种只在慢盘上出现的 bug 会非常难查。
   */
  async function ensureSession(sessionId?: string): Promise<void> {
    if (sessionStore === null) return
    if (typeof sessionId !== 'string' || sessionId === '') return
    // 读过一次就不再读——**包括读到空集**。少了 `hydrated` 这一半判断，
    // 「这个会话确实是空的」会退化成每次问都读一遍磁盘。
    if (hydrated.has(sessionId)) return
    const inflight = hydrating.get(sessionId)
    if (inflight !== undefined) return inflight
    const epoch = epochs.get(sessionId) ?? 0
    const task = Promise.resolve()
      .then(() => sessionStore.read(sessionId))
      .then((list) => {
        hydrated.add(sessionId)
        // 读盘期间内存被改过：以内存为准，丢弃这次读到的旧值。
        if ((epochs.get(sessionId) ?? 0) !== epoch) return
        if (disabled.has(sessionId)) return
        const set = new Set(
          Array.isArray(list)
            ? list.filter((id): id is string => typeof id === 'string' && id !== '')
            : [],
        )
        if (set.size === 0) return
        disabled.set(sessionId, set)
        // 回灌后必须重放一次：在此之前 `connectorNamesFor()` 是按空集算的，
        // 那些工具此刻正被放行。
        reapply()
      })
      .catch((error) => {
        ctx?.logger?.warn?.('bazaar: could not load session connectors: %s', String(error))
      })
      .finally(() => {
        hydrating.delete(sessionId)
      })
    hydrating.set(sessionId, task)
    return task
  }

  function setSession(sessionId: string, ids: unknown): string[] {
    const set = new Set(
      Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [],
    )
    if (set.size === 0) disabled.delete(sessionId)
    else disabled.set(sessionId, set)
    epochs.set(sessionId, (epochs.get(sessionId) ?? 0) + 1)
    // 落盘是**副作用**，不阻塞当次门控：写盘失败只记一条日志，
    // 内存里的停用立刻生效。「设置没存下来」比「设置没生效」轻得多。
    if (sessionStore !== null && typeof sessionId === 'string' && sessionId !== '') {
      Promise.resolve()
        .then(() => sessionStore.write(sessionId, [...set]))
        .catch((error) => {
          ctx?.logger?.warn?.('bazaar: could not persist session connectors: %s', String(error))
        })
    }
    reapply()
    return [...set]
  }

  function enabledOf(sessionId?: string): Set<string> {
    void ensureSessionEnabled(sessionId)
    return sessionId !== undefined ? (enabled.get(sessionId) ?? new Set()) : new Set()
  }

  async function ensureSessionEnabled(sessionId?: string): Promise<void> {
    if (sessionEnabledStore === null) return
    if (typeof sessionId !== 'string' || sessionId === '') return
    if (hydratedEnabled.has(sessionId)) return
    const inflight = hydratingEnabled.get(sessionId)
    if (inflight !== undefined) return inflight
    const epoch = enabledEpochs.get(sessionId) ?? 0
    const task = Promise.resolve()
      .then(() => sessionEnabledStore.read(sessionId))
      .then((snapshot) => {
        hydratedEnabled.add(sessionId)
        if ((enabledEpochs.get(sessionId) ?? 0) !== epoch) return
        if (enabled.has(sessionId)) return
        const snapshotObj: ConnectorSessionEnabledSnapshot | undefined =
          !Array.isArray(snapshot) && snapshot !== null && typeof snapshot === 'object'
            ? (snapshot as ConnectorSessionEnabledSnapshot)
            : undefined
        const rawIds: readonly unknown[] = Array.isArray(snapshot)
          ? snapshot
          : Array.isArray(snapshotObj?.ids)
            ? snapshotObj.ids
            : []
        const idSet = new Set<string>(
          rawIds.filter((id): id is string => typeof id === 'string' && id.trim() !== ''),
        )
        const serverMap = new Map<string, string>()
        if (snapshotObj !== undefined && isPlainObject(snapshotObj.servers)) {
          for (const [id, srv] of Object.entries(snapshotObj.servers)) {
            if (typeof srv === 'string' && srv.trim() !== '' && idSet.has(id)) {
              serverMap.set(id, srv.trim())
            }
          }
        }
        if (idSet.size > 0) {
          enabled.set(sessionId, idSet)
          if (serverMap.size > 0) enabledServers.set(sessionId, serverMap)
          reapply()
        }
      })
      .catch((error) => {
        ctx?.logger?.warn?.('bazaar: could not load session enabled connectors: %s', String(error))
      })
      .finally(() => {
        hydratingEnabled.delete(sessionId)
      })
    hydratingEnabled.set(sessionId, task)
    return task
  }

  function isManagedSessionEnabled(sessionId: string | undefined, connectorId: string): boolean {
    if (sessionId === undefined || sessionId === '') return true
    if (disabledOf(sessionId).has(connectorId)) return false
    if (sessionEnabledStore === null) return true
    return enabledOf(sessionId).has(connectorId)
  }

  function queueSessionWrite<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
    const previous = sessionWriteQueues.get(sessionId) ?? Promise.resolve()
    const run = previous.then(task, task)
    const tail = run.then(
      () => undefined,
      () => undefined,
    )
    sessionWriteQueues.set(sessionId, tail)
    void tail.finally(() => {
      if (sessionWriteQueues.get(sessionId) === tail) {
        sessionWriteQueues.delete(sessionId)
      }
    })
    return run
  }

  async function setSessionConnectorEnabled(
    sessionId: string,
    connectorId: string,
    nextEnabled: boolean,
    serverName?: string,
  ): Promise<{ enabled: string[]; disabled: string[] }> {
    const id = connectorId.trim()
    if (id === '') {
      await Promise.all([ensureSession(sessionId), ensureSessionEnabled(sessionId)])
      return {
        enabled: [...(enabled.get(sessionId) ?? [])],
        disabled: [...(disabled.get(sessionId) ?? [])],
      }
    }
    return queueSessionWrite(sessionId, async () => {
      await Promise.all([ensureSession(sessionId), ensureSessionEnabled(sessionId)])
      const currentEnabled = new Set(enabled.get(sessionId) ?? [])
      const currentServers = new Map(enabledServers.get(sessionId) ?? [])
      const currentDisabled = new Set(disabled.get(sessionId) ?? [])
      if (nextEnabled) {
        currentEnabled.add(id)
        if (typeof serverName === 'string' && serverName.trim() !== '') {
          currentServers.set(id, serverName.trim())
        }
        currentDisabled.delete(id)
      } else {
        currentEnabled.delete(id)
        currentServers.delete(id)
      }
      if (currentEnabled.size === 0) {
        enabled.delete(sessionId)
        enabledServers.delete(sessionId)
      } else {
        enabled.set(sessionId, currentEnabled)
        enabledServers.set(sessionId, currentServers)
      }
      if (currentDisabled.size === 0) disabled.delete(sessionId)
      else disabled.set(sessionId, currentDisabled)
      enabledEpochs.set(sessionId, (enabledEpochs.get(sessionId) ?? 0) + 1)
      epochs.set(sessionId, (epochs.get(sessionId) ?? 0) + 1)
      hydratedEnabled.add(sessionId)
      hydrated.add(sessionId)

      const enabledList = [...currentEnabled]
      const serverRecord: Record<string, string> = Object.fromEntries(currentServers.entries())
      const disabledList = [...currentDisabled]
      const writes: Array<Promise<unknown>> = []
      if (sessionEnabledStore !== null) {
        writes.push(
          Promise.resolve()
            .then(() => sessionEnabledStore.write(sessionId, enabledList, serverRecord))
            .catch((error) => {
              ctx?.logger?.warn?.(
                'bazaar: could not persist session enabled connectors: %s',
                String(error),
              )
            }),
        )
      }
      if (sessionStore !== null) {
        writes.push(
          Promise.resolve()
            .then(() => sessionStore.write(sessionId, disabledList))
            .catch((error) => {
              ctx?.logger?.warn?.('bazaar: could not persist session connectors: %s', String(error))
            }),
        )
      }
      await Promise.all(writes)
      reapply()
      return { enabled: enabledList, disabled: disabledList }
    })
  }

  function extractManagedServerName(toolName: string): string | null {
    if (!toolName.startsWith('mcp__bz_')) return null
    const sep = toolName.indexOf('__', 5)
    if (sep <= 5) return null
    return toolName.slice(5, sep)
  }

  function managedServerMatchesId(serverName: string, connectorId: string): boolean {
    if (serverName === connectorId) return true
    const clean = connectorId
      .replace(/[^A-Za-z0-9_-]/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
    if (clean === '') return false
    if (serverName === `bz_${clean}`) return true
    const dash = serverName.indexOf('-')
    if (dash > 3 && /^bz_[A-Za-z0-9_]+$/.test(serverName.slice(0, dash))) {
      return serverName.slice(dash + 1) === clean
    }
    return false
  }

  /**
   * 计算会话内要 deny 的连接器工具名（4.4：按 providerId 分组 + bz_* 托管市场连接器会话隔离）。
   *
   * 规则（spec connector-market「会话级工具门控」）：
   *   - 未活跃 provider 的连接器：其工具全部 deny；
   *   - 活跃 provider 的连接器：只 deny 该 provider 内被停用的（会话级 + 全局）；
   *   - 无活跃 provider：不产生任何停用项（空活跃集是合法空态，不能把工具全藏掉）；
   *   - `mcp__bz_*__*` 市场托管连接器：启用会话白名单后，只放行当前会话显式启用的连接器，
   *     新会话自动隔离，绝不串扰其他会话。
   *
   * 判定只在这里做一次，applyNow 拿到并集后调一次 scoped.restrict({deny})；
   * 不在任何一个连接器工具的 handler 内部判定，新增入口也漏不过去。
   */
  async function connectorNamesFor(
    agent: ConnectorAgentLike | null | undefined,
  ): Promise<string[]> {
    const map = await configMap()
    const definitions = definitionsOf()
    // 门控判定的准确性优先：这里必须等回灌完成，否则重启后的头几轮会把
    // 「上次会话停用的连接器」放行或把「已启用的连接器」误拦。
    await Promise.all([ensureSession(agent?.id), ensureSessionEnabled(agent?.id)])
    const sessionHidden = disabledOf(agent?.id)
    const names: string[] = []

    if (map.size > 0) {
      const store = await loadStore()
      const hidden = new Set<string>()

      if (providerGate !== undefined) {
        const providerId = providerGate.defaultProviderId
        const activeProviders = await providerGate.activeProvidersOf(agent?.id)
        if (Array.isArray(activeProviders) && activeProviders.length > 0) {
          const isActive = activeProviders.includes(providerId)
          for (const [id, config] of map) {
            const record = store.configs?.[id]
            const disabledByUser =
              sessionHidden.has(id) ||
              (record !== null &&
                record !== undefined &&
                typeof record === 'object' &&
                record.enabled === false)
            if (config.source === 'plugin' && typeof config.providerId !== 'string') {
              if (disabledByUser) hidden.add(id)
              continue
            }
            const owner = typeof config.providerId === 'string' ? config.providerId : providerId
            if (owner !== providerId) continue
            if (!isActive) {
              hidden.add(id)
              continue
            }
            if (disabledByUser) hidden.add(id)
          }
        }
      } else {
        for (const id of sessionHidden) hidden.add(id)
        for (const [id, record] of Object.entries(store.configs ?? {})) {
          if (record !== null && typeof record === 'object' && record.enabled === false) {
            hidden.add(id)
          }
        }
      }

      for (const id of hidden) {
        const config = map.get(id)
        if (config === undefined) continue
        names.push(...toolNamesFor(config, definitions))
      }
    }

    // 托管市场连接器（`mcp__bz_*__*`）：不在 `configMap()` 里，必须单独计算门控。
    const allowedIds =
      agent?.id !== undefined ? (enabled.get(agent.id) ?? new Set<string>()) : new Set<string>()
    const allowedServerMap =
      agent?.id !== undefined
        ? (enabledServers.get(agent.id) ?? new Map<string, string>())
        : new Map<string, string>()
    const allowedServerValues = new Set(allowedServerMap.values())

    for (const def of definitions) {
      const toolName = typeof def?.name === 'string' ? def.name : ''
      const serverName = extractManagedServerName(toolName)
      if (serverName === null) continue
      const explicitlyHidden =
        sessionHidden.has(serverName) ||
        [...sessionHidden].some((id) => managedServerMatchesId(serverName, id))
      if (explicitlyHidden) {
        names.push(toolName)
        continue
      }
      if (sessionEnabledStore !== null) {
        const explicitlyEnabled =
          allowedServerValues.has(serverName) ||
          allowedIds.has(serverName) ||
          [...allowedIds].some((id) => managedServerMatchesId(serverName, id))
        if (!explicitlyEnabled) {
          names.push(toolName)
        }
      }
    }

    return [...new Set(names)]
  }

  function release(agent: ConnectorAgentLike): void {
    const previous = applied.get(agent)
    if (previous === undefined) return
    applied.delete(agent)
    try {
      previous.dispose()
    } catch {
      // The agent scope may already be gone.
    }
  }

  /**
   * 按 agent 串行化地重放工具限制。
   *
   * 旧实现用一个模块级 `applying` 布尔做重入保护：`setSession()` 自己会调一次
   * `reapply()`，紧接着调用方的 `reapply(agent)` 就会命中这个布尔而直接返回，
   * 于是"取消本会话停用"这类真实变更被静默丢掉——deny 一直是旧的。
   * 这里改成每个 agent 一条 promise 队列：并发调用排队，谁也不会被吞。
   */
  function applyToAgent(agent: ConnectorAgentLike | null | undefined): Promise<void> {
    if (disposed) return Promise.resolve()
    if (agent === null || agent === undefined || typeof agent !== 'object') return Promise.resolve()
    live.add(agent)
    const tail = applyQueue.get(agent) ?? Promise.resolve()
    const next = tail
      .then(() => applyNow(agent))
      .catch((error) => {
        ctx?.logger?.warn?.('bazaar: could not restrict connector tools: %s', String(error))
      })
    applyQueue.set(agent, next)
    return next
  }

  async function applyNow(agent: ConnectorAgentLike): Promise<void> {
    const scopedRaw = agent?.ctx?.get?.('tools') ?? agent?.ctx?.tools
    const scoped = asToolsService(scopedRaw)
    if (scoped === null || typeof scoped.restrict !== 'function') return
    const deny = await connectorNamesFor(agent)
    const key = deny.slice().sort().join(',')
    const previous = applied.get(agent)
    if (previous !== undefined && previous.key === key) return
    release(agent)
    if (deny.length === 0) return
    const dispose = scoped.restrict({ deny })
    applied.set(agent, { key, dispose: typeof dispose === 'function' ? dispose : () => {} })
  }

  function reapply(agent?: ConnectorAgentLike): Promise<void> | undefined {
    if (disposed) return undefined
    if (agent !== undefined) return applyToAgent(agent)
    // Only agents seen through lifecycle events are tracked. Calling
    // ctx.get('agents') from a plugin scope that may already be inactive
    // throws "cannot get required service ... in inactive context" during
    // hot reloads, so never use the registry as a safety net here.
    for (const candidate of live) void applyToAgent(candidate)
    return Promise.resolve()
  }

  // ---------------------------------------------------------------- 连接动作

  async function waitForTools(config: ConnectorConfigItem, timeoutMs: number): Promise<string[]> {
    const started = nowMs()
    for (;;) {
      const tools = toolNamesFor(config, definitionsOf())
      if (tools.length > 0) return tools
      if (nowMs() - started >= timeoutMs) return []
      await new Promise((resolve) => setTimeout(resolve, probeIntervalMs))
    }
  }

  function handoff(config: ConnectorConfigItem, capability?: UiCapability): OAuthHandoffAction {
    const origin =
      typeof options.publicOrigin === 'string' ? options.publicOrigin.replace(/\/$/, '') : ''
    const base = origin === '' ? connectorUiPath : `${origin}${connectorUiPath}`
    // 管理页支持深链时直接把 id 带过去；不支持就保持原样，靠 connectorUiHint 让
    // 用户搜索——两种情况上层看到的结构一致，只是 url 里多一个参数。
    const deepLinkParam =
      capability !== undefined && capability.supported === true
        ? capability.param
        : DEEP_LINK_PARAM_OFF
    const url =
      deepLinkParam === DEEP_LINK_PARAM_OFF
        ? base
        : connectorUiUrlFor({
            base,
            serverName: typeof config?.serverName === 'string' ? config.serverName : '',
            configId: typeof config?.id === 'string' ? config.id : '',
            deepLinkParam,
          })
    return oauthHandoffAction(config, {
      url,
      nextAction: 'redirect',
      expireAt: nowMs() + 300000,
    })
  }

  /**
   * 连接一条连接器。WorkBuddy 语义：同一条连接同时只有一个动作在跑。
   */
  async function connect(id: string, input: ConnectInput = {}): Promise<ConnectorConnectResult> {
    const map = await configMap()
    const config = map.get(id)
    const claim = operations.claim(id, {
      action: typeof input.action === 'string' ? input.action : undefined,
    })
    if (!claim.granted) {
      return normalizeConnectResult({
        requestId: claim.requestId,
        connecting: true,
        state: await stateOf(id, undefined),
      })
    }
    const { opId, requestId } = claim
    const stillCurrent = (): boolean => operations.isCurrent(id, opId)
    try {
      if (config === undefined) {
        return normalizeConnectResult({ requestId, error: new Error(`未知连接器：${id}`) })
      }
      // 只有 oauth 交接才需要它，但探测本身是缓存 + 失败即"不支持"，代价可忽略。
      const capability = await uiCapability()
      const sessionId = typeof input.sessionId === 'string' ? input.sessionId : undefined
      // 桥接的前置判断：这条连接如果已经由连接器管理页建好，就不要再写一份 patch。
      // 同一个 serverName 写两处，重启后两份配置会互相覆盖，谁后加载谁说了算。
      const externalEntry =
        config.source === 'catalog' ? (await sharedState())?.byConnector?.get(id) : undefined
      if (externalEntry !== undefined && externalEntry.enabled) {
        const settledState = await stateOf(id, sessionId, {
          connecting: false,
          pending: false,
        })
        if (settledState?.connected === true) {
          return normalizeConnectResult({ requestId, success: true, state: settledState })
        }
        if (externalEntry.authMode === 'oauth' && externalEntry.authorized !== true) {
          return normalizeConnectResult({
            requestId,
            needsAuth: true,
            authStart: { ...handoff(config, capability) },
            state: settledState,
          })
        }
        return normalizeConnectResult({
          requestId,
          error: new Error(
            `该连接器由连接器管理页（${connectorUiPath}）管理，请在那里完成连接或修复；` +
              `本插件不改写它的配置（serverName: ${externalEntry.serverName}）`,
          ),
          state: settledState,
        })
      }
      const record = await configRecord(id)

      // 显式补进来的凭据优先落库，再谈连接。字段名取自目录的 credentialFields。
      const primaryKey = credentialFieldsOf(config)[0]?.key ?? 'token'
      if (input.credentials !== null && typeof input.credentials === 'object') {
        record.credentials = {
          ...plainStringMap(record.credentials),
          ...plainStringMap(input.credentials),
        }
      }
      if (typeof input.token === 'string' && input.token.trim() !== '') {
        record.credentials = {
          ...plainStringMap(record.credentials),
          [primaryKey]: input.token.trim(),
        }
        record.token = input.token.trim()
      }
      if (typeof input.header === 'string' && input.header.trim() !== '') {
        record.headers = { ...(record.headers ?? {}), __headerName: input.header.trim() }
      }
      if (isPlainObject(input.headers)) {
        record.headers = { ...(record.headers ?? {}), ...input.headers }
      }
      if (isPlainObject(input.env)) {
        record.env = { ...(record.env ?? {}), ...input.env }
      }

      if (config.source === 'plugin') {
        record.bound = true
        record.enabled = true
        await touchAndSave(record)
        if (typeof sessionId === 'string') {
          const next = new Set(disabledOf(sessionId))
          next.delete(id)
          setSession(sessionId, [...next])
        }
        const tools = await waitForTools(config, probeTimeoutMs)
        if (!stillCurrent()) return normalizeConnectResult({ requestId, cancelled: true })
        emitState(id)
        if (tools.length > 0) {
          return normalizeConnectResult({
            requestId,
            success: true,
            state: await stateOf(id, sessionId),
          })
        }
        return normalizeConnectResult({
          requestId,
          error: new Error('插件已启用，但宿主没有注册任何工具'),
          state: await stateOf(id, sessionId),
        })
      }

      // 目录连接器：OAuth 走授权页；token 类要有凭据；其余直接落 patch。
      const auth = config.auth ?? { mode: 'none' }
      const settled: Partial<ConnectorState> = { connecting: false, pending: false }
      if (auth.mode === 'oauth2-pkce' && record.bound !== true) {
        return normalizeConnectResult({
          requestId,
          needsAuth: true,
          authStart: { ...handoff(config, capability) },
          state: await stateOf(id, sessionId, settled),
        })
      }
      // 走到这一步说明本次动作自己就持有 pending 位，早退状态里不该再显示"连接中"。
      if (credentialsRequired(config) && !credentialsSatisfied(config, record.credentials)) {
        return normalizeConnectResult({
          requestId,
          needsTokenConfig: true,
          form: { ...tokenConfigAction(config, { existing: record }) },
          state: await stateOf(id, sessionId, settled),
        })
      }

      // specFor 已经把凭据按目录声明的绑定位置折叠进 headers/env。
      const spec = specFor(config, record)
      if (provisioner !== null) {
        // 1.1.0：落盘 + 热挂载。挂载成功即当场可用，不再等 HMR 或重启；
        // 挂不上时保持「已写入、待重启」的诚实回报，而不是假装成功。
        const mounted = await provisioner.connect({ id: `bz-${config.id}`, spec })
        if (!stillCurrent()) return normalizeConnectResult({ requestId, cancelled: true })
        if (mounted?.ok === false) {
          const message = String(mounted.message ?? '连接未能挂载')
          record.lastReason = {
            code: mounted.code ?? 'BAZAAR_CONNECTOR_HOT_APPLY',
            message,
          }
          await saveStore()
          return normalizeConnectResult({
            requestId,
            connecting: true,
            error: new Error(message),
            state: await stateOf(id, sessionId, { connecting: false, pending: false }),
          })
        }
        record.bound = mounted?.applied === true
        record.enabled = true
        record.patchManaged = true
        record.patchName = spec.name
        record.updatedAt = nowMs()
        if (mounted?.applied === true) delete record.lastReason
        else {
          record.lastReason = {
            code: 'restart-required',
            message: '连接配置已写入 profile，重启 DSH 后生效',
          }
        }
        await saveStore()
        emitState(id)

        if (mounted?.applied === true) {
          // 挂载成功不保证工具已经同步完（宿主侧 `connection.ready` 才阻塞到位），
          // 因此仍探一次；探不到也不算失败——这条连接确实是活的。
          const probed: ConnectorConfigItem = { ...config, prefix: `${MCP_PREFIX}${spec.name}__` }
          await waitForTools(probed, probeTimeoutMs)
          if (!stillCurrent()) return normalizeConnectResult({ requestId, cancelled: true })
          return normalizeConnectResult({
            requestId,
            success: true,
            state: await stateOf(id, sessionId),
          })
        }
        return normalizeConnectResult({
          requestId,
          connecting: true,
          state: await stateOf(id, sessionId, { connecting: false, pending: false }),
        })
      }
      const written = await patchWriter.write((content) => {
        const result = upsertMcpServers(content, [spec])
        return result.content === content ? undefined : result.content
      })
      if (written?.ok === false) {
        return normalizeConnectResult({
          error: new Error(String(written.message ?? '写入 profile patch 失败')),
        })
      }
      if (!stillCurrent()) return normalizeConnectResult({ requestId, cancelled: true })
      record.bound = true
      record.enabled = true
      record.patchManaged = true
      record.patchName = spec.name
      record.updatedAt = nowMs()
      delete record.lastReason
      await saveStore()
      emitState(id)

      const probed: ConnectorConfigItem = { ...config, prefix: `${MCP_PREFIX}${spec.name}__` }
      const tools = await waitForTools(probed, probeTimeoutMs)
      if (!stillCurrent()) return normalizeConnectResult({ requestId, cancelled: true })
      if (tools.length > 0) {
        return normalizeConnectResult({
          requestId,
          success: true,
          state: await stateOf(id, sessionId),
        })
      }
      // patch 已写但宿主尚未挂载：这是"待重启"，不是失败。
      record.lastReason = {
        code: 'restart-required',
        message: '连接配置已写入 profile，重启 DSH 后生效',
      }
      await saveStore()
      return normalizeConnectResult({
        requestId,
        connecting: true,
        state: await stateOf(id, sessionId, { connecting: false, pending: false }),
      })
    } catch (error) {
      emitState(id)
      return normalizeConnectResult({ requestId, error })
    } finally {
      operations.release(id, opId)
    }
  }

  async function repairConnect(
    id: string,
    input: ConnectInput = {},
  ): Promise<ConnectorConnectResult> {
    return connect(id, { ...input, action: 'repairConnect' })
  }

  async function cancelConnect(id: string): Promise<ConnectorConnectResult> {
    const cancelled = operations.cancel(id)
    if (cancelled === undefined) {
      return normalizeConnectResult({ error: new Error('没有正在进行的连接动作') })
    }
    emitState(id)
    return normalizeConnectResult({
      requestId: cancelled.requestId,
      cancelled: true,
      state: await stateOf(id, undefined),
    })
  }

  async function disconnect(id: string): Promise<ConnectorConnectResult> {
    const map = await configMap()
    const config = map.get(id)
    if (config === undefined) {
      return normalizeConnectResult({ error: new Error(`未知连接器：${id}`) })
    }
    // 管理页建立的连接，凭据与 patch 都在对方那边：本地删不掉，也不该假装删掉了。
    const externalEntry =
      config.source === 'catalog' ? (await sharedState(true))?.byConnector?.get(id) : undefined
    if (externalEntry !== undefined) {
      return normalizeConnectResult({
        error: new Error(
          `该连接由连接器管理页（${connectorUiPath}）建立，请在那边断开（key: ${externalEntry.key}）`,
        ),
        state: await stateOf(id, undefined),
      })
    }
    const record = await configRecord(id)
    try {
      if (
        provisioner !== null &&
        record.patchManaged === true &&
        typeof record.patchName === 'string'
      ) {
        // 先卸挂载再删盘：反过来的话，落盘失败会留下一条「配置没了但连接还活着」的条目，
        // 而面板已经显示断开。
        const dropped = await provisioner.disconnect({
          id: `bz-${config.id}`,
          serverName: record.patchName,
        })
        if (dropped?.ok === false) {
          return normalizeConnectResult({
            error: new Error(String(dropped.message ?? '断开失败')),
          })
        }
      } else if (record.patchManaged === true && typeof record.patchName === 'string') {
        const targetPatchName = record.patchName
        await patchWriter.write((content) => {
          const result = removeMcpServer(content, targetPatchName)
          return result.removed === true ? result.content : undefined
        })
      }
      record.bound = false
      record.patchManaged = false
      record.lastReason = { code: 'unbound', message: '尚未连接' }
      await touchAndSave(record)
      emitState(id)
      return normalizeConnectResult({ disconnected: true, state: await stateOf(id, undefined) })
    } catch (error) {
      return normalizeConnectResult({ error })
    }
  }

  /** 解绑：撤销本地凭据 + 断开 + 清掉 patch 残留。 */
  async function unbind(id: string): Promise<ConnectorConnectResult> {
    const map = await configMap()
    const config = map.get(id)
    const externalEntry =
      config !== undefined && config.source === 'catalog'
        ? (await sharedState(true))?.byConnector?.get(id)
        : undefined
    if (externalEntry !== undefined) {
      // 本地没有凭据可清；远端 revoke 属于管理页的职责，这里只把话说清楚。
      return normalizeConnectResult({
        error: new Error(
          `该连接由连接器管理页（${connectorUiPath}）持有授权，解绑请在那边操作，否则远端 token 仍有效`,
        ),
        state: await stateOf(id, undefined),
      })
    }
    const record = await configRecord(id)
    record.token = ''
    record.headers = {}
    record.env = {}
    await saveStore()
    const result = await disconnect(id)
    emitState(id)
    return result
  }

  /**
   * 令牌外两个可编辑字段（headers / env）的更新线完全一致：
   * 归一新值、写回落盘；已连接且 patch 管理时走修复重连，否则广播状态。判据只写这一处。
   */
  async function updateConnectorField(
    id: string,
    field: 'headers' | 'env',
    value: unknown,
  ): Promise<ConnectorConnectResult> {
    const record = await configRecord(id)
    record[field] = isPlainObject(value) ? { ...value } : {}
    await touchAndSave(record)
    if (
      record.bound === true &&
      record.patchManaged === true &&
      typeof record.patchName === 'string'
    ) {
      return connect(id, { action: 'repairConnect' })
    }
    emitState(id)
    return normalizeConnectResult({ success: true, state: await stateOf(id, undefined) })
  }

  async function updateHeaders(id: string, headers: unknown): Promise<ConnectorConnectResult> {
    return updateConnectorField(id, 'headers', headers)
  }

  async function updateEnv(id: string, env: unknown): Promise<ConnectorConnectResult> {
    return updateConnectorField(id, 'env', env)
  }

  /** 会话内启用/停用一条连接器（不写 patch，只影响当前会话可见性）。 */
  async function setEnabled(
    id: string,
    enabled?: boolean,
    sessionId?: string,
  ): Promise<SetEnabledResult> {
    const record = await configRecord(id)
    record.enabled = enabled !== false
    await touchAndSave(record)
    if (typeof sessionId === 'string') {
      const next = new Set(disabledOf(sessionId))
      if (enabled === false) next.add(id)
      else next.delete(id)
      setSession(sessionId, [...next])
    }
    emitState(id)
    return { id, enabled: record.enabled, disabled: [...disabledOf(sessionId)] }
  }

  async function setPatchedDisabled(
    id: string,
    disabledFlag: boolean,
  ): Promise<SetPatchedDisabledResult> {
    const record = await configRecord(id)
    if (record.patchManaged !== true || typeof record.patchName !== 'string') {
      throw new Error(`连接器 ${id} 没有受管的 patch 条目`)
    }
    const targetPatchName = record.patchName
    if (provisioner !== null) {
      // 走 provisioner 的写队列：patch 是全 profile 共享的一份文档，读-改-写必须串行
      // 且带版本校验，否则会和 `dsh-mcp-connector` / `dsh-market` 的写入互相覆盖。
      const written = await provisioner.setPatchDisabled(targetPatchName, disabledFlag === true)
      if (written?.ok === false) {
        throw new Error(String(written.message ?? '写入 profile patch 失败'))
      }
    } else {
      const written = await patchWriter.write((content) =>
        setMcpDisabled(content, targetPatchName, disabledFlag === true),
      )
      if (written?.ok === false) {
        throw new Error(String(written.message ?? '写入 profile patch 失败'))
      }
    }
    record.enabled = disabledFlag !== true
    await touchAndSave(record)
    emitState(id)
    return { id, disabled: disabledFlag === true }
  }

  // ---------------------------------------------------------------- 目录网关

  function matchQuery(item: ConnectorConfigItem, query: string): boolean {
    if (query === '') return true
    return [item.id, item.name, item.vendor, item.summary, item.category, ...(item.tags ?? [])]
      .join(' ')
      .toLowerCase()
      .includes(query)
  }

  /** 等价于 WorkBuddy 的 `createConnectorCatalogGateway`：list / listPage / search / lookup。 */
  function gateway(): ConnectorCatalogGateway {
    return {
      async list({
        query = '',
        category,
        page = 1,
        pageSize = 24,
        includeStateful = false,
        sessionId,
      }: GatewayListOptions = {}) {
        const { items } = await configs()
        const needle = String(query).trim().toLowerCase()
        const filtered = items
          .filter((item) => category === undefined || item.category === category)
          .filter((item) => matchQuery(item, needle))
        const start = (page - 1) * pageSize
        const slice = filtered.slice(start, start + pageSize)
        const pageItems = includeStateful
          ? await Promise.all(
              slice.map(async (item) => ({ ...item, state: await stateOf(item.id, sessionId) })),
            )
          : slice
        return {
          items: pageItems,
          total: filtered.length,
          page,
          pageSize,
          hasMore: start + pageSize < filtered.length,
        }
      },
      async listPage(
        start = 0,
        limit = 50,
        { includeStateful = false, sessionId }: GatewayListPageOptions = {},
      ) {
        const { items } = await configs()
        const slice = items.slice(start, start + limit)
        const pageItems = includeStateful
          ? await Promise.all(
              slice.map(async (item) => ({ ...item, state: await stateOf(item.id, sessionId) })),
            )
          : slice
        return {
          items: pageItems,
          total: items.length,
          start,
          limit,
          hasMore: start + limit < items.length,
        }
      },
      async search(query: unknown, { limit = 20, sessionId }: GatewaySearchOptions = {}) {
        const needle = String(query ?? '')
          .trim()
          .toLowerCase()
        const { items } = await configs()
        const hits = items.filter((item) => matchQuery(item, needle)).slice(0, limit)
        return {
          items: await Promise.all(
            hits.map(async (item) => ({ ...item, state: await stateOf(item.id, sessionId) })),
          ),
          total: hits.length,
        }
      },
      async lookup(ids: unknown, { sessionId }: GatewayLookupOptions = {}) {
        const map = await configMap()
        const items: ConnectorConfigWithState[] = []
        for (const id of Array.isArray(ids) ? ids : []) {
          if (typeof id !== 'string') continue
          const config = map.get(id)
          if (config === undefined) continue
          items.push({ ...config, state: await stateOf(id, sessionId) })
        }
        return { items, total: items.length }
      },
    }
  }

  // ---------------------------------------------------------------- 视图（兼容旧调用）

  async function connectorViews(): Promise<{ items: ConnectorPluginView[]; total: number }> {
    const plugins = await listPlugins()
    const definitions = definitionsOf()
    const counts = new Map<string, number>()
    const samples = new Map<string, { name: string; description: string | null }>()
    for (const definition of definitions) {
      const owner = connectorToolOwner(definition.name, plugins)
      if (owner === undefined) continue
      counts.set(owner.id, (counts.get(owner.id) ?? 0) + 1)
      if (!samples.has(owner.id)) {
        samples.set(owner.id, {
          name: definition.name,
          description: typeof definition.description === 'string' ? definition.description : null,
        })
      }
    }
    const items: ConnectorPluginView[] = plugins.map((plugin) => ({
      id: plugin.id,
      name: plugin.name,
      packageName: plugin.packageName,
      version: plugin.version,
      description: plugin.description,
      toolCount: counts.get(plugin.id) ?? 0,
      sampleTool: samples.get(plugin.id) ?? null,
      prefixes: plugin.prefixes,
    }))
    return { items, total: items.length }
  }

  // ---------------------------------------------------------------- 生命周期

  function init(): void {
    if (typeof ctx?.on !== 'function') return
    const hook = (event: string, handler: (...args: unknown[]) => unknown): void => {
      try {
        ctx.on?.(event, handler)
      } catch (error) {
        ctx.logger?.warn?.('bazaar: connector hook %s failed: %s', event, String(error))
      }
    }
    hook('agent/created', (payload) => {
      void applyToAgent(agentFromPayload(payload))
    })
    hook('agent/disposed', (payload) => {
      const agent = agentFromPayload(payload)
      if (agent === undefined) return
      release(agent)
      live.delete(agent)
    })
    hook('agent/pre-step', async (payload, next) => {
      try {
        await applyToAgent(agentFromPayload(payload))
      } catch {
        // A connector gate failure must never break the step.
      }
      return typeof next === 'function' ? (next as () => unknown)() : undefined
    })
    hook('tools/change', () => {
      reapply()
    })
  }

  function onStateChange(listener: unknown): Disposer {
    if (typeof listener !== 'function') return () => {}
    const fn = listener as StateChangeListener
    stateListeners.add(fn)
    return () => {
      stateListeners.delete(fn)
    }
  }

  function dispose(): void {
    disposed = true
    for (const agent of [...live]) release(agent)
    live.clear()
    applied.clear()
    disabled.clear()
    enabled.clear()
    enabledServers.clear()
    hydrated.clear()
    hydrating.clear()
    hydratedEnabled.clear()
    hydratingEnabled.clear()
    epochs.clear()
    enabledEpochs.clear()
    sessionWriteQueues.clear()
    stateListeners.clear()
    operations.reset()
  }

  return {
    init,
    dispose,
    get profileDir(): string {
      return profileDir
    },
    get patchPath(): string {
      return patchPath
    },
    get dataDir(): string {
      return dataDir
    },
    listPlugins,
    connectorViews,
    catalog: readCatalog,
    configs,
    states,
    /**
     * 把某个会话的停用表从磁盘灌进内存后，再答一次（1.1.0）。
     *
     * 面板路由要在**同一处**拿到「已回灌的 `disabledOf()`」，而回灌是异步的、
     * `disabledOf()` 是同步的——中间必须有人 `await` 一次。这个入口就是那一步：
     * 返回的就是回灌之后的集合，调用方不用自己记得先后顺序。
     */
    disabledOfPersisted: async (sessionId?: string): Promise<string[]> => {
      await ensureSession(sessionId)
      return [...disabledOf(sessionId)]
    },
    enabledOfPersisted: async (sessionId?: string): Promise<string[]> => {
      await ensureSessionEnabled(sessionId)
      return [...enabledOf(sessionId)]
    },
    enabledOf,
    isManagedSessionEnabled,
    setSessionConnectorEnabled,
    /** 连接器管理页（dsh-mcp-connector）的存储视图，供工具/UI 排查"为什么显示已连接"。 */
    shared: () => sharedState(true),
    /** 管理页是否已支持按 id 深链；面板据此决定提示文案与跳转参数。 */
    uiCapability,
    stateOf,
    gateway,
    connect,
    repairConnect,
    cancelConnect,
    disconnect,
    unbind,
    updateHeaders,
    updateEnv,
    setEnabled,
    setPatchedDisabled,
    recordUiOpen,
    onStateChange,
    pendingOperations: () => operations.pending(),
    disabledOf,
    setSession,
    reapply,
  }
}
