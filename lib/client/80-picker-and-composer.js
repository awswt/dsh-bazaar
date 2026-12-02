
    // 快捷弹层是「预览」，不是完整市场：每个域默认只渲染前 5 行，完整列表走
    // 「查看全部 / 完整面板」。常用项优先，剩余名额再给推荐/更多结果。
    var MARKET_POPOVER_LIMIT = 5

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
     * 上浮面板的三块纯渲染从 `MarketPopover` 切出来（`createPanelRenderers` 同款）。
     *
     * 切它的理由与面板那次相同——**可测性**：七态收场（读不到集合 → 全部禁用 → 没选来源 →
     * 读取中 → 出错 → 空集 → 列表）此前埋在 573 行的单函数里，任何一态都验不了；sourcePills
     * 与当前专家条同理。工厂不拥有状态、不许加 hook：输入是组件体整形好的数据与两个现成
     * 函数（`rowProps` / `renderPopoverAuthBox`），输出是三个 `h(...)` 渲染函数。
     */
    function createPickerRenderers(deps) {
      var kind = deps.kind
      var props = deps.props
      var alerts = deps.alerts
      var filtered = deps.filtered
      var recentRows = deps.recentRows
      var restRows = deps.restRows
      var noProviders = deps.noProviders
      var noActive = deps.noActive
      var errorGroups = deps.errorGroups
      var rows = deps.rows
      var rowProps = deps.rowProps
      var renderPopoverAuthBox = deps.renderPopoverAuthBox

      /** 七态 body：优先序见段内注释。 */
      function renderBody() {
        var body
        if (props.providersPhase === 'error') {
          body = h(
            StateBlock,
            { kind: 'error', title: 'Provider 集合读取失败' },
            h('p', { className: 'bz-note' }, textOf(props.providersMessage)),
            h(
              'button',
              {
                type: 'button',
                className: 'bz-btn bz-btn--sm',
                'data-providers-retry': '1',
                onClick: function () {
                  if (typeof props.onRetryProviders === 'function') props.onRetryProviders()
                },
              },
              '重试',
            ),
          )
        } else if (noProviders === true) {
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
          // 快捷弹层是预览：常用项优先，最多只渲染 5 行；被截断的条目统一去完整面板。
          var visibleRecentRows = recentRows
          var visibleRestRows = restRows
          var hiddenRows = 0
          if (recentRows.length + restRows.length > MARKET_POPOVER_LIMIT) {
            var rowBudget = MARKET_POPOVER_LIMIT
            visibleRecentRows = recentRows.slice(0, rowBudget)
            rowBudget -= visibleRecentRows.length
            visibleRestRows = restRows.slice(0, rowBudget)
            hiddenRows =
              recentRows.length +
              restRows.length -
              visibleRecentRows.length -
              visibleRestRows.length
          }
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
              onDisconnect: function () {
                props.onDisconnect(row)
              },
            })
          }
          if (visibleRecentRows.length > 0) {
            sections.push(
              h(
                'div',
                { key: 'recent-title', className: 'bz-group-title' },
                h(
                  'span',
                  null,
                  '常用' + kindLabel(kind) + ' (' + String(visibleRecentRows.length) + ')',
                ),
              ),
            )
            for (var r = 0; r < visibleRecentRows.length; r += 1) {
              sections.push(renderRow('r-', visibleRecentRows[r]))
            }
          }
          var totalSuffix =
            Number(props.total) > visibleRestRows.length && props.hasMore === true
              ? ' (' + String(visibleRestRows.length) + ' / ' + String(props.total) + ')'
              : ' (' + String(visibleRestRows.length) + ')'
          var restTitle =
            props.query !== ''
              ? '匹配结果' + totalSuffix
              : (kind === 'expert' ? '推荐专家' : kind === 'skill' ? '技能市场' : '更多连接器') +
                totalSuffix
          if (visibleRestRows.length > 0) {
            sections.push(
              h(
                'div',
                { key: 'rest-title', className: 'bz-group-title' },
                h('span', null, restTitle),
              ),
            )
            for (var s = 0; s < visibleRestRows.length; s += 1) {
              sections.push(renderRow('a-', visibleRestRows[s]))
            }
          }
          if (
            hiddenRows === 0 &&
            props.hasMore === true &&
            typeof props.onLoadMore === 'function'
          ) {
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
        return body
      }

      /** 来源开关组：点亮态与出错标志同源，切换语义是「切换」不是单选。 */
      function renderSourcePills() {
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
        return sourcePills
      }

      /** 当前专家条：只挂在专家页签。 */
      function renderCurrentExpertBar() {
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
        return currentExpertBar
      }

      return {
        renderBody: renderBody,
        renderSourcePills: renderSourcePills,
        renderCurrentExpertBar: renderCurrentExpertBar,
      }
    }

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

      /**
       * providerId → 显示名：冲突徽标要写清「谁装过」，不能只写 id。
       *
       * 候选列表策略与会话面板同一份（`providerNamer`）：先按已启用列表、再退回全量
       * 列表。这里此前只传 `props.providers`（已启用），于是「装过技能但已被禁用」的
       * 库在工作台显示成显示名、在胶囊显示成裸 id——同一技能两屏徽标不一样。
       */
      var displayNameOf = providerNamer(props.providers, props.allProviders)

      function conflictOwnerOf(row) {
        return conflictOwnerNameOf(row, displayNameOf)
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

      // 三块纯渲染收进模块层的 `createPickerRenderers()`：七态收场、来源开关组、当前
      // 专家条。组件体保留数据整形（errorGroups / filtered / recentRows…）与两个现成
      // 函数（rowProps / renderPopoverAuthBox），工厂只负责把形状画出来。
      var renderers = createPickerRenderers({
        kind: kind,
        props: props,
        alerts: alerts,
        filtered: filtered,
        recentRows: recentRows,
        restRows: restRows,
        noProviders: noProviders,
        noActive: noActive,
        errorGroups: errorGroups,
        rows: rows,
        rowProps: rowProps,
        renderPopoverAuthBox: renderPopoverAuthBox,
      })
      var body = renderers.renderBody()
      var sourcePills = renderers.renderSourcePills()
      var currentExpertBar = renderers.renderCurrentExpertBar()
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
      // 「骨架 state 段」（停用表 / 忙标志 / 提示条 / 重取计数 / 确认框 / 自动激活
      // ref / 提示条作用域）在 `60-market-data.js` 的 `useScreenCore()`：抽之前这段
      // 样板在两个屏体内逐字重复。翻页与搜索防抖来自 `useComposerMarket`，不在这里。
      var core = useScreenCore()
      var disabledConnectors = core.disabledConnectors
      var setDisabledConnectors = core.setDisabledConnectors
      var busy = core.busy
      var setBusy = core.setBusy
      var notice = core.notice
      var tick = core.tick
      var setTick = core.setTick
      var confirmRequest = core.confirmRequest
      var setConfirm = core.setConfirm
      var noticeScope = core.noticeScope
      var showNotice = core.showNotice
      // providers 集合与 panel 信封也归 `useScreenCore`（第十九刀）：两屏头部
      // 这两段 state 逐字相同，此处只解构。`phase` 区分「还没取 / 取到了 / 取失败」。
      var providers = core.providers
      var setProviders = core.setProviders
      var panel = core.panel
      var setPanel = core.setPanel
      var hostRef = React.useRef(null)
      var popoverRef = React.useRef(null)
      var kindRef = React.useRef(kind)
      kindRef.current = kind

      // 「动作装配线」（四个 kit + 两个授权 state + toggleConnector）在
      // `60-market-data.js` 的 `useMarketActions()`：原先两屏各装配一遍约 200 行，
      // 且 `connectorAuthKit` 的 deps 已经分叉（本屏七项、工作台六项）。装配收进
      // hook 后差异只剩注入闭包——本屏的三个 refresh（清缓存 / 按域重拉）与
      // 「授权 / 启用时记常用」。
      // 闭包里的 `setDomains` / `loadDomain` / `loadPanel` 是惰性引用（hook 只在
      // 事件回调里调用它们），声明顺序在后面不影响这里。
      var actions = useMarketActions({
        scope: popScope,
        sessionId: props.sessionId,
        providers: providers,
        showNotice: showNotice,
        setBusy: setBusy,
        setConfirm: setConfirm,
        setDisabledConnectors: setDisabledConnectors,
        refreshInlineAuth: function () {
          setDomains(domainMap(null))
          setTick(function (previous) {
            return previous + 1
          })
        },
        refreshExpert: function () {
          setDomains(domainMap(null))
          return loadPanel()
        },
        refreshSkill: function () {
          return loadDomain('skill')
        },
        refreshConnector: function () {
          return loadDomain('connector')
        },
        // 与工作台同一份实现（`28-expert-actions.js`）：胶囊只多「提示里带上库名」
        // ——同一屏里可能挂着多家的专家，只报专家名分不清。
        labelOf: function (row) {
          return textOf(row.providerName) + ' · ' + textOf(row.name)
        },
        onAuthorized: function (row) {
          rememberRecent('connector', row)
        },
        onEnabled: function (row) {
          rememberRecent('connector', row)
        },
        readDisabledConnectors: function () {
          return disabledConnectors
        },
      })
      var inlineAuth = actions.inlineAuth
      var connectorAuth = actions.connectorAuth
      var pollCurrentInlineAuth = actions.inlineAuthKit.pollCurrentInlineAuth
      var startInlineAuth = actions.inlineAuthKit.startInlineAuth
      var cancelInlineAuth = actions.inlineAuthKit.cancelInlineAuth

      // 「市场浏览线」（三域缓存 + 取数 + 翻页 + 防抖）在 `60-market-data.js` 的
      // `useComposerMarket()`：原先这近 150 行长在组件体里，是 ComposerEntry 剩余
      // hook 数量的大头。停用表回写经 `onDisabledIds` 注入，hook 不认识连接器线。
      var market = useComposerMarket({
        sessionId: props.sessionId,
        providers: providers,
        kind: kind,
        showNotice: showNotice,
        onDisabledIds: setDisabledConnectors,
      })
      var domains = market.domains
      var setDomains = market.setDomains
      var domainsRef = market.domainsRef
      var queryMap = market.queryMap
      var setQueryMap = market.setQueryMap
      var categoryMap = market.categoryMap
      var setCategoryMap = market.setCategoryMap
      var loadingMore = market.loadingMore
      var loadDomain = market.loadDomain
      var loadMoreFor = market.loadMoreFor
      var domainReloader = market.domainReloader
      var searchDebounce = market.searchDebounce

      // 「切换本会话启用的库」「读 Provider 集合」「读面板状态」三个装配都走
      // `60-market-data.js` 的 hook。本屏有三域缓存，换库后必须清——旧域数据属于
      // 旧库集合，留着会短暂显示不属于当前选择的行，所以 `useActiveSwitcher`
      // 注入 `resetDomains`；`onStateChange` 不注入（内嵌的 `SessionPanel` 自己带
      // 这个回调，本层再调一次就是同一份 payload 调两遍）；换会话重置已归
      // `useProviderLoaders` 内部。
      var applyActive = useActiveSwitcher({
        sessionId: props.sessionId,
        setProviders: setProviders,
        setTick: setTick,
        showNotice: showNotice,
        resetDomains: function () {
          setDomains(domainMap(null))
        },
      }).apply
      var loadProviders = useProviderLoaders({
        sessionId: props.sessionId,
        setProviders: setProviders,
        applyActive: applyActive,
      }).loadProviders
      var loadPanel = usePanelLoader({
        sessionId: props.sessionId,
        setPanel: setPanel,
      }).load

      React.useEffect(
        function () {
          return function () {
            // 定时器分线清：popScope / noticeScope 留在组件体，搜索防抖随
            // 「市场浏览线」搬进了 `useComposerMarket`，在 hook 自己的卸载里 cancel。
            popScope.stopAll()
            noticeScope.clear()
          }
        },
        [noticeScope],
      )

      React.useEffect(
        function () {
          void loadProviders()
          void loadPanel()
        },
        [loadPanel, loadProviders, tick],
      )

      // 上浮面板的锚点测量、Esc 与点击外部收起（`20-utils.js` 的 `usePopoverAnchor`）。
      var anchor = usePopoverAnchor(kind !== null, setKind, {
        hostRef: hostRef,
        popoverRef: popoverRef,
      })

      // 动作从 hook 返回的 kit 里取：断开不可逆（卸挂载 + 删令牌），确认框与执行
      // 都在 `25-connector-auth.js`。
      var pickExpert = actions.expertActions.pickExpert
      var clearExpert = actions.expertActions.clearExpert
      var installSkill = actions.skillActions.installSkill
      var requestUninstallSkill = actions.skillActions.requestUninstallSkill
      var connectorAuthKit = actions.connectorAuthKit
      var requestDisconnectConnector = connectorAuthKit.requestDisconnectConnector

      var authorizeConnector = connectorAuthKit.authorizeConnector
      var openConnectorNeedsToken = connectorAuthKit.openConnectorNeedsToken
      var toggleConnector = actions.toggleConnector

      var enabledProviders =
        providers.phase === 'ready'
          ? providers.items.filter(function (item) {
              return item.enabled !== false
            })
          : []
      var activeIds = activeProviderIds(providers).slice()
      var panelData = panel.data
      var experts = panelData !== null && Array.isArray(panelData.experts) ? panelData.experts : []
      var currentExpert =
        panelData !== null && panelData.expert !== null && panelData.expert !== undefined
          ? panelData.expert
          : null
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
      // 单个专家时副标题要显示它，而不是「1」——否则「当前选了哪个」在看板上无迹可寻。
      // 名字那段先落到 `soleExpertName`，是因为整条三元链写在一行会越过 100 列，prettier
      // 会把它改写成跨四行的 `textOf(...)`，而分片行宽就是产物行宽。
      var soleExpertName =
        experts.length === 1
          ? textOf(experts[0].displayName === undefined ? experts[0].id : experts[0].displayName)
          : ''
      var expertSub =
        panel.phase === 'error'
          ? '读取失败'
          : experts.length === 0
            ? ''
            : experts.length === 1
              ? soleExpertName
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
        // 集合读失败时三个胶囊的数字全是 0（`activeIds` 为空、各域也压根没去取），
        // 于是它们看起来和「用户什么都没选」一模一样。这里把副标题换成文字「读取失败」，
        // 让「读不到」和「空」在没点开面板时也能分开——颜色只做辅助，字必须在。
        //
        // 专家这一个还要单独看 `panel.phase`：它读的是另一条路由（`ROUTES.state`），
        // Provider 集合读到了、面板读失败的情形完全可能出现。只按 `providers.phase` 判
        // 会让「专家列表读失败」显示成一个诚实的空字符串。
        var failed =
          providers.phase === 'error' || (item.id === 'expert' && panel.phase === 'error')
        var sub = failed === true ? '读取失败' : item.sub
        return h(
          'button',
          {
            key: item.id,
            type: 'button',
            className: 'bz-pill-btn',
            'data-kind': item.id,
            'data-active': kind === item.id ? 'true' : 'false',
            'data-providers-error': providers.phase === 'error' ? 'true' : 'false',
            'data-panel-error': item.id === 'expert' && panel.phase === 'error' ? 'true' : 'false',
            'data-has-selection': item.count > 0 ? 'true' : 'false',
            'aria-expanded': kind === item.id ? 'true' : 'false',
            'aria-label':
              item.label +
              '集市' +
              (providers.phase === 'error' ? '（来源读取失败）' : '') +
              (item.id === 'expert' && panel.phase === 'error' ? '（面板读取失败）' : ''),
            onClick: function () {
              var next = kind === item.id ? null : item.id
              setKind(next)
              if (next !== null)
                setCategoryMap(function (previous) {
                  return patchMapState(previous, next, '')
                })
            },
          },
          h('span', { className: 'bz-pill-btn__icon' }, kindIcon(item.id, 14)),
          h('span', null, item.label),
          sub === '' ? null : h('span', { className: 'bz-pill-btn__sub' }, '· ' + sub),
          h('span', { className: 'bz-pill-btn__chev' }, chevronIcon(10)),
        )
      })
      var popover =
        kind === null
          ? null
          : h(MarketPopover, {
              kind: kind,
              categories: categoriesFor(kind, panelData),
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
              // 冲突归属/报错来源可能是**已禁用**的库；只给已启用列表会让胶囊显示裸 id、
              // 工作台显示名字（同一技能两屏徽标不一样）。全量列表随 `providerNamer`
              // 作为退回档传进来。
              allProviders: providers.items,
              providersPhase: providers.phase,
              providersMessage: providers.message,
              onRetryProviders: function () {
                void loadProviders()
              },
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
                // 判空与「读最新槽」在 kit 的 `pollCurrentInlineAuth` 一处，与会话面板、
                // 与 `cancelInlineAuth` 共用同一份（原先三处各写一遍）。
                void pollCurrentInlineAuth(providerId)
              },
              onCancelAuth: function (providerId) {
                void cancelInlineAuth(providerId)
              },
              onQuery: function (value) {
                var currentKind = kind
                setQueryMap(function (previous) {
                  return patchMapState(previous, currentKind, value)
                })
                if (supportsRemoteSearch(currentKind, domainsRef.current[currentKind]) === true) {
                  searchDebounce.schedule(function () {
                    void domainReloader.reload(currentKind, { query: value })
                  })
                }
              },
              onSearchSubmit: function () {
                var currentKind = kind
                if (currentKind === null) return
                searchDebounce.cancel()
                void domainReloader.reload(currentKind)
              },
              onCategory: function (value) {
                var currentKind = kind
                setCategoryMap(function (previous) {
                  return patchMapState(previous, currentKind, value)
                })
                var categoryDomain = domainsRef.current[currentKind]
                if (reloadOnCategory(currentKind, value, categoryDomain) === true) {
                  void domainReloader.reload(currentKind, { categoryId: value })
                }
              },
              onReset: function () {
                var currentKind = kind
                setQueryMap(function (previous) {
                  return patchMapState(previous, currentKind, '')
                })
                setCategoryMap(function (previous) {
                  return patchMapState(previous, currentKind, '')
                })
                if (hasRemoteFilter(domainsRef.current[currentKind]) === true) {
                  void domainReloader.reload(currentKind, { query: '', categoryId: '' })
                }
              },
              onRetry: function () {
                void domainReloader.reload(kind)
              },
              onLoadMore: function () {
                void loadMoreFor(kind)
              },
              onToggleProvider: function (provider) {
                void applyActive(toggleInList(activeIds, provider.id))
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
                requestUninstallSkill(row)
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
              onDisconnect: function (row) {
                requestDisconnectConnector(row)
              },
              onOpenFull: function () {
                setFullTab(kind === null ? 'expert' : kind)
                setOpen(true)
                setKind(null)
              },
            })
      var popoverNode = null
      if (popover !== null) {
        // 有 portal 时首帧（anchor === null）也必须走 portal 且不可见：退回内联
        // 渲染会把面板塞进 `.bz-host` 的 flex 行——实测胶囊行从 28px 被撑到
        // 511px 并左移 100px，紧接着的锚点测量量到的就是被撑大的矩形，弹窗贴到
        // 窗口顶部，滚动一次触发重量才回正。三个胶囊共用这一处，所以修在这里。
        if (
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
              style: popoverPortalStyle(anchor),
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
        // 弹层接线与会话面板同一份实现（`25-connector-auth.js` 的 `authDialogProps()`）：
        // 两屏原先各写七个属性、约 40 行，且「读当前授权 + 判空」各散三处。这一屏的
        // 差异只是关掉弹层后重取 connector 域。
        h(
          ConnectorAuthDialog,
          connectorAuthKit.authDialogProps(connectorAuth, {
            afterClose: function () {
              return loadDomain('connector')
            },
          }),
        ),
        openConfirmDialog(confirmRequest, setConfirm),
        open === true
          ? h(
              DialogBoundary,
              null,
              h(PickerDialog, {
                open: true,
                initialTab: fullTab,
                sessionId: props.sessionId,
                onStateChange: function (payload) {
                  // 内嵌的 `SessionPanel` 回调给的是**裸 payload**（它自己那份 state 才带信封）。
                  // 这里必须重新装成信封再落 state，否则 `panel.phase` / `panel.data` 会读到
                  // 一个根本没有这两个键的对象——胶囊副标题与分类表一起静默退化成空。
                  setPanel({ phase: 'ready', data: payload, message: null })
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
