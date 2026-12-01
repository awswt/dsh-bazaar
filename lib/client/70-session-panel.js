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

    /**
     * 三个域页签的定义。数组顺序就是键盘左右方向键的走法，也是 Home / End 的两端，
     * 所以它不能只当渲染用的列表——放进 `SessionPanel` 体内会让键盘漫游与页签渲染
     * 各读一份（曾经就是这样），改顺序要记得改两处。
     */
    var PANEL_TABS = [
      { id: 'expert', label: '专家' },
      { id: 'skill', label: '技能' },
      { id: 'connector', label: '连接器' },
    ]

    /**
     * 「一行条目 / 内联认证框 / 技能分区」三块纯渲染，从 `SessionPanel` 里切出来。
     *
     * 切它的理由不是缩短行长，是**可测性**：`SessionPanel` 是单函数一千多行，任何一条
     * 交互都验不了，`test/hook-order.test.mjs` 只能保住「hook 不许写在条件 return 之后」
     * 这条底线。这三块没有自己的 hook、没有自己的状态，输入是「页签 + 行数据 + 已装配
     * 好的回调」，输出是 `h(...)`，可以直接从 `test/` 驱动。
     *
     * 为什么收成一个 deps 对象而不是一长串位置参数：三个渲染器互相引用（技能分区要调
     * 行渲染，行渲染的分区失败要退到内联认证），位置参数会让「少传一个」变成运行时的
     * `undefined is not a function`，而 deps 在入口处显式解构，缺项一眼可见。
     *
     * **不许在这里加 hook**：它是普通函数，加了就不再是纯渲染。
     */
    function createPanelRenderers(deps) {
      var tab = deps.tab
      var busy = deps.busy
      var currentExpert = deps.currentExpert
      var disabledConnectors = deps.disabledConnectors
      // 已启用列表由调用方算一次传进来（`enabled !== false` 只判一处），这里只消费。
      var enabledProviders = deps.enabledProviders
      var allProviders = deps.allProviders
      var inlineAuth = deps.inlineAuth
      var inlineAuthRef = deps.inlineAuthRef
      var actions = deps.actions

      /** providerId → 显示名。先查已启用列表，再退回全量列表（判据在 20-utils）。 */
      function displayNameOf(providerId) {
        return providerNameOf(enabledProviders.concat(allProviders), providerId)
      }

      function conflictOwnerOf(row) {
        return conflictOwnerNameOf(row, displayNameOf)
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
              void actions.pickExpert(row)
            },
            onClearExpert: function () {
              void actions.clearExpert()
            },
            onInstall: function (force) {
              void actions.installSkill(row, force)
            },
            onUninstall: function () {
              actions.requestUninstallSkill(row)
            },
            onToggleConnector: function () {
              void actions.toggleConnector(row)
            },
            onAuthorize: function () {
              // needs-config 的连接器没有授权页可开：先连一次拿「要填什么」，其余走授权流。
              if (row.stateKey === 'needs-config') {
                void actions.openConnectorNeedsToken(row)
                return
              }
              void actions.authorizeConnector(row)
            },
            onConnect: function () {
              // connectable 走的是「把端点挂进宿主 MCP」，不是豆包 OAuth：
              // 后者的令牌落在 api.doubao-dev.com，永远不回本机。
              void actions.openConnectorNeedsToken(row)
            },
            onDisconnect: function () {
              actions.requestDisconnectConnector(row)
            },
          }),
        )
      }

      /** 该 provider 报「要再认证一次」时，把市场那套内联认证框摆进去。 */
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
            void actions.startInlineAuth(pid)
          },
          onPoll: function () {
            var cur = inlineAuthRef.current[pid]
            if (cur !== undefined && cur !== null && textOf(cur.loginId) !== '') {
              void actions.pollInlineAuth(pid, cur.loginId)
            }
          },
          onCancel: function () {
            void actions.cancelInlineAuth(pid)
          },
          onRetry: function () {
            void actions.retryGroup(pid)
          },
        })
      }

      /** 技能分区只渲染该 provider 自己的技能市场。 */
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

      /**
       * 顶部来源开关组：每家用一颗 `role="switch"` 的胶囊。
       *
       * 「按 id 翻一位」只有 `toggleInList` 一处判定，「换活跃集」只有注入的
       * `actions.applyActive` 一处——两个判定都不许在渲染里再写一遍，否则
       * 开关的视觉状态（`data-on` / `aria-checked`）和真正发出去的请求会分叉。
       */
      function renderProviderSwitches(items, activeIdsNow) {
        return items.map(function (item) {
          var on = activeIdsNow.indexOf(item.id) !== -1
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
                void actions.applyActive(toggleInList(activeIdsNow, item.id))
              },
            },
            h('span', { className: 'bz-switch-track', 'aria-hidden': 'true' }),
            h('span', null, item.displayName),
          )
        })
      }

      /**
       * 一家库的一张卡：卡头（名字 + id + 启用态标签）+ 卡身（该库自己的分区）。
       *
       * 卡身的分支顺序是有语义的，别重排：
       *   1. 这一家的域读失败 → 认证类退到认证框，其余给「只有本分区报错」+ 重试；
       *   2. 域未声明 → 「未声明该能力域」，不是「读取失败」也不是「没有条目」；
       *   3. 技能页签 → 走 `renderSkillSections`（它自己还要分市场的四态）；
       *   4. 有分区但筛完没行 → 「本库无匹配条目」，说明筛选只在本分区生效；
       *   5. 有行 → 先摆分组告警（`group.warning`，例如「部分结果来自缓存」）再摆行；
       *   6. 还没有分区 → 未启用说清楚「未启用不等于没有内容」，启用中就是加载态。
       *
       * 第 6 条的两种收场差一个词，但一个是「你去勾开关」、一个是「等着」，
       * 合成一句「暂无数据」就把用户的下一步动作删掉了。
       */
      function renderProviderCard(provider, domainNow, rowsNow, activeIdsNow) {
        var group = null
        for (var index = 0; index < domainNow.groups.length; index += 1) {
          if (domainNow.groups[index].providerId === provider.id) group = domainNow.groups[index]
        }
        var groupRows = rowsNow.filter(function (row) {
          return row.providerId === provider.id
        })
        var groupActive = activeIdsNow.indexOf(provider.id) !== -1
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
                          void actions.retryGroup(provider.id)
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
                  ? renderSkillSections(provider, group, groupRows, activeIdsNow)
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
                          return renderWorkbenchItem(row, provider, activeIdsNow)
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
            'data-muted': activeIdsNow.indexOf(provider.id) === -1 ? 'true' : 'false',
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
            activeIdsNow.indexOf(provider.id) === -1
              ? h(Tag, { kind: 'disabled' }, '本会话未启用')
              : h(Tag, { kind: 'ok' }, '已启用'),
          ),
          h('div', { className: 'bz-lib-card__body' }, body),
        )
      }

      /** 全部启用库的卡，一次铺开。 */
      function renderProviderCards(items, domainNow, rowsNow, activeIdsNow) {
        return items.map(function (provider) {
          return renderProviderCard(provider, domainNow, rowsNow, activeIdsNow)
        })
      }

      /**
       * 三域页签 + 键盘漫游。
       *
       * 页签组是「一个 Tab 停靠点 + 方向键切换」，与 roving tabIndex 配套。
       * Home/End 走到两端，是 WAI-ARIA tabs 模式的最小集合。左右循环由
       * `PANEL_TABS.length` 取模，所以页签增删不需要改键盘分支。
       */
      function renderTabs(tabNow) {
        return h(
          'div',
          {
            className: 'bz-domain-tabs',
            role: 'tablist',
            'aria-label': '工作台视图',
            onKeyDown: function (event) {
              var current = PANEL_TABS.map(function (entry) {
                return entry.id
              }).indexOf(tabNow)
              if (current < 0) return
              var next = null
              if (event.key === 'ArrowRight') next = (current + 1) % PANEL_TABS.length
              else if (event.key === 'ArrowLeft')
                next = (current - 1 + PANEL_TABS.length) % PANEL_TABS.length
              else if (event.key === 'Home') next = 0
              else if (event.key === 'End') next = PANEL_TABS.length - 1
              if (next === null) return
              event.preventDefault()
              actions.setTab(PANEL_TABS[next].id)
            },
          },
          PANEL_TABS.map(function (item) {
            return h(
              'button',
              {
                key: item.id,
                type: 'button',
                role: 'tab',
                className: 'bz-domain-tab',
                id: 'bz-tab-' + item.id,
                'data-on': tabNow === item.id ? 'true' : 'false',
                'aria-selected': tabNow === item.id ? 'true' : 'false',
                'aria-controls': 'bz-tabpanel-' + item.id,
                // roving tabIndex：三个页签只留一个可 Tab 停靠点，页签之间用左右
                // 方向键走（键盘处理在 tablist 上）。全部 tabIndex=0 会让用户按三次
                // Tab 才越过一个三元页签组。
                tabIndex: tabNow === item.id ? 0 : -1,
                'data-domain-tab': item.id,
                onClick: function () {
                  actions.setTab(item.id)
                },
              },
              kindIcon(item.id, 13),
              h('span', null, item.label),
            )
          }),
        )
      }

      /**
       * Provider 集合还没读到 / 读失败 / 一家都没启用。
       *
       * 三种都是「工作台还没准备好」，但只有第三种需要用户去设置页——把它和前两种
       * 混成一个错误页，用户就分不清「等一下」和「去改设置」。
       */
      function renderProviderGate(providersNow, enabledNow, noticeNow) {
        if (providersNow.phase === 'loading') {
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
        if (providersNow.phase === 'error') {
          return h(
            'div',
            null,
            h(
              StateBlock,
              { kind: 'error', title: 'Provider 集合读取失败' },
              h('p', { className: 'bz-note' }, providersNow.message),
              h(
                'button',
                {
                  type: 'button',
                  className: 'bz-btn bz-btn--primary bz-btn--sm',
                  onClick: function () {
                    void actions.loadProviders()
                  },
                },
                '重试',
              ),
            ),
          )
        }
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
                  if (actions.canGotoSettings === true) {
                    actions.gotoSettings()
                    return
                  }
                  actions.showNotice(
                    '请在「设置 → 集市」里启用至少一个 Provider，再回到本会话选择来源。',
                  )
                },
              },
              actions.canGotoSettings === true ? '前往设置页' : '怎么启用？',
            ),
          ),
          h(Notice, { notice: noticeNow }),
        )
      }

      /**
       * 面板状态读取失败的横幅。
       *
       * 这一层原先读了 `panel.phase` 与 `panel.message` 却没有任何渲染分支：失败时
       * 专家区退回「没有专家」、分类表退回内置表，与「真的一个专家都没选」长得一模
       * 一样，也没有重试入口。分类表退回内置表尤其误导——用户会以为这家库只有那几
       * 个内置分类。
       */
      function renderPanelErrorBanner(panelNow) {
        if (panelNow.phase !== 'error') return null
        return h(
          'div',
          { className: 'bz-inline-alert', role: 'alert', 'data-panel-error': 'true' },
          h(
            'span',
            null,
            textOf(panelNow.message) === ''
              ? '会话面板读取失败。'
              : '会话面板读取失败：' + panelNow.message,
          ),
          h('span', { className: 'bz-note' }, '　分类已退回内置表，专家选择暂不可知。'),
          h(
            'button',
            {
              type: 'button',
              className: 'bz-btn bz-btn--sm',
              'data-panel-retry': 'true',
              onClick: function () {
                void actions.loadPanel()
              },
            },
            '重试',
          ),
        )
      }

      /**
       * 工作台正文：本会话还没选来源 / 域读取失败 / 正常三列。
       *
       * 「没选来源」必须和「域读取失败」分开：前者是用户还没点开关（下一步是勾开关），
       * 后者是请求挂了（下一步是重试）。两者都退到空列表的话，读屏用户听到的都是
       * 「列表」，模型侧看到的都是 0 条。
       *
       * `loadedCount` 与 `rows` 是两回事：`rows` 是筛过的可见行，`loadedCount` 是这一
       * 域已取的条数，胶囊上印的是后者。
       */
      function renderPanelBody(body) {
        if (body.activeIdsNow.length === 0) {
          var first = body.enabledNow[0]
          return h(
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
                'data-enable-first': first.id,
                onClick: function () {
                  void actions.applyActive([first.id])
                },
              },
              '启用 ' + first.displayName,
            ),
          )
        }
        if (body.domainNow.phase === 'error') {
          return h(
            StateBlock,
            { kind: 'error', title: kindLabel(body.tabNow) + ' 读取失败' },
            h('p', { className: 'bz-note' }, body.domainNow.message),
            h(
              'button',
              {
                type: 'button',
                className: 'bz-btn bz-btn--sm',
                onClick: function () {
                  actions.bumpTick()
                },
              },
              '重试',
            ),
          )
        }
        return h(
          'div',
          null,
          h(
            'div',
            { className: 'bz-lib-grid' },
            body.cards.length === 0
              ? h(
                  StateBlock,
                  { kind: 'loading', title: '正在读取…' },
                  h(Skeleton, { widths: ['w80', 'w60'] }),
                )
              : body.cards,
          ),
          renderLoadMore(body),
        )
      }

      /**
       * 「加载更多」胶囊。
       *
       * 只在 `hasMore === true` 时出现；计数里的 `total` 为 0 时只报已加载数——把
       * `0` 印成「已加载 20 / 0 项」比不印更难懂。按钮在加载中禁用但仍保留文案位置，
       * 不用「禁用 + 换个字」两套态。
       *
       * `loadedCount` 是**未过滤**的已加载条数（`rowsOf(tab, domain).length`），不是
       * 屏幕上可见的行数：搜索框里打了词之后可见行会变少，但这并不代表「只加载了
       * 3 条」，用它去算会让人以为翻页丢了数据。
       */
      function renderLoadMore(body) {
        if (body.domainNow.hasMore !== true) return null
        var total = Number(body.domainNow.total)
        return h(
          'div',
          { className: 'bz-popover__more' },
          h(
            'span',
            { className: 'bz-note' },
            // 一行写完：分片本身免检，但产物 `lib/client.js` 过 prettier（强制面内），
            // 折成多行会让每次 `npm run build:client` 后格式检查都红。
            '已加载 ' + String(body.loadedCount) + (total > 0 ? ' / ' + String(total) : '') + ' 项',
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'bz-btn bz-btn--sm',
              'data-load-more': body.tabNow,
              disabled: body.loadingMore === true,
              onClick: function () {
                void actions.loadMore(body.tabNow)
              },
            },
            body.loadingMore === true ? '加载中…' : '加载更多',
          ),
        )
      }

      return {
        renderWorkbenchItem: renderWorkbenchItem,
        renderInlineAuthFor: renderInlineAuthFor,
        renderSkillSections: renderSkillSections,
        renderProviderCard: renderProviderCard,
        renderProviderSwitches: renderProviderSwitches,
        renderProviderCards: renderProviderCards,
        renderTabs: renderTabs,
        renderProviderGate: renderProviderGate,
        renderPanelErrorBanner: renderPanelErrorBanner,
        renderPanelBody: renderPanelBody,
        renderLoadMore: renderLoadMore,
      }
    }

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
      var domainPair = React.useState(domainState('loading'))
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
      // pager 是 `useMemo` 出来的（依赖里不能放 `loadingMore`，否则每次取数都重建，
      // 守卫读到的就是旧值），所以「正在加载」必须经 ref 读最新值：直接闭包捕获
      // `loadingMore` 会把它永久冻结在创建那一刻的 `false`，连点两次「加载更多」
      // 就发两个同页请求，分组合并后列表里出现重复行。
      var loadingMoreRef = React.useRef(false)
      loadingMoreRef.current = loadingMore
      var inlineAuthPair = React.useState({})
      var inlineAuth = inlineAuthPair[0]
      var setInlineAuth = inlineAuthPair[1]
      var connectorAuthPair = React.useState(null)
      var connectorAuth = connectorAuthPair[0]
      var setConnectorAuth = connectorAuthPair[1]
      var searchDebounce = React.useMemo(function () {
        return openDebounce(350)
      }, [])
      var autoActivatedRef = React.useRef(false)
      var domainRef = React.useRef(domain)
      domainRef.current = domain
      var inlineAuthRef = React.useRef(inlineAuth)
      inlineAuthRef.current = inlineAuth
      var connectorAuthRef = React.useRef(connectorAuth)
      connectorAuthRef.current = connectorAuth
      var confirmPair = React.useState(null)
      var confirmRequest = confirmPair[0]
      var setConfirm = confirmPair[1]

      var noticeScope = React.useMemo(function () {
        return openNoticeScope(setNotice)
      }, [])
      var showNotice = noticeScope.show

      // 换会话要把「已自动激活过」这个标记清掉，否则第二个新会话不会再自动启用任何库。
      // 胶囊一直有这条 effect，会话面板此前漏了——同一个 ref、同一件语义，只有一边重置。
      React.useEffect(
        function () {
          autoActivatedRef.current = false
        },
        [props.sessionId],
      )

      var activeKey = activeProviderIds(providers).join(',') + '#' + String(tick)

      // 「读面板状态」在 `20-utils.js` 的 `createPanelLoader()` 里，两个屏共用。
      // 这一屏原先那份自己拼信封、自己调 `props.onStateChange`；胶囊那份装的是裸 payload
      // 且失败 `void error`，于是「读失败」和「还没有数据」在界面上分不开。
      var panelLoader = React.useMemo(
        function () {
          return createPanelLoader({
            getSessionId: function () {
              return props.sessionId
            },
            setPanel: setPanel,
            onStateChange: props.onStateChange,
          })
        },
        [props.onStateChange, props.sessionId],
      )
      var loadPanel = panelLoader.load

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
            showNotice('搜索失败：' + messageOf(error), 'error')
          }
        },
        [props.sessionId, providers.activeProviders, tab],
      )

      // 「取下一页」的守卫与收尾在 `60-market-data.js` 的 `createDomainPager()`：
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
              return loadingMoreRef.current === true
            },
            setLoading: setLoadingMore,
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
              showNotice('加载更多失败：' + messageOf(error), 'error')
            },
          })
        },
        // `domainPager` 的每个注入都靠 ref 或 setter 读最新值，所以这里只需要
        // 「换会话/换页签/换提示器」三件事触发重建——把 `providers` 或 `domain`
        // 放进依赖会让每次取数都重建一个 pager，守卫里的 `loadingMore` 就成了旧值。
        [props.sessionId, showNotice, tab],
      )
      var loadMore = domainPager.loadMore

      var inlineAuthKit = React.useMemo(
        function () {
          return createInlineAuthKit({
            scope: panelScope,
            setInlineAuth: setInlineAuth,
            providers: providers,
            showNotice: showNotice,
            sessionId: props.sessionId,
            refresh: function () {
              setTick(function (previous) {
                return previous + 1
              })
            },
            getCurrent: function () {
              return inlineAuthRef.current
            },
          })
        },
        [props.sessionId, providers, showNotice],
      )
      var pollInlineAuth = inlineAuthKit.pollInlineAuth
      var startInlineAuth = inlineAuthKit.startInlineAuth
      var cancelInlineAuth = inlineAuthKit.cancelInlineAuth

      React.useEffect(
        function () {
          return function () {
            panelScope.stopAll()
            searchDebounce.cancel()
            noticeScope.clear()
          }
        },
        [noticeScope, searchDebounce],
      )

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
          var ids = activeProviderIds(providers)
          if (ids.length === 0) {
            setDomain(domainState('ready'))
            return undefined
          }
          var cancelled = false
          setDomain(domainState('loading'))
          fetchDomain(tab, props.sessionId, ids).then(
            function (result) {
              if (cancelled === true) return
              setDomain(result)
              // 无条件写回：空数组也是答案（「当前没有停用项」）。只在「读到数组时」
              // 写回会让旧表在切库后继续生效，把新库的行误标成「本会话停用」。
              if (tab === 'connector') setDisabledConnectors(disabledIdsOf(result))
            },
            function (error) {
              if (cancelled === true) return
              setDomain(function (previous) {
                return domainFailed(previous, messageOf(error))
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
            showNotice('重试失败：' + messageOf(error), 'error')
          }
        },
        [props.sessionId, showNotice, tab],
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
       * 停用表与页签无关（`toggleConnector()` 的入参就是这张表），无条件写回。
       */
      var refreshConnectorDomain = React.useCallback(
        async function () {
          var ids = activeProviderIds(providers)
          if (ids.length === 0) return
          var onConnectorTab = tab === 'connector'
          try {
            var result = await fetchDomain('connector', props.sessionId, ids)
            setDisabledConnectors(disabledIdsOf(result))
            if (onConnectorTab === true) setDomain(result)
          } catch (error) {
            showNotice('连接器状态刷新失败：' + messageOf(error), 'error')
            if (onConnectorTab !== true) return
            setDomain(function (previous) {
              return domainFailed(previous, messageOf(error))
            })
          }
        },
        [props.sessionId, providers.activeProviders, showNotice, tab],
      )

      // 「切换本会话启用的库」在 `20-utils.js` 的 `createActiveSwitcher()` 里，两个屏共用。
      // 这一屏没有域缓存要清（换库靠 `activeKey` 变化触发重取），所以不传 `resetDomains`。
      var activeSwitcher = React.useMemo(
        function () {
          return createActiveSwitcher({
            getSessionId: function () {
              return props.sessionId
            },
            setProviders: setProviders,
            setTick: setTick,
            showNotice: showNotice,
          })
        },
        [props.sessionId, showNotice],
      )
      var applyActive = activeSwitcher.apply

      // 「读 Provider 集合」在 `20-utils.js` 的 `createProviderLoader()` 里，两个屏共用。
      // 这一屏原先内联 `postJson` 做自动全选、失败 `void err` 静默吞；现在复用 `applyActive`，
      // 与胶囊同一条路径（本地回填 + 推进 tick，`silent` 不弹提示）。
      var providerLoader = React.useMemo(
        function () {
          return createProviderLoader({
            getSessionId: function () {
              return props.sessionId
            },
            setProviders: setProviders,
            readAutoActivated: function () {
              return autoActivatedRef.current
            },
            markAutoActivated: function () {
              autoActivatedRef.current = true
            },
            autoActivate: function (ids) {
              return applyActive(ids, { silent: true })
            },
          })
        },
        [applyActive, props.sessionId],
      )
      var loadProviders = providerLoader.load

      // 专家选择与胶囊同一份实现（`28-expert-actions.js`）：这一屏只多「选完让整块
      // 重取」这一处差异，胶囊那边是清域缓存。
      var expertActions = React.useMemo(
        function () {
          return createExpertActionKit({
            sessionId: props.sessionId,
            setBusy: setBusy,
            showNotice: showNotice,
            refresh: async function () {
              await loadPanel()
              setTick(function (previous) {
                return previous + 1
              })
            },
          })
        },
        [loadPanel, props.sessionId, showNotice],
      )
      var pickExpert = expertActions.pickExpert
      var clearExpert = expertActions.clearExpert

      // 技能的安装 / 卸载与胶囊共用一份实现（`26-skill-actions.js`）：谁被删、
      // 算不算重装、失败也要刷新、卸载前先过确认框，判据只写一次；这里只注入
      // 「成功后怎么刷新」和「确认框挂在哪」。
      var skillActions = React.useMemo(
        function () {
          return createSkillActionKit({
            sessionId: props.sessionId,
            setBusy: setBusy,
            showNotice: showNotice,
            setConfirm: setConfirm,
            refresh: function () {
              setTick(function (previous) {
                return previous + 1
              })
            },
          })
        },
        [props.sessionId, showNotice],
      )
      var installSkill = skillActions.installSkill
      var requestUninstallSkill = skillActions.requestUninstallSkill

      // 五个授权动作与胶囊共用一份实现（`25-connector-auth.js`）：判据只写一次，
      // 这里只注入差异——定时器作用域、成功后怎么刷新、当前授权从哪读。
      var connectorAuthKit = React.useMemo(
        function () {
          return createConnectorAuthKit({
            scope: panelScope,
            sessionId: props.sessionId,
            setBusy: setBusy,
            setConnectorAuth: setConnectorAuth,
            showNotice: showNotice,
            setDisabledConnectors: setDisabledConnectors,
            setConfirm: setConfirm,
            refresh: function () {
              setTick(function (previous) {
                return previous + 1
              })
            },
            getCurrent: function () {
              return connectorAuthRef.current
            },
          })
        },
        [props.sessionId, setBusy, setConfirm, setConnectorAuth, setDisabledConnectors, showNotice],
      )

      // 断开不可逆（卸挂载 + 删令牌），确认框与执行都在 `25-connector-auth.js`。
      var requestDisconnectConnector = connectorAuthKit.requestDisconnectConnector

      var authorizeConnector = connectorAuthKit.authorizeConnector
      var pollConnectorAuth = connectorAuthKit.pollConnectorAuth
      var cancelConnectorAuth = connectorAuthKit.cancelConnectorAuth
      var openConnectorNeedsToken = connectorAuthKit.openConnectorNeedsToken
      var submitConnectorToken = connectorAuthKit.submitConnectorToken
      var toggleConnector = React.useCallback(
        function (row) {
          return connectorAuthKit.toggleConnector(row, disabledConnectors)
        },
        [connectorAuthKit, disabledConnectors],
      )

      var activeIds = activeProviderIds(providers)
      var enabledProviders = providers.items.filter(function (item) {
        return item.enabled !== false
      })
      var currentExpert = panel.phase === 'error' || panel.data === null ? null : panel.data.expert
      var rows = filterRows(tab, rowsOf(tab, domain), query, category, disabledConnectors)

      // 三段渲染从 `SessionPanel` 切到 `createPanelRenderers()`（见文件顶部）：
      // 它们没有自己的 hook 与状态，输入是页签 + 行数据 + 已装配的回调，输出是 h(...)。
      var renderers = createPanelRenderers({
        tab: tab,
        busy: busy,
        currentExpert: currentExpert,
        disabledConnectors: disabledConnectors,
        enabledProviders: enabledProviders,
        allProviders: providers.items,
        inlineAuth: inlineAuth,
        inlineAuthRef: inlineAuthRef,
        actions: {
          pickExpert: pickExpert,
          clearExpert: clearExpert,
          installSkill: installSkill,
          requestUninstallSkill: requestUninstallSkill,
          toggleConnector: toggleConnector,
          authorizeConnector: authorizeConnector,
          openConnectorNeedsToken: openConnectorNeedsToken,
          requestDisconnectConnector: requestDisconnectConnector,
          startInlineAuth: startInlineAuth,
          pollInlineAuth: pollInlineAuth,
          cancelInlineAuth: cancelInlineAuth,
          retryGroup: retryGroup,
          applyActive: applyActive,
          // 下面六个是第三刀（页签 / 前置态 / 正文 / 加载更多）带进来的：
          // 全是「工厂出形状、面板给动作」，工厂自己不持状态。
          setTab: setTab,
          loadProviders: loadProviders,
          loadPanel: loadPanel,
          loadMore: loadMore,
          showNotice: showNotice,
          // 能不能跳设置页要**先算成布尔**再传：渲染期调一次 `onGotoSettings()`
          // 就是在渲染里执行副作用，跳转回调真去切路由时会把这次渲染打断。
          canGotoSettings: typeof props.onGotoSettings === 'function',
          gotoSettings: function () {
            if (typeof props.onGotoSettings === 'function') props.onGotoSettings()
          },
          bumpTick: function () {
            setTick(function (previous) {
              return previous + 1
            })
          },
        },
      })
      var renderProviderSwitches = renderers.renderProviderSwitches
      var renderProviderCards = renderers.renderProviderCards
      var switches = renderProviderSwitches(enabledProviders, activeIds)
      var cards = renderProviderCards(enabledProviders, domain, rows, activeIds)

      // 「集合还没读到 / 读取失败 / 一家都没启用」三种前置态的渲染在工厂里
      // （`renderProviderGate`）——它们与工作台正文互斥，留在体内就是三段落早返回，
      // 每加一种前置态就要再插一段。
      if (
        providers.phase === 'loading' ||
        providers.phase === 'error' ||
        enabledProviders.length === 0
      ) {
        return renderers.renderProviderGate(providers, enabledProviders, notice)
      }
      var panelErrorBanner = renderers.renderPanelErrorBanner(panel)

      return h(
        'div',
        { className: 'bz-session-root' },
        panelErrorBanner,
        h(
          'div',
          { className: 'bz-modal__nav' },
          renderers.renderTabs(tab),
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
                if (supportsRemoteSearch(tab, domainRef.current) === true) {
                  searchDebounce.schedule(function () {
                    void runRemoteSearch(nextVal, category)
                  })
                }
              },
              onKeyDown: function (event) {
                if (event.key === 'Enter' && (tab === 'expert' || tab === 'skill')) {
                  searchDebounce.cancel()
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
                    if (reloadOnCategory(tab, item.id, domainRef.current) === true) {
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
          {
            className: 'bz-modal__body',
            role: 'tabpanel',
            id: 'bz-tabpanel-' + tab,
            'aria-labelledby': 'bz-tab-' + tab,
            // 面板要可聚焦：页签切换后读屏焦点需要落进新面板，否则仍停在被点掉的
            // 页签上，用户听到的是「已选中」却读不到内容。
            tabIndex: -1,
          },
          renderers.renderPanelBody({
            tabNow: tab,
            domainNow: domain,
            rowsNow: rows,
            cards: cards,
            activeIdsNow: activeIds,
            enabledNow: enabledProviders,
            loadingMore: loadingMore,
            loadedCount: rowsOf(tab, domain).length,
          }),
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
        openConfirmDialog(confirmRequest, setConfirm),
      )
    }
