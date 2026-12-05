/**
 * 豆包连接器域（connectorMarket）。
 *
 * 三条实测结论决定了这里的形状，改之前先读：
 *
 * 1. **市场轴与已装轴是两个接口。** 市场侧是 `store/list_plugin`（`data.plugins = {items,
 *    has_more}`，条目带 `connectors[]`，每个 connector 里 `mcp_config` 是**明文**的
 *    `{endpoint, headers, transport_type}`）；已装侧是 `connector/list_by_user`
 *    （`data.items[]`，条目自带 `connector_id`/`auth_status`/`connect_status`）。两边靠
 *    `connector_id` 关联，所以列表要把市场条目与已装状态做一次 join，不能只看一边。
 *
 * 2. **`mcp_config` 不是必有的。** 161 条真实连接器里 150 条有明文 `mcp_config`、11 条没有
 *    （走豆包侧 OAuth，端点不下发到本机）。所以读 `item.mcp_config.xxx` 之前必须判 undefined，
 *    直接 `.slice()` 会 `TypeError`。没有 `mcp_config` 的一律落 `needs-config`，并在
 *    `lastReason` 里说清「该连接器走豆包侧 OAuth，本机拿不到端点」——静默当成能连是最坏的选择。
 *
 * 3. **豆包侧 OAuth 的凭据默认不回本机。** `connector/oauth/authorize_url` 给出的链接，其
 *    `redirect_uri` 指向 `api.doubao-dev.com/.../callback/personal/...`，授权码由豆包侧收走，
 *    token 不落到本机。这类连接器 `authorize`/`poll` 的语义只能是「帮用户在豆包侧完成授权」，
 *    成功也 `applied:false`；假装 `applied:true` 会让用户以为会话里多出了工具。
 *
 * 4. **百度网盘是例外，必须在本机重走 OAuth。** 百度网盘 MCP 的 SSE 端点接受
 *    `Authorization: Bearer <token>`，百度官方又给个人体验提供了公开 OAuth 应用；所以
 *    `baidu-oauth.ts` 给官方 OOB 链接，用户从结果页复制 token，存宿主 credentials，再交给
 *    `connector-provision` 以凭据模板挂载。只有工具数 > 0 才回「已连接」；空挂载一律撤回，
 *    不留在宿主里冒充可用。其余没有本机令牌路径的 OAuth 连接器，仍然只完成豆包侧授权。
 *
 * 5. **落盘与热挂载都归编排层。** provider 只产出 `{url, transport, headers}`，写
 *    `cordis.patch.yml` 与 `ctx.loader` 热挂载由 `src/core/connector-provision.ts` 做，
 *    provider 按依赖方向不能自己写 profile。
 */

import fsp from 'node:fs/promises'
import path from 'node:path'

import { connectorCredentialRef, tokenProblem } from '../../core/connector-credentials.js'
import { entryIdFor } from '../../core/connector-provision.js'
import type {
  BuildEntryParams,
  ConnectResult,
  ConnectorTarget,
  DisconnectResult,
  ProvisionedMcpSpec,
  SetDisabledResult,
} from '../../core/connector-provision.js'
import { removeFileQuietly } from '../../core/util.js'
import { CODES, fail, ok } from '../../provider/errors.js'
import type { OAuthSessionStore } from '../../core/oauth-session.js'
import type { FailEnvelope, LoggerLike, OkEnvelope, PlainObject } from '../../types/common.js'
import {
  buildBaiduAuthorizeUrl,
  isBaiduNetdiskEndpoint,
  parseBaiduAccessToken,
} from './baidu-oauth.js'
import { beginStandardOAuth, pollStandardOAuth } from './standard-oauth.js'
import {
  connectorAuthPlan,
  credentialRefForField,
  type ConnectorAuthField,
} from './connector-adapters.js'
import type { DoubaoPostExtra } from './http.js'
// 顶层纯段只读切分（v1.2.74）：常量与纯视图/格式化函数全在 connectors-shared.ts。
import {
  CACHE_FILE,
  CONNECTOR_DETAIL,
  CONNECTOR_LIST,
  DEFAULT_TTL_MS,
  MAX_PAGES,
  OAUTH_AUTHORIZE_URL,
  OAUTH_RETURN_URL,
  OAUTH_STATUS,
  PLUGIN_LIST,
  PROVIDER_ID,
  SKILL_TYPE,
  SUPPORTED_ACTIONS,
  UNSUPPORTED_ACTIONS,
  UPSTREAM_PAGE_SIZE,
  asArray,
  asString,
  buildPatchSnippet,
  describeConnector,
  flattenPlugins,
  indexInstalled,
  isPlaceholderEndpoint,
} from './connectors-shared.js'
import type { DoubaoConnectorItem, FlattenedPluginConnector } from './connectors-shared.js'

/** 缓存版本：适配器派生字段变化时递增，让旧快照失效而不是继续显示旧语义。 */
const CACHE_SCHEMA = 2
const STANDARD_AUTH_DONE_TTL_MS = 60_000
const STANDARD_AUTH_SEEN_TTL_MS = 10 * 60_000

// 对外契约面不变：测试与文档仍从本文件取这几个导出，由这里转发。
export { PROVIDER_ID, describeConnector, buildPatchSnippet } from './connectors-shared.js'

export interface DoubaoConnectorsHttp {
  post: (
    apiPath: string,
    body?: unknown,
    extra?: DoubaoPostExtra,
  ) => Promise<{ ok: true; data?: unknown; status?: number } | FailEnvelope>
}

export interface DoubaoProvisionerStatusResult {
  ok?: boolean
  mounted?: readonly string[]
  missing?: readonly string[]
}

export interface DoubaoConnectorProvisioner {
  entryIdFor?: (providerId: unknown, connectorId: unknown) => string
  serverNameFor: (providerId: unknown, connectorId: unknown, preferred?: unknown) => string
  buildEntry: (params: BuildEntryParams) => ProvisionedMcpSpec
  connect: (params: {
    id: string
    spec: ProvisionedMcpSpec
  }) => Promise<ConnectResult> | ConnectResult
  disconnect: (params: {
    id: string
    serverName: string
  }) => Promise<DisconnectResult> | DisconnectResult
  setDisabled: (id: string, disabled: boolean) => Promise<SetDisabledResult> | SetDisabledResult
  /** loader 条目是否被持久化停用（`disabled:`）。缺省视为未停用。 */
  entryDisabled?: (id: string) => boolean
  status?: (
    ids: readonly string[],
  ) => Promise<DoubaoProvisionerStatusResult> | DoubaoProvisionerStatusResult
  /** 宿主 tools 服务里该 serverName 已注册的工具数；null 表示服务未就绪。 */
  toolCountFor?: (serverName: string) => number | null
}

export interface DoubaoCredentialsChannel {
  describe: (
    ref: string,
  ) =>
    | Promise<{ configured?: boolean; source?: string; writable?: boolean }>
    | { configured?: boolean; source?: string; writable?: boolean }
  write: (
    ref: string,
    value: unknown,
  ) => Promise<OkEnvelope<PlainObject> | FailEnvelope> | OkEnvelope<PlainObject> | FailEnvelope
}

export type SessionEnabledForFn = (
  sessionId: string,
  connectorId: string,
) => boolean | Promise<boolean>

export type SessionConnectCallback = (
  sessionId: string,
  connectorId: string,
  serverName?: string,
) => Promise<void> | void

export interface DoubaoConnectorsOptions {
  http?: DoubaoConnectorsHttp
  paths?: { cache?: string }
  logger?: LoggerLike
  ttlMs?: number
  provisioner?: DoubaoConnectorProvisioner | null
  credentials?: DoubaoCredentialsChannel | null
  /** 标准 MCP OAuth 的授权会话表；缺省时退回 provider 侧授权/手填令牌。 */
  oauthSessions?: OAuthSessionStore | null
  /** 宿主 web 回调地址解析器；与 oauthSessions 同时可用才走标准 OAuth。 */
  redirectUriFor?: (() => string | null) | null
  /** 标准 OAuth 的 fetch 注入点；生产不传，测试用来离线驱动发现与注册。 */
  fetchImpl?: typeof globalThis.fetch
  sessionEnabledFor?: SessionEnabledForFn
  onSessionConnect?: SessionConnectCallback
  /** 挂载后等待工具注册的预算（毫秒）；默认 5000，测试可传 0。 */
  toolWaitMs?: number
}

export type LoadConnectorsResult =
  | {
      ok: true
      items: DoubaoConnectorItem[]
      savedAt: number
      source: 'memory' | 'cache' | 'live' | 'stale'
      stale?: true
      warning?: string
    }
  | FailEnvelope

export interface ListConnectorsParams {
  refresh?: boolean
  query?: string
  status?: string
  sessionId?: string
}

export type ListConnectorsResult =
  | {
      ok: true
      items: DoubaoConnectorItem[]
      total: number
      matchedTotal: number
      hasMore: false
      categories: string[]
      source: 'memory' | 'cache' | 'live' | 'stale'
      stale?: true
      warning?: string
    }
  | FailEnvelope

export interface GetConnectorParams {
  connectorId?: string
  id?: string
  sessionId?: string
}

export type GetConnectorResult = OkEnvelope<{ item: DoubaoConnectorItem }> | FailEnvelope

export interface ConnectorActionParams {
  action?: string
  connectorId?: string
  id?: string
  providerId?: string
  sessionId?: string
  token?: string
  values?: Record<string, string>
  authorizeSessionId?: string
  refresh?: boolean
  query?: string
  status?: string
}

export type ConnectorActionResult = ListConnectorsResult | OkEnvelope<PlainObject> | FailEnvelope

export interface DoubaoConnectorsDomain {
  listConnectors: (params?: ListConnectorsParams | PlainObject) => Promise<ListConnectorsResult>
  getConnector: (params?: GetConnectorParams | PlainObject) => Promise<GetConnectorResult>
  connectorAction: (params?: ConnectorActionParams | PlainObject) => Promise<ConnectorActionResult>
  load: (loadOptions?: { refresh?: boolean }) => Promise<LoadConnectorsResult>
  invalidate: () => void
  decorate: (
    items: readonly DoubaoConnectorItem[],
    params?: { sessionId?: string } | PlainObject,
  ) => Promise<DoubaoConnectorItem[]>
}

function asRecord(value: unknown): PlainObject | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  return value as PlainObject
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'object' && error !== null && 'message' in error) {
    return String((error as { message?: unknown }).message)
  }
  return String(error)
}

export function createDoubaoConnectors(
  options: DoubaoConnectorsOptions = {},
): DoubaoConnectorsDomain {
  const {
    http,
    paths,
    logger,
    ttlMs,
    provisioner,
    credentials,
    oauthSessions,
    redirectUriFor,
    fetchImpl,
    sessionEnabledFor,
    onSessionConnect,
    toolWaitMs,
  } = options
  if (http === undefined || typeof http.post !== 'function') {
    throw new Error('createDoubaoConnectors 需要 http（createDoubaoHttp 的返回值）')
  }
  const client: DoubaoConnectorsHttp = http
  const activeProvisioner = provisioner !== undefined && provisioner !== null ? provisioner : null
  // 豆包侧授权成功的 id：上游 `auth_status` 可能滞后一两次刷新，这里先记住本进程
  // 内的事实，列表刷新才能立刻显示「已授权（豆包侧）」。
  const providerAuthorized = new Set<string>()
  // 标准 MCP OAuth 的 state → 条目与发起时的对话会话 id；授权会话本身在宿主 oauthSessions 里。
  const standardAuthItems = new Map<string, { item: DoubaoConnectorItem; chatSessionId?: string }>()
  // 记录近期本进程发起过的标准 OAuth state（带 TTL 自动清理），防止完成后或并发轮询穿透落到豆包上游 /oauth/status。
  const standardAuthSeen = new Map<string, number>()

  function markStandardAuthSeen(attemptId: string): void {
    const now = Date.now()
    for (const [key, at] of standardAuthSeen) {
      if (now - at > STANDARD_AUTH_SEEN_TTL_MS) standardAuthSeen.delete(key)
    }
    standardAuthSeen.set(attemptId, now)
  }

  function hasStandardAuthSeen(attemptId: string): boolean {
    const at = standardAuthSeen.get(attemptId)
    if (at === undefined) return false
    if (Date.now() - at > STANDARD_AUTH_SEEN_TTL_MS) {
      standardAuthSeen.delete(attemptId)
      return false
    }
    return true
  }
  // 正在换令牌 + 挂载中的标准 OAuth state 单飞锁，防止 1.5s/2s 并发轮询重入花掉一次性 code。
  const standardAuthInFlight = new Set<string>()
  // 已完成的标准 OAuth 短时结果缓存（60s），保证并发晚到的 poll 幂等拿到同一份终态结果。
  const standardAuthDone = new Map<
    string,
    { at: number; connectorId: string; result: OkEnvelope<PlainObject> | FailEnvelope }
  >()

  function readStandardAuthDone(
    attemptId: string,
  ): OkEnvelope<PlainObject> | FailEnvelope | undefined {
    const cached = standardAuthDone.get(attemptId)
    if (cached === undefined) return undefined
    if (Date.now() - cached.at > STANDARD_AUTH_DONE_TTL_MS) {
      standardAuthDone.delete(attemptId)
      return undefined
    }
    return cached.result
  }

  function rememberStandardAuthDone(
    attemptId: string,
    connectorId: string,
    result: OkEnvelope<PlainObject> | FailEnvelope,
  ): OkEnvelope<PlainObject> | FailEnvelope {
    const now = Date.now()
    for (const [key, entry] of standardAuthDone) {
      if (now - entry.at > STANDARD_AUTH_DONE_TTL_MS) standardAuthDone.delete(key)
    }
    standardAuthDone.set(attemptId, { at: now, connectorId, result })
    return result
  }

  /**
   * loader 条目 id。provisioner 不可用时退化成同一个算法——`entryIdFor` 是纯函数，
   * 直接复用 `buildEntry` 那套规则，避免「没注入 provisioner 就查不到已挂载状态」。
   */
  function entryIdOf(connectorId: string): string {
    if (activeProvisioner !== null && typeof activeProvisioner.entryIdFor === 'function') {
      return activeProvisioner.entryIdFor(PROVIDER_ID, connectorId)
    }
    return entryIdFor(PROVIDER_ID, connectorId)
  }

  const cacheDir = typeof paths?.cache === 'string' ? paths.cache : ''
  const cacheFile = cacheDir === '' ? '' : path.join(cacheDir, CACHE_FILE)
  const ttl = Number.isFinite(Number(ttlMs)) === true ? Number(ttlMs) : DEFAULT_TTL_MS

  let memory: DoubaoConnectorItem[] | null = null
  let memoryAt = 0
  let diskChecked = false

  function isFresh(at: number): boolean {
    return at > 0 && Date.now() - at < ttl
  }

  async function readDisk(): Promise<{ items: DoubaoConnectorItem[]; savedAt: number } | null> {
    if (typeof cacheDir !== 'string' || cacheDir === '') return null
    const file = path.join(cacheDir, CACHE_FILE)
    try {
      const text = await fsp.readFile(file, 'utf8')
      const parsed: unknown = JSON.parse(text)
      const record = asRecord(parsed)
      if (record === null || Array.isArray(record.items) !== true) return null
      // 缓存里保存的是 describeConnector 的派生字段；适配器/stdio/authFields 变更后
      // 旧快照不能继续冒充新语义（否则面板会把百度网盘显示成「可连接」）。
      if (Number(record.schema) !== CACHE_SCHEMA) return null
      return {
        items: record.items as DoubaoConnectorItem[],
        savedAt: Number(record.savedAt) || 0,
      }
    } catch {
      return null
    }
  }

  async function writeDisk(items: DoubaoConnectorItem[]): Promise<void> {
    if (typeof cacheDir !== 'string' || cacheDir === '') return
    const file = path.join(cacheDir, CACHE_FILE)
    try {
      await fsp.mkdir(path.dirname(file), { recursive: true })
      await fsp.writeFile(
        file,
        JSON.stringify({ schema: CACHE_SCHEMA, savedAt: Date.now(), items }, null, 0),
        {
          encoding: 'utf8',
          mode: 0o600,
        },
      )
    } catch (error) {
      logger?.warn?.('豆包连接器缓存写盘失败：' + errorMessageOf(error))
    }
  }

  async function fetchPluginPage(pageToken: string): Promise<
    | {
        ok: true
        rows: FlattenedPluginConnector[]
        hasMore: boolean
        next: string
      }
    | FailEnvelope
  > {
    const body = {
      keyword: '',
      page_size: UPSTREAM_PAGE_SIZE,
      page_token: pageToken,
      plugin_type_filters: [],
      skill_type_filters: [SKILL_TYPE],
    }
    const outcome = await client.post(PLUGIN_LIST, body)
    if (outcome.ok === false) return outcome
    const outer = asRecord(outcome.data)
    const data = asRecord(outer?.data) ?? outer ?? {}
    const plugins = asRecord(data.plugins) ?? {}
    return {
      ok: true,
      rows: flattenPlugins(plugins.items),
      hasMore: plugins.has_more === true,
      // 上游翻页游标叫 next_page_token（实测 plugins 的键只有 has_more/items/next_page_token/total）；
      // 读 page_token 会恒得空串，于是每轮都拿第一页 —— 表现为「连接器只有 51 条」而不是报错。
      next: asString(plugins.next_page_token) || asString(data.next_page_token),
    }
  }

  async function fetchInstalled(): Promise<{ ok: true; items: unknown[] } | FailEnvelope> {
    const outcome = await client.post(CONNECTOR_LIST, {
      page_size: 100,
      page_token: '',
      skill_type_filters: [1, SKILL_TYPE],
    })
    if (outcome.ok === false) return outcome
    const outer = asRecord(outcome.data)
    const data = asRecord(outer?.data) ?? outer ?? {}
    return { ok: true, items: asArray(data.items) }
  }

  /**
   * 目录里没有端点、但上游明确是 MCP 类型（type=1）的条目，逐个向详情接口补端点。
   *
   * 豆包真实目录里这类有 17 条：`store/list_plugin` 不下发 mcp_config，但
   * `connector/get_detail` 会下发。WorkBuddy 的做法也是「目录不等真相，去官方
   * 插件包拿真实端点」；这里等价地落到详情接口，而不是把 17 条误标成只能去豆包。
   * `type=2` 的云端/CLI 条目不在候选里，避免一次刷新打 22 个无意义请求。
   */
  async function enrichMissingEndpoints(
    items: DoubaoConnectorItem[],
  ): Promise<DoubaoConnectorItem[]> {
    const candidates = items.filter(
      (item) => item.mountable !== true && item.providerHosted !== true && item.id !== '',
    )
    if (candidates.length === 0) return items
    const upgraded = new Map<string, DoubaoConnectorItem>()
    let cursor = 0
    async function worker(): Promise<void> {
      while (cursor < candidates.length) {
        const item = candidates[cursor]
        cursor += 1
        if (item === undefined) continue
        const row = await endpointFallback(item)
        upgraded.set(item.id, row)
      }
    }
    await Promise.all([worker(), worker(), worker(), worker()])
    return items.map((item) => upgraded.get(item.id) ?? item)
  }

  /**
   * 只保留本机真能挂载的条目。`providerHosted`（type=2）是豆包云端/CLI 托管，
   * 详情接口也不会下发 MCP 端点——展示出来只能给一个永远失败的动作，所以
   * 在查询出口就丢掉，而不是留给前端折叠。旧缓存里可能还有这些条目，读盘时同样过滤。
   */
  function usableConnectors(items: unknown): DoubaoConnectorItem[] {
    if (Array.isArray(items) !== true) return []
    return (items as DoubaoConnectorItem[]).filter(
      (item) =>
        item.providerHosted !== true &&
        isPlaceholderEndpoint(item.url ?? '', item.headers ?? {}) !== true,
    )
  }

  async function fetchAll(): Promise<{ ok: true; items: DoubaoConnectorItem[] } | FailEnvelope> {
    const rows: FlattenedPluginConnector[] = []
    let pageToken = ''
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const outcome = await fetchPluginPage(pageToken)
      if (outcome.ok === false) return outcome
      rows.push(...outcome.rows)
      if (outcome.hasMore !== true || outcome.next === '') break
      pageToken = outcome.next
    }
    const installed = await fetchInstalled()
    if (installed.ok === false) return installed
    const byId = indexInstalled(installed.items)
    const described = rows.map(({ connector, context }) => {
      const raw = asRecord(connector)
      const id = asString(raw?.connector_id) || asString(raw?.id)
      return describeConnector(connector, { ...context, installed: byId.get(id) })
    })
    return { ok: true, items: await enrichMissingEndpoints(usableConnectors(described)) }
  }

  async function load(loadOptions: { refresh?: boolean } = {}): Promise<LoadConnectorsResult> {
    const refresh = loadOptions.refresh === true
    // 空快照不能当「新鲜缓存」：登录前的一次空响应会把 `[]` 存成 TTL 内的真相，
    // 之后带 query 的列表一律返回空（直到手动 refresh=1）。宁可多打一次上游，
    // 也不要把「没取到」固化成「没有连接器」。
    if (refresh !== true && memory !== null && memory.length > 0 && isFresh(memoryAt) === true) {
      return { ok: true, items: usableConnectors(memory), savedAt: memoryAt, source: 'memory' }
    }
    if (refresh !== true && diskChecked === false) {
      diskChecked = true
      const disk = await readDisk()
      if (disk !== null && disk.items.length > 0 && isFresh(disk.savedAt) === true) {
        memory = usableConnectors(disk.items)
        memoryAt = disk.savedAt
        return { ok: true, items: memory, savedAt: memoryAt, source: 'cache' }
      }
    }
    const live = await fetchAll()
    if (live.ok === false) {
      // 上游不可用时宁可用旧缓存并标注 stale，也不要把「拿不到」说成「没有连接器」。
      if (memory !== null) {
        return {
          ok: true,
          items: usableConnectors(memory),
          savedAt: memoryAt,
          source: 'stale',
          stale: true,
          warning: live.message,
        }
      }
      return live
    }
    memory = live.items
    memoryAt = Date.now()
    await writeDisk(live.items)
    return { ok: true, items: live.items, savedAt: memoryAt, source: 'live' }
  }

  /**
   * 作废缓存。**必须连磁盘快照一起删。**
   *
   * 只把 `diskChecked` 置回 false 只能让下一次 load() 「重新读一遍盘」——盘上那份
   * `connectors.json` 若仍在 TTL 内就照样被复用，于是 invalidate() 看起来生效、
   * 实际还是旧数据（这正是「连接器 refresh 后仍只有 51 条」的成因之一）。
   * 删盘 fire-and-forget 以保持同步签名。
   */
  function invalidate(): void {
    memory = null
    memoryAt = 0
    diskChecked = false
    void removeFileQuietly(cacheFile)
  }

  function filter(
    items: DoubaoConnectorItem[],
    query: unknown,
    status: unknown,
  ): DoubaoConnectorItem[] {
    const needle = typeof query === 'string' ? query.trim().toLowerCase() : ''
    const wanted = typeof status === 'string' ? status.trim().toLowerCase() : ''
    if (needle === '' && wanted === '') return items
    return items.filter((item) => {
      if (needle !== '') {
        const text = [
          item.id,
          item.name,
          item.displayName,
          item.vendor,
          item.summary,
          item.category,
        ]
          .filter((value) => typeof value === 'string')
          .join(' ')
          .toLowerCase()
        if (text.includes(needle) === false) return false
      }
      if (wanted !== '') {
        // 与分组层同一套词表（`contract.ts` 的 CONNECTOR_STATUS_FILTERS）：状态只读
        // `stateKey`，`state` 只为老形状兜底。两家各认一套时同一个 ?status= 结果不同。
        if (wanted === 'enabled') return item.enabled !== false
        if (wanted === 'disabled') return item.enabled === false
        if ((item.stateKey ?? item.state) !== wanted) return false
      }
      return true
    })
  }

  /**
   * 叠加运行期状态：本会话停用、已挂进宿主。
   *
   * `describeConnector` 只回答「上游给了什么」，这两个状态只存在于本机进程里，必须由这里叠。
   * 视图层的 `RowActions` 只认 `stateKey`，所以两处都要改，且 `state` 与它保持同值。
   */
  async function decorate(
    items: readonly DoubaoConnectorItem[],
    params: { sessionId?: string } | PlainObject = {},
  ): Promise<DoubaoConnectorItem[]> {
    if (items.length === 0) return items.slice()
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId.trim() : ''
    const mounted = new Set<string>()
    const toolCounts = new Map<string, number | null>()
    const serverNames = new Map<string, string>()
    if (activeProvisioner !== null) {
      const candidateIds: string[] = []
      for (const item of items) {
        const entryId = entryIdOf(item.id)
        candidateIds.push(entryId)
        const serverName = activeProvisioner.serverNameFor(PROVIDER_ID, item.id, item.serverName)
        serverNames.set(item.id, serverName)
        const legacyId = 'mcp-' + serverName
        if (legacyId !== entryId) candidateIds.push(legacyId)
      }
      if (typeof activeProvisioner.status === 'function') {
        const outcome = await activeProvisioner.status(candidateIds)
        if (outcome !== null && outcome !== undefined && Array.isArray(outcome.mounted)) {
          for (const id of outcome.mounted) mounted.add(id)
        }
      }
      if (typeof activeProvisioner.toolCountFor === 'function') {
        for (const item of items) {
          const entryId = entryIdOf(item.id)
          const serverName = serverNames.get(item.id)
          if (serverName === undefined) continue
          const legacyId = 'mcp-' + serverName
          const knownMounted = mounted.has(entryId) || mounted.has(legacyId)
          if (knownMounted !== true) continue
          mounted.add(entryId)
          toolCounts.set(item.id, activeProvisioner.toolCountFor(serverName))
        }
      }
    }

    // 扫描宿主 credentials 中已保存的本机凭据：已存凭据的条目默认已授权，绝不反复要求授权。
    const credentialReadySet = new Set<string>()
    if (
      credentials !== null &&
      credentials !== undefined &&
      typeof credentials.describe === 'function'
    ) {
      const candidates = items.filter(
        (item) =>
          item.mountable === true &&
          (item.localOAuth === true ||
            item.authType !== '' ||
            (Array.isArray(item.authFields) && item.authFields.length > 0)),
      )
      await Promise.all(
        candidates.map(async (item) => {
          try {
            const ref = connectorCredentialRef(PROVIDER_ID, item.id)
            const described = await credentials.describe(ref)
            if (described?.configured === true) credentialReadySet.add(item.id)
          } catch {
            // 凭据读取失败按未配置处理。
          }
        }),
      )
    }

    const sessionDisabledMap = new Map<string, boolean>()
    if (sessionId !== '' && typeof sessionEnabledFor === 'function') {
      await Promise.all(
        items.map(async (item) => {
          if (item.mountable !== true) return
          try {
            const okEnabled = await Promise.resolve(sessionEnabledFor(sessionId, item.id))
            sessionDisabledMap.set(item.id, okEnabled === false)
          } catch {
            sessionDisabledMap.set(item.id, false)
          }
        }),
      )
    }

    return items.map((item) => {
      if (item.mountable !== true) return item
      const entryId = entryIdOf(item.id)
      const serverName = serverNames.get(item.id)
      const legacyId = serverName === undefined ? '' : 'mcp-' + serverName
      const sessionDisabled = sessionDisabledMap.get(item.id) === true
      const isMounted =
        activeProvisioner !== null &&
        (mounted.has(entryId) || (legacyId !== '' && mounted.has(legacyId)))
      const entryDisabled =
        activeProvisioner !== null && typeof activeProvisioner.entryDisabled === 'function'
          ? activeProvisioner.entryDisabled(entryId) === true ||
            (legacyId !== '' && activeProvisioner.entryDisabled(legacyId) === true)
          : false
      const enabled = sessionDisabled !== true && entryDisabled !== true
      const toolCount = toolCounts.has(item.id)
        ? (toolCounts.get(item.id) ?? null)
        : isMounted === true
          ? null
          : 0
      const emptyMount = toolCount === 0
      const mountedLive = isMounted === true && emptyMount !== true
      const credentialReady = credentialReadySet.has(item.id)
      const authorized = credentialReady || mountedLive
      const providerSideAuthorized =
        item.providerSideAuthorized === true || providerAuthorized.has(item.id)
      const base: DoubaoConnectorItem = providerSideAuthorized
        ? { ...item, providerSideAuthorized: true }
        : item
      if (authorized !== true && isMounted !== true) {
        return {
          ...base,
          authorized: false,
          credentialReady: false,
          enabled,
          stateDetail: {
            ...base.stateDetail,
            sessionDisabled,
            enabled,
          },
        }
      }
      const stateKey =
        sessionDisabled === true || (authorized === true && mountedLive !== true)
          ? 'session-disabled'
          : mountedLive === true
            ? 'connected'
            : base.stateKey
      return {
        ...base,
        state: stateKey,
        stateKey,
        enabled,
        authorized,
        credentialReady,
        connected: mountedLive,
        toolCount: typeof toolCount === 'number' ? toolCount : base.toolCount,
        stateDetail: {
          ...base.stateDetail,
          connected: mountedLive,
          sessionDisabled: sessionDisabled || (authorized && !mountedLive),
          enabled,
          mounted: isMounted === true,
          reason:
            emptyMount === true && isMounted === true
              ? {
                  code: 'empty-mount',
                  message: '已挂进宿主但该端点没有注册任何工具（通常需要先在豆包侧完成授权）。',
                }
              : base.stateDetail.reason,
        },
      }
    })
  }

  async function listConnectors(
    params: ListConnectorsParams | PlainObject = {},
  ): Promise<ListConnectorsResult> {
    const loaded = await load({ refresh: params.refresh === true })
    if (loaded.ok === false) return loaded
    const decorated = await decorate(loaded.items, params)
    const items = filter(decorated, params.query, params.status)
    const categories = Array.from(
      new Set(items.map((item) => item.category).filter((v) => v !== '')),
    )
    const outcome: Extract<ListConnectorsResult, { ok: true }> = {
      ok: true,
      items,
      total: items.length,
      matchedTotal: items.length,
      hasMore: false,
      categories,
      source: loaded.source,
    }
    if (loaded.stale === true) {
      outcome.stale = true
      outcome.warning = loaded.warning
    }
    return outcome
  }

  async function findOne(
    connectorId: string,
    params: { sessionId?: string } | PlainObject = {},
  ): Promise<{ ok: true; item: DoubaoConnectorItem } | FailEnvelope> {
    const loaded = await load({})
    if (loaded.ok === false) return loaded
    const found = loaded.items.find((row) => row.id === connectorId)
    if (found === undefined) {
      return fail(
        CODES.CONNECTOR_NOT_FOUND,
        '豆包连接器市场里没有 id 为 "' + connectorId + '" 的连接器',
        { providerId: PROVIDER_ID, connectorId },
      )
    }
    // 单条也要过一遍 decorate：面板详情页与列表页看到的状态必须一致，
    // 否则会出现「列表说已连接、点进去说需授权」这种自相矛盾。
    const decorated = await decorate([found], params)
    const item = decorated[0] ?? found
    return { ok: true, item }
  }

  async function getConnector(
    params: GetConnectorParams | PlainObject = {},
  ): Promise<GetConnectorResult> {
    const connectorId = asString(params.connectorId) || asString(params.id)
    if (connectorId === '') {
      return fail(CODES.PARAM_INVALID, 'getConnector 需要 connectorId', { field: 'connectorId' })
    }
    const found = await findOne(connectorId, params)
    if (found.ok === false) return found
    return ok({ item: found.item })
  }

  async function detailOf(
    connectorId: string,
  ): Promise<{ ok: true; detail: PlainObject } | FailEnvelope> {
    const outcome = await client.post(CONNECTOR_DETAIL, {
      connector_id: connectorId,
      skill_type: SKILL_TYPE,
    })
    if (outcome.ok === false) return outcome
    const outer = asRecord(outcome.data)
    return { ok: true, detail: asRecord(outer?.data) ?? outer ?? {} }
  }

  /**
   * 连接前用详情接口补一次端点。
   *
   * 目录接口（`store/list_plugin`）只带插件元数据；真实 `mcp_config` 可能只在
   * `connector/get_detail` 里出现（WorkBuddy 的官方插件包也是同样的「目录 ≠ 端点」）。
   * 列表已经能挂的直接返回；否则问一次详情，拿到明文端点就升级成可挂载条目。
   * 详情失败或仍无端点时保持原条目，不把网络故障伪装成「已连接」。
   */
  async function endpointFallback(item: DoubaoConnectorItem): Promise<DoubaoConnectorItem> {
    if (item === null || typeof item !== 'object') return item
    // 目录缓存里的 token/api-key 条目可能已经带 endpoint，但 `auth_fields` 只在详情里
    // 稳定下发。这里必须补一次详情，否则会把「要填哪个 header」猜错。
    const needsAuthFields =
      item.authFieldsKnown !== true &&
      (item.authType === 'token' || item.authType === 'api-key' || item.authType === 'bearer')
    const needsStdioConfig = item.transport === 'stdio' && (item.command ?? '') === ''
    if (item.mountable === true && needsAuthFields !== true && needsStdioConfig !== true)
      return item
    const connectorId = asString(item.id)
    if (connectorId === '') return item
    const outcome = await detailOf(connectorId)
    if (outcome.ok !== true) return item
    const row = asRecord(outcome.detail.connector)
    if (row === null) return item
    const upgraded = describeConnector(row, {
      installed: item.installed,
      pluginId: item.pluginId,
      pluginName: item.category,
      vendor: item.vendor,
    })
    if (upgraded.mountable !== true && item.mountable !== true) return item
    return {
      ...item,
      mountable: item.mountable === true || upgraded.mountable === true,
      providerHosted: upgraded.mountable === true ? false : item.providerHosted,
      state: upgraded.mountable === true ? 'connectable' : item.state,
      stateKey: upgraded.mountable === true ? 'connectable' : item.stateKey,
      authType: upgraded.authType === '' ? item.authType : upgraded.authType,
      serverName: upgraded.serverName === '' ? item.serverName : upgraded.serverName,
      url: upgraded.url === '' ? item.url : upgraded.url,
      transport: upgraded.transport === '' ? item.transport : upgraded.transport,
      command: upgraded.command === '' ? item.command : upgraded.command,
      args: upgraded.args !== undefined && upgraded.args.length > 0 ? upgraded.args : item.args,
      env: upgraded.env !== undefined ? { ...item.env, ...upgraded.env } : item.env,
      authFields: upgraded.authFieldsKnown === true ? upgraded.authFields : item.authFields,
      authFieldsKnown: upgraded.authFieldsKnown === true ? true : item.authFieldsKnown,
      headers: { ...item.headers, ...upgraded.headers },
      stateDetail: {
        ...item.stateDetail,
        reason: upgraded.mountable === true ? null : item.stateDetail.reason,
        code: upgraded.mountable === true ? null : item.stateDetail.code,
      },
      lastReason: upgraded.mountable === true ? null : item.lastReason,
    }
  }

  /**
   * 标准 MCP OAuth：发现 PRM/DCR、生成 PKCE、把授权链接交给前端。
   * 发现失败时返回结构化失败，调用方再决定退回 provider 侧授权还是手填令牌。
   */
  async function beginStandardAuth(
    item: DoubaoConnectorItem,
    chatSessionId?: string,
  ): Promise<OkEnvelope<PlainObject> | { ok: false; code: string; message: string }> {
    const started = await beginStandardOAuth(item, {
      providerId: PROVIDER_ID,
      oauthSessions: oauthSessions ?? null,
      redirectUri:
        redirectUriFor === undefined || redirectUriFor === null ? null : redirectUriFor(),
      logger,
      fetchImpl,
    })
    if (started.ok !== true) {
      return { ok: false, code: started.code, message: started.message }
    }
    markStandardAuthSeen(started.sessionId)
    standardAuthItems.set(started.sessionId, {
      item,
      ...(typeof chatSessionId === 'string' && chatSessionId.trim() !== ''
        ? { chatSessionId: chatSessionId.trim() }
        : {}),
    })
    return ok({
      connectorId: item.id,
      mode: 'oauth',
      sessionId: started.sessionId,
      authorizeUrl: started.authorizeUrl,
      interval: started.interval,
      applied: false,
      providerSide: false,
      adapter: 'standard-oauth',
      message: started.message,
    })
  }

  /**
   * 轮询标准 OAuth；拿到 token 后落凭据、挂 MCP、验收工具数。
   * 只有工具数 > 0 才把会话 complete，避免「令牌存了但服务没挂上」被记成成功。
   * 加单飞锁与短时完成缓存：并发轮询返回 exchanging，晚到轮询幂等返回结果，绝不穿透到豆包上游。
   */
  async function pollStandardAuth(
    connectorId: string,
    attemptId: string,
    chatSessionId?: string,
  ): Promise<OkEnvelope<PlainObject> | FailEnvelope> {
    const cached = readStandardAuthDone(attemptId)
    if (cached !== undefined) return cached
    if (standardAuthInFlight.has(attemptId)) {
      return ok({
        connectorId,
        done: false,
        state: 'exchanging',
        message: '正在换取令牌并挂载连接器，请稍候…',
      })
    }
    const entry = standardAuthItems.get(attemptId)
    if (entry === undefined) {
      return ok({
        connectorId,
        done: true,
        success: false,
        expired: true,
        state: 'aborted',
        message: '授权会话不存在或已中断，请重新发起',
      })
    }
    const item = entry.item
    const liveSession = oauthSessions?.get(attemptId)
    if (liveSession !== undefined && liveSession.status === 'pending') {
      return ok({ connectorId, done: false, state: 'pending', message: '' })
    }
    standardAuthInFlight.add(attemptId)
    try {
      const result = await pollStandardOAuth(attemptId, {
        providerId: PROVIDER_ID,
        oauthSessions: oauthSessions ?? null,
        redirectUri:
          redirectUriFor === undefined || redirectUriFor === null ? null : redirectUriFor(),
        logger,
        fetchImpl,
      })
      if (result.done !== true) {
        return ok({
          connectorId,
          done: false,
          state: result.state,
          message: result.message ?? '',
        })
      }
      if (result.success !== true) {
        standardAuthItems.delete(attemptId)
        oauthSessions?.cancel(attemptId)
        return rememberStandardAuthDone(
          attemptId,
          connectorId,
          ok({
            connectorId,
            done: true,
            success: false,
            expired: result.expired,
            state: result.state,
            applied: false,
            providerSide: false,
            message: result.message,
          }),
        )
      }
      const accessToken = result.tokens.accessToken
      if (accessToken === '') {
        standardAuthItems.delete(attemptId)
        oauthSessions?.cancel(attemptId)
        return rememberStandardAuthDone(
          attemptId,
          connectorId,
          fail(CODES.OAUTH_DENIED, 'OAuth 返回了空 access_token', {
            providerId: PROVIDER_ID,
            connectorId,
          }),
        )
      }
      if (credentials === undefined || credentials === null) {
        standardAuthItems.delete(attemptId)
        oauthSessions?.cancel(attemptId)
        return rememberStandardAuthDone(
          attemptId,
          connectorId,
          fail(CODES.CREDENTIALS_MISSING, '凭据通道不可用，无法保存 OAuth 令牌', {
            providerId: PROVIDER_ID,
            connectorId,
          }),
        )
      }
      const credentialRef = connectorCredentialRef(PROVIDER_ID, connectorId)
      let written: OkEnvelope<PlainObject> | FailEnvelope
      try {
        written = await credentials.write(credentialRef, accessToken)
      } catch (error) {
        standardAuthItems.delete(attemptId)
        oauthSessions?.cancel(attemptId)
        return rememberStandardAuthDone(
          attemptId,
          connectorId,
          fail(CODES.CREDENTIALS_MISSING, '保存 OAuth 令牌失败：' + errorMessageOf(error), {
            providerId: PROVIDER_ID,
            connectorId,
          }),
        )
      }
      if (written.ok === false) {
        standardAuthItems.delete(attemptId)
        oauthSessions?.cancel(attemptId)
        return rememberStandardAuthDone(attemptId, connectorId, written)
      }
      const effectiveChatSessionId =
        typeof chatSessionId === 'string' && chatSessionId.trim() !== ''
          ? chatSessionId.trim()
          : (entry.chatSessionId ?? '')
      const connected = await connectConnector(
        item,
        effectiveChatSessionId !== '' ? { sessionId: effectiveChatSessionId } : {},
      )
      standardAuthItems.delete(attemptId)
      if (connected.ok === false) {
        oauthSessions?.cancel(attemptId)
        return rememberStandardAuthDone(attemptId, connectorId, connected)
      }
      if (connected.done !== true) {
        oauthSessions?.cancel(attemptId)
        return rememberStandardAuthDone(
          attemptId,
          connectorId,
          ok({
            connectorId,
            done: true,
            success: false,
            applied: false,
            providerSide: false,
            toolCount: 0,
            message:
              'OAuth 令牌已保存，但 MCP 端点没有返回工具；该服务可能还要求额外权限，或令牌不适用于这个端点。',
          }),
        )
      }
      oauthSessions?.complete(attemptId, result.tokens)
      oauthSessions?.cancel(attemptId)
      return rememberStandardAuthDone(
        attemptId,
        connectorId,
        ok({
          ...(connected as unknown as PlainObject),
          action: 'poll',
          connectorId,
          done: true,
          success: true,
          applied: true,
          providerSide: false,
          message:
            'OAuth 授权成功，MCP server 已挂进本会话' +
            (typeof connected.toolCount === 'number'
              ? '（' + String(connected.toolCount) + ' 个工具）'
              : '') +
            '。',
        }),
      )
    } finally {
      standardAuthInFlight.delete(attemptId)
    }
  }

  /**
   * 向豆包要一条授权链接。
   *
   * 返回两种形状，都来自同一接口，靠响应里出现哪个字段区分：
   * - `authorize_url` 非空：普通 OAuth，打开链接即可，豆包侧没有可轮询的会话。
   * - `authorize_url` 为空 + `auth_check_poll_config.attempt_id`：扫码/确认型，必须拿 attempt_id
   *   轮询 `oauth/status` 才知道结果。实测 327 条里只有「企业微信」是这种。
   */
  async function requestAuthUrl(connectorId: string): Promise<
    | {
        ok: true
        authorizeUrl: string
        attemptId: string
        interval: number
      }
    | FailEnvelope
  > {
    const outcome = await client.post(OAUTH_AUTHORIZE_URL, {
      connector_id: connectorId,
      skill_type: SKILL_TYPE,
      success_return_url: OAUTH_RETURN_URL,
      failure_return_url: OAUTH_RETURN_URL,
    })
    if (outcome.ok === false) return outcome
    const outer = asRecord(outcome.data)
    const data = asRecord(outer?.data) ?? outer ?? {}
    const config = asRecord(data.auth_check_poll_config) ?? {}
    const intervalMs = Number(config.poll_interval_ms)
    return {
      ok: true,
      authorizeUrl: asString(data.authorize_url),
      attemptId: asString(config.attempt_id),
      interval: Number.isFinite(intervalMs) === true && intervalMs > 0 ? intervalMs / 1000 : 5,
    }
  }

  async function queryAuthStatus(connectorId: string, attemptId: string) {
    return client.post(OAUTH_STATUS, {
      connector_id: connectorId,
      skill_type: SKILL_TYPE,
      attempt_id: attemptId,
    })
  }

  /**
   * 授权：把真实链接交给前端打开，或交出 attempt_id 让前端轮询。
   *
   * 豆包侧 OAuth 的 `redirect_uri` 指向 `api.doubao-dev.com`，授权码由豆包侧收走，
   * token 不落到本机，本机因此挂不出 MCP server；这类一律 `applied:false`，如实说
   * 「在豆包侧可用」，不说「已连接」。
   *
   * 百度网盘例外：官方个人应用只支持 OOB，token 由用户在结果页复制后填回；
   * 这条入口只给链接，真正拿 token 仍走 connect 的 fields 表单。
   */
  async function authorizeConnector(
    connectorId: string,
    item: DoubaoConnectorItem,
  ): Promise<OkEnvelope<PlainObject> | FailEnvelope> {
    if (isBaiduNetdiskEndpoint(item.url)) {
      return ok({
        connectorId,
        mode: 'manual',
        authorizeUrl: buildBaiduAuthorizeUrl(),
        applied: false,
        providerSide: false,
        message:
          '百度网盘使用官方 OOB 授权：打开链接完成授权后，从结果页复制 access_token，再在连接器面板粘贴并连接。',
      })
    }
    if (item.state !== 'connectable') {
      return fail(
        CODES.CONNECTOR_ACTION_UNSUPPORTED,
        '连接器 "' +
          item.displayName +
          '" 没有下发 mcp_config，豆包侧也没有可发起的授权：' +
          (item.lastReason?.message ?? ''),
        { providerId: PROVIDER_ID, connectorId, state: item.state },
      )
    }
    const granted = await requestAuthUrl(connectorId)
    if (granted.ok === false) return granted
    if (granted.authorizeUrl !== '') {
      // `mode:'manual'` 让前端走「给出链接、不自动轮询」那条分支：豆包侧没有会话可查。
      return ok({
        connectorId,
        mode: 'manual',
        authorizeUrl: granted.authorizeUrl,
        applied: false,
        providerSide: true,
        message: '已生成授权链接：在浏览器里完成授权后，该连接器即可在豆包会话内使用。',
      })
    }
    if (granted.attemptId !== '') {
      return ok({
        connectorId,
        mode: 'oauth',
        authorizeUrl: '',
        sessionId: granted.attemptId,
        interval: granted.interval,
        applied: false,
        providerSide: true,
        message: '已发起授权：请在豆包侧完成扫码/确认，本机会自动检测结果。',
      })
    }
    return fail(
      CODES.MARKET_UNAVAILABLE,
      '豆包没有为连接器 "' + item.displayName + '" 返回授权链接，也没有可轮询的授权会话',
      { providerId: PROVIDER_ID, connectorId },
    )
  }

  /**
   * 轮询授权结果。
   *
   * 上游只回 `{status, attempt_status?, failure_message?}`，**成功码无从反推**（`status:2` 在成功与
   * 失败两种场景都出现过）。所以判据只有一条：有 `failure_message` 就是失败，没有就继续等——
   * 宁可让前端多轮询几次，也不要把「还不知道」说成「成功」。
   */
  async function pollConnectorAuth(
    connectorId: string,
    attemptId: string,
    chatSessionId?: string,
  ): Promise<OkEnvelope<PlainObject> | FailEnvelope> {
    if (
      attemptId !== '' &&
      (standardAuthDone.has(attemptId) ||
        standardAuthInFlight.has(attemptId) ||
        standardAuthItems.has(attemptId) ||
        hasStandardAuthSeen(attemptId) ||
        (oauthSessions !== null &&
          oauthSessions !== undefined &&
          oauthSessions.get(attemptId) !== undefined))
    ) {
      return pollStandardAuth(connectorId, attemptId, chatSessionId)
    }
    if (attemptId === '') {
      // 链接型：豆包侧没有会话可查，用户点「我已完成」就是唯一信号。
      providerAuthorized.add(connectorId)
      invalidate()
      return ok({
        connectorId,
        done: true,
        success: true,
        applied: false,
        providerSide: true,
        message: '已按你的确认记为完成：该连接器现在可在豆包会话内使用（本机未挂载 MCP server）。',
      })
    }
    const outcome = await queryAuthStatus(connectorId, attemptId)
    if (outcome.ok === false) {
      const upstreamCode = Number(outcome.upstreamCode)
      if (upstreamCode === 710010702) {
        return ok({
          connectorId,
          done: true,
          success: false,
          expired: true,
          applied: false,
          message: '豆包侧的授权会话已失效，请重新发起授权。',
        })
      }
      return outcome
    }
    const outer = asRecord(outcome.data)
    const data = asRecord(outer?.data) ?? outer ?? {}
    const failure = asString(data.failure_message)
    if (failure !== '') {
      return ok({ connectorId, done: true, success: false, applied: false, message: failure })
    }
    return ok({ connectorId, done: false })
  }

  /**
   * 等宿主 tools 服务把新挂载的 MCP server 工具注册出来。
   *
   * `loader.create` 只代表条目建好，不代表 MCP 握手与 tools/list 已完成；立刻读
   * 工具数会稳定拿到 0，于是把刚挂好的正常连接误判成「空挂载」。这里按 250ms
   * 轮询，最多等 5 秒；tools 服务本身没就绪（null）则直接返回 null，交给调用方
   * 按「未知」处理。
   */
  async function waitForToolCount(serverName: string, timeoutMs = 5000): Promise<number | null> {
    if (activeProvisioner === null || typeof activeProvisioner.toolCountFor !== 'function') {
      return null
    }
    const read = (): number | null => activeProvisioner.toolCountFor?.(serverName) ?? null
    let last = read()
    if (last !== null && last > 0) return last
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 250))
      last = read()
      if (last === null) return null
      if (last > 0) return last
    }
    return last
  }

  /**
   * 把一个连接器真正挂进宿主 MCP。
   *
   * 这里和 `authorize` 的分工：`authorize` 走豆包侧 OAuth，令牌落在豆包，本机永远拿不到；
   * `connect` 只用上游下发的 `mcp_config.endpoint` 直接挂——实测这些端点绝大多数是公开的
   * （华夏基金 28 个工具、易方达 18 个工具零凭据就连上了），所以 oauth 类也照样零凭据挂。
   * 只有 authType 明确要令牌（token/api-key/bearer）时才让用户填，填完写进本机凭据通道，
   * 再以 `${credential:ref}` 模板注入 header——令牌不进 patch 文件。
   *
   * 挂载后必须验工具：端点接受连接但工具数为 0 时（百度网盘 OAuth 就是这种），
   * 「已连接」是假象。此时撤回挂载；oauth 类改走豆包侧授权，把真实授权链接交给前端。
   */
  async function connectConnector(
    item: DoubaoConnectorItem,
    params: ConnectorActionParams | PlainObject = {},
  ): Promise<OkEnvelope<PlainObject> | FailEnvelope> {
    // 市场目录的 mcp_config 可能滞后：连接前再向详情接口要一次真实端点。
    // 这一步对应 WorkBuddy 的「目录条目只是索引，真实端点以官方包为准」路径：
    // 列表里没端点不代表永远没有，详情下发后就能直接挂，不用等 6 小时缓存过期。
    const usable = await endpointFallback(item)
    const connectorId = usable.id
    if (activeProvisioner === null) {
      return fail(
        CODES.CONNECTOR_HOT_APPLY,
        '挂载通道不可用（未注入 provisioner），无法把连接器 "' +
          usable.displayName +
          '" 写入宿主 MCP',
        { providerId: PROVIDER_ID, connectorId },
      )
    }
    if (usable.mountable !== true) {
      return fail(
        CODES.CONNECTOR_ACTION_UNSUPPORTED,
        '连接器 "' +
          usable.displayName +
          '" 没有可用的 mcp_config：' +
          (usable.lastReason?.message ?? '') +
          '只能在豆包客户端内使用。',
        { providerId: PROVIDER_ID, connectorId, state: usable.state },
      )
    }
    const plan = connectorAuthPlan(usable)
    const adapter = plan.adapter
    if (adapter.id === 'stdio-env' && (usable.command ?? '') === '') {
      return fail(
        CODES.CONNECTOR_ACTION_UNSUPPORTED,
        '连接器 "' +
          usable.displayName +
          '" 声明为本机 stdio，但详情没有给出 command；无法启动进程。',
        { providerId: PROVIDER_ID, connectorId },
      )
    }
    const authMode = usable.authType === '' ? 'none' : usable.authType
    // 百度网盘 MCP 的 OAuth 令牌由百度签发；豆包侧 `auth_status` 只能说明豆包云端
    // 授权过，不能给本机用。这里把它当作「本机必须持令牌」的连接器：先走本机
    // OOB 授权，令牌写入 credentials 后再以 Bearer 头挂载。
    const localBaiduAuth = plan.kind === 'baidu'
    // 只有注入了 oauthSessions + redirectUri 才能走标准 MCP OAuth；缺任一项时保持
    // 旧行为（先空挂载，0 工具再退回 provider 侧），避免在 CLI/测试里凭空改语义。
    const canLocalOAuth =
      plan.kind === 'oauth' &&
      oauthSessions !== null &&
      oauthSessions !== undefined &&
      redirectUriFor !== undefined &&
      redirectUriFor !== null
    const credentialRef = connectorCredentialRef(PROVIDER_ID, connectorId)
    const multi = plan.fields.length > 1
    const fieldRefs = new Map<string, string>()
    for (const field of plan.fields) {
      fieldRefs.set(field.key, credentialRefForField(credentialRef, field, multi))
    }
    const rawValues = asRecord(params)?.values
    const values: Record<string, string> = {}
    if (rawValues !== undefined && rawValues !== null && typeof rawValues === 'object') {
      for (const [key, value] of Object.entries(rawValues)) {
        if (typeof value === 'string') values[key] = value.trim()
      }
    }
    const legacyToken = typeof params.token === 'string' ? params.token.trim() : ''
    if (legacyToken !== '') {
      const first = plan.fields[0]
      if (first !== undefined && values[first.key] === undefined) values[first.key] = legacyToken
      // OAuth/百度适配器没有字段定义（令牌由 OAuth 流程产生），手动令牌退路仍要
      // 落到同一个 token 槽，否则用户填了也不会写进 credentials。
      if ((plan.kind === 'oauth' || plan.kind === 'baidu') && values.token === undefined) {
        values.token = legacyToken
      }
    }

    // OAuth：本机已经有 access token 就直接复用；没有就发起标准 MCP OAuth 或百度 OAuth。
    if ((plan.kind === 'oauth' && canLocalOAuth) || plan.kind === 'baidu') {
      const submitted = values.token ?? ''
      if (submitted !== '') {
        // 手动令牌退路：百度 OOB 结果 / 标准 OAuth 无 DCR 时用户粘贴 token。
        let token = submitted
        if (localBaiduAuth) {
          const parsed = parseBaiduAccessToken(token)
          if (parsed === null) {
            return fail(CODES.PARAM_INVALID, '没有从粘贴内容中读到有效的百度 access_token', {
              field: 'token',
            })
          }
          token = parsed
        }
        const problem = tokenProblem(token)
        if (problem !== null && problem !== '') {
          return fail(CODES.PARAM_INVALID, problem, { field: 'token' })
        }
        if (credentials === undefined || credentials === null) {
          return fail(
            CODES.CONNECTOR_HOT_APPLY,
            '凭据通道不可用（未注入 credentials），无法保存访问令牌',
            { providerId: PROVIDER_ID, connectorId },
          )
        }
        const written = await credentials.write(credentialRef, token)
        if (written?.ok === false) return written
        values.token = token
      } else {
        const described =
          credentials === undefined || credentials === null
            ? { configured: false }
            : await credentials.describe(credentialRef)
        if (described?.configured !== true) {
          if (localBaiduAuth) {
            // 百度只有 OOB（`redirect_uri=oob`）这一条官方路径：本机收不到回调。
            // 直接给出官方链接 + 单字段令牌表单，用户从百度结果页复制 token 填回。
            return ok({
              action: 'connect',
              connectorId,
              done: false,
              needsFields: true,
              needsToken: true,
              fields: [
                {
                  key: 'token',
                  label: '百度网盘 Access Token',
                  required: true,
                  type: 'secret',
                  placeholder: '粘贴百度授权结果中的 access_token',
                  help: '打开上方百度官方授权页，完成后从结果页地址栏复制 access_token（或整条回调 URL）填回。',
                },
              ],
              credentialRef,
              credentialLabel: '百度网盘 Access Token',
              credentialHelp:
                '百度官方个人体验应用只支持 OOB 授权。打开授权页完成授权后，复制结果页 URL 里的 access_token（整条 URL 也可以）粘贴到这里。',
              authorizeUrl: buildBaiduAuthorizeUrl(),
              adapter: adapter.id,
              providerSide: false,
              applied: false,
              message: '百度网盘需要完成官方 OOB 授权，再把 access_token 填回本机。',
            })
          }
          if (canLocalOAuth) {
            const chatSessionId =
              typeof params.sessionId === 'string' ? params.sessionId.trim() : ''
            const standard = await beginStandardAuth(usable, chatSessionId)
            if (standard.ok === true) {
              return ok({
                ...(standard as unknown as PlainObject),
                action: 'connect',
                adapter: adapter.id,
              })
            }
            // 端点没有公开 DCR/PRM，改回豆包侧授权；这条路能给出真实链接或 attempt_id。
            const authorized = await authorizeConnector(connectorId, usable)
            if (authorized.ok === true) {
              const serverName = activeProvisioner.serverNameFor(
                PROVIDER_ID,
                connectorId,
                usable.serverName,
              )
              return ok({
                ...(authorized as unknown as PlainObject),
                action: 'connect',
                connectorId,
                done: false,
                needsAuth: true,
                applied: false,
                toolCount: 0,
                serverName,
                entryId: entryIdOf(connectorId),
                adapter: adapter.id,
                message: standard.message + ' 已改用豆包侧授权。',
              })
            }
            return ok({
              action: 'connect',
              connectorId,
              done: false,
              needsToken: true,
              fields: plan.fields,
              credentialRef,
              credentialLabel: '访问令牌',
              credentialHelp:
                '标准 OAuth 与豆包侧授权都不可用。若您从服务商拿到了访问令牌，可填在这里；令牌只存在本机凭据库。',
              adapter: adapter.id,
              message: standard.message + ' 可以改用手动令牌连接。',
            })
          }
          if (authMode === 'oauth') {
            // 没有注入 oauthSessions/redirectUri 时只能走豆包侧授权。
            return authorizeConnector(connectorId, usable)
          }
        }
      }
    }

    // 手填字段：所有必填字段都要有值或在凭据库里有值；否则回 needsFields，让面板弹表单。
    if (plan.kind === 'fields') {
      const missing: Array<{ field: ConnectorAuthField; ref: string; configured: boolean }> = []
      for (const field of plan.fields) {
        const ref = fieldRefs.get(field.key) ?? credentialRef
        const provided = values[field.key] ?? ''
        const described =
          credentials === undefined || credentials === null
            ? { configured: false }
            : provided === ''
              ? await credentials.describe(ref)
              : { configured: true }
        if (field.required === true && provided === '' && described?.configured !== true) {
          missing.push({ field, ref, configured: false })
        }
      }
      if (missing.length > 0) {
        const single = plan.fields.length === 1
        return ok({
          action: 'connect',
          connectorId,
          done: false,
          needsFields: true,
          // 单字段继续带 `needsToken`，兼容旧面板与旧测试；多字段走 `fields`。
          needsToken: single,
          fields: plan.fields.map((field) => ({
            key: field.key,
            label: field.label,
            required: field.required,
            type: field.type,
            placeholder: field.placeholder,
            help: field.help,
          })),
          credentialRef,
          credentialLabel: single
            ? (plan.fields[0]?.label ?? '访问令牌')
            : '连接器凭据（' + String(plan.fields.length) + ' 项）',
          credentialHelp:
            plan.fields.find((field) => field.help !== '')?.help ??
            '该连接器的 MCP 端点要求凭据。凭据只存在本机凭据库，不写进 profile 配置。',
          adapter: adapter.id,
          message: '该连接器需要填写凭据，请补全后重试',
        })
      }
      const providedFields = plan.fields.filter((field) => (values[field.key] ?? '') !== '')
      if (providedFields.length > 0) {
        if (credentials === undefined || credentials === null) {
          return fail(
            CODES.CONNECTOR_HOT_APPLY,
            '凭据通道不可用（未注入 credentials），无法保存访问令牌',
            { providerId: PROVIDER_ID, connectorId },
          )
        }
        for (const field of providedFields) {
          let value = values[field.key] ?? ''
          if (localBaiduAuth && field.key === 'token') {
            const parsed = parseBaiduAccessToken(value)
            if (parsed === null) {
              return fail(CODES.PARAM_INVALID, '没有从粘贴内容中读到有效的百度 access_token', {
                field: field.key,
              })
            }
            value = parsed
            values[field.key] = parsed
          }
          // tokenProblem 合格时返 null（不是空串）：拿 null 去和 '' 比会把合法令牌判成错误。
          const problem = tokenProblem(value)
          if (problem !== null && problem !== '') {
            return fail(CODES.PARAM_INVALID, problem, { field: field.key })
          }
          const ref = fieldRefs.get(field.key) ?? credentialRef
          const written = await credentials.write(ref, value)
          if (written?.ok === false) return written
        }
      }
    }

    const serverName = activeProvisioner.serverNameFor(PROVIDER_ID, connectorId, usable.serverName)
    const target: ConnectorTarget = {
      transport: plan.adapter.id === 'stdio-env' ? 'stdio' : usable.transport,
      headers: { ...usable.headers },
      env: { ...usable.env },
      command: usable.command,
      args: usable.args,
    }
    const url = usable.url
    let targetUrl = url
    const mappings: Array<{
      field: string
      header?: string
      prefix?: string
      env?: string
      query?: string
    }> =
      plan.kind === 'fields' || plan.kind === 'baidu'
        ? plan.mappings
        : plan.kind === 'oauth' && canLocalOAuth
          ? [{ field: 'token', header: 'Authorization', prefix: 'Bearer ' }]
          : []
    for (const mapping of mappings) {
      const ref = mapping.field === 'token' ? credentialRef : fieldRefs.get(mapping.field)
      if (ref === undefined) continue
      const template = '${credential:' + ref + '}'
      if (mapping.env !== undefined && mapping.env !== '') {
        target.env = { ...(target.env ?? {}), [mapping.env]: template }
      } else if (mapping.query !== undefined && mapping.query !== '') {
        // 查询参数必须拼原始模板串，不能走 URLSearchParams：那会把 `${...}`
        // 编码成 `%24%7B...%7D`，宿主就再也认不出 credential 模板了。
        const prefix = targetUrl.includes('?') ? '&' : '?'
        targetUrl += prefix + encodeURIComponent(mapping.query) + '=' + template
      } else if (mapping.header !== undefined && mapping.header !== '') {
        target.headers = {
          ...(target.headers ?? {}),
          [mapping.header]: (mapping.prefix ?? '') + template,
        }
      }
    }
    if (targetUrl !== '') target.url = targetUrl
    const spec = activeProvisioner.buildEntry({
      serverName,
      target: target as Parameters<typeof activeProvisioner.buildEntry>[0]['target'],
      credentialRef: null,
      authMode,
    })
    const entryId = entryIdOf(connectorId)
    const mounted = await activeProvisioner.connect({ id: entryId, spec })
    if (mounted.ok === false) return mounted
    if (mounted.applied === true) {
      const toolCount = await waitForToolCount(
        serverName,
        typeof toolWaitMs === 'number' && Number.isFinite(toolWaitMs) && toolWaitMs >= 0
          ? toolWaitMs
          : 5000,
      )
      if (toolCount === 0) {
        // 空挂载：端点接受 SSE/HTTP 连接但 tools/list 返回空。百度网盘 OAuth 就是
        // 这种情况——留在宿主里只会让界面以为「已连接」，实际一个工具也用不了。
        const unmounted = await activeProvisioner.disconnect({ id: entryId, serverName })
        if (unmounted.ok === false) {
          return fail(
            CODES.CONNECTOR_HOT_APPLY,
            '连接器端点没有注册任何工具，且撤回挂载失败：' + unmounted.message,
            { providerId: PROVIDER_ID, connectorId, serverName },
          )
        }
        if (plan.kind === 'fields' || plan.adapter.id === 'stdio-env') {
          return ok({
            action: 'connect',
            connectorId,
            done: false,
            success: false,
            needsAuth: false,
            applied: false,
            toolCount: 0,
            serverName,
            entryId,
            adapter: adapter.id,
            message:
              plan.adapter.id === 'stdio-env'
                ? '本机 stdio 进程已启动，但没有注册任何工具；请检查命令、依赖与凭据，已撤回挂载。'
                : '凭据已写入，但 MCP 端点仍返回 0 个工具；通常是凭据无效或该账号没有权限，已撤回挂载。',
          })
        }
        if (authMode === 'oauth') {
          if (localBaiduAuth) {
            // 令牌已经写入但端点仍零工具：通常是令牌过期或百度侧撤权。
            // 不自动再发一条授权链接（会把前端轮询打断），让用户重新点「连接」。
            return ok({
              action: 'connect',
              connectorId,
              done: false,
              success: false,
              needsAuth: true,
              applied: false,
              toolCount: 0,
              serverName,
              entryId,
              providerSide: false,
              message:
                '百度授权令牌已写入，但 MCP 端点仍返回 0 个工具；令牌可能已过期，请重新点「连接」授权。',
            })
          }
          const authorized = await authorizeConnector(connectorId, usable)
          if (authorized.ok === false) return authorized
          return ok({
            // `ok()` 是把 payload 平铺到顶层的；授权结果本身没有 `data` 子对象，
            // 这里必须平铺整个信封，否则 mode/authorizeUrl 会丢，前端只能看到 done:false。
            ...(authorized as unknown as PlainObject),
            action: 'connect',
            connectorId,
            done: false,
            needsAuth: true,
            applied: false,
            toolCount: 0,
            serverName,
            entryId,
            message: '该连接器需要先在豆包侧完成授权：本机端点没有注册任何工具，已撤回挂载。',
          })
        }
        return ok({
          action: 'connect',
          connectorId,
          done: false,
          needsAuth: false,
          applied: false,
          toolCount: 0,
          serverName,
          entryId,
          message:
            '连接器端点没有注册任何工具，已撤回挂载，避免显示成「已连接」。请检查端点或改用豆包侧授权。',
        })
      }
      const chatSessionId = typeof params.sessionId === 'string' ? params.sessionId.trim() : ''
      if (chatSessionId !== '' && typeof onSessionConnect === 'function') {
        await Promise.resolve(onSessionConnect(chatSessionId, connectorId, serverName)).catch(
          () => undefined,
        )
      }
      return ok({
        action: 'connect',
        connectorId,
        done: true,
        applied: true,
        persisted: mounted.persisted === true,
        created: mounted.created === true,
        toolCount,
        serverName,
        entryId,
        providerSide: false,
        message:
          toolCount === null
            ? '已连接，连接器已挂进本会话（工具注册状态待确认）。'
            : '已连接，连接器已挂进本会话（' + String(toolCount) + ' 个工具）。',
      })
    }
    return ok({
      action: 'connect',
      connectorId,
      done: true,
      applied: false,
      persisted: mounted.persisted === true,
      created: mounted.created === true,
      serverName,
      entryId,
      message: '配置已写入 profile，重启 DSH 后生效。',
    })
  }

  /**
   * 清掉这个连接器留在宿主 credentials 里的令牌。
   *
   * 断开不只是摘掉 loader / patch：token 还在 credentials 里的话，用户看到的
   * 「已清除授权」就是假话，下一次连接也会复用旧 token。多字段连接器（邮箱的
   * 账号 + 密码）每个字段各有一条 ref，必须一起清。
   */
  async function clearConnectorCredentials(item: DoubaoConnectorItem): Promise<boolean> {
    if (credentials === undefined || credentials === null) return false
    const base = connectorCredentialRef(PROVIDER_ID, item.id)
    const plan = connectorAuthPlan(item)
    const multi = plan.fields.length > 1
    const refs = new Set<string>([base])
    for (const field of plan.fields) refs.add(credentialRefForField(base, field, multi))
    let cleared = false
    for (const ref of refs) {
      const outcome = await credentials.write(ref, '')
      if (outcome?.ok === false) {
        logger?.warn?.(
          'bazaar: could not clear connector credential %s: %s',
          ref,
          String(outcome.message ?? ''),
        )
        continue
      }
      if ((outcome as PlainObject).removed === true) cleared = true
    }
    providerAuthorized.delete(item.id)
    for (const [key, entry] of standardAuthItems) {
      if (entry.item.id === item.id) standardAuthItems.delete(key)
    }
    for (const [key, entry] of standardAuthDone) {
      if (entry.connectorId === item.id) standardAuthDone.delete(key)
    }
    return cleared
  }

  /**
   * 把连接器从宿主 MCP 摘掉，并清掉本机 authorization token。
   *
   * 只动本插件自己写的那条（`bz_` 前缀 + `entryIdFor` 派生 id），不碰用户手写的 server。
   */
  async function disconnectConnector(
    item: DoubaoConnectorItem,
  ): Promise<OkEnvelope<PlainObject> | FailEnvelope> {
    if (activeProvisioner === null) {
      return fail(
        CODES.CONNECTOR_HOT_APPLY,
        '挂载通道不可用（未注入 provisioner），无法摘除连接器 "' + item.displayName + '"',
        { providerId: PROVIDER_ID, connectorId: item.id },
      )
    }
    const serverName = activeProvisioner.serverNameFor(PROVIDER_ID, item.id, item.serverName)
    const removed = await activeProvisioner.disconnect({ id: entryIdOf(item.id), serverName })
    if (removed.ok === false) return removed
    const credentialRemoved = await clearConnectorCredentials(item)
    invalidate()
    return ok({
      action: 'disconnect',
      connectorId: item.id,
      done: true,
      applied: true,
      persisted: true,
      removed: removed.removed === true,
      credentialRemoved,
      serverName,
      message: credentialRemoved
        ? '已断开，并清除本机授权令牌。'
        : '已断开，连接器已从宿主 MCP 摘除。',
    })
  }

  async function connectorAction(
    params: ConnectorActionParams | PlainObject = {},
  ): Promise<ConnectorActionResult> {
    const action = typeof params.action === 'string' ? params.action.trim() : ''
    if (action === '') {
      return fail(
        CODES.PARAM_INVALID,
        '连接器动作必选：action 必须是 ' + [...SUPPORTED_ACTIONS, ...UNSUPPORTED_ACTIONS].join('/'),
        {
          field: 'action',
          supported: [...SUPPORTED_ACTIONS, ...UNSUPPORTED_ACTIONS],
        },
      )
    }
    if (action === 'list') return listConnectors(params)
    if (action === 'refresh') {
      invalidate()
      return listConnectors({ ...params, refresh: true })
    }
    if (UNSUPPORTED_ACTIONS.includes(action) === true) {
      return fail(
        CODES.CONNECTOR_ACTION_UNSUPPORTED,
        '豆包连接器不支持 provider 级 "' +
          action +
          '"；连接器挂在宿主 MCP 上，清除本机授权请用 action=disconnect（会卸挂载并清本机令牌），豆包侧授权请用 action=authorize。',
        { providerId: PROVIDER_ID, action, supported: SUPPORTED_ACTIONS },
      )
    }

    const connectorId = asString(params.connectorId) || asString(params.id)
    if (connectorId === '') {
      return fail(CODES.PARAM_INVALID, action + ' 需要 connectorId', { field: 'connectorId' })
    }
    const found = await findOne(connectorId, params)
    if (found.ok === false) return found
    const item = found.item

    if (action === 'connect') return connectConnector(item, params)
    if (action === 'disconnect') return disconnectConnector(item)
    if (action === 'enable' || action === 'disable') {
      if (activeProvisioner === null) {
        return fail(
          CODES.CONNECTOR_HOT_APPLY,
          '挂载通道不可用（未注入 provisioner），无法切换连接器 "' +
            item.displayName +
            '" 的启用状态',
          { providerId: PROVIDER_ID, connectorId },
        )
      }
      const toggled = await activeProvisioner.setDisabled(
        entryIdOf(connectorId),
        action === 'disable',
      )
      if (toggled.ok === false) return toggled
      const payload: PlainObject = {
        connectorId,
        action,
        done: true,
        applied: toggled.applied === true,
      }
      if (toggled.applied === true) payload.enabled = action === 'enable'
      return ok({
        ...payload,
        message:
          toggled.applied === true
            ? action === 'disable'
              ? '已在宿主停用该连接器，并写入 patch（重启后仍然停用）。'
              : '已在宿主重新启用该连接器，并恢复挂载。'
            : '该连接器还没挂进宿主，启用/停用要等它先连上。',
      })
    }
    if (action === 'authorize') return authorizeConnector(connectorId, item)
    if (action === 'poll') {
      return pollConnectorAuth(
        connectorId,
        asString(params.authorizeSessionId),
        asString(params.sessionId),
      )
    }
    if (action === 'cancel') {
      const attemptId = asString(params.authorizeSessionId)
      if (attemptId !== '') {
        oauthSessions?.cancel(attemptId)
        standardAuthItems.delete(attemptId)
        standardAuthInFlight.delete(attemptId)
      }
      // 豆包没有取消授权的接口；本机停轮询就够，别编一个不存在的上游调用。
      return ok({
        connectorId,
        cancelled: true,
        message: '已停止本机轮询；豆包侧的授权会话会自行过期。',
      })
    }
    if (action === 'state') {
      return ok({
        connectorId,
        state: item.state,
        stateKey: item.stateKey,
        mountable: item.mountable === true,
        connected: item.connected === true,
        enabled: item.enabled,
        lastReason: item.lastReason,
      })
    }
    if (action === 'copy-config') {
      const usable = await endpointFallback(item)
      if (usable.mountable !== true) {
        return fail(
          CODES.CONNECTOR_ACTION_UNSUPPORTED,
          '连接器 "' +
            usable.displayName +
            '" 没有可用的 mcp_config：' +
            (usable.lastReason?.message ?? ''),
          { providerId: PROVIDER_ID, connectorId, state: usable.state },
        )
      }
      const built = buildPatchSnippet(usable)
      const detail = await detailOf(connectorId)
      return ok({
        connectorId,
        serverName: built.serverName,
        transport: usable.transport,
        url: usable.url,
        snippet: built.snippet,
        // 详情接口的 auth 字段比列表全（含 auth_fields），失败不影响主要交付。
        authHint: detail.ok === true ? (detail.detail.auth_type ?? null) : null,
      })
    }
    return fail(CODES.CONNECTOR_ACTION_UNSUPPORTED, '未实现的连接器动作：' + action, {
      providerId: PROVIDER_ID,
      action,
      supported: SUPPORTED_ACTIONS,
    })
  }

  return { listConnectors, getConnector, connectorAction, load, invalidate, decorate }
}
