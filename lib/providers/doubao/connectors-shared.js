/**
 * doubao 连接器上游的顶层纯段（从 connectors.js 拆出的只读部分）。
 *
 * 这里只放「不依赖工厂闭包」的常量与纯函数：provider 身份、契约派生的支持集、
 * 免鉴权模式集合、上游 API 路径、上游枚举映射表、类型归一小助手与目录视图 /
 * patch 片段构造。连接、断开、刷新、缓存读写等全部依赖注入仍留在
 * `connectors.js` 的 `createDoubaoConnectors()` 工厂里；本文件不含任何
 * `options` 闭包。所有函数与搬移前逐字一致（行为零变化）。
 */

import { CONNECTOR_ACTIONS } from '../../provider/contract.js'

export const PROVIDER_ID = 'doubao'

/** doubao 少实现 remove（上游没有「删除连接」的开放接口），差异只表达成拒绝表。 */
export const UNSUPPORTED_ACTIONS = ['remove']
export const SUPPORTED_ACTIONS = CONNECTOR_ACTIONS.filter(
  (action) => UNSUPPORTED_ACTIONS.includes(action) === false,
)

/**
 * doubao 的免鉴权模式集合与 workbuddy 不同：上游把 `server-side`（网页会话
 * cookies）与 `oauth` 都当成「不用用户再填令牌」的直连，这里按上游事实登记。
 */
export const PASSLESS_AUTH = new Set(['none', '', 'server-side', 'oauth'])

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
export const TRANSPORT_BY_TYPE = { 1: 'streamable-http', 2: 'sse' }

/** 上游 auth_type 数字 → 鉴权模式字符串。 */
export const AUTH_TYPE_BY_CODE = {
  0: 'none',
  1: 'token',
  2: 'oauth',
  3: 'api-key',
  4: 'bearer',
  5: 'server-side',
}

export function asString(value) {
  return typeof value === 'string' ? value : ''
}

export function asArray(value) {
  return Array.isArray(value) ? value : []
}

export function transportOf(mcpConfig) {
  if (mcpConfig === undefined || mcpConfig === null) return ''
  const raw = mcpConfig.transport_type
  if (typeof raw === 'string' && raw !== '') {
    const lowered = raw.toLowerCase()
    if (lowered === 'sse' || lowered === 'streamable-http' || lowered === 'http') return lowered
  }
  return TRANSPORT_BY_TYPE[Number(raw)] ?? 'streamable-http'
}

export function authTypeOf(item) {
  const code = Number(item?.auth_type)
  if (Number.isFinite(code) === true && AUTH_TYPE_BY_CODE[code] !== undefined) {
    return AUTH_TYPE_BY_CODE[code]
  }
  const desc = asString(item?.auth_desc).toLowerCase()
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
export function describeConnector(connector, context = {}) {
  const id = asString(connector?.connector_id) || asString(connector?.id)
  const installed = context.installed
  const mcpConfig = connector?.mcp_config
  const hasConfig = mcpConfig !== undefined && mcpConfig !== null && typeof mcpConfig === 'object'
  const endpoint = hasConfig ? asString(mcpConfig.endpoint) : ''
  const headers =
    hasConfig && mcpConfig.headers !== null && typeof mcpConfig.headers === 'object'
      ? { ...mcpConfig.headers }
      : {}
  const displayName = asString(connector?.display_name) || asString(connector?.name) || id
  const summary =
    asString(connector?.display_description) ||
    asString(connector?.description) ||
    asString(connector?.summary)

  // 有明文 mcp_config 才能在本机挂起来，没有就只能是 needs-config。
  const mountable = hasConfig === true && endpoint !== ''
  // 豆包把一部分连接器放在自己的云端/客户端运行时里（上游 runtime_types 含 2），
  // 这类条目只给元数据、不给 mcp_config；它不是「缺授权」，也不是「用户填错凭据」。
  // 单独标出来，界面才能给出准确解释，而不是把产品边界说成故障。
  const runtimeTypes = asArray(connector?.runtime_types).map((value) => Number(value))
  const connectorType = Number(connector?.type)
  // 上游 `type=2` 才是豆包云端/客户端托管（CLI、云技能）；`type=1` 只是目录里暂未写
  // 端点的 MCP 连接器，详情接口通常还能补回来（实测 17 条属于这一类）。
  const providerHosted = mountable !== true && connectorType === 2

  // stateKey 是视图层唯一的判定口径（`lib/client.js` 的 RowActions 全按它分流）。
  // 这里只给「上游事实」能定的两态；「本会话停用 / 已挂载」是运行期状态，由 decorate() 叠加。
  // 之前这里只产 `state` 不产 `stateKey`，视图层读到空串就一律落到「需授权」分支——
  // 「百度网盘授权过却仍提示填凭据」的根因不在授权，在这条字段缺失。
  const stateKey = mountable === true ? 'connectable' : 'needs-config'

  const reason =
    mountable === true
      ? null
      : {
          code: 'needs-config',
          message:
            providerHosted === true
              ? '该连接器的 mcp_config 没有下发到本机：它由豆包云端/客户端托管运行（上游 runtime_types 含 2），只给插件元数据、不向外部 MCP 客户端下发 endpoint。它只能在豆包客户端内使用；这不是授权失败。需要本机能力时，可在豆包技能市场安装对应技能。'
              : '该连接器的 mcp_config 没有下发到本机（豆包只给了插件元数据），拿不到端点就没法挂载。请在豆包客户端内使用。',
        }

  return {
    id,
    name: asString(connector?.name) || displayName,
    displayName,
    vendor: asString(context.vendor) || asString(connector?.vendor_name) || 'doubao',
    category: asString(context.pluginName) || asString(connector?.category),
    summary,
    examplesZh: asArray(connector?.examples_zh).filter((value) => typeof value === 'string'),
    authType: authTypeOf(connector),
    serverName: hasConfig ? asString(headers.server_name) : '',
    url: endpoint,
    transport: transportOf(mcpConfig),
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
    pluginId: asString(context.pluginId),
    source: 'doubao',
  }
}

export function flattenPlugins(plugins) {
  const rows = []
  for (const plugin of asArray(plugins)) {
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

export function indexInstalled(items) {
  const map = new Map()
  for (const item of asArray(items)) {
    const id = asString(item?.connector_id) || asString(item?.id)
    if (id !== '') map.set(id, item)
  }
  return map
}

/**
 * 拼一段可直接粘进 `cordis.patch.yml` 的 mcp server 配置。
 * `serverName` 用 `dz_` 前缀（豆包），避免与 `bz_`（bazaar/workbuddy）撞名。
 */
export function buildPatchSnippet(item) {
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
  const headerKeys = Object.keys(item.headers ?? {})
  if (headerKeys.length > 0) {
    lines.push('        headers:')
    for (const key of headerKeys) {
      const value = item.headers[key]
      if (typeof value !== 'string') continue
      lines.push('          ' + key + ': ' + JSON.stringify(value))
    }
  }
  return { serverName, snippet: lines.join('\n') + '\n' }
}
