    /**
     * 设置页的「版本与更新」区块：进入页面即查 GitHub latest Release，
     * 有新版本显示卡片与「立即更新」按钮（危险操作，走二次确认）。
     * 检查只读、安装才写；两者状态分开，检查失败不该把整页拖进错误态。
     */
    function VersionUpdateBlock(props) {
      var infoPair = React.useState({ phase: 'loading', data: null, message: null })
      var info = infoPair[0]
      var setInfo = infoPair[1]
      var busyPair = React.useState(false)
      var busy = busyPair[0]
      var setBusy = busyPair[1]
      var confirmPair = React.useState(false)
      var confirm = confirmPair[0]
      var setConfirm = confirmPair[1]

      var loadUpdate = React.useCallback(async function () {
        setInfo({ phase: 'loading', data: null, message: null })
        try {
          var body = await getJson(ROUTES.update)
          setInfo({
            phase: 'ready',
            data: body.update === undefined || body.update === null ? {} : body.update,
            message: typeof body.error === 'string' ? body.error : null,
          })
        } catch (error) {
          setInfo({ phase: 'error', data: null, message: messageOf(error) })
        }
      }, [])

      React.useEffect(
        function () {
          void loadUpdate()
        },
        [loadUpdate],
      )

      var data = info.data === null ? {} : info.data
      var available = data.updateAvailable === true
      return h(
        'section',
        { className: 'bz-update', 'aria-label': '版本与更新' },
        h('h3', { className: 'bz-update__title' }, '版本与更新'),
        info.phase === 'loading'
          ? h(
              StateBlock,
              { kind: 'loading', title: '正在检查最新版本…' },
              h(Skeleton, { widths: ['w60'] }),
            )
          : null,
        info.phase === 'error'
          ? h(
              StateBlock,
              { kind: 'error', title: '版本检查失败' },
              h('p', { className: 'bz-note' }, info.message),
              h(
                'button',
                {
                  type: 'button',
                  className: 'bz-btn bz-btn--sm',
                  onClick: function () {
                    void loadUpdate()
                  },
                },
                '重试',
              ),
            )
          : null,
        info.phase === 'ready'
          ? h(
              'div',
              null,
              h(
                'p',
                { className: 'bz-note', role: 'status' },
                '当前版本 v' +
                  String(data.currentVersion === undefined ? '未知' : data.currentVersion) +
                  '；最新版本 ' +
                  (data.latestVersion ? 'v' + data.latestVersion : '未知') +
                  '。',
              ),
              data.message !== undefined && data.message !== null
                ? h('p', { className: 'bz-note' }, data.message)
                : null,
              available
                ? h(
                    'div',
                    { className: 'bz-update__card' },
                    h(
                      'p',
                      { className: 'bz-note' },
                      '发现新版本 v' +
                        String(data.latestVersion) +
                        '。更新会下载官方安装包、备份当前版本后覆盖，需重启 DSH 生效。',
                    ),
                    confirm === false
                      ? h(
                          'button',
                          {
                            type: 'button',
                            className: 'bz-btn bz-btn--primary bz-btn--sm',
                            'data-update-confirm': 'true',
                            onClick: function () {
                              setConfirm(true)
                            },
                          },
                          '立即更新',
                        )
                      : h(
                          'span',
                          { className: 'bz-update__confirm' },
                          h('span', null, '确认更新到 v' + String(data.latestVersion) + '？'),
                          h(
                            'button',
                            {
                              type: 'button',
                              className: 'bz-btn bz-btn--primary bz-btn--sm',
                              'data-update-apply': 'true',
                              disabled: busy === true,
                              onClick: async function () {
                                setBusy(true)
                                try {
                                  var result = await postJson(ROUTES.updateAction, {})
                                  var text = textOf(result?.message) || '已提交更新。'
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
                              onClick: function () {
                                setConfirm(false)
                              },
                            },
                            '取消',
                          ),
                        ),
                  )
                : h(Tag, { kind: 'ok' }, '已是最新版本'),
            )
          : null,
      )
    }

    /**
     * 屏 A 容器：Provider 栏（一 provider 一页签）+ 全局启用/禁用联动 + 每页签四块卡片。
     *
     * 加载状态按 providerId 分键存放（`panes`），所以「切页签」只是换渲染对象，
     * 不会把别的 provider 的 loading/error 状态一起重置。
     */
    /**
     * 设置页自己的定时器作用域。
     *
     * 卸载清理只停本作用域登记的表项。此前这里遍历的是模块级共享表 `timers`，
     * 于是设置页一卸载就顺手停掉了胶囊/面板正在跑的授权与登录轮询——用户扫完码
     * 永远等不到结果，而面板那边看不出任何异常（详见 `openTimerScope` 的注释）。
     */
    var loginScope = openTimerScope('login:')

    function SettingsScreen(props) {
      var listPair = React.useState({
        phase: 'loading',
        items: [],
        activeProviders: [],
        defaultProvider: null,
        message: null,
      })
      var list = listPair[0]
      var setList = listPair[1]
      var activePair = React.useState(null)
      var active = activePair[0]
      var setActive = activePair[1]
      var loadProviders = React.useCallback(
        async function () {
          setList(function (previous) {
            return Object.assign({}, previous, { phase: 'loading', message: null })
          })
          try {
            var fetched = await fetchProviders(props.sessionId)
            var items = fetched.items
            setList({
              phase: 'ready',
              items: items,
              activeProviders: fetched.activeProviders,
              defaultProvider: fetched.defaultProvider,
              message: null,
            })
            setActive(function (previous) {
              if (previous !== null) {
                for (var index = 0; index < items.length; index += 1) {
                  if (items[index].id === previous) return previous
                }
              }
              return items.length === 0 ? null : items[0].id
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
        },
        [props.sessionId],
      )

      // 面板取数线收进 useSettingsPanes（v1.2.75）：panes state、patchPane、
      // loadPane（三块一起取）与 reloadAccounts/reloadConnectors（单块重取）。
      var paneLine = useSettingsPanes({ sessionId: props.sessionId })
      var panes = paneLine.panes
      var loadPane = paneLine.loadPane
      var reloadAccounts = paneLine.reloadAccounts
      var reloadConnectors = paneLine.reloadConnectors
      // 提示条三件套（notice / noticeScope / showNotice）也归 `useScreenCore`
      // （第二十刀）：与两屏同一份实现，本屏不再自建 `openNoticeScope`。
      var core = useScreenCore()
      var notice = core.notice
      var noticeScope = core.noticeScope
      var showNotice = core.showNotice
      React.useEffect(
        function () {
          return function () {
            noticeScope.clear()
          }
        },
        [noticeScope],
      )
      // 动作线收进 useSettingsLogin（v1.2.76）：ui/confirm/tokenTarget 三份 state
      // 与七段动作（连接器动作 / 本页连接 / 令牌提交 / 登录轮询 / 发起登录 /
      // 刷新凭证 / 取消登录）、全局启用开关与 pending 续轮询。
      var actions = useSettingsLogin({
        scope: loginScope,
        sessionId: props.sessionId,
        reloadAccounts: reloadAccounts,
        loadPane: loadPane,
        reloadConnectors: reloadConnectors,
        loadProviders: loadProviders,
        readListItems: function () {
          return list.items
        },
        showNotice: showNotice,
      })
      var ui = actions.ui
      var setConfirm = actions.setConfirm

      React.useEffect(
        function () {
          void loadProviders()
          return function () {
            loginScope.stopAll()
          }
        },
        [loadProviders],
      )

      React.useEffect(
        function () {
          if (active === null) return
          if (panes[active] !== undefined) return
          void loadPane(active)
        },
        [active, loadPane, panes],
      )

      // 等待中的授权要能跨重挂活下来（判据收进 hook 的 `resumePendingLogin`）：
      // `/accounts` 的 `pending` 是服务端的进程内状态，前端只丢了 loginId，「关掉
      // 设置页再打开」就等于放弃这次轮询——按服务端的 pending 续上轮询定时器。
      // effect 只剩页签守卫；`panes` / `ui` 的读取都在 hook 内经 ref 判。
      React.useEffect(
        function () {
          if (active === null) return
          actions.resumePendingLogin(active, paneOf(panes, active))
        },
        [active, actions.resumePendingLogin, panes],
      )

      var confirmRequest = actions.confirm
      var currentProvider = null
      for (var index = 0; index < list.items.length; index += 1) {
        if (list.items[index].id === active) currentProvider = list.items[index]
      }
      var currentPane = active === null ? null : paneOf(panes, active)
      var currentUi = active === null ? null : uiOf(ui, active)

      function requestConfirm(request) {
        setConfirm(request)
      }

      function handleClearCache() {
        if (currentProvider === null || currentPane === null || currentPane.status === null) return
        var cache = currentPane.status.cache
        var providerId = currentProvider.id
        requestConfirm({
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
          run: async function () {
            try {
              var body = await postJson(ROUTES.providerCacheClear(providerId), {
                providerId: providerId,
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

      function handleLogout(item) {
        if (currentProvider === null) return
        var providerId = currentProvider.id
        var displayName = currentProvider.displayName
        requestConfirm({
          title: '退出 ' + displayName + ' 的账号',
          body: '将删除该专家库账号目录下的登录记录，之后需要重新扫码登录。当前会话的选择不受影响。',
          confirmLabel: '退出登录',
          action: 'logout',
          run: async function () {
            try {
              await postJson(ROUTES.providerAccountsAction(providerId), {
                providerId: providerId,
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
          h(Notice, { notice: notice }),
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
                onClick: function () {
                  void loadProviders()
                },
              },
              '重试',
            ),
          ),
          h(Notice, { notice: notice }),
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
          h(Notice, { notice: notice }),
        )
      }
      var enabledCount = 0
      for (var countIndex = 0; countIndex < list.items.length; countIndex += 1) {
        if (list.items[countIndex].enabled !== false) enabledCount += 1
      }
      var tabs = list.items.map(function (item) {
        var pane = paneOf(panes, item.id)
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
            onClick: function () {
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
      var defaultHint = null
      var defaultId = textOf(list.defaultProvider)
      if (defaultId !== '' && list.activeProviders.indexOf(defaultId) === -1) {
        var registered = false
        for (var j = 0; j < list.items.length; j += 1) {
          if (list.items[j].id === defaultId) registered = true
        }
        if (registered === false) {
          defaultHint = h(
            'p',
            { className: 'bz-error' },
            '默认专家库 ' +
              defaultId +
              ' 未注册：已回落为首个已注册的专家库，请修正 defaultProvider。',
          )
        }
      }
      var banner =
        currentProvider === null
          ? null
          : h(
              'div',
              {
                className: 'bz-banner',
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
                    'span',
                    { className: 'bz-tag bz-mono', 'data-kind': 'muted' },
                    currentProvider.id,
                  ),
                  h(
                    Tag,
                    { kind: currentProvider.enabled === false ? 'disabled' : 'ok' },
                    currentProvider.enabled === false
                      ? '已禁用 · 不在会话面板显示'
                      : '已启用 · 在会话面板显示',
                  ),
                ),
                h(
                  'p',
                  { className: 'bz-banner__desc' },
                  '已声明：' +
                    declaredList(currentProvider.capabilities) +
                    '。禁用后该 Provider 的专家、技能与连接器不进入会话面板与完整面板；会话里已做的选择会被冻结保留，重新启用即恢复。',
                ),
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
                  onClick: function () {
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
              '配色跟随 DSH 宿主主题自动适配深浅色；以下按 Provider 分页管理。当前启用 ' +
                String(enabledCount) +
                ' / ' +
                String(list.items.length) +
                ' 个 Provider。',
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
              h(
                'span',
                null,
                '所有 Provider 都已在设置页禁用：会话面板将显示空态并引导回到本页启用。',
              ),
            )
          : null,
        h(VersionUpdateBlock, { onNotice: showNotice }),
        currentProvider === null
          ? null
          : h(SettingsPane, {
              provider: currentProvider,
              pane: currentPane,
              muted: currentProvider.enabled === false,
              ui: currentUi,
              onLogin: function () {
                if (currentProvider === null) return
                void actions.startLogin(currentProvider.id)
              },
              onPoll: function () {
                if (currentProvider === null || currentUi === null) return
                if (currentUi.login === null || currentUi.login === undefined) return
                void actions.pollLogin(currentProvider.id, currentUi.login.loginId)
              },
              onCancelLogin: function () {
                if (currentProvider === null) return
                void actions.cancelLogin(currentProvider.id)
              },
              onRefresh: function (item) {
                if (currentProvider === null) return
                void actions.refreshAccount(currentProvider.id, item)
              },
              onLogout: function (item) {
                handleLogout(item)
              },
              onClearCache: function () {
                handleClearCache()
              },
              onAuthorize: function (item) {
                if (currentProvider === null) return
                void actions.runConnectorAction(currentProvider.id, item, 'authorize')
              },
              onConnect: function (item) {
                // 设置页不挂会话，但仍要走同一条 connect 通路：端点已下发、且不需要
                // 本机凭据的连接器，在这里就能直接挂进宿主 MCP，不必绕豆包 OAuth。
                if (currentProvider === null) return
                void actions.connectConnectorHere(currentProvider.id, item)
              },
              onRevoke: function (item) {
                if (currentProvider === null) return
                var providerId = currentProvider.id
                requestConfirm({
                  title: '清除连接器授权',
                  body: '将移除该连接器的授权记录，其工具随即不可用；需要时须重新授权。',
                  confirmLabel: '移除授权',
                  action: 'revoke',
                  run: function () {
                    return actions.runConnectorAction(providerId, item, 'remove')
                  },
                })
              },
              onRetry: function () {
                if (currentProvider === null) return
                void loadPane(currentProvider.id)
              },
              onRetryAccounts: function () {
                if (currentProvider === null) return
                void reloadAccounts(currentProvider.id)
              },
              onRetryConnectors: function () {
                if (currentProvider === null) return
                void reloadConnectors(currentProvider.id)
              },
            }),
        h(Notice, { notice: notice }),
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
          onCancel: function () {
            actions.setTokenTarget(null)
          },
          onClose: function () {
            actions.setTokenTarget(null)
          },
          onSubmitToken: function (token) {
            void actions.submitToken(token)
          },
        }),
        openConfirmDialog(confirmRequest, setConfirm),
      )
    }

