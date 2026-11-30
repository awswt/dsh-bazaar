    // ── 屏 B：完整面板（工作台）──────────────────────────────────────────────

    /**
     * 完整面板：多 provider 并列的工作台。
     *
     * 三个域页签（专家 / 技能 / 连接器）共用同一份 provider 开关组；开关写的是
     * **本会话**的活跃集（`providers/active`），不是设置页的全局开关——后者只在屏 A 拨。
     */
    /**
     * 面板自己的定时器作用域（登录续跑 + 连接器授权轮询）。
     *
     * 卸载时只停这里登记的表项。键前缀不再散落在每个调用点：键由作用域拼、停也由
     * 作用域停，跨屏误停从「靠自觉」变成「接口上做不到」。连接器授权的键原本以
     * `connector-auth:panel:` 为前缀，现在统一挂在 `inline-panel:` 作用域下的
     * `connector-auth:` 子键——作用域只认自己的前缀，一个 stopAll 就够。
     */
    var panelScope = openTimerScope('inline-panel:')

    function SessionPanel(props) {
      var providersPair = React.useState({
        phase: 'loading',
        items: [],
        activeProviders: [],
        message: null,
      })
      var providers = providersPair[0]
      var setProviders = providersPair[1]
      var panelPair = React.useState({ phase: 'loading', data: null, message: null })
      var panel = panelPair[0]
      var setPanel = panelPair[1]
      var tabPair = React.useState(props.initialTab === undefined ? 'expert' : props.initialTab)
      var tab = tabPair[0]
      var setTab = tabPair[1]
      var queryPair = React.useState('')
      var query = queryPair[0]
      var setQuery = queryPair[1]
      // 分类与搜索都只在本地筛（`filterRows`），不发新请求：面板是即时过滤的，
      // 每敲一个字都回一趟服务端会让「多库并列」变成一串互相打断的请求。
      var categoryPair = React.useState('')
      var category = categoryPair[0]
      var setCategory = categoryPair[1]
      var domainPair = React.useState({ phase: 'loading', groups: [], message: null })
      var domain = domainPair[0]
      var setDomain = domainPair[1]
      var disabledPair = React.useState([])
      var disabledConnectors = disabledPair[0]
      var setDisabledConnectors = disabledPair[1]
      var busyPair = React.useState(null)
      var busy = busyPair[0]
      var setBusy = busyPair[1]
      var noticePair = React.useState(null)
      var notice = noticePair[0]
      var setNotice = noticePair[1]
      var tickPair = React.useState(0)
      var tick = tickPair[0]
      var setTick = tickPair[1]
      var loadingMorePair = React.useState(false)
      var loadingMore = loadingMorePair[0]
      var setLoadingMore = loadingMorePair[1]
      var inlineAuthPair = React.useState({})
      var inlineAuth = inlineAuthPair[0]
      var setInlineAuth = inlineAuthPair[1]
      var connectorAuthPair = React.useState(null)
      var connectorAuth = connectorAuthPair[0]
      var setConnectorAuth = connectorAuthPair[1]
      var searchTimerRef = React.useRef(null)
      var noticeTimerRef = React.useRef(null)
      var autoActivatedRef = React.useRef(false)
      var domainRef = React.useRef(domain)
      domainRef.current = domain
      var inlineAuthRef = React.useRef(inlineAuth)
      inlineAuthRef.current = inlineAuth
      var connectorAuthRef = React.useRef(connectorAuth)
      connectorAuthRef.current = connectorAuth

      var showNotice = React.useCallback(function (text, kind) {
        if (noticeTimerRef.current !== null) {
          clearTimeout(noticeTimerRef.current)
          noticeTimerRef.current = null
        }
        setNotice({ text: text, kind: kind === undefined ? 'ok' : kind })
        var timer = setTimeout(function () {
          noticeTimerRef.current = null
          setNotice(null)
        }, 3500)
        if (timer !== null && typeof timer === 'object' && typeof timer.unref === 'function') {
          timer.unref()
        }
        noticeTimerRef.current = timer
      }, [])

      var activeKey =
        (Array.isArray(providers.activeProviders) ? providers.activeProviders.join(',') : '') +
        '#' +
        String(tick)

      var loadProviders = React.useCallback(
        async function () {
          try {
            var body = await getJson(ROUTES.providers + queryOf({ sessionId: props.sessionId }))
            var items = Array.isArray(body.items) ? body.items : []
            var activeList = Array.isArray(body.activeProviders) ? body.activeProviders : []
            setProviders({
              phase: 'ready',
              items: items,
              activeProviders: activeList,
              message: null,
            })
            if (
              body.initialized === false &&
              activeList.length === 0 &&
              textOf(props.sessionId) !== '' &&
              autoActivatedRef.current !== true
            ) {
              var autoIds = items
                .filter(function (item) {
                  return item.enabled !== false
                })
                .map(function (item) {
                  return item.id
                })
              if (autoIds.length > 0) {
                autoActivatedRef.current = true
                try {
                  await postJson(ROUTES.providersActive, {
                    sessionId: props.sessionId,
                    activeProviders: autoIds,
                  })
                  setProviders({
                    phase: 'ready',
                    items: items,
                    activeProviders: autoIds.slice(),
                    message: null,
                  })
                  setTick(function (previous) {
                    return previous + 1
                  })
                } catch (err) {
                  void err
                }
              }
            }
          } catch (error) {
            setProviders({
              phase: 'error',
              items: [],
              activeProviders: [],
              message: messageOf(error),
            })
          }
        },
        [props.sessionId],
      )

      var loadPanel = React.useCallback(
        async function () {
          try {
            var body = await getJson(ROUTES.state + queryOf({ sessionId: props.sessionId }))
            var payload = body.state === undefined ? body : body.state
            setPanel({ phase: 'ready', data: payload, message: null })
            if (typeof props.onStateChange === 'function') props.onStateChange(payload)
          } catch (error) {
            setPanel({ phase: 'error', data: null, message: messageOf(error) })
          }
        },
        [props.sessionId, props.onStateChange],
      )

      var runRemoteSearch = React.useCallback(
        async function (nextQuery, nextCategory) {
          var ids = Array.isArray(providers.activeProviders) ? providers.activeProviders : []
          if (ids.length === 0) return
          setDomain(function (previous) {
            return Object.assign({}, previous, { phase: 'loading', message: null })
          })
          try {
            var result = await fetchDomain(tab, props.sessionId, ids, {
              query: nextQuery,
              categoryId: nextCategory,
              page: 1,
            })
            setDomain(result)
          } catch (error) {
            setDomain({ phase: 'error', groups: [], message: messageOf(error) })
          }
        },
        [props.sessionId, providers.activeProviders, tab],
      )

      var loadMore = React.useCallback(
        async function () {
          var ids = Array.isArray(providers.activeProviders) ? providers.activeProviders : []
          var current = domainRef.current
          if (ids.length === 0 || current.hasMore !== true || loadingMore === true) return
          setLoadingMore(true)
          try {
            var nextPage = (Number(current.page) || 1) + 1
            var result = await fetchDomain(tab, props.sessionId, ids, {
              query: textOf(current.remoteQuery),
              categoryId: textOf(current.remoteCategory),
              page: nextPage,
            })
            setDomain(function (previous) {
              return {
                phase: 'ready',
                groups: mergeDomainGroups(previous.groups, result.groups),
                hasMore: result.hasMore,
                page: nextPage,
                total: result.total,
                remoteQuery: result.remoteQuery,
                remoteCategory: result.remoteCategory,
                message: null,
              }
            })
          } catch (error) {
            showNotice('加载更多失败：' + messageOf(error), 'error')
          } finally {
            setLoadingMore(false)
          }
        },
        [loadingMore, props.sessionId, providers.activeProviders, showNotice, tab],
      )

      var patchInlineAuth = React.useCallback(function (providerId, nextVal) {
        setInlineAuth(function (previous) {
          var next = Object.assign({}, previous)
          if (nextVal === null) delete next[providerId]
          else next[providerId] = Object.assign({}, previous[providerId], nextVal)
          return next
        })
      }, [])

      var pollInlineAuth = React.useCallback(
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
            panelScope.releaseDriven(loginId)
            panelScope.stop('inline-auth:' + providerId)
            patchInlineAuth(providerId, null)
            if (typeof result.error === 'string' && result.error !== '') {
              showNotice('认证失败：' + result.error, 'error')
            } else {
              showNotice('市场认证成功，已自动加载最新数据。')
              setTick(function (previous) {
                return previous + 1
              })
            }
          } catch (error) {
            panelScope.releaseDriven(loginId)
            panelScope.stop('inline-auth:' + providerId)
            patchInlineAuth(providerId, null)
            showNotice('认证失败：' + messageOf(error), 'error')
          }
        },
        [patchInlineAuth, props.sessionId, showNotice],
      )

      var startInlineAuth = React.useCallback(
        async function (providerId) {
          // 没有 account 域、但有 `login` 动作的库（豆包）：动作自己拉起浏览器、同步等到
          // 用户登录完成再返回，没有 loginId 也就没有轮询。走 accounts/action 只会拿到
          // 「认证请求未返回 loginId」这条假报错，所以先按动作表分流。
          if (hasProviderAction(providerById(providers.items, providerId), 'login')) {
            patchInlineAuth(providerId, { busy: true })
            try {
              var direct = await postJson(ROUTES.providerAction(providerId, 'login'), {
                providerId: providerId,
                sessionId: props.sessionId,
              })
              var outcome =
                direct.result !== undefined && direct.result !== null ? direct.result : direct
              if (outcome.code !== undefined)
                throw httpError(String(outcome.code), messageOf(outcome.error), outcome)
              patchInlineAuth(providerId, null)
              showNotice(
                textOf(outcome.message) === ''
                  ? '登录完成：已保存该专家库的登录态。'
                  : textOf(outcome.message),
              )
              setTick(function (previous) {
                return previous + 1
              })
            } catch (error) {
              patchInlineAuth(providerId, null)
              showNotice('登录没有完成：' + messageOf(error), 'error')
            }
            return
          }
          patchInlineAuth(providerId, { busy: true })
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
                '认证请求未返回 loginId：' + JSON.stringify(result),
              )
            }
            var verifyUrl = result.verificationUri === undefined ? null : result.verificationUri
            patchInlineAuth(providerId, {
              busy: false,
              loginId: result.loginId,
              url: verifyUrl,
            })
            if (verifyUrl !== null) openExternalUrl(verifyUrl)
            panelScope.markDriven(result.loginId, 'inline-auth:' + providerId)
            panelScope.start(
              'inline-auth:' + providerId,
              function () {
                void pollInlineAuth(providerId, result.loginId)
              },
              1500,
            )
          } catch (error) {
            patchInlineAuth(providerId, null)
            showNotice('未能发起认证：' + messageOf(error), 'error')
          }
        },
        [patchInlineAuth, pollInlineAuth, props.sessionId, showNotice],
      )

      var cancelInlineAuth = React.useCallback(
        async function (providerId) {
          var current = inlineAuthRef.current[providerId]
          panelScope.stop('inline-auth:' + providerId)
          patchInlineAuth(providerId, null)
          if (current === undefined || current === null || textOf(current.loginId) === '') return
          try {
            await postJson(ROUTES.providerAccountsAction(providerId), {
              providerId: providerId,
              action: 'cancel',
              loginId: current.loginId,
              sessionId: props.sessionId,
            })
          } catch (error) {
            void error
          }
        },
        [patchInlineAuth, props.sessionId],
      )

      React.useEffect(function () {
        return function () {
          panelScope.stopAll()
          if (searchTimerRef.current !== null) {
            clearTimeout(searchTimerRef.current)
            searchTimerRef.current = null
          }
          if (noticeTimerRef.current !== null) {
            clearTimeout(noticeTimerRef.current)
            noticeTimerRef.current = null
          }
        }
      }, [])

      React.useEffect(
        function () {
          void loadProviders()
        },
        [loadProviders],
      )

      React.useEffect(
        function () {
          void loadPanel()
        },
        [loadPanel, tick],
      )

      React.useEffect(
        function () {
          if (providers.phase !== 'ready') return undefined
          var ids = Array.isArray(providers.activeProviders) ? providers.activeProviders : []
          if (ids.length === 0) {
            setDomain({
              phase: 'ready',
              groups: [],
              hasMore: false,
              page: 1,
              total: 0,
              message: null,
            })
            return undefined
          }
          var cancelled = false
          setDomain({
            phase: 'loading',
            groups: [],
            hasMore: false,
            page: 1,
            total: 0,
            message: null,
          })
          fetchDomain(tab, props.sessionId, ids).then(
            function (result) {
              if (cancelled === true) return
              setDomain(result)
              var first = result.groups.length > 0 ? result.groups[0] : null
              if (tab === 'connector' && first !== null && Array.isArray(first.disabled)) {
                setDisabledConnectors(first.disabled.slice())
              }
            },
            function (error) {
              if (cancelled === true) return
              setDomain({
                phase: 'error',
                groups: [],
                hasMore: false,
                page: 1,
                total: 0,
                message: messageOf(error),
              })
            },
          )
          return function () {
            cancelled = true
          }
        },
        [activeKey, props.sessionId, tab, providers.phase, providers.activeProviders],
      )

      /**
       * 只重发一家库：把 `fetchDomain` 限定成单 provider（它会带上 `provider` 参数），
       * 回来只替换那一组，其余分组原样保留。这样重试不会把正常库一起卷进来重刷，
       * 也就不会让已经显示好的条目闪一下再回来。
       */
      var retryGroup = React.useCallback(
        async function (providerId) {
          setDomain(function (previous) {
            return { phase: 'loading', groups: previous.groups, message: null }
          })
          try {
            var result = await fetchDomain(tab, props.sessionId, [providerId])
            setDomain(function (previous) {
              var merged = previous.groups.slice()
              for (var index = 0; index < result.groups.length; index += 1) {
                var next = result.groups[index]
                var at = -1
                for (var cursor = 0; cursor < merged.length; cursor += 1) {
                  if (merged[cursor].providerId === next.providerId) at = cursor
                }
                if (at === -1) merged.push(next)
                else merged[at] = next
              }
              return { phase: 'ready', groups: merged, message: null }
            })
          } catch (error) {
            showNotice('重试失败：' + messageOf(error), 'error')
          }
        },
        [props.sessionId, showNotice, tab],
      )

      /** 授权成功后只刷连接器这一域：行状态从「需授权」翻到「已连接」就在这里发生。 */
      var refreshConnectorDomain = React.useCallback(
        async function () {
          var ids = Array.isArray(providers.activeProviders) ? providers.activeProviders : []
          if (ids.length === 0) return
          try {
            var result = await fetchDomain('connector', props.sessionId, ids)
            setDomain(result)
            var first = result.groups.length > 0 ? result.groups[0] : null
            if (first !== null && Array.isArray(first.disabled)) {
              setDisabledConnectors(first.disabled.slice())
            }
          } catch (error) {
            void error
          }
        },
        [props.sessionId, providers.activeProviders],
      )

      var applyActive = React.useCallback(
        async function (nextIds) {
          try {
            await postJson(ROUTES.providersActive, {
              sessionId: props.sessionId,
              activeProviders: nextIds,
            })
            // 写成功后立刻本地回填：开关与卡片都读 `providers.activeProviders`，
            // 不回填就要等下一次整份重取，中间那一下点击会拿着旧集算出同样的 next，
            // 看上去就是「点第二次没反应」。
            setProviders(function (previous) {
              return {
                phase: previous.phase,
                items: previous.items,
                message: previous.message,
                activeProviders: nextIds.slice(),
              }
            })
            showNotice(
              nextIds.length === 0
                ? '已清空本会话的来源：全不勾选是合法空态，勾选任意一家即可继续浏览。'
                : '已在当前会话启用 ' + String(nextIds.length) + ' 个来源。',
            )
            setTick(function (previous) {
              return previous + 1
            })
          } catch (error) {
            showNotice('切换失败：' + messageOf(error), 'error')
          }
        },
        [props.sessionId, showNotice],
      )

      var pickExpert = React.useCallback(
        async function (row) {
          setBusy(itemKey(row.providerId, row.id))
          try {
            await postJson(ROUTES.select, {
              sessionId: props.sessionId,
              expertId: row.id,
              providerId: row.providerId,
            })
            rememberRecent('expert', row)
            showNotice('已选择 ' + row.name + '：下一条消息生效。')
            await loadPanel()
            setTick(function (previous) {
              return previous + 1
            })
          } catch (error) {
            showNotice('选择失败：' + messageOf(error), 'error')
          } finally {
            setBusy(null)
          }
        },
        [loadPanel, props.sessionId, showNotice],
      )

      var installSkill = React.useCallback(
        async function (row, force) {
          setBusy(itemKey(row.providerId, row.id))
          try {
            await postJson(ROUTES.skillInstall, {
              sessionId: props.sessionId,
              providerId: row.providerId,
              skillId: textOf(row.installId) || row.id,
              force: force === true,
            })
            rememberRecent('skill', row)
            showNotice('已安装技能 ' + row.id + '。')
            setTick(function (previous) {
              return previous + 1
            })
          } catch (error) {
            showNotice('安装失败：' + messageOf(error), 'error')
            setTick(function (previous) {
              return previous + 1
            })
          } finally {
            setBusy(null)
          }
        },
        [props.sessionId, showNotice],
      )

      // 卸载：技能落盘在 `<projectRoot>/.dsh/skills/<slug>/`，卸载必须按 slug 定位目录。
      // row.slug 来自 `listInstalledSkills`，row.id 是市场条目 id（多数情况两者相同，
      // 但包轴条目 id 是 packageId，所以优先 slug）。
      var uninstallSkill = React.useCallback(
        async function (row) {
          var slug = textOf(row.slug) || row.id
          setBusy(itemKey(row.providerId, row.id))
          try {
            await postJson(ROUTES.skillUninstall, {
              sessionId: props.sessionId,
              providerId: row.providerId,
              slug: slug,
            })
            showNotice('已卸载技能 ' + slug + '。')
            setTick(function (previous) {
              return previous + 1
            })
          } catch (error) {
            showNotice('卸载失败：' + messageOf(error), 'error')
            setTick(function (previous) {
              return previous + 1
            })
          } finally {
            setBusy(null)
          }
        },
        [props.sessionId, showNotice],
      )

      var toggleConnector = React.useCallback(
        async function (row) {
          var next = disabledConnectors.slice()
          var at = next.indexOf(row.id)
          if (at === -1) next.push(row.id)
          else next.splice(at, 1)
          setBusy(itemKey(row.providerId, row.id))
          try {
            await postJson(ROUTES.connectorsSession, {
              sessionId: props.sessionId,
              disabled: next,
            })
            setDisabledConnectors(next)
            showNotice(at === -1 ? '已在本会话停用该连接器。' : '已在本会话启用该连接器。')
          } catch (error) {
            showNotice('切换失败：' + messageOf(error), 'error')
          } finally {
            setBusy(null)
          }
        },
        [disabledConnectors, props.sessionId, showNotice],
      )

      var authorizeConnector = React.useCallback(
        async function (row) {
          setBusy(itemKey(row.providerId, row.id))
          try {
            var body = await postJson(ROUTES.providerConnectorAction(row.providerId), {
              providerId: row.providerId,
              action: 'authorize',
              id: row.id,
              sessionId: props.sessionId,
            })
            var mode = textOf(body.mode)
            if (mode === 'device-code') {
              var devRequest = {
                row: row,
                phase: 'device-code',
                sessionId: textOf(body.sessionId),
                userCode: textOf(body.userCode),
                authorizeUrl: textOf(
                  body.verificationUriComplete || body.authorizeUrl || body.verificationUri,
                ),
              }
              setConnectorAuth(devRequest)
              openExternalUrl(devRequest.authorizeUrl)
              panelScope.start(
                'connector-auth:' + itemKey(textOf(row.providerId), textOf(row.id)),
                function () {
                  void pollConnectorAuth(devRequest)
                },
                Math.max(1500, (Number(body.interval) || 5) * 1000),
              )
              return
            }
            if (mode === 'oauth') {
              var request = {
                row: row,
                phase: 'pending',
                sessionId: textOf(body.sessionId),
                authorizeUrl: textOf(body.authorizeUrl),
                // 没有链接的会话（扫码/确认型）照样能轮询，弹层就不该说「已在浏览器打开」。
                manual: textOf(body.authorizeUrl) === '',
              }
              setConnectorAuth(request)
              openExternalUrl(request.authorizeUrl)
              panelScope.start(
                'connector-auth:' + itemKey(textOf(row.providerId), textOf(row.id)),
                function () {
                  void pollConnectorAuth(request)
                },
                Math.max(1500, (Number(body.interval) || 5) * 1000),
              )
              return
            }
            // 显式 manual（豆包这类「只给链接、没有会话可查」）：给链接，不轮询。
            if (mode === 'manual') {
              setConnectorAuth({
                row: row,
                phase: 'pending',
                sessionId: '',
                authorizeUrl: textOf(body.authorizeUrl),
                manual: true,
              })
              openExternalUrl(textOf(body.authorizeUrl))
              return
            }
            // 老形状 / 手动模式：没有可轮询的会话，就把链接给出来让用户自己开。
            var manualUrl = textOf(body.authorizeUrl)
            if (manualUrl !== '') {
              setConnectorAuth({
                row: row,
                phase: 'pending',
                sessionId: textOf(body.sessionId),
                authorizeUrl: manualUrl,
                manual: true,
              })
              openExternalUrl(manualUrl)
              return
            }
            showNotice('已发起授权，请按提示完成。')
            setTick(function (previous) {
              return previous + 1
            })
          } catch (error) {
            var detail = error !== null && error !== undefined ? error.detail : null
            var canFallback =
              detail !== null && detail !== undefined && detail.fallbackToToken === true
            setConnectorAuth({
              row: row,
              phase: 'failed',
              message: messageOf(error),
              fallbackToToken: canFallback,
            })
            showNotice('授权失败：' + messageOf(error), 'error')
          } finally {
            setBusy(null)
          }
        },
        [pollConnectorAuth, props.sessionId, showNotice],
      )

      /** 轮询授权会话：判据只看 `done`；成功后刷新域数据让行状态跟上。 */
      var pollConnectorAuth = React.useCallback(
        async function (request) {
          var key =
            'connector-auth:' + itemKey(textOf(request.row.providerId), textOf(request.row.id))
          try {
            var body = await postJson(ROUTES.providerConnectorAction(request.row.providerId), {
              providerId: request.row.providerId,
              action: 'poll',
              id: request.row.id,
              sessionId: props.sessionId,
              authorizeSessionId: request.sessionId,
            })
            if (body.done !== true) return
            panelScope.stop(key)
            if (body.success === true) {
              var providerSide = body.providerSide === true
              setConnectorAuth({
                row: request.row,
                phase: 'granted',
                serverName: textOf(body.serverName),
                applied: body.applied !== false,
                providerSide: providerSide,
                message: textOf(body.message),
              })
              showNotice(
                providerSide === true
                  ? '授权完成：该连接器在豆包侧可用。'
                  : body.applied === false
                    ? '授权成功：配置已写入 profile，重启 DSH 后生效。'
                    : '授权成功，连接器已挂进本会话。',
              )
              setTick(function (previous) {
                return previous + 1
              })
              return
            }
            setConnectorAuth({
              row: request.row,
              phase: body.expired === true || body.state === 'aborted' ? 'aborted' : 'failed',
              message: textOf(body.message),
            })
          } catch (error) {
            panelScope.stop(key)
            setConnectorAuth({
              row: request.row,
              phase: 'failed',
              message: messageOf(error),
            })
          }
        },
        [props.sessionId, showNotice],
      )

      /** 取消授权：停轮询、关弹层、通知服务端作废会话。 */
      var cancelConnectorAuth = React.useCallback(
        async function () {
          var current = connectorAuthRef.current
          setConnectorAuth(null)
          if (current === null || current === undefined) return
          panelScope.stop(
            'connector-auth:' + itemKey(textOf(current.row.providerId), textOf(current.row.id)),
          )
          if (textOf(current.sessionId) === '') return
          try {
            await postJson(ROUTES.providerConnectorAction(current.row.providerId), {
              providerId: current.row.providerId,
              action: 'cancel',
              id: current.row.id,
              sessionId: props.sessionId,
              authorizeSessionId: current.sessionId,
            })
          } catch (error) {
            void error
          }
        },
        [props.sessionId],
      )

      /** 需要手填令牌的连接器：先连一次拿到「要填什么」，再弹表单。 */
      var openConnectorNeedsToken = React.useCallback(
        async function (row) {
          setBusy(itemKey(row.providerId, row.id))
          try {
            var body = await postJson(ROUTES.providerConnectorAction(row.providerId), {
              providerId: row.providerId,
              action: 'connect',
              id: row.id,
              sessionId: props.sessionId,
            })
            if (body.needsToken === true) {
              setConnectorAuth({
                row: row,
                phase: 'needs-token',
                credentialLabel: textOf(body.credentialLabel),
                credentialHelp: textOf(body.credentialHelp),
                message: textOf(body.message),
              })
              return
            }
            setConnectorAuth({
              row: row,
              phase: 'granted',
              serverName: textOf(body.serverName),
              applied: body.applied !== false,
              message: textOf(body.message),
            })
            showNotice('已连接，连接器已挂进本会话。')
            setTick(function (previous) {
              return previous + 1
            })
          } catch (error) {
            showNotice('连接失败：' + messageOf(error), 'error')
          } finally {
            setBusy(null)
          }
        },
        [props.sessionId, showNotice],
      )

      /** 提交手填令牌：与 OAuth 同一条收尾（granted / failed）。 */
      var submitConnectorToken = React.useCallback(
        async function (token) {
          var current = connectorAuthRef.current
          if (current === null || current === undefined) return
          var row = current.row
          setBusy(itemKey(row.providerId, row.id))
          try {
            var body = await postJson(ROUTES.providerConnectorAction(row.providerId), {
              providerId: row.providerId,
              action: 'connect',
              id: row.id,
              sessionId: props.sessionId,
              token: String(token ?? ''),
            })
            if (body.ok === false) throw httpError(String(body.code), messageOf(body.error), body)
            setConnectorAuth({
              row: row,
              phase: 'granted',
              serverName: textOf(body.serverName),
              applied: body.applied !== false,
              message: textOf(body.message),
            })
            showNotice(
              body.applied === false
                ? '已连接：配置已写入 profile，重启 DSH 后生效。'
                : '已连接，连接器已挂进本会话。',
            )
            setTick(function (previous) {
              return previous + 1
            })
          } catch (error) {
            setConnectorAuth({ row: row, phase: 'failed', message: messageOf(error) })
          } finally {
            setBusy(null)
          }
        },
        [props.sessionId, showNotice],
      )

      var clearExpert = React.useCallback(
        async function (row) {
          try {
            await postJson(ROUTES.off, { sessionId: props.sessionId })
            showNotice('已退出当前专家，恢复默认助手。')
            await loadPanel()
            setTick(function (previous) {
              return previous + 1
            })
          } catch (error) {
            showNotice('操作失败：' + messageOf(error), 'error')
            void row
          }
        },
        [loadPanel, props.sessionId, showNotice],
      )

      var activeIds = Array.isArray(providers.activeProviders) ? providers.activeProviders : []
      var enabledProviders = providers.items.filter(function (item) {
        return item.enabled !== false
      })
      var currentExpert = panel.data === null ? null : panel.data.expert
      var rows = filterRows(tab, rowsOf(tab, domain), query, category, disabledConnectors)

      /** providerId → 显示名。跨库冲突时要把「谁装过」写成人能读的名字。 */
      function displayNameOf(providerId) {
        for (var index = 0; index < enabledProviders.length; index += 1) {
          if (enabledProviders[index].id === providerId) return enabledProviders[index].displayName
        }
        for (var cursor = 0; cursor < providers.items.length; cursor += 1) {
          if (providers.items[cursor].id === providerId) return providers.items[cursor].displayName
        }
        return providerId
      }

      /**
       * 技能被别的库装过 → 返回那家的显示名，否则返回空串。
       *
       * 判据只看 `installedBy` 与自身 providerId 是否不同：同一家库自己装的属于「已安装」，
       * 不是冲突。跨来源同名不覆盖、不加后缀是仓库既定语义（`.dsh/skills/<slug>/` 只有一个
       * 目标目录），所以这里既不能「覆盖安装」也不能「自动改名」。
       */
      function conflictOwnerOf(row) {
        var owner =
          row.installedBy === null || row.installedBy === undefined ? '' : textOf(row.installedBy)
        if (owner === '' || owner === row.providerId) return ''
        return displayNameOf(owner)
      }

      /** 工作台里的一行：标题 + 描述 + 右侧操作。 */
      function renderWorkbenchItem(row, provider, activeIdsNow) {
        return h(
          'div',
          { key: itemKey(row.providerId, row.id), className: 'bz-workbench-item' },
          h(
            'div',
            { className: 'bz-workbench-item__main' },
            h(
              'div',
              { className: 'bz-workbench-item__title' },
              // 多库并列时必须用限定名：两个库都叫「数据工程师」时，裸名无法区分。
              h('span', null, row.displayName),
              tab === 'connector' ? h(Tag, { kind: 'muted' }, row.transport) : null,
              tab === 'connector' ? h(Tag, { kind: 'muted' }, String(row.tools) + ' 工具') : null,
              tab === 'skill' ? h('span', { className: 'bz-mono bz-note' }, row.id) : null,
            ),
            h('p', { className: 'bz-workbench-item__desc' }, row.description),
            tab === 'skill'
              ? h(ConflictDetails, { owner: conflictOwnerOf(row), slug: row.id })
              : null,
          ),
          h(RowActions, {
            kind: tab,
            row: row,
            busy: busy,
            providerActive: activeIdsNow.indexOf(row.providerId) !== -1,
            conflictOwner: conflictOwnerOf(row),
            selected: isExpertSelected(currentExpert, row),
            sessionDisabled: disabledConnectors.indexOf(row.id) !== -1,
            onPick: function () {
              void pickExpert(row)
            },
            onClearExpert: function () {
              void clearExpert(row)
            },
            onInstall: function (force) {
              void installSkill(row, force)
            },
            onUninstall: function () {
              void uninstallSkill(row)
            },
            onToggleConnector: function () {
              void toggleConnector(row)
            },
            onAuthorize: function () {
              // needs-config 的连接器没有授权页可开：先连一次拿「要填什么」，其余走授权流。
              if (row.stateKey === 'needs-config') {
                void openConnectorNeedsToken(row)
                return
              }
              void authorizeConnector(row)
            },
            onConnect: function () {
              // connectable 走的是「把端点挂进宿主 MCP」，不是豆包 OAuth：
              // 后者的令牌落在 api.doubao-dev.com，永远不回本机。
              void openConnectorNeedsToken(row)
            },
          }),
        )
      }

      /** 技能分区只渲染该 provider 自己的技能市场。 */
      function renderInlineAuthFor(provider, message) {
        var pid = provider.id
        var authState = inlineAuth[pid]
        return h(InlineAuthBox, {
          key: 'auth-' + pid,
          providerId: pid,
          providerName: provider.displayName,
          message: message,
          authState: authState,
          onStart: function () {
            void startInlineAuth(pid)
          },
          onPoll: function () {
            var cur = inlineAuthRef.current[pid]
            if (cur !== undefined && cur !== null && textOf(cur.loginId) !== '') {
              void pollInlineAuth(pid, cur.loginId)
            }
          },
          onCancel: function () {
            void cancelInlineAuth(pid)
          },
          onRetry: function () {
            void retryGroup(pid)
          },
        })
      }

      function renderSkillSections(provider, group, groupRows, activeIdsNow) {
        var sources = group.sources === undefined || group.sources === null ? {} : group.sources
        var market = sources.skillMarket === undefined ? null : sources.skillMarket
        var marketRows = groupRows
        function rowList(list, emptyText) {
          if (list.length === 0) {
            return h(StateBlock, { kind: 'empty', title: emptyText }, null)
          }
          return list.map(function (row) {
            return renderWorkbenchItem(row, provider, activeIdsNow)
          })
        }
        var marketOk = market === null || market.status === 'ok'
        var marketUndeclared = market !== null && market.status === 'undeclared'
        var marketAuthNeeded =
          market !== null && market.status === 'unavailable' && isAuthRequiredCode(market.code)
        return h(
          'div',
          null,
          h(
            'div',
            { className: 'bz-subhead' },
            h('span', null, '技能市场'),
            marketOk
              ? h(Tag, { kind: 'readonly' }, 'skillMarket')
              : marketAuthNeeded
                ? h(Tag, { kind: 'warn' }, '未认证')
                : marketUndeclared
                  ? h(Tag, { kind: 'disabled' }, '禁用：未声明 skillMarket')
                  : h(Tag, { kind: 'error' }, '读取失败'),
          ),
          marketOk
            ? rowList(marketRows, '无匹配技能')
            : marketAuthNeeded
              ? renderInlineAuthFor(provider, market.message)
              : marketUndeclared
                ? h(
                    StateBlock,
                    { kind: 'empty', title: '未声明技能市场' },
                    h('p', { className: 'bz-note' }, '该 Provider 未声明 skillMarket 能力。'),
                  )
                : h(
                    StateBlock,
                    { kind: 'error', title: '技能市场读取失败' },
                    h(
                      'p',
                      { className: 'bz-note' },
                      textOf(market.message) || '技能市场暂不可用。',
                    ),
                  ),
        )
      }

      var switches = enabledProviders.map(function (item) {
        var on = activeIds.indexOf(item.id) !== -1
        return h(
          'button',
          {
            key: item.id,
            type: 'button',
            role: 'switch',
            className: 'bz-switch-pill',
            'data-on': on === true ? 'true' : 'false',
            'aria-checked': on === true ? 'true' : 'false',
            'data-provider-switch': item.id,
            onClick: function () {
              var next = activeIds.slice()
              var at = next.indexOf(item.id)
              if (on === true) next.splice(at, 1)
              else next.push(item.id)
              void applyActive(next)
            },
          },
          h('span', { className: 'bz-switch-track', 'aria-hidden': 'true' }),
          h('span', null, item.displayName),
        )
      })
      var cards = enabledProviders.map(function (provider) {
        var group = null
        for (var index = 0; index < domain.groups.length; index += 1) {
          if (domain.groups[index].providerId === provider.id) group = domain.groups[index]
        }
        var groupRows = rows.filter(function (row) {
          return row.providerId === provider.id
        })
        var groupActive = activeIds.indexOf(provider.id) !== -1
        var body =
          group !== null
            ? group.status === 'error'
              ? isAuthRequiredCode(group.code)
                ? renderInlineAuthFor(provider, group.message)
                : h(
                    'div',
                    { className: 'bz-inline-alert', role: 'alert' },
                    h(
                      'span',
                      null,
                      textOf(group.message) === '' ? '该分区读取失败。' : group.message,
                    ),
                    h('span', { className: 'bz-note' }, '　只有本分区报错：其他来源照常显示。'),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'bz-btn bz-btn--sm',
                        'data-retry-group': provider.id,
                        onClick: function () {
                          void retryGroup(provider.id)
                        },
                      },
                      '重试',
                    ),
                  )
              : group.status === 'undeclared'
                ? h(
                    StateBlock,
                    { kind: 'empty', title: '未声明该能力域' },
                    h(
                      'p',
                      { className: 'bz-note' },
                      textOf(group.message) === ''
                        ? '该 provider 没有声明这个能力域。'
                        : group.message,
                    ),
                  )
                : tab === 'skill'
                  ? renderSkillSections(provider, group, groupRows, activeIds)
                  : groupRows.length === 0
                    ? h(
                        StateBlock,
                        { kind: 'empty', title: '本库无匹配条目' },
                        h('p', { className: 'bz-note' }, '筛选只在本分区内生效，不影响其他库。'),
                      )
                    : [
                        textOf(group.warning) !== ''
                          ? h(
                              'div',
                              { key: 'warn', className: 'bz-inline-alert', role: 'status' },
                              h('span', null, group.warning),
                            )
                          : null,
                      ].concat(
                        groupRows.map(function (row) {
                          return renderWorkbenchItem(row, provider, activeIds)
                        }),
                      )
            : groupActive
              ? h(
                  StateBlock,
                  { kind: 'loading', title: '正在读取…' },
                  h(Skeleton, { widths: ['w80', 'w60'] }),
                )
              : h(
                  StateBlock,
                  { kind: 'empty', title: '本会话未启用该来源' },
                  h(
                    'p',
                    { className: 'bz-note' },
                    '勾选上方来源开关即可加载这一家库的条目；未启用不等于没有内容。',
                  ),
                )
        return h(
          'section',
          {
            key: provider.id,
            className: 'bz-lib-card',
            'data-muted': activeIds.indexOf(provider.id) === -1 ? 'true' : 'false',
            'data-error': group !== null && group.status === 'error' ? 'true' : 'false',
          },
          h(
            'div',
            { className: 'bz-lib-card__head' },
            h(
              'span',
              { className: 'bz-lib-card__name' },
              h('span', null, provider.displayName),
              h('span', { className: 'bz-tag bz-mono', 'data-kind': 'muted' }, provider.id),
            ),
            activeIds.indexOf(provider.id) === -1
              ? h(Tag, { kind: 'disabled' }, '本会话未启用')
              : h(Tag, { kind: 'ok' }, '已启用'),
          ),
          h('div', { className: 'bz-lib-card__body' }, body),
        )
      })

      if (providers.phase === 'loading') {
        return h(
          'div',
          null,
          h(
            StateBlock,
            { kind: 'loading', title: '正在读取 Provider 集合…' },
            h(Skeleton, { widths: ['w60', 'w80'] }),
          ),
        )
      }
      if (providers.phase === 'error') {
        return h(
          'div',
          null,
          h(
            StateBlock,
            { kind: 'error', title: 'Provider 集合读取失败' },
            h('p', { className: 'bz-note' }, providers.message),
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
        )
      }
      if (enabledProviders.length === 0) {
        return h(
          'div',
          null,
          h(
            'div',
            { className: 'bz-empty-box', role: 'status' },
            h('div', { className: 'bz-empty-box__title' }, '所有 Provider 都已在设置页禁用'),
            h(
              'div',
              { className: 'bz-empty-box__desc' },
              '会话面板与完整面板都不显示被禁用的来源；请前往「设置 → 集市」启用至少一个 Provider。',
            ),
            // 指路入口必须常驻：宿主不提供跳转回调（比如独立挂载的会话面板）时，
            // 退化成一句「自己去设置页」，而不是把这个按钮整个删掉——空态里没有
            // 下一步动作，用户就只能盯着「已被禁用」猜该怎么办。
            h(
              'button',
              {
                type: 'button',
                className: 'bz-btn bz-btn--primary bz-btn--sm',
                'data-goto-settings': 'true',
                onClick: function () {
                  if (typeof props.onGotoSettings === 'function') props.onGotoSettings()
                  else
                    showNotice('请在「设置 → 集市」里启用至少一个 Provider，再回到本会话选择来源。')
                },
              },
              typeof props.onGotoSettings === 'function' ? '前往设置页' : '怎么启用？',
            ),
          ),
          h(Notice, { notice: notice }),
        )
      }
      var tabDefs = [
        { id: 'expert', label: '专家' },
        { id: 'skill', label: '技能' },
        { id: 'connector', label: '连接器' },
      ]
      return h(
        'div',
        { className: 'bz-session-root' },
        h(
          'div',
          { className: 'bz-modal__nav' },
          h(
            'div',
            { className: 'bz-domain-tabs', role: 'tablist', 'aria-label': '工作台视图' },
            tabDefs.map(function (item) {
              return h(
                'button',
                {
                  key: item.id,
                  type: 'button',
                  role: 'tab',
                  className: 'bz-domain-tab',
                  'data-on': tab === item.id ? 'true' : 'false',
                  'aria-selected': tab === item.id ? 'true' : 'false',
                  'data-domain-tab': item.id,
                  onClick: function () {
                    setTab(item.id)
                  },
                },
                kindIcon(item.id, 13),
                h('span', null, item.label),
              )
            }),
          ),
          h(
            'div',
            { className: 'bz-provider-switches', role: 'group', 'aria-label': '本会话来源开关' },
            switches,
          ),
        ),
        h(
          'div',
          { className: 'bz-modal__toolbar' },
          h(
            'label',
            { className: 'bz-search-box' },
            searchIcon(13),
            h('input', {
              type: 'search',
              'data-modal-search': 'true',
              'aria-label': '在当前工作台筛选',
              placeholder:
                domain.hasMore === true ? '搜索全库或本地筛选（回车立即搜）…' : '在当前工作台筛选…',
              value: query,
              onChange: function (event) {
                var nextVal = event.target.value
                setQuery(nextVal)
                var current = domainRef.current
                var canRemote =
                  current.hasMore === true ||
                  textOf(current.remoteQuery) !== '' ||
                  textOf(current.remoteCategory) !== ''
                if (canRemote === true && (tab === 'expert' || tab === 'skill')) {
                  if (searchTimerRef.current !== null) clearTimeout(searchTimerRef.current)
                  searchTimerRef.current = setTimeout(function () {
                    searchTimerRef.current = null
                    void runRemoteSearch(nextVal, category)
                  }, 350)
                }
              },
              onKeyDown: function (event) {
                if (event.key === 'Enter' && (tab === 'expert' || tab === 'skill')) {
                  if (searchTimerRef.current !== null) {
                    clearTimeout(searchTimerRef.current)
                    searchTimerRef.current = null
                  }
                  void runRemoteSearch(query, category)
                }
              },
            }),
          ),
          h(
            'div',
            { className: 'bz-domain-tabs', role: 'group', 'aria-label': '在当前工作台内分类筛选' },
            categoriesFor(tab, panel.data).map(function (item) {
              var on = category === item.id
              return h(
                'button',
                {
                  key: item.id === '' ? 'all' : item.id,
                  type: 'button',
                  className: 'bz-domain-tab',
                  'data-on': on === true ? 'true' : 'false',
                  'aria-pressed': on === true ? 'true' : 'false',
                  'data-category-tab': item.id,
                  onClick: function () {
                    setCategory(item.id)
                    var current = domainRef.current
                    var canRemote =
                      tab === 'expert' &&
                      item.id !== 'installed' &&
                      (current.hasMore === true || textOf(current.remoteCategory) !== '')
                    if (canRemote === true) {
                      void runRemoteSearch(query, item.id)
                    }
                  },
                },
                item.label,
              )
            }),
          ),
          h(Tag, { kind: 'muted' }, '会话隔离 · 关闭面板保留当前选择'),
        ),
        h(
          'div',
          { className: 'bz-modal__body' },
          activeIds.length === 0
            ? h(
                'div',
                { className: 'bz-empty-box', role: 'status' },
                h('div', { className: 'bz-empty-box__title' }, '尚未选择本会话的来源'),
                h(
                  'div',
                  { className: 'bz-empty-box__desc' },
                  '勾选上方任意来源即可展示对应能力，只影响当前会话。',
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'bz-btn bz-btn--primary bz-btn--sm',
                    'data-enable-first': enabledProviders[0].id,
                    onClick: function () {
                      void applyActive([enabledProviders[0].id])
                    },
                  },
                  '启用 ' + enabledProviders[0].displayName,
                ),
              )
            : domain.phase === 'error'
              ? h(
                  StateBlock,
                  { kind: 'error', title: kindLabel(tab) + ' 读取失败' },
                  h('p', { className: 'bz-note' }, domain.message),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'bz-btn bz-btn--sm',
                      onClick: function () {
                        setTick(function (previous) {
                          return previous + 1
                        })
                      },
                    },
                    '重试',
                  ),
                )
              : h(
                  'div',
                  null,
                  h(
                    'div',
                    { className: 'bz-lib-grid' },
                    cards.length === 0
                      ? h(
                          StateBlock,
                          { kind: 'loading', title: '正在读取…' },
                          h(Skeleton, { widths: ['w80', 'w60'] }),
                        )
                      : cards,
                  ),
                  domain.hasMore === true
                    ? h(
                        'div',
                        { className: 'bz-popover__more' },
                        h(
                          'span',
                          { className: 'bz-note' },
                          '已加载 ' +
                            String(rowsOf(tab, domain).length) +
                            (Number(domain.total) > 0 ? ' / ' + String(domain.total) : '') +
                            ' 项',
                        ),
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'bz-btn bz-btn--sm',
                            'data-load-more': tab,
                            disabled: loadingMore === true,
                            onClick: function () {
                              void loadMore()
                            },
                          },
                          loadingMore === true ? '加载中…' : '加载更多',
                        ),
                      )
                    : null,
                ),
        ),
        h(Notice, { notice: notice }),
        h(ConnectorAuthDialog, {
          request: connectorAuth,
          onPoll: function () {
            var current = connectorAuthRef.current
            if (current !== null && current !== undefined) void pollConnectorAuth(current)
          },
          onCancel: function () {
            void cancelConnectorAuth()
          },
          onClose: function () {
            setConnectorAuth(null)
            void refreshConnectorDomain()
          },
          onRetry: function () {
            var current = connectorAuthRef.current
            if (current !== null && current !== undefined) void authorizeConnector(current.row)
          },
          onFallbackToken: function () {
            var current = connectorAuthRef.current
            if (current !== null && current !== undefined) {
              setConnectorAuth({
                row: current.row,
                phase: 'needs-token',
                credentialLabel: '访问令牌',
                credentialHelp: '粘贴从服务商获取的访问令牌 / Bearer Token',
                message: '该服务不支持自动浏览器 OAuth，可粘贴已有令牌直接连接。',
              })
            }
          },
          onSubmitToken: function (token) {
            void submitConnectorToken(token)
          },
        }),
      )
    }
