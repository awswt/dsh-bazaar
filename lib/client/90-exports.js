
    function apply(ctx) {
      installStyles()
      var slots = ctx !== null && ctx !== undefined ? ctx.slots : undefined
      if (slots === undefined || slots === null) return
      try {
        slots.inject(SLOT_NAME, function () {
          return slots.register(
            {
              name: SLOT_NAME,
              id: ENTRY_ID,
              order: ENTRY_ORDER,
              label: function () {
                return '集市'
              },
            },
            ComposerEntry,
          )
        })
      } catch (error) {
        if (typeof console !== 'undefined' && console.error) {
          console.error('[' + PACKAGE_ID + '] composer pill registration failed:', error)
        }
      }
      // 两步分开 try/catch：设置页正文失败不该拖死图标，反之亦然。
      try {
        slots.inject(SETTINGS_SLOT, function () {
          return slots.register(
            {
              name: SETTINGS_SLOT,
              id: SETTINGS_ENTRY_ID,
              order: SETTINGS_ENTRY_ORDER,
              label: function () {
                return '集市'
              },
            },
            SettingsScreen,
          )
        })
      } catch (error) {
        if (typeof console !== 'undefined' && console.error) {
          console.error('[' + PACKAGE_ID + '] settings section registration failed:', error)
        }
      }
      try {
        slots.inject(SETTINGS_ICON_SLOT, function () {
          return slots.register({ name: SETTINGS_ICON_SLOT, id: SETTINGS_ENTRY_ID }, SettingsIcon)
        })
      } catch (error) {
        if (typeof console !== 'undefined' && console.error) {
          console.error('[' + PACKAGE_ID + '] settings icon registration failed:', error)
        }
      }
    }

    exports.apply = apply
    exports.inject = inject
    exports.__internals = {
      ROUTES,
      CSS,
      PREFIX,
      SETTINGS_ENTRY_ID,
      SETTINGS_SLOT,
      SETTINGS_ICON_SLOT,
      SLOT_NAME,
      ENTRY_ID,
      PickerDialog,
      // 二次确认框的挂载点：三个屏（设置页 / 会话面板 / 胶囊）原先各抄一份十二行回调。
      // 里面藏着两条顺序：「先关框再执行 run」（反了会吞掉 run 里弹出的下一个框），
      // 以及「run 缺失或不是函数时只关框不抛」。`test/confirm-dialog.test.mjs` 直接驱动。
      openConfirmDialog,
      ConfirmDialog,
      ComposerEntry,
      MarketPopover,
      MarketRow,
      SessionPanel,
      SettingsScreen,
      VersionUpdateBlock,
      AccountBlock,
      CredentialBlock,
      CacheBlock,
      ConnectorBlock,
      RECENT_KINDS,
      RECENT_LIMIT,
      MARKET_POPOVER_LIMIT,
      recentOf,
      providerNameOf,
      // 「先查已启用、再退回全量」的候选列表策略：两屏此前各手拼一份且已漂移
      // （胶囊漏了退回档），收成这座工厂后只有一个地方决定退回落哪。
      providerNamer,
      conflictOwnerNameOf,
      fetchProviders,
      // 本会话启用哪几家库：切一个 id、从 state 里读、新会话要不要自动全选。
      // 这三件事原先两个屏各写一遍且已经漂移——切 id 的判据一份用 `on` 布尔、
      // 一份用 `indexOf`；读 id 一份按 `Array.isArray`、一份按 `phase === 'ready'`
      // （后者在 `applyActive` 回填后必然返回空，刚勾上的库当场消失）；
      // 自动激活一份内联 `postJson`、一份复用 `applyActive`，屏 A 还漏了换会话时的 ref 重置。
      // `test/provider-selection.test.mjs` 逐条驱动，含反向控制。
      toggleInList,
      activeProviderIds,
      // 按 key 改一份 map 型 state 的唯一写法。抽之前四份源码里逐字重复十三次
      // `var next = Object.assign({}, previous); next[key] = value; return next`——
      // 漏一次 `return` 就是 React 收到 `undefined`、整份 state 变空、下一帧炸。
      patchMapState,
      // 三域（专家/技能/连接器）那份 map 的空值，按 `RECENT_KINDS` 生成键集。
      // `domains` / `queryMap` / `categoryMap` 三份 state 的键集必须一致：少一个键，
      // `domains[kind]` 就是 `undefined` 而不是 `null`，各处 `=== null` 判据会漏。
      // test/map-state.test.mjs 逐条驱动，含反向控制。
      domainMap,
      autoActivatePlan,
      // 「切换本会话启用的库」的唯一实现：POST + 本地回填 + 提示 + tick。
      // 原先两屏各写一份，副作用不同（一屏清三域缓存、一屏不清；一屏有成功提示、一屏没有）。
      createActiveSwitcher,
      // 「把 Provider 集合读进 state」的唯一实现。抽之前两屏的 `loadProviders` 已经
      // 漂成三处不一致：胶囊成功分支不写 `message`（退化成 `undefined`）、失败分支
      // 把 `error` 整个丢掉（失败原因蒸发）、自动全选一份内联 `postJson` 一份复用
      // `applyActive`。test/provider-loader.test.mjs 逐条驱动，含反向控制。
      createProviderLoader,
      // 注入点归一：`typeof x === 'function' ? x : 空实现` 这条判据抽之前在两个
      // auth kit 里共写七遍，漏一处的后果是 `settings.refresh()` 直接 TypeError。
      // test/optional-injection.test.mjs 逐条驱动，含反向控制。
      optional,
      // 「把本会话的面板状态读进 state」的唯一实现。抽之前两屏装成两种形状：屏 A 带
      // `{phase, data, message}` 信封、屏 B 是裸 payload 且失败 `void error`——「读失败」
      // 与「还没取」都是 `null`，专家胶囊的副标题在失败时退化成空串。
      // test/panel-loader.test.mjs 逐条驱动，含反向控制。
      createPanelLoader,
      createSkillActionKit,
      // 专家选择的唯一实现：POST + 记最近使用 + 回执 + 刷新。原先两屏各写一份，
      // 回执文案与副作用都已漂（一屏清三域缓存、一屏加 tick）。
      createExpertActionKit,
      categoryOf: function (kind) {
        return CATEGORIES[kind]
      },
      filterRows,
      rowsOf,
      // 「本会话停用了哪些连接器」的唯一读法：把各分组挂的全量表取并集去重。
      // 抽之前三处各读 `groups[0].disabled`，且分组为空时什么都不写——旧表留在
      // `disabledConnectors` 里，切库后新库的行被上一家的停用 id 误标成「本会话停用」。
      // test/connector-disabled-ids.test.mjs 逐条驱动，含反向控制。
      disabledIdsOf,
      fetchDomain,
      // 域取数状态的唯一构造点。抽之前两个屏手写这种字面量六次，字段集互不一致：
      // `retryGroup` 的 loading 只写三字段，`hasMore` 变 undefined，下游
      // `current.hasMore !== true` 静默早退——「点一次单库重试，加载更多就没了」。
      // test/domain-state.test.mjs 逐字段断言缺省值与覆盖语义。
      domainState,
      // 「取下一页」的守卫与收尾：两屏原先各写一份，胶囊那份漏了「一家库都没启用」。
      createDomainPager,
      createDomainReloader,
      // 取数中与取数失败的收场：`domainCarry()` 保住分页字段，`domainLoading()` /
      // `domainFailed()` 各自只改该改的那部分。`test/domain-carry.test.mjs` 逐条盯着
      // 「失败时把已取好的分组一起抹掉」与「失败后永久停在 loading」两种旧收场。
      domainCarry,
      domainLoading,
      domainFailed,
      // 按 providerId 合并分组、按 slug||id 去重条目。单库重试与加载更多都走它，
      // 抽之前 retryGroup 里另写了一份「只替换分组、不去重」的版本。
      mergeDomainGroups,
      // 三个「这个域还能不能问远端」的判定。原先两个屏各写一份（共四处），
      // 屏 B 的输入框那份忘了判域，连接器域的输入也会排一次远端请求。
      // test/market-remote-search.test.mjs 逐条驱动，含反向控制。
      supportsRemoteSearch,
      reloadOnCategory,
      hasRemoteFilter,
      declares,
      declaredList,
      // 登录轮询的三段式判据（pending 不是失败）。用例直接对它做反向控制：
      // 先断言「11217 不被当失败」再断言「done+code 才是终态」。
      pendingLoginError,
      ConnectorAuthDialog,
      // 连接器一行「状态标签 + 动作按钮」的唯一判定：三屏（设置页 / 工作台 /
      // 胶囊）都从这里取，scope 是唯一按屏分流的输入。
      // test/connector-action-plan.test.mjs 直接驱动它，逐态断言标签与动作集合。
      connectorActionPlan,
      // 把 `connectorActionPlan()` 的 action 描述摆成 button 节点。抽之前这部分组装
      // 写在两个渲染器里且已经分叉：设置页只认三个 data、会话面板认五个；`aria-pressed`
      // 只有会话面板挂；`busyLabel` 只有会话面板用；`onClick` 包一层只在设置页有。
      // 现在缺 handler 不静默——`missing` 会把这些 data 报出来。
      // test/connector-action-buttons.test.mjs 逐条驱动，含反向控制。
      connectorActionButtons,
      // 连接器一行的状态标签：`Tag` 的 `title` / `busy` 两项此前只有设置页传。
      connectorStateTag,
      // 连接器授权五动作的共用实现：`test/connector-auth-kit.test.mjs` 直接驱动它，
      // 断言「判据只有一份」——工作台与胶囊各自注入的差异（scope / refresh /
      // onAuthorized / getCurrent）之外，行为必须逐字一致。
      createConnectorAuthKit,
      // 登录回执的三条判据（`27-inline-auth.js`）：抽之前四个函数里各写一遍、逐字相同，
      // 分别长在设置页与两个内联入口里。`readLoginPoll` 返回 `{state:'pending'}` 而不是
      // 布尔，是因为「等待」与「失败」必须能被调用方区分——压成 ok 布尔就必然有人把
      // pending 当失败，轮询提前停掉、界面停在未认证。
      // `test/login-judgement.test.mjs` 逐条驱动，含反向控制。
      readLoginPoll,
      readLoginStart,
      readLoginDirect,
      // 市场内联认证四动作的共用实现：`test/inline-auth-kit.test.mjs` 直接驱动它，
      // 断言「分流判据只有一份」——有 `login` 动作的库同步返回、没有的走 loginId
      // 轮询，这条判据漏一处就会在两个入口给出不同结论。
      createInlineAuthKit,
      // 工作台里三块无状态渲染（一行条目 / 内联认证框 / 技能分区）：从 `SessionPanel`
      // 这个一千多行的单函数里切出来的，切它的理由是**可测性**——`test/panel-renderers.test.mjs`
      // 用 `test/ui-harness.mjs` 的假 React 直接把它们渲染出来，验「连接器行必须带传输方式
      // 与工具数」「技能行必须带冲突详情」「市场未认证时退到内联认证框而不是空白」。
      // 它没有 hook、没有状态，加一个 hook 就不再是纯渲染，别往里加。
      createPanelRenderers,
      // 上浮面板三块纯渲染（七态收场 / 来源开关组 / 当前专家条）：从 `MarketPopover`
      // 这个 570+ 行的单函数里切出来，理由同上。`test/picker-renderers.test.mjs` 直接
      // 驱动工厂本体，验「读不到集合排在全部禁用之前」「auth-required 退到内联认证框」
      // 「空集给搜索全库入口」等七态判据。同样不许加 hook。
      createPickerRenderers,
      // 定时器作用域：`test/client-timer-scope.test.mjs` 用它做跨屏误停的反向控制——
      // 先断言「A 作用域 stopAll 停不掉 B 的键」再断言「同一作用域内确实停掉」。
      openTimerScope,
      // 上浮面板的锚点测量 + Esc + 点击外部收起：从 `ComposerEntry` 里抽出来的 75 行
      // 纯 DOM 逻辑。`test/popover-anchor.test.mjs` 用假 window/document 驱动它，
      // 断言「Escape 关一次、点面板内部不关、点外面才关」。
      usePopoverAnchor,
      // 上浮面板的落点样式：锚点未就绪时只能 `visibility:hidden`（且不占位），
      // 锚点就绪才给 left/bottom。`test/popover-anchor.test.mjs` 直接断言这两档，
      // 并钉住「首帧不许退回内联渲染」——内联会把胶囊行撑大，量出来的锚点随之
      // 偏移（首次点击弹窗跑到窗口顶部的根因）。
      popoverPortalStyle,
      // 顶栏提示条的生命周期（显示 → 3.5 秒后消失 → 卸载清定时器）。抽之前三屏
      // 各抄一份且互不相同：设置页那份没有定时器，提示条会永久留在屏幕上。
      // `test/notice-scope.test.mjs` 直接驱动它，断言自动消失、重复 show 不叠加、
      // clear 之后不再触发 setNotice(null)。
      openNoticeScope,
      // 搜索框输入防抖。抽之前两屏各写一份「清旧 timer → 起新 timer」，而最容易
      // 改坏的是「回车前有没有取消待发的 timer」——少清一次就会按旧词、新词各查一遍。
      // `test/notice-scope.test.mjs` 用假时钟断言「连打三个字只发一次」「cancel 后不发」。
      openDebounce,
      // 上浮胶囊的「市场浏览线」：三域缓存 + 取数 + 翻页 + 搜索防抖 + 首载守卫，
      // 从 `ComposerEntry` 里切出来的第二条 hook 线。判据逐字搬（空库早退写 ready、
      // 换分类保住分组、停用表无条件回写、append 失败走提示条）。停用表回写经
      // `onDisabledIds` 注入，hook 不认识连接器线。
      // `test/composer-market.test.mjs` 直接驱动，含反向控制。
      useComposerMarket,
      // 两屏共用的「动作装配线」：四个 kit 的 useMemo 装配 + 两个授权 state +
      // 镜像 ref + toggleConnector。装配原先两屏各一份且 connectorAuthKit 的
      // deps 已经分叉（胶囊七项、工作台六项），收进 hook 后差异只剩注入闭包。
      // `test/market-actions-hook.test.mjs` 直接驱动，含反向控制。
      useMarketActions,
      // 工作台的「单域取数线」：单份 domain state（属于当前页签）+ 远端搜索 +
      // 加载更多 + 单库重试 + 授权后只刷连接器域。原先长在 `SessionPanel` 体内，
      // 收进 hook 后这些中间态（loading 保分组、失败退 ready、单库只重发一家）
      // 可以直接驱动验证，不必在两屏 e2e 里摆整套假后端。
      // `test/session-panel-domain.test.mjs` 直接驱动，含反向控制。
      useSessionPanelDomain,
      // 设置页的「面板取数线」：panes state + 三块一起取的 loadPane + 单块重取
      // 的 reloadAccounts/reloadConnectors。原先长在 SettingsScreen 体内
      // （状态块失败整页进错误态、单块重取共用 paneEntries 相位判定）。
      // 	est/settings-panes.test.mjs 直接驱动，含反向控制。
      useSettingsPanes,
      // 设置页的「动作线」：ui/confirm/tokenTarget 三份 state + 七段动作 + 启用开关
      // + pending 续轮询。原先七段 useCallback 长在 SettingsScreen 体内，判据逐字
      // 搬进 hook，差异只剩注入项（scope / reloadAccounts / loadPane /
      // reloadConnectors / loadProviders / readListItems）。
      // `test/settings-login.test.mjs` 直接驱动，含反向控制。
      useSettingsLogin,
      // 两屏共用的「骨架 state 段」：四组样板 state + 二次确认框 + 自动激活 ref +
      // 提示条作用域（noticeScope 必须 useMemo 引用稳定——它是 useMarketActions 的
      // 注入项）。屏 A 的翻页 loadingMore 与搜索防抖经 loadingMore 开关带上，
      // 胶囊的这两样来自 useComposerMarket。
      // `test/screen-core-hook.test.mjs` 直接驱动，含反向控制。
      useScreenCore,
      // 两屏共用的「读 Provider 集合」装配：autoActivatedRef 与它的换会话重置
      // effect 都归 hook（两屏各写一份重置时只有胶囊那边重置过，会话面板漏了）。
      // `test/provider-loader-hook.test.mjs` 直接驱动，含反向控制。
      useProviderLoaders,
      // 两屏共用的「切换本会话启用的库」装配：差异只剩注入项——屏 B 注入
      // `resetDomains`（三域缓存换库必须清），屏 A 不传（靠 `activeKey` 重取）。
      // `test/active-switcher-hook.test.mjs` 直接驱动，含反向控制。
      useActiveSwitcher,
      // 两屏共用的「读面板状态」装配：屏 A 注入 `onStateChange`（payload 往上传），
      // 屏 B 不传（内嵌面板自己带回调，再调一次就是同一份 payload 调两遍）。
      // `test/panel-loader-hook.test.mjs` 直接驱动，含反向控制。
      usePanelLoader,
    }
    return module.exports
  },
})
