/**
 * 豆包连接器适配层。
 *
 * 每个连接器最终落到一个明确的本机处理方式，而不是在 `connectConnector` 里
 * 按 authType 猜。新增连接器类型时只加适配器 / 映射在这里登记，不改挂载与凭据链路。
 *
 * 适配器负责回答三件事：
 * 1. 这条连接器在本机怎么拿凭据（OAuth / loopback / 手填 / 无需鉴权）；
 * 2. 凭据写到哪个 header / env / query（不同服务商的字段名并不统一）；
 * 3. 凭据写完后按 remote HTTP 还是本地 stdio 挂载。
 *
 * 已实测的特殊服务商：
 * - 腾讯文档：`Authorization: Bearer <token>`（不是自定义 header）；
 * - 猎聘：`Authorization: <token>`（不带 Bearer）；
 * - 金山文档 / 博众：字段名本身就是 header；
 * - Linkfox：`Authorization: Token <key>`；
 * - 火山专业数据集：`X-Agent-Plan-Key` / 旧版 `X-Hqd-Api-Key`；
 * - 新浪财经：`X-Auth-Token`。
 */

import type { PlainObject } from '../../types/common.js'
import { isBaiduNetdiskEndpoint } from './baidu-oauth.js'

export type ConnectorAdapterId =
  | 'baidu-netdisk'
  | 'standard-oauth'
  | 'static-token'
  | 'api-key'
  | 'stdio-env'
  | 'none'
  | 'provider-side'
  | 'cloud-only'

export interface ConnectorAuthField {
  key: string
  label: string
  required: boolean
  type: string
  placeholder: string
  help: string
}

export interface ConnectorAdapterShape {
  id: string
  displayName: string
  url: string
  authType: string
  mountable: boolean
  providerHosted: boolean
  transport?: string
  command?: string
  authFields?: readonly ConnectorAuthField[]
  authFieldsKnown?: boolean
}

export interface ConnectorAdapterDescriptor {
  id: ConnectorAdapterId
  label: string
  /** 本机是否能真正挂上 MCP server 并验收工具。 */
  local: boolean
  /** 是否有浏览器授权步骤。 */
  interactive: boolean
}

const DESCRIPTORS: Record<ConnectorAdapterId, ConnectorAdapterDescriptor> = {
  'baidu-netdisk': {
    id: 'baidu-netdisk',
    label: '百度网盘本机 OAuth',
    local: true,
    interactive: true,
  },
  'standard-oauth': {
    id: 'standard-oauth',
    label: '标准 MCP OAuth',
    local: true,
    interactive: true,
  },
  'static-token': { id: 'static-token', label: '访问令牌', local: true, interactive: false },
  'api-key': { id: 'api-key', label: 'API Key', local: true, interactive: false },
  'stdio-env': { id: 'stdio-env', label: '本机 stdio 进程', local: true, interactive: false },
  none: { id: 'none', label: '无需鉴权', local: true, interactive: false },
  'provider-side': {
    id: 'provider-side',
    label: '豆包云端授权',
    local: false,
    interactive: true,
  },
  'cloud-only': { id: 'cloud-only', label: '豆包云端托管', local: false, interactive: false },
}

/** 凭据落到请求的哪个位置。value 由上层用 `${credential:REF}` 模板填充。 */
export interface ConnectorAuthMapping {
  field: string
  header?: string
  prefix?: string
  env?: string
  /**
   * HTTP 查询参数名。部分 SSE 端点只认 `?access_token=...`，不认
   * `Authorization` 头（百度网盘就是这类）；此时凭据必须拼进 URL。
   */
  query?: string
}

export interface ConnectorAuthPlan {
  adapter: ConnectorAdapterDescriptor
  kind: 'none' | 'oauth' | 'baidu' | 'fields'
  fields: ConnectorAuthField[]
  mappings: ConnectorAuthMapping[]
}

function asRecord(value: unknown): PlainObject | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  return value as PlainObject
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/**
 * 解析 `auth_fields`。
 *
 * 上游只在详情接口稳定下发这些字段；市场目录转成缓存后可能没有。`known` 与
 * 「空数组」必须分开：空数组表示服务商明确说「无需鉴权」，缺失表示「还没问到」。
 */
export function authFieldsOf(raw: unknown): {
  fields: ConnectorAuthField[]
  known: boolean
} {
  const record = asRecord(raw)
  const list = Array.isArray(record?.auth_fields) ? record.auth_fields : []
  const known = record !== null && Object.prototype.hasOwnProperty.call(record, 'auth_fields')
  const fields = list
    .map((entry) => {
      const row = asRecord(entry)
      const key = asString(row?.key)
      if (key === '') return null
      return {
        key,
        label: asString(row?.label) || key,
        required: row?.required === true,
        type: asString(row?.type) || 'secret',
        placeholder: asString(row?.placeholder),
        help: asString(row?.help),
      }
    })
    .filter((entry): entry is ConnectorAuthField => entry !== null)
  return { fields, known }
}

interface HostOverride {
  host: string
  pathPrefix?: string
  header: string
  prefix: string
}

/**
 * 服务商鉴权覆盖表。只登记「实测过且与通用推断不同」的端点；通用推断见
 * `mappingFor`，新增一个特殊服务商时在这里加一行，而不是改连接主流程。
 */
const HOST_OVERRIDES: HostOverride[] = [
  { host: 'docs.qq.com', pathPrefix: '/openapi/mcp', header: 'Authorization', prefix: 'Bearer ' },
  { host: 'open-agent.liepin.com', pathPrefix: '/mcp/user', header: 'Authorization', prefix: '' },
  { host: 'mcp-center.wps.cn', pathPrefix: '/skill_hub/mcp', header: 'kdocsToken', prefix: '' },
  {
    host: 'mcp-server.get88.cn',
    pathPrefix: '/finance/sse',
    header: 'bozhong_api_key',
    prefix: '',
  },
  {
    host: 'mcp-tool-gateway.linkfox.com',
    pathPrefix: '/mcp/',
    header: 'Authorization',
    prefix: 'Token ',
  },
  {
    host: 'datapro.hqd.cn-beijing.volces.com',
    pathPrefix: '/mcp',
    header: 'X-Agent-Plan-Key',
    prefix: '',
  },
  { host: 'mcp.finance.sina.com.cn', pathPrefix: '/mcp-http', header: 'X-Auth-Token', prefix: '' },
  { host: 'api.gitee.com', pathPrefix: '/mcp', header: 'Authorization', prefix: 'Bearer ' },
]

function overrideFor(url: string): HostOverride | null {
  if (url === '') return null
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  const match = HOST_OVERRIDES.find(
    (entry) =>
      entry.host === parsed.hostname &&
      (entry.pathPrefix === undefined || parsed.pathname.startsWith(entry.pathPrefix)),
  )
  return match ?? null
}

/** 字段名看起来像 header 名（而非一个给人看的标签）时，默认按同名 header 发送。 */
function looksLikeHeaderName(key: string): boolean {
  return /^[A-Za-z][A-Za-z0-9_-]{1,63}$/.test(key)
}

/**
 * 一条字段的落点。stdio 永远走 env；HTTP 先查服务商覆盖表，再按字段名推断。
 */
export function mappingFor(
  item: ConnectorAdapterShape,
  field: ConnectorAuthField,
  index: number,
): ConnectorAuthMapping {
  if (item.transport === 'stdio' || (item.command !== undefined && item.command !== '')) {
    return { field: field.key, env: field.key }
  }
  const override = overrideFor(item.url)
  if (override !== null) {
    const header = index === 0 ? override.header : field.key
    return { field: field.key, header, prefix: index === 0 ? override.prefix : '' }
  }
  const key = field.key.trim()
  const lowered = key.toLowerCase()
  // `token` / `access_token` 是通用槽名，不是服务商约定的 header；MCP 端点绝大多数
  // 读 `Authorization: Bearer`。把它当同名 header 会稳定挂错。
  if (lowered === 'token' || lowered === 'access_token' || lowered === 'accesstoken') {
    return { field: field.key, header: 'Authorization', prefix: 'Bearer ' }
  }
  if (lowered === 'authorization') {
    return { field: field.key, header: 'Authorization', prefix: '' }
  }
  // 常见服务商把字段名直接约定为自定义 header（`x_api_key`、`kdocsToken`）。
  if (key !== '' && looksLikeHeaderName(key) && /token|key/i.test(key)) {
    return { field: field.key, header: key, prefix: '' }
  }
  return { field: field.key, header: 'Authorization', prefix: 'Bearer ' }
}

/**
 * 选择适配器。
 *
 * 先判端点能力，再判鉴权方式：百度网盘虽然 authType 也是 oauth，但它需要
 * 官方公开应用的本机 loopback，不能用标准 MCP OAuth 的 DCR 路径。
 */
export function selectConnectorAdapter(item: ConnectorAdapterShape): ConnectorAdapterDescriptor {
  if (item.mountable !== true) {
    return DESCRIPTORS[item.providerHosted === true ? 'cloud-only' : 'provider-side']
  }
  if (item.transport === 'stdio' || (item.command !== undefined && item.command !== '')) {
    return DESCRIPTORS['stdio-env']
  }
  if (isBaiduNetdiskEndpoint(item.url)) return DESCRIPTORS['baidu-netdisk']
  const authType = item.authType
  if (authType === 'oauth' || authType === 'server-side') {
    // server-side 的令牌在豆包云端，标准 OAuth 只在端点公开元数据时才会成功；
    // 失败由上层退回 provider-side。
    return DESCRIPTORS['standard-oauth']
  }
  if (authType === 'bearer') {
    // bearer 与 token 一样必须有本机令牌；不能因为详情还没给字段就落成 none。
    return DESCRIPTORS['static-token']
  }
  if (authType === 'token') {
    if (item.authFieldsKnown === true && (item.authFields ?? []).length === 0) {
      return DESCRIPTORS.none
    }
    return DESCRIPTORS['static-token']
  }
  if (authType === 'api-key') {
    if (item.authFieldsKnown === true && (item.authFields ?? []).length === 0) {
      return DESCRIPTORS.none
    }
    return DESCRIPTORS['api-key']
  }
  return DESCRIPTORS.none
}

/**
 * 一条连接器的完整本机鉴权计划。
 *
 * 当详情还没拿到、authType 又明确要求凭据时，返回一个合成的「访问令牌」字段，
 * 保持旧行为：宁可让用户填一次，也不把需要鉴权的端点当公开端点空挂。
 */
export function connectorAuthPlan(item: ConnectorAdapterShape): ConnectorAuthPlan {
  const adapter = selectConnectorAdapter(item)
  const kind: ConnectorAuthPlan['kind'] =
    adapter.id === 'standard-oauth'
      ? 'oauth'
      : adapter.id === 'baidu-netdisk'
        ? 'baidu'
        : adapter.id === 'static-token' || adapter.id === 'api-key' || adapter.id === 'stdio-env'
          ? 'fields'
          : 'none'
  if (kind !== 'fields') {
    if (adapter.id === 'baidu-netdisk') {
      // 百度网盘 SSE 只读 `?access_token=`；Authorization 头会握手成功但 tools/list
      // 返回空数组（2026-12 实测）。这条映射是「本机 OAuth」与普通 MCP OAuth 的
      // 关键差异，放在适配层而不是连接主流程里。
      return {
        adapter,
        kind,
        fields: [],
        mappings: [{ field: 'token', query: 'access_token' }],
      }
    }
    return { adapter, kind, fields: [], mappings: [] }
  }
  let fields = [...(item.authFields ?? [])]
  if (fields.length === 0) {
    const needsCredential =
      item.authType === 'token' || item.authType === 'api-key' || item.authType === 'bearer'
    if (needsCredential === false) return { adapter, kind: 'none', fields: [], mappings: [] }
    fields = [
      {
        key: 'token',
        label: adapter.id === 'api-key' ? 'API Key' : '访问令牌',
        required: true,
        type: 'secret',
        placeholder: '',
        help: '详情接口尚未返回字段定义，按访问令牌填写；令牌只保存在本机凭据库。',
      },
    ]
  }
  return {
    adapter,
    kind,
    fields,
    mappings: fields.map((field, index) => mappingFor(item, field, index)),
  }
}

/** 多字段连接器每个字段一个 credential ref；单字段沿用原来的 ref，兼容已写入的凭据。 */
export function credentialRefForField(
  baseRef: string,
  field: ConnectorAuthField,
  multi: boolean,
): string {
  if (multi !== true) return baseRef
  const suffix = field.key
    .replace(/[^A-Za-z0-9_]/g, '_')
    .replace(/_+/g, '_')
    .toUpperCase()
  return baseRef + '_' + (suffix === '' ? 'FIELD' : suffix)
}
