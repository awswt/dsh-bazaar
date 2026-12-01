    // ── 登录判据（设置页 / 工作台 / 胶囊三处共用）────────────────────────────
    //
    // 「这次回执到底是什么」由四条判据决定。抽之前它们在四个函数里各写一遍、逐字相同：
    //
    //   | 位置                    | 函数              |
    //   | ----------------------- | ----------------- |
    //   | `27-inline-auth.js`     | `pollInlineAuth`  |
    //   | `27-inline-auth.js`     | `startInlineAuth` |
    //   | `50-settings.js`        | `pollLogin`       |
    //   | `50-settings.js`        | `startLogin`      |
    //
    // 四条判据：
    //
    //   1. `{ok, result}` 信封解开（`actions.*` 路由还可能直回 provider 的返回值）；
    //   2. `done !== true` 是**等待**，不是失败——上游对「还没扫码」回 `code:11217`；
    //   3. `pendingLoginError()` 非空才是终态失败；
    //   4. 发起回执没有 `loginId` 就是失败，不许起一个空轮询。
    //
    // 抄两遍的代价不是行数，是**判据分叉**：第 2 条只要有一处改漏，同一个库在一个
    // 入口能登录、在另一个入口把「还没扫码」当失败——用户扫完码，那个入口的界面
    // 永远停在未认证，而服务端早已登录成功。
    //
    // 只抽判据、不抽副作用。三个调用方的定时器作用域键（`inline-auth:<id>` /
    // `<id>`）、落状态的方式（`patchInlineAuth` / `patchUi`）、文案与成功后的刷新
    // 动作都不同，那些留在调用方，见 `docs/refactor-progress.md` 的 4.2。

    /** 解 `accounts/action` 的 `{ok, result}` 信封；`result` 缺失按空对象处理。 */
    function loginResultOf(body) {
      if (body === null || typeof body !== 'object') return {}
      var result = body.result
      return result === undefined || result === null ? {} : result
    }

    /**
     * 把回执里的 `{code, error}` 折成异常。
     *
     * `code` 缺失时给一个稳定码（`BAZAAR_LOGIN_FAILED`）而不是 `String(undefined)`：
     * 后者会在错误对象上留下字面量 `'undefined'`，日志与提示里都看不出这是哪一类失败。
     */
    function loginErrorOf(failure) {
      var code =
        failure.code === undefined || failure.code === null ? 'BAZAAR_LOGIN_FAILED' : failure.code
      return httpError(String(code), messageOf(failure.error), failure)
    }

    /**
     * 轮询回执的三段式：`{state:'pending'}` / `{state:'failed', error}` / `{state:'ok'}`。
     *
     * 返回判据结论而不是布尔：调用方必须能区分「等待」与「失败」，压成一个 `ok` 布尔
     * 就必然有人把 pending 当失败处理——那正是轮询被提前停掉、界面停在未认证的成因。
     *
     * 成功分支**不**再看 `result.error`：`pendingLoginError()` 已经把「done 且带 error」
     * 折成失败，能走到 `ok` 就说明 error 必然为空。抽之前四处都在成功分支里留了一句
     * `if (typeof result.error === 'string' && result.error !== '')`，那是恒假死代码
     * （留着会让后来的人以为这里还有一条未走到的失败通道）。
     */
    function readLoginPoll(body) {
      var result = loginResultOf(body)
      if (result.done !== true) return { state: 'pending' }
      var failure = pendingLoginError(result)
      if (failure !== null) return { state: 'failed', error: loginErrorOf(failure) }
      return { state: 'ok' }
    }

    /**
     * 发起回执：`{state:'ok', loginId, url, region}` / `{state:'failed', error}`。
     *
     * `missingLoginId` 是文案注入点——同一判据、两种说法：工作台与胶囊说
     * 「认证请求未返回 loginId：」，设置页说「登录申请没有返回 loginId：」。
     * 文案是产品判断，重构只搬判据，不顺手统一。
     */
    function readLoginStart(body, missingLoginId) {
      var result = loginResultOf(body)
      if (result.code !== undefined) return { state: 'failed', error: loginErrorOf(result) }
      if (typeof result.loginId !== 'string' || result.loginId === '') {
        return {
          state: 'failed',
          error: httpError(
            'BAZAAR_LOGIN_UNEXPECTED',
            textOf(missingLoginId) + JSON.stringify(result),
          ),
        }
      }
      return {
        state: 'ok',
        loginId: result.loginId,
        url: result.verificationUri === undefined ? null : result.verificationUri,
        region: result.region,
      }
    }

    /**
     * 同步 `login` 动作的回执（豆包这类：动作自己拉起浏览器、等到登录完再返回，
     * 没有 loginId 也就没有轮询）。
     *
     * `actions.<name>` 路由把 provider 的返回值直接写进 body，但也可能套一层
     * `{result}`；两种形状都认，免得哪天路由改成包裹式就静默丢消息。
     * `message` 是已 trim 的文案，空串表示「用调用方的缺省文案」。
     */
    function readLoginDirect(body) {
      if (body === null || typeof body !== 'object') {
        return { state: 'failed', error: loginErrorOf({}) }
      }
      var outcome = body.result === undefined || body.result === null ? body : body.result
      if (outcome.code !== undefined) return { state: 'failed', error: loginErrorOf(outcome) }
      return { state: 'ok', message: textOf(outcome.message) }
    }

    // ── 市场内联认证 kit（工作台与胶囊共用）──────────────────────────────────
    //
    // 「在集市里点一下就给某个库登录」这套流程原本在 `70-session-panel.js` 与
    // `80-picker-and-composer.js` 各抄一遍（四个 useCallback，约 110 行 ×2）。
    // 两份逐字相同，只有两处真实差异：定时器作用域（`panelScope` / `popScope`）
    // 与认证成功后的刷新动作（胶囊侧还要把三个域的缓存一起作废）。
    //
    // 判据本身已在上面抽成 `readLoginPoll` / `readLoginStart` / `readLoginDirect`，
    // 设置页也走同一份——所以「有 `login` 动作的库同步返回、没有的走 loginId 轮询」
    // 这条分流在三个入口给出的结论必然一致。
    //
    // 剩余差异收成三个注入点：`scope` / `refresh` / `getCurrent`。不能用 React context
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
      var refresh = optional(settings, 'refresh')
      // 读「当前正在进行的认证」必须走调用方的 ref：useState 的值在回调闭包里是旧的。
      var getCurrent = optional(settings, 'getCurrent', null)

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
          var outcome = readLoginPoll(body)
          if (outcome.state === 'pending') return
          if (outcome.state === 'failed') throw outcome.error
          scope.releaseDriven(loginId)
          scope.stop('inline-auth:' + providerId)
          patchInlineAuth(providerId, null)
          showNotice('市场认证成功，已自动加载最新数据。')
          await refresh()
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
            var directOutcome = readLoginDirect(direct)
            if (directOutcome.state === 'failed') throw directOutcome.error
            patchInlineAuth(providerId, null)
            showNotice(
              directOutcome.message === ''
                ? '登录完成：已保存该专家库的登录态。'
                : directOutcome.message,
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
          var outcome = readLoginStart(body, '认证请求未返回 loginId：')
          if (outcome.state === 'failed') throw outcome.error
          patchInlineAuth(providerId, { busy: false, loginId: outcome.loginId, url: outcome.url })
          if (outcome.url !== null) openExternalUrl(outcome.url)
          scope.markDriven(outcome.loginId, 'inline-auth:' + providerId)
          scope.start(
            'inline-auth:' + providerId,
            function () {
              void pollInlineAuth(providerId, outcome.loginId)
            },
            1500,
          )
        } catch (error) {
          patchInlineAuth(providerId, null)
          showNotice('未能发起认证：' + messageOf(error), 'error')
        }
      }

      /**
       * 「此刻这一家有没有正在等的 loginId」的唯一读法。
       *
       * 返回**原值**（不 trim）：判空用 `textOf`，但发给服务端的必须是当初
       * `startInlineAuth` 存进去的那个值。这里要是顺手 trim，就成了夹带的行为改动
       * ——收口只该消除重复，不该改语义。
       *
       * 必须走 `getCurrent`（调用方的 ref）而不是闭包里的 `inlineAuth`：`useState` 的值
       * 在回调里是旧的，而轮询/取消恰恰是「发起之后过一会儿才点到」的动作——拿旧值会把
       * 一次还在进行的认证判成「没有」。
       */
      function currentLoginId(providerId) {
        var current = getCurrent()[providerId]
        if (current === undefined || current === null) return ''
        return current.loginId
      }

      /**
       * 「我已完成授权」——手动补一次轮询。
       *
       * 这段判据原先在两屏的 `onPoll` 回调里各写一遍（会话面板 `renderInlineAuthFor`、
       * 胶囊 `MarketPopover` 的接线），而它与 `cancelInlineAuth` 里那条「槽里没有
       * loginId 就不发请求」本是同一件事。抄两份的代价是静默的：谁漏了判空，点一下
       * 这个按钮就发一个 `loginId: undefined` 的请求，而服务端对空 loginId 的回法不在
       * 前端契约里——症状是「有时报错有时什么都不发生」，排查时两屏还各查各的。
       *
       * 返回布尔表示「有没有真的发出去」，调用方据此决定要不要另给提示。
       */
      function pollCurrentInlineAuth(providerId) {
        var loginId = currentLoginId(providerId)
        if (textOf(loginId) === '') return false
        void pollInlineAuth(providerId, loginId)
        return true
      }

      /**
       * 取消：先停定时器再清本地槽，最后通知服务端。顺序不能反——先发请求的话，
       * 服务端回来的那一拍里定时器可能刚好又触发一次轮询，把刚清掉的槽写回去。
       *
       * 读槽必须在清槽**之前**（先拿 `loginId`），否则清完就永远是空串。
       */
      async function cancelInlineAuth(providerId) {
        var loginId = currentLoginId(providerId)
        scope.stop('inline-auth:' + providerId)
        patchInlineAuth(providerId, null)
        if (textOf(loginId) === '') return
        try {
          await postJson(ROUTES.providerAccountsAction(providerId), {
            providerId: providerId,
            action: 'cancel',
            loginId: loginId,
            sessionId: sessionId,
          })
        } catch (error) {
          void error
        }
      }

      return {
        patchInlineAuth: patchInlineAuth,
        pollInlineAuth: pollInlineAuth,
        pollCurrentInlineAuth: pollCurrentInlineAuth,
        startInlineAuth: startInlineAuth,
        cancelInlineAuth: cancelInlineAuth,
      }
    }
