/**
 * 连接器一行「状态标签 + 动作按钮」的唯一判定。
 *
 * 与 provider 侧的 `defaultView()`（`stateKey` 唯一权威）对齐，
 * 设置页与会话面板两个渲染器只负责布局，不再各自手写状态分流。
 */
import { reasonText, textOf } from '../core/format.ts'
import type { ClientRecord } from '../core/http.ts'

export type ConnectorTagKind = 'muted' | 'info' | 'warn' | 'ok' | 'loading'

export interface ConnectorTag {
  kind: ConnectorTagKind
  text: string
  title: string
}

export type ConnectorActionKey = 'connect' | 'authorize' | 'toggle' | 'disconnect' | 'remove'
export type ConnectorActionKind = 'primary' | 'ghost' | 'danger'
export type ConnectorActionData =
  | 'connect-connector'
  | 'authorize-connector'
  | 'toggle-connector'
  | 'disconnect-connector'
  | 'revoke'

export interface ConnectorAction {
  key: ConnectorActionKey
  kind: ConnectorActionKind
  label: string
  busyLabel: string
  data: ConnectorActionData
  disabled: boolean
}

export interface ConnectorActionPlan {
  tag: ConnectorTag
  actions: ConnectorAction[]
  reason: string | null
}

export interface ConnectorPlanContext {
  scope?: 'settings' | 'session' | string
  sessionDisabled?: boolean
  inactive?: boolean
  busy?: boolean
}

export interface ConnectorItemLike {
  raw?: unknown
  state?: unknown
  stateKey?: unknown
  stateDetail?: unknown
  connected?: unknown
  authorized?: unknown
  credentialReady?: unknown
  authorizing?: unknown
  mountable?: unknown
  providerHosted?: unknown
  catalogOnly?: unknown
  authStatus?: unknown
  providerSideAuthorized?: unknown
  localOAuth?: unknown
  category?: unknown
  kind?: unknown
}

function asRecord(value: unknown): ClientRecord {
  return value !== null && value !== undefined && typeof value === 'object'
    ? (value as ClientRecord)
    : {}
}

export function connectorActionPlan(
  item: ConnectorItemLike | null | undefined,
  context?: ConnectorPlanContext | null,
): ConnectorActionPlan {
  const source = asRecord(item)
  const raw = source.raw === undefined || source.raw === null ? source : asRecord(source.raw)
  const state = asRecord(raw.state)
  const ctx = context === undefined || context === null ? {} : context
  const stateKey = textOf(source.stateKey) !== '' ? textOf(source.stateKey) : textOf(raw.stateKey)
  const connected =
    source.connected === true ||
    raw.connected === true ||
    state.connected === true ||
    stateKey === 'connected' ||
    stateKey === 'external'
  const authorized =
    source.authorized === true ||
    raw.authorized === true ||
    source.credentialReady === true ||
    raw.credentialReady === true
  // provider 的 `defaultView()` 同时给两种形状：`stateKey` 为 `authorizing`（新形状）
  // 与 `state.authorizing`（老形状），而 `state.connecting` 是更早的第三种写法。
  const connecting =
    source.authorizing === true ||
    state.authorizing === true ||
    state.connecting === true ||
    stateKey === 'authorizing'
  const unmountable = raw.mountable === false
  // 豆包云端/客户端托管的连接器：上游只给元数据、不向外部 MCP 客户端下发 endpoint。
  const providerHosted = raw.providerHosted === true || source.providerHosted === true
  // 豆包侧授权成功但本机没有 MCP 工具（令牌不落到本机）：界面必须显示
  // 「已授权（豆包侧）」，不能因为 `connected=false` 又退回「可连接/连接」。
  const providerSideAuthorized =
    raw.providerSideAuthorized === true ||
    source.providerSideAuthorized === true ||
    Number(raw.authStatus ?? source.authStatus) === 2
  // 百度网盘这类端点必须在本机重新走 OAuth 才能拿到 token；豆包侧
  // `auth_status=2` 不能直接当作「本机可用」，否则用户会看到一个永远不会
  // 出现工具的「已授权（豆包侧）」。
  const localOAuth = raw.localOAuth === true || source.localOAuth === true
  // 目录只读只认老形状（没有 stateKey 的 provider）；新形状走自己的 stateKey。
  const catalogOnly =
    stateKey === '' &&
    (source.catalogOnly === true || raw.catalogOnly === true || raw.category === 'catalog') &&
    connected !== true
  const sessionDisabled = ctx.sessionDisabled === true || stateKey === 'session-disabled'
  const inactive = ctx.inactive === true
  const busy = ctx.busy === true
  let reason = ''
  if (raw.stateDetail !== undefined && raw.stateDetail !== null) {
    reason = reasonText(asRecord(raw.stateDetail).reason)
  }
  if (reason === '' && state.reason !== undefined && state.reason !== null) {
    reason = reasonText(state.reason)
  }

  let tag: ConnectorTag
  const actions: ConnectorAction[] = []
  function push(
    key: ConnectorActionKey,
    kind: ConnectorActionKind,
    label: string,
    busyLabel: string,
    data: ConnectorActionData,
  ): void {
    actions.push({
      key,
      kind,
      label,
      busyLabel,
      data,
      disabled: inactive || busy,
    })
  }

  if (catalogOnly === true) {
    tag = { kind: 'muted', text: '目录条目', title: '' }
  } else if (stateKey === 'external') {
    tag = { kind: 'info', text: '已连接（外部管理）', title: reason }
  } else if (stateKey === 'unsupported') {
    tag = { kind: 'muted', text: raw.kind === 'cli' ? 'CLI 套件' : '非 MCP', title: reason }
  } else if (connected === true || authorized === true || stateKey === 'session-disabled') {
    const isSessionOff = sessionDisabled === true || (authorized === true && connected !== true)
    tag = {
      kind: isSessionOff ? 'muted' : 'ok',
      text: isSessionOff
        ? authorized === true && connected !== true
          ? '已授权 · 未启用'
          : '本会话停用'
        : '已连接',
      title: reason,
    }
    push(
      'toggle',
      'ghost',
      isSessionOff ? '启用' : '停用',
      isSessionOff ? '启用中…' : '停用中…',
      'toggle-connector',
    )
    // 会话级只做本会话启用/停用，不出现卸载宿主或删除凭据的危险操作；
    // 彻底注销凭据统一收口到设置页（scope: 'settings'）。
    if (ctx.scope === 'settings') {
      push('remove', 'danger', '清除授权', '清除中…', 'revoke')
    }
  } else if (localOAuth === true) {
    tag = {
      kind: stateKey === 'connectable' ? 'warn' : 'muted',
      text: stateKey === 'connectable' ? '需本机授权' : '本机不可挂载',
      title:
        stateKey === 'connectable'
          ? '该连接器的令牌必须在本机完成 OAuth 后才能挂载 MCP server。'
          : reason,
    }
    if (stateKey === 'connectable' && unmountable !== true) {
      push('connect', 'primary', '授权并连接', '授权中…', 'connect-connector')
    }
  } else if (providerSideAuthorized === true) {
    tag = {
      kind: 'ok',
      text: '已授权（豆包侧）',
      title: reason || '已在豆包侧完成授权；本机没有挂载 MCP server，当前会话看不到它的工具。',
    }
    // 仍允许再尝试本机挂载：有些 oauth 端点其实公开，授权只是豆包侧记录。
    if (stateKey === 'connectable' && unmountable !== true) {
      push('connect', 'ghost', '连接本机', '连接中…', 'connect-connector')
    }
  } else if (stateKey === 'connectable') {
    tag = { kind: 'info', text: '可连接', title: reason }
    push('connect', 'primary', '连接', '连接中…', 'connect-connector')
  } else if (stateKey === 'needs-config') {
    tag =
      providerHosted === true
        ? { kind: 'muted', text: '豆包云端托管', title: reason }
        : unmountable === true
          ? { kind: 'muted', text: '只能在豆包内使用', title: reason }
          : { kind: 'warn', text: '需填写凭据', title: reason }
    if (unmountable !== true) {
      push('authorize', 'primary', '填写', '填写中…', 'authorize-connector')
    }
  } else if (connecting === true) {
    tag = { kind: 'loading', text: '授权中', title: reason }
    push('authorize', 'primary', '继续授权', '继续授权中…', 'authorize-connector')
  } else {
    tag = { kind: 'warn', text: '需授权', title: reason }
    push('authorize', 'primary', '授权', '授权中…', 'authorize-connector')
  }

  return { tag, actions, reason: reason === '' ? null : reason }
}
