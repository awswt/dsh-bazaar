/**
 * doubao 连接器上游的顶层纯段（从 connectors.ts 拆出的只读部分）。
 *
 * 这里只放「不依赖工厂闭包」的常量与纯函数：provider 身份、契约派生的支持集、
 * 免鉴权模式集合、上游 API 路径、上游枚举映射表、类型归一小助手与目录视图 /
 * patch 片段构造。连接、断开、刷新、缓存读写等全部依赖注入仍留在
 * `connectors.ts` 的 `createDoubaoConnectors()` 工厂里；本文件不含任何
 * `options` 闭包。所有函数与搬移前逐字一致（行为零变化）。
 */

import { CONNECTOR_ACTIONS, type ConnectorAction } from '../../provider/contract.js'
import type { PlainObject } from '../../types/common.js'
import {
  authFieldsOf,
  selectConnectorAdapter,
  type ConnectorAdapterId,
  type ConnectorAuthField,
} from './connector-adapters.js'

export const PROVIDER_ID = 'doubao'

/** doubao 少实现 remove（上游没有「删除连接」的开放接口），差异只表达成拒绝表。 */
export const UNSUPPORTED_ACTIONS = ['remove']
export const SUPPORTED_ACTIONS: ConnectorAction[] = CONNECTOR_ACTIONS.filter(
  (action) => UNSUPPORTED_ACTIONS.includes(action) === false,
)

/**
 * doubao 的免鉴权模式集合与 workbuddy 不同：上游把 `server-side`（网页会话
 * cookies）与 `oauth` 都当成「不用用户再填令牌」的直连，这里按上游事实登记。
 */
export const PASSLESS_AUTH = new Set<string>(['none', '', 'server-side', 'oauth'])

/** doubao 上游（网页版技能中心）的固定 API 路径。 */
export const PLUGIN_LIST = '/alice/office/skills/manage/store/list_plugin'
export const CONNECTOR_LIST = '/alice/office/skills/manage/connector/list_by_user'
export const CONNECTOR_DETAIL = '/alice/office/skills/manage/connector/get_detail'
export const OAUTH_AUTHORIZE_URL = '/alice/office/skills/manage/connector/oauth/authorize_url'
export const OAUTH_STATUS = '/alice/office/skills/manage/connector/oauth/status'

/** OAuth 授权完成后的固定回跳地址（上游写死）。 */
export const OAUTH_RETURN_URL = 'https://www.doubao.com/chat/skills'

/** 上游把 MCP 服务归在技能列表里，`skillType: 5` 是连接器分区。 */
export const SKILL_TYPE = 5
export const UPSTREAM_PAGE_SIZE = 50
/** 目录分页上限：超过就信任上游没有更多，防止上游改分页语义后拖死请求。 */
export const MAX_PAGES = 12

export const CACHE_FILE = 'connectors.json'
export const DEFAULT_TTL_MS = 6 * 60 * 60 * 1000

/** 上游 transport 数字 → MCP 传输方式；数字之外的字段名原样归一。 */
export const TRANSPORT_BY_TYPE: Record<number, string> = {
  1: 'streamable-http',
  2: 'sse',
  3: 'stdio',
}

/** 上游 auth_type 数字 → 鉴权模式字符串。 */
export const AUTH_TYPE_BY_CODE: Record<number, string> = {
  0: 'none',
  1: 'token',
  2: 'oauth',
  3: 'api-key',
  4: 'bearer',
  5: 'server-side',
}

export interface ConnectorReason {
  code: string
  message: string
}

export interface DoubaoConnectorStateDetail {
  connected: boolean
  connecting: boolean
  enabled: boolean
  sessionDisabled: boolean
  /** 是否已挂进宿主 loader（区别于 `connected`：空挂载时 mounted=true、connected=false）。 */
  mounted?: boolean
  reason: ConnectorReason | null
  code: string | null
}

export interface DescribeConnectorContext {
  installed?: PlainObject | null
  pluginId?: string
  pluginName?: string
  vendor?: string
}

export interface DoubaoConnectorItem {
  id: string
  name: string
  displayName: string
  vendor: string
  category: string
  summary: string
  examplesZh: string[]
  authType: string
  serverName: string
  url: string
  transport: string
  timeoutMs: number
  pluginSha256: string
  pluginSize: number
  state: string
  stateKey: string
  mountable: boolean
  providerHosted: boolean
  runtimeTypes: number[]
  connectorType: number
  connected: boolean
  /** 本机凭据已就绪或已挂载，用户无需重新走授权流程。 */
  authorized?: boolean
  /** 宿主 credentials 中已存有本连接器凭据。 */
  credentialReady?: boolean
  stateDetail: DoubaoConnectorStateDetail
  toolCount: number
  credentialRef: string | null
  external: boolean
  lastReason: ConnectorReason | null
  headers: Record<string, string>
  installed: PlainObject | null
  enabled: boolean
  authStatus: unknown
  connectStatus: unknown
  /** 是否已在豆包侧完成授权（本机仍可能没有 MCP 端点/工具）。 */
  providerSideAuthorized: boolean
  /** 该端点的 OAuth 需要在本机重新走（目前是百度网盘 MCP）。 */
  localOAuth: boolean
  /** 本机授权/挂载走哪条适配器；写进状态供面板与排障使用。 */
  adapter: ConnectorAdapterId
  adapterLabel: string
  /** 详情接口下发的凭据字段；空数组表示服务商明确说无需鉴权。 */
  authFields?: ConnectorAuthField[]
  /** 是否已经向详情接口问过 `auth_fields`。false 时按「未知」处理。 */
  authFieldsKnown?: boolean
  /** stdio 连接器的本机进程定义（来自 mcp_config.stdio_config）。 */
  command?: string
  args?: string[]
  env?: Record<string, string>
  pluginId: string
  source: 'doubao'
}

export interface FlattenedPluginConnector {
  connector: unknown
  context: {
    pluginId: string
    pluginName: string
    vendor: string
  }
}

export interface PatchSnippetInput {
  id: string
  transport: string
  url: string
  headers?: Record<string, unknown>
}

export interface PatchSnippetResult {
  serverName: string
  snippet: string
}

function asRecord(value: unknown): PlainObject | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  return value as PlainObject
}

export function asString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

/**
 * 识别豆包云端内部桥接的占位端点。
 *
 * 上游部分内置连接器（如飞书企业号 `lark_mcp_server`）为了过 schema 校验填了
 * `https://example.com/mcp` 并附带 `disable_server_check: "true"`，它们只走豆包客户端
 * 内部云端路由，不是外部可直连的本机 MCP 端点。
 */
export function isPlaceholderEndpoint(url: string, headers: Record<string, string>): boolean {
  const disableCheck = String(headers.disable_server_check ?? '')
    .trim()
    .toLowerCase()
  if (disableCheck === 'true') return true
  if (url === '') return false
  try {
    const host = new URL(url).hostname.toLowerCase()
    return (
      host === 'example.com' ||
      host.endsWith('.example.com') ||
      host === 'example.org' ||
      host.endsWith('.example.org') ||
      host === 'example.net' ||
      host.endsWith('.example.net')
    )
  } catch {
    return false
  }
}

export function transportOf(mcpConfig: unknown): string {
  const record = asRecord(mcpConfig)
  if (record === null) return ''
  const raw = record.transport_type
  if (typeof raw === 'string' && raw !== '') {
    const lowered = raw.toLowerCase()
    if (lowered === 'sse' || lowered === 'streamable-http' || lowered === 'http') return lowered
    if (lowered === 'stdio') return 'stdio'
  }
  return TRANSPORT_BY_TYPE[Number(raw)] ?? 'streamable-http'
}

export function authTypeOf(item: unknown): string {
  const record = asRecord(item)
  const code = Number(record?.auth_type)
  const mapped = Number.isFinite(code) === true ? AUTH_TYPE_BY_CODE[code] : undefined
  if (mapped !== undefined) return mapped
  const desc = asString(record?.auth_desc).toLowerCase()
  if (desc.includes('oauth')) return 'oauth'
  if (desc.includes('dcr')) return 'oauth'
  return ''
}

/**
 * 把「市场插件条目里的一个 connector」与「已装清单里的同 id 条目」合成一条契约形状的连接器。
 *
 * `installed` 只影响展示用的 `enabled`/`authStatus`，不影响 `state` 的主判定——`state` 只回答
 * 「这台机器上能不能挂起来」，而挂载的前提是有明文端点。
 */
export function describeConnector(
  connector: unknown,
  context: DescribeConnectorContext = {},
): DoubaoConnectorItem {
  const raw = asRecord(connector)
  const id = asString(raw?.connector_id) || asString(raw?.id)
  const installed = context.installed
  const mcpConfig = asRecord(raw?.mcp_config)
  const hasConfig = mcpConfig !== null
  const endpoint = hasConfig ? asString(mcpConfig.endpoint) : ''
  const rawHeaders = hasConfig ? asRecord(mcpConfig.headers) : null
  const headers = (rawHeaders !== null ? { ...rawHeaders } : {}) as Record<string, string>
  const stdioConfig = hasConfig ? asRecord(mcpConfig.stdio_config) : null
  const command = stdioConfig === null ? '' : asString(stdioConfig.command)
  const args =
    stdioConfig === null
      ? []
      : asArray(stdioConfig.params)
          .map((value) => (typeof value === 'string' ? value : ''))
          .filter((value) => value !== '')
  const rawEnv = stdioConfig === null ? null : asRecord(stdioConfig.env)
  const env = (rawEnv !== null ? { ...rawEnv } : {}) as Record<string, string>
  const authFields = authFieldsOf(raw)
  const displayName = asString(raw?.display_name) || asString(raw?.name) || id
  const summary =
    asString(raw?.display_description) || asString(raw?.description) || asString(raw?.summary)

  // 有明文 mcp_config 才能在本机挂起来：远端要有真实（非占位）endpoint，stdio 要有 command。
  // 目录列表可能只给 `transport_type=3`、把 command 留在详情里；这种条目仍要
  // 可点击，连接时由详情补 command，而不是在列表里就判死。
  const stdioDeclared = hasConfig === true && transportOf(mcpConfig) === 'stdio'
  const placeholderEndpoint =
    hasConfig === true &&
    command === '' &&
    stdioDeclared !== true &&
    isPlaceholderEndpoint(endpoint, headers)
  const mountable =
    hasConfig === true &&
    placeholderEndpoint !== true &&
    (endpoint !== '' || command !== '' || stdioDeclared === true)
  // 豆包把一部分连接器放在自己的云端/客户端运行时里（上游 runtime_types 含 2），
  // 这类条目只给元数据、不给 mcp_config；它不是「缺授权」，也不是「用户填错凭据」。
  // 单独标出来，界面才能给出准确解释，而不是把产品边界说成故障。
  const runtimeTypes = asArray(raw?.runtime_types).map((value) => Number(value))
  const connectorType = Number(raw?.type)
  // 上游 `type=2` 或占位内部桥接（example.com / disable_server_check）才是豆包云端/客户端托管；
  // `type=1` 无端点只是目录里暂未写端点的 MCP 连接器，详情接口通常还能补回来（实测 17 条属于这一类）。
  const providerHosted = placeholderEndpoint === true || (mountable !== true && connectorType === 2)
  const adapter = selectConnectorAdapter({
    id,
    displayName,
    url: endpoint,
    authType: authTypeOf(raw),
    mountable,
    providerHosted,
    transport: command === '' ? transportOf(mcpConfig) : 'stdio',
    command,
    authFields: authFields.fields,
    authFieldsKnown: authFields.known,
  })

  // stateKey 是视图层唯一的判定口径（`lib/client.js` 的 RowActions 全按它分流）。
  // 这里只给「上游事实」能定的两态；「本会话停用 / 已挂载」是运行期状态，由 decorate() 叠加。
  // 之前这里只产 `state` 不产 `stateKey`，视图层读到空串就一律落到「需授权」分支——
  // 「百度网盘授权过却仍提示填凭据」的根因不在授权，在这条字段缺失。
  const stateKey = mountable === true ? 'connectable' : 'needs-config'

  const reason: ConnectorReason | null =
    mountable === true
      ? null
      : {
          code: 'needs-config',
          message:
            providerHosted === true
              ? '豆包云端托管：只在豆包客户端内运行，不向本机下发 MCP 端点；需要本机能力可在技能市场安装对应技能。'
              : '豆包目录没有下发 MCP 端点，本机无法挂载；请在豆包客户端内使用。',
        }

  return {
    id,
    name: asString(raw?.name) || displayName,
    displayName,
    vendor: asString(context.vendor) || asString(raw?.vendor_name) || 'doubao',
    category: asString(context.pluginName) || asString(raw?.category),
    summary,
    examplesZh: asArray(raw?.examples_zh).filter(
      (value): value is string => typeof value === 'string',
    ),
    authType: authTypeOf(raw),
    serverName: hasConfig ? asString(headers.server_name) : '',
    url: endpoint,
    transport: command === '' ? transportOf(mcpConfig) : 'stdio',
    command,
    args,
    env,
    authFields: authFields.fields,
    authFieldsKnown: authFields.known,
    timeoutMs: 0,
    pluginSha256: '',
    pluginSize: 0,
    state: stateKey,
    stateKey,
    // 端点是不是本机可以自己挂的。视图层靠它区分「连接」（本机挂载）与「授权」（豆包侧授权）。
    mountable,
    // 是否由豆包云端/客户端托管运行。视图层用它把「产品边界」与「本机配置缺失」分开。
    providerHosted,
    runtimeTypes,
    connectorType,
    connected: false,
    stateDetail: {
      connected: false,
      connecting: false,
      enabled: installed === undefined || installed === null ? false : installed.enabled === true,
      sessionDisabled: false,
      reason,
      code: reason === null ? null : reason.code,
    },
    toolCount: 0,
    credentialRef: null,
    external: false,
    lastReason: reason,
    // 以下为本 provider 自用字段，视图层不消费；`copy-config` 靠它们拼出可粘贴的片段。
    headers,
    installed: installed === undefined || installed === null ? null : installed,
    enabled: installed === undefined || installed === null ? false : installed.enabled === true,
    authStatus:
      installed === undefined || installed === null ? null : (installed.auth_status ?? null),
    connectStatus:
      installed === undefined || installed === null ? null : (installed.connect_status ?? null),
    providerSideAuthorized:
      installed !== undefined && installed !== null && Number(installed.auth_status) === 2,
    localOAuth: adapter.id === 'baidu-netdisk' || adapter.id === 'standard-oauth',
    adapter: adapter.id,
    adapterLabel: adapter.label,
    pluginId: asString(context.pluginId),
    source: 'doubao',
  }
}

export function flattenPlugins(plugins: unknown): FlattenedPluginConnector[] {
  const rows: FlattenedPluginConnector[] = []
  for (const entry of asArray(plugins)) {
    const plugin = asRecord(entry)
    const pluginId = asString(plugin?.plugin_id) || asString(plugin?.id)
    const pluginName = asString(plugin?.display_name) || asString(plugin?.name)
    for (const connector of asArray(plugin?.connectors)) {
      rows.push({
        connector,
        context: { pluginId, pluginName, vendor: asString(plugin?.vendor_name) },
      })
    }
  }
  return rows
}

export function indexInstalled(items: unknown): Map<string, PlainObject> {
  const map = new Map<string, PlainObject>()
  for (const entry of asArray(items)) {
    const item = asRecord(entry)
    if (item === null) continue
    const id = asString(item.connector_id) || asString(item.id)
    if (id !== '') map.set(id, item)
  }
  return map
}

/**
 * 拼一段可直接粘进 `cordis.patch.yml` 的 mcp server 配置。
 * `serverName` 用 `dz_` 前缀（豆包），避免与 `bz_`（bazaar/workbuddy）撞名。
 */
export function buildPatchSnippet(item: PatchSnippetInput): PatchSnippetResult {
  const slug = String(item.id)
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase()
  const serverName = 'dz_' + (slug === '' ? 'connector' : slug)
  const lines = [
    'plugins:',
    '  "@deepseek-ai/dsh-mcp-client":',
    '    servers:',
    '      ' + serverName + ':',
    '        transport: ' + (item.transport === '' ? 'streamable-http' : item.transport),
    '        url: ' + item.url,
  ]
  const headers = item.headers ?? {}
  const headerKeys = Object.keys(headers)
  if (headerKeys.length > 0) {
    lines.push('        headers:')
    for (const key of headerKeys) {
      const value = headers[key]
      if (typeof value !== 'string') continue
      lines.push('          ' + key + ': ' + JSON.stringify(value))
    }
  }
  return { serverName, snippet: lines.join('\n') + '\n' }
}
