/**
 * 屏 A 顶层容器：VersionUpdateBlock（版本与更新）+ SettingsScreen（Provider 栏 + 四块设置卡片）。
 */
import { ROUTES } from '../core/constants.ts'
import { fmtBytes, textOf } from '../core/format.ts'
import { type ClientRecord, getJson, messageOf, postJson } from '../core/http.ts'
import { React, h } from '../core/react.ts'
import { openTimerScope } from '../core/scopes.ts'
import { fetchProviders, paneOf, uiOf } from '../domain/provider-selection.ts'
import { ConnectorAuthDialog, openConfirmDialog } from '../components/dialogs.ts'
import { Notice, Skeleton, StateBlock, Tag } from '../components/primitives.ts'
import { useScreenCore } from '../hooks/screen-core.ts'
import {
  type SettingsAccountItem,
  type SettingsConnectorItem,
  type SettingsPanePendingLike,
  useSettingsLogin,
} from '../hooks/settings-login.ts'
import { useSettingsPanes } from '../hooks/settings-panes.ts'
import {
  type ProviderCacheStatus,
  SettingsPane,
  type SettingsPaneState,
  type SettingsProvider,
} from './provider-blocks.ts'
import { ThirdPartyMarketsBlock } from './third-party-markets-block.ts'

export interface VersionUpdateBlockProps {
  onNotice?: (text: string, kind?: string) => void
}

interface UpdateInfoState {
  phase: 'loading' | 'ready' | 'error'
  data: ClientRecord | null
  message: string | null
}

/** 设置页「版本与更新」区块。 */
export function VersionUpdateBlock(props: VersionUpdateBlockProps): React.ReactElement | null {
  const [info, setInfo] = React.useState<UpdateInfoState>({
    phase: 'loading',
    data: null,
    message: null,
  })
  const [busy, setBusy] = React.useState(false)
  const [confirm, setConfirm] = React.useState(false)

  const loadUpdate = React.useCallback(async () => {
    setInfo({ phase: 'loading', data: null, message: null })
    try {
      const body = await getJson(ROUTES.update)
      setInfo({
        phase: 'ready',
        data:
          body.update === undefined || body.update === null ? {} : (body.update as ClientRecord),
        message: typeof body.error === 'string' ? body.error : null,
      })
    } catch (error) {
      setInfo({ phase: 'error', data: null, message: messageOf(error) })
    }
  }, [])

  React.useEffect(() => {
    void loadUpdate()
  }, [loadUpdate])

  const data: ClientRecord = info.data === null ? {} : info.data
  const available = data.updateAvailable === true
  if (info.phase !== 'ready' || available !== true) return null
  return h(
    'section',
    { className: 'bz-update bz-update--inline', 'aria-label': '版本更新' },
    h(
      'span',
      { className: 'bz-note' },
      '发现新版本 v' + String(data.latestVersion) + '，重启 DSH 后生效。',
    ),
    confirm === false
      ? h(
          'button',
          {
            type: 'button',
            className: 'bz-btn bz-btn--primary bz-btn--sm',
            'data-update-confirm': 'true',
            onClick: () => {
              setConfirm(true)
            },
          },
          '立即更新',
        )
      : h(
          'span',
          { className: 'bz-update__confirm' },
          h('span', null, '确认更新？'),
          h(
            'button',
            {
              type: 'button',
              className: 'bz-btn bz-btn--primary bz-btn--sm',
              'data-update-apply': 'true',
              disabled: busy === true,
              onClick: async () => {
                setBusy(true)
                try {
                  const result = await postJson(ROUTES.updateAction, {})
                  const text = textOf(result?.message) || '已提交更新。'
                  props.onNotice?.(text, result?.ok === false ? 'error' : 'ok')
                  setConfirm(false)
                  void loadUpdate()
                } catch (error) {
                  props.onNotice?.(messageOf(error), 'error')
                } finally {
                  setBusy(false)
                }
              },
            },
            busy === true ? '更新中…' : '确认更新',
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'bz-btn bz-btn--sm',
              onClick: () => {
                setConfirm(false)
              },
            },
            '取消',
          ),
        ),
  )
}

const loginScope = openTimerScope('login:')

export interface SettingsScreenProps {
  sessionId?: string
}

interface ProviderListState {
  phase: 'loading' | 'ready' | 'error'
  items: SettingsProvider[]
  activeProviders: string[]
  defaultProvider: string | null
  message: string | null
}

/** 屏 A 容器：Provider 栏（一 provider 一页签）+ 全局启用/禁用联动 + 每页签四块卡片。 */
export function SettingsScreen(props: SettingsScreenProps): React.ReactElement {
  const [list, setList] = React.useState<ProviderListState>({
    phase: 'loading',
    items: [],
    activeProviders: [],
    defaultProvider: null,
    message: null,
  })
  const [active, setActive] = React.useState<string | null>(null)

  const loadProviders = React.useCallback(async () => {
    setList((previous) => Object.assign({}, previous, { phase: 'loading' as const, message: null }))
    try {
      const fetched = await fetchProviders(props.sessionId)
      const items = fetched.items as unknown as SettingsProvider[]
      setList({
        phase: 'ready',
        items,
        activeProviders: fetched.activeProviders,
        defaultProvider: fetched.defaultProvider,
        message: null,
      })
      setActive((previous) => {
        if (previous !== null) {
          for (let index = 0; index < items.length; index += 1) {
            if (items[index]?.id === previous) return previous
          }
        }
        return items.length === 0 ? null : (items[0]?.id ?? null)
      })
    } catch (error) {
      setList({
        phase: 'error',
        items: [],
        activeProviders: [],
        defaultProvider: null,
        message: messageOf(error),
      })
    }
  }, [props.sessionId])

  const paneLine = useSettingsPanes({ sessionId: props.sessionId })
  const panes = paneLine.panes
  const loadPane = paneLine.loadPane
  const reloadAccounts = paneLine.reloadAccounts
  const reloadConnectors = paneLine.reloadConnectors

  const core = useScreenCore()
  const notice = core.notice
  const noticeScope = core.noticeScope
  const showNotice = core.showNotice

  React.useEffect(
    () => () => {
      noticeScope.clear()
    },
    [noticeScope],
  )

  const actions = useSettingsLogin({
    scope: loginScope,
    sessionId: props.sessionId,
    reloadAccounts,
    loadPane,
    reloadConnectors,
    loadProviders,
    readListItems: () => list.items,
    showNotice,
  })
  const ui = actions.ui
  const setConfirm = actions.setConfirm

  React.useEffect(() => {
    void loadProviders()
    return () => {
      loginScope.stopAll()
    }
  }, [loadProviders])

  React.useEffect(() => {
    if (active === null) return
    if (panes[active] !== undefined) return
    void loadPane(active)
  }, [active, loadPane, panes])

  React.useEffect(() => {
    if (active === null) return
    actions.resumePendingLogin(active, paneOf(panes, active) as SettingsPanePendingLike)
  }, [active, actions.resumePendingLogin, panes])

  const confirmRequest = actions.confirm
  let currentProvider: SettingsProvider | null = null
  for (let index = 0; index < list.items.length; index += 1) {
    const candidate = list.items[index]
    if (candidate !== undefined && candidate.id === active) {
      currentProvider = candidate as SettingsProvider
    }
  }
  const currentPane = active === null ? null : (paneOf(panes, active) as SettingsPaneState)
  const currentUi = active === null ? null : uiOf(ui, active)

  function handleClearCache(): void {
    if (currentProvider === null || currentPane === null || currentPane.status === null) return
    const cache: ProviderCacheStatus = currentPane.status.cache ?? {}
    const providerId = currentProvider.id
    setConfirm({
      title: '清理 ' + currentProvider.displayName + ' 的缓存',
      body:
        '将删除 ' +
        textOf(cache.dir) +
        ' 下的 ' +
        String(cache.entries) +
        ' 个条目（' +
        fmtBytes(cache.bytes) +
        '）。下次取数需重新拉取，其他专家库不受影响。',
      confirmLabel: '清理缓存',
      action: 'clear-cache',
      run: async () => {
        try {
          const body = await postJson(ROUTES.providerCacheClear(providerId), {
            providerId,
            sessionId: props.sessionId,
          })
          showNotice(
            '已清理 ' +
              fmtBytes(cache.bytes) +
              ' 缓存（移除 ' +
              String(body.removedEntries) +
              ' 个条目）。',
          )
          await loadPane(providerId)
        } catch (error) {
          showNotice('清理失败：' + messageOf(error), 'error')
        }
      },
    })
  }

  function handleLogout(item: SettingsAccountItem): void {
    if (currentProvider === null) return
    const providerId = currentProvider.id
    const displayName = currentProvider.displayName
    setConfirm({
      title: '退出 ' + displayName + ' 的账号',
      body: '将删除该专家库账号目录下的登录记录，之后需要重新扫码登录。当前会话的选择不受影响。',
      confirmLabel: '退出登录',
      action: 'logout',
      run: async () => {
        try {
          await postJson(ROUTES.providerAccountsAction(providerId), {
            providerId,
            action: 'remove',
            accountId: item.accountId,
            sessionId: props.sessionId,
          })
          showNotice('已退出登录，请重新登录。')
          await reloadAccounts(providerId)
          await loadPane(providerId)
        } catch (error) {
          showNotice('退出失败：' + messageOf(error), 'error')
        }
      },
    })
  }

  if (list.phase === 'loading') {
    return h(
      'div',
      { className: 'bz-settings' },
      h('h3', { className: 'bz-title' }, '集市设置'),
      h(
        StateBlock,
        { kind: 'loading', title: '正在读取 Provider 栏…' },
        h(Skeleton, { widths: ['w60', 'w80'] }),
      ),
      h(Notice, { notice }),
    )
  }
  if (list.phase === 'error') {
    return h(
      'div',
      { className: 'bz-settings' },
      h('h3', { className: 'bz-title' }, '集市设置'),
      h(
        StateBlock,
        { kind: 'error', title: 'Provider 注册表读取失败' },
        h('p', { className: 'bz-note' }, list.message),
        h(
          'button',
          {
            type: 'button',
            className: 'bz-btn bz-btn--primary bz-btn--sm',
            onClick: () => {
              void loadProviders()
            },
          },
          '重试',
        ),
      ),
      h(Notice, { notice }),
    )
  }
  if (list.items.length === 0) {
    return h(
      'div',
      { className: 'bz-settings' },
      h('h3', { className: 'bz-title' }, '集市设置'),
      h(
        'div',
        { className: 'bz-empty' },
        h('h4', null, '暂无已注册的专家库', ' ', h(Tag, { kind: 'empty' }, '空数据')),
        h(
          'p',
          { className: 'bz-sub' },
          '注册表为空。安装并启用一个 provider 后，Provider 栏会按 displayName 自动出现页签，无需改界面代码。',
        ),
      ),
      h(Notice, { notice }),
    )
  }

  let enabledCount = 0
  for (let countIndex = 0; countIndex < list.items.length; countIndex += 1) {
    if (list.items[countIndex]?.enabled !== false) enabledCount += 1
  }

  const tabs = list.items.map((item) => {
    const pane = paneOf(panes, item.id)
    return h(
      'button',
      {
        key: item.id,
        type: 'button',
        role: 'tab',
        id: 'tab-' + item.id,
        className: 'bz-tab',
        'data-on': active === item.id ? 'true' : 'false',
        'data-error': pane.phase === 'error' ? 'true' : 'false',
        'data-disabled': item.enabled === false ? 'true' : 'false',
        'aria-selected': active === item.id ? 'true' : 'false',
        'aria-controls': 'pane-' + item.id,
        tabIndex: active === item.id ? 0 : -1,
        onClick: () => {
          setActive(item.id)
          setConfirm(null)
        },
      },
      h('span', null, item.displayName),
      pane.phase === 'loading' ? h(Tag, { kind: 'loading' }, '加载中') : null,
      pane.phase === 'error' ? h(Tag, { kind: 'error' }, '出错') : null,
      item.enabled === false ? h(Tag, { kind: 'disabled' }, '已禁用') : null,
    )
  })

  let defaultHint: React.ReactElement | null = null
  const defaultId = textOf(list.defaultProvider)
  if (defaultId !== '' && list.activeProviders.indexOf(defaultId) === -1) {
    let registered = false
    for (let j = 0; j < list.items.length; j += 1) {
      if (list.items[j]?.id === defaultId) registered = true
    }
    if (registered === false) {
      defaultHint = h(
        'p',
        { className: 'bz-error' },
        '默认专家库 ' + defaultId + ' 未注册：已回落为首个已注册的专家库，请修正 defaultProvider。',
      )
    }
  }

  const banner =
    currentProvider === null
      ? null
      : h(
          'div',
          {
            className: 'bz-banner bz-banner--compact',
            'data-enabled': currentProvider.enabled === false ? 'false' : 'true',
          },
          h(
            'div',
            { className: 'bz-banner__meta' },
            h(
              'div',
              { className: 'bz-banner__title' },
              h('span', null, currentProvider.displayName),
              h(
                Tag,
                { kind: currentProvider.enabled === false ? 'disabled' : 'ok' },
                currentProvider.enabled === false ? '已禁用 · 不在会话面板显示' : '已启用',
              ),
            ),
            currentProvider.enabled === false
              ? h(
                  'p',
                  { className: 'bz-banner__desc' },
                  '会话里已做的选择会被冻结保留，重新启用即恢复。',
                )
              : null,
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'bz-switch-pill',
              role: 'switch',
              'aria-checked': currentProvider.enabled === false ? 'false' : 'true',
              'aria-label': '启用 ' + currentProvider.displayName,
              'data-settings-switch': currentProvider.id,
              'data-on': currentProvider.enabled === false ? 'false' : 'true',
              onClick: () => {
                if (currentProvider === null) return
                void actions.toggleProviderEnabled(
                  currentProvider.id,
                  currentProvider.enabled === false,
                )
              },
            },
            h('span', { className: 'bz-switch-track', 'aria-hidden': 'true' }),
            h('span', null, currentProvider.enabled === false ? '已禁用' : '已启用'),
          ),
        )

  return h(
    'div',
    { className: 'bz-settings' },
    h(
      'div',
      { className: 'bz-settings__head' },
      h(
        'div',
        null,
        h('h3', { className: 'bz-title' }, '集市设置'),
        h(
          'p',
          { className: 'bz-sub' },
          '按 Provider 分页管理；当前启用 ' +
            String(enabledCount) +
            ' / ' +
            String(list.items.length) +
            ' 个。',
        ),
      ),
    ),
    h('div', { className: 'bz-tabs', role: 'tablist', 'aria-label': 'Provider 栏' }, tabs),
    defaultHint,
    banner,
    enabledCount === 0
      ? h(
          'div',
          { className: 'bz-inline-alert', role: 'alert' },
          h('span', null, '所有 Provider 都已在设置页禁用：会话面板将显示空态并引导回到本页启用。'),
        )
      : null,
    h(VersionUpdateBlock, { onNotice: showNotice }),
    currentProvider === null || currentPane === null || currentUi === null
      ? null
      : h(SettingsPane, {
          provider: currentProvider,
          pane: currentPane,
          muted: currentProvider.enabled === false,
          ui: currentUi,
          onLogin: () => {
            if (currentProvider === null) return
            void actions.startLogin(currentProvider.id)
          },
          onPoll: () => {
            if (currentProvider === null || currentUi === null) return
            if (currentUi.login === null || currentUi.login === undefined) return
            void actions.pollLogin(currentProvider.id, currentUi.login.loginId)
          },
          onCancelLogin: () => {
            if (currentProvider === null) return
            void actions.cancelLogin(currentProvider.id)
          },
          onRefresh: (item: SettingsAccountItem) => {
            if (currentProvider === null) return
            void actions.refreshAccount(currentProvider.id, item)
          },
          onLogout: (item: SettingsAccountItem) => {
            handleLogout(item)
          },
          onClearCache: () => {
            handleClearCache()
          },
          onAuthorize: (item: SettingsConnectorItem) => {
            if (currentProvider === null) return
            void actions.runConnectorAction(currentProvider.id, item, 'authorize')
          },
          onConnect: (item: SettingsConnectorItem) => {
            if (currentProvider === null) return
            void actions.connectConnectorHere(currentProvider.id, item)
          },
          onRevoke: (item: SettingsConnectorItem) => {
            if (currentProvider === null) return
            const providerId = currentProvider.id
            setConfirm({
              title: '清除连接器授权',
              body: '将断开该连接器并从本机清除令牌；其它会话也会立即失去这组工具，需要时须重新授权。',
              confirmLabel: '清除授权',
              action: 'revoke',
              run: () => actions.runConnectorAction(providerId, item, 'disconnect'),
            })
          },
          onRetry: () => {
            if (currentProvider === null) return
            void loadPane(currentProvider.id)
          },
          onRetryAccounts: () => {
            if (currentProvider === null) return
            void reloadAccounts(currentProvider.id)
          },
          onRetryConnectors: () => {
            if (currentProvider === null) return
            void reloadConnectors(currentProvider.id)
          },
        }),
    h(ThirdPartyMarketsBlock, { onNotice: showNotice }),
    h(Notice, { notice }),
    h(ConnectorAuthDialog, {
      request:
        actions.tokenTarget === null || actions.tokenTarget === undefined
          ? null
          : {
              row: actions.tokenTarget.item,
              phase: 'needs-token',
              credentialLabel: actions.tokenTarget.credentialLabel,
              credentialHelp: actions.tokenTarget.credentialHelp,
              message: actions.tokenTarget.message,
            },
      onCancel: () => {
        actions.setTokenTarget(null)
      },
      onClose: () => {
        actions.setTokenTarget(null)
      },
      onSubmitToken: (token: string) => {
        void actions.submitToken(token)
      },
    }),
    openConfirmDialog(confirmRequest, setConfirm),
  )
}
