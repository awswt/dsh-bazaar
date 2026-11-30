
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
