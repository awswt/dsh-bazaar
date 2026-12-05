/**
 * 内置 workbuddy provider（任务 2.7 的骨架，自注册）。
 *
 * 本模块做「声明面 + 五域方法委托」：impl 里每个方法都转调插件既有实例（portal / market /
 * connectors / accounts），**不复制也不改写**它们的内部行为。
 *
 * 返回体纪律：一律「领域结构 + ok」，不另立 DTO。providerId 与 qualifiedName 由
 * 分组返回层补，这里不补，避免两处各写一遍归一逻辑。
 */

import {
  ACCOUNT_ACTIONS,
  type ProviderContractInput,
  type ProviderDeclarationProjection,
} from '../../provider/contract.js'
import { CODES, fail, isAuthRequiredCode, ok } from '../../provider/errors.js'
import {
  installSkill as installSkillFromMarket,
  type SkillPortalLike,
} from '../../core/skill-install.js'
import type { OAuthSessionStore } from '../../core/oauth-session.js'
import { clampPage, clampPageSize, messageOf } from '../../core/util.js'
import type { FailEnvelope, LoggerLike, OkEnvelope, PlainObject } from '../../types/common.js'
import { createConnectorCatalog, type ConnectorCatalog } from './connector-catalog.js'
import type { ConnectorPluginConfig, PluginIndexClassification } from './connector-plugins.js'
import {
  createConnectorStore,
  type ConnectorActionParams,
  type ConnectorCatalogViewItem,
  type ConnectorStore,
  type ConnectorStoreCredentialsLike,
  type ConnectorStoreProvisionerLike,
  type OAuthClientOverride,
  type ResolvedConnectorTarget,
  type ServerSideAuthChannel,
} from './connector-store.js'
import type {
  PortalConnectorListResult,
  PortalListConnectorsOptions,
  PortalListExpertsOptions,
  PortalListSkillsOptions,
  PortalServerSideAuthStartResult,
  PortalServerSideAuthStatusResult,
} from './portal.js'
import type { TokenResponse } from '../../core/oauth-flow.js'

/** 内置 provider 的 id。与入口的 BUILTIN_PROVIDER_ID 同值，用例里有断言守。 */
export const PROVIDER_ID = 'workbuddy'

/** 展示名。界面只显示这个；多库同名冲突时才用 id 作限定前缀。 */
export const DISPLAY_NAME = 'WorkBuddy'

/** 本库上游一页最多 24 条；超过它会直接被上游截断，所以钳在这里而不是 pipe 里。 */
const MAX_PAGE_SIZE = 24

export interface WorkbuddyPortalLike {
  listExperts?(options?: PortalListExpertsOptions): Promise<unknown>
  getExpert?(idOrSlug: unknown): Promise<unknown>
  listSkills?(options?: PortalListSkillsOptions): Promise<unknown>
  listBuddyConnectors?(
    options?: PortalListConnectorsOptions,
  ): Promise<Partial<PortalConnectorListResult>>
  post?(endpoint: string, body: PlainObject): Promise<unknown>
  available?(): Promise<boolean>
  startServerSideConnectorAuth?(oauthName: unknown): Promise<PortalServerSideAuthStartResult>
  serverSideConnectorStatus?(oauthName: unknown): Promise<PortalServerSideAuthStatusResult>
  fetchServerSideConnectorToken?(oauthName: unknown): Promise<TokenResponse>
  revokeServerSideConnectorAuth?(oauthName: unknown): Promise<{ ok: boolean }>
}

export interface WorkbuddyMarketLike {
  listExperts?(options?: PortalListExpertsOptions): Promise<unknown>
  listCos?(options?: PortalListExpertsOptions): Promise<unknown>
  getExpert?(idOrPlugin: unknown): Promise<unknown>
  getCosExpert?(idOrPlugin: unknown): Promise<unknown>
  categories?(): Promise<unknown>
  marketSize?(): Promise<number>
}

export interface WorkbuddyConnectorPluginEntry {
  id: string
  name?: string
  description?: string
  toolCount?: number
  connector?: boolean
}

export interface WorkbuddyConnectorLiveState {
  connected?: boolean
  connecting?: boolean
  reason?: string | null
}

export interface WorkbuddySharedConnection {
  serverName?: string | null
  key?: string | null
  transport?: string | null
  authMode?: string | null
  enabled?: boolean
  authorized?: boolean
  grantExpiresAt?: number | null
  grantExpired?: boolean
  pendingAuthorization?: boolean
  lastError?: string | null
}

export interface WorkbuddyCatalogConfigItem {
  id: string
  name?: string
  description?: string
  summary?: string
  vendor?: string
  category?: string
  tags?: string[]
  serverName?: string | null
  servers?: Array<{ transport?: unknown }>
  auth?: { mode?: string }
  source?: string
}

export interface WorkbuddyConnectorsLike {
  connectorViews?(): Promise<{ items?: WorkbuddyConnectorPluginEntry[]; total?: number }>
  catalog?(): Promise<{ items?: unknown[]; total?: number; categories?: unknown[] }>
  states?(): Promise<unknown>
  shared?(): Promise<{ byConnector?: Map<string, WorkbuddySharedConnection> } | undefined>
  configs?(): Promise<{ items?: WorkbuddyCatalogConfigItem[]; total?: number }>
}

export interface WorkbuddyAccountsLike {
  list(): Promise<unknown>
  action(action: string, params?: PlainObject): Promise<unknown>
}

export interface WorkbuddyConnectorPluginsLike {
  getConnectorConfig(dir: unknown): Promise<ConnectorPluginConfig | null | undefined>
  getIndexClassification?(): Promise<PluginIndexClassification | null>
}

export interface WorkbuddyProviderConfig {
  allowHosts?: readonly string[]
  allowInsecureLoopback?: boolean
  dataDir?: string
  cacheDir?: string
  githubClientId?: string | null
  oauthClients?: Record<string, OAuthClientOverride> | null
  logger?: LoggerLike
}

export interface WorkbuddyProviderDeps {
  portal?: WorkbuddyPortalLike
  market?: WorkbuddyMarketLike
  connectors?: WorkbuddyConnectorsLike
  accounts?: WorkbuddyAccountsLike
  connectorPlugins?: WorkbuddyConnectorPluginsLike
  connectorCatalog?: ConnectorCatalog
  connectorStore?: ConnectorStore
  connectorProvisioner?: ConnectorStoreProvisionerLike | null
  credentials?: ConnectorStoreCredentialsLike | null
  oauthSessions?: OAuthSessionStore | null
  redirectUriFor?: (() => string | null) | null
  serverSideAuth?: ServerSideAuthChannel | null
  sessionEnabledFor?:
    | ((
        sessionId: string | undefined,
        connectorId: string,
        source?: string,
      ) => boolean | Promise<boolean>)
    | null
  onSessionConnect?:
    ((sessionId: string, connectorId: string, serverName?: string) => Promise<void> | void) | null
  config?: WorkbuddyProviderConfig
}

export interface WorkbuddyRegistryLike {
  register?(
    candidate: ProviderContractInput,
  ): Promise<OkEnvelope<{ provider: ProviderDeclarationProjection }> | FailEnvelope>
}

function asRecord(value: unknown): PlainObject | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  return value as PlainObject
}

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code
    return typeof code === 'string' ? code : undefined
  }
  return undefined
}

function errorDetailsOf(error: unknown): PlainObject | undefined {
  if (typeof error === 'object' && error !== null && 'details' in error) {
    return asRecord((error as { details?: unknown }).details)
  }
  return undefined
}

/**
 * 构造内置 provider 的契约对象。
 */
export function createWorkbuddyProvider(deps?: WorkbuddyProviderDeps): ProviderContractInput {
  const portal = deps?.portal
  const market = deps?.market
  const connectors = deps?.connectors
  const accounts = deps?.accounts
  const connectorPlugins = deps?.connectorPlugins
  const config: WorkbuddyProviderConfig = deps?.config ?? {}

  // provider 自己的连接器目录：目录端点负责「有哪些连接器」，插件包负责「连到哪」。
  // 两者分开是因为成本差三个量级：翻 60 页拿到 1200 条，而每解一个插件包要两次 Range。
  // 列表阶段只跑前者；serverName / url 在真正连接时才解（见 resolveConnectorTarget）。
  const connectorCatalog =
    deps?.connectorCatalog ??
    (portal === undefined
      ? undefined
      : createConnectorCatalog({
          portal,
          cacheDir: config.cacheDir,
          logger: config.logger,
        }))

  /**
   * 把一个目录条目补成「可连接目标」：解出插件包里的 serverName / url / timeout。
   *
   * 只在连接、复制配置、详情这三种需要真实端点的地方调用——列表不调用。
   * 解不出来时返回 undefined，调用方按「目录有名字但拿不到端点」处理，不能假装能连。
   */
  async function resolveConnectorTarget(
    item: ConnectorCatalogViewItem | null | undefined,
  ): Promise<ResolvedConnectorTarget | undefined> {
    if (item === undefined || item === null) return undefined
    if (connectorPlugins === undefined) return undefined
    const candidates = [item.pluginDir, item.serverConnectorName, item.serverName, item.id].filter(
      (value, idx, arr): value is string =>
        typeof value === 'string' && value !== '' && arr.indexOf(value) === idx,
    )
    let plugin: ConnectorPluginConfig | null | undefined
    for (const dir of candidates) {
      plugin = await connectorPlugins.getConnectorConfig(dir)
      if (plugin !== undefined && plugin !== null) break
    }
    if (plugin === undefined || plugin === null) return undefined
    return {
      id: item.id,
      serverName: plugin.serverName ?? item.serverConnectorName ?? null,
      url: plugin.url ?? null,
      transport: plugin.transport ?? 'streamable-http',
      command: plugin.command ?? null,
      args: Array.isArray(plugin.args) ? plugin.args : [],
      env: plugin.env ?? null,
      headers: plugin.headers ?? null,
      timeoutMs: plugin.timeoutMs ?? null,
      authMode: plugin.authMode ?? item.authMode ?? null,
      displayName: plugin.displayName ?? item.name ?? item.id,
      examplesZh: plugin.examplesZh ?? item.examplesZh ?? [],
      examplesEn: plugin.examplesEn ?? item.examplesEn ?? [],
    }
  }

  /**
   * 连接器视图：三路来源合到一处，但每条都带 `source` 与「能不能动」。
   *
   *   1. `plugin`  —— 已装 DSH 连接器插件（真实工具数决定是否已连接）；
   *   2. `catalog` —— 本 provider 自己的市场目录（可连接、需授权自己跑）；
   *   3. `external`—— 由 dsh-mcp-connector 建立的连接，**只读展示**。
   *
   * 第 3 类不因为「能被看到」就变成「能被本插件改写」：它的授权与配置在别处，
   * 本插件连断开都不做（`docs/connector-market.md` §4.3）。
   */
  async function combinedConnectorViews(): Promise<{
    items: ConnectorCatalogViewItem[]
    total: number
  }> {
    const merged = new Map<string, ConnectorCatalogViewItem>()

    if (connectors !== undefined) {
      const pluginView =
        typeof connectors.connectorViews === 'function'
          ? await connectors.connectorViews().catch(() => ({ items: [] }))
          : { items: [] }
      const pluginItems = Array.isArray(pluginView?.items) ? pluginView.items : []
      const stateView =
        typeof connectors.states === 'function'
          ? await connectors.states().catch(() => ({ items: {} }))
          : { items: {} }
      const stateRecord = asRecord(stateView)
      const stateMap = asRecord(stateRecord?.items) ?? {}

      for (const plugin of pluginItems) {
        const toolCount = Number(plugin.toolCount ?? 0) || 0
        const liveState = asRecord(stateMap[plugin.id]) as WorkbuddyConnectorLiveState | undefined
        const connected = liveState?.connected === true || toolCount > 0
        // 跳过无工具且未显式声明 connector 的模型/面板类 DSH 插件，避免把连接器面板塞满 0 工具条目。
        if (connected !== true && plugin.connector !== true) continue
        merged.set(plugin.id, {
          id: plugin.id,
          name: plugin.name ?? plugin.id,
          displayName: plugin.name ?? plugin.id,
          description: plugin.description ?? '',
          summary: plugin.description ?? '',
          vendor: 'DSH 插件',
          category: 'local',
          transport: 'plugin',
          tools: toolCount,
          connected,
          state: {
            connected,
            connecting: liveState?.connecting === true,
            reason: liveState?.reason ?? null,
          },
          source: 'plugin',
          catalogOnly: false,
          external: null,
        })
      }
    }

    if (connectorCatalog !== undefined) {
      const [listed, classification] = await Promise.all([
        connectorCatalog.list({ page: 1, pageSize: 200 }).catch(() => undefined),
        typeof connectorPlugins?.getIndexClassification === 'function'
          ? connectorPlugins.getIndexClassification().catch(() => null)
          : Promise.resolve(null),
      ])
      const catalogItems = listed !== undefined && listed.ok === true ? listed.items : []
      const partialCatalog = listed !== undefined && listed.ok === true && listed.partial === true
      for (const item of catalogItems) {
        if (merged.has(item.id)) continue
        const connected = item.connected === true
        let kind = 'unknown'
        let mcpAvailable = true
        if (classification !== null && classification !== undefined) {
          const dirs = [item.pluginDir, item.serverConnectorName, item.id].filter(
            (value, idx, arr): value is string =>
              typeof value === 'string' && value !== '' && arr.indexOf(value) === idx,
          )
          let matchedKind: 'none' | 'mcp' | 'cli' = 'none'
          for (const dir of dirs) {
            const probed = classification.kindOf(dir)
            if (probed === 'mcp') {
              matchedKind = 'mcp'
              break
            }
            if (probed === 'cli' && matchedKind === 'none') matchedKind = 'cli'
          }
          if (matchedKind === 'mcp') {
            kind = 'mcp'
            mcpAvailable = true
          } else if (matchedKind === 'cli') {
            kind = 'cli'
            mcpAvailable = false
          } else {
            kind = 'skill-only'
            mcpAvailable = false
          }
        }
        merged.set(item.id, {
          id: item.id,
          name: item.name ?? item.id,
          displayName: item.name ?? item.id,
          description: item.summary ?? '',
          summary: item.summary ?? '',
          vendor: item.vendor ?? '',
          category: item.category ?? 'connector',
          tags: Array.isArray(item.tags) ? item.tags.slice() : [],
          icon: item.icon ?? null,
          homepage: item.homepage ?? null,
          // 端点来自插件包，列表阶段不解；这里只带目录里有的那两个字段。
          serverName: item.serverConnectorName ?? null,
          pluginDir: item.pluginDir ?? item.name ?? item.id,
          pluginSha256: item.pluginSha256 ?? null,
          pluginSize: item.pluginSize ?? 0,
          authMode: item.authMode ?? null,
          authType: item.authType ?? null,
          kind,
          mcpAvailable,
          examplesZh: Array.isArray(item.examplesZh) ? item.examplesZh.slice() : [],
          examplesEn: Array.isArray(item.examplesEn) ? item.examplesEn.slice() : [],
          transport: kind === 'cli' ? 'cli' : 'streamable-http',
          tools: Number(item.tools ?? 0) || 0,
          connected,
          state: {
            connected,
            connecting: false,
            reason: null,
          },
          source: 'catalog',
          // 「还没连上」不等于「只是目录」：这条能连，只是还没连。
          catalogOnly: connected !== true,
          external: null,
          partialCatalog,
        })
      }
    }

    // 外部管理的连接：只读展示。它们来自 dsh-mcp-connector，本插件不解、不改、不断开。
    if (connectors !== undefined && typeof connectors.configs === 'function') {
      const shared =
        typeof connectors.shared === 'function'
          ? await connectors.shared().catch(() => undefined)
          : undefined
      const byConnector = shared?.byConnector instanceof Map ? shared.byConnector : undefined
      const configView = await connectors.configs().catch(() => ({ items: [] }))
      const catalogConfigs = Array.isArray(configView?.items) ? configView.items : []
      for (const item of catalogConfigs) {
        if (item.source !== 'catalog' || merged.has(item.id)) continue
        const external = byConnector?.get(item.id)
        if (external === undefined) continue
        const firstServer = Array.isArray(item.servers) ? item.servers[0] : undefined
        merged.set(item.id, {
          id: item.id,
          name: item.name ?? item.id,
          displayName: item.name ?? item.id,
          description: item.summary ?? item.description ?? '',
          summary: item.summary ?? item.description ?? '',
          vendor: item.vendor ?? '',
          category: item.category ?? 'catalog',
          tags: Array.isArray(item.tags) ? item.tags.slice() : [],
          serverName: external.serverName ?? item.serverName ?? null,
          transport:
            firstServer?.transport !== undefined && firstServer.transport !== null
              ? String(firstServer.transport)
              : (item.auth?.mode ?? 'http'),
          tools: 0,
          connected: external.enabled === true && external.authorized === true,
          state: {
            connected: external.enabled === true && external.authorized === true,
            connecting: external.pendingAuthorization === true,
            reason: external.lastError ?? null,
          },
          source: 'external',
          catalogOnly: false,
          external: {
            via: 'connector-ui',
            serverName: external.serverName ?? null,
            key: external.key ?? null,
            transport: external.transport ?? null,
            authMode: external.authMode ?? null,
            authorized: external.authorized === true,
            grantExpiresAt: external.grantExpiresAt ?? null,
            grantExpired: external.grantExpired === true,
            pendingAuthorization: external.pendingAuthorization === true,
            lastError: external.lastError ?? null,
          },
        })
      }
    }

    const items = [...merged.values()]
    return { items, total: items.length }
  }

  // provider 级连接器授权库：落到 <dataDir>/providers/workbuddy/connectors.json。
  // 门控判定仍留在 connectors.ts；这里只管本库的授权状态与可复制文本。
  // deps.connectorStore 仅供测试夹具注入同一个实例（本地假 OAuth 回调要推进授权会话）；
  // 生产路径仍由 config.dataDir 派生，调用方无法绕过 provider 目录约定。
  //
  // connectorViews 恒定注入 combinedConnectorViews：它已经自己处理「三路来源哪路缺失」。
  // 早前写成「没有 connectors 就给 null」，结果是「只有自家目录时列表恒空」——
  // 目录明明拉到了条目，面板却一条不显示，比报错还难查。
  const startServerSide = portal?.startServerSideConnectorAuth
  const statusServerSide = portal?.serverSideConnectorStatus
  const fetchServerSide = portal?.fetchServerSideConnectorToken
  const revokeServerSide = portal?.revokeServerSideConnectorAuth
  const serverSideAuth: ServerSideAuthChannel | null =
    deps?.serverSideAuth ??
    (portal !== undefined &&
    typeof startServerSide === 'function' &&
    typeof statusServerSide === 'function' &&
    typeof fetchServerSide === 'function'
      ? {
          start: (oauthName) => startServerSide.call(portal, oauthName),
          status: (oauthName) => statusServerSide.call(portal, oauthName),
          fetchToken: (oauthName) => fetchServerSide.call(portal, oauthName),
          revoke: (oauthName) =>
            typeof revokeServerSide === 'function'
              ? revokeServerSide.call(portal, oauthName)
              : Promise.resolve({ ok: false }),
        }
      : null)

  const readCatalogFn = connectors?.catalog
  const connectorStore =
    deps?.connectorStore ??
    (config.dataDir
      ? createConnectorStore({
          dataDir: config.dataDir,
          connectorViews: () => combinedConnectorViews(),
          readCatalog:
            connectors === undefined || typeof readCatalogFn !== 'function'
              ? null
              : () => readCatalogFn.call(connectors),
          resolveTarget: resolveConnectorTarget,
          // 挂载器与令牌通道由核心层注入（provider 不该自己 new 宿主服务代理：
          // 白名单、缓存目录、logger 都已在 apply() 里定好）。
          provisioner: deps?.connectorProvisioner ?? null,
          credentials: deps?.credentials ?? null,
          // 会话停用判据；缺省时一律按启用算（CLI/测试里没有会话概念）。
          sessionEnabledFor: deps?.sessionEnabledFor ?? null,
          onSessionConnect: deps?.onSessionConnect ?? null,
          // OAuth 授权会话表与回调地址解析器（P2）。两者都给齐才走真流程；
          // 缺任一项时 `authorize` 退回「给个链接」的旧形态——拿不到
          // webServer origin 的环境里，真流程连回调都收不到。
          oauthSessions: deps?.oauthSessions ?? null,
          redirectUriFor: deps?.redirectUriFor ?? null,
          serverSideAuth,
          githubClientId: config.githubClientId,
          oauthClients: config.oauthClients,
          logger: config.logger,
        })
      : undefined)

  /** 专家市场：未认证或凭证失效时直接返回鉴权要求（与设置页严格一致，不拿公开快照混淆）；仅网络/网关故障回落快照。 */
  async function listExperts(params: PlainObject = {}): Promise<unknown> {
    const query = typeof params.query === 'string' ? params.query.trim() : ''
    const page = clampPage(params.page, 1)
    const pageSize = clampPageSize(params.pageSize, 12, MAX_PAGE_SIZE)
    const categoryId = params.categoryId
    let portalFailure: unknown
    if (portal !== undefined && typeof portal.listExperts === 'function') {
      try {
        return await portal.listExperts({
          query,
          page,
          pageSize,
          categoryId,
        })
      } catch (error) {
        // 鉴权失败不再回落快照：快照会把「需要重新登录」显示成一份正常但过期的列表。
        // 「哪些码算鉴权失败」只在注册层 `isAuthRequiredCode()` 判定，这里不重列清单。
        if (isAuthRequiredCode(errorCodeOf(error)) || market === undefined) throw error
        portalFailure = error
      }
    }
    if (market === undefined) {
      return fail(CODES.MARKET_UNAVAILABLE, 'workbuddy provider 没有可用的专家数据源', {
        domain: 'expertMarket',
        method: 'listExperts',
      })
    }
    // 门户已经失败过一次：优先直接读 COS 公开快照，避免 marketMode=portal 时重打门户死循环。
    const listCosFn = market.listCos
    const listMarketExpertsFn = market.listExperts
    const fallbackFn =
      portalFailure !== undefined && typeof listCosFn === 'function'
        ? (opts: PortalListExpertsOptions) => listCosFn.call(market, opts)
        : (opts: PortalListExpertsOptions) => {
            if (typeof listMarketExpertsFn !== 'function') {
              throw new TypeError('market.listExperts is not a function')
            }
            return listMarketExpertsFn.call(market, opts)
          }
    const snapshot = await fallbackFn({
      query,
      page,
      pageSize,
      categoryId,
    })
    // 回落不是「一切正常」：调用方（分组层）要靠这条 warning 把「你看到的是快照」说清楚。
    // 静默回落会让用户以为在线门户的实时结果就长这样，故障被藏进正常返回里。
    if (portalFailure === undefined || snapshot === undefined || snapshot === null) return snapshot
    const snapshotRecord = asRecord(snapshot)
    if (snapshotRecord === undefined) return snapshot
    const reason = portalFailure instanceof Error ? portalFailure.message : String(portalFailure)
    return {
      ...snapshotRecord,
      warning:
        typeof snapshotRecord.warning === 'string' && snapshotRecord.warning !== ''
          ? snapshotRecord.warning
          : 'live market unavailable, showing the published snapshot: ' + reason,
    }
  }

  async function getExpert(params: PlainObject = {}): Promise<unknown> {
    const id = typeof params.id === 'string' ? params.id.trim() : ''
    if (id === '') return fail(CODES.PARAM_INVALID, 'getExpert 需要 id', { field: 'id' })
    if (portal !== undefined && typeof portal.getExpert === 'function') {
      try {
        const hit = await portal.getExpert(id)
        if (hit !== undefined && hit !== null) return { item: hit }
      } catch (error) {
        if (isAuthRequiredCode(errorCodeOf(error))) throw error
        // 门户非鉴权故障或未收录时回落快照。
      }
    }
    if (market !== undefined) {
      const hit =
        typeof market.getCosExpert === 'function'
          ? await market.getCosExpert(id)
          : typeof market.getExpert === 'function'
            ? await market.getExpert(id)
            : undefined
      if (hit !== undefined && hit !== null) return { item: hit }
    }
    return fail(CODES.EXPERT_NOT_FOUND, 'workbuddy 里没有专家 ' + JSON.stringify(id), { id })
  }

  async function listSkills(params: PlainObject = {}): Promise<unknown> {
    if (portal === undefined || typeof portal.listSkills !== 'function') {
      return fail(CODES.MARKET_UNAVAILABLE, 'workbuddy provider 的技能市场需要在线门户', {
        domain: 'skillMarket',
      })
    }
    return portal.listSkills({
      query: typeof params.query === 'string' ? params.query.trim() : '',
      page: clampPage(params.page, 1),
      pageSize: clampPageSize(params.pageSize, 12, MAX_PAGE_SIZE),
    })
  }

  /**
   * 技能真实落位（3.7）：下载、校验指纹、解压、`<projectRoot>/.dsh/skills/<slug>/` 落地
   * 全部由 skill-install.ts 完成；provider 这一层只负责把归属（providerId）与出网配置
   * 传下去，并把异常的码还原成信封——契约要求失败返 {ok:false,code,message}，不抛。
   *
   * 返回体按 provider-registry spec 只承诺 {slug, installedPath, providerId}；
   * 另外带上 installed/files/bytes 供面板显示，属加法不属契约变更。
   */
  async function installSkill(params: PlainObject = {}): Promise<unknown> {
    const skillId = typeof params?.skillId === 'string' ? params.skillId.trim() : ''
    if (skillId === '') {
      return fail(CODES.PARAM_INVALID, 'installSkill 需要 skillId', { field: 'skillId' })
    }
    if (portal === undefined) {
      return fail(CODES.MARKET_UNAVAILABLE, 'workbuddy provider 的技能安装需要在线门户', {
        domain: 'skillMarket',
        method: 'installSkill',
      })
    }
    const skillsRootDir =
      typeof params?.skillsRootDir === 'string' && params.skillsRootDir.trim() !== ''
        ? params.skillsRootDir.trim()
        : undefined
    const workspace =
      typeof params?.workspace === 'string' && params.workspace.trim() !== ''
        ? params.workspace.trim()
        : undefined
    if (skillsRootDir === undefined && workspace === undefined) {
      return fail(
        CODES.PARAM_INVALID,
        'installSkill 需要 workspace：技能装到 <projectRoot>/.dsh/skills/<slug>/',
        {
          field: 'workspace',
        },
      )
    }
    const listSkillsFn = portal.listSkills
    const skillPortal: SkillPortalLike = {
      post: (endpoint, body) => {
        if (typeof portal.post !== 'function') {
          throw new TypeError('portal.post is not a function')
        }
        return portal.post(endpoint, body)
      },
      ...(typeof listSkillsFn === 'function'
        ? { listSkills: (opts) => listSkillsFn.call(portal, opts) }
        : {}),
    }
    try {
      const result = await installSkillFromMarket({
        portal: skillPortal,
        providerId: PROVIDER_ID,
        skillId,
        workspace,
        skillsRootDir,
        allowHosts: Array.isArray(config.allowHosts) ? config.allowHosts : [],
        allowInsecureLoopback: config.allowInsecureLoopback === true,
        force: params.force === true,
      })
      return {
        slug: result.installed.slug,
        installedPath: result.installed.path,
        providerId: PROVIDER_ID,
        installed: result.installed,
        files: result.files,
        bytes: result.bytes,
      }
    } catch (error) {
      const code = errorCodeOf(error) ?? CODES.PARAM_INVALID
      const details = errorDetailsOf(error)
      return fail(code, messageOf(error), {
        domain: 'skillMarket',
        method: 'installSkill',
        ...(details ?? {}),
      })
    }
  }

  /** 记忆市场委托 dsh-mnemon；宿主没装时必须显式不可用，不能伪装成空列表。 */
  async function listMemorySkills(): Promise<FailEnvelope> {
    return fail(CODES.MEMORY_UNAVAILABLE, '记忆市场依赖宿主插件 dsh-mnemon，当前未安装', {
      domain: 'memoryMarket',
      plugin: 'dsh-mnemon',
    })
  }

  async function searchMemory(params: PlainObject = {}): Promise<FailEnvelope> {
    const query = typeof params.query === 'string' ? params.query.trim() : ''
    if (query === '') {
      return fail(CODES.PARAM_INVALID, 'searchMemory 需要 query', { field: 'query' })
    }
    return fail(CODES.MEMORY_UNAVAILABLE, '记忆市场依赖宿主插件 dsh-mnemon，当前未安装', {
      domain: 'memoryMarket',
      plugin: 'dsh-mnemon',
    })
  }

  async function listConnectors(params: PlainObject = {}): Promise<unknown> {
    if (connectorStore !== undefined) {
      return connectorStore.listConnectorsFor(PROVIDER_ID, params as ConnectorActionParams)
    }
    if (connectors === undefined || typeof connectors.connectorViews !== 'function') {
      return fail(CODES.MARKET_UNAVAILABLE, 'workbuddy provider 的连接器目录不可用', {
        domain: 'connectorMarket',
      })
    }
    const view = await connectors.connectorViews()
    const catalog =
      typeof connectors.catalog === 'function' ? await connectors.catalog() : { categories: [] }
    return {
      items: view.items ?? [],
      total: view.total ?? view.items?.length ?? 0,
      categories: catalog.categories ?? [],
    }
  }

  async function getConnector(params: PlainObject = {}): Promise<unknown> {
    const id = typeof params.id === 'string' ? params.id.trim() : ''
    if (id === '') return fail(CODES.PARAM_INVALID, 'getConnector 需要 id', { field: 'id' })
    if (connectorStore !== undefined) {
      return connectorStore.getConnectorFor(PROVIDER_ID, id)
    }
    if (connectors === undefined || typeof connectors.connectorViews !== 'function') {
      return fail(CODES.CONNECTOR_NOT_FOUND, 'workbuddy provider 的连接器目录不可用', { id })
    }
    const view = await connectors.connectorViews()
    const items = Array.isArray(view.items) ? view.items : []
    const hit = items.find((item) => item.id === id || item.name === id)
    if (hit === undefined) {
      return fail(CODES.CONNECTOR_NOT_FOUND, 'workbuddy 里没有连接器 ' + JSON.stringify(id), {
        id,
      })
    }
    return { item: hit }
  }

  /**
   * 连接器动作（1.1.0）：七个只读/授权动作 + 四个写动作。
   *
   * 写动作（connect / disconnect / enable / disable）不再被拒——那套「动作集收敛到七个」
   * 的策略是 1.0.x 的，当时写宿主配置必须重启（`docs/connector-market.md` §2）。
   * 现在它们落到 `connectorStore`，由它转交挂载器与令牌通道。
   */
  const SUPPORTED_CONNECTOR_ACTIONS = [
    'list',
    'state',
    'authorize',
    'poll',
    'cancel',
    'copy-config',
    'remove',
    'connect',
    'disconnect',
    'enable',
    'disable',
    // 刷新令牌：只改凭据记录，patch 与 loader 一个字节都不动。
    'refresh',
  ]

  async function connectorAction(params: PlainObject = {}): Promise<unknown> {
    const action = typeof params.action === 'string' ? params.action : 'list'
    if (SUPPORTED_CONNECTOR_ACTIONS.includes(action) === false) {
      return fail(
        CODES.CONNECTOR_ACTION_UNSUPPORTED,
        'workbuddy 不支持连接器动作 ' +
          JSON.stringify(action) +
          '（支持：' +
          SUPPORTED_CONNECTOR_ACTIONS.join(', ') +
          '）',
        { action, supported: SUPPORTED_CONNECTOR_ACTIONS.slice() },
      )
    }
    // provider 级授权库接管全部动作：三段式授权即时持久化、copy-config 只产文本、
    // remove 只删本库记录、connect/disconnect 转交挂载器与令牌通道。
    if (connectorStore !== undefined) {
      return connectorStore.connectorActionFor(PROVIDER_ID, action, params as ConnectorActionParams)
    }
    if (connectors === undefined || typeof connectors.connectorViews !== 'function') {
      return fail(CODES.CONNECTOR_NOT_FOUND, 'workbuddy provider 的连接器目录不可用', {
        action,
      })
    }
    // 没有授权库（测试注入了 connectors 但没给 dataDir）时，保留只读 list 的回落。
    if (action === 'list') {
      const view = await connectors.connectorViews()
      return ok({ action, items: view.items ?? [], total: view.total ?? view.items?.length ?? 0 })
    }
    return fail(
      CODES.CONNECTOR_ACTION_UNSUPPORTED,
      '连接器动作 ' + JSON.stringify(action) + ' 需要 provider 级授权库（dataDir 未配置）',
      { action, supported: ['list'] },
    )
  }

  async function listAccounts(): Promise<unknown> {
    if (accounts === undefined) {
      return fail(CODES.AUTH_MISSING, 'workbuddy provider 的账号服务不可用', { domain: 'account' })
    }
    return accounts.list()
  }

  // 动作集来自契约（`src/provider/contract.ts` 的 `ACCOUNT_ACTIONS`），本文件不再自带一份。
  const SUPPORTED_ACCOUNT_ACTIONS = ACCOUNT_ACTIONS

  async function accountAction(params: PlainObject = {}): Promise<unknown> {
    const action = typeof params.action === 'string' ? params.action.trim() : ''
    // 账号动作必须显式点名：空 payload 不许被当成 `list` 悄悄跑通。写动作上
    // 「没传就等于没做」会把用户填错的字段伪装成一次成功读取。
    if (action === '') {
      return fail(
        CODES.PARAM_INVALID,
        '账号动作必选：action 必须是 ' + SUPPORTED_ACCOUNT_ACTIONS.join(', '),
        { field: 'action', supported: SUPPORTED_ACCOUNT_ACTIONS.slice() },
      )
    }
    if ((SUPPORTED_ACCOUNT_ACTIONS as readonly string[]).includes(action) === false) {
      return fail(
        CODES.PARAM_INVALID,
        'workbuddy 不支持账号动作 ' +
          JSON.stringify(action) +
          '（支持：' +
          SUPPORTED_ACCOUNT_ACTIONS.join(', ') +
          '）',
        { field: 'action', action, supported: SUPPORTED_ACCOUNT_ACTIONS.slice() },
      )
    }
    if (accounts === undefined) {
      return fail(CODES.AUTH_MISSING, 'workbuddy provider 的账号服务不可用', { action })
    }
    if (action === 'list') return accounts.list()
    const result = await accounts.action(action, params)
    // 账号服务的失败是「带 code 的值」而不是信封（如 region 非法的 BAZAAR_PARAM_INVALID）。
    // 必须在这里折成信封：派发层只认 ok===false 的信封，非信封失败会被当成 200 成功，
    // 面板拿到的就是一个「成功」响应里嵌着的错误对象，字段级提示永远贴不上去。
    const resultRecord = asRecord(result)
    if (resultRecord !== undefined && typeof resultRecord.code === 'string') {
      const details: PlainObject = {}
      if (typeof resultRecord.field === 'string') details.field = resultRecord.field
      if (Array.isArray(resultRecord.admitted)) details.admitted = resultRecord.admitted.slice()
      return fail(
        resultRecord.code,
        typeof resultRecord.error === 'string' && resultRecord.error !== ''
          ? resultRecord.error
          : resultRecord.code,
        details,
      )
    }
    return { action, result }
  }

  return {
    apiVersion: 1,
    id: PROVIDER_ID,
    displayName: DISPLAY_NAME,
    capabilities: {
      expertMarket: true,
      skillMarket: true,
      memoryMarket: true,
      connectorMarket: true,
      account: true,
    },
    // 出网白名单下沉到 provider 级：市场 4 域名（由 index.ts 注入）+ 登录 2 域名，去重共 6 个。
    // 登录域名必须在这里补——它们不属于市场设置，登录出网点只认 provider 自己的 urlConfig。
    // urlConfig 由注册层从这两个字段派生冻结，随 impl 持有，调用方无法临时放宽。
    allowHosts: Array.from(
      new Set([
        ...(Array.isArray(config.allowHosts) && config.allowHosts.length > 0
          ? config.allowHosts
          : [
              'acc-1258344699.cos.accelerate.myqcloud.com',
              'www.workbuddy.cn',
              'www.workbuddy.ai',
              'openplatform-cdn.codebuddy.cn',
            ]),
        'www.codebuddy.cn',
        'www.codebuddy.ai',
        // 连接器插件包 CDN。不在默认集合里时，连接器目录能列出名字但取不到 mcp.json。
        'static.workbuddy.cn',
      ]),
    ),
    allowInsecureLoopback: config.allowInsecureLoopback === true,
    impl: {
      expertMarket: { listExperts, getExpert },
      skillMarket: { listSkills, installSkill },
      memoryMarket: { listMemorySkills, searchMemory },
      connectorMarket: {
        listConnectors,
        getConnector,
        connectorAction,
      },
      account: { listAccounts, accountAction },
    },
  }
}

/** 自注册：apply() 在挂好 ctx.bazaar 之后调用它；失败只记日志，不阻断插件加载。 */
export async function registerWorkbuddyProvider(
  registry?: WorkbuddyRegistryLike,
  deps?: WorkbuddyProviderDeps,
): Promise<
  | OkEnvelope<{ provider: ProviderDeclarationProjection }>
  | OkEnvelope<{ skipped: true; reason: string }>
  | FailEnvelope
> {
  if (registry === undefined || typeof registry.register !== 'function') {
    return ok({ skipped: true as const, reason: 'registry unavailable' })
  }
  return registry.register(createWorkbuddyProvider(deps))
}
