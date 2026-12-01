    // ── 连接器授权（工作台与胶囊共用）────────────────────────────────────────
    //
    // 这套流程有两份调用方：会话面板工作台（`70-session-panel.js`）和输入框胶囊
    // （`80-picker-and-composer.js`）。它原本在两处各抄一遍、约 250 行 ×2，差异只有
    // 三处：定时器作用域、授权成功后的刷新动作、胶囊侧要不要记「常用」。抄两份的代价
    // 不是行数，而是**判据分叉**——轮询终止条件、`fallbackToToken` 的取用、`done`
    // 与 `success` 的组合只要有一处改漏，两个入口对同一次授权就会给出不同结论，
    // 而用户看到的是「工作台说授权成功、胶囊还在转」。
    //
    // 这里把差异收成四个注入点（`scope` / `refresh` / `onAuthorized` / `getCurrent`），
    // 判据只写一份。不能用 React context 共享（`test/ui-harness.mjs` 的假运行时只有
    // useState/useRef/useCallback/useMemo/useEffect），所以由调用方 `useMemo` 建一次
    // 再显式传下去。
    function createConnectorAuthKit(options) {
      var settings = options === null || options === undefined ? {} : options
      var scope = settings.scope
      var setBusy = settings.setBusy
      var setConnectorAuth = settings.setConnectorAuth
      var setDisabledConnectors = settings.setDisabledConnectors
      var showNotice = settings.showNotice
      var sessionId = textOf(settings.sessionId)
      // 授权成功后刷新域数据：工作台递增 tick 重算，胶囊重新拉 connector 域。
      // 返回 promise 也照样 await，调用方不必区分同步异步。
      var refresh = optional(settings, 'refresh')
      // 胶囊侧要记「常用」；工作台不记。默认空实现，避免每个分支都写 if。
      var onAuthorized = optional(settings, 'onAuthorized')
      // 读「当前正在进行的授权」必须走调用方的 ref：useState 的值在回调闭包里是旧的。
      var getCurrent = optional(settings, 'getCurrent', null)

      // 会话级停用/启用：两个入口的提示文案必须一致（同一个动作，用户不该在两处读到
      // 两种说法）。胶囊侧多一步「恢复时记常用」，由 `onEnabled` 注入。
      var onEnabled = optional(settings, 'onEnabled')
      // 断开要先过二次确认框；谁来渲染那个框由调用方决定（两屏各挂各的）。
      var setConfirm = optional(settings, 'setConfirm')

      function authKeyOf(row) {
        return 'connector-auth:' + itemKey(textOf(row.providerId), textOf(row.id))
      }

      /**
       * 本会话停用/启用一个连接器。
       *
       * `disabled` 是**全量替换**语义（服务端收到的是完整停用表），所以这里必须先读
       * 调用方手里的当前表再增删——拿服务端返回值去改会丢掉另一屏刚做的变更。
       */
      async function toggleConnector(row, disabledConnectors) {
        var current = Array.isArray(disabledConnectors) ? disabledConnectors.slice() : []
        var at = current.indexOf(row.id)
        if (at === -1) current.push(row.id)
        else current.splice(at, 1)
        setBusy(itemKey(row.providerId, row.id))
        try {
          await postJson(ROUTES.connectorsSession, {
            sessionId: sessionId,
            disabled: current,
          })
          setDisabledConnectors(current)
          // 停用不算「常用」，恢复时才算——所以只在这一个分支回调。
          if (at !== -1) onEnabled(row)
          showNotice(at === -1 ? '已在本会话停用该连接器。' : '已在本会话启用该连接器。')
        } catch (error) {
          showNotice('切换失败：' + messageOf(error), 'error')
        } finally {
          setBusy(null)
        }
        return current
      }

      function startPolling(request, intervalMs) {
        var interval = Number(intervalMs)
        scope.start(
          authKeyOf(request.row),
          function () {
            void pollConnectorAuth(request)
          },
          Math.max(1500, (Number.isFinite(interval) && interval > 0 ? interval : 5) * 1000),
        )
      }

      /**
       * 发起授权。四个 `mode` 分支的判据与取值顺序在两屏必须一致：
       * - `device-code`：有设备码，必须轮询；
       * - `oauth`：有会话可查，`authorizeUrl` 为空也算（扫码/确认型），弹层不该说「已打开」；
       * - `manual`：显式只给链接，不轮询；
       * - 其余（老形状）：有链接就给链接，没有就只提示。
       */
      async function authorizeConnector(row) {
        setBusy(itemKey(row.providerId, row.id))
        try {
          var body = await postJson(ROUTES.providerConnectorAction(row.providerId), {
            providerId: row.providerId,
            action: 'authorize',
            id: row.id,
            sessionId: sessionId,
          })
          onAuthorized(row)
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
            startPolling(devRequest, body.interval)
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
            startPolling(request, body.interval)
            return
          }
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
          await refresh()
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
      }

      /** 轮询授权会话：判据只看 `done`；成功后刷新域数据让行状态跟上。 */
      async function pollConnectorAuth(request) {
        var key = authKeyOf(request.row)
        try {
          var body = await postJson(ROUTES.providerConnectorAction(request.row.providerId), {
            providerId: request.row.providerId,
            action: 'poll',
            id: request.row.id,
            sessionId: sessionId,
            authorizeSessionId: request.sessionId,
          })
          if (body.done !== true) return
          scope.stop(key)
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
            await refresh()
            return
          }
          setConnectorAuth({
            row: request.row,
            phase: body.expired === true || body.state === 'aborted' ? 'aborted' : 'failed',
            message: textOf(body.message),
          })
        } catch (error) {
          scope.stop(key)
          setConnectorAuth({
            row: request.row,
            phase: 'failed',
            message: messageOf(error),
          })
        }
      }

      /** 取消授权：停轮询、关弹层、通知服务端作废会话。 */
      async function cancelConnectorAuth() {
        var current = getCurrent()
        setConnectorAuth(null)
        if (current === null || current === undefined) return
        scope.stop(authKeyOf(current.row))
        if (textOf(current.sessionId) === '') return
        try {
          await postJson(ROUTES.providerConnectorAction(current.row.providerId), {
            providerId: current.row.providerId,
            action: 'cancel',
            id: current.row.id,
            sessionId: sessionId,
            authorizeSessionId: current.sessionId,
          })
        } catch (error) {
          void error
        }
      }

      /** 需要手填令牌的连接器：先连一次拿到「要填什么」，再弹表单。 */
      async function openConnectorNeedsToken(row) {
        setBusy(itemKey(row.providerId, row.id))
        try {
          var body = await postJson(ROUTES.providerConnectorAction(row.providerId), {
            providerId: row.providerId,
            action: 'connect',
            id: row.id,
            sessionId: sessionId,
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
          await refresh()
        } catch (error) {
          showNotice('连接失败：' + messageOf(error), 'error')
        } finally {
          setBusy(null)
        }
      }

      /** 提交手填令牌：与 OAuth 同一条收尾（granted / failed）。 */
      async function submitConnectorToken(token) {
        var current = getCurrent()
        if (current === null || current === undefined) return
        var row = current.row
        setBusy(itemKey(row.providerId, row.id))
        try {
          var body = await postJson(ROUTES.providerConnectorAction(row.providerId), {
            providerId: row.providerId,
            action: 'connect',
            id: row.id,
            sessionId: sessionId,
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
          await refresh()
        } catch (error) {
          setConnectorAuth({ row: row, phase: 'failed', message: messageOf(error) })
        } finally {
          setBusy(null)
        }
      }

      /**
       * 断开一个已连接的连接器。
       *
       * 与「清除授权」（设置页的 `remove`）不是一回事：`remove` 只删本 provider 的
       * 记录与令牌，宿主里挂着的 MCP 服务不动；`disconnect` 先卸挂载再删令牌，顺序
       * 不能倒——先删令牌再卸挂载，中途失败会留下一条「配置在、令牌没了」的连接，
       * 宿主每次解析都失败，而面板已经显示断开。
       *
       * 服务端对「本来就没挂载」回 `removed:false` 的幂等成功，对「由连接器管理页
       * 持有」的条目回 `CONNECTOR_EXTERNAL`——两种情况都不该被当成失败弹红。
       */
      async function disconnectConnector(row) {
        setBusy(itemKey(row.providerId, row.id))
        try {
          var body = await postJson(ROUTES.providerConnectorAction(row.providerId), {
            providerId: row.providerId,
            action: 'disconnect',
            id: row.id,
            sessionId: sessionId,
          })
          if (body.removed === false) {
            showNotice('该连接器本来就没有挂载，无需断开。')
          } else if (body.applied === false) {
            showNotice('已断开连接器：配置已写入 profile，重启 DSH 后生效。')
          } else {
            showNotice('已断开连接器：其工具随即不可用，需要时须重新授权。')
          }
          await refresh()
        } catch (error) {
          showNotice('断开失败：' + messageOf(error), 'error')
        } finally {
          setBusy(null)
        }
      }

      /**
       * 断开的确认框组装。
       *
       * 断开不可逆（卸挂载 + 删令牌），必须先过二次确认。此前两屏各抄一份、**连注释
       * 都一样**，唯一的差别本该只有「谁来渲染确认框」，抄两份只会让文案与 `action`
       * 标识各自漂——和 `requestUninstallSkill` 是同一个形状，收法也照它。
       *
       * 标题里的名字优先用 `displayName`（用户看到的那行字），缺了退回 `id`：
       * 只报 id 时用户在确认框里认不出自己点的是哪一个。
       */
      function requestDisconnectConnector(row) {
        setConfirm({
          title: '断开连接器',
          body:
            '将卸载「' +
            (textOf(row.displayName) === '' ? textOf(row.id) : textOf(row.displayName)) +
            '」在宿主 MCP 里的挂载并删除本机令牌，需要时须重新授权。',
          confirmLabel: '断开',
          action: 'disconnect-connector',
          run: function () {
            return disconnectConnector(row)
          },
        })
      }

      /**
       * 授权弹层（`ConnectorAuthDialog`）的接线。
       *
       * 这七个属性在会话面板与输入框胶囊里各写了一遍（约 40 行 ×2），**已经分叉过**：
       * 面板的 `onClose` 走 `refreshConnectorDomain()`（它要顺带刷停用表、且不认页签），
       * 胶囊走 `loadDomain('connector')`。差异本身是对的，问题在两份里各自散着三处
       * 「读当前授权 + 判空」——`onPoll` / `onRetry` / `onFallbackToken` 各写一遍，
       * 谁漏一次判空就是一次 `Cannot read properties of null (reading 'row')`。
       *
       * 所以收成一处：差异用 `afterClose` 表达，其余（含 `fallbackToToken` 那张
       * `needs-token` 卡片的三行文案）只有这一份。
       */
      function authDialogProps(request, options) {
        var settings = options === null || options === undefined ? {} : options
        var afterClose = settings.afterClose
        return {
          request: request,
          onPoll: function () {
            // 当前授权经 `getCurrent` 读（调用方的 ref）：`useState` 的值在闭包里是旧的。
            var current = getCurrent()
            if (current !== null && current !== undefined) void pollConnectorAuth(current)
          },
          onCancel: function () {
            void cancelConnectorAuth()
          },
          // 关弹层是**先**把授权状态清掉，再触发刷新：反过来的话刷新里若又开了下一次
          // 授权，会被随后那次 `setConnectorAuth(null)` 一起清掉。
          onClose: function () {
            setConnectorAuth(null)
            if (typeof afterClose === 'function') void afterClose()
            else void refresh()
          },
          onRetry: function () {
            var current = getCurrent()
            if (current !== null && current !== undefined) void authorizeConnector(current.row)
          },
          // 服务不支持自动浏览器 OAuth 时的退路：把同一条弹层翻成手填令牌态。
          onFallbackToken: function () {
            var current = getCurrent()
            if (current === null || current === undefined) return
            setConnectorAuth({
              row: current.row,
              phase: 'needs-token',
              credentialLabel: '访问令牌',
              credentialHelp: '粘贴从服务商获取的访问令牌 / Bearer Token',
              message: '该服务不支持自动浏览器 OAuth，可粘贴已有令牌直接连接。',
            })
          },
          onSubmitToken: function (token) {
            void submitConnectorToken(token)
          },
        }
      }

      return {
        toggleConnector: toggleConnector,
        authorizeConnector: authorizeConnector,
        pollConnectorAuth: pollConnectorAuth,
        cancelConnectorAuth: cancelConnectorAuth,
        openConnectorNeedsToken: openConnectorNeedsToken,
        submitConnectorToken: submitConnectorToken,
        disconnectConnector: disconnectConnector,
        requestDisconnectConnector: requestDisconnectConnector,
        authDialogProps: authDialogProps,
      }
    }
