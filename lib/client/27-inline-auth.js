    // ── 市场内联认证（工作台与胶囊共用）──────────────────────────────────────
    //
    // 「在集市里点一下就给某个库登录」这套流程原本在 `70-session-panel.js` 与
    // `80-picker-and-composer.js` 各抄一遍（四个 useCallback，约 110 行 ×2）。
    // 两份逐字相同，只有两处真实差异：定时器作用域（`panelScope` / `popScope`）
    // 与认证成功后的刷新动作（胶囊侧还要把三个域的缓存一起作废）。
    //
    // 抄两份的代价不是行数，是**判据分叉**：`hasProviderAction(..., 'login')` 这条
    // 分流（有 `login` 动作的库同步返回、没有的走 loginId 轮询）只要有一处改漏，
    // 同一个库在两个入口就会一个能登录、一个报「认证请求未返回 loginId」。
    //
    // 差异收成三个注入点：`scope` / `refresh` / `getCurrent`。不能用 React context
    // 共享（`test/ui-harness.mjs` 的假运行时没有 useContext），所以由调用方
    // `useMemo` 建一次再显式传下去。
    function createInlineAuthKit(options) {
      var settings = options === null || options === undefined ? {} : options
      var scope = settings.scope
      var setInlineAuth = settings.setInlineAuth
      var providers = settings.providers
      var showNotice = settings.showNotice
      var sessionId = textOf(settings.sessionId)
      // 认证成功后的刷新：工作台递增 tick 重算，胶囊还要顺带作废三个域的缓存。
      var refresh =
        typeof settings.refresh === 'function'
          ? settings.refresh
          : function () {
              return undefined
            }
      // 读「当前正在进行的认证」必须走调用方的 ref：useState 的值在回调闭包里是旧的。
      var getCurrent =
        typeof settings.getCurrent === 'function'
          ? settings.getCurrent
          : function () {
              return null
            }

      /**
       * 按 providerId 改一个认证槽。`nextVal` 为 null 表示整条删掉，否则与旧值合并
       * ——轮询要把 `{busy:true}` 换成 `{busy:false, loginId, url}`，直接赋值会丢掉
       * 调用方在别处塞进来的字段。
       */
      function patchInlineAuth(providerId, nextVal) {
        setInlineAuth(function (previous) {
          // 整条删除必须真 `delete`：写成 `next[id] = undefined` 会让这个键继续存在，
          // 而 `Object.keys(inlineAuth).length` 之类的判据会把「已清空」当成「还有一行」。
          if (nextVal === null) {
            var removed = patchMapState(previous, providerId, undefined)
            delete removed[providerId]
            return removed
          }
          // 合并而非覆盖：轮询要把 `{busy:true}` 换成 `{busy:false, loginId, url}`，
          // 直接赋值会丢掉调用方在别处塞进来的字段。
          return patchMapState(
            previous,
            providerId,
            Object.assign({}, previous[providerId], nextVal),
          )
        })
      }

      /**
       * 轮询一次登录态。`done !== true` 就直接返回——服务端用这个字段表达「还没完」，
       * 此时既不是成功也不是失败，不能提前给用户下结论。
       */
      async function pollInlineAuth(providerId, loginId) {
        try {
          var body = await postJson(ROUTES.providerAccountsAction(providerId), {
            providerId: providerId,
            action: 'poll',
            loginId: loginId,
            sessionId: sessionId,
          })
          var result = body.result === undefined || body.result === null ? {} : body.result
          if (result.done !== true) return
          var failure = pendingLoginError(result)
          if (failure !== null)
            throw httpError(String(failure.code), messageOf(failure.error), failure)
          scope.releaseDriven(loginId)
          scope.stop('inline-auth:' + providerId)
          patchInlineAuth(providerId, null)
          if (typeof result.error === 'string' && result.error !== '') {
            showNotice('认证失败：' + result.error, 'error')
          } else {
            showNotice('市场认证成功，已自动加载最新数据。')
            await refresh()
          }
        } catch (error) {
          scope.releaseDriven(loginId)
          scope.stop('inline-auth:' + providerId)
          patchInlineAuth(providerId, null)
          showNotice('认证失败：' + messageOf(error), 'error')
        }
      }

      /**
       * 发起认证。两条路：
       *
       * 1. 该库声明了 `login` 动作（豆包这类）——动作自己拉起浏览器、同步等到用户
       *    登录完成再返回，没有 loginId 也就没有轮询。若走 accounts/action 只会拿到
       *    「认证请求未返回 loginId」这条假报错，所以先按动作表分流。
       * 2. 没有 `login` 动作——走 accounts/action 拿 loginId 与 verificationUri，
       *    打开浏览器并起定时器轮询。
       */
      async function startInlineAuth(providerId) {
        if (hasProviderAction(providerById(providers.items, providerId), 'login')) {
          patchInlineAuth(providerId, { busy: true })
          try {
            var direct = await postJson(ROUTES.providerAction(providerId, 'login'), {
              providerId: providerId,
              sessionId: sessionId,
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
            await refresh()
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
            sessionId: sessionId,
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
          patchInlineAuth(providerId, { busy: false, loginId: result.loginId, url: verifyUrl })
          if (verifyUrl !== null) openExternalUrl(verifyUrl)
          scope.markDriven(result.loginId, 'inline-auth:' + providerId)
          scope.start(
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
      }

      /**
       * 取消：先停定时器再清本地槽，最后通知服务端。顺序不能反——先发请求的话，
       * 服务端回来的那一拍里定时器可能刚好又触发一次轮询，把刚清掉的槽写回去。
       */
      async function cancelInlineAuth(providerId) {
        var current = getCurrent()[providerId]
        scope.stop('inline-auth:' + providerId)
        patchInlineAuth(providerId, null)
        if (current === undefined || current === null || textOf(current.loginId) === '') return
        try {
          await postJson(ROUTES.providerAccountsAction(providerId), {
            providerId: providerId,
            action: 'cancel',
            loginId: current.loginId,
            sessionId: sessionId,
          })
        } catch (error) {
          void error
        }
      }

      return {
        patchInlineAuth: patchInlineAuth,
        pollInlineAuth: pollInlineAuth,
        startInlineAuth: startInlineAuth,
        cancelInlineAuth: cancelInlineAuth,
      }
    }
