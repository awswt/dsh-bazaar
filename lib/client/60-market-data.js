    // ── 屏 B：集市面板的数据层 ────────────────────────────────────────────────

    /**
     * 分类标签：按域给固定的几组（空 id = 全部）。
     *
     * 专家的 data/eng/doc 三个领域分类与原型一致：值来自 provider 自己在条目上声明的
     * `category`，不是这里凭空分区。空 id 仍然表示「不筛」，所以过滤器不必区分
     * 「没点过」和「点了全部」。
     */
    var CATEGORIES = {
      expert: [
        { id: '', label: '全部' },
        { id: 'data', label: '数据' },
        { id: 'eng', label: '工程' },
        { id: 'doc', label: '文档' },
        { id: 'installed', label: '已安装' },
      ],
      skill: [
        { id: '', label: '全部' },
        { id: 'skillMarket', label: '技能市场' },
        { id: 'installed', label: '已安装' },
      ],
      connector: [
        { id: '', label: '全部' },
        { id: 'connected', label: '已连接' },
        { id: 'authorize', label: '需授权' },
        { id: 'disabled', label: '本会话停用' },
      ],
    }

    var SEARCH_PLACEHOLDER = {
      expert: '搜索专家名称、专长领域…',
      skill: '搜索技能…',
      connector: '搜索连接器或工具…',
    }

    /**
     * 分类标签：专家优先消费服务端 `/dsh-bazaar/state` 返回的真实市场分类，
     * 缺失时退回内置兜底分组；技能与连接器使用固定语义标签。
     */
    function categoriesFor(kind, panelData) {
      if (
        kind === 'expert' &&
        panelData !== null &&
        panelData !== undefined &&
        Array.isArray(panelData.categories) &&
        panelData.categories.length > 0
      ) {
        var dynamic = [{ id: '', label: '全部' }]
        var seen = { '': true, installed: true }
        var limit = Math.min(panelData.categories.length, 8)
        for (var i = 0; i < limit; i += 1) {
          var item = panelData.categories[i]
          if (item === null || item === undefined) continue
          var cid = textOf(item.id)
          var cname = textOf(item.name === undefined ? item.label : item.name)
          if (cid === '' || cname === '' || seen[cid] === true) continue
          seen[cid] = true
          dynamic.push({ id: cid, label: cname })
        }
        dynamic.push({ id: 'installed', label: '已安装' })
        return dynamic
      }
      return CATEGORIES[kind] === undefined ? [] : CATEGORIES[kind]
    }

    /** 把下一页分组按 providerId 追加合并进已有分组（避免重复行）。 */
    function mergeDomainGroups(previousGroups, nextGroups) {
      var prev = Array.isArray(previousGroups) ? previousGroups : []
      var next = Array.isArray(nextGroups) ? nextGroups : []
      var out = prev.slice()
      for (var n = 0; n < next.length; n += 1) {
        var incoming = next[n]
        var at = -1
        for (var p = 0; p < out.length; p += 1) {
          if (out[p].providerId === incoming.providerId) at = p
        }
        if (at === -1) {
          out.push(incoming)
          continue
        }
        var base = out[at]
        var seen = Object.create(null)
        var mergedItems = []
        var baseItems = Array.isArray(base.items) ? base.items : []
        var addItems = Array.isArray(incoming.items) ? incoming.items : []
        for (var i = 0; i < baseItems.length; i += 1) {
          var keyA = textOf(baseItems[i].slug || baseItems[i].id)
          if (keyA !== '') seen[keyA] = true
          mergedItems.push(baseItems[i])
        }
        for (var j = 0; j < addItems.length; j += 1) {
          var keyB = textOf(addItems[j].slug || addItems[j].id)
          if (keyB !== '' && seen[keyB] === true) continue
          if (keyB !== '') seen[keyB] = true
          mergedItems.push(addItems[j])
        }
        out[at] = Object.assign({}, incoming, { items: mergedItems })
      }
      return out
    }

    /**
     * 域取数状态的唯一构造点（八字段）。
     *
     * 抽之前两个屏各自手写这种字面量六次，字段集互不一致：会话面板的初值只有
     * `{phase, groups, message}`，`retryGroup` 的 loading 也只写三字段——于是 `hasMore`
     * 变成 `undefined`，下游 `current.hasMore !== true` 静默早退，表现为「点一次单库重试，
     * 加载更多按钮就没了」。这里一次写全，调用方只覆盖真正变化的字段。
     *
     * `remoteQuery` / `remoteCategory` 也必须给默认值：它们是「上次真正打到远端的查询」
     * 的证据，`loadMore` 靠它们续页；缺省成空串表示「没问过远端」。
     */
    function domainState(phase, patch) {
      var base = {
        phase: phase,
        groups: [],
        hasMore: false,
        page: 1,
        total: 0,
        remoteQuery: '',
        remoteCategory: '',
        message: null,
      }
      return patch === undefined || patch === null ? base : Object.assign(base, patch)
    }

    /**
     * 从已有域状态里取出「翻页与远端证据」这一组字段。
     *
     * 取数期间和取数失败之后都必须原样留着它们：`hasMore` / `page` / `total` 是分页
     * 能不能续上的全部依据，`remoteQuery` / `remoteCategory` 是「上次真正打到远端的是什么」。
     * 原先单库重试把它们一起丢成缺省值——重试成功后靠 `result` 补回来，重试失败就永久
     * 停在 `loading`：分组还在、`hasMore` 已是 `false`，界面一直转圈且没有出口。
     */
    function domainCarry(previous) {
      var base = previous === null || previous === undefined ? {} : previous
      return {
        groups: Array.isArray(base.groups) ? base.groups : [],
        hasMore: base.hasMore === true,
        page: Number(base.page) > 0 ? Number(base.page) : 1,
        total: Number(base.total) > 0 ? Number(base.total) : 0,
        remoteQuery: textOf(base.remoteQuery),
        remoteCategory: textOf(base.remoteCategory),
      }
    }

    /** 取数中的域状态：换 `phase`，其余照抄上一个状态。 */
    function domainLoading(previous) {
      return domainState('loading', domainCarry(previous))
    }

    /**
     * 取数失败后的域状态：手上还有内容就退回 ready 保住它，什么都没有才让位给错误页。
     *
     * 判据是「上一个状态里有没有分组」，不是「哪一处调用」——换搜索词、单库重试、
     * 切库首载都会走到这里，前两种手上已有内容（整域换错误页会把好的库一起抹掉），
     * 后一种本来就是空的（此时错误页才是对的）。
     */
    function domainFailed(previous, message) {
      var carried = domainCarry(previous)
      // 保住内容不等于吞掉错误：`message` 必须带上，否则用户只看到「内容还在」，
      // 不知道刚才那一下其实失败了。
      if (carried.groups.length > 0) {
        return domainState('ready', Object.assign(carried, { message: message }))
      }
      return domainState('error', { message: message })
    }

    /**
     * 「取下一页」的守卫与收尾只有一份。
     *
     * 抽之前两个屏各写一份，守卫集**不一致**：会话面板判 `hasMore`、判 `loadingMore`、
     * 还判「本会话一家库都没启用」；胶囊漏了最后一条，于是「取消最后一家库的勾选、
     * 立刻点加载更多」会一路走到「按空 ids 取一页」那条路，把已经取好的分组换成空数组
     * ——面板自己清空了，而且不报错。
     *
     * 另一个反复出现的问题是 `finally`：`setLoading(false)` 漏进 `catch` 里就会在
     * 「加载更多失败」之后永久停在加载中，按钮再也点不动。
     *
     * 注入的是「怎么读、怎么写、怎么取一页」，不是状态本身——两个屏的状态形状不同
     * （面板一份 `domainState`、胶囊一份按域分键的 map），但守卫与收尾应当同一份。
     */
    function createDomainPager(options) {
      var opts = options === undefined || options === null ? {} : options
      var readDomain = opts.readDomain
      var readProviderIds = opts.readProviderIds
      var readLoading = opts.readLoading
      var setLoading = opts.setLoading
      var loadPage = opts.loadPage
      // `onError` 也走 `optional()`：缺省是「可调用的空实现」，所以下游不再判 `!== null`。
      // 保留 `!== null` 判据会让它恒真（归一后永远是函数），那才是真正的语义漂移；
      // 判据去掉之后「这一屏没有提示条」与「有提示条」的差别只剩「调了没做事」，
      // 与归一前的行为一致（原来没注入时那段 `if` 也是什么都不做）。
      var onError = optional(opts, 'onError')

      async function loadMore(kind) {
        if (readLoading() === true) return false
        var current = readDomain(kind)
        if (current === null || current === undefined || current.hasMore !== true) return false
        // 没启用任何库时点「加载更多」不是「再来一页」，是「没得问」。
        if (readProviderIds().length === 0) return false
        setLoading(true)
        try {
          await loadPage(kind, {
            page: (Number(current.page) || 1) + 1,
            query: textOf(current.remoteQuery),
            categoryId: textOf(current.remoteCategory),
          })
          return true
        } catch (error) {
          onError(error)
          return false
        } finally {
          setLoading(false)
        }
      }

      return { loadMore: loadMore }
    }

    /**
     * 「按当前筛选条件重取第一页」只写一处。
     *
     * 抽之前胶囊里有五个入口各自拼一次这个对象：输入框按键、按回车、切分类、
     * 清空筛选、整域重试。五份拼法**互相不一致**，而且不一致的方向都不是故意的：
     *
     * - 输入框按键 / 切分类用的是**手头这个新值**（`value`），其余四处从 ref 读；
     * - `page` 一律回到 1——换筛选条件还带旧页码，续页逻辑会把第 3 页当成第 1 页续，
     *   结果是列表从中间开始、前两页永远看不到；
     * - 空值时 `textOf` 归一成空串而不是 `undefined`，否则 `queryOf()` 会发出
     *   `?query=undefined` 这种字面量。
     *
     * 这里把「读哪些字段」定死：`overrides` 只覆盖调用方手上确实更新的那几项，
     * 其余从 ref 读当前值。`page` 由本函数统一钉成 1，调用方不许再传。
     */
    function createDomainReloader(options) {
      var opts = options === undefined || options === null ? {} : options
      var readQuery = opts.readQuery
      var readCategory = opts.readCategory
      var reloadPage = opts.reloadPage

      function reload(kind, overrides) {
        var patch = overrides === undefined || overrides === null ? {} : overrides
        var request = {
          query: 'query' in patch ? textOf(patch.query) : textOf(readQuery(kind)),
          categoryId: 'categoryId' in patch ? textOf(patch.categoryId) : textOf(readCategory(kind)),
          page: 1,
        }
        return reloadPage(kind, request)
      }

      return { reload: reload }
    }

    /**
     * 统一的一次域取数：把三组接口折成同一种 `{phase, groups, hasMore, page, total, message}`。
     *
     * `providerIds` 只有一个 id 时会把它作为 `provider` 参数发出去，服务端就只问这一家
     * （`lib/provider/domains.js` 的 `targetGroups` 支持该参数）。单库重试靠的就是这条：
     * 重试只重发失败的那一家，别把其他库一起拖动。
     */
    async function fetchDomain(kind, sessionId, providerIds, options) {
      var opts = options === undefined || options === null ? {} : options
      var page = Number(opts.page) > 0 ? Number(opts.page) : 1
      var pageSize = Number(opts.pageSize) > 0 ? Number(opts.pageSize) : 24
      var query = textOf(opts.query)
      var categoryId = textOf(opts.categoryId)
      var only = Array.isArray(providerIds) && providerIds.length === 1 ? providerIds[0] : null
      if (kind === 'expert') {
        var expertQuery = { sessionId: sessionId, page: page, pageSize: pageSize }
        if (only !== null) expertQuery.provider = only
        if (query !== '') expertQuery.query = query
        if (categoryId !== '' && categoryId !== 'installed') expertQuery.categoryId = categoryId
        var experts = await getJson(ROUTES.experts + queryOf(expertQuery))
        var expertGroups = Array.isArray(experts.groups) ? experts.groups : []
        var expertHasMore =
          experts.hasMore === true ||
          expertGroups.some(function (g) {
            return g.hasMore === true
          })
        return {
          phase: 'ready',
          groups: expertGroups,
          hasMore: expertHasMore,
          page: page,
          total: Number(experts.matchedTotal ?? 0) || 0,
          remoteQuery: query,
          remoteCategory: categoryId,
          message: null,
        }
      }
      if (kind === 'skill') {
        var skillQuery = { sessionId: sessionId, page: page, pageSize: pageSize }
        if (only !== null) skillQuery.provider = only
        if (query !== '') skillQuery.query = query
        var skills = await getJson(ROUTES.skillMarket + queryOf(skillQuery))
        var skillGroups = Array.isArray(skills.groups) ? skills.groups : []
        var skillHasMore =
          skills.hasMore === true ||
          skillGroups.some(function (g) {
            return g.hasMore === true
          })
        var skillTotal = skillGroups.reduce(function (sum, g) {
          return sum + (Number(g.matchedTotal ?? g.total ?? 0) || 0)
        }, 0)
        return {
          phase: 'ready',
          groups: skillGroups,
          hasMore: skillHasMore,
          page: page,
          total: skillTotal,
          remoteQuery: query,
          remoteCategory: '',
          message: null,
        }
      }
      // 连接器：按库并发取，单库失败只红它自己；会话停用表来自扁平路由。
      var disabled = []
      try {
        var flat = await getJson(
          ROUTES.connectors + queryOf({ sessionId: sessionId, view: 'plugins' }),
        )
        if (Array.isArray(flat.disabled)) disabled = flat.disabled.slice()
      } catch (error) {
        void error
      }
      var settled = await Promise.all(
        providerIds.map(function (providerId) {
          var connQuery = { sessionId: sessionId }
          if (query !== '') connQuery.query = query
          return getJson(ROUTES.providerConnectors(providerId) + queryOf(connQuery)).then(
            function (body) {
              var group =
                Array.isArray(body.groups) && body.groups.length > 0 ? body.groups[0] : null
              if (group === null) {
                return {
                  providerId: providerId,
                  displayName: providerId,
                  status: 'ok',
                  items: [],
                  disabled: disabled,
                }
              }
              return {
                providerId: providerId,
                displayName: group.displayName === undefined ? providerId : group.displayName,
                status: group.status === undefined ? 'ok' : group.status,
                code: group.code,
                message: group.message,
                items: Array.isArray(group.items) ? group.items : [],
                disabled: disabled,
              }
            },
            function (error) {
              return {
                providerId: providerId,
                displayName: providerId,
                status: 'error',
                message: messageOf(error),
                items: [],
                disabled: disabled,
              }
            },
          )
        }),
      )
      return {
        phase: 'ready',
        groups: settled,
        hasMore: false,
        page: 1,
        total: settled.reduce(function (sum, g) {
          return sum + (Array.isArray(g.items) ? g.items.length : 0)
        }, 0),
        remoteQuery: query,
        remoteCategory: '',
        message: null,
      }
    }

    /**
     * 这个域还能不能远程搜索。
     *
     * 只有专家与技能两域有远程端点（连接器是本地目录 + 授权状态，没有远端检索）；
     * 且即便这两域，也得端点真的支持——`hasMore` 说明还有下一页，
     * `remoteQuery`/`remoteCategory` 说明上一次查询是打到远端的。两者皆无时
     * 说明这一家库只会本地过滤，此时把输入框的按键转发成一次远端请求只会白跑一趟。
     *
     * 这段判定原先在两个屏里各写一份（共四处），且已经漂移：屏 B 的输入框忘了
     * 判域，连接器域的输入也会排一次远端请求。
     */
    function supportsRemoteSearch(kind, domain) {
      if (kind !== 'expert' && kind !== 'skill') return false
      if (domain === null || domain === undefined) return false
      return (
        domain.hasMore === true ||
        textOf(domain.remoteQuery) !== '' ||
        textOf(domain.remoteCategory) !== ''
      )
    }

    /**
     * 切分类要不要重发请求。
     *
     * 只有专家域的分类是远端维度（`installed` 是本地筛，其余是服务端分类）；
     * 技能域的分类纯本地，切了不必再问一次服务端。
     */
    function reloadOnCategory(kind, categoryId, domain) {
      if (kind !== 'expert') return false
      if (textOf(categoryId) === 'installed') return false
      if (domain === null || domain === undefined) return false
      return domain.hasMore === true || textOf(domain.remoteCategory) !== ''
    }

    /**
     * 当前结果是不是「远端筛过的」。
     *
     * 清空搜索时只有远端筛过才需要再问一次：本地筛的空结果重发一次也是空。
     */
    function hasRemoteFilter(domain) {
      if (domain === null || domain === undefined) return false
      return textOf(domain.remoteQuery) !== '' || textOf(domain.remoteCategory) !== ''
    }

    /** 把 domain 结果拍平成行，并补上 providerId / 稳定 id / 显示名。 */
    function rowsOf(kind, domain) {
      var rows = []
      if (domain === null || domain === undefined) return rows
      var groups = Array.isArray(domain.groups) ? domain.groups : []
      for (var g = 0; g < groups.length; g += 1) {
        var group = groups[g]
        if (group.status === 'error' || group.status === 'undeclared') continue
        var items = Array.isArray(group.items) ? group.items : []
        for (var i = 0; i < items.length; i += 1) {
          var item = items[i]
          var providerId = textOf(item.providerId) === '' ? group.providerId : item.providerId
          var id =
            kind === 'skill'
              ? textOf(item.slug === undefined ? item.id : item.slug)
              : textOf(item.id)
          var installId = kind === 'skill' ? textOf(item.id) || id : id
          var name = textOf(item.name === undefined ? item.displayName : item.name) || id
          rows.push({
            kind: kind,
            id: id,
            installId: installId,
            providerId: providerId,
            providerName: textOf(group.displayName),
            name: name,
            // 跨库同名时服务端给的是带库前缀的限定名。工作台是多库并列，必须用它区分；
            // 上浮面板只有一行高、右侧已挂库名标签，用裸名更省横向空间。
            displayName: textOf(item.qualifiedName) || name,
            description: textOf(item.description),
            source: textOf(item.source),
            // provider 自己声明的领域分类。契约里专家用 `categoryId`，连接器用
            // `category`（还带 local/catalog 这层含义），两个都收，前端按域各取所需。
            category: textOf(item.category === undefined ? item.categoryId : item.category),
            installed: item.installed === true,
            installedBy: item.installedBy === undefined ? null : item.installedBy,
            connected:
              item.stateKey === 'connected' ||
              item.stateKey === 'external' ||
              (item.state !== undefined && item.state !== null
                ? item.state.connected === true
                : item.authorized === true),
            authorizing:
              item.stateKey === 'authorizing' ||
              (item.state !== undefined && item.state !== null
                ? item.state.connecting === true
                : false),
            transport: textOf(item.transport),
            // 新形状（六态 provider）直接透传 stateKey，RowActions 按它分流；
            // 老形状没有这个字段，走 catalogOnly 的兜底分支。
            stateKey: textOf(item.stateKey),
            sessionDisabled: item.stateKey === 'session-disabled',
            // 契约里 tools 既可能是数量，也可能直接是声明列表；两种都收。
            tools: Array.isArray(item.tools)
              ? item.tools.length
              : Number(item.tools === undefined ? 0 : item.tools) || 0,
            // 目录只读：**只认老形状**（没有 stateKey 的 provider）。新形状用六态判定，
            // 这里的 `category === 'catalog'` 若仍生效，会把 WorkBuddy 目录里
            // `stateKey === 'connectable'` 的条目压成「目录只读」——用户看到的是一排
            // 复制按钮而不是「授权」按钮，这正是本轮要修掉的那个体验。
            catalogOnly:
              textOf(item.stateKey) === '' &&
              (item.catalogOnly === true || item.category === 'catalog'),
            // 跨库同名时服务端已经给了带库前缀的限定名，优先用它，避免两行同名无从区分。
            qualifiedName: textOf(item.qualifiedName),
            raw: item,
          })
        }
      }
      return rows
    }

    /**
     * 从域结果里取「本会话停用了哪些连接器」。
     *
     * `fetchDomain` 会给**每一个**连接器分组挂同一份全量停用表（它来自扁平路由
     * `/dsh-bazaar/connectors?view=plugins`，服务端是全量替换语义），所以这里按并集
     * 收集、按出现顺序去重即可，不需要挑「第一个分组」。
     *
     * 抽之前三处各写一份，且都只读 `groups[0].disabled`：
     * - 多库共存时只看得到第一家的表（各家的表本来就相同，所以还没出事）；
     * - 分组为空时（没有启用任何库、或该域取数失败）**什么都不写**，于是旧表留在
     *   `disabledConnectors` 里——切库后新库的行会被上一家的停用 id 误标成「本会话停用」，
     *   而「已停用」分类里还会列出已经不属于当前集合的条目。
     *
     * 返回空数组是**有意义的答案**（「当前没有停用项」），调用方应当无条件写回。
     */
    function disabledIdsOf(domain) {
      var out = []
      if (domain === null || domain === undefined) return out
      var groups = Array.isArray(domain.groups) ? domain.groups : []
      var seen = Object.create(null)
      for (var g = 0; g < groups.length; g += 1) {
        var list = groups[g] === null || groups[g] === undefined ? null : groups[g].disabled
        if (Array.isArray(list) !== true) continue
        for (var i = 0; i < list.length; i += 1) {
          var id = textOf(list[i])
          if (id === '' || seen[id] === true) continue
          seen[id] = true
          out.push(id)
        }
      }
      return out
    }

    /**
     * 上浮胶囊的「市场浏览线」：三域缓存、按域搜索词/分类、取数与翻页。
     *
     * 从 `ComposerEntry` 里切出来的第二条状态线（第一条是锚点 `usePopoverAnchor`）。
     * 切它的理由与锚点相同——这条线在组件体里占了近 150 行，且是 ComposerEntry
     * 剩余 hook 数量的大头；按文档 4.3.2 的施工纪律每次只切一条交互线，其余线
     * （providers / panel / kind / 认证 / 确认框）留在组件体里不动。
     *
     * 判据全部逐字搬来，一处不改：
     * - 空库早退写成 `ready` 而不是 error（「一家都没启用」不是「读失败」）；
     * - 非 append 先 `domainLoading(previous[kind])`——保住 groups 防止换分类时闪骨架；
     * - 连接器域取数成功后无条件写回停用表（`disabledIdsOf` 返回空数组是「当前没有
     *   停用项」这个有意义的答案），写回动作经 `onDisabledIds` 注入——hook 不认识
     *   组件里的连接器线，只认识「有这么一个回调」；
     * - append 失败走提示条、非 append 失败走 `domainFailed`。
     *
     * `searchDebounce` 与卸载清理也随线搬入：原先组件体的卸载 effect 一并清
     * popScope / noticeScope，现在防抖归本 hook、在 hook 自己的卸载 effect 里 cancel。
     */
    function useComposerMarket(input) {
      var props = input === undefined || input === null ? {} : input
      var providers = props.providers
      var kind = props.kind
      var onDisabledIds = props.onDisabledIds

      var domainsPair = React.useState(domainMap(null))
      var domains = domainsPair[0]
      var setDomains = domainsPair[1]
      var queryPair = React.useState(domainMap(''))
      var queryMap = queryPair[0]
      var setQueryMap = queryPair[1]
      var categoryPair = React.useState(domainMap(''))
      var categoryMap = categoryPair[0]
      var setCategoryMap = categoryPair[1]
      var loadingMorePair = React.useState(false)
      var loadingMore = loadingMorePair[0]
      var setLoadingMore = loadingMorePair[1]
      // pager 是 `useMemo` 出来的（依赖里不能放 `loadingMore`），所以「正在加载」
      // 必须经 ref 读最新值：直接闭包捕获会把它永久冻结在创建那一刻的 `false`。
      var loadingMoreRef = React.useRef(false)
      loadingMoreRef.current = loadingMore
      var searchDebounce = React.useMemo(function () {
        return openDebounce(350)
      }, [])
      var domainsRef = React.useRef(domains)
      domainsRef.current = domains
      var queryRef = React.useRef(queryMap)
      queryRef.current = queryMap
      var categoryRef = React.useRef(categoryMap)
      categoryRef.current = categoryMap

      var loadDomain = React.useCallback(
        async function (kindOfDomain, options) {
          var ids = activeProviderIds(providers).slice()
          if (ids.length === 0) {
            setDomains(function (previous) {
              return patchMapState(previous, kindOfDomain, domainState('ready'))
            })
            return
          }
          var opts = options === undefined || options === null ? {} : options
          var append = opts.append === true
          if (append !== true) {
            setDomains(function (previous) {
              // 保住上一个状态的 groups 与分页字段：整域清成 loading 会让面板在
              // 取数期间闪成空骨架，而用户只是换了分类。
              return patchMapState(previous, kindOfDomain, domainLoading(previous[kindOfDomain]))
            })
          }
          try {
            var result = await fetchDomain(kindOfDomain, props.sessionId, ids, opts)
            setDomains(function (previous) {
              var current = previous[kindOfDomain]
              var next =
                append === true && current !== null && current !== undefined
                  ? Object.assign({}, result, {
                      groups: mergeDomainGroups(current.groups, result.groups),
                    })
                  : result
              return patchMapState(previous, kindOfDomain, next)
            })
            if (kindOfDomain === 'connector' && typeof onDisabledIds === 'function')
              onDisabledIds(disabledIdsOf(result))
          } catch (error) {
            if (append === true) {
              showNoticeOf(props, '加载更多失败：' + messageOf(error), 'error')
            } else {
              setDomains(function (previous) {
                return patchMapState(
                  previous,
                  kindOfDomain,
                  domainFailed(previous[kindOfDomain], messageOf(error)),
                )
              })
            }
          }
        },
        // 依赖里不带 `onDisabledIds`：它是组件里稳定的 setState 包装，带上会让
        // loadDomain 每帧重建、三个 kit 的 deps 跟着连锁重建。
        [props.sessionId, providers.activeProviders, providers.phase],
      )

      // 「取下一页」的守卫与收尾在 `createDomainPager()`。
      // 原先胶囊那份漏了「本会话一家库都没启用」这条守卫：取消最后一家库的勾选后
      // 立刻点加载更多，会走到 `loadDomain` 的空 ids 早退分支，把已经取好的分组换成空数组。
      var domainPager = React.useMemo(
        function () {
          return createDomainPager({
            readDomain: function (kindOfDomain) {
              return domainsRef.current[kindOfDomain]
            },
            readProviderIds: function () {
              return activeProviderIds(providers)
            },
            readLoading: function () {
              return loadingMoreRef.current === true
            },
            setLoading: setLoadingMore,
            loadPage: function (kindOfDomain, paging) {
              return loadDomain(kindOfDomain, {
                append: true,
                page: paging.page,
                query: paging.query,
                categoryId: paging.categoryId,
              })
            },
          })
        },
        // 依赖只放 `loadDomain`：`providers` 与 `loadingMore` 都经 ref 读最新值，
        // 放进依赖会让每次取数都重建 pager，守卫里的「正在加载」就是旧值。
        [loadDomain],
      )
      var loadMoreFor = domainPager.loadMore

      // 「按当前筛选条件重取第一页」的拼装在 `createDomainReloader()`。
      // 原先五个入口各拼一次，`page` 与空值归一两侧写法不一致——换筛选条件还带旧页码，
      // 续页会把第 3 页当第 1 页续。
      var domainReloader = React.useMemo(
        function () {
          return createDomainReloader({
            readQuery: function (kindOfDomain) {
              return queryRef.current[kindOfDomain]
            },
            readCategory: function (kindOfDomain) {
              return categoryRef.current[kindOfDomain]
            },
            reloadPage: function (kindOfDomain, request) {
              return loadDomain(kindOfDomain, request)
            },
          })
        },
        // 两个 ref 与 setter 都是稳定引用，只有 `loadDomain` 会被重建。
        [loadDomain],
      )

      // kind 打开且该域还没有数据时取一次数（首载入口，单库重试走 reload）。
      React.useEffect(
        function () {
          if (kind === null) return
          if (domains[kind] !== null) return
          void loadDomain(kind)
        },
        [domains, kind, loadDomain],
      )

      // 防抖随线搬入：组件卸载时取消待发的远端请求，别让一个已死的组件补发一次。
      React.useEffect(
        function () {
          return function () {
            searchDebounce.cancel()
          }
        },
        [searchDebounce],
      )

      return {
        domains: domains,
        setDomains: setDomains,
        domainsRef: domainsRef,
        queryMap: queryMap,
        setQueryMap: setQueryMap,
        queryRef: queryRef,
        categoryMap: categoryMap,
        setCategoryMap: setCategoryMap,
        categoryRef: categoryRef,
        loadingMore: loadingMore,
        loadDomain: loadDomain,
        loadMoreFor: loadMoreFor,
        domainReloader: domainReloader,
        searchDebounce: searchDebounce,
      }
    }

    /** hook 的失败提示：经 input 注入 `showNotice`（= `noticeScope.show`），缺省静默。
     * 第二参数是提示条 kind（'ok' | 'error' | 'warn'），失败一律 'error'；
     * 缺省 kind 时 `noticeScope.show` 自己会归一成 'ok'。 */
    function showNoticeOf(props, message, kindOfNotice) {
      var show = props.showNotice
      if (typeof show === 'function') show(message, kindOfNotice)
    }

    /**
     * 两屏共用的「动作装配线」hook：四个 kit 的 `useMemo` 装配 + 两个授权 state +
     * 两镜像 ref + `toggleConnector` 的 busy 包装。
     *
     * 抽之前这段在 `ComposerEntry`（`80-picker-and-composer.js`）与 `SessionPanel`
     * （`70-session-panel.js`）里各写一遍、共约 200 行。四个 kit 本体（`25/26/27/28`
     * 分片）早已收口成「判据只写一份、差异走注入」，但**装配**还是两份——而且
     * 已经分叉过一次：`connectorAuthKit` 的 deps 胶囊七项（多了 `loadDomain`）、
     * 工作台六项。装配多写一份的代价不是行数，是「加一个注入点要记得改两处 deps」
     * ——漏一处就是同一个动作在一个入口用了新闭包、另一个入口停在旧闭包。
     *
     * hook 自己持两份授权 state（`inlineAuth` / `connectorAuth`）与镜像 ref：四
     * 个 kit 的 `getCurrent` 都必须经 ref 读最新值（`useState` 的值在回调闭包里
     * 是旧的），与其让调用方各建各的 ref 再传进来，不如和 state 一起收进 hook
     * ——调用方要读就取返回值。
     *
     * 注入项分两类：
     * - **稳定引用**（`scope` / `sessionId` / `providers` / 四个 setState 包装）：
     *   直接进 deps；setState 引用 React 保证稳定，`scope` 是 useMemo 产物，
     *   `providers` 是 state 引用（变化才变）——与原两屏 deps 行为一致；
     * - **闭包注入**（四个 `refresh`、`labelOf`、`onAuthorized` / `onEnabled`）：
     *   每屏差异所在，且都在组件体内联定义、每帧新建。它们一律经 **ref 转发**：
     *   这正是 kit 里 `getCurrent` 的既有模式（`useState` 的值在回调闭包里是旧
     *   的，所以 kit 从一开始就靠调用方的 ref 读最新值）。装配层沿用同一招，
     *   kit 的 deps 就不必带上每帧重建的闭包——原两屏就是这么写的（闭包不在
     *   deps 里），照搬回去，避免「kit 每帧重建、授权弹层 props 全换引用」。
     */
    function useMarketActions(input) {
      var props = input === undefined || input === null ? {} : input

      var inlineAuthPair = React.useState({})
      var inlineAuth = inlineAuthPair[0]
      var setInlineAuth = inlineAuthPair[1]
      var connectorAuthPair = React.useState(null)
      var connectorAuth = connectorAuthPair[0]
      var setConnectorAuth = connectorAuthPair[1]
      // kit 的 `getCurrent` 必须读 ref：回调闭包里的 state 值是旧的。
      var inlineAuthRef = React.useRef(inlineAuth)
      inlineAuthRef.current = inlineAuth
      var connectorAuthRef = React.useRef(connectorAuth)
      connectorAuthRef.current = connectorAuth
      // 闭包注入一律经 ref 转发：读 ref 的一侧每帧更新，kit 的 useMemo 不重建。
      var refreshInlineAuthRef = React.useRef(props.refreshInlineAuth)
      refreshInlineAuthRef.current = props.refreshInlineAuth
      var refreshExpertRef = React.useRef(props.refreshExpert)
      refreshExpertRef.current = props.refreshExpert
      var refreshSkillRef = React.useRef(props.refreshSkill)
      refreshSkillRef.current = props.refreshSkill
      var refreshConnectorRef = React.useRef(props.refreshConnector)
      refreshConnectorRef.current = props.refreshConnector
      var labelOfRef = React.useRef(props.labelOf)
      labelOfRef.current = props.labelOf
      var onAuthorizedRef = React.useRef(props.onAuthorized)
      onAuthorizedRef.current = props.onAuthorized
      var onEnabledRef = React.useRef(props.onEnabled)
      onEnabledRef.current = props.onEnabled

      var inlineAuthKit = React.useMemo(
        function () {
          return createInlineAuthKit({
            scope: props.scope,
            setInlineAuth: setInlineAuth,
            providers: props.providers,
            showNotice: props.showNotice,
            sessionId: props.sessionId,
            refresh: function () {
              var refresh = refreshInlineAuthRef.current
              if (typeof refresh === 'function') return refresh()
              return undefined
            },
            getCurrent: function () {
              return inlineAuthRef.current
            },
          })
        },
        [props.providers, props.scope, props.sessionId, props.showNotice],
      )

      var expertActions = React.useMemo(
        function () {
          return createExpertActionKit({
            sessionId: props.sessionId,
            setBusy: props.setBusy,
            showNotice: props.showNotice,
            labelOf: function (row) {
              var label = labelOfRef.current
              // 缺省「只报专家名」是 kit 自己的判据（`labelOf` 不注入即退化）；
              // 装配层注入 undefined 就把决定权交还给 kit，不在这里另写一份。
              return typeof label === 'function' ? label(row) : undefined
            },
            refresh: function () {
              var refresh = refreshExpertRef.current
              if (typeof refresh === 'function') return refresh()
              return undefined
            },
          })
        },
        [props.sessionId, props.setBusy, props.showNotice],
      )

      var skillActions = React.useMemo(
        function () {
          return createSkillActionKit({
            sessionId: props.sessionId,
            setBusy: props.setBusy,
            showNotice: props.showNotice,
            setConfirm: props.setConfirm,
            refresh: function () {
              var refresh = refreshSkillRef.current
              if (typeof refresh === 'function') return refresh()
              return undefined
            },
          })
        },
        [props.sessionId, props.setBusy, props.setConfirm, props.showNotice],
      )

      var connectorAuthKit = React.useMemo(
        function () {
          return createConnectorAuthKit({
            scope: props.scope,
            sessionId: props.sessionId,
            setBusy: props.setBusy,
            setConnectorAuth: setConnectorAuth,
            showNotice: props.showNotice,
            setDisabledConnectors: props.setDisabledConnectors,
            setConfirm: props.setConfirm,
            refresh: function () {
              var refresh = refreshConnectorRef.current
              if (typeof refresh === 'function') return refresh()
              return undefined
            },
            onAuthorized: function (row) {
              var handler = onAuthorizedRef.current
              if (typeof handler === 'function') handler(row)
            },
            onEnabled: function (row) {
              var handler = onEnabledRef.current
              if (typeof handler === 'function') handler(row)
            },
            getCurrent: function () {
              return connectorAuthRef.current
            },
          })
        },
        // 闭包注入经 ref 转发不进 deps（见顶部注释）；deps 只剩稳定引用，与
        // 原两屏的 deps 集合逐项对齐（工作台六项 / 胶囊七项的分叉就此收平）。
        [
          props.scope,
          props.sessionId,
          props.setBusy,
          props.setConfirm,
          props.setDisabledConnectors,
          props.showNotice,
        ],
      )

      // `toggleConnector` 要带上调用方手里的当前停用表（全量替换语义，见 kit
      // 的 `toggleConnector` 注释）；表是 props 派生的，包一层 useCallback。
      var toggleConnector = React.useCallback(
        function (row) {
          return connectorAuthKit.toggleConnector(
            row,
            typeof props.readDisabledConnectors === 'function'
              ? props.readDisabledConnectors()
              : [],
          )
        },
        [connectorAuthKit, props.readDisabledConnectors],
      )

      return {
        inlineAuth: inlineAuth,
        setInlineAuth: setInlineAuth,
        connectorAuth: connectorAuth,
        setConnectorAuth: setConnectorAuth,
        inlineAuthKit: inlineAuthKit,
        expertActions: expertActions,
        skillActions: skillActions,
        connectorAuthKit: connectorAuthKit,
        toggleConnector: toggleConnector,
      }
    }

    /**
     * 工作台（`SessionPanel`）的「单域取数线」：这一屏的 `domain` 是**单份** state
     * （属于正在看的那个页签），不是胶囊那套按域分键的 map——切页签就是换一份域。
     *
     * 从 `SessionPanel` 里切出来的第三条状态线（前两条是两屏共用的
     * `useComposerMarket` / `useMarketActions`）。这条线管五件事：
     * 单域 state 与镜像 ref、换筛选词的远端搜索（`runRemoteSearch`）、
     * 「加载更多」（`domainPager` / `loadMore`）、单库重试（`retryGroup`）、
     * 授权后只刷连接器域（`refreshConnectorDomain`）。
     *
     * 判据全部逐字搬来，一处不改：
     * - 远端搜索前先 `domainLoading(previous)` 保住分组（换词失败退回换之前那份）；
     * - 失败统一走 `domainFailed()`：手上还有分组就退回 ready 并带上 message，
     *   空的才让位错误页——「只弹提示不改 phase」会让这一域永久转圈；
     * - `retryGroup` 只带 `[providerId]` 一个 id 出网（`fetchDomain` 会把它折成
     *   `provider` 参数），回来按 `mergeDomainGroups()` 合并——原先那份只替换
     *   分组、不去重，重试一次同一行就出现两遍；
     * - `refreshConnectorDomain` 两处必须与页签对齐：`domain` 属于当前页签，
     *   授权期间切走了就不能把连接器行灌进别的域；停用表与页签无关，无条件回写；
     * - pager 的 `readDomain` 只认当前页签：`loadMore(kind)` 传进来的 kind 与
     *   `tab` 不一致时返回 null 让守卫早退，比拿当前页的分组去续另一个域安全。
     *
     * pager 的依赖刻意只放 `[sessionId, showNotice, tab]`：每个注入都靠 ref 或
     * setter 读最新值，把 `providers` 或 `domain` 放进依赖会让每次取数都重建一个
     * pager，守卫里的 `loadingMore` 就成了旧值。
     */
    function useSessionPanelDomain(input) {
      var props = input === undefined || input === null ? {} : input
      var tab = props.tab
      var providers = props.providers
      var onDisabledIds = props.onDisabledIds

      var domainPair = React.useState(domainState('loading'))
      var domain = domainPair[0]
      var setDomain = domainPair[1]
      var domainRef = React.useRef(domain)
      domainRef.current = domain
      var onDisabledIdsRef = React.useRef(onDisabledIds)
      onDisabledIdsRef.current = onDisabledIds

      var runRemoteSearch = React.useCallback(
        async function (nextQuery, nextCategory) {
          var ids = activeProviderIds(providers)
          if (ids.length === 0) return
          setDomain(function (previous) {
            return domainLoading(previous)
          })
          try {
            var result = await fetchDomain(tab, props.sessionId, ids, {
              query: nextQuery,
              categoryId: nextCategory,
              page: 1,
            })
            setDomain(result)
          } catch (error) {
            // 换一次搜索词失败，退回换之前那份结果（收场判据在 domainFailed()）。
            setDomain(function (previous) {
              return domainFailed(previous, messageOf(error))
            })
            showNoticeOf(props, '搜索失败：' + messageOf(error), 'error')
          }
        },
        [props.sessionId, providers.activeProviders, tab],
      )

      // 「取下一页」的守卫与收尾在 `createDomainPager()`：
      // 两个屏原先各写一份，胶囊那份漏了「一家库都没启用」这条守卫。
      var domainPager = React.useMemo(
        function () {
          return createDomainPager({
            // 只认当前页签：这一屏的 `domain` 是**单份** state（属于正在看的那一页），
            // 不是按域分键的 map。`loadMore(kind)` 传进来的 kind 与 `tab` 不一致时，
            // 说明有人把「另一个域」当成了「这一页的下一页」——这时返回 null 让 pager
            // 早退，比拿当前页的分组去续另一个域的页要安全。
            readDomain: function (kindOfDomain) {
              return kindOfDomain === tab ? domainRef.current : null
            },
            readProviderIds: function () {
              return activeProviderIds(providers)
            },
            readLoading: function () {
              return props.readLoadingMore() === true
            },
            setLoading: props.setLoadingMore,
            loadPage: async function (kind, paging) {
              var ids = activeProviderIds(providers)
              var result = await fetchDomain(kind, props.sessionId, ids, paging)
              setDomain(function (previous) {
                return domainState('ready', {
                  groups: mergeDomainGroups(previous.groups, result.groups),
                  hasMore: result.hasMore,
                  page: paging.page,
                  total: result.total,
                  remoteQuery: result.remoteQuery,
                  remoteCategory: result.remoteCategory,
                })
              })
            },
            onError: function (error) {
              showNoticeOf(props, '加载更多失败：' + messageOf(error), 'error')
            },
          })
        },
        // `domainPager` 的每个注入都靠 ref 或 setter 读最新值，所以这里只需要
        // 「换会话/换页签/换提示器」三件事触发重建——把 `providers` 或 `domain`
        // 放进依赖会让每次取数都重建一个 pager，守卫里的 `loadingMore` 就成了旧值。
        [props.sessionId, props.showNotice, tab],
      )
      var loadMore = domainPager.loadMore

      /**
       * 只重发一家库：把 `fetchDomain` 限定成单 provider（它会带上 `provider` 参数），
       * 回来只替换那一组，其余分组原样保留。这样重试不会把正常库一起卷进来重刷，
       * 也就不会让已经显示好的条目闪一下再回来。
       */
      var retryGroup = React.useCallback(
        async function (providerId) {
          setDomain(function (previous) {
            return domainLoading(previous)
          })
          try {
            var result = await fetchDomain(tab, props.sessionId, [providerId])
            setDomain(function (previous) {
              // 合并交给 `mergeDomainGroups()`：它按 `providerId` 定位并按 `slug || id`
              // 去重条目。这里原先另写了一份，只替换分组、不去重，重试一次就能让同一行
              // 出现两遍；同时也把 `hasMore` / `page` / `total` 一起丢了。
              return domainState('ready', {
                groups: mergeDomainGroups(previous.groups, result.groups),
                hasMore: result.hasMore,
                page: result.page,
                total: result.total,
                remoteQuery: result.remoteQuery,
                remoteCategory: result.remoteCategory,
              })
            })
          } catch (error) {
            // 只弹提示不改 phase，这一域会永久停在 loading：分组还在、hasMore 已是
            // false，界面一直转圈且没有出口。退回重试之前那份状态，用户能再点一次。
            setDomain(function (previous) {
              return domainFailed(previous, messageOf(error))
            })
            showNoticeOf(props, '重试失败：' + messageOf(error), 'error')
          }
        },
        [props.sessionId, props.showNotice, tab],
      )

      /**
       * 授权结束后只刷连接器这一域：行状态从「需授权」翻到「已连接」就在这里发生。
       *
       * 两处必须与页签对齐，抽之前都没做：
       * 1. `domain` 是**单份** state，属于当前页签。授权期间用户切到专家页、这时
       *    把连接器域整体灌进去，专家列表会当场变成连接器行——所以要判 `tab`。
       * 2. 失败原先 `void error` 全吞：用户刚授权完关掉弹层，行没翻过来、一个字都不说。
       *    现在走 `domainFailed()` 保住已有分组并把原因写进 `message`，另弹一条提示
       *    ——弹层已经关了，光改域状态在折叠的面板里看不到。
       *
       * 停用表与页签无关（`toggleConnector()` 的入参就是这张表），无条件写回；
       * 回写动作经 `onDisabledIds` 注入（本 hook 不认识组件里的连接器线）。
       */
      var refreshConnectorDomain = React.useCallback(
        async function () {
          var ids = activeProviderIds(providers)
          if (ids.length === 0) return
          var onConnectorTab = tab === 'connector'
          try {
            var result = await fetchDomain('connector', props.sessionId, ids)
            var write = onDisabledIdsRef.current
            if (typeof write === 'function') write(disabledIdsOf(result))
            if (onConnectorTab === true) setDomain(result)
          } catch (error) {
            showNoticeOf(props, '连接器状态刷新失败：' + messageOf(error), 'error')
            if (onConnectorTab !== true) return
            setDomain(function (previous) {
              return domainFailed(previous, messageOf(error))
            })
          }
        },
        [props.sessionId, providers.activeProviders, props.showNotice, tab],
      )

      return {
        domain: domain,
        setDomain: setDomain,
        domainRef: domainRef,
        runRemoteSearch: runRemoteSearch,
        loadMore: loadMore,
        retryGroup: retryGroup,
        refreshConnectorDomain: refreshConnectorDomain,
      }
    }

    function filterRows(kind, rows, query, categoryId, disabledIds) {
      var needle = textOf(query).toLowerCase()
      var out = []
      for (var index = 0; index < rows.length; index += 1) {
        var row = rows[index]
        if (categoryId === 'installed' && row.installed !== true) continue
        if (categoryId === 'skillMarket' && row.source !== 'skillMarket') continue
        if (categoryId === 'connected' && row.connected !== true) continue
        if (categoryId === 'authorize' && row.connected === true) continue
        if (categoryId === 'disabled' && disabledIds.indexOf(row.id) === -1) continue
        // 领域分类（data/eng/doc…）是 provider 在条目上自己声明的 `category`；
        // 不认识的 id 一律当领域分类比，避免把新加的分类悄悄筛成空集。
        if (
          categoryId !== '' &&
          ['installed', 'skillMarket', 'connected', 'authorize', 'disabled'].indexOf(categoryId) ===
            -1 &&
          row.category !== categoryId
        ) {
          continue
        }
        if (needle !== '') {
          // displayName 必须进 hay：它是服务端 qualify() 产出的「给人看的名字」，
          // 而 name 可能是上游 slug（豆包的企业微信 name 是 wecom-cli），只拼 name 会搜不到。
          var hay = (
            row.name +
            ' ' +
            row.displayName +
            ' ' +
            row.description +
            ' ' +
            row.id +
            ' ' +
            row.providerName
          ).toLowerCase()
          if (hay.includes(needle) !== true) continue
        }
        out.push(row)
      }
      return out
    }

    /**
     * 一行条目的右侧操作区。
     *
     * 专家与技能的可做动作在这里判；连接器一律委托 `connectorActionPlan()`，本函数
     * 只负责把它给的标签与按钮摆成右侧一列。三种状态的文字必须互相可区分
     * （当前使用、已安装、需授权…），不能只靠颜色。
     *
     * 四种「不能做」的原因也在这里判，且必须写明是哪种不能做（`test/two-screen-e2e`
     * 逐条断言文字）：
     * 1. 本会话没选这家库 → 「禁用：未选择该专家库」，条目仍然列出来（只读可见）；
     * 2. 技能已被别的库装过 → 「冲突」+ 禁用安装，并给出跨来源同名不覆盖的原因；
     * 3. 已安装 → 「已安装」+「卸载」，不能改来源（换来源要先卸再装）；
     * 4. 连接器只读目录项（老形状）→ 只标「目录条目」，不给动作。
     */
    function RowActions(props) {
      var row = props.row
      var kind = props.kind
      var busy = props.busy === itemKey(row.providerId, row.id)
      var providerActive = props.providerActive !== false
      var conflictOwner = textOf(props.conflictOwner)
      var side = []
      if (providerActive !== true) {
        // 未选库只给一句话：说清是哪一种不能做，不留只靠灰度的「禁用感」。
        side.push(
          h(
            Tag,
            { key: 'off', kind: 'disabled' },
            kind === 'expert' ? '禁用：未选择该专家库' : '禁用：未选中',
          ),
        )
      } else if (kind === 'expert') {
        if (props.selected === true) {
          side.push(h(Tag, { key: 'cur', kind: 'info' }, '当前使用'))
          side.push(
            h(
              'button',
              {
                key: 'clear',
                type: 'button',
                className: 'bz-btn bz-btn--sm bz-btn--ghost',
                'data-clear-expert': row.providerId,
                disabled: busy,
                onClick: function () {
                  props.onClearExpert()
                },
              },
              '退出',
            ),
          )
        } else {
          side.push(
            h(
              'button',
              {
                key: 'pick',
                type: 'button',
                className: 'bz-btn bz-btn--primary bz-btn--sm',
                'data-pick-expert': itemKey(row.providerId, row.id),
                disabled: busy,
                onClick: function () {
                  props.onPick()
                },
              },
              busy === true ? '应用中…' : '选择',
            ),
          )
        }
      } else if (kind === 'skill') {
        if (conflictOwner !== '') {
          side.push(h(Tag, { key: 'conflict', kind: 'danger' }, '冲突'))
          side.push(
            h(
              'button',
              {
                key: 'install',
                type: 'button',
                className: 'bz-btn bz-btn--sm',
                'data-install-skill': itemKey(row.providerId, row.id),
                disabled: true,
                onClick: function () {
                  props.onInstall(false)
                },
              },
              '安装',
            ),
          )
        } else if (row.installed === true) {
          side.push(h(Tag, { key: 'ok', kind: 'ok' }, '已安装'))
          // 这里只给「卸载」：已安装态再给「重装」等于让人重复下载同一份内容，
          // 而真正缺的能力（把技能从磁盘上撤掉）反而没有入口。技能目录是
          // `<projectRoot>/.dsh/skills/<slug>/`，用户不知道它认的是 project root，
          // 不提供按钮就只能去文件系统里手删。
          side.push(
            h(
              'button',
              {
                key: 'uninstall',
                type: 'button',
                className: 'bz-btn bz-btn--sm bz-btn--ghost',
                'data-uninstall-skill': itemKey(row.providerId, row.id),
                disabled: busy,
                onClick: function () {
                  props.onUninstall()
                },
              },
              // 已安装分支里唯一会置 busy 的动作就是卸载，所以文案可以确定。
              busy === true ? '卸载中…' : '卸载',
            ),
          )
        } else {
          side.push(
            h(
              'button',
              {
                key: 'install',
                type: 'button',
                className: 'bz-btn bz-btn--primary bz-btn--sm',
                'data-install-skill': itemKey(row.providerId, row.id),
                disabled: busy,
                onClick: function () {
                  props.onInstall(false)
                },
              },
              busy === true ? '安装中…' : '安装',
            ),
          )
        }
      } else {
        // 连接器一律委托 connectorActionPlan()：状态标签与按钮都在那里判，这里只摆位置。
        // 判定与 provider 侧 defaultView() 的 stateKey 优先级对齐，两屏不再各说各话。
        // `sessionDisabled` 同时喂给判定与 aria-pressed：两处各读一次 props 会让
        // 「按钮说启用、语义说已按下」这种自相矛盾的组合有出现的可能。
        var sessionDisabled = props.sessionDisabled === true
        var plan = connectorActionPlan(row, {
          scope: 'session',
          sessionDisabled: sessionDisabled,
          busy: busy === true,
        })
        side.push(connectorStateTag(plan))
        var built = connectorActionButtons(plan, {
          target: row,
          busy: busy === true,
          sessionDisabled: sessionDisabled,
          rowId: row.id,
          keyOf: function () {
            return itemKey(row.providerId, row.id)
          },
          handlers: {
            'connect-connector': props.onConnect,
            'authorize-connector': props.onAuthorize,
            'toggle-connector': props.onToggleConnector,
            'disconnect-connector': props.onDisconnect,
            revoke: props.onRevoke,
          },
        })
        for (var actionIndex = 0; actionIndex < built.nodes.length; actionIndex += 1) {
          side.push(built.nodes[actionIndex])
        }
      }
      return h('div', { className: 'bz-doubao-row__side' }, side)
    }

    /** 冲突条目的说明详情：写清为什么不覆盖，别让人以为是漏了后缀。 */
    function ConflictDetails(props) {
      var owner = textOf(props.owner)
      if (owner === '') return null
      return h(
        'details',
        { className: 'bz-conflict-details' },
        h('summary', null, '查看已有安装（已被 ' + owner + ' 安装）'),
        h(
          'p',
          null,
          '目标目录 ',
          h('code', { className: 'bz-mono' }, '.dsh/skills/' + textOf(props.slug) + '/'),
          ' 已由 ',
          owner,
          ' 安装，跨来源同名不覆盖、不加后缀。',
        ),
      )
    }

    /** 上浮面板的一行：图标 + 名称 + 一行简介 + 右侧状态/操作。 */
    function MarketRow(props) {
      var row = props.row
      var kind = props.kind
      var showLib = props.showLibrary === true
      var tone =
        kind === 'expert'
          ? 'blue'
          : kind === 'skill'
            ? 'green'
            : row.connected === true
              ? 'green'
              : 'blue'
      // 行本身的「不可操作」只有一个原因：它所属的库没在本会话被选中。
      // 其余不可操作（已安装、冲突、目录条目）由右侧操作区各自说明，别在这一层重复表达。
      var offSession = props.providerActive !== false && props.providerActive !== true
      return h(
        'div',
        {
          className: 'bz-doubao-row',
          'data-row-kind': kind,
          'data-id': row.id,
          'data-provider': row.providerId,
          'data-selected': props.selected === true ? 'true' : 'false',
          'data-disabled': offSession === true ? 'true' : 'false',
          role: 'listitem',
        },
        h(
          'div',
          { className: 'bz-doubao-row__main' },
          h(
            'span',
            { className: 'bz-doubao-row__icon', 'data-tone': tone, 'aria-hidden': 'true' },
            kindIcon(kind, 13),
          ),
          h(
            'div',
            { className: 'bz-doubao-row__text' },
            h(
              'span',
              { className: 'bz-doubao-row__name' },
              row.name,
              showLib === true && textOf(row.providerName) !== ''
                ? h(Tag, { kind: 'muted' }, row.providerName)
                : null,
            ),
            h(
              'span',
              { className: 'bz-doubao-row__desc' },
              row.description === '' ? '（无描述）' : row.description,
            ),
          ),
        ),
        h(RowActions, {
          kind: kind,
          row: row,
          busy: props.busy,
          selected: props.selected,
          sessionDisabled: props.sessionDisabled,
          providerActive: props.providerActive,
          conflictOwner: props.conflictOwner,
          onPick: props.onPick,
          onClearExpert: props.onClearExpert,
          onInstall: props.onInstall,
          onUninstall: props.onUninstall,
          onToggleConnector: props.onToggleConnector,
          onAuthorize: props.onAuthorize,
          onConnect: props.onConnect,
          onDisconnect: props.onDisconnect,
        }),
      )
    }

    /**
     * 设置页的「面板取数线」：按 providerId 分键的 panes state + 三块一起取的
     * loadPane + 单块重取的 refreshPane + 两个 reload 包装。
     *
     * 从 `SettingsScreen` 体内切出来（v1.2.75）。判据逐字搬：状态块是面板骨架，
     * 它失败整页进 error 态（内容不渲染假数据）；账号/连接器块各自 settle，
     * 失败只写空数组不让位整页；单块重取共用 paneEntries 的相位判定，同一块
     * 数据不会出现两种失败长相。panes 的初始与 patchPane 语义零变化。
     *
     * @param {object} input
     * @param {string} input.sessionId 会话 id（连接器的本会话停用是会话级状态）。
     * @returns {{
     *   panes: object,
     *   patchPane: Function,
     *   loadPane: Function,
     *   reloadAccounts: Function,
     *   reloadConnectors: Function,
     * }} panes 与四个动作（reload* 是 refreshPane 的偏包装）。
     */
    function useSettingsPanes(input) {
      var props = input === undefined || input === null ? {} : input
      var sessionId = props.sessionId

      var panesPair = React.useState({})
      var panes = panesPair[0]
      var setPanes = panesPair[1]

      var patchPane = React.useCallback(function (providerId, patch) {
        setPanes(function (previous) {
          return patchMapState(previous, providerId, Object.assign({}, previous[providerId], patch))
        })
      }, [])

      var loadPane = React.useCallback(
        async function (providerId) {
          patchPane(providerId, { phase: 'loading', message: null })
          var results = await Promise.all([
            settle(getJson(ROUTES.providerStatus(providerId) + queryOf({ sessionId: sessionId }))),
            settle(
              getJson(ROUTES.providerAccounts(providerId) + queryOf({ sessionId: sessionId })),
            ),
            settle(
              getJson(ROUTES.providerConnectors(providerId) + queryOf({ sessionId: sessionId })),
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
        [patchPane, sessionId],
      )

      /**
       * 刷新一个面板里的单块（账号 / 连接器）。
       *
       * `loadPane` 是「三块一起取，状态块失败整页进错误态」；这里是「只重取一块」。
       * 两处共用 `paneEntries` 的相位判定，所以同一块数据不会出现两种失败长相
       * ——三份手抄时，改了错误文案只改到一两处，面板上就会同时存在两种错误态。
       *
       * @param {Function} patchPane2 面板状态更新函数（回注入：hook 自有的 patchPane
       *   在 hook 内部使用，这里保持函数式签名以便测试直驱）。
       * @param {string} providerId2 目标 provider。
       * @param {string} sessionId2 会话 id。
       * @param {string} key 面板里的块名：`accounts` / `connectors`。
       * @param {Function} routeOf 取路由的函数（`ROUTES.providerAccounts` 一类）。
       * @returns {Promise<void>}
       */
      function refreshPane(patchPane2, providerId2, sessionId2, key, routeOf) {
        return settle(getJson(routeOf(providerId2) + queryOf({ sessionId: sessionId2 }))).then(
          function (result) {
            var next = {}
            next[key] = paneEntries(result)
            patchPane2(providerId2, next)
          },
        )
      }

      var reloadAccounts = React.useCallback(
        function (providerId) {
          return refreshPane(patchPane, providerId, sessionId, 'accounts', ROUTES.providerAccounts)
        },
        [patchPane, sessionId],
      )

      var reloadConnectors = React.useCallback(
        function (providerId) {
          return refreshPane(
            patchPane,
            providerId,
            sessionId,
            'connectors',
            ROUTES.providerConnectors,
          )
        },
        [patchPane, sessionId],
      )

      return {
        panes: panes,
        patchPane: patchPane,
        loadPane: loadPane,
        reloadAccounts: reloadAccounts,
        reloadConnectors: reloadConnectors,
      }
    }

    /**
     * 设置页的「动作线」：`ui` 按库分键的忙碌/登录槽 + `confirm` + 令牌表单
     * 三份 state，连同七段动作（连接器动作 / 本页连接 / 令牌提交 / 登录轮询 /
     * 发起登录 / 刷新凭证 / 取消登录）与全局启用开关。
     *
     * 从 `SettingsScreen` 体内切出来（v1.2.76）。判据逐字搬，真实差异保留在
     * 注入项里（文档 §4.2 定下的口径）：
     * - 定时器作用域经 `scope` 注入（本屏的 `openTimerScope('login:')`，卸载
     *   清理仍归组件体——hook 不认识组件挂载周期）；
     * - 落状态走 hook 自有的 `ui` / `patchUi`（`patchMapState` 浅合并）；
     * - 成功后的刷新走注入的 `reloadAccounts` / `loadPane`（面板取数线在
     *   `useSettingsPanes`，两条线互不认识）；
     * - 文案是产品判断，逐字保留。
     *
     * `pendingLoginError` 续轮询的判据（登录中切走再回来要能续上）也随线进
     * hook：它读 `panes` 与 `ui` 两份状态，经 `readPane` / `readActive` 注入，
     * 同样不在 hook 里摆首载 effect——组件体保持 `active === null` 早退。
     *
     * @param {object} input
     * @param {object} input.scope 本屏的定时器作用域（openTimerScope('login:')）。
     * @param {string} input.sessionId 会话 id。
     * @param {Function} input.setActive Provider 栏的选中 setter。
     * @param {Function} input.reloadAccounts 单块重取账号（useSettingsPanes）。
     * @param {Function} input.loadPane 三块一起取（useSettingsPanes）。
     * @param {Function} input.reloadConnectors 单块重取连接器（useSettingsPanes）。
     * @param {Function} input.loadProviders 屏 A 特有的列表重取（保留 active 语义）。
     * @param {Function} input.readListItems () => providers.items（分流判据用）。
     * @param {Function} input.readPane (providerId) => pane（续轮询读账号块）。
     * @param {Function} input.readActive () => 当前选中 providerId。
     * @returns {{
     *   ui: object, patchUi: Function, confirm: object|null, setConfirm: Function,
     *   tokenTarget: object|null, setTokenTarget: Function,
     *   runConnectorAction: Function, connectConnectorHere: Function,
     *   submitToken: Function, pollLogin: Function, startLogin: Function,
     *   refreshAccount: Function, cancelLogin: Function,
     *   toggleProviderEnabled: Function,
     * }}
     */
    function useSettingsLogin(input) {
      var props = input === undefined || input === null ? {} : input

      var uiPair = React.useState({})
      var ui = uiPair[0]
      var setUi = uiPair[1]
      var confirmPair = React.useState(null)
      var confirm = confirmPair[0]
      var setConfirm = confirmPair[1]
      // 设置页的令牌表单：`connect` 回 needsToken 时用它收令牌。与会话面板的
      // `connectorAuth` 分开存——设置页没有会话上下文，两者的 row 形状也不同。
      var tokenTargetPair = React.useState(null)
      var tokenTarget = tokenTargetPair[0]
      var setTokenTarget = tokenTargetPair[1]
      // `cancelLogin` / 续轮询要读「当前槽」：回调闭包里的 state 是旧的，镜像 ref。
      var uiRef = React.useRef(ui)
      uiRef.current = ui

      var patchUi = React.useCallback(function (providerId, patch) {
        setUi(function (previous) {
          return patchMapState(previous, providerId, Object.assign({}, previous[providerId], patch))
        })
      }, [])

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
                showNoticeOf(
                  props,
                  textOf(body.message) === ''
                    ? '已在浏览器打开授权页：完成授权后该连接器即可使用。'
                    : textOf(body.message),
                )
              } else {
                showNoticeOf(
                  props,
                  textOf(body.message) === '' ? '已发起授权，请按提示完成。' : textOf(body.message),
                )
              }
            } else if (action === 'remove') {
              showNoticeOf(
                props,
                textOf(body.message) === ''
                  ? '已清除授权：该连接器的工具随即不可用，需要时须重新授权。'
                  : textOf(body.message),
              )
            } else {
              showNoticeOf(props, '已执行「' + action + '」。')
            }
            await props.reloadConnectors(providerId)
          } catch (error) {
            showNoticeOf(props, messageOf(error), 'error')
          }
        },
        [props.reloadConnectors, props.sessionId],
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
              setTokenTarget({
                providerId: providerId,
                item: item,
                credentialLabel: textOf(body.credentialLabel),
                credentialHelp: textOf(body.credentialHelp),
                message: textOf(body.message),
              })
              return
            }
            showNoticeOf(
              props,
              textOf(body.message) === ''
                ? body.applied === false
                  ? '已连接：配置已写入 profile，重启 DSH 后生效。'
                  : '已连接，连接器已挂进宿主 MCP。'
                : textOf(body.message),
            )
            await props.reloadConnectors(providerId)
          } catch (error) {
            showNoticeOf(props, messageOf(error), 'error')
          }
        },
        [props.reloadConnectors, props.sessionId],
      )

      /**
       * 设置页令牌表单的提交：同一个 `connect` 动作带上 token 再发一次。
       *
       * 与 `connectConnectorHere` 的差别只在于多一个 token 字段——provider 侧拿到
       * 令牌后会写进本机凭据库（不写 profile 配置），然后才去挂 MCP server。
       * 目标经 `tokenTargetRef` 读：表单弹层挂在渲染树外层，回调闭包里是旧值。
       */
      var tokenTargetRef = React.useRef(tokenTarget)
      tokenTargetRef.current = tokenTarget
      var submitToken = React.useCallback(
        async function (token) {
          var target = tokenTargetRef.current
          if (target === null || target === undefined) return
          try {
            var body = await postJson(ROUTES.providerConnectorAction(target.providerId), {
              providerId: target.providerId,
              action: 'connect',
              id: target.item.id,
              sessionId: props.sessionId,
              token: token,
            })
            setTokenTarget(null)
            showNoticeOf(
              props,
              textOf(body.message) === ''
                ? body.applied === false
                  ? '已连接：配置已写入 profile，重启 DSH 后生效。'
                  : '已连接，连接器已挂进宿主 MCP。'
                : textOf(body.message),
            )
            await props.reloadConnectors(target.providerId)
          } catch (error) {
            showNoticeOf(props, messageOf(error), 'error')
          }
        },
        [props.reloadConnectors, props.sessionId],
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
            // 判据在 `27-inline-auth.js` 的 `readLoginPoll()` 一处：pending 不是失败。
            // 这里只保留本屏的差异——作用域键是裸 providerId、落状态走 `patchUi`。
            var outcome = readLoginPoll(body)
            if (outcome.state === 'pending') return
            if (outcome.state === 'failed') throw outcome.error
            props.scope.releaseDriven(loginId)
            props.scope.stop(providerId)
            patchUi(providerId, { login: null, busy: null })
            showNoticeOf(props, '登录成功：已保存该专家库的账号。')
            await props.reloadAccounts(providerId)
            void props.loadPane(providerId)
          } catch (error) {
            props.scope.releaseDriven(loginId)
            props.scope.stop(providerId)
            patchUi(providerId, { login: null, busy: null })
            showNoticeOf(props, '登录失败：' + messageOf(error), 'error')
          }
        },
        [patchUi, props.loadPane, props.reloadAccounts, props.scope, props.sessionId],
      )

      var startLogin = React.useCallback(
        async function (providerId) {
          /*
           * 没有 account 域、但有 `login` 动作的库（豆包）走另一条路：动作是同步阻塞的
           * provider 自定义方法，没有 loginId、没有验证链接、也没有轮询——它自己拉起浏览器
           * 等到用户登录完，直接把 cookie 写进自己的 vault 后返回。所以这里不能走
           * accounts/action，也不能套 loginId 断言，否则用户点「打开浏览器登录」只会拿到
           * 一条「登录申请没有返回 loginId」的假报错。
           *
           * 分流判据与回执解析都在 `27-inline-auth.js`（`readLoginDirect` /
           * `readLoginStart`）：工作台与胶囊走同一份，三个入口不会给出不同结论。
           */
          if (
            hasProviderAction(
              providerById(
                typeof props.readListItems === 'function' ? props.readListItems() : [],
                providerId,
              ),
              'login',
            )
          ) {
            patchUi(providerId, { busy: 'login', notice: null })
            try {
              var direct = await postJson(ROUTES.providerAction(providerId, 'login'), {
                providerId: providerId,
                sessionId: props.sessionId,
              })
              var directOutcome = readLoginDirect(direct)
              if (directOutcome.state === 'failed') throw directOutcome.error
              showNoticeOf(
                props,
                directOutcome.message === ''
                  ? '登录完成：已保存该专家库的登录态。'
                  : directOutcome.message,
              )
              patchUi(providerId, { busy: null })
              await props.reloadAccounts(providerId)
              await props.loadPane(providerId)
            } catch (error) {
              patchUi(providerId, { busy: null })
              showNoticeOf(props, '登录没有完成：' + messageOf(error), 'error')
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
            var outcome = readLoginStart(body, '登录申请没有返回 loginId：')
            if (outcome.state === 'failed') throw outcome.error
            patchUi(providerId, {
              busy: null,
              login: {
                loginId: outcome.loginId,
                url: outcome.url,
                region: outcome.region,
              },
            })
            if (outcome.url !== null) openExternalUrl(outcome.url)
            props.scope.markDriven(outcome.loginId, providerId)
            props.scope.start(
              providerId,
              function () {
                void pollLogin(providerId, outcome.loginId)
              },
              1500,
            )
          } catch (error) {
            patchUi(providerId, { busy: null })
            showNoticeOf(props, '登录没有发起：' + messageOf(error), 'error')
          }
        },
        [
          patchUi,
          pollLogin,
          props.loadPane,
          props.readListItems,
          props.reloadAccounts,
          props.scope,
          props.sessionId,
        ],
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
            showNoticeOf(props, '已刷新市场认证凭证。')
            await props.reloadAccounts(providerId)
            await props.loadPane(providerId)
          } catch (error) {
            showNoticeOf(props, '刷新失败：' + messageOf(error), 'error')
          } finally {
            patchUi(providerId, { busy: null })
          }
        },
        [patchUi, props.loadPane, props.reloadAccounts, props.sessionId],
      )

      var cancelLogin = React.useCallback(
        async function (providerId) {
          var state = uiOf(uiRef.current, providerId)
          var login = state.login
          props.scope.stop(providerId)
          patchUi(providerId, { login: null, busy: null })
          if (login === undefined || login === null) return
          try {
            await postJson(ROUTES.providerAccountsAction(providerId), {
              providerId: providerId,
              action: 'cancel',
              loginId: login.loginId,
              sessionId: props.sessionId,
            })
            showNoticeOf(props, '已取消这次登录申请。')
          } catch (error) {
            showNoticeOf(props, '取消失败：' + messageOf(error), 'error')
          }
        },
        [patchUi, props.scope, props.sessionId],
      )

      /** 全局启用/禁用：整台机器上这家库到底出不出现在界面里。 */
      var toggleProviderEnabled = React.useCallback(
        async function (providerId, enabled) {
          try {
            await postJson(ROUTES.providerEnabled(providerId), {
              providerId: providerId,
              enabled: enabled,
            })
            showNoticeOf(
              props,
              enabled === true
                ? '已启用该 Provider：它会在会话面板与完整面板中出现。'
                : '已禁用该 Provider：它的专家、技能与连接器不再出现在会话面板与完整面板。',
            )
            await props.loadProviders()
          } catch (error) {
            showNoticeOf(props, '切换失败：' + messageOf(error), 'error')
          }
        },
        [props.loadProviders],
      )

      /**
       * 等待中的授权要能跨重挂活下来：`/accounts` 的 `pending` 是服务端的进程内状态，
       * 前端只丢了 loginId，「关掉设置页再打开」就等于放弃这次轮询——用户在浏览器里
       * 扫码成功，界面却永远停在未认证。这里按服务端的 pending 续上轮询定时器，
       * 只补「本 provider 还没有等待态」的那一家，不覆盖用户刚发起的登录。
       * （原来长在组件体；`panes` / `active` / `ui` 三份状态经注入读，effect 本体
       * 仍由组件体在拿到 active 与 panes 后调用——hook 不认识页签生命周期。）
       */
      var resumePendingLogin = React.useCallback(
        function (providerId, pane) {
          if (providerId === null || providerId === undefined) return
          if (pane === null || pane === undefined) return
          // paneOf 缺省形状里 accounts 是 null；patchPane 浅合并下先设 status 没
          // 设 accounts 的 pane，`accounts` 会是 undefined——两者都要挡住。
          if (pane.accounts === null || pane.accounts === undefined) return
          var pending = Array.isArray(pane.accounts.pending) ? pane.accounts.pending : []
          if (pending.length === 0) return
          var existing = uiOf(uiRef.current, providerId).login
          if (existing !== null && existing !== undefined && textOf(existing.loginId) !== '') return
          var target = pending[0]
          if (textOf(target.loginId) === '') return
          // 本页面已经在驱动这一条就不再续（重挂会把 effect 再跑一遍）。
          if (props.scope.isDriven(target.loginId) === true) return
          props.scope.markDriven(target.loginId, providerId)
          patchUi(providerId, {
            login: { loginId: target.loginId, url: null, region: target.region },
          })
          props.scope.start(
            providerId,
            function () {
              void pollLogin(providerId, target.loginId)
            },
            1500,
          )
        },
        [patchUi, pollLogin, props.scope],
      )

      return {
        ui: ui,
        patchUi: patchUi,
        confirm: confirm,
        setConfirm: setConfirm,
        tokenTarget: tokenTarget,
        setTokenTarget: setTokenTarget,
        runConnectorAction: runConnectorAction,
        connectConnectorHere: connectConnectorHere,
        submitToken: submitToken,
        pollLogin: pollLogin,
        startLogin: startLogin,
        refreshAccount: refreshAccount,
        cancelLogin: cancelLogin,
        toggleProviderEnabled: toggleProviderEnabled,
        resumePendingLogin: resumePendingLogin,
      }
    }

    /**
     * 两屏共用的「骨架 state 段」：连接器停用表 / 忙标志 / 提示条 / 重取计数四组
     * state、二次确认框、自动激活标记 ref、提示条作用域。抽之前这些样板在
     * `SessionPanel` 与 `ComposerEntry` 体内逐字重复（find-dups 报 12 行极大块），
     * 且 `noticeScope` 必须经 useMemo 引用稳定（它是 `useMarketActions` 的注入项，
     * 每帧新建会让 kit 的 deps 断言失真）。屏 A 的翻页 loadingMore 与搜索防抖
     * 也是同一批样板，经 `loadingMore` 开关带上；胶囊的这两样来自
     * `useComposerMarket`，传 false 即可。
     */
    function useScreenCore(options) {
      var wantsLoadingMore =
        options !== null && options !== undefined && options.loadingMore === true
      // two screens share the providers-shape and the panel-envelope verbatim;
      // keep them here so the shape is declared once (see docs 4.3.2 cut 19).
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
      var loadingMore = wantsLoadingMore ? loadingMorePair[0] : null
      var setLoadingMore = wantsLoadingMore ? loadingMorePair[1] : null
      var searchDebounce = React.useMemo(function () {
        return openDebounce(350)
      }, [])
      var confirmPair = React.useState(null)
      var confirmRequest = confirmPair[0]
      var setConfirm = confirmPair[1]
      var noticeScope = React.useMemo(function () {
        return openNoticeScope(setNotice)
      }, [])
      var showNotice = noticeScope.show
      return {
        disabledConnectors: disabledConnectors,
        setDisabledConnectors: setDisabledConnectors,
        busy: busy,
        setBusy: setBusy,
        notice: notice,
        setNotice: setNotice,
        tick: tick,
        setTick: setTick,
        loadingMore: loadingMore,
        setLoadingMore: setLoadingMore,
        searchDebounce: searchDebounce,
        confirmRequest: confirmRequest,
        setConfirm: setConfirm,
        noticeScope: noticeScope,
        showNotice: showNotice,
        providers: providers,
        setProviders: setProviders,
        panel: panel,
        setPanel: setPanel,
      }
    }
    // 「读 Provider 集合」的 useMemo 装配在两个屏逐字相同（getSessionId / setProviders /
    // applyActive({ silent: true }) / deps），收进来只写一次。自动激活的标记位
    // （autoActivatedRef）与它的换会话重置 effect 都归 hook 持有；调用方不再自己
    // new 一个 ref，也不再自己写重置 effect（两屏各写一份时只有胶囊那边重置过，
    // 会话面板漏了——同一个 ref、同一件语义，只有一边重置）。
    function useProviderLoaders(options) {
      var sessionId = options && options.sessionId
      var setProviders = options && options.setProviders
      var applyActive = options && options.applyActive
      var autoActivatedRef = React.useRef(false)
      var providerLoader = React.useMemo(
        function () {
          return createProviderLoader({
            getSessionId: function () {
              return sessionId
            },
            setProviders: setProviders,
            readAutoActivated: function () {
              return autoActivatedRef.current
            },
            markAutoActivated: function () {
              autoActivatedRef.current = true
            },
            // silent：这不是用户点的，不弹「已在当前会话启用 N 个来源」。
            autoActivate: function (ids) {
              return applyActive(ids, { silent: true })
            },
          })
        },
        [applyActive, sessionId],
      )
      // 换会话要把「已自动激活过」清掉，否则第二个新会话不会再自动启用任何库。
      // 这条 effect 归持有 ref 的 hook：两屏原先各写一份，同一语义只有一边重置。
      React.useEffect(
        function () {
          autoActivatedRef.current = false
        },
        [sessionId],
      )
      return { loadProviders: providerLoader.load }
    }

    /**
     * 「切换本会话启用的库」的装配线：把 `20-utils.js` 的 `createActiveSwitcher()`
     * 接上组件状态。两屏的差异只剩注入项——屏 B 多一份 `resetDomains`（它有三域
     * 缓存，换库后旧数据属于旧库集合，必须清；屏 A 靠 `activeKey` 变化触发重取，
     * 不清）。`resetDomains` 经 ref 转发、不进 deps：调用点常写内联箭头/函数字面量，
     * 引用每帧都变，会连带把 `useProviderLoaders` 的 `loadProviders`（deps 含
     * `applyActive`）拖成每帧重建，首载 effect 每帧重跑、请求风暴。其余注入项是
     * 稳定引用（state setter / useMemo 产物），照常进 deps。
     * `test/active-switcher-hook.test.mjs` 直接驱动，含反向控制。
     */
    function useActiveSwitcher(options) {
      var sessionId = options && options.sessionId
      var setProviders = options && options.setProviders
      var setTick = options && options.setTick
      var showNotice = options && options.showNotice
      var resetDomainsRef = React.useRef(options && options.resetDomains)
      resetDomainsRef.current = options && options.resetDomains
      var switcher = React.useMemo(
        function () {
          return createActiveSwitcher({
            getSessionId: function () {
              return sessionId
            },
            setProviders: setProviders,
            setTick: setTick,
            showNotice: showNotice,
            resetDomains: function () {
              var reset = resetDomainsRef.current
              if (typeof reset === 'function') return reset()
              return undefined
            },
          })
        },
        [sessionId, setProviders, setTick, showNotice],
      )
      return { apply: switcher.apply }
    }

    /**
     * 「读面板状态」的装配线：把 `20-utils.js` 的 `createPanelLoader()` 接上组件
     * 状态。`onStateChange` 是可选注入——屏 A 把同一份 payload 往上传，屏 B 不传
     * （内嵌的 SessionPanel 自己带回调，本层再调一次就是同一份 payload 调两遍）。
     * deps 随实参自动分叉：传与不传的屏各自稳定。
     * `test/panel-loader-hook.test.mjs` 直接驱动，含反向控制。
     */
    function usePanelLoader(options) {
      var sessionId = options && options.sessionId
      var setPanel = options && options.setPanel
      var onStateChange = options && options.onStateChange
      var loader = React.useMemo(
        function () {
          return createPanelLoader({
            getSessionId: function () {
              return sessionId
            },
            setPanel: setPanel,
            onStateChange: onStateChange,
          })
        },
        [onStateChange, sessionId, setPanel],
      )
      return { load: loader.load }
    }
