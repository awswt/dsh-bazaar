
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
      recentOf,
      providerNameOf,
      conflictOwnerNameOf,
      fetchProviders,
      createSkillActionKit,
      categoryOf: function (kind) {
        return CATEGORIES[kind]
      },
      filterRows,
      rowsOf,
      fetchDomain,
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
      // 连接器授权五动作的共用实现：`test/connector-auth-kit.test.mjs` 直接驱动它，
      // 断言「判据只有一份」——工作台与胶囊各自注入的差异（scope / refresh /
      // onAuthorized / getCurrent）之外，行为必须逐字一致。
      createConnectorAuthKit,
      // 市场内联认证四动作的共用实现：`test/inline-auth-kit.test.mjs` 直接驱动它，
      // 断言「分流判据只有一份」——有 `login` 动作的库同步返回、没有的走 loginId
      // 轮询，这条判据漏一处就会在两个入口给出不同结论。
      createInlineAuthKit,
      // 定时器作用域：`test/client-timer-scope.test.mjs` 用它做跨屏误停的反向控制——
      // 先断言「A 作用域 stopAll 停不掉 B 的键」再断言「同一作用域内确实停掉」。
      openTimerScope,
      // 上浮面板的锚点测量 + Esc + 点击外部收起：从 `ComposerEntry` 里抽出来的 75 行
      // 纯 DOM 逻辑。`test/popover-anchor.test.mjs` 用假 window/document 驱动它，
      // 断言「Escape 关一次、点面板内部不关、点外面才关」。
      usePopoverAnchor,
    }
    return module.exports
  },
})
