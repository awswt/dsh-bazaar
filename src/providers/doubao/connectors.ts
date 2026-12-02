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
 * 3. **授权走豆包自己的 OAuth，但凭据不回本机。** `connector/oauth/authorize_url` 会给出真实
 *    授权链接，可 `redirect_uri` 指向 `api.doubao-dev.com/.../callback/personal/...`——授权码由
 *    豆包侧收走，token 永远不落到本机。所以 `authorize`/`poll`/`cancel` 的语义是「帮用户在豆包
 *    侧完成授权」，成功时一律 `applied:false`（本机没挂载任何东西）。假装 `applied:true` 会让
 *    用户以为会话里多出了工具，实际什么也没有。
 *
 * 4. **`copy-config` 才是能落到本机的那条路。** 挂载 MCP server 要写 `cordis.patch.yml` 并让
 *    loader 热挂，那是编排层 `src/core/connector-provision.ts` 的职责，provider 按依赖方向不能碰。
 *    所以只有自带明文 `mcp_config.headers` 的连接器（实测 327 条里 27 条）能给出一段可直接粘贴
 *    的配置；其余 `connect`/`disconnect`/`enable`/`disable` 仍显式报
 *    `CONNECTOR_ACTION_UNSUPPORTED`，而不是假装连上。
 */

import fsp from 'node:fs/promises'
import path from 'node:path'

import { connectorCredentialRef, tokenProblem } from '../../core/connector-credentials.js'
import { entryIdFor } from '../../core/connector-provision.js'
import type {
  BuildEntryParams,
  ConnectResult,
  DisconnectResult,
  ProvisionedMcpSpec,
  SetDisabledResult,
} from '../../core/connector-provision.js'
import { removeFileQuietly } from '../../core/util.js'
import { CODES, fail, ok } from '../../provider/errors.js'
import type { FailEnvelope, LoggerLike, OkEnvelope, PlainObject } from '../../types/common.js'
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
  PASSLESS_AUTH,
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
} from './connectors-shared.js'
import type { DoubaoConnectorItem, FlattenedPluginConnector } from './connectors-shared.js'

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
  status?: (
    ids: readonly string[],
  ) => Promise<DoubaoProvisionerStatusResult> | DoubaoProvisionerStatusResult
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

export type SessionEnabledForFn = (sessionId: string, connectorId: string) => boolean

export interface DoubaoConnectorsOptions {
  http?: DoubaoConnectorsHttp
  paths?: { cache?: string }
  logger?: LoggerLike
  ttlMs?: number
  provisioner?: DoubaoConnectorProvisioner | null
  credentials?: DoubaoCredentialsChannel | null
  sessionEnabledFor?: SessionEnabledForFn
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
  const { http, paths, logger, ttlMs, provisioner, credentials, sessionEnabledFor } = options
  if (http === undefined || typeof http.post !== 'function') {
    throw new Error('createDoubaoConnectors 需要 http（createDoubaoHttp 的返回值）')
  }
  const client: DoubaoConnectorsHttp = http
  const activeProvisioner = provisioner !== undefined && provisioner !== null ? provisioner : null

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
      await fsp.writeFile(file, JSON.stringify({ savedAt: Date.now(), items }, null, 0), {
        encoding: 'utf8',
        mode: 0o600,
      })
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
    return (items as DoubaoConnectorItem[]).filter((item) => item.providerHosted !== true)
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
    if (refresh !== true && memory !== null && isFresh(memoryAt) === true) {
      return { ok: true, items: usableConnectors(memory), savedAt: memoryAt, source: 'memory' }
    }
    if (refresh !== true && diskChecked === false) {
      diskChecked = true
      const disk = await readDisk()
      if (disk !== null && isFresh(disk.savedAt) === true) {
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
    if (activeProvisioner !== null && typeof activeProvisioner.status === 'function') {
      const ids = items.map((item) => entryIdOf(item.id))
      const outcome = await activeProvisioner.status(ids)
      if (outcome?.ok === true && Array.isArray(outcome.mounted)) {
        for (const id of outcome.mounted) mounted.add(id)
      }
    }
    return items.map((item) => {
      if (item.mountable !== true) return item
      const sessionDisabled =
        sessionId !== '' && typeof sessionEnabledFor === 'function'
          ? sessionEnabledFor(sessionId, item.id) === false
          : false
      const isMounted = activeProvisioner !== null && mounted.has(entryIdOf(item.id))
      if (isMounted !== true && sessionDisabled !== true) return item
      // 停用优先于已连接：一个被本会话停用的连接，用户看到的应该是「已停用」而不是「已连接」。
      const stateKey = sessionDisabled === true ? 'session-disabled' : 'connected'
      return {
        ...item,
        state: stateKey,
        stateKey,
        connected: isMounted === true,
        stateDetail: {
          ...item.stateDetail,
          connected: isMounted === true,
          sessionDisabled,
          enabled: isMounted === true,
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
    if (item === null || typeof item !== 'object' || item.mountable === true) return item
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
    if (upgraded.mountable !== true) return item
    return {
      ...item,
      mountable: true,
      providerHosted: false,
      state: 'connectable',
      stateKey: 'connectable',
      authType: upgraded.authType === '' ? item.authType : upgraded.authType,
      serverName: upgraded.serverName,
      url: upgraded.url,
      transport: upgraded.transport,
      headers: upgraded.headers,
      stateDetail: {
        ...item.stateDetail,
        reason: null,
        code: null,
      },
      lastReason: null,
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
   * 一律 `applied:false`——豆包的 `redirect_uri` 指向 `api.doubao-dev.com`，授权码由豆包侧收走，
   * token 不落到本机，本机因此挂不出 MCP server。这里如实说「在豆包侧可用」，不说「已连接」。
   */
  async function authorizeConnector(
    connectorId: string,
    item: DoubaoConnectorItem,
  ): Promise<OkEnvelope<PlainObject> | FailEnvelope> {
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
  ): Promise<OkEnvelope<PlainObject> | FailEnvelope> {
    if (attemptId === '') {
      // 链接型：豆包侧没有会话可查，用户点「我已完成」就是唯一信号。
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
   * 把一个连接器真正挂进宿主 MCP。
   *
   * 这里和 `authorize` 的分工：`authorize` 走豆包侧 OAuth，令牌落在豆包，本机永远拿不到；
   * `connect` 只用上游下发的 `mcp_config.endpoint` 直接挂——实测这些端点绝大多数是公开的
   * （华夏基金 28 个工具、易方达 18 个工具零凭据就连上了），所以 oauth 类也照样零凭据挂。
   * 只有 authType 明确要令牌（token/api-key/bearer）时才让用户填，填完写进本机凭据通道，
   * 再以 `${credential:ref}` 模板注入 header——令牌不进 patch 文件。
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
    const authMode = usable.authType === '' ? 'none' : usable.authType
    const needsToken = PASSLESS_AUTH.has(authMode) === false
    const credentialRef =
      needsToken === true ? connectorCredentialRef(PROVIDER_ID, connectorId) : null
    const provided = typeof params.token === 'string' ? params.token.trim() : ''

    if (needsToken === true && credentialRef !== null && provided === '') {
      const described =
        credentials === undefined || credentials === null
          ? { configured: false }
          : await credentials.describe(credentialRef)
      if (described?.configured !== true) {
        // 结构化返回而不是抛错：面板靠 needsToken 这个分支弹表单（`lib/client.js:4924`）。
        return ok({
          action: 'connect',
          connectorId,
          done: false,
          needsToken: true,
          credentialRef,
          credentialLabel: '访问令牌',
          credentialHelp:
            '该连接器的 MCP 端点要求访问令牌。令牌只存在本机凭据库，不写进 profile 配置。',
          message: '该连接器需要访问令牌，请填写后重试',
        })
      }
    }
    if (needsToken === true && credentialRef !== null && provided !== '') {
      // tokenProblem 合格时返 null（不是空串）：拿 null 去和 '' 比会把合法令牌判成错误。
      const problem = tokenProblem(provided)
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
      const written = await credentials.write(credentialRef, provided)
      if (written?.ok === false) return written
    }

    const serverName = activeProvisioner.serverNameFor(PROVIDER_ID, connectorId, usable.serverName)
    const spec = activeProvisioner.buildEntry({
      serverName,
      target: { url: usable.url, transport: usable.transport, headers: usable.headers },
      credentialRef,
      authMode,
    })
    const entryId = entryIdOf(connectorId)
    const mounted = await activeProvisioner.connect({ id: entryId, spec })
    if (mounted.ok === false) return mounted
    return ok({
      action: 'connect',
      connectorId,
      done: true,
      applied: mounted.applied === true,
      persisted: mounted.persisted === true,
      created: mounted.created === true,
      serverName,
      entryId,
      message:
        mounted.applied === true
          ? '已连接，连接器已挂进本会话。'
          : '已连接：配置已写入 profile，重启 DSH 后生效。',
    })
  }

  /**
   * 把连接器从宿主 MCP 摘掉。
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
    return ok({
      action: 'disconnect',
      connectorId: item.id,
      done: true,
      applied: true,
      persisted: true,
      removed: removed.removed === true,
      serverName,
      message: '已断开，连接器已从宿主 MCP 摘除。',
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
        '豆包连接器的 "' +
          action +
          '" 会改写宿主连接器配置，provider 侧不做；请用 action=authorize 在豆包侧完成授权，或用 action=copy-config 取一段可直接粘贴的 cordis patch 配置。',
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
      return ok({
        connectorId,
        action,
        done: true,
        applied: toggled.applied === true,
        message:
          toggled.applied === true
            ? action === 'disable'
              ? '已停用该连接器，本会话不再调用它。'
              : '已启用该连接器。'
            : '该连接器还没挂进宿主，启用/停用要等它先连上。',
      })
    }
    if (action === 'authorize') return authorizeConnector(connectorId, item)
    if (action === 'poll') {
      return pollConnectorAuth(connectorId, asString(params.authorizeSessionId))
    }
    if (action === 'cancel') {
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
