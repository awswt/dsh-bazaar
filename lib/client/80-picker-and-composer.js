
    /**
     * 完整面板外壳。hook 全部在顶层：`if (props.open !== true) return null`
     * 必须排在所有 hook 之后（`test/hook-order.test.mjs` 反向断言这一条）。
     */
    function PickerDialog(props) {
      var readyPair = React.useState(false)
      var ready = readyPair[0]
      var setReady = readyPair[1]
      var panelRef = React.useRef(null)

      React.useEffect(function () {
        setReady(true)
      }, [])

      React.useEffect(
        function () {
          function onKeyDown(event) {
            if (event.key === 'Escape' && typeof props.onClose === 'function') props.onClose()
          }
          if (typeof document === 'undefined' || document === null) return undefined
          document.addEventListener('keydown', onKeyDown)
          return function () {
            document.removeEventListener('keydown', onKeyDown)
          }
        },
        [props.onClose],
      )

      React.useEffect(
        function () {
          var node = panelRef.current
          if (node !== null && node !== undefined && typeof node.focus === 'function') node.focus()
        },
        [props.open],
      )

      if (props.open !== true) return null

      var panel = h(
        'div',
        {
          className: 'bz-modal',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': '能力集市 · 完整工作台',
        },
        h(
          'div',
          { className: 'bz-modal__head' },
          h(
            'div',
            null,
            h('h3', { className: 'bz-modal__title' }, '能力集市 · 完整工作台'),
            h(
              'p',
              { className: 'bz-modal__sub' },
              '只列出设置页已启用的 Provider：选专家、装技能、控制本会话连接器。',
            ),
          ),
          h(
            'div',
            { className: 'bz-modal__head-right' },
            h(
              'button',
              {
                type: 'button',
                className: 'bz-icon-close',
                'aria-label': '关闭完整面板',
                onClick: function () {
                  if (typeof props.onClose === 'function') props.onClose()
                },
              },
              closeIcon(),
            ),
          ),
        ),
        h(
          'div',
          { ref: panelRef, className: 'bz-modal__shell', tabIndex: -1 },
          ready === true
            ? h(SessionPanel, {
                sessionId: props.sessionId,
                initialTab: props.initialTab,
                onStateChange: props.onStateChange,
                onGotoSettings: props.onGotoSettings,
              })
            : null,
        ),
        h(
          'div',
          { className: 'bz-modal__foot' },
          h(
            'span',
            { className: 'bz-note' },
            '提示：要彻底启用/禁用某个 Provider，或配置账号与凭据，请前往「设置 → 集市」。',
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'bz-btn bz-btn--sm',
              onClick: function () {
                if (typeof props.onClose === 'function') props.onClose()
              },
            },
            '关闭（Esc）',
          ),
        ),
      )

      var scrim = h(
        'div',
        {
          className: 'bz-overlay',
          onMouseDown: function (event) {
            if (event.target === event.currentTarget && typeof props.onClose === 'function')
              props.onClose()
          },
        },
        panel,
      )

      if (
        typeof document !== 'undefined' &&
        document !== null &&
        typeof createPortal === 'function'
      ) {
        try {
          return createPortal(scrim, document.body)
        } catch (error) {
          return scrim
        }
      }
      return scrim
    }

    /**
     * 面板崩溃兜底：宿主 SlotErrorBoundary 对非链式槽位不接管，
     * 所以这里自己接住，崩的只是面板，输入框旁边那颗按钮还在。
     */
    var DialogBoundary = (function () {
      var Base = typeof React.Component === 'function' ? React.Component : Object
      function Boundary(props) {
        if (typeof Base === 'function' && Base !== Object) {
          Base.call(this, props)
          this.state = { failed: false }
        } else {
          this.props = props
          this.state = { failed: false }
        }
      }
      Boundary.prototype = Object.create(
        Base.prototype === undefined ? Object.prototype : Base.prototype,
      )
      Boundary.prototype.constructor = Boundary
      Boundary.getDerivedStateFromError = function () {
        return { failed: true }
      }
      Boundary.prototype.componentDidCatch = function (error) {
        if (
          typeof console !== 'undefined' &&
          console !== null &&
          typeof console.error === 'function'
        ) {
          console.error(
            '[' + PACKAGE_ID + '] market dialog crashed; the composer entry stays mounted:',
            error,
          )
        }
      }
      Boundary.prototype.render = function () {
        if (this.state.failed === true) return null
        return this.props.children === undefined ? null : this.props.children
      }
      return Boundary
    })()

    /**
     * 上浮面板（纯展示）：来源过滤 + 分类标签 + 常用/推荐两段 + 底置搜索栏。
     *
     * 刻意不持有任何 hook：它的输入全部来自 ComposerEntry（数据、筛选、回调都在那边），
     * 于是「面板长什么样」与「数据怎么来」互不纠缠，面板也不会因为自己被重挂而重复取数。
     */
    function MarketPopover(props) {
      var kind = props.kind
      var categories =
        Array.isArray(props.categories) && props.categories.length > 0
          ? props.categories
          : CATEGORIES[kind]
      var rows = props.rows
      var groups = Array.isArray(props.groups) ? props.groups : []
      var inlineAuthMap =
        props.inlineAuth !== undefined && props.inlineAuth !== null ? props.inlineAuth : {}
      var errorGroups = []
      for (var gi = 0; gi < groups.length; gi += 1) {
        var gItem = groups[gi]
        if (gItem === null || gItem === undefined) continue
        if (gItem.status === 'error') {
          errorGroups.push({
            providerId: gItem.providerId,
            code: gItem.code,
            message: gItem.message,
          })
        } else if (
          kind === 'skill' &&
          gItem.sources !== undefined &&
          gItem.sources !== null &&
          gItem.sources.skillMarket !== undefined &&
          gItem.sources.skillMarket !== null &&
          gItem.sources.skillMarket.status === 'unavailable'
        ) {
          errorGroups.push({
            providerId: gItem.providerId,
            code: gItem.sources.skillMarket.code,
            message: gItem.sources.skillMarket.message,
          })
        }
      }
      var warningGroups = groups.filter(function (g) {
        return g !== null && g !== undefined && textOf(g.warning) !== ''
      })
      var disabledIds = props.disabledConnectors === undefined ? [] : props.disabledConnectors
      // 当数据是按服务端关键词/分类拉回来时，不再因本地字段差异错杀服务端命中项；
      // 本地即时过滤仅在未发起服务端筛选或继续细化时生效。
      var localCategory =
        textOf(props.remoteCategory) !== '' && props.remoteCategory === props.category
          ? ''
          : props.category
      var filtered = filterRows(kind, rows, props.query, localCategory, disabledIds)
      var recentKeys = recentKeysOf(kind)
      var recentRows = []
      var restRows = []
      for (var index = 0; index < filtered.length; index += 1) {
        var key = itemKey(filtered[index].providerId, filtered[index].id)
        if (props.query === '' && recentKeys.indexOf(key) !== -1) recentRows.push(filtered[index])
        else restRows.push(filtered[index])
      }
      var showLibrary = props.activeCount > 1
      var noProviders = props.providers.length === 0
      var noActive = props.activeCount === 0

      /** providerId → 显示名：冲突徽标要写清「谁装过」，不能只写 id。 */
      function displayNameOf(providerId) {
        for (var p = 0; p < props.providers.length; p += 1) {
          if (props.providers[p].id === providerId) return props.providers[p].displayName
        }
        return providerId
      }

      /** 与工作台同一判据：`installedBy` 指向别家才算冲突，自家装的属于「已安装」。 */
      function conflictOwnerOf(row) {
        var owner =
          row.installedBy === null || row.installedBy === undefined ? '' : textOf(row.installedBy)
        if (owner === '' || owner === row.providerId) return ''
        return displayNameOf(owner)
      }

      /** 上浮面板与工作台共用的行参数：库是否被选中、冲突归属。 */
      function rowProps(row) {
        return {
          kind: kind,
          row: row,
          showLibrary: showLibrary,
          selected:
            props.currentExpert !== null && props.currentExpert !== undefined
              ? isExpertSelected(props.currentExpert, row)
              : props.selectedKey === itemKey(row.providerId, row.id),
          busy: props.busy,
          providerActive: props.activeIds.indexOf(row.providerId) !== -1,
          conflictOwner: conflictOwnerOf(row),
          sessionDisabled: disabledIds.indexOf(row.id) !== -1,
        }
      }

      function renderPopoverAuthBox(eg) {
        var pid = eg.providerId
        return h(InlineAuthBox, {
          key: 'auth-' + pid,
          providerId: pid,
          providerName: displayNameOf(pid),
          message: eg.message,
          authState: inlineAuthMap[pid],
          onStart: function () {
            if (typeof props.onStartAuth === 'function') props.onStartAuth(pid)
          },
          onPoll: function () {
            if (typeof props.onPollAuth === 'function') props.onPollAuth(pid)
          },
          onCancel: function () {
            if (typeof props.onCancelAuth === 'function') props.onCancelAuth(pid)
          },
          onRetry: props.onRetry,
        })
      }

      var alerts = []
      for (var e = 0; e < errorGroups.length; e += 1) {
        var eg = errorGroups[e]
        if (isAuthRequiredCode(eg.code)) {
          alerts.push(renderPopoverAuthBox(eg))
        } else {
          alerts.push(
            h(
              'div',
              { key: 'err-' + eg.providerId, className: 'bz-inline-alert', role: 'alert' },
              h(
                'span',
                null,
                displayNameOf(eg.providerId) +
                  '：' +
                  (textOf(eg.message) === '' ? '数据源读取失败' : eg.message),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'bz-btn bz-btn--sm',
                  'data-popover-retry': kind,
                  onClick: function () {
                    props.onRetry()
                  },
                },
                '重试',
              ),
            ),
          )
        }
      }
      for (var w = 0; w < warningGroups.length; w += 1) {
        var wg = warningGroups[w]
        alerts.push(
          h(
            'div',
            { key: 'warn-' + wg.providerId, className: 'bz-inline-alert', role: 'status' },
            h('span', null, wg.warning),
          ),
        )
      }

      // 六态优先序：没启用的库 → 没选来源 → 读取中 → 出错（含全组报错）→ 空集 → 列表。
      var body
      if (noProviders === true) {
        body = h(
          'div',
          { className: 'bz-empty-box', role: 'status' },
          h('div', { className: 'bz-empty-box__title' }, '暂无已启用的 Provider'),
          h(
            'div',
            { className: 'bz-empty-box__desc' },
            '全部 Provider 已在设置页禁用，因此会话面板不显示任何来源；请前往设置页启用至少一个。',
          ),
        )
      } else if (noActive === true) {
        body = h(
          'div',
          { className: 'bz-empty-box', role: 'status' },
          h('div', { className: 'bz-empty-box__title' }, '尚未选择会话来源'),
          h(
            'div',
            { className: 'bz-empty-box__desc' },
            '勾选上方任意来源即可展示对应能力，只影响当前会话。',
          ),
        )
      } else if (props.phase === 'loading') {
        body = [0, 1, 2, 3].map(function (i) {
          return h(
            'div',
            { key: 'skel-' + i, className: 'bz-skel-row', 'aria-busy': 'true' },
            h('div', { className: 'bz-skel-circle' }),
            h('div', { className: 'bz-skel-bar', style: { width: i % 2 === 0 ? '26%' : '20%' } }),
            h('div', { className: 'bz-skel-bar', style: { width: i % 2 === 0 ? '54%' : '46%' } }),
          )
        })
      } else if (props.phase === 'error') {
        body = h(
          StateBlock,
          { kind: 'error', title: kindLabel(kind) + '读取失败' },
          h('p', { className: 'bz-note' }, props.message),
          h(
            'button',
            {
              type: 'button',
              className: 'bz-btn bz-btn--sm',
              'data-popover-retry': kind,
              onClick: function () {
                props.onRetry()
              },
            },
            '重试',
          ),
        )
      } else if (rows.length === 0 && errorGroups.length > 0) {
        if (isAuthRequiredCode(errorGroups[0].code)) {
          body = errorGroups.map(function (item) {
            return isAuthRequiredCode(item.code)
              ? renderPopoverAuthBox(item)
              : h(
                  StateBlock,
                  {
                    key: 'err-' + item.providerId,
                    kind: 'error',
                    title: kindLabel(kind) + '读取失败',
                  },
                  h(
                    'p',
                    { className: 'bz-note' },
                    textOf(item.message) === '' ? '数据源返回错误。' : item.message,
                  ),
                )
          })
        } else {
          body = h(
            StateBlock,
            { kind: 'error', title: kindLabel(kind) + '读取失败' },
            h(
              'p',
              { className: 'bz-note' },
              textOf(errorGroups[0].message) === '' ? '数据源返回错误。' : errorGroups[0].message,
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'bz-btn bz-btn--sm',
                'data-popover-retry': kind,
                onClick: function () {
                  props.onRetry()
                },
              },
              '重试',
            ),
          )
        }
      } else if (filtered.length === 0) {
        body = h(
          'div',
          { className: 'bz-empty-box', role: 'status' },
          h('div', { className: 'bz-empty-box__title' }, '未找到匹配的' + kindLabel(kind)),
          h(
            'div',
            { className: 'bz-empty-box__desc' },
            '暂无与「' + (props.query === '' ? props.category : props.query) + '」匹配的条目。',
          ),
          h(
            'div',
            { className: 'bz-row', style: { justifyContent: 'center' } },
            props.hasMore === true &&
              props.query !== '' &&
              typeof props.onSearchSubmit === 'function'
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'bz-btn bz-btn--primary bz-btn--sm',
                    'data-search-remote': kind,
                    onClick: function () {
                      props.onSearchSubmit()
                    },
                  },
                  '搜索全库',
                )
              : null,
            h(
              'button',
              {
                type: 'button',
                className: 'bz-btn bz-btn--sm',
                'data-reset-filters': kind,
                onClick: function () {
                  props.onReset()
                },
              },
              '清除筛选',
            ),
          ),
        )
      } else {
        var sections = alerts.slice()
        // 行组件的公共属性来自 `rowProps`，逐行只差回调闭包里的那一条 row。
        var renderRow = function (keyPrefix, row) {
          var shared = rowProps(row)
          return h(MarketRow, {
            key: keyPrefix + itemKey(row.providerId, row.id),
            kind: shared.kind,
            row: shared.row,
            showLibrary: shared.showLibrary,
            selected: shared.selected,
            busy: shared.busy,
            providerActive: shared.providerActive,
            conflictOwner: shared.conflictOwner,
            sessionDisabled: shared.sessionDisabled,
            onPick: function () {
              props.onPick(row)
            },
            onClearExpert: props.onClearExpert,
            onInstall: function (force) {
              props.onInstall(row, force)
            },
            onUninstall: function () {
              props.onUninstall(row)
            },
            onToggleConnector: function () {
              props.onToggleConnector(row)
            },
            onAuthorize: function () {
              props.onAuthorize(row)
            },
            onConnect: function () {
              props.onConnect(row)
            },
          })
        }
        if (recentRows.length > 0) {
          sections.push(
            h(
              'div',
              { key: 'recent-title', className: 'bz-group-title' },
              h('span', null, '常用' + kindLabel(kind) + ' (' + String(recentRows.length) + ')'),
            ),
          )
          for (var r = 0; r < recentRows.length; r += 1) {
            sections.push(renderRow('r-', recentRows[r]))
          }
        }
        var totalSuffix =
          Number(props.total) > restRows.length && props.hasMore === true
            ? ' (' + String(restRows.length) + ' / ' + String(props.total) + ')'
            : ' (' + String(restRows.length) + ')'
        var restTitle =
          props.query !== ''
            ? '匹配结果' + totalSuffix
            : (kind === 'expert' ? '推荐专家' : kind === 'skill' ? '技能市场' : '更多连接器') +
              totalSuffix
        if (restRows.length > 0) {
          sections.push(
            h(
              'div',
              { key: 'rest-title', className: 'bz-group-title' },
              h('span', null, restTitle),
            ),
          )
          for (var s = 0; s < restRows.length; s += 1) {
            sections.push(renderRow('a-', restRows[s]))
          }
        }
        if (props.hasMore === true && typeof props.onLoadMore === 'function') {
          sections.push(
            h(
              'div',
              { key: 'load-more', className: 'bz-popover__more' },
              h(
                'span',
                { className: 'bz-note' },
                '已展示 ' +
                  String(rows.length) +
                  (Number(props.total) > 0 ? ' / ' + String(props.total) : '') +
                  ' 项',
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'bz-btn bz-btn--sm',
                  'data-popover-more': kind,
                  disabled: props.loadingMore === true,
                  onClick: function () {
                    props.onLoadMore()
                  },
                },
                props.loadingMore === true ? '加载中…' : '加载更多',
              ),
            ),
          )
        }
        sections.push(
          h(
            'button',
            {
              key: 'view-all',
              type: 'button',
              className: 'bz-view-all-link',
              'data-open-full': kind,
              onClick: function () {
                props.onOpenFull()
              },
            },
            '查看全部与多来源对比 ›',
          ),
        )
        body = sections
      }
      var sourcePills = props.providers.map(function (provider) {
        var on = props.activeIds.indexOf(provider.id) !== -1
        var hasErr = errorGroups.some(function (g) {
          return g.providerId === provider.id
        })
        return h(
          'button',
          {
            key: provider.id,
            type: 'button',
            className: 'bz-source-pill',
            'data-on': on === true ? 'true' : 'false',
            'data-error': hasErr === true ? 'true' : 'false',
            'data-action': 'toggle-provider',
            'data-provider': provider.id,
            'aria-pressed': on === true ? 'true' : 'false',
            onClick: function () {
              props.onToggleProvider(provider)
            },
          },
          h('span', { className: 'bz-source-dot', 'aria-hidden': 'true' }),
          h('span', null, provider.displayName),
        )
      })
      var currentExpertBar =
        kind === 'expert' && props.currentExpert !== null && props.currentExpert !== undefined
          ? h(
              'div',
              { className: 'bz-popover__current' },
              h(
                'div',
                { className: 'bz-popover__current-main' },
                h(Tag, { kind: 'info' }, '当前专家'),
                h(
                  'span',
                  { className: 'bz-popover__current-name' },
                  textOf(
                    props.currentExpert.displayName === undefined
                      ? props.currentExpert.id
                      : props.currentExpert.displayName,
                  ),
                ),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'bz-btn bz-btn--sm',
                  'data-clear-current-expert': 'true',
                  onClick: function () {
                    props.onClearExpert()
                  },
                },
                '退出专家',
              ),
            )
          : null
      return h(
        'div',
        { className: 'bz-popover', role: 'region', 'aria-label': '能力集市快捷面板' },
        currentExpertBar,
        h(
          'div',
          { className: 'bz-popover__filters' },
          h(
            'div',
            { className: 'bz-filter-cluster' },
            h('span', { className: 'bz-filter-label' }, '来源'),
            sourcePills.length === 0 ? h(Tag, { kind: 'muted' }, '无已启用来源') : sourcePills,
          ),
          h(
            'div',
            { className: 'bz-filter-cluster', role: 'group', 'aria-label': '分类筛选' },
            categories.map(function (chip) {
              return h(
                'button',
                {
                  key: 'cat-' + chip.id,
                  type: 'button',
                  className: 'bz-cat-chip',
                  'data-on': props.category === chip.id ? 'true' : 'false',
                  'aria-pressed': props.category === chip.id ? 'true' : 'false',
                  'data-category': chip.id,
                  onClick: function () {
                    props.onCategory(chip.id)
                  },
                },
                chip.label,
              )
            }),
          ),
        ),
        h('div', { className: 'bz-popover__list', role: 'list' }, body),
        h(
          'div',
          { className: 'bz-popover__searchbar' },
          h('span', { className: 'bz-popover__searchicon' }, searchIcon(13)),
          h('input', {
            type: 'search',
            className: 'bz-popover__searchinput',
            'data-popover-search': kind,
            'aria-label': SEARCH_PLACEHOLDER[kind],
            placeholder: SEARCH_PLACEHOLDER[kind],
            value: props.query,
            onChange: function (event) {
              props.onQuery(event.target.value)
            },
            onKeyDown: function (event) {
              if (event.key === 'Enter' && typeof props.onSearchSubmit === 'function') {
                props.onSearchSubmit()
              }
            },
          }),
          h(
            'button',
            {
              type: 'button',
              className: 'bz-popover__fullbtn',
              'data-open-full': 'bar',
              onClick: function () {
                props.onOpenFull()
              },
            },
            gridIcon(12),
            h('span', null, '完整面板'),
          ),
        ),
      )
    }

    /**
     * 输入栏入口：三个单行胶囊（专家 / 技能 / 连接器）+ 完整面板入口。
     *
     * 数据全部在组件内取一次并缓存：切换分类只是换一份已取到手的行，不再发请求。
     * 唯一的例外是「本会话来源开关」——它写服务端，写完整份重取。
     */
    /**
     * 胶囊自己的定时器作用域（登录续跑 + 连接器授权轮询）。
     *
     * 与面板同构：键由作用域拼、停由作用域停。此前两处 `stopTimersByPrefix` 靠
     * `inline-pop:` / `connector-auth:pop:` 两个前缀各停一次，漏写一个前缀就会在
     * 卸载后继续轮询——现在只有一个 `stopAll()`。
     */
    var popScope = openTimerScope('inline-pop:')

    function ComposerEntry(props) {
      var openPair = React.useState(false)
      var open = openPair[0]
      var setOpen = openPair[1]
      var fullTabPair = React.useState('expert')
      var fullTab = fullTabPair[0]
      var setFullTab = fullTabPair[1]
      var kindPair = React.useState(null)
      var kind = kindPair[0]
      var setKind = kindPair[1]
      var providersPair = React.useState({ phase: 'loading', items: [], activeProviders: [] })
      var providers = providersPair[0]
      var setProviders = providersPair[1]
      var panelPair = React.useState(null)
      var panel = panelPair[0]
      var setPanel = panelPair[1]
      var domainsPair = React.useState({ expert: null, skill: null, connector: null })
      var domains = domainsPair[0]
      var setDomains = domainsPair[1]
      var queryPair = React.useState({ expert: '', skill: '', connector: '' })
      var queryMap = queryPair[0]
      var setQueryMap = queryPair[1]
      var categoryPair = React.useState({ expert: '', skill: '', connector: '' })
      var categoryMap = categoryPair[0]
      var setCategoryMap = categoryPair[1]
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
      var anchorPair = React.useState(null)
      var anchor = anchorPair[0]
      var setAnchor = anchorPair[1]
      var hostRef = React.useRef(null)
      var popoverRef = React.useRef(null)
      var autoActivatedRef = React.useRef(false)
      var searchTimerRef = React.useRef(null)
      var noticeTimerRef = React.useRef(null)
      var domainsRef = React.useRef(domains)
      domainsRef.current = domains
      var queryRef = React.useRef(queryMap)
      queryRef.current = queryMap
      var categoryRef = React.useRef(categoryMap)
      categoryRef.current = categoryMap
      var inlineAuthRef = React.useRef(inlineAuth)
      inlineAuthRef.current = inlineAuth
      var connectorAuthRef = React.useRef(connectorAuth)
      connectorAuthRef.current = connectorAuth
      var kindRef = React.useRef(kind)
      kindRef.current = kind

      var showNotice = React.useCallback(function (text, kindOfNotice) {
        if (noticeTimerRef.current !== null) {
          clearTimeout(noticeTimerRef.current)
          noticeTimerRef.current = null
        }
        setNotice({ text: text, kind: kindOfNotice === undefined ? 'ok' : kindOfNotice })
        var timer = setTimeout(function () {
          noticeTimerRef.current = null
          setNotice(null)
        }, 3500)
        if (timer !== null && typeof timer === 'object' && typeof timer.unref === 'function') {
          timer.unref()
        }
        noticeTimerRef.current = timer
      }, [])

      var applyActive = React.useCallback(
        async function (nextIds) {
          try {
            await postJson(ROUTES.providersActive, {
              sessionId: props.sessionId,
              activeProviders: nextIds,
            })
            // 与工作台同一处理：本地先回填，否则第二次点击仍按旧集算 next，
            // 表现成「关不掉」。
            setProviders(function (previous) {
              return {
                phase: previous.phase,
                items: previous.items,
                message: previous.message,
                activeProviders: nextIds.slice(),
              }
            })
            setDomains({ expert: null, skill: null, connector: null })
            setTick(function (previous) {
              return previous + 1
            })
          } catch (error) {
            showNotice('切换失败：' + messageOf(error), 'error')
          }
        },
        [props.sessionId, showNotice],
      )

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
            })
            // 新会话首次挂载（服务端明确标记 initialized===false 且有效 sessionId 已就绪）：
            // 自动激活设置页已启用的 Provider，让用户点开胶囊即可直接浏览与选用。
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
                void applyActive(autoIds)
              }
            }
          } catch (error) {
            setProviders({ phase: 'error', items: [], activeProviders: [] })
            void error
          }
        },
        [applyActive, props.sessionId],
      )

      var loadPanel = React.useCallback(
        async function () {
          try {
            var body = await getJson(ROUTES.state + queryOf({ sessionId: props.sessionId }))
            setPanel(body.state === undefined ? body : body.state)
          } catch (error) {
            setPanel(null)
            void error
          }
        },
        [props.sessionId],
      )

      var loadDomain = React.useCallback(
        async function (kindOfDomain, options) {
          var ids = providers.phase === 'ready' ? providers.activeProviders.slice() : []
          if (ids.length === 0) {
            setDomains(function (previous) {
              var next = Object.assign({}, previous)
              next[kindOfDomain] = {
                phase: 'ready',
                groups: [],
                hasMore: false,
                page: 1,
                total: 0,
                message: null,
              }
              return next
            })
            return
          }
          var opts = options === undefined || options === null ? {} : options
          var append = opts.append === true
          if (append !== true) {
            setDomains(function (previous) {
              var next = Object.assign({}, previous)
              next[kindOfDomain] = {
                phase: 'loading',
                groups: [],
                hasMore: false,
                page: 1,
                total: 0,
                message: null,
              }
              return next
            })
          }
          try {
            var result = await fetchDomain(kindOfDomain, props.sessionId, ids, opts)
            setDomains(function (previous) {
              var next = Object.assign({}, previous)
              if (
                append === true &&
                previous[kindOfDomain] !== null &&
                previous[kindOfDomain] !== undefined
              ) {
                next[kindOfDomain] = Object.assign({}, result, {
                  groups: mergeDomainGroups(previous[kindOfDomain].groups, result.groups),
                })
              } else {
                next[kindOfDomain] = result
              }
              return next
            })
            var first = result.groups.length > 0 ? result.groups[0] : null
            if (kindOfDomain === 'connector' && first !== null && Array.isArray(first.disabled)) {
              setDisabledConnectors(first.disabled.slice())
            }
          } catch (error) {
            if (append === true) {
              showNotice('加载更多失败：' + messageOf(error), 'error')
            } else {
              setDomains(function (previous) {
                var next = Object.assign({}, previous)
                next[kindOfDomain] = {
                  phase: 'error',
                  groups: [],
                  hasMore: false,
                  page: 1,
                  total: 0,
                  message: messageOf(error),
                }
                return next
              })
            }
          }
        },
        [props.sessionId, providers.activeProviders, providers.phase, showNotice],
      )

      var loadMoreFor = React.useCallback(
        async function (kindOfDomain) {
          var current = domainsRef.current[kindOfDomain]
          if (
            current === null ||
            current === undefined ||
            current.hasMore !== true ||
            loadingMore === true
          )
            return
          setLoadingMore(true)
          try {
            await loadDomain(kindOfDomain, {
              append: true,
              page: (Number(current.page) || 1) + 1,
              query: textOf(current.remoteQuery),
              categoryId: textOf(current.remoteCategory),
            })
          } finally {
            setLoadingMore(false)
          }
        },
        [loadDomain, loadingMore],
      )

      React.useEffect(
        function () {
          autoActivatedRef.current = false
        },
        [props.sessionId],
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
            popScope.releaseDriven(loginId)
            popScope.stop('inline-auth:' + providerId)
            patchInlineAuth(providerId, null)
            if (typeof result.error === 'string' && result.error !== '') {
              showNotice('认证失败：' + result.error, 'error')
            } else {
              showNotice('市场认证成功，已自动加载最新数据。')
              setDomains({ expert: null, skill: null, connector: null })
              setTick(function (previous) {
                return previous + 1
              })
            }
          } catch (error) {
            popScope.releaseDriven(loginId)
            popScope.stop('inline-auth:' + providerId)
            patchInlineAuth(providerId, null)
            showNotice('认证失败：' + messageOf(error), 'error')
          }
        },
        [patchInlineAuth, props.sessionId, showNotice],
      )

      var startInlineAuth = React.useCallback(
        async function (providerId) {
          // 同会话面板：无 account 域但有 `login` 动作的库走 provider 动作，不套 loginId 断言。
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
            popScope.markDriven(result.loginId, 'inline-auth:' + providerId)
            popScope.start(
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
          popScope.stop('inline-auth:' + providerId)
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
          popScope.stopAll()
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
          void loadPanel()
        },
        [loadPanel, loadProviders, tick],
      )

      React.useEffect(
        function () {
          if (kind === null) return
          if (domains[kind] !== null) return
          void loadDomain(kind)
        },
        [domains, kind, loadDomain],
      )

      // 上浮面板的锚点测量、Esc 与点击外部收起（仅在真实浏览器 DOM 下启用）。
      React.useEffect(
        function () {
          if (kind === null) {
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
            var node = hostRef.current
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
            if (event.key === 'Escape') setKind(null)
          }
          var onMouseDown = function (event) {
            var target = event.target
            var hostNode = hostRef.current
            var popNode = popoverRef.current
            if (
              hostNode !== null &&
              typeof hostNode.contains === 'function' &&
              hostNode.contains(target)
            )
              return
            if (
              popNode !== null &&
              typeof popNode.contains === 'function' &&
              popNode.contains(target)
            )
              return
            setKind(null)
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
        [kind],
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
            showNotice('已选用 ' + row.providerName + ' · ' + row.name + '（下一条消息生效）')
            setDomains({ expert: null, skill: null, connector: null })
            await loadPanel()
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
            showNotice((force === true ? '已重装' : '已安装') + '技能 ' + row.id + '。')
            await loadDomain('skill')
          } catch (error) {
            showNotice('安装失败：' + messageOf(error), 'error')
            await loadDomain('skill')
          } finally {
            setBusy(null)
          }
        },
        [loadDomain, props.sessionId, showNotice],
      )

      // 卸载：与安装对称，成功后必须重新拉技能域——已安装标记由服务端
      // `listInstalledSkills` 决定，本地猜不出来。
      var uninstallSkill = React.useCallback(
        async function (row) {
          setBusy(itemKey(row.providerId, row.id))
          try {
            await postJson(ROUTES.skillUninstall, {
              sessionId: props.sessionId,
              providerId: row.providerId,
              slug: textOf(row.slug) || row.id,
            })
            showNotice('已卸载技能 ' + row.id + '。')
            await loadDomain('skill')
          } catch (error) {
            showNotice('卸载失败：' + messageOf(error), 'error')
            await loadDomain('skill')
          } finally {
            setBusy(null)
          }
        },
        [loadDomain, props.sessionId, showNotice],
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
            // 停用不算「常用」，恢复时记一次；授权成功才记常用。
            if (at !== -1) rememberRecent('connector', row)
            showNotice(at === -1 ? '已在本会话停用连接器。' : '已在本会话启用连接器。')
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
            rememberRecent('connector', row)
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
              popScope.start(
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
              popScope.start(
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
              var manualRequest = {
                row: row,
                phase: 'pending',
                sessionId: '',
                authorizeUrl: textOf(body.authorizeUrl),
                manual: true,
              }
              setConnectorAuth(manualRequest)
              openExternalUrl(manualRequest.authorizeUrl)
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
            await loadDomain('connector')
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
        [loadDomain, pollConnectorAuth, props.sessionId, showNotice],
      )

      /** 轮询授权会话（胶囊侧）：判据与工作台一致，只看 `done`。 */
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
            popScope.stop(key)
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
              await loadDomain('connector')
              return
            }
            setConnectorAuth({
              row: request.row,
              phase: body.expired === true || body.state === 'aborted' ? 'aborted' : 'failed',
              message: textOf(body.message),
            })
          } catch (error) {
            popScope.stop(key)
            setConnectorAuth({
              row: request.row,
              phase: 'failed',
              message: messageOf(error),
            })
          }
        },
        [loadDomain, props.sessionId, showNotice],
      )

      /** 取消授权（胶囊侧）：停轮询、关弹层、通知服务端作废会话。 */
      var cancelConnectorAuth = React.useCallback(
        async function () {
          var current = connectorAuthRef.current
          setConnectorAuth(null)
          if (current === null || current === undefined) return
          popScope.stop(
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

      /** 需要手填令牌的连接器（胶囊侧）：与工作台同一入口，标签文案由服务端给。 */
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
            await loadDomain('connector')
          } catch (error) {
            showNotice('连接失败：' + messageOf(error), 'error')
          } finally {
            setBusy(null)
          }
        },
        [loadDomain, props.sessionId, showNotice],
      )

      /** 提交手填令牌（胶囊侧）：与 OAuth 同一条收尾（granted / failed）。 */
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
            await loadDomain('connector')
          } catch (error) {
            setConnectorAuth({ row: row, phase: 'failed', message: messageOf(error) })
          } finally {
            setBusy(null)
          }
        },
        [loadDomain, props.sessionId, showNotice],
      )

      var clearExpert = React.useCallback(
        async function () {
          try {
            await postJson(ROUTES.off, { sessionId: props.sessionId })
            showNotice('已退出当前专家，恢复默认助手。')
            setDomains({ expert: null, skill: null, connector: null })
            await loadPanel()
          } catch (error) {
            showNotice('操作失败：' + messageOf(error), 'error')
          }
        },
        [loadPanel, props.sessionId, showNotice],
      )

      var enabledProviders =
        providers.phase === 'ready'
          ? providers.items.filter(function (item) {
              return item.enabled !== false
            })
          : []
      var activeIds = providers.phase === 'ready' ? providers.activeProviders.slice() : []
      var experts = panel !== null && Array.isArray(panel.experts) ? panel.experts : []
      var currentExpert =
        panel !== null && panel.expert !== null && panel.expert !== undefined ? panel.expert : null
      var selectedKey =
        currentExpert !== null ? itemKey(currentExpert.providerId, currentExpert.id) : null
      var activeDomain = kind === null ? null : domains[kind]
      var skillRows = rowsOf('skill', domains.skill)
      var installedSkillCount = skillRows.filter(function (row) {
        return row.installed === true
      }).length
      var connectorRows = rowsOf('connector', domains.connector)
      var connectedCount = connectorRows.filter(function (row) {
        return row.connected === true && disabledConnectors.indexOf(row.id) === -1
      }).length
      var expertSub =
        experts.length === 0
          ? ''
          : experts.length === 1
            ? textOf(experts[0].displayName === undefined ? experts[0].id : experts[0].displayName)
            : String(experts.length)
      var pillDefs = [
        { id: 'expert', label: '专家', sub: expertSub, count: experts.length },
        {
          id: 'skill',
          label: '技能',
          sub: installedSkillCount > 0 ? String(installedSkillCount) : '',
          count: installedSkillCount,
        },
        {
          id: 'connector',
          label: '连接器',
          sub: connectedCount > 0 ? String(connectedCount) : '',
          count: connectedCount,
        },
      ]
      var pills = pillDefs.map(function (item) {
        return h(
          'button',
          {
            key: item.id,
            type: 'button',
            className: 'bz-pill-btn',
            'data-kind': item.id,
            'data-active': kind === item.id ? 'true' : 'false',
            'data-has-selection': item.count > 0 ? 'true' : 'false',
            'aria-expanded': kind === item.id ? 'true' : 'false',
            'aria-label': item.label + '集市',
            onClick: function () {
              var next = kind === item.id ? null : item.id
              setKind(next)
              if (next !== null)
                setCategoryMap(function (previous) {
                  var map = Object.assign({}, previous)
                  map[next] = ''
                  return map
                })
            },
          },
          h('span', { className: 'bz-pill-btn__icon' }, kindIcon(item.id, 14)),
          h('span', null, item.label),
          item.sub === '' ? null : h('span', { className: 'bz-pill-btn__sub' }, '· ' + item.sub),
          h('span', { className: 'bz-pill-btn__chev' }, chevronIcon(10)),
        )
      })
      var popover =
        kind === null
          ? null
          : h(MarketPopover, {
              kind: kind,
              categories: categoriesFor(kind, panel),
              groups: activeDomain === null ? [] : activeDomain.groups,
              rows: rowsOf(kind, activeDomain),
              phase: activeDomain === null ? 'loading' : activeDomain.phase,
              message: activeDomain === null ? null : activeDomain.message,
              hasMore: activeDomain !== null && activeDomain.hasMore === true,
              total: activeDomain === null ? 0 : activeDomain.total,
              remoteCategory: activeDomain === null ? '' : textOf(activeDomain.remoteCategory),
              loadingMore: loadingMore,
              currentExpert: currentExpert,
              query: queryMap[kind] === undefined ? '' : queryMap[kind],
              category: categoryMap[kind] === undefined ? '' : categoryMap[kind],
              providers: enabledProviders,
              activeIds: activeIds,
              activeCount: activeIds.length,
              selectedKey: selectedKey,
              busy: busy,
              disabledConnectors: disabledConnectors,
              inlineAuth: inlineAuth,
              onStartAuth: function (providerId) {
                void startInlineAuth(providerId)
              },
              onPollAuth: function (providerId) {
                var cur = inlineAuthRef.current[providerId]
                if (cur !== undefined && cur !== null && textOf(cur.loginId) !== '') {
                  void pollInlineAuth(providerId, cur.loginId)
                }
              },
              onCancelAuth: function (providerId) {
                void cancelInlineAuth(providerId)
              },
              onQuery: function (value) {
                var currentKind = kind
                setQueryMap(function (previous) {
                  var map = Object.assign({}, previous)
                  map[currentKind] = value
                  return map
                })
                var current = domainsRef.current[currentKind]
                var canRemote =
                  current !== null &&
                  current !== undefined &&
                  (current.hasMore === true ||
                    textOf(current.remoteQuery) !== '' ||
                    textOf(current.remoteCategory) !== '')
                if (canRemote === true && (currentKind === 'expert' || currentKind === 'skill')) {
                  if (searchTimerRef.current !== null) clearTimeout(searchTimerRef.current)
                  searchTimerRef.current = setTimeout(function () {
                    searchTimerRef.current = null
                    void loadDomain(currentKind, {
                      query: value,
                      categoryId: textOf(categoryRef.current[currentKind]),
                      page: 1,
                    })
                  }, 350)
                }
              },
              onSearchSubmit: function () {
                var currentKind = kind
                if (currentKind === null) return
                if (searchTimerRef.current !== null) {
                  clearTimeout(searchTimerRef.current)
                  searchTimerRef.current = null
                }
                void loadDomain(currentKind, {
                  query: textOf(queryRef.current[currentKind]),
                  categoryId: textOf(categoryRef.current[currentKind]),
                  page: 1,
                })
              },
              onCategory: function (value) {
                var currentKind = kind
                setCategoryMap(function (previous) {
                  var map = Object.assign({}, previous)
                  map[currentKind] = value
                  return map
                })
                var current = domainsRef.current[currentKind]
                var canRemote =
                  currentKind === 'expert' &&
                  value !== 'installed' &&
                  current !== null &&
                  current !== undefined &&
                  (current.hasMore === true || textOf(current.remoteCategory) !== '')
                if (canRemote === true) {
                  void loadDomain(currentKind, {
                    query: textOf(queryRef.current[currentKind]),
                    categoryId: value,
                    page: 1,
                  })
                }
              },
              onReset: function () {
                var currentKind = kind
                setQueryMap(function (previous) {
                  var map = Object.assign({}, previous)
                  map[currentKind] = ''
                  return map
                })
                setCategoryMap(function (previous) {
                  var map = Object.assign({}, previous)
                  map[currentKind] = ''
                  return map
                })
                var current = domainsRef.current[currentKind]
                if (
                  current !== null &&
                  current !== undefined &&
                  (textOf(current.remoteQuery) !== '' || textOf(current.remoteCategory) !== '')
                ) {
                  void loadDomain(currentKind, { query: '', categoryId: '', page: 1 })
                }
              },
              onRetry: function () {
                void loadDomain(kind, {
                  query: textOf(queryRef.current[kind]),
                  categoryId: textOf(categoryRef.current[kind]),
                  page: 1,
                })
              },
              onLoadMore: function () {
                void loadMoreFor(kind)
              },
              onToggleProvider: function (provider) {
                var next = activeIds.slice()
                var at = next.indexOf(provider.id)
                if (at === -1) next.push(provider.id)
                else next.splice(at, 1)
                void applyActive(next)
              },
              onPick: function (row) {
                void pickExpert(row)
              },
              onClearExpert: function () {
                void clearExpert()
              },
              onInstall: function (row, force) {
                void installSkill(row, force)
              },
              onUninstall: function (row) {
                void uninstallSkill(row)
              },
              onToggleConnector: function (row) {
                void toggleConnector(row)
              },
              onAuthorize: function (row) {
                // needs-config 的连接器没有授权页可开：先连一次拿「要填什么」，其余走授权流。
                if (row.stateKey === 'needs-config') {
                  void openConnectorNeedsToken(row)
                  return
                }
                void authorizeConnector(row)
              },
              onConnect: function (row) {
                void openConnectorNeedsToken(row)
              },
              onOpenFull: function () {
                setFullTab(kind === null ? 'expert' : kind)
                setOpen(true)
                setKind(null)
              },
            })
      var popoverNode = null
      if (popover !== null) {
        if (
          anchor !== null &&
          typeof document !== 'undefined' &&
          document !== null &&
          document.body !== null &&
          document.body !== undefined &&
          typeof createPortal === 'function'
        ) {
          var floating = h(
            'div',
            {
              ref: popoverRef,
              className: 'bz-popover-portal',
              style: { left: String(anchor.left) + 'px', bottom: String(anchor.bottom) + 'px' },
            },
            popover,
            h(Notice, { notice: notice }),
          )
          try {
            popoverNode = createPortal(floating, document.body)
          } catch (error) {
            void error
            popoverNode = h(
              'div',
              { ref: popoverRef, className: 'bz-popover-wrap' },
              popover,
              h(Notice, { notice: notice }),
            )
          }
        } else {
          popoverNode = h(
            'div',
            { ref: popoverRef, className: 'bz-popover-wrap' },
            popover,
            h(Notice, { notice: notice }),
          )
        }
      }
      var floatingNotice = null
      if (
        popover === null &&
        notice !== null &&
        typeof document !== 'undefined' &&
        document !== null &&
        document.body !== null &&
        document.body !== undefined &&
        typeof createPortal === 'function'
      ) {
        try {
          floatingNotice = createPortal(
            h('div', { className: 'bz-toast-float' }, h(Notice, { notice: notice })),
            document.body,
          )
        } catch (error) {
          void error
          floatingNotice = null
        }
      }
      return h(
        'div',
        { ref: hostRef, className: 'bz-host' },
        h(
          'div',
          { className: 'bz-pills-row' },
          h('div', { className: 'bz-pills', role: 'group', 'aria-label': '能力集市入口' }, pills),
          // 「完整面板」的常驻入口：与三个胶囊排在同一行且画在崩溃边界之外，面板崩了这颗按钮还在。
          h(
            'button',
            {
              type: 'button',
              className: 'bz-pill',
              'data-active': open === true ? 'true' : 'false',
              'aria-label': '打开能力集市完整面板',
              title: '完整面板：多来源对比、技能、连接器',
              onClick: function () {
                setFullTab(kind === null ? 'expert' : kind)
                setKind(null)
                setOpen(true)
              },
            },
            gridIcon(13),
          ),
        ),
        popoverNode,
        floatingNotice,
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
            void loadDomain('connector')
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
        open === true
          ? h(
              DialogBoundary,
              null,
              h(PickerDialog, {
                open: true,
                initialTab: fullTab,
                sessionId: props.sessionId,
                onStateChange: function (payload) {
                  setPanel(payload)
                },
                onClose: function () {
                  setOpen(false)
                  setTick(function (previous) {
                    return previous + 1
                  })
                },
              }),
            )
          : null,
      )
    }

    function SettingsIcon(props) {
      var size = props.size === undefined || props.size === null ? 16 : props.size
      return h(
        'svg',
        {
          viewBox: '0 0 16 16',
          width: size,
          height: size,
          'aria-hidden': 'true',
          focusable: 'false',
          'data-active': props.active === true ? 'true' : 'false',
        },
        h('path', {
          fill: 'currentColor',
          d: 'M2 3.5A1.5 1.5 0 0 1 3.5 2h3A1.5 1.5 0 0 1 8 3.5v3A1.5 1.5 0 0 1 6.5 8h-3A1.5 1.5 0 0 1 2 6.5v-3zm6 0A1.5 1.5 0 0 1 9.5 2h3A1.5 1.5 0 0 1 14 3.5v3A1.5 1.5 0 0 1 12.5 8h-3A1.5 1.5 0 0 1 8 6.5v-3zM2 9.5A1.5 1.5 0 0 1 3.5 8h3A1.5 1.5 0 0 1 8 9.5v3A1.5 1.5 0 0 1 6.5 14h-3A1.5 1.5 0 0 1 2 12.5v-3zm6 0A1.5 1.5 0 0 1 9.5 8h3a1.5 1.5 0 0 1 1.5 1.5v3a1.5 1.5 0 0 1-1.5 1.5h-3A1.5 1.5 0 0 1 8 12.5v-3z',
        }),
      )
    }
