/**
 * 前端两屏：设置页（屏 A）与会话集市面板（屏 B）。
 *
 * 结构按 design/index.html 的 v2.1 原型重写：
 *
 * 屏 A「集市设置」挂在 `settings.section` + `settings.section.icon` 上，顶部是一条
 * 「Provider 栏」——一个 provider 一个页签，每个页签带全局启用/禁用开关。每个页签固定
 * 四块卡片：账号与登录 / 宿主凭据 / 本地缓存 / 连接器授权。
 *
 * 屏 B 挂在 `conversation.input.left` 上，输入栏里只有三个单行胶囊：专家 / 技能 / 连接器。
 * 点开任意一个浮出「豆包风格」面板：顶部是来源过滤（只列设置页里启用的 provider）与
 * 分类标签，中间是「常用 / 推荐」两段单行列表，底部是搜索框与完整面板入口。完整面板是
 * 一个多 provider 并列的工作台（专家 / 技能 / 连接器三个域页签）。
 *
 * 五条硬约束写在这里，改代码前先读：
 *
 * 1. **单产物工厂**：宿主只为每个包加载一个 client bundle（`exports["./client"]`），运行时
 *    只有一个工厂、不 require 本包内任何文件。源码分片在 `lib/client/`，由
 *    `scripts/build-client.mjs` 合成 `lib/client.js`；改代码改分片，提交前跑
 *    `npm run build:client`。产物是生成物，不要手改。
 * 2. **hook 只在函数顶层**：每个组件把 `React.use*` 全部放在函数体开头，任何
 *    `return` 都排在所有 hook 之后。面板与页签会因数据到达而重渲染，条件 hook
 *    会让 React 的 hook 顺序错位并整棵子树崩掉（宿主 SlotErrorBoundary 对非链式
 *    槽位不兜底，崩的是输入框旁边那颗按钮）。
 * 3. **状态必须有文字**：颜色只作辅助。禁用要写清「禁用：原因」，只读要写「只读」，
 *    加载中、空数据、出错三者外观必须互相可区分（`test/two-screen-e2e.test.mjs` 断言）。
 * 4. **全局禁用只在设置页拨**：会话面板不提供启用/禁用 provider 的开关，只提供「本会话
 *    选谁」。被全局禁用的库在会话面板里根本不出现（服务端 activeFor 已滤掉），因此
 *    界面不需要、也不允许再判断一次「它是不是被禁用了」。
 * 5. **颜色只消费宿主 alias 令牌**：`--dsw-alias-*` 随 `body[data-ds-dark-theme]` 翻转，
 *    插件不写自己的深色覆盖、不写 `<prefers-color-scheme>`、不碰 `--dsw-static-*`。
 *
 * 旧「军械库（armory）」桥接与四分类平铺入口已整体移除。
 */
window.__ModuleLoader__.load({
  id: 'dsh-bazaar',
  factory: function (require) {
    var module = { exports: {} }
    var exports = module.exports
    var React = require('react')
    var h = React.createElement
    // 面板用 portal 挂到 body 上，避免被输入框所在的 overflow 容器裁掉。
    // 宿主没给 react-dom 时降级为就地渲染，功能不受影响。
    var createPortal = null
    try {
      var reactDom = require('react-dom')
      createPortal = reactDom !== null && reactDom !== undefined ? reactDom.createPortal : null
    } catch (error) {
      createPortal = null
    }

    var PACKAGE_ID = 'dsh-bazaar'
    // 槽位与顺序是宿主契约，改它们等于让老用户的面板消失。
    var SLOT_NAME = 'conversation.input.left'
    var ENTRY_ID = 'bazaar-expert-picker'
    var ENTRY_ORDER = 26
    var SETTINGS_SLOT = 'settings.section'
    var SETTINGS_ICON_SLOT = 'settings.section.icon'
    // 设置页的正文与图标必须是同一个 id：宿主按 id 把图标对齐到页签，两个 id 会让
    // 图标挂到不存在的段落上（旧版本踩过一次，这里只留一个常量）。
    var SETTINGS_ENTRY_ID = 'bazaar-account'
    var SETTINGS_ENTRY_ORDER = 25
    var STYLE_ID = PACKAGE_ID + '-styles'

    var PREFIX = '/dsh-bazaar'
    var PROVIDER_SEGMENT = '/providers'

    /**
     * 路由常量：前缀统一 `/dsh-bazaar`，provider 维度的读写走 `/providers/<providerId>`。
     *
     * 三个「写」路由语义完全不同，界面必须分清：
     * - `providersActive`（POST）：本会话选了哪几家库。逐会话、可多选。
     * - `providerEnabled()`（POST）：设置页的全局开关。全机器、只有一个答案。
     * - `connectorsSession`（POST）：本会话停用了哪些连接器。
     */
    var ROUTES = {
      state: PREFIX + '/state',
      experts: PREFIX + '/experts',
      skillMarket: PREFIX + '/skill-market',
      skillInstall: PREFIX + '/skill-install',
      skillUninstall: PREFIX + '/skill-uninstall',
      accounts: PREFIX + '/accounts',
      accountsAction: PREFIX + '/accounts/action',
      connectors: PREFIX + '/connectors',
      connectorsSession: PREFIX + '/connectors/session',
      connectorsAction: PREFIX + '/connectors/action',
      select: PREFIX + '/select',
      skills: PREFIX + '/skills',
      off: PREFIX + '/off',
      update: PREFIX + '/update',
      updateAction: PREFIX + '/update/action',
      providers: PREFIX + PROVIDER_SEGMENT,
      providersActive: PREFIX + PROVIDER_SEGMENT + '/active',
      provider: function (providerId) {
        return PREFIX + PROVIDER_SEGMENT + '/' + encodeURIComponent(String(providerId))
      },
      providerStatus: function (providerId) {
        return ROUTES.provider(providerId) + '/status'
      },
      providerEnabled: function (providerId) {
        return ROUTES.provider(providerId) + '/enabled'
      },
      providerAccounts: function (providerId) {
        return ROUTES.provider(providerId) + '/accounts'
      },
      providerAccountsAction: function (providerId) {
        return ROUTES.provider(providerId) + '/accounts/action'
      },
      providerConnectors: function (providerId) {
        return ROUTES.provider(providerId) + '/connectors'
      },
      providerConnectorAction: function (providerId) {
        return ROUTES.provider(providerId) + '/connectors/action'
      },
      // provider 级自定义动作（登录、清缓存这类不走 account 域的动作）。
      providerAction: function (providerId, name) {
        return ROUTES.provider(providerId) + '/actions/' + encodeURIComponent(String(name))
      },
      providerCacheClear: function (providerId) {
        return ROUTES.provider(providerId) + '/cache/clear'
      },
      providerExperts: function (providerId) {
        return ROUTES.provider(providerId) + '/experts'
      },
      providerSkillMarket: function (providerId) {
        return ROUTES.provider(providerId) + '/skill-market'
      },
      providerSkillInstall: function (providerId) {
        return ROUTES.provider(providerId) + '/skill-install'
      },
    }

    var inject = ['slots']
