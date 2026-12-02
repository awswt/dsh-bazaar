
    // ── 基础设施 ──────────────────────────────────────────────────────────────

    function installStyles() {
      if (typeof document === 'undefined' || document === null) return
      if (document.getElementById(STYLE_ID) !== null) return
      var style = document.createElement('style')
      style.id = STYLE_ID
      style.textContent = CSS
      var host =
        document.head !== null && document.head !== undefined ? document.head : document.body
      if (host !== null && host !== undefined) host.appendChild(style)
    }

    function apiUrl(path) {
      var base = typeof document !== 'undefined' && document !== null ? document.baseURI : undefined
      var text = String(path === undefined || path === null ? '' : path)
      try {
        return new URL(text.replace(/^\/+/, ''), base).toString()
      } catch (error) {
        return text
      }
    }

    function messageOf(error) {
      if (error === null || error === undefined) return '未知错误'
      if (typeof error === 'string') return error
      if (typeof error.message === 'string' && error.message !== '') return error.message
      return String(error)
    }

    function httpError(code, message, detail) {
      var error = new Error(message)
      error.code = code
      if (detail !== undefined) error.detail = detail
      if (detail !== null && typeof detail === 'object' && typeof detail.field === 'string') {
        error.field = detail.field
      }
      return error
    }

    /** 把非 2xx 与 `{ok:false}` 统一折成带 code/field 的异常，界面只读这两者。 */
    async function requestJson(path, init) {
      var options = init === undefined || init === null ? {} : init
      var response
      try {
        response = await fetch(apiUrl(path), options)
      } catch (error) {
        throw httpError('BAZAAR_NETWORK', '请求没有发出去或没有回应：' + messageOf(error))
      }
      var body
      try {
        body = await response.json()
      } catch (error) {
        body = null
      }
      if (body !== null && typeof body === 'object' && body.ok === false) {
        throw httpError(
          typeof body.code === 'string' && body.code !== '' ? body.code : 'HTTP_' + response.status,
          messageOf(body.error === undefined ? body.message : body.error),
          body,
        )
      }
      if (response.ok !== true) {
        throw httpError('HTTP_' + response.status, 'HTTP ' + response.status, body)
      }
      return body === null ? {} : body
    }

    function getJson(path) {
      return requestJson(path, {
        method: 'GET',
        headers: { accept: 'application/json' },
        credentials: 'same-origin',
      })
    }

    function postJson(path, payload) {
      return requestJson(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify(payload === undefined || payload === null ? {} : payload),
      })
    }

    // 一次请求的两种结局折成同一个值形（{ok:true, body} / {ok:false, error}），供 Promise.all
    // 并行取数：状态、账号、连接器三个面板块必须同时 awaited，但其中任何一个失败都不能让整页
    // 抛掉——骨架失败才进错误态，其余两块各自记下自己的错误。三份手抄的 .then(onOk, onErr)
    // 折成一处，改语义只改这里。
    function settle(promise) {
      return promise.then(
        function (body) {
          return { ok: true, body: body }
        },
        function (error) {
          return { ok: false, error: error }
        },
      )
    }

    /**
     * 把 `{groups:[…]}` / `{items:[…]}` 折成「一个 provider 的条目 + 相位」。
     *
     * 分组段返回的组带自己的 status：`undeclared` 是「能力未声明」（不是故障，
     * 页面按能力徽标渲染），只有 `error` 才算这块出错。原先长在 `50-settings.js`
     * （v1.2.75 搬进全局层：设置页的 loadPane/refreshPane 与 60 分片的
     * useSettingsPanes 都要用它，纯函数没有组件依赖）。
     */
    function paneEntries(result) {
      if (result.ok !== true) return { phase: 'error', items: [], message: messageOf(result.error) }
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
    function queryOf(params) {
      var pairs = []
      var keys = Object.keys(params === undefined || params === null ? {} : params)
      for (var index = 0; index < keys.length; index += 1) {
        var key = keys[index]
        var value = params[key]
        if (value === undefined || value === null || value === '') continue
        pairs.push(encodeURIComponent(key) + '=' + encodeURIComponent(String(value)))
      }
      return pairs.length === 0 ? '' : '?' + pairs.join('&')
    }

    function fmtBytes(bytes) {
      var value = Number(bytes)
      if (Number.isFinite(value) !== true || value <= 0) return '0 B'
      if (value < 1024) return value + ' B'
      if (value < 1024 * 1024) return (value / 1024).toFixed(1) + ' KB'
      return (value / (1024 * 1024)).toFixed(1) + ' MB'
    }

    function fmtTime(ms) {
      var value = Number(ms)
      if (Number.isFinite(value) !== true || value <= 0) return '未知'
      try {
        return new Date(value).toLocaleString()
      } catch (error) {
        return String(value)
      }
    }

    function textOf(value) {
      return String(value === undefined || value === null ? '' : value).trim()
    }

    /**
     * 连接器原因文本的归一化：provider 可能给字符串，也可能给
     * `{ code, message }`（豆包 `stateDetail.reason` 就是后者）。
     * 直接 `textOf(object)` 会渲染成 `[object Object]`，设置页 39 个
     * 「只能在豆包内使用」的条目都踩过这个坑。
     */
    function reasonText(value) {
      if (value === undefined || value === null) return ''
      if (typeof value === 'string') return value.trim()
      if (typeof value === 'object') {
        if (value.message !== undefined && value.message !== null) {
          return reasonText(value.message)
        }
        if (value.code !== undefined && value.code !== null) return textOf(value.code)
        return ''
      }
      return textOf(value)
    }

    function copyText(text) {
      var value = String(text === undefined || text === null ? '' : text)
      if (value === '') return Promise.resolve(false)
      try {
        var clipboard = typeof navigator === 'undefined' ? null : navigator.clipboard
        if (
          clipboard !== null &&
          clipboard !== undefined &&
          typeof clipboard.writeText === 'function'
        ) {
          return clipboard.writeText(value).then(function () {
            return true
          })
        }
      } catch (error) {
        return Promise.resolve(false)
      }
      return Promise.resolve(false)
    }

    function openExternalUrl(url) {
      var target = textOf(url)
      if (target === '') return false
      try {
        if (typeof window !== 'undefined' && window !== null && typeof window.open === 'function') {
          window.open(target, '_blank', 'noopener,noreferrer')
          return true
        }
      } catch (error) {
        void error
      }
      return false
    }

    /**
     * 轮询登录的三段式：`{done:false, pending:true}` 是**正常等待**，不是失败。
     *
     * 上游对「还没扫码」回 `code:11217 / msg:'login ing...'`，服务端把它原样放在
     * `result.code` 里（见 lib/provider/domains.js 的 accountAction → wb-login 的
     * pollLogin），前端若把任何非空的 `result.code` 都当异常，就会在授权完成的
     * 那一次之前先把轮询定时器停掉——面板停在「未认证」，而服务端其实早已登录成功。
     * 判据只看 `done`，`code` 仅在 `done === true` 时才是终态错误码。
     */
    function pendingLoginError(result) {
      if (result === null || typeof result !== 'object') return null
      if (result.done !== true) return null
      if (typeof result.error === 'string' && result.error !== '') return result
      if (typeof result.code === 'string' && result.code !== '') return result
      return null
    }

    /**
     * 「这个错误码是不是『需要人再来授权一次』」——前端的唯一判定点。
     *
     * 成员必须与注册层 `lib/provider/errors.js` 的 `AUTH_REQUIRED_CODES` 逐字一致。
     * 这里不能 import 后端模块（client 是单产物 factory，`exports["./client"]` 只有一份
     * `lib/client.js`），所以是两份实现、一份清单；两边由
     * `test/auth-required-codes.test.mjs` 静态对账，成员一分叉就红。
     *
     * 刻意不含 `BAZAAR_CREDENTIALS_MISSING`（宿主没有凭据服务，重授权装不回来）与
     * `BAZAAR_LOGIN_EXPIRED`（扫码会话过期，走账号动作的失败通道，不落在市场 code 上）。
     * 两者在 HTTP 面仍是 401，但「弹不弹授权入口」不能跟着状态码走。
     */
    function isAuthRequiredCode(code) {
      var value = textOf(code)
      return (
        value === 'BAZAAR_PORTAL_AUTH_REQUIRED' ||
        value === 'BAZAAR_MARKET_AUTH_REQUIRED' ||
        value === 'BAZAAR_AUTH_MISSING'
      )
    }

    // 计时器放在工厂顶部：组件卸载后不再持有引用，避免重复定时器。
    var timers = Object.create(null)
    /**
     * 已经由本页面接管轮询的 loginId → 驱动它的定时器 key。
     *
     * 值存 key 而不是 `true`，因为「接管」的判据必须是**某只定时器此刻还在跑**：
     * 组件卸载会 `stopTimersByPrefix` 停掉定时器，若标记还留在表里，重挂后的恢复
     * effect 就会以为「已经有人在轮询」而不再续上——用户扫码成功却永远等不到结果。
     */
    var drivenLogins = Object.create(null)

    function stopTimer(key) {
      if (timers[key] === undefined) return
      try {
        clearInterval(timers[key])
      } catch (error) {
        void error
      }
      delete timers[key]
    }

    function startInterval(key, fn, ms) {
      stopTimer(key)
      var timer = setInterval(fn, ms)
      if (timer !== null && typeof timer === 'object' && typeof timer.unref === 'function') {
        timer.unref()
      }
      timers[key] = timer
      return timer
    }

    /** 标记 / 释放「本页面正在驱动这个 loginId 的轮询」。 */
    function markDriven(loginId, timerKey) {
      var key = textOf(loginId)
      if (key === '') return
      drivenLogins[key] = textOf(timerKey)
    }

    function releaseDriven(loginId) {
      var key = textOf(loginId)
      if (key !== '') delete drivenLogins[key]
    }

    /** 只有「登记过 + 那只定时器还活着」才算正在被驱动。 */
    function isDriven(loginId) {
      var key = textOf(loginId)
      if (key === '') return false
      var timerKey = drivenLogins[key]
      return timerKey !== undefined && timers[timerKey] !== undefined
    }

    function stopTimersByPrefix(prefix) {
      var keys = Object.keys(timers)
      for (var index = 0; index < keys.length; index += 1) {
        if (keys[index].indexOf(prefix) === 0) stopTimer(keys[index])
      }
    }

    /**
     * 打开一个定时器作用域：只停得掉自己登记的那些键。
     *
     * 为什么要有它：`timers` 是一张模块级共享表，而「卸载时清理」的直觉写法是遍历全表
     * （`Object.keys(timers)`）。设置页此前就是这么写的——它一卸载就把胶囊正在跑的授权
     * 轮询一起停掉，用户扫完码永远等不到结果，而面板那边看不出任何异常。键前缀只是
     * 字符串约定，挡不住下一次抄错的遍历；这里把「谁的」变成接口的一部分。
     *
     * 每个屏开自己的作用域（`openTimerScope('login:')` 等），`stopAll()` 只扫本前缀。
     * `drivenLogins` 仍是全表共享：它的语义是「这个 loginId 此刻有没有人在轮询」，
     * 跨屏可见是要求而不是缺陷——面板在轮询时胶囊不该再起第二个。
     */
    function openTimerScope(prefix) {
      var scope = textOf(prefix)
      function keyOf(suffix) {
        return scope + textOf(suffix)
      }
      return {
        prefix: scope,
        key: keyOf,
        start: function (suffix, fn, ms) {
          var key = keyOf(suffix)
          startInterval(key, fn, ms)
          return key
        },
        stop: function (suffix) {
          stopTimer(keyOf(suffix))
        },
        stopAll: function () {
          stopTimersByPrefix(scope)
        },
        /** 登记「本屏正在驱动这个 loginId」，存的是本作用域下的真实键。 */
        markDriven: function (loginId, suffix) {
          markDriven(loginId, keyOf(suffix))
        },
        releaseDriven: releaseDriven,
        isDriven: isDriven,
      }
    }

    /**
     * 上浮面板的锚点测量 + Esc 收起 + 点击外部收起。
     *
     * 为什么抽出来：这段是 75 行纯 DOM 测量，与胶囊的业务状态零耦合，却长在
     * `ComposerEntry` 里（那个组件已经有 17 个 state）。留在原地时，任何一次改胶囊
     * 都要穿过它才能读到 render，而它自己的正确性只取决于三件事：挂哪个节点、
     * 量出来贴在哪、什么时候关。
     *
     * `setActive` 必须是 state setter 本身（React 保证同一引用），关闭时以 `null`
     * 写回——所以这个 hook 的 deps 只有 `active`，不会每次渲染重装一遍监听器。
     * 没有真实 DOM（node 夹具、SSR）时整套降级为 `anchor === null`，面板退回内联渲染。
     *
     * @param {boolean} active 面板是否展开
     * @param {Function} setActive 关闭用的 state setter，关闭值固定为 `null`
     * @param {{hostRef: object, popoverRef: object}} refs 锚点节点与面板节点
     * @returns {{left: number, bottom: number}|null}
     */
    function usePopoverAnchor(active, setActive, refs) {
      var anchorPair = React.useState(null)
      var anchor = anchorPair[0]
      var setAnchor = anchorPair[1]
      var hostRef = refs === undefined || refs === null ? {} : refs.hostRef
      var popoverRef = refs === undefined || refs === null ? {} : refs.popoverRef

      React.useEffect(
        function () {
          if (active !== true) {
            setAnchor(null)
            return undefined
          }
          if (
            typeof window === 'undefined' ||
            window === null ||
            typeof document === 'undefined' ||
            document === null
          ) {
            return undefined
          }
          var updateAnchor = function () {
            var node = hostRef === undefined || hostRef === null ? null : hostRef.current
            if (
              node === null ||
              node === undefined ||
              typeof node.getBoundingClientRect !== 'function'
            ) {
              setAnchor(null)
              return
            }
            var rect = node.getBoundingClientRect()
            var vw = Number(window.innerWidth) || 1024
            var vh = Number(window.innerHeight) || 768
            var popWidth = Math.min(680, Math.max(280, vw - 24))
            // 略微向左居中对齐于整个输入栏，避免贴着右侧偏斜。
            var left = Math.max(12, Math.min(rect.left - 120, vw - popWidth - 12))
            var bottom = Math.max(12, vh - rect.top + 10)
            setAnchor({ left: Math.round(left), bottom: Math.round(bottom) })
          }
          updateAnchor()
          var onKeyDown = function (event) {
            if (event.key === 'Escape') setActive(null)
          }
          var onMouseDown = function (event) {
            var target = event.target
            var hostNode = hostRef === undefined || hostRef === null ? null : hostRef.current
            var popNode =
              popoverRef === undefined || popoverRef === null ? null : popoverRef.current
            if (
              hostNode !== null &&
              hostNode !== undefined &&
              typeof hostNode.contains === 'function' &&
              hostNode.contains(target)
            ) {
              return
            }
            if (
              popNode !== null &&
              popNode !== undefined &&
              typeof popNode.contains === 'function' &&
              popNode.contains(target)
            ) {
              return
            }
            setActive(null)
          }
          if (typeof window.addEventListener === 'function') {
            window.addEventListener('resize', updateAnchor)
            window.addEventListener('scroll', updateAnchor, true)
          }
          if (typeof document.addEventListener === 'function') {
            document.addEventListener('keydown', onKeyDown)
            document.addEventListener('mousedown', onMouseDown)
          }
          return function () {
            if (typeof window.removeEventListener === 'function') {
              window.removeEventListener('resize', updateAnchor)
              window.removeEventListener('scroll', updateAnchor, true)
            }
            if (typeof document.removeEventListener === 'function') {
              document.removeEventListener('keydown', onKeyDown)
              document.removeEventListener('mousedown', onMouseDown)
            }
          }
        },
        [active, setActive, hostRef, popoverRef],
      )

      return anchor
    }

    /**
     * 上浮面板的落点样式：锚点还没量出来时先隐藏，且绝不参与输入栏布局。
     *
     * 为什么单独拎出来：`anchor === null` 的首帧如果退回内联渲染，面板会作为
     * `.bz-host` 的 flex 子项参与布局，把 28px 高的胶囊行撑到 500px 以上并整体
     * 左移；紧接着 `updateAnchor()` 量的正是这个被撑大的矩形，弹窗于是贴到窗口
     * 顶部，用户滚动一次触发重量才回正——三个胶囊（专家 / 技能 / 连接器）共用
     * 这一处根因。挂进 portal 并隐藏不碰输入栏布局，等锚点落地再显示。
     *
     * @param {{left: number, bottom: number}|null} anchor
     * @returns {object} React style
     */
    function popoverPortalStyle(anchor) {
      if (anchor === null) return { visibility: 'hidden' }
      return { left: String(anchor.left) + 'px', bottom: String(anchor.bottom) + 'px' }
    }

    /**
     * 顶栏提示条的完整生命周期：显示、3.5 秒后自动消失、卸载时清定时器。
     *
     * 为什么抽出来：这段逻辑在三个屏里各抄了一遍，而三份实现**互不相同**——
     * 设置页那份没有定时器（提示条永久留在屏幕上，切走再回来还在），会话面板与
     * 胶囊那份有定时器但 cleanup 分散在各自的卸载 effect 里，谁忘了清就是一条
     * 泄漏的 setTimeout。抽成一个 scope 之后，「提示条多久消失」只有一个答案。
     *
     * 与 `openTimerScope` 的分工：那个管的是「轮询 / 授权会话」这类有 key 的周期
     * 任务，可以按前缀批量停；这里只有一条当前提示，没有 key，也不该被批量停掉
     * ——所以不复用它，避免为了统一而给单一场景套一层不必要的键空间。
     *
     * @param {Function} setNotice 提示条 state setter，写入 `{text, kind}`
     * @param {number} [ms] 停留毫秒数，缺省 3500
     * @returns {{show: Function, clear: Function}}
     */
    function openNoticeScope(setNotice, ms) {
      var stay = typeof ms === 'number' && ms > 0 ? ms : 3500
      var timer = null
      function clear() {
        if (timer === null) return
        clearTimeout(timer)
        timer = null
      }
      function show(text, kindOfNotice) {
        clear()
        var payload = { text: text, kind: kindOfNotice === undefined ? 'ok' : kindOfNotice }
        setNotice(payload)
        timer = setTimeout(function () {
          timer = null
          setNotice(null)
        }, stay)
        if (timer !== null && typeof timer === 'object' && typeof timer.unref === 'function') {
          timer.unref()
        }
        return payload
      }
      return { show: show, clear: clear }
    }

    /**
     * 搜索框的输入防抖：等用户停手 `ms` 毫秒再发一次远程检索。
     *
     * 为什么抽出来：会话面板与胶囊各写了一份一模一样的「清旧 timer → 起新 timer」，
     * 而这两处最容易被改坏的地方恰恰是「回车时有没有先把待发的 timer 取消」——
     * 少清一次，回车后会先按旧词再按新词各查一遍。三处（输入、回车、卸载）现在共用
     * 同一个 `cancel()`，没有第二份状态可以漂移。
     *
     * 与 `openNoticeScope` 的区别：提示条只有一个当前值、按时自动消失；防抖每次
     * 输入都替换掉上一次的待执行动作，所以这里收的是「要执行什么」，不是一个值。
     *
     * @param {number} [ms] 静默窗口，缺省 350
     * @returns {{schedule: Function, cancel: Function}}
     */
    function openDebounce(ms) {
      var delay = typeof ms === 'number' && ms > 0 ? ms : 350
      var timer = null
      function cancel() {
        if (timer === null) return
        clearTimeout(timer)
        timer = null
      }
      function schedule(fn) {
        cancel()
        timer = setTimeout(function () {
          timer = null
          fn()
        }, delay)
        if (timer !== null && typeof timer === 'object' && typeof timer.unref === 'function') {
          timer.unref()
        }
        return timer
      }
      return { schedule: schedule, cancel: cancel }
    }

    // ── 最近使用：「常用」分区的唯一数据源 ────────────────────────────────────
    // 后端没有「最近使用」接口，这里在浏览器本地记一份，按分类各留 5 条。
    // 没有 localStorage（含 node 测试夹具）时退回进程内对象，功能不降级。
    var RECENT_KEY = PACKAGE_ID + '-recent'
    var RECENT_LIMIT = 5
    var RECENT_KINDS = [
      { id: 'expert', label: '专家' },
      { id: 'skill', label: '技能' },
      { id: 'connector', label: '连接器' },
    ]
    var recentMemory = null

    function emptyRecent() {
      return { expert: [], skill: [], connector: [] }
    }

    function loadRecent() {
      if (recentMemory !== null) return recentMemory
      var result = emptyRecent()
      try {
        var raw =
          typeof window !== 'undefined' && window !== null && window.localStorage !== undefined
            ? window.localStorage.getItem(RECENT_KEY)
            : null
        if (typeof raw === 'string' && raw !== '') {
          var parsed = JSON.parse(raw)
          if (parsed !== null && typeof parsed === 'object') {
            for (var index = 0; index < RECENT_KINDS.length; index += 1) {
              var kind = RECENT_KINDS[index].id
              if (Array.isArray(parsed[kind])) result[kind] = parsed[kind].slice(0, RECENT_LIMIT)
            }
          }
        }
      } catch (error) {
        void error
      }
      recentMemory = result
      return result
    }

    function saveRecent(store) {
      recentMemory = store
      try {
        if (typeof window !== 'undefined' && window !== null && window.localStorage !== undefined) {
          window.localStorage.setItem(RECENT_KEY, JSON.stringify(store))
        }
      } catch (error) {
        void error
      }
    }

    function rememberRecent(kind, item) {
      var store = loadRecent()
      var id = textOf(item.id === undefined ? item.slug : item.id)
      if (id === '') return
      var list = Array.isArray(store[kind]) ? store[kind].slice() : []
      list = list.filter(function (entry) {
        return textOf(entry.id) !== id || textOf(entry.providerId) !== textOf(item.providerId)
      })
      list.unshift({
        id: id,
        name: textOf(item.name === undefined ? item.displayName : item.name),
        providerId: textOf(item.providerId),
        description: textOf(item.description).slice(0, 120),
      })
      store[kind] = list.slice(0, RECENT_LIMIT)
      saveRecent(store)
    }

    function recentOf(kind) {
      var store = loadRecent()
      var list = store[kind]
      return Array.isArray(list) ? list.slice(0, RECENT_LIMIT) : []
    }

    function kindLabel(kind) {
      for (var index = 0; index < RECENT_KINDS.length; index += 1) {
        if (RECENT_KINDS[index].id === kind) return RECENT_KINDS[index].label
      }
      return kind
    }

    /** 条目稳定键：同一 id 在不同 provider 下是两条，必须双键。 */
    function itemKey(providerId, id) {
      return textOf(providerId) + ':' + textOf(id)
    }

    /** 判定某专家行是否为当前已选专家（兼容门户 expert_id 与本地已装 plugin slug）。 */
    function isExpertSelected(currentExpert, row) {
      if (
        currentExpert === null ||
        currentExpert === undefined ||
        row === null ||
        row === undefined
      ) {
        return false
      }
      var curProvider = textOf(currentExpert.providerId)
      if (curProvider !== '' && curProvider !== textOf(row.providerId)) return false
      var curId = textOf(currentExpert.id)
      var rowId = textOf(row.id)
      if (curId !== '' && curId === rowId) return true
      var curPlugin = textOf(currentExpert.plugin)
      var rowPlugin = row.raw !== null && row.raw !== undefined ? textOf(row.raw.plugin) : ''
      if (
        curPlugin !== '' &&
        (curPlugin === rowId || (rowPlugin !== '' && curPlugin === rowPlugin))
      ) {
        return true
      }
      return false
    }

    function recentKeysOf(kind) {
      var rows = recentOf(kind)
      var keys = []
      for (var index = 0; index < rows.length; index += 1) {
        keys.push(itemKey(rows[index].providerId, rows[index].id))
      }
      return keys
    }

    /**
     * providerId → 人能读的显示名。找不到就退回 id 本身。
     *
     * 两屏都要在跨库冲突徽标里写「谁装过」，此前各抄一份、各自遍历不同的列表
     * （工作台先查 enabledProviders 再查 providers.items，胶囊只查已启用的），
     * 于是同一个 id 在两屏可能显示不同名字。判据收敛到这里，调用方只负责把
     * 「候选列表」按自己的语义排好序传进来。
     */
    function providerNameOf(items, providerId) {
      var wanted = textOf(providerId)
      var list = Array.isArray(items) ? items : []
      for (var index = 0; index < list.length; index += 1) {
        if (list[index] !== null && list[index] !== undefined && list[index].id === wanted) {
          return textOf(list[index].displayName) === '' ? wanted : list[index].displayName
        }
      }
      return wanted
    }

    /**
     * 「按哪个候选列表给 providerId 取显示名」的策略，只写一处。
     *
     * 先按已启用列表、再退回全量列表。这一步不是可有可无的防御：冲突归属
     * (`installedBy`) 与报错来源都可能是**当前已禁用**的库——它装过技能，后来被关掉。
     * 只查已启用列表就会让同一个库在工作台显示成「豆包」、在胶囊显示成裸 id
     * `doubao`（`client-name-helpers.test.mjs` 记的正是这个症状）。v1.2.15 把取名
     * 动作收敛成 `providerNameOf` 之后，**候选列表**仍是两屏各自手拼的——工作台
     * 写了 `.concat(全量)`、胶囊没写，于是分叉只挪了个位置。收成这座工厂之后，
     * 「先查哪份、退回落哪份」只有一个地方能决定。
     */
    function providerNamer(enabled, all) {
      var enabledList = Array.isArray(enabled) ? enabled : []
      var allList = Array.isArray(all) ? all : []
      // 拼一次就够：返回的 nameOf 会在渲染里被调多次（每行冲突、每个报错分组）。
      var candidates = enabledList.concat(allList)
      return function nameOf(providerId) {
        return providerNameOf(candidates, providerId)
      }
    }

    /**
     * 技能被别的库装过 → 返回那家的显示名，否则返回空串。
     *
     * 判据只看 `installedBy` 与自身 providerId 是否不同：同一家库自己装的属于「已安装」，
     * 不是冲突。跨来源同名不覆盖、不加后缀是仓库既定语义（`.dsh/skills/<slug>/` 只有一个
     * 目标目录），所以这里既不能「覆盖安装」也不能「自动改名」。
     */
    function conflictOwnerNameOf(row, nameOf) {
      if (row === null || row === undefined) return ''
      var owner =
        row.installedBy === null || row.installedBy === undefined ? '' : textOf(row.installedBy)
      if (owner === '' || owner === row.providerId) return ''
      return typeof nameOf === 'function' ? nameOf(owner) : owner
    }

    /**
     * 拉一次 `ROUTES.providers` 并归一成 `{items, activeProviders, initialized}`。
     *
     * 三屏（设置页、工作台、胶囊）各写一遍时已经漂了三处：设置页在失败时保留
     * `phase:'error'` 的完整信封，工作台与胶囊只留 `{items:[], activeProviders:[]}`；
     * `initialized` 只有屏 B 两屏读（用来决定要不要自动激活）。归一到这里之后，
     * 「读哪几个字段」只有一处判定，各屏只负责把自己那份 state 装回去。
     *
     * 抛错语义保持原样：非 2xx / 网络错误直接抛给调用方，由各屏决定怎么落 error 态。
     */
    async function fetchProviders(sessionId) {
      var body = await getJson(ROUTES.providers + queryOf({ sessionId: sessionId }))
      return {
        items: Array.isArray(body.items) ? body.items : [],
        activeProviders: Array.isArray(body.activeProviders) ? body.activeProviders : [],
        initialized: body.initialized !== false,
        defaultProvider: body.defaultProvider === undefined ? null : body.defaultProvider,
      }
    }

    /**
     * 按 key 改一份 map 型 state，返回新对象（不就地改入参）。
     *
     * 这类写法原先散在四份源码的十三处，逐字都是
     * `var next = Object.assign({}, previous); next[key] = value; return next`。
     * 十三处逐字相同的代价不是行数，是**多写一行 `return` 的机会**：漏了它，
     * React 收到 `undefined`，整份 state 变成空、界面下一帧直接炸。
     * 收敛成一句 `patchMapState(previous, key, value)` 之后这类失误不可能再写出来。
     *
     * @param {object} previous 旧 map；非对象按空对象处理
     * @param {string} key 要写的键
     * @param {*} value 新值
     * @returns {object} 新 map
     */
    function patchMapState(previous, key, value) {
      var base =
        previous === null || previous === undefined || typeof previous !== 'object' ? {} : previous
      var next = Object.assign({}, base)
      next[key] = value
      return next
    }

    /**
     * 三域（专家/技能/连接器）各自那份 state 的空值。
     *
     * `domains` / `queryMap` / `categoryMap` 三份 state 的键集必须一模一样——少一个键，
     * `domains[kind]` 就是 `undefined` 而不是 `null`，各处 `=== null` 判据会漏。
     * 原先三处 `{expert: ..., skill: ..., connector: ...}` 字面量手写，另有四处在
     * 「清三域缓存」时重写整份 `domains`。键集改成按 `RECENT_KINDS` 生成，
     * 新增一个域时只要动那一处。
     *
     * @param {*} empty 每个键的初始值（`null` 或 `''`）
     * @returns {object}
     */
    function domainMap(empty) {
      var result = {}
      for (var index = 0; index < RECENT_KINDS.length; index += 1) {
        result[RECENT_KINDS[index].id] = empty
      }
      return result
    }

    /**
     * 在「本会话启用的库」这份 id 列表上切一个 id，返回新数组。
     *
     * 原先两个屏各写一遍这段算法（会话面板的开关按钮、胶囊的来源胶囊），两份的判据
     * 还不一样：一份拿已经算好的 `on` 布尔决定增删，另一份拿 `indexOf` 的 `-1` 决定。
     * 列表里不会出现重复 id 时两者等价，但「等价」是靠数据巧合，不是靠代码——
     * 只要有一处把同一个 id 塞两次，两份就开始给出不同结果。
     *
     * 不修改入参：`slice()` 之后 `push` / `splice`，调用方拿到的永远是新数组。
     */
    function toggleInList(list, id) {
      var next = Array.isArray(list) ? list.slice() : []
      var at = next.indexOf(id)
      if (at === -1) next.push(id)
      else next.splice(at, 1)
      return next
    }

    /**
     * 从 `providers` 这份 state 里取出「本会话启用了哪几家库」。
     *
     * 原先有两种写法：会话面板用 `Array.isArray(providers.activeProviders) ? ... : []`，
     * 胶囊用 `providers.phase === 'ready' ? providers.activeProviders.slice() : []`。
     * 后者是错的：`applyActive` 回填时保留了 `previous.phase`，所以「刚切换完」那一刻
     * `phase` 还是 `'loading'`、`activeProviders` 已经是新值——按 `phase` 判会返回空数组，
     * 表现是「刚勾上的库在胶囊里看不到，要等下一次重新取数才出现」。
     *
     * 判据只该是「这个字段有没有」，不是「整份 state 到哪一步了」。
     */
    function activeProviderIds(providers) {
      if (providers === null || providers === undefined || typeof providers !== 'object') return []
      if (!Array.isArray(providers.activeProviders)) return []
      return providers.activeProviders
    }

    /**
     * 新会话要不要自动启用「所有已就绪的库」，以及启用哪几家。
     *
     * 判据原先在两个屏的 `loadProviders` 里各写一遍，逐字相同但落点不同（一份内联
     * `postJson`、一份复用 `applyActive`），屏 A 还漏了换会话时的 ref 重置。
     *
     * 返回 `null` 表示不必激活；返回 `string[]` 是要激活的 id 列表。
     * 调用方负责另外两个判据——`sessionId` 非空（props 判据）与
     * `autoActivatedRef.current !== true`（ref 状态，防重复）——它们不属于
     * 「这份响应说明什么」，留在这里会让函数签名开始收组件内部状态。
     *
     * `initialized === false` 才是「这个会话还没定过」，缺字段按已初始化处理：
     * 老版本服务端不回 `initialized`，那时不该凭空替用户选库。
     */
    function autoActivatePlan(body) {
      if (body === null || body === undefined || typeof body !== 'object') return null
      if (body.initialized !== false) return null
      var active = Array.isArray(body.activeProviders) ? body.activeProviders : []
      if (active.length !== 0) return null
      var items = Array.isArray(body.items) ? body.items : []
      var ids = items
        .filter(function (item) {
          return item !== null && item !== undefined && item.enabled !== false
        })
        .map(function (item) {
          return item.id
        })
        .filter(function (id) {
          return textOf(id) !== ''
        })
      return ids.length === 0 ? null : ids
    }

    /**
     * 「切换本会话启用的库」这一件事的唯一实现。
     *
     * 原先两个屏各写一份 `applyActive`，POST 与本地回填都一样，但**副作用不一样**：
     * 会话面板会提示「已在当前会话启用 N 个来源」/「已清空本会话的来源」，胶囊什么都不说
     * （点了来源胶囊界面毫无反馈，用户只能靠胶囊自己变灰去猜）；胶囊还会清空三域缓存，
     * 会话面板不清（它靠 `activeKey` 变化触发重取，路径不同）。
     *
     * 现在统一：成功提示两屏都有；`resetDomains` 由调用方注入——有域缓存要清的屏传，
     * 没有的传 `undefined`。这不是「按屏分支」，是「这份 deps 里有没有这一项」。
     *
     * 本地回填必须保留 `previous.message`：清空它会抹掉正在显示的 provider 级错误。
     * `phase` 也保留——回填的是「选择」，不是「取数进度」。
     *
     * @param {{getSessionId: function(): string, setProviders: function, setTick: function,
     *   showNotice: function, resetDomains?: function}} deps
     * @returns {{apply: function(string[]): Promise<void>}}
     */
    function createActiveSwitcher(deps) {
      async function apply(nextIds, options) {
        var opts = options === undefined || options === null ? {} : options
        try {
          await postJson(ROUTES.providersActive, {
            sessionId: deps.getSessionId(),
            activeProviders: nextIds,
          })
          // 写成功后立刻本地回填：开关与卡片都读 `providers.activeProviders`，
          // 不回填就要等下一次整份重取，中间那一下点击会拿着旧集算出同样的 next，
          // 看上去就是「点第二次没反应」。
          deps.setProviders(function (previous) {
            return {
              phase: previous.phase,
              items: previous.items,
              message: previous.message,
              activeProviders: nextIds.slice(),
            }
          })
          if (typeof deps.resetDomains === 'function') deps.resetDomains()
          // `silent` 只给「新会话自动全选」用：那不是用户点的，不该弹一条
          // 「已在当前会话启用 3 个来源」——挂载瞬间冒出来的提示等于噪音。
          if (opts.silent !== true) {
            deps.showNotice(
              nextIds.length === 0
                ? '已清空本会话的来源：全不勾选是合法空态，勾选任意一家即可继续浏览。'
                : '已在当前会话启用 ' + String(nextIds.length) + ' 个来源。',
            )
          }
          deps.setTick(function (previous) {
            return previous + 1
          })
        } catch (error) {
          if (opts.silent === true) return
          deps.showNotice('切换失败：' + messageOf(error), 'error')
        }
      }
      return { apply: apply }
    }

    /**
     * 「把 Provider 集合读进 state」这一件事的唯一实现。
     *
     * 抽之前两个屏各写一份 `loadProviders`，语义已经漂到「同一件事三种结果」：
     *
     * - 成功分支：会话面板写 `{phase, items, activeProviders, message: null}`，
     *   胶囊不写 `message`——于是 `providers.message` 退化成 `undefined`，
     *   和 `domainState()` 定下的「八字段一次写全」是同一类毛病；
     * - 失败分支：会话面板带 `message: messageOf(error)`，胶囊**把 error 整个丢掉**
     *   （`catch (error) { setProviders({...}); void error }`）——失败原因当场蒸发；
     * - 新会话自动全选：会话面板内联一次 `postJson` 自己回填自己 `setTick`，
     *   失败 `void err` 静默吞；胶囊复用 `applyActive`。同一件事两套副作用。
     *
     * 后果最重的是失败分支：会话面板拿 `providers.message` 渲染「读取失败」的原因，
     * 胶囊根本没有这段渲染，用户看到的是三个胶囊的计数一起变 0、一个字都不说为什么。
     * 补完 loader 之后胶囊那边还要补 error 态的文案与重试入口（见 `80-picker-and-composer.js`
     * 的 `MarketPopover`），否则「读到空」和「读失败」在界面上仍然是同一个样子。
     *
     * 自动全选的三个判据分开注入，因为它们来源不同：`sessionId` 非空是 props 判据、
     * `autoActivatedRef` 是组件 ref 状态、`autoActivatePlan()` 是「这份响应说明什么」。
     * 前两个不进本函数——把组件内部状态收进签名，等于把「读一份响应」变成「管一个组件」。
     *
     * @param {{getSessionId: function(): string, setProviders: function,
     *   readAutoActivated: function(): boolean, markAutoActivated: function,
     *   autoActivate: function(string[]): Promise<void>}} deps
     * @returns {{load: function(): Promise<object|null>}}
     */
    /**
     * 「注入点没给就当成空实现」的统一写法。
     *
     * 抽之前 `typeof settings.x === 'function' ? settings.x : function () { return ... }`
     * 在两个 auth kit 里逐字各写一遍（`refresh` / `onAuthorized` / `getCurrent` /
     * `onEnabled` / `setConfirm` 五个），而这两份注入面本来就重叠。漏归一处的后果不是
     * 「没注入就不刷新」，是 `settings.refresh()` 直接 `TypeError`——所以判据只留这一处。
     *
     * `fallbackValue` 让「默认返回 undefined」与「默认返回 null」用同一个函数表达：
     * `getCurrent` 的调用方会 `current[providerId]` 直接下标，给 undefined 与给 null
     * 在「有没有值」上等价，但写成两个分支就是两份判据。
     */
    function optional(settings, name, fallbackValue) {
      return typeof settings[name] === 'function'
        ? settings[name]
        : function () {
            return fallbackValue
          }
    }

    function createProviderLoader(deps) {
      async function load() {
        var body
        try {
          body = await fetchProviders(deps.getSessionId())
        } catch (error) {
          // 失败态同样要把 `message` 写进去：不写就没有任何地方能说清为什么失败。
          deps.setProviders({
            phase: 'error',
            items: [],
            activeProviders: [],
            message: messageOf(error),
          })
          return null
        }
        deps.setProviders({
          phase: 'ready',
          items: body.items,
          activeProviders: body.activeProviders,
          message: null,
        })
        var autoIds =
          textOf(deps.getSessionId()) !== '' && deps.readAutoActivated() !== true
            ? autoActivatePlan(body)
            : null
        if (autoIds === null) return body
        deps.markAutoActivated()
        // 走注入的 `autoActivate`（两屏都是 `applyActive` 且带 `{silent: true}`）：
        // 内联一份 `postJson` 就没有本地回填、没有 tick、没有换库后的域缓存作废。
        await deps.autoActivate(autoIds)
        return body
      }

      return { load: load }
    }

    /**
     * 「把本会话的面板状态读进 state」这一件事的唯一实现。
     *
     * 抽之前两个屏各写一份 `loadPanel`，同一份 `ROUTES.state` 响应被装成两种形状：
     *
     * - 会话面板：`setPanel({phase:'ready', data: payload, message: null})`，失败写
     *   `{phase:'error', data: null, message: messageOf(error)}`，成功后再调
     *   `props.onStateChange(payload)` 把同一份 payload 往上传；
     * - 胶囊：`setPanel(body.state === undefined ? body : body.state)`——**裸 payload**，
     *   没有信封；失败 `setPanel(null)` 且 `void error`，失败原因当场蒸发。
     *
     * 后果不是「代码不好看」，是同一份响应在两个屏被解释成不同的事：胶囊那边 `panel`
     * 既可能是 `null`（还没取 / 取失败）也可能是 payload（取到了），所以每个消费点都得写
     * `panel !== null && Array.isArray(panel.experts)`；而「取失败」和「还没取」都是
     * `null`，界面上永远分不开——专家胶囊的副标题在失败时变成空串，和「用户一个专家都
     * 没用过」长得一模一样。
     *
     * 统一成信封之后 `phase` 承担这个区分，`data` 只在 `ready` 时有值。`onStateChange`
     * 保持可选注入：胶囊把它一路传给内嵌的 `SessionPanel`（由后者自己调），本层不重复调。
     *
     * @param {{getSessionId: function(): string, setPanel: function,
     *   onStateChange?: function(object): void}} deps
     * @returns {{load: function(): Promise<object|null>}}
     */
    function createPanelLoader(deps) {
      async function load() {
        var body
        try {
          body = await getJson(ROUTES.state + queryOf({ sessionId: deps.getSessionId() }))
        } catch (error) {
          // 原因必须留在 `message` 里：面板承载专家与分类两组数据，任一组读不到，界面
          // 就退回「没有专家」与内置分类——那是一个看起来完全正常的空态。
          deps.setPanel({ phase: 'error', data: null, message: messageOf(error) })
          return null
        }
        var payload = body.state === undefined ? body : body.state
        deps.setPanel({ phase: 'ready', data: payload, message: null })
        if (typeof deps.onStateChange === 'function') deps.onStateChange(payload)
        return payload
      }

      return { load: load }
    }

    /**
     * 连接器一行「状态标签 + 动作按钮」的唯一判定。
     *
     * 此前这段判定有两份：屏 A 的 `ConnectorBlock`（`lib/client/40-provider-blocks.js`）
     * 和屏 B 的 `RowActions`（`lib/client/60-market-data.js`）。两份都在注释里自称
     * 「唯一判定点」，结果
     * `external` / `unsupported` / `session-disabled` 三个状态在三屏各说各话——同一个
     * 连接器，设置页说「已连接」并给「清除授权」，会话面板说「已连接（外部管理）」
     * 且不给按钮。用户看到的是「这个插件坏了」。
     *
     * 所以判定收在这里，两个渲染器只负责布局：设置页渲染成 `ul > li`，会话面板渲染成
     * 右侧动作列。判定与 provider 侧的 `defaultView()`（`stateKey` 唯一权威）对齐，
     * 不在这里另排一套优先级。
     *
     * @param {object} item 连接器条目：可以是 provider 原始形状，也可以是 `rowsOf`
     *   归一化后的行（后者带 `raw`，判定会优先读归一化字段）。
     * @param {{scope?: string, sessionDisabled?: boolean, inactive?: boolean, busy?: boolean}} [context]
     *   `scope` 取 `'settings'` 或 `'session'`——已连接行的危险动作不同：设置页是
     *   `remove`（只删本 provider 的授权记录），会话面板是 `disconnect`（卸挂载 + 删令牌）。
     *   `sessionDisabled` 只由会话面板传（设置页不挂会话）；`inactive` 是「该 Provider
     *   被全局禁用」；`busy` 是「这一行正在发请求」。
     * @returns {{tag: {kind: string, text: string, title: string}, actions: Array<object>, reason: (string|null)}}
     */
    function connectorActionPlan(item, context) {
      var source = item === null || item === undefined ? {} : item
      var raw = source.raw === undefined || source.raw === null ? source : source.raw
      var state = raw.state === undefined || raw.state === null ? {} : raw.state
      var ctx = context === undefined || context === null ? {} : context
      var stateKey = textOf(source.stateKey) !== '' ? textOf(source.stateKey) : textOf(raw.stateKey)
      var connected =
        source.connected === true ||
        raw.connected === true ||
        state.connected === true ||
        stateKey === 'connected' ||
        stateKey === 'external'
      // provider 的 `defaultView()` 同时给两种形状：`stateKey` 为 `authorizing`（新形状）
      // 与 `state.authorizing`（老形状），而 `state.connecting` 是更早的第三种写法。
      // 三条都要认——只认 `connecting` 会让授权中的连接器在三屏都显示成「需授权」，
      // 用户以为流程没开始，再点一次「授权」就撞上 provider 的 `CONNECTOR_AUTH_BUSY`。
      var connecting =
        source.authorizing === true ||
        state.authorizing === true ||
        state.connecting === true ||
        stateKey === 'authorizing'
      var unmountable = raw.mountable === false
      // 豆包云端/客户端托管的连接器：不是「缺凭据」，而是上游只给元数据、不向外部
      // MCP 客户端下发 endpoint。视图层必须把它和「可填写凭据」分开，否则用户会一直
      // 在错误的授权弹层里找入口。WorkBuddy 的等价字段是 `unsupported`/CLI 套件。
      var providerHosted = raw.providerHosted === true || source.providerHosted === true
      // 目录只读只认老形状（没有 stateKey 的 provider）；新形状走自己的 stateKey，
      // 否则会把 `connectable` 压成「目录条目」——用户看到的是一排复制按钮。
      var catalogOnly =
        stateKey === '' &&
        (source.catalogOnly === true || raw.catalogOnly === true || raw.category === 'catalog') &&
        connected !== true
      var sessionDisabled = ctx.sessionDisabled === true || stateKey === 'session-disabled'
      var inactive = ctx.inactive === true
      var busy = ctx.busy === true
      var reason = ''
      if (raw.stateDetail !== undefined && raw.stateDetail !== null) {
        reason = reasonText(raw.stateDetail.reason)
      }
      if (reason === '' && state.reason !== undefined && state.reason !== null) {
        reason = reasonText(state.reason)
      }

      // 每个分支都会给 tag 赋值（末尾 else 兜底），所以这里不写初值——写了也是死赋值。
      var tag
      var actions = []
      function push(key, kind, label, busyLabel, data) {
        actions.push({
          key: key,
          kind: kind,
          label: label,
          busyLabel: busyLabel,
          data: data,
          disabled: inactive || busy,
        })
      }

      if (catalogOnly === true) {
        tag = { kind: 'muted', text: '目录条目', title: '' }
      } else if (stateKey === 'external') {
        // 由别的插件（dsh-mcp-connector）建立并持有授权：本插件能看到、但不动它的配置，
        // 也不断开它的连接。provider 侧的 `disconnectFor` 对这类条目直接回
        // `CONNECTOR_EXTERNAL`，所以界面上不能给按钮——给了只会换来一次报错。
        tag = { kind: 'info', text: '已连接（外部管理）', title: reason }
      } else if (stateKey === 'unsupported') {
        tag = { kind: 'muted', text: raw.kind === 'cli' ? 'CLI 套件' : '非 MCP', title: reason }
      } else if (stateKey === 'connectable' && connected !== true) {
        tag = { kind: 'info', text: '可连接', title: reason }
        push('connect', 'primary', '连接', '连接中…', 'connect-connector')
      } else if (stateKey === 'needs-config') {
        tag =
          providerHosted === true
            ? { kind: 'muted', text: '豆包云端托管', title: reason }
            : unmountable === true
              ? { kind: 'muted', text: '只能在豆包内使用', title: reason }
              : { kind: 'warn', text: '需填写凭据', title: reason }
        // 端点没下发到本机时给「填写」是骗人的：`connect` 会在 mountable 判定处直接
        // 报「没有可用的 mcp_config」。所以只说清事实，不给按钮。
        if (unmountable !== true) {
          push('authorize', 'primary', '填写', '填写中…', 'authorize-connector')
        }
      } else if (connected === true) {
        tag = {
          kind: sessionDisabled ? 'muted' : 'ok',
          text: sessionDisabled ? '本会话停用' : '已连接',
          title: reason,
        }
        push(
          'toggle',
          'ghost',
          sessionDisabled ? '启用' : '停用',
          sessionDisabled ? '启用中…' : '停用中…',
          'toggle-connector',
        )
        // 已连接行的危险动作按 scope 分流：设置页只删本 provider 的授权记录（`remove`），
        // 会话面板卸挂载并删令牌（`disconnect`）。两者语义不同，不能共用一个按钮。
        if (ctx.scope === 'session') {
          push('disconnect', 'danger', '断开', '断开中…', 'disconnect-connector')
        } else if (ctx.scope === 'settings') {
          push('remove', 'danger', '清除授权', '清除中…', 'revoke')
        }
      } else if (connecting === true) {
        tag = { kind: 'loading', text: '授权中', title: reason }
        push('authorize', 'primary', '继续授权', '继续授权中…', 'authorize-connector')
      } else {
        tag = { kind: 'warn', text: '需授权', title: reason }
        push('authorize', 'primary', '授权', '授权中…', 'authorize-connector')
      }

      return { tag: tag, actions: actions, reason: reason === '' ? null : reason }
    }
