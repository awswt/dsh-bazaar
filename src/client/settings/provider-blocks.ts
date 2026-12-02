/**
 * 屏 A（设置页）Provider 区块组件：库内浏览器登录、单凭证市场认证、宿主凭据、
 * 本地缓存、连接器工作台与单页签总装（SettingsPane）。
 */
import type { ChangeEvent, Key, ReactElement } from 'react'
import {
  Field,
  Skeleton,
  StateBlock,
  Tag,
  connectorActionButtons,
  connectorStateTag,
} from '../components/primitives.ts'
import { fmtBytes, fmtTime, textOf } from '../core/format.ts'
import type { ClientRecord } from '../core/http.ts'
import { React, h } from '../core/react.ts'
import { connectorActionPlan } from '../domain/connector-plan.ts'
import {
  declares,
  hasProviderAction,
  type ProviderLike,
  type ProviderUiState,
} from '../domain/provider-selection.ts'
import { itemKey } from '../domain/recent.ts'

type DomElementAttrs = Record<string, unknown> & {
  key?: Key | null
}

export interface SettingsProvider extends ProviderLike {
  id: string
  displayName: string
  enabled?: boolean
}

export interface ProviderCredentialStatus {
  name?: unknown
  configured?: unknown
  mode?: unknown
  source?: unknown
  masked?: unknown
}

export interface ProviderCacheStatus {
  dir?: unknown
  bytes?: unknown
  entries?: unknown
  truncated?: unknown
}

export interface ProviderStatusLike {
  credential?: unknown
  cache?: unknown
}

export interface PaneSectionState {
  phase: 'loading' | 'ready' | 'error'
  items?: ClientRecord[]
  undeclared?: boolean
  pending?: ClientRecord[]
  message: string | null
}

export interface SettingsPaneState {
  phase: 'loading' | 'ready' | 'error'
  status: ProviderStatusLike | null
  accounts: PaneSectionState | null
  connectors: PaneSectionState | null
  message: string | null
}

export interface ConnectorVisibilityItem {
  providerHosted?: unknown
}

export interface ProviderLoginBlockProps {
  provider: SettingsProvider
  status: ProviderStatusLike | null
  ui: ProviderUiState
  onLogin: () => void
}

export interface AccountBlockProps {
  provider: SettingsProvider
  status: ProviderStatusLike | null
  accounts: PaneSectionState | null
  ui: ProviderUiState
  onLogin: () => void
  onPoll: () => void
  onCancelLogin: () => void
  onRefresh?: (account: ClientRecord) => void
  onLogout: (account: ClientRecord) => void
  onRetry: () => void
}

export interface CredentialBlockProps {
  provider: SettingsProvider
  status: ProviderStatusLike | null
}

export interface CacheBlockProps {
  provider: SettingsProvider
  status: ProviderStatusLike | null
  onClearCache: () => void
}

export interface ConnectorBlockProps {
  provider: SettingsProvider
  status?: ProviderStatusLike | null
  connectors: PaneSectionState | null
  disabled?: boolean
  onAuthorize?: (item: ClientRecord) => void
  onConnect?: (item: ClientRecord) => void
  onRevoke?: (item: ClientRecord) => void
  onRetry: () => void
}

export interface SettingsPaneProps {
  provider: SettingsProvider
  pane: SettingsPaneState
  muted?: boolean
  ui: ProviderUiState
  onLogin: () => void
  onPoll: () => void
  onCancelLogin: () => void
  onRefresh?: (account: ClientRecord) => void
  onLogout: (account: ClientRecord) => void
  onClearCache: () => void
  onAuthorize?: (item: ClientRecord) => void
  onConnect?: (item: ClientRecord) => void
  onRevoke?: (item: ClientRecord) => void
  onRetry: () => void
  onRetryAccounts: () => void
  onRetryConnectors: () => void
}

function asRecord(value: unknown): ClientRecord | null {
  return value !== null && value !== undefined && typeof value === 'object'
    ? (value as ClientRecord)
    : null
}

function credentialOf(
  status: ProviderStatusLike | null | undefined,
): ProviderCredentialStatus | null {
  if (status === null || status === undefined) return null
  const cred = asRecord(status.credential)
  return cred === null ? null : (cred as ProviderCredentialStatus)
}

function cacheOf(status: ProviderStatusLike | null | undefined): ProviderCacheStatus | null {
  if (status === null || status === undefined) return null
  const cache = asRecord(status.cache)
  return cache === null ? null : (cache as ProviderCacheStatus)
}

function nodeText(value: unknown): string | undefined {
  return value === undefined || value === null ? undefined : String(value)
}

/**
 * 没有 account 域、但有 `login` 动作的 provider 的登录块（豆包）。
 *
 * 与 AccountBlock 的区别：这类库不用宿主的凭据体系，登录态由 provider 自己存进自己的
 * vault，动作是同步阻塞的（最长 5 分钟），没有 loginId 可轮询，只表达「正在进行」与「可以开始」两态。
 */
export function ProviderLoginBlock(props: ProviderLoginBlockProps): ReactElement {
  const provider = props.provider
  const status = props.status
  const ui = props.ui
  const busy = ui.busy === 'login'
  const credential = credentialOf(status)
  const source = credential === null ? '' : textOf(credential.source)
  const hostOwned = source !== 'connector-missing'
  const loginButtonAttrs: DomElementAttrs = {
    type: 'button',
    className: 'bz-btn bz-btn--primary bz-btn--sm',
    'data-provider-login': provider.id,
    disabled: busy,
    'aria-disabled': busy ? 'true' : 'false',
    onClick: () => {
      props.onLogin()
    },
  }
  const rows: ReactElement[] = [
    h(
      Field,
      {
        key: 'state',
        label: '登录方式',
        hint: '该专家库用自己的登录态，不占用宿主凭据；登录结果单独存放，不与其他插件共用。',
      },
      h(Tag, { kind: hostOwned ? 'muted' : 'info' }, '库内浏览器登录'),
    ),
    h(
      Field,
      {
        key: 'login-action',
        label: '操作',
        hint: busy
          ? '浏览器窗口已打开：请在其中完成扫码或授权。完成后本页会自动刷新，不要关闭窗口。'
          : '点击后自动拉起浏览器打开登录页；登录成功后自动保存，最长等待 5 分钟。',
      },
      h('button', loginButtonAttrs, busy ? '正在等待浏览器登录…' : '打开浏览器登录'),
      busy ? h(Tag, { kind: 'muted' }, '等待中') : null,
    ),
  ]
  if (busy === true) {
    rows.push(
      h(
        'div',
        { key: 'busy', className: 'bz-active' },
        h(
          'p',
          { className: 'bz-note' },
          '正在读取浏览器登录结果：拿到登录态后会自动保存并刷新专家列表。',
        ),
      ),
    )
  }
  return h('div', null, rows)
}

/** 屏 A 的单凭证市场认证块：未认证 / 等待授权 / 已认证（独立存储，无需多账号或区域选择）。 */
export function AccountBlock(props: AccountBlockProps): ReactElement {
  const provider = props.provider
  const status = props.status
  const accounts = props.accounts
  const ui = props.ui
  const accountDeclared = declares(provider.capabilities, 'account') === true
  const loginAction = hasProviderAction(provider, 'login')
  if (accountDeclared !== true && loginAction !== true) {
    return h(
      StateBlock,
      { kind: 'empty', title: '未声明账号能力' },
      h(
        'p',
        { className: 'bz-note' },
        '该 provider 未声明 account 能力：这里不渲染登录入口，调用该域返回 BAZAAR_CAPABILITY_UNDECLARED。',
      ),
    )
  }
  if (accountDeclared !== true) {
    return h(ProviderLoginBlock, {
      provider,
      status,
      ui,
      onLogin: props.onLogin,
    })
  }
  if (accounts === null || accounts === undefined || accounts.phase === 'loading') {
    return h(
      StateBlock,
      { kind: 'loading', title: '正在读取认证状态…' },
      h(Skeleton, { widths: ['w60', 'w40'] }),
    )
  }
  if (accounts.phase === 'error') {
    const retryAttrs: DomElementAttrs = {
      type: 'button',
      className: 'bz-btn bz-btn--primary bz-btn--sm',
      'data-retry': 'accounts-' + provider.id,
      onClick: () => {
        props.onRetry()
      },
    }
    return h(
      StateBlock,
      { kind: 'error', title: '认证状态读取失败' },
      h('p', { className: 'bz-note' }, accounts.message),
      h('button', retryAttrs, '重试'),
    )
  }
  const items = Array.isArray(accounts.items) ? accounts.items : []
  const credential = credentialOf(status)
  const credSource = credential === null ? '' : textOf(credential.source)
  const webAuthSupported = credSource === 'token-required' || credSource === 'provider-accounts'
  // 不用宿主凭据的库回 source='connector-missing'，属于「不适用」，中性化处理。
  const hostCredentialNA = credSource === 'connector-missing'
  const configured =
    credential === null || webAuthSupported || hostCredentialNA
      ? true
      : credential.configured === true
  const login = ui.login
  const rows: ReactElement[] = []
  const firstAccount = items[0]
  if (firstAccount !== undefined) {
    const account = firstAccount
    const tokenDead = account.expired === true && account.usable === false
    const refreshButtonAttrs: DomElementAttrs = {
      type: 'button',
      className: 'bz-btn bz-btn--sm',
      'data-refresh-account': provider.id,
      disabled: ui.busy === 'refresh',
      onClick: () => {
        if (typeof props.onRefresh === 'function') props.onRefresh(account)
      },
    }
    const logoutButtonAttrs: DomElementAttrs = {
      type: 'button',
      className: 'bz-btn bz-btn--danger bz-btn--sm',
      'data-logout': provider.id,
      onClick: () => {
        props.onLogout(account)
      },
    }
    rows.push(
      h(
        Field,
        {
          key: 'logged',
          label: '认证状态',
          hint: '市场访问凭证独立存储在当前 Provider 专属目录，不依赖其他插件。',
        },
        h(Tag, { kind: tokenDead ? 'warn' : 'ok' }, tokenDead ? '凭证已过期' : '已认证'),
        h(Tag, { kind: 'readonly' }, '只读'),
      ),
      h(
        Field,
        { key: 'expiry', label: '凭证有效期' },
        h(
          'span',
          { className: 'bz-val bz-mono' },
          account.expired === true
            ? account.hasRefreshToken === true
              ? '即将自动续期'
              : '访问凭证已过期，请重新登录认证'
            : '到期 ' + fmtTime(account.expiresAt),
        ),
      ),
      h(
        Field,
        {
          key: 'logout',
          label: '操作',
          hint: '重新认证将自动覆盖旧凭证；退出登录会二次确认。',
        },
        account.hasRefreshToken === true
          ? h('button', refreshButtonAttrs, ui.busy === 'refresh' ? '刷新中…' : '刷新凭证')
          : null,
        h('button', logoutButtonAttrs, '退出登录'),
        h(Tag, { kind: 'danger' }, '危险'),
      ),
    )
    return h('div', null, rows)
  }
  rows.push(
    h(
      Field,
      {
        key: 'state',
        label: '认证状态',
        hint: '每个 Provider 仅需完成一次网页授权即可访问在线专家与技能市场（单凭证独立存储）。',
      },
      h(Tag, { kind: 'empty' }, '未认证'),
    ),
  )
  if (login !== undefined && login !== null && login.loginId !== undefined) {
    const pollButtonAttrs: DomElementAttrs = {
      type: 'button',
      className: 'bz-btn bz-btn--primary bz-btn--sm',
      'data-login-poll': provider.id,
      onClick: () => {
        props.onPoll()
      },
    }
    const cancelButtonAttrs: DomElementAttrs = {
      type: 'button',
      className: 'bz-btn bz-btn--sm',
      'data-login-cancel': provider.id,
      onClick: () => {
        props.onCancelLogin()
      },
    }
    rows.push(
      h(
        'div',
        { key: 'waiting', className: 'bz-active' },
        h('p', { className: 'bz-note' }, '等待你在浏览器中完成网页授权；loginId ' + login.loginId),
        login.url === undefined || login.url === null
          ? null
          : h(
              'p',
              null,
              h(
                'a',
                {
                  className: 'bz-mono',
                  href: login.url,
                  target: '_blank',
                  rel: 'noreferrer noopener',
                },
                login.url,
              ),
            ),
        h(
          'div',
          { className: 'bz-row' },
          h('button', pollButtonAttrs, '我已完成'),
          h('button', cancelButtonAttrs, '取消'),
        ),
      ),
    )
  } else {
    const loginButtonAttrs: DomElementAttrs = {
      type: 'button',
      className: 'bz-btn bz-btn--primary bz-btn--sm',
      'data-login': provider.id,
      disabled: configured !== true || ui.busy === 'login',
      'aria-disabled': configured === true ? 'false' : 'true',
      onClick: () => {
        props.onLogin()
      },
    }
    rows.push(
      h(
        Field,
        {
          key: 'login-action',
          label: '操作',
          hint:
            configured === true
              ? '点击后自动拉起浏览器完成授权，授权成功即自动保存市场访问凭证。'
              : '禁用原因：该 provider 的凭据 ' +
                textOf(credential === null ? '' : credential.name) +
                ' 尚未配置，登录必然失败，故不开放入口。',
        },
        h('button', loginButtonAttrs, ui.busy === 'login' ? '正在拉起认证…' : '立即登录认证'),
        configured === true ? null : h(Tag, { kind: 'disabled' }, '禁用：凭据未配置'),
      ),
    )
  }
  return h('div', null, rows)
}

export function CredentialBlock(props: CredentialBlockProps): ReactElement {
  const provider = props.provider
  const status = props.status
  if (status === null || status === undefined) {
    return h(
      StateBlock,
      { kind: 'loading', title: '正在读取凭据状态…' },
      h(Skeleton, { widths: ['w60'] }),
    )
  }
  const credential: ProviderCredentialStatus = credentialOf(status) ?? {}
  const configured = credential.configured === true
  const webAuthPending = configured !== true && textOf(credential.source) === 'token-required'
  // 与 AccountBlock 同一判据：不用宿主凭据的库回 connector-missing，属「不适用」。
  const hostCredentialNA = textOf(credential.source) === 'connector-missing'
  const errorId = 'cred-' + provider.id + '-err'
  const labelId = 'cred-' + provider.id + '-label'
  const rows: ReactElement[] = [
    h(
      Field,
      {
        key: 'name',
        label: '凭证引用名',
        hint: '由 providerId 推导（默认 BAZAAR_<ID>_TOKEN），可被 providers.<id>.credentialRef 覆盖。',
      },
      h('code', { className: 'bz-mono' }, nodeText(credential.name)),
      h(Tag, { kind: 'readonly' }, '只读'),
    ),
    h(
      Field,
      { key: 'configured', label: '是否已配置' },
      h(
        Tag,
        {
          kind: configured ? 'ok' : webAuthPending || hostCredentialNA ? 'muted' : 'empty',
        },
        configured
          ? '已配置'
          : webAuthPending
            ? '待网页认证'
            : hostCredentialNA
              ? '不适用'
              : '未配置',
      ),
      h(
        'span',
        { className: 'bz-note' },
        hostCredentialNA
          ? '该库不使用宿主凭据：登录态由库自己的登录入口保存。'
          : '模式 ' + textOf(credential.mode) + ' · 来源 ' + textOf(credential.source),
      ),
    ),
  ]
  if (configured === true) {
    rows.push(
      h(
        Field,
        {
          key: 'value',
          label: '值',
          labelId,
          labelTag: h(Tag, { kind: 'readonly' }, '只读'),
          hint: '值永不回显、不可在此编辑；请到宿主凭据服务中维护。配置里出现内联密钥会被拒绝（BAZAAR_AUTH_INLINE）。',
        },
        h(
          'span',
          {
            role: 'textbox',
            'aria-readonly': 'true',
            'aria-labelledby': labelId,
            className: 'bz-val bz-mono bz-mask',
          },
          textOf(credential.masked) === '' ? '••••••' : nodeText(credential.masked),
        ),
      ),
    )
  } else if (webAuthPending === true) {
    rows.push(
      h(
        Field,
        {
          key: 'value',
          label: '值',
          labelId,
          labelTag: h(Tag, { kind: 'readonly' }, '可选'),
          hint: '当前默认使用左侧「账号与登录」的独立网页认证凭证，无需手动填写宿主凭据。',
        },
        h(
          'span',
          {
            role: 'textbox',
            'aria-readonly': 'true',
            'aria-labelledby': labelId,
            className: 'bz-val',
          },
          '使用网页认证凭证（待登录）',
        ),
      ),
    )
  } else {
    rows.push(
      h(
        Field,
        {
          key: 'value',
          label: '值',
          labelId,
          labelTag: h(Tag, { kind: 'error' }, '出错'),
          invalid: true,
          errorId,
          hint:
            '错在哪：该 provider 的 ' +
            textOf(credential.name) +
            ' 尚未在宿主凭据服务中写入。怎么改：打开宿主凭据设置，新建名为 ' +
            textOf(credential.name) +
            ' 的条目并粘贴令牌；保存后回到本页。未配置前该库的在线市场与账号相关入口保持禁用（错误码 BAZAAR_AUTH_MISSING）。',
        },
        h(
          'span',
          {
            role: 'textbox',
            'aria-readonly': 'true',
            'aria-invalid': 'true',
            'aria-describedby': errorId,
            className: 'bz-val',
          },
          '未配置凭证',
        ),
      ),
    )
  }
  return h('div', null, rows)
}

export function CacheBlock(props: CacheBlockProps): ReactElement {
  const provider = props.provider
  const status = props.status
  if (status === null || status === undefined) {
    return h(
      StateBlock,
      { kind: 'loading', title: '正在统计缓存…' },
      h(Skeleton, { widths: ['w40'] }),
    )
  }
  const cache: ProviderCacheStatus = cacheOf(status) ?? {}
  const bytes = Number(cache.bytes)
  const hasCache = Number.isFinite(bytes) === true && bytes > 0
  const clearButtonAttrs: DomElementAttrs = {
    type: 'button',
    className: 'bz-btn bz-btn--danger bz-btn--sm',
    'data-clear-cache': provider.id,
    disabled: hasCache !== true,
    'aria-disabled': hasCache === true ? 'false' : 'true',
    onClick: () => {
      props.onClearCache()
    },
  }
  return h(
    'div',
    null,
    h(
      Field,
      {
        label: '占用',
        hint: '目录：' + textOf(cache.dir) + (cache.truncated === true ? '（统计已截断）' : ''),
      },
      h('span', { className: 'bz-val bz-mono' }, fmtBytes(bytes)),
      h(
        'span',
        { className: 'bz-note' },
        '共 ' + String(cache.entries === undefined ? 0 : cache.entries) + ' 个条目',
      ),
    ),
    h(
      Field,
      {
        label: '清理',
        hint:
          hasCache === true
            ? '清理会删除该库的缓存目录，下次取数需重新拉取；需二次确认。'
            : '禁用原因：该 provider 目前没有缓存占用。',
      },
      h('button', clearButtonAttrs, '清理缓存'),
      h(Tag, { kind: 'danger' }, '危险'),
      hasCache === true ? null : h(Tag, { kind: 'disabled' }, '禁用：当前无缓存'),
    ),
  )
}

/**
 * 设置页只展示本机真能操作的连接器。云端托管（providerHosted）在查询层已被过滤；
 * 这里再挡一次，避免旧缓存或第三方 provider 把不可用条目漏进来。
 */
export function visibleConnectorItems<T extends ConnectorVisibilityItem>(
  items: readonly T[] | null | undefined,
): T[] {
  if (Array.isArray(items) !== true) return []
  return items.filter((item) => item.providerHosted !== true)
}

export function ConnectorBlock(props: ConnectorBlockProps): ReactElement {
  const provider = props.provider
  const connectors = props.connectors
  // 设置页默认只显示「已连接 + 少量可连接」的五项，搜索/展开才看全量。
  const queryPair = React.useState<string>('')
  const query = queryPair[0]
  const setQuery = queryPair[1]
  const expandedPair = React.useState<boolean>(false)
  const expanded = expandedPair[0]
  const setExpanded = expandedPair[1]
  if (declares(provider.capabilities, 'connectorMarket') !== true) {
    return h(
      StateBlock,
      { kind: 'empty', title: '未声明连接器能力' },
      h(
        'p',
        { className: 'bz-note' },
        '该 provider 未声明 connectorMarket 能力，本块不渲染连接器列表。',
      ),
    )
  }
  if (connectors === null || connectors === undefined || connectors.phase === 'loading') {
    return h(
      StateBlock,
      { kind: 'loading', title: '正在读取连接器…' },
      h(Skeleton, { widths: ['w80', 'w60'] }),
    )
  }
  if (connectors.phase === 'error') {
    const retryAttrs: DomElementAttrs = {
      type: 'button',
      className: 'bz-btn bz-btn--primary bz-btn--sm',
      'data-retry': 'connectors-' + provider.id,
      onClick: () => {
        props.onRetry()
      },
    }
    return h(
      StateBlock,
      { kind: 'error', title: '连接器读取失败' },
      h('p', { className: 'bz-note' }, connectors.message),
      h('button', retryAttrs, '重试'),
    )
  }
  const items = visibleConnectorItems(connectors.items)
  const inactive = props.disabled === true
  if (items.length === 0) {
    return h(
      StateBlock,
      { kind: 'empty', title: '没有可用连接器' },
      h('p', { className: 'bz-note' }, '该 provider 当前没有返回可操作的连接器条目。'),
    )
  }

  function displayOf(item: ClientRecord): string {
    return textOf(item.displayName) || textOf(item.name) || textOf(item.id)
  }

  function connectedOf(item: ClientRecord): boolean {
    const key = textOf(item.stateKey) || textOf(item.state)
    return item.connected === true || key === 'connected' || key === 'session-disabled'
  }

  const needle = textOf(query).trim().toLowerCase()
  const matched =
    needle === ''
      ? items
      : items.filter((item) =>
          [displayOf(item), item.id, item.summary, item.category]
            .join(' ')
            .toLowerCase()
            .includes(needle),
        )
  const connectedRows = matched.filter(connectedOf)
  const actionableRows = matched.filter((item) => connectedOf(item) !== true)
  // 已连接排前面，其余按原目录顺序；云端托管已经在查询层与 visibleConnectorItems 两处过滤。
  const orderedRows = connectedRows.concat(actionableRows)
  const visibleLimit = expanded === true || needle !== '' ? 50 : 5
  const visibleItems = orderedRows.slice(0, visibleLimit)
  const connectedCount = items.filter(connectedOf).length
  const actionableCount = items.length - connectedCount
  const rows = visibleItems.map((item) => {
    const itemId = typeof item.id === 'string' ? item.id : textOf(item.id)
    const toolCount = Array.isArray(item.tools)
      ? item.tools.length
      : Number(item.tools === undefined ? 0 : item.tools) || 0
    // 状态标签与动作按钮的判定收口在 `connectorActionPlan()`；`scope: 'settings'` 使
    // 已连接行的危险动作走 `remove`（只删本 provider 的授权记录）。
    const plan = connectorActionPlan(item, { scope: 'settings', inactive, busy: false })
    const built = connectorActionButtons(plan, {
      target: item,
      busy: false,
      rowId: itemId,
      keyOf: () => itemKey(provider.id, item.id),
      handlers: {
        'connect-connector': props.onConnect,
        'authorize-connector': props.onAuthorize,
        revoke: props.onRevoke,
      },
    })
    const stateTag = connectorStateTag(plan)
    const metaText = toolCount > 0 ? String(toolCount) + ' 个工具' : ''
    return h(
      'li',
      { key: itemId },
      h(
        'div',
        null,
        h(
          'div',
          { className: 'bz-row' },
          h('span', { className: 'bz-val' }, displayOf(item)),
          metaText === '' ? null : h('span', { className: 'bz-note' }, metaText),
          stateTag,
          inactive === true ? h(Tag, { kind: 'disabled' }, '该 Provider 已禁用') : null,
        ),
        plan.reason === null ? null : h('p', { className: 'bz-note' }, plan.reason),
      ),
      h('div', { className: 'bz-workbench-item__side' }, built.nodes),
    )
  })
  const searchAttrs: DomElementAttrs = {
    type: 'search',
    className: 'bz-connector-search',
    placeholder: '搜索连接器',
    value: query,
    'data-connector-search': provider.id,
    onChange: (event: ChangeEvent<HTMLInputElement>) => {
      setQuery(event.target.value)
    },
  }
  const expandAttrs: DomElementAttrs = {
    type: 'button',
    className: 'bz-btn bz-btn--quiet bz-btn--sm',
    'data-connector-expand': provider.id,
    onClick: () => {
      setExpanded(true)
    },
  }
  const collapseAttrs: DomElementAttrs = {
    type: 'button',
    className: 'bz-btn bz-btn--quiet bz-btn--sm',
    'data-connector-collapse': provider.id,
    onClick: () => {
      setExpanded(false)
    },
  }
  return h(
    'div',
    null,
    h(
      'div',
      { className: 'bz-connector-toolbar' },
      h('input', searchAttrs),
      h(
        'span',
        { className: 'bz-note' },
        '已连接 ' + String(connectedCount) + ' · 可操作 ' + String(Math.max(0, actionableCount)),
      ),
    ),
    h(
      'p',
      { className: 'bz-field-hint' },
      needle === ''
        ? '默认只显示已连接与前 5 项；可用搜索或“查看全部”展开。'
        : '搜索“' + textOf(query) + '”命中 ' + String(matched.length) + ' 项。',
    ),
    visibleItems.length === 0
      ? h(
          StateBlock,
          { kind: 'empty', title: '没有匹配的连接器' },
          h('p', { className: 'bz-note' }, '换个关键词，或展开全部条目。'),
        )
      : h('ul', { className: 'bz-list' }, rows),
    h(
      'div',
      { className: 'bz-connector-footer' },
      orderedRows.length > visibleItems.length && expanded !== true && needle === ''
        ? h('button', expandAttrs, '查看全部 ' + String(orderedRows.length) + ' 项')
        : null,
      expanded === true ? h('button', collapseAttrs, '收起') : null,
    ),
    h(
      'p',
      { className: 'bz-field-hint' },
      inactive === true
        ? '禁用原因：该 Provider 已在上方全局禁用，重新启用后可操作。'
        : '连接器工作台：连接后挂进本会话。',
    ),
  )
}

export function SettingsPane(props: SettingsPaneProps): ReactElement {
  const provider = props.provider
  const pane = props.pane
  const muted = props.muted === true
  const head = h(
    'div',
    { className: 'bz-settings__head bz-settings__head--pane' },
    h('h3', { className: 'bz-title' }, provider.displayName),
  )
  const panelAttrs: DomElementAttrs = {
    className: 'bz-pane',
    role: 'tabpanel',
    id: 'pane-' + provider.id,
    'aria-labelledby': 'tab-' + provider.id,
  }
  if (pane.phase === 'loading') {
    return h(
      'div',
      panelAttrs,
      head,
      h(
        StateBlock,
        { kind: 'loading', title: '加载中' },
        h(Skeleton, { widths: ['w60', 'w80', 'w40'] }),
        h('p', { className: 'bz-note' }, '只加载当前页签的内容；其他页签的加载状态不受影响。'),
      ),
    )
  }
  if (pane.phase === 'error') {
    const retryAttrs: DomElementAttrs = {
      type: 'button',
      className: 'bz-btn bz-btn--primary bz-btn--sm',
      'data-retry-settings': provider.id,
      onClick: () => {
        props.onRetry()
      },
    }
    return h(
      'div',
      panelAttrs,
      head,
      h(
        StateBlock,
        { kind: 'error', title: provider.displayName + ' 加载失败' },
        h('p', { className: 'bz-note' }, pane.message),
        h(
          'div',
          { className: 'bz-row' },
          h(
            'span',
            { className: 'bz-note' },
            '只有本页签内容报错；页签条仍可切换，其他专家库不受影响，也不隐藏本页签。',
          ),
          h('button', retryAttrs, '重试'),
        ),
      ),
    )
  }
  const paneCredential = credentialOf(pane.status)
  const paneCache = cacheOf(pane.status)
  const cardsAttrs: DomElementAttrs = {
    className: 'bz-cards bz-cards--settings',
    'data-muted': muted === true ? 'true' : 'false',
  }
  const detailsAttrs: DomElementAttrs = {
    className: 'bz-advanced',
    'data-advanced-settings': provider.id,
  }
  const replayAttrs: DomElementAttrs = {
    type: 'button',
    className: 'bz-btn bz-btn--quiet bz-btn--sm',
    'data-replay-settings': provider.id,
    onClick: () => {
      props.onRetry()
    },
  }
  return h(
    'div',
    panelAttrs,
    head,
    muted === true
      ? h(
          'p',
          { className: 'bz-note bz-note--tight' },
          '该 Provider 已在设置页全局禁用：内容仍可查看，重新启用后恢复。',
        )
      : null,
    h(
      'div',
      cardsAttrs,
      h(
        'article',
        { className: 'bz-card bz-card--account' },
        h(
          'div',
          { className: 'bz-card__head' },
          h('h4', { className: 'bz-card__title' }, '账号与登录'),
        ),
        h(AccountBlock, {
          provider,
          status: pane.status,
          accounts: pane.accounts,
          ui: props.ui,
          onLogin: props.onLogin,
          onPoll: props.onPoll,
          onCancelLogin: props.onCancelLogin,
          onRefresh: props.onRefresh,
          onLogout: props.onLogout,
          onRetry: props.onRetryAccounts,
        }),
      ),
      h(
        'article',
        { className: 'bz-card bz-card--connectors' },
        h(
          'div',
          { className: 'bz-card__head' },
          h('h4', { className: 'bz-card__title' }, '连接器'),
          h(
            Tag,
            { kind: 'muted' },
            String(
              pane.connectors === null ||
                pane.connectors === undefined ||
                Array.isArray(pane.connectors.items) !== true
                ? 0
                : visibleConnectorItems(pane.connectors.items).length,
            ) + ' 项',
          ),
        ),
        h(ConnectorBlock, {
          provider,
          status: pane.status,
          connectors: pane.connectors,
          disabled: muted,
          onAuthorize: props.onAuthorize,
          onConnect: props.onConnect,
          onRevoke: props.onRevoke,
          onRetry: props.onRetryConnectors,
        }),
      ),
    ),
    h(
      'details',
      detailsAttrs,
      h('summary', null, '高级设置与诊断'),
      h(
        'div',
        { className: 'bz-advanced__body' },
        h(
          'article',
          { className: 'bz-card' },
          h(
            'div',
            { className: 'bz-card__head' },
            h('h4', { className: 'bz-card__title' }, '宿主凭据'),
            h(
              Tag,
              {
                kind:
                  pane.status === null || paneCredential === null
                    ? 'muted'
                    : paneCredential.configured === true
                      ? 'ok'
                      : textOf(paneCredential.source) === 'token-required' ||
                          textOf(paneCredential.source) === 'connector-missing'
                        ? 'muted'
                        : 'error',
              },
              pane.status === null || paneCredential === null
                ? '读取中'
                : paneCredential.configured === true
                  ? '已配置'
                  : textOf(paneCredential.source) === 'token-required'
                    ? '待网页认证'
                    : textOf(paneCredential.source) === 'connector-missing'
                      ? '不适用'
                      : '未配置',
            ),
          ),
          h(CredentialBlock, { provider, status: pane.status }),
        ),
        h(
          'article',
          { className: 'bz-card' },
          h(
            'div',
            { className: 'bz-card__head' },
            h('h4', { className: 'bz-card__title' }, '本地缓存'),
            h(
              'span',
              { className: 'bz-mono bz-note' },
              pane.status === null || paneCache === null
                ? '统计中'
                : fmtBytes(paneCache.bytes) +
                    ' · ' +
                    String(paneCache.entries === undefined ? 0 : paneCache.entries) +
                    ' 条',
            ),
          ),
          h(CacheBlock, {
            provider,
            status: pane.status,
            onClearCache: props.onClearCache,
          }),
        ),
        h('div', { className: 'bz-advanced__actions' }, h('button', replayAttrs, '重新加载本页签')),
      ),
    ),
  )
}
