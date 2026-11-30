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
      var panesPair = React.useState({})
      var panes = panesPair[0]
      var setPanes = panesPair[1]
      var uiPair = React.useState({})
      var ui = uiPair[0]
      var setUi = uiPair[1]
      var confirmPair = React.useState(null)
      var confirm = confirmPair[0]
      var setConfirm = confirmPair[1]
      var noticePair = React.useState(null)
      var notice = noticePair[0]
      var setNotice = noticePair[1]

      // 设置页的令牌表单：`connect` 回 needsToken 时用它收令牌。与会话面板的
      // `connectorAuth` 分开存——设置页没有会话上下文，两者的 row 形状也不同。
      var tokenTargetPair = React.useState(null)
      var tokenTarget = tokenTargetPair[0]
      var setConnectorTokenTarget = tokenTargetPair[1]

      var patchPane = React.useCallback(function (providerId, patch) {
        setPanes(function (previous) {
          var next = Object.assign({}, previous)
          next[providerId] = Object.assign({}, previous[providerId], patch)
          return next
        })
      }, [])

      var patchUi = React.useCallback(function (providerId, patch) {
        setUi(function (previous) {
          var next = Object.assign({}, previous)
          next[providerId] = Object.assign({}, previous[providerId], patch)
          return next
        })
      }, [])

      var noticeScope = React.useMemo(function () {
        return openNoticeScope(setNotice)
      }, [])
      var showNotice = noticeScope.show
      React.useEffect(
        function () {
          return function () {
            noticeScope.clear()
          }
        },
        [noticeScope],
      )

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

      /**
       * 把 `{groups:[…]}` / `{items:[…]}` 折成「一个 provider 的条目 + 相位」。
       *
       * 分组段返回的组带自己的 status：`undeclared` 是「能力未声明」（不是故障，
       * 页面按能力徽标渲染），只有 `error` 才算这块出错。
       */
      function paneEntries(result) {
        if (result.ok !== true)
          return { phase: 'error', items: [], message: messageOf(result.error) }
        var body = result.body === undefined || result.body === null ? {} : result.body
        var groups = Array.isArray(body.groups) ? body.groups : []
        if (groups.length > 0 && groups[0].status === 'error') {
          return { phase: 'error', items: [], message: messageOf(groups[0].message) }
        }
        if (groups.length > 0 && groups[0].status === 'undeclared') {
          return {
            phase: 'ready',
            items: [],
            undeclared: true,
            message: messageOf(groups[0].message),
          }
        }
        var items = []
        if (groups.length > 0) {
          for (var index = 0; index < groups.length; index += 1) {
            if (Array.isArray(groups[index].items)) items = items.concat(groups[index].items)
          }
        } else if (Array.isArray(body.items)) {
          items = body.items
        }
        // 未完成的登录会话在服务端是进程内状态（`/accounts` 的 `pending`）。前端不接管它，
        // 「设置页关掉再打开」就等于丢掉 loginId：用户在浏览器里扫码成功，却没有任何组件
        // 再去轮询一次，界面永远停在「未认证」。这里把它带出来，由挂载时的 effect 续上。
        var pending =
          groups.length > 0 && Array.isArray(groups[0].pending)
            ? groups[0].pending
            : Array.isArray(body.pending)
              ? body.pending
              : []
        return { phase: 'ready', items: items, pending: pending, message: null }
      }

      var loadPane = React.useCallback(
        async function (providerId) {
          patchPane(providerId, { phase: 'loading', message: null })
          var results = await Promise.all([
            settle(
              getJson(ROUTES.providerStatus(providerId) + queryOf({ sessionId: props.sessionId })),
            ),
            settle(
              getJson(
                ROUTES.providerAccounts(providerId) + queryOf({ sessionId: props.sessionId }),
              ),
            ),
            settle(
              getJson(
                ROUTES.providerConnectors(providerId) + queryOf({ sessionId: props.sessionId }),
              ),
            ),
          ])
          var statusResult = results[0]
          if (statusResult.ok !== true) {
            // 状态是这页的骨架：它失败，页签进错误态（内容不渲染假数据）。
            patchPane(providerId, { phase: 'error', message: messageOf(statusResult.error) })
            return
          }
          patchPane(providerId, {
            phase: 'ready',
            message: null,
            status: statusResult.body,
            accounts: paneEntries(results[1]),
            connectors: paneEntries(results[2]),
          })
        },
        [patchPane, props.sessionId],
      )

      /**
       * 刷新一个面板里的单块（账号 / 连接器）。
       *
       * `loadPane` 是「三块一起取，状态块失败整页进错误态」；这里是「只重取一块」。
       * 两处共用 `paneEntries` 的相位判定，所以同一块数据不会出现两种失败长相
       * ——三份手抄时，改了错误文案只改到一两处，面板上就会同时存在两种错误态。
       *
       * @param {Function} patchPane 面板状态更新函数。
       * @param {string} providerId 目标 provider。
       * @param {string} sessionId 会话 id（连接器的本会话停用是会话级状态）。
       * @param {string} key 面板里的块名：`accounts` / `connectors`。
       * @param {Function} routeOf 取路由的函数（`ROUTES.providerAccounts` 一类）。
       * @returns {Promise<void>}
       */
      function refreshPane(patchPane, providerId, sessionId, key, routeOf) {
        return settle(getJson(routeOf(providerId) + queryOf({ sessionId: sessionId }))).then(
          function (result) {
            var next = {}
            next[key] = paneEntries(result)
            patchPane(providerId, next)
          },
        )
      }

      var reloadAccounts = React.useCallback(
        function (providerId) {
          return refreshPane(
            patchPane,
            providerId,
            props.sessionId,
            'accounts',
            ROUTES.providerAccounts,
          )
        },
        [patchPane, props.sessionId],
      )

      var reloadConnectors = React.useCallback(
        function (providerId) {
          return refreshPane(
            patchPane,
            providerId,
            props.sessionId,
            'connectors',
            ROUTES.providerConnectors,
          )
        },
        [patchPane, props.sessionId],
      )

      var runConnectorAction = React.useCallback(
        async function (providerId, item, action) {
          try {
            var body = await postJson(ROUTES.providerConnectorAction(providerId), {
              providerId: providerId,
              action: action,
              id: item.id,
              sessionId: props.sessionId,
            })
            // 设置页只发两种动作：`authorize`（走 OAuth）与 `remove`（只删授权记录）。
            // 断开（卸挂载 + 删令牌）是会话面板的 `disconnect`，本页不提供——两边
            // 共用一句「已发起授权」会把「清除成功」说成「请继续授权」，所以按动作
            // 逐条给文案，认不出的动作如实报名字而不是假装成功。
            if (action === 'authorize') {
              var authorizeUrl = textOf(body.authorizeUrl)
              if (authorizeUrl !== '') {
                openExternalUrl(authorizeUrl)
                showNotice(
                  textOf(body.message) === ''
                    ? '已在浏览器打开授权页：完成授权后该连接器即可使用。'
                    : textOf(body.message),
                )
              } else {
                showNotice(
                  textOf(body.message) === '' ? '已发起授权，请按提示完成。' : textOf(body.message),
                )
              }
            } else if (action === 'remove') {
              showNotice(
                textOf(body.message) === ''
                  ? '已清除授权：该连接器的工具随即不可用，需要时须重新授权。'
                  : textOf(body.message),
              )
            } else {
              showNotice('已执行「' + action + '」。')
            }
            await reloadConnectors(providerId)
          } catch (error) {
            showNotice(messageOf(error), 'error')
          }
        },
        [props.sessionId, reloadConnectors, showNotice],
      )

      /**
       * 设置页的「连接」：端点已下发到本机、且不需要本机凭据的连接器直接挂进宿主 MCP。
       *
       * 这条通路发的 action 是 `connect`（不是 `authorize`）。豆包的授权页会把令牌交给
       * api.doubao-dev.com，令牌永远不回本机——对能自连的端点走授权只是绕远路。
       * 需要令牌的端点，provider 会回 `needsToken: true`，这里弹同一个令牌表单。
       */
      var connectConnectorHere = React.useCallback(
        async function (providerId, item) {
          try {
            var body = await postJson(ROUTES.providerConnectorAction(providerId), {
              providerId: providerId,
              action: 'connect',
              id: item.id,
              sessionId: props.sessionId,
            })
            if (body.needsToken === true) {
              setConnectorTokenTarget({
                providerId: providerId,
                item: item,
                credentialLabel: textOf(body.credentialLabel),
                credentialHelp: textOf(body.credentialHelp),
                message: textOf(body.message),
              })
              return
            }
            showNotice(
              textOf(body.message) === ''
                ? body.applied === false
                  ? '已连接：配置已写入 profile，重启 DSH 后生效。'
                  : '已连接，连接器已挂进宿主 MCP。'
                : textOf(body.message),
            )
            await reloadConnectors(providerId)
          } catch (error) {
            showNotice(messageOf(error), 'error')
          }
        },
        [props.sessionId, reloadConnectors, showNotice],
      )

      /**
       * 设置页令牌表单的提交：同一个 `connect` 动作带上 token 再发一次。
       *
       * 与 `connectConnectorHere` 的差别只在于多一个 token 字段——provider 侧拿到
       * 令牌后会写进本机凭据库（不写 profile 配置），然后才去挂 MCP server。
       */
      var submitSettingsToken = React.useCallback(
        async function (token) {
          var target = tokenTarget
          if (target === null || target === undefined) return
          try {
            var body = await postJson(ROUTES.providerConnectorAction(target.providerId), {
              providerId: target.providerId,
              action: 'connect',
              id: target.item.id,
              sessionId: props.sessionId,
              token: token,
            })
            setConnectorTokenTarget(null)
            showNotice(
              textOf(body.message) === ''
                ? body.applied === false
                  ? '已连接：配置已写入 profile，重启 DSH 后生效。'
                  : '已连接，连接器已挂进宿主 MCP。'
                : textOf(body.message),
            )
            await reloadConnectors(target.providerId)
          } catch (error) {
            showNotice(messageOf(error), 'error')
          }
        },
        [props.sessionId, reloadConnectors, showNotice, tokenTarget],
      )

      var pollLogin = React.useCallback(
        async function (providerId, loginId) {
          try {
            var body = await postJson(ROUTES.providerAccountsAction(providerId), {
              providerId: providerId,
              action: 'poll',
              loginId: loginId,
              sessionId: props.sessionId,
            })
            var result = body.result === undefined || body.result === null ? {} : body.result
            if (result.done !== true) return
            var failure = pendingLoginError(result)
            if (failure !== null)
              throw httpError(String(failure.code), messageOf(failure.error), failure)
            loginScope.releaseDriven(loginId)
            loginScope.stop(providerId)
            patchUi(providerId, { login: null, busy: null })
            if (typeof result.error === 'string' && result.error !== '') {
              showNotice('登录失败：' + result.error, 'error')
            } else {
              showNotice('登录成功：已保存该专家库的账号。')
            }
            await reloadAccounts(providerId)
            void loadPane(providerId)
          } catch (error) {
            loginScope.releaseDriven(loginId)
            loginScope.stop(providerId)
            patchUi(providerId, { login: null, busy: null })
            showNotice('登录失败：' + messageOf(error), 'error')
          }
        },
        [loadPane, patchUi, props.sessionId, reloadAccounts, showNotice],
      )

      var startLogin = React.useCallback(
        async function (providerId) {
          /*
           * 没有 account 域、但有 `login` 动作的库（豆包）走另一条路：动作是同步阻塞的
           * provider 自定义方法，没有 loginId、没有验证链接、也没有轮询——它自己拉起浏览器
           * 等到用户登录完，直接把 cookie 写进自己的 vault 后返回。所以这里不能走
           * accounts/action，也不能套 loginId 断言，否则用户点「打开浏览器登录」只会拿到
           * 一条「登录申请没有返回 loginId」的假报错。
           */
          var provider = null
          for (var scan = 0; scan < list.items.length; scan += 1) {
            if (list.items[scan].id === providerId) provider = list.items[scan]
          }
          if (hasProviderAction(provider, 'login')) {
            patchUi(providerId, { busy: 'login', notice: null })
            try {
              var direct = await postJson(ROUTES.providerAction(providerId, 'login'), {
                providerId: providerId,
                sessionId: props.sessionId,
              })
              // actions 路由直接回 provider 的返回值，不像 accounts/action 那样套一层
              // `{result}`；两种形状都兼容，免得将来路由改成包裹式就静默丢消息。
              var outcome =
                direct.result !== undefined && direct.result !== null ? direct.result : direct
              if (outcome.code !== undefined)
                throw httpError(String(outcome.code), messageOf(outcome.error), outcome)
              showNotice(
                textOf(outcome.message) === ''
                  ? '登录完成：已保存该专家库的登录态。'
                  : textOf(outcome.message),
              )
              patchUi(providerId, { busy: null })
              await reloadAccounts(providerId)
              await loadPane(providerId)
            } catch (error) {
              patchUi(providerId, { busy: null })
              showNotice('登录没有完成：' + messageOf(error), 'error')
            }
            return
          }
          patchUi(providerId, { busy: 'login', notice: null })
          try {
            var body = await postJson(ROUTES.providerAccountsAction(providerId), {
              providerId: providerId,
              action: 'login',
              sessionId: props.sessionId,
            })
            var result = body.result === undefined || body.result === null ? {} : body.result
            if (result.code !== undefined)
              throw httpError(String(result.code), messageOf(result.error), result)
            if (typeof result.loginId !== 'string' || result.loginId === '') {
              throw httpError(
                'BAZAAR_LOGIN_UNEXPECTED',
                '登录申请没有返回 loginId：' + JSON.stringify(result),
              )
            }
            var verifyUrl = result.verificationUri === undefined ? null : result.verificationUri
            patchUi(providerId, {
              busy: null,
              login: {
                loginId: result.loginId,
                url: verifyUrl,
                region: result.region,
              },
            })
            if (verifyUrl !== null) openExternalUrl(verifyUrl)
            loginScope.markDriven(result.loginId, providerId)
            loginScope.start(
              providerId,
              function () {
                void pollLogin(providerId, result.loginId)
              },
              1500,
            )
          } catch (error) {
            patchUi(providerId, { busy: null })
            showNotice('登录没有发起：' + messageOf(error), 'error')
          }
        },
        [list.items, loadPane, patchUi, pollLogin, props.sessionId, reloadAccounts, showNotice],
      )

      var refreshAccount = React.useCallback(
        async function (providerId, item) {
          patchUi(providerId, { busy: 'refresh' })
          try {
            await postJson(ROUTES.providerAccountsAction(providerId), {
              providerId: providerId,
              action: 'refresh',
              accountId: item === undefined || item === null ? undefined : item.accountId,
              sessionId: props.sessionId,
            })
            showNotice('已刷新市场认证凭证。')
            await reloadAccounts(providerId)
            await loadPane(providerId)
          } catch (error) {
            showNotice('刷新失败：' + messageOf(error), 'error')
          } finally {
            patchUi(providerId, { busy: null })
          }
        },
        [loadPane, patchUi, props.sessionId, reloadAccounts, showNotice],
      )

      var cancelLogin = React.useCallback(
        async function (providerId) {
          var state = uiOf(ui, providerId)
          var login = state.login
          loginScope.stop(providerId)
          patchUi(providerId, { login: null, busy: null })
          if (login === undefined || login === null) return
          try {
            await postJson(ROUTES.providerAccountsAction(providerId), {
              providerId: providerId,
              action: 'cancel',
              loginId: login.loginId,
              sessionId: props.sessionId,
            })
            showNotice('已取消这次登录申请。')
          } catch (error) {
            showNotice('取消失败：' + messageOf(error), 'error')
          }
        },
        [patchUi, props.sessionId, showNotice, ui],
      )

      /** 全局启用/禁用：整台机器上这家库到底出不出现在界面里。 */
      var toggleProviderEnabled = React.useCallback(
        async function (providerId, enabled) {
          try {
            await postJson(ROUTES.providerEnabled(providerId), {
              providerId: providerId,
              enabled: enabled,
            })
            showNotice(
              enabled === true
                ? '已启用该 Provider：它会在会话面板与完整面板中出现。'
                : '已禁用该 Provider：它的专家、技能与连接器不再出现在会话面板与完整面板。',
            )
            await loadProviders()
          } catch (error) {
            showNotice('切换失败：' + messageOf(error), 'error')
          }
        },
        [loadProviders, showNotice],
      )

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

      // 等待中的授权要能跨重挂活下来：`/accounts` 的 `pending` 是服务端的进程内状态，
      // 前端只丢了 loginId，「关掉设置页再打开」就等于放弃这次轮询——用户在浏览器里
      // 扫码成功，界面却永远停在未认证。这里按服务端的 pending 续上轮询定时器，
      // 只补「本 provider 还没有等待态」的那一家，不覆盖用户刚发起的登录。
      React.useEffect(
        function () {
          if (active === null) return
          var pane = paneOf(panes, active)
          if (pane === null || pane === undefined) return
          // patchPane 是浅合并：先设过 status 但还没设过 accounts 的 pane，`accounts`
          // 会是 undefined 而不是 null，两者都要挡住。
          if (pane.accounts === null || pane.accounts === undefined) return
          var pending = Array.isArray(pane.accounts.pending) ? pane.accounts.pending : []
          if (pending.length === 0) return
          var existing = uiOf(ui, active).login
          if (existing !== null && existing !== undefined && textOf(existing.loginId) !== '') return
          var target = pending[0]
          if (textOf(target.loginId) === '') return
          // 本页面已经在驱动这一条就不再续（重挂会把 effect 再跑一遍）。
          if (loginScope.isDriven(target.loginId) === true) return
          loginScope.markDriven(target.loginId, active)
          patchUi(active, { login: { loginId: target.loginId, url: null, region: target.region } })
          loginScope.start(
            active,
            function () {
              void pollLogin(active, target.loginId)
            },
            1500,
          )
        },
        [active, panes, patchUi, pollLogin, ui],
      )

      var confirmRequest = confirm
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
                    void toggleProviderEnabled(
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
                void startLogin(currentProvider.id)
              },
              onPoll: function () {
                if (currentProvider === null || currentUi === null) return
                if (currentUi.login === null || currentUi.login === undefined) return
                void pollLogin(currentProvider.id, currentUi.login.loginId)
              },
              onCancelLogin: function () {
                if (currentProvider === null) return
                void cancelLogin(currentProvider.id)
              },
              onRefresh: function (item) {
                if (currentProvider === null) return
                void refreshAccount(currentProvider.id, item)
              },
              onLogout: function (item) {
                handleLogout(item)
              },
              onClearCache: function () {
                handleClearCache()
              },
              onAuthorize: function (item) {
                if (currentProvider === null) return
                void runConnectorAction(currentProvider.id, item, 'authorize')
              },
              onConnect: function (item) {
                // 设置页不挂会话，但仍要走同一条 connect 通路：端点已下发、且不需要
                // 本机凭据的连接器，在这里就能直接挂进宿主 MCP，不必绕豆包 OAuth。
                if (currentProvider === null) return
                void connectConnectorHere(currentProvider.id, item)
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
                    return runConnectorAction(providerId, item, 'remove')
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
            tokenTarget === null || tokenTarget === undefined
              ? null
              : {
                  row: tokenTarget.item,
                  phase: 'needs-token',
                  credentialLabel: tokenTarget.credentialLabel,
                  credentialHelp: tokenTarget.credentialHelp,
                  message: tokenTarget.message,
                },
          onCancel: function () {
            setConnectorTokenTarget(null)
          },
          onClose: function () {
            setConnectorTokenTarget(null)
          },
          onSubmitToken: function (token) {
            void submitSettingsToken(token)
          },
        }),
        h(ConfirmDialog, {
          request: confirmRequest,
          onCancel: function () {
            setConfirm(null)
          },
          onConfirm: function () {
            var request = confirmRequest
            setConfirm(null)
            if (request === null || request === undefined) return
            if (typeof request.run === 'function') void request.run()
          },
        }),
      )
    }

