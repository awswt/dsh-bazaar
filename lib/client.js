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

    // 颜色与圆角一律取宿主令牌，插件不自造色板；fallback 值只是宿主令牌缺失时的兜底。
    //
    // 只消费 --dsw-alias-*，绝不消费 --dsw-static-*：宿主用 body[data-ds-dark-theme]
    // 重定义整套 alias 来翻转主题，static 令牌是「恒定色」——拿它当表面色，深色窗口里
    // 徽标、标签、禁用输入会变成一片白斑（1.0.0 的实际事故）。
    // 语义色（ok/warn/danger/info）只作为「色调来源」，用 color-mix 掺进当前底色、
    // 文字一律用 --bz-fg，于是浅色深色同时成立。
    var CSS = [
      '.bz-host,.bz-panel,.bz-settings,.bz-overlay,.bz-popover-portal,.bz-toast-float{',
      '--bz-fg:var(--dsw-alias-label-primary,#0f1115);',
      '--bz-fg-dim:var(--dsw-alias-label-secondary,#565c66);',
      '--bz-fg-mute:color-mix(in srgb,var(--bz-fg-dim) 74%,var(--bz-bg));',
      '--bz-err:color-mix(in srgb,var(--dsw-alias-state-error-primary,#ec1313) 88%,var(--dsw-alias-label-primary,#0f1115));',
      '--bz-bg:var(--dsw-alias-bg-layer-1,#fff);',
      '--bz-bg-alt:var(--dsw-alias-bg-layer-2,#f3f4f6);',
      '--bz-bg-hover:var(--dsw-alias-interactive-bg-hover,#f2f3f5);',
      '--bz-border:var(--dsw-alias-border-l1,rgba(0,0,0,.08));',
      '--bz-border-strong:var(--dsw-alias-border-l2,rgba(0,0,0,.16));',
      '--bz-mask:var(--dsw-alias-bg-mask-1,rgba(0,0,0,.28));',
      '--bz-ok:var(--dsw-alias-state-success-primary,#22c55e);',
      '--bz-warn:var(--dsw-alias-state-warn-primary,#f59e0b);',
      '--bz-danger:var(--dsw-alias-state-error-primary,#ef4444);',
      '--bz-info:var(--dsw-alias-state-business-primary,#4166e6);',
      '--bz-ok-bg:color-mix(in srgb,var(--bz-ok) 14%,var(--bz-bg));',
      '--bz-warn-bg:color-mix(in srgb,var(--bz-warn) 14%,var(--bz-bg));',
      '--bz-danger-bg:color-mix(in srgb,var(--bz-danger) 12%,var(--bz-bg));',
      '--bz-info-bg:color-mix(in srgb,var(--bz-info) 14%,var(--bz-bg));',
      '--bz-ok-line:color-mix(in srgb,var(--bz-ok) 45%,var(--bz-bg));',
      '--bz-warn-line:color-mix(in srgb,var(--bz-warn) 45%,var(--bz-bg));',
      '--bz-danger-line:color-mix(in srgb,var(--bz-danger) 45%,var(--bz-bg));',
      '--bz-info-line:color-mix(in srgb,var(--bz-info) 45%,var(--bz-bg));',
      '--bz-sel-bg:color-mix(in srgb,var(--bz-info) 13%,var(--bz-bg));',
      '--bz-r-xs:5px;--bz-r-sm:var(--dsw-radius-sm,8px);--bz-r-md:12px;--bz-r-lg:16px;--bz-r-full:999px;',
      'color:var(--bz-fg);',
      'font-family:var(--bz-font,system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif);',
      'font-size:13px;line-height:1.5}',
      '.bz-mono{font-family:ui-monospace,SFMono-Regular,Consolas,"Courier New",monospace;font-size:12px}',
      '.bz-note{color:var(--bz-fg-dim);font-size:12px}',
      '.bz-field__required{margin-left:6px;color:var(--bz-fg-dim);font-size:12px}',
      '.bz-sub{margin:4px 0 0;color:var(--bz-fg-dim);font-size:12px}',
      '.bz-row{display:flex;flex-wrap:wrap;gap:8px;align-items:center}',
      '.bz-sr{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}',
      /* ── 输入栏：三个单行胶囊 + 崩溃安全的完整面板入口 ───────────────── */
      '.bz-host{display:inline-flex;flex-direction:row;align-items:center;gap:4px;max-width:100%;position:relative}',
      '.bz-pills-row{display:inline-flex;align-items:center;gap:4px;max-width:100%;flex-wrap:nowrap}',
      '.bz-pills{display:inline-flex;align-items:center;gap:4px;flex-wrap:nowrap}',
      '.bz-pill-btn{display:inline-flex;align-items:center;gap:5px;height:28px;padding:0 9px;',
      'border:1px solid var(--bz-border);border-radius:var(--bz-r-full);background:var(--bz-bg);',
      'color:var(--bz-fg);font-size:12px;font-weight:500;cursor:pointer;white-space:nowrap;flex:0 0 auto}',
      '.bz-pill-btn:hover{background:var(--bz-bg-hover)}',
      '.bz-pill-btn[data-active="true"]{border-color:var(--bz-info);background:var(--bz-sel-bg)}',
      '.bz-pill-btn[data-has-selection="true"]{border-color:var(--bz-info-line)}',
      '.bz-pill-btn__icon{display:inline-flex;width:14px;height:14px;color:var(--bz-fg-dim)}',
      '.bz-pill-btn__sub{color:var(--bz-fg-dim);font-weight:500;max-width:9em;overflow:hidden;',
      'text-overflow:ellipsis;white-space:nowrap}',
      '.bz-pill-btn__chev{display:inline-flex;width:10px;height:10px;color:var(--bz-fg-dim);opacity:.8}',
      '.bz-pill{display:inline-flex;align-items:center;justify-content:center;gap:4px;height:28px;width:28px;',
      'padding:0;border:1px solid var(--bz-border);border-radius:var(--bz-r-full);background:var(--bz-bg);',
      'color:var(--bz-fg-dim);cursor:pointer;flex:0 0 auto}',
      '.bz-pill:hover{background:var(--bz-bg-hover);color:var(--bz-fg)}',
      '.bz-pill[data-active="true"]{border-color:var(--bz-info);color:var(--bz-fg);background:var(--bz-sel-bg)}',
      /* ── 上浮面板（豆包风）：通过 portal 紧贴输入栏正上方 ──────────────── */
      '.bz-popover-portal{position:fixed;z-index:2010;pointer-events:auto;-webkit-app-region:no-drag}',
      '.bz-popover-wrap{position:relative;z-index:2010;-webkit-app-region:no-drag}',
      '.bz-popover{width:min(680px,calc(100vw - 24px));max-height:min(62vh,520px);display:flex;flex-direction:column;',
      'background:color-mix(in srgb,var(--bz-bg) 96%,var(--bz-bg-alt));',
      'backdrop-filter:blur(28px) saturate(1.15);-webkit-backdrop-filter:blur(28px) saturate(1.15);',
      'border:1.5px solid var(--bz-info-line);border-radius:var(--bz-r-lg);',
      'box-shadow:0 16px 40px var(--bz-mask);overflow:hidden;animation:bz-rise .14s ease-out}',
      '.bz-popover__current{display:flex;align-items:center;justify-content:space-between;gap:8px;',
      'padding:6px 10px;border-bottom:1px solid var(--bz-border);background:var(--bz-sel-bg);font-size:12px}',
      '.bz-popover__current-main{display:flex;align-items:center;gap:6px;min-width:0;overflow:hidden}',
      '.bz-popover__current-name{font-weight:600;color:var(--bz-fg);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.bz-popover__filters{display:flex;flex-wrap:wrap;gap:6px 8px;align-items:center;',
      'padding:8px 10px;border-bottom:1px solid var(--bz-border)}',
      '.bz-filter-cluster{display:flex;flex-wrap:wrap;gap:5px;align-items:center}',
      '.bz-filter-label{font-size:11px;font-weight:600;color:var(--bz-fg-dim)}',
      '.bz-source-pill{display:inline-flex;align-items:center;gap:5px;height:22px;padding:0 8px;',
      'border:1px solid var(--bz-border);border-radius:var(--bz-r-full);background:var(--bz-bg-alt);',
      'color:var(--bz-fg-dim);font-size:11px;font-weight:600;cursor:pointer;white-space:nowrap}',
      '.bz-source-pill[data-on="true"]{background:var(--bz-sel-bg);color:var(--bz-fg);border-color:var(--bz-info-line)}',
      '.bz-source-pill[data-error="true"]{border-color:var(--bz-danger-line);color:var(--bz-err)}',
      '.bz-source-dot{width:6px;height:6px;border-radius:50%;background:var(--bz-fg-mute)}',
      '.bz-source-pill[data-on="true"] .bz-source-dot{background:var(--bz-ok)}',
      '.bz-source-pill[data-error="true"] .bz-source-dot{background:var(--bz-danger)}',
      '.bz-cat-chip{height:22px;padding:0 9px;border:1px solid var(--bz-border);border-radius:var(--bz-r-full);',
      'background:var(--bz-bg-alt);color:var(--bz-fg-dim);font-size:11px;font-weight:600;cursor:pointer;white-space:nowrap}',
      '.bz-cat-chip[data-on="true"]{background:var(--bz-sel-bg);color:var(--bz-fg);border-color:var(--bz-fg)}',
      '.bz-popover__list{flex:1 1 auto;overflow:auto;padding:4px 6px 6px}',
      '.bz-group-title{display:flex;align-items:center;justify-content:space-between;gap:8px;',
      'padding:7px 6px 4px;font-size:11px;font-weight:700;color:var(--bz-fg-dim);letter-spacing:.02em}',
      '.bz-doubao-row{display:flex;align-items:center;gap:8px;justify-content:space-between;',
      'padding:6px 8px;border-radius:var(--bz-r-sm);cursor:pointer}',
      '.bz-doubao-row:hover{background:var(--bz-bg-hover)}',
      '.bz-doubao-row[data-selected="true"]{background:var(--bz-sel-bg);box-shadow:inset 0 0 0 1px var(--bz-info-line)}',
      '.bz-doubao-row[data-disabled="true"]{cursor:not-allowed;opacity:.72}',
      '.bz-doubao-row__main{display:flex;align-items:center;gap:8px;min-width:0;flex:1 1 auto}',
      '.bz-doubao-row__icon{display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;',
      'border-radius:var(--bz-r-sm);border:1px solid var(--bz-border);background:var(--bz-bg-alt);',
      'color:var(--bz-fg-dim);flex:0 0 auto}',
      '.bz-doubao-row__icon[data-tone="blue"]{border-color:var(--bz-info-line);background:var(--bz-info-bg)}',
      '.bz-doubao-row__icon[data-tone="green"]{border-color:var(--bz-ok-line);background:var(--bz-ok-bg)}',
      '.bz-doubao-row__icon[data-tone="amber"]{border-color:var(--bz-warn-line);background:var(--bz-warn-bg)}',
      '.bz-doubao-row__icon[data-tone="red"]{border-color:var(--bz-danger-line);background:var(--bz-danger-bg)}',
      '.bz-doubao-row__text{display:flex;flex-direction:row;align-items:baseline;gap:8px;min-width:0;flex:1 1 auto;overflow:hidden;line-height:1.4}',
      '.bz-doubao-row__name{display:inline-flex;align-items:center;gap:5px;flex:0 1 auto;max-width:52%;font-size:12.5px;font-weight:600;color:var(--bz-fg);overflow:hidden;',
      'text-overflow:ellipsis;white-space:nowrap}',
      '.bz-doubao-row__desc{flex:1 1 0;min-width:0;font-size:11.5px;color:var(--bz-fg-dim);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.bz-doubao-row__side{display:flex;align-items:center;gap:5px;flex:0 0 auto}',
      '.bz-popover__more{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 4px 2px}',
      '.bz-view-all-link{display:block;width:100%;margin:4px 0 0;padding:7px 8px;border:0;border-radius:var(--bz-r-sm);',
      'background:transparent;color:var(--bz-fg-dim);font-size:11.5px;font-weight:600;text-align:left;cursor:pointer}',
      '.bz-view-all-link:hover{background:var(--bz-bg-hover);color:var(--bz-fg)}',
      '.bz-popover__searchbar{display:flex;align-items:center;gap:8px;padding:7px 10px;',
      'border-top:1px solid var(--bz-border);background:var(--bz-bg)}',
      '.bz-popover__searchicon{display:inline-flex;color:var(--bz-fg-dim);flex:0 0 auto}',
      '.bz-popover__searchinput{flex:1 1 auto;min-width:0;height:26px;border:0;background:transparent;',
      'color:var(--bz-fg);font-size:12.5px;outline:none}',
      '.bz-popover__fullbtn{display:inline-flex;align-items:center;gap:5px;height:24px;padding:0 8px;',
      'border:1px solid var(--bz-border);border-radius:var(--bz-r-full);background:var(--bz-bg-alt);',
      'color:var(--bz-fg-dim);font-size:11px;font-weight:600;cursor:pointer;white-space:nowrap}',
      '.bz-popover__fullbtn:hover{color:var(--bz-fg);border-color:var(--bz-border-strong)}',
      /* ── 空 / 加载 / 出错 ────────────────────────────────────────────── */
      '.bz-empty-box{padding:18px 14px;text-align:center;border:1px dashed var(--bz-border);',
      'border-radius:var(--bz-r-md);background:var(--bz-bg-alt);margin:8px 4px}',
      '.bz-empty-box__title{font-size:13px;font-weight:600;color:var(--bz-fg)}',
      '.bz-empty-box__desc{margin:4px 0 10px;font-size:12px;color:var(--bz-fg-dim)}',
      '.bz-inline-alert{display:flex;align-items:center;gap:8px;justify-content:space-between;',
      'margin:6px 4px;padding:7px 9px;border:1px solid var(--bz-warn-line);border-radius:var(--bz-r-sm);',
      'background:var(--bz-warn-bg);color:var(--bz-fg);font-size:12px}',
      '.bz-skel-row{display:flex;align-items:center;gap:10px;padding:8px}',
      '.bz-skel-circle{width:24px;height:24px;border-radius:50%;background:var(--bz-bg-alt);flex:0 0 auto}',
      '.bz-skel-bar{height:9px;border-radius:var(--bz-r-full);background:linear-gradient(90deg,var(--bz-bg-alt),var(--bz-bg),var(--bz-bg-alt));',
      'background-size:200% 100%;animation:bz-skel 1.2s ease-in-out infinite}',
      /* ── 完整面板（工作台）──────────────────────────────────────────── */
      '.bz-overlay{position:fixed;inset:0;z-index:2000;display:flex;align-items:center;justify-content:center;',
      'padding:16px;background:var(--bz-mask);backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px);',
      '-webkit-app-region:no-drag;animation:bz-fade .12s ease-out}',
      '.bz-modal{width:min(1020px,100%);max-height:min(86vh,780px);display:flex;flex-direction:column;',
      'background:color-mix(in srgb,var(--bz-bg) 96%,var(--bz-bg-alt));',
      'backdrop-filter:blur(28px) saturate(1.15);-webkit-backdrop-filter:blur(28px) saturate(1.15);',
      'border:1px solid var(--bz-border-strong);border-radius:var(--bz-r-lg);overflow:hidden;',
      'box-shadow:0 24px 64px var(--bz-mask)}',
      '.bz-modal__shell,.bz-session-root{display:flex;flex-direction:column;flex:1 1 auto;min-height:0;overflow:hidden}',
      '.bz-modal__head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;',
      'padding:12px 14px;border-bottom:1px solid var(--bz-border);flex:0 0 auto}',
      '.bz-modal__title{margin:0;font-size:15px;font-weight:600}',
      '.bz-modal__sub{margin:3px 0 0;font-size:12px;color:var(--bz-fg-dim)}',
      '.bz-modal__head-right{display:flex;align-items:center;gap:8px;flex:0 0 auto}',
      '.bz-modal__nav{display:flex;flex-wrap:wrap;gap:10px;align-items:center;justify-content:space-between;',
      'padding:9px 14px;border-bottom:1px solid var(--bz-border);flex:0 0 auto}',
      '.bz-modal__toolbar{display:flex;flex-wrap:wrap;gap:10px;align-items:center;justify-content:space-between;',
      'padding:8px 14px;border-bottom:1px solid var(--bz-border);flex:0 0 auto}',
      '.bz-modal__body{flex:1 1 auto;min-height:0;overflow:auto;padding:12px 14px}',
      '.bz-modal__foot{display:flex;align-items:center;justify-content:space-between;gap:10px;',
      'padding:9px 14px;border-top:1px solid var(--bz-border);flex:0 0 auto}',
      '.bz-icon-close{display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;',
      'border:1px solid var(--bz-border);border-radius:var(--bz-r-sm);background:var(--bz-bg);',
      'color:var(--bz-fg-dim);cursor:pointer}',
      '.bz-icon-close:hover{color:var(--bz-fg);background:var(--bz-bg-hover)}',
      '.bz-domain-tabs{display:inline-flex;gap:3px;padding:3px;border:1px solid var(--bz-border);',
      'border-radius:var(--bz-r-sm);background:var(--bz-bg-alt)}',
      '.bz-domain-tab{display:inline-flex;align-items:center;gap:5px;height:26px;padding:0 10px;',
      'border:1px solid transparent;border-radius:var(--bz-r-xs);background:transparent;',
      'color:var(--bz-fg-dim);font-size:12px;font-weight:600;cursor:pointer;white-space:nowrap}',
      '.bz-domain-tab[data-on="true"]{background:var(--bz-bg);color:var(--bz-fg);border-color:var(--bz-border)}',
      '.bz-provider-switches{display:flex;flex-wrap:wrap;gap:6px}',
      '.bz-switch-pill{display:inline-flex;align-items:center;gap:7px;height:26px;padding:0 9px;',
      'border:1px solid var(--bz-border);border-radius:var(--bz-r-full);background:var(--bz-bg);',
      'color:var(--bz-fg-dim);font-size:11.5px;font-weight:600;cursor:pointer;white-space:nowrap}',
      '.bz-switch-pill[data-on="true"]{background:var(--bz-sel-bg);color:var(--bz-fg);border-color:var(--bz-info-line)}',
      '.bz-switch-track{position:relative;display:inline-block;width:24px;height:13px;border-radius:var(--bz-r-full);',
      'background:var(--bz-bg-alt);border:1px solid var(--bz-border)}',
      '.bz-switch-track::after{content:"";position:absolute;top:1px;left:1px;width:9px;height:9px;border-radius:50%;',
      'background:var(--bz-fg-mute);transition:transform .12s ease}',
      '.bz-switch-pill[data-on="true"] .bz-switch-track{background:var(--bz-ok-bg);border-color:var(--bz-ok-line)}',
      '.bz-switch-pill[data-on="true"] .bz-switch-track::after{transform:translateX(11px);background:var(--bz-fg)}',
      '.bz-search-box{display:flex;align-items:center;gap:7px;flex:1 1 240px;height:28px;padding:0 9px;',
      'border:1px solid var(--bz-border);border-radius:var(--bz-r-sm);background:var(--bz-bg)}',
      '.bz-search-box input{flex:1 1 auto;min-width:0;border:0;background:transparent;color:var(--bz-fg);',
      'font-size:12.5px;outline:none}',
      '.bz-lib-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:12px}',
      '.bz-lib-card{border:1px solid var(--bz-border);border-radius:var(--bz-r-md);background:var(--bz-bg);',
      'overflow:hidden;display:flex;flex-direction:column}',
      '.bz-lib-card[data-muted="true"]{background:var(--bz-bg-alt)}',
      '.bz-lib-card[data-error="true"]{border-color:var(--bz-danger-line)}',
      '.bz-lib-card__head{display:flex;align-items:center;justify-content:space-between;gap:8px;',
      'padding:8px 10px;border-bottom:1px solid var(--bz-border)}',
      '.bz-lib-card__name{display:flex;align-items:center;gap:6px;font-size:13px;font-weight:600;min-width:0}',
      '.bz-lib-card__body{padding:8px 10px;overflow:auto;max-height:46vh}',
      '.bz-subhead{display:flex;align-items:center;gap:6px;margin:8px 0 4px;font-size:11.5px;',
      'font-weight:700;color:var(--bz-fg-dim)}',
      '.bz-subhead:first-child{margin-top:0}',
      '.bz-workbench-item{display:flex;align-items:flex-start;justify-content:space-between;gap:10px;',
      'padding:7px 0;border-top:1px solid var(--bz-border)}',
      '.bz-workbench-item:first-of-type{border-top:0}',
      '.bz-workbench-item[data-selected="true"] .bz-workbench-item__title{color:var(--bz-ok-fg,var(--bz-fg))}',
      '.bz-workbench-item__main{min-width:0}',
      '.bz-workbench-item__title{display:flex;flex-wrap:wrap;align-items:center;gap:6px;font-size:12.5px;font-weight:600}',
      '.bz-workbench-item__desc{margin:2px 0 0;font-size:11.5px;color:var(--bz-fg-dim)}',
      '.bz-workbench-item__side{display:flex;flex-wrap:wrap;align-items:center;gap:6px;justify-content:flex-end;flex:0 0 auto}',
      '.bz-conflict-details{margin:4px 0 0}',
      '.bz-conflict-details>summary{cursor:pointer;font-size:11px;font-weight:600;color:var(--bz-fg-dim);list-style:none}',
      '.bz-conflict-details>summary::-webkit-details-marker{display:none}',
      '.bz-conflict-details>summary::before{content:"\\25B8 ";font-size:10px}',
      '.bz-conflict-details[open]>summary::before{content:"\\25BE "}',
      /* ── 徽标 / 按钮 / 表单（语义色只作为色调）────────────────────────── */
      '.bz-tag{display:inline-flex;align-items:center;gap:4px;padding:0 6px;border-radius:var(--bz-r-full);',
      'font-size:11px;font-weight:600;line-height:1.65;border:1px solid transparent;white-space:nowrap;color:var(--bz-fg)}',
      '.bz-tag[data-kind="ok"]{background:var(--bz-ok-bg);border-color:var(--bz-ok-line)}',
      '.bz-tag[data-kind="warn"]{background:var(--bz-warn-bg);border-color:var(--bz-warn-line)}',
      '.bz-tag[data-kind="error"]{background:var(--bz-danger-bg);border-color:var(--bz-danger-line);color:var(--bz-err)}',
      '.bz-tag[data-kind="danger"]{background:var(--bz-danger-bg);border-color:var(--bz-danger-line)}',
      '.bz-tag[data-kind="info"]{background:var(--bz-info-bg);border-color:var(--bz-info-line)}',
      '.bz-tag[data-kind="muted"]{background:var(--bz-bg-alt);color:var(--bz-fg-dim);border-color:var(--bz-border)}',
      '.bz-tag[data-kind="empty"]{background:var(--bz-bg-alt);color:var(--bz-fg-dim)}',
      '.bz-tag[data-kind="disabled"]{background:var(--bz-bg-alt);color:var(--bz-fg-mute);border-color:var(--bz-border)}',
      '.bz-tag[data-kind="readonly"]{background:var(--bz-bg-alt);color:var(--bz-fg-dim)}',
      '.bz-tag[data-kind="req"]{background:var(--bz-danger-bg);border-color:var(--bz-danger-line)}',
      '.bz-tag[data-kind="loading"]{background:var(--bz-info-bg);border-color:var(--bz-info-line)}',
      '.bz-tag[data-kind="optional"]{background:var(--bz-bg-alt);color:var(--bz-fg-dim)}',
      '.bz-btn{height:28px;padding:0 11px;border:1px solid var(--bz-border);border-radius:var(--bz-r-sm);',
      'background:var(--bz-bg);color:var(--bz-fg);font-size:12px;font-weight:500;cursor:pointer;white-space:nowrap}',
      '.bz-btn:hover:not(:disabled){border-color:var(--bz-border-strong);background:var(--bz-bg-hover)}',
      // 主按钮直接引用宿主的 label-primary / label-primary-foreground 两个别名令牌，不走会翻转的 brand 令牌：
      // 品牌色在深浅主题下自己翻转，做按钮底色会出现「浅色主题白字白底」。前景必须用
      // -foreground 配对令牌；用 bg-layer-2 在暗色主题下会拿到半透明深色，按钮文字几乎不可读。
      '.bz-btn--primary{background:var(--dsw-alias-label-primary,#0f1115);',
      'border-color:var(--dsw-alias-label-primary,#0f1115);color:var(--dsw-alias-label-primary-foreground,#fff)}',
      '.bz-btn--primary:hover:not(:disabled){background:var(--dsw-alias-label-primary,#0f1115);',
      'border-color:var(--dsw-alias-label-primary,#0f1115);opacity:.9}',
      '.bz-btn--accent{background:var(--bz-info-bg);border-color:var(--bz-info-line);color:var(--bz-fg)}',
      '.bz-btn--danger{background:var(--bz-danger-bg);border-color:var(--bz-danger-line);color:var(--bz-fg)}',
      '.bz-btn--ghost{background:transparent;border-color:transparent;color:var(--bz-fg-dim)}',
      '.bz-btn--quiet{background:transparent;border-color:transparent;color:var(--bz-fg-dim)}',
      '.bz-btn--sm{height:24px;padding:0 9px;font-size:11.5px}',
      '.bz-btn:disabled{cursor:not-allowed;opacity:.55}',
      '.bz-field{margin:0 0 10px}',
      '.bz-field--invalid{padding-left:8px;border-left:3px solid var(--bz-err)}',
      '.bz-field-label{display:flex;flex-wrap:wrap;gap:6px;align-items:center;font-size:12px;font-weight:500;color:var(--bz-fg-dim)}',
      '.bz-field-value{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-top:4px}',
      '.bz-field-hint{margin:4px 0 0;font-size:12px;color:var(--bz-fg-dim)}',
      '.bz-field-hint--error{color:var(--bz-err)}',
      '.bz-val{display:inline-block}',
      '.bz-mask{letter-spacing:.06em}',
      '.bz-input,.bz-select{height:28px;padding:0 8px;border:1px solid var(--bz-border);border-radius:var(--bz-r-sm);',
      'background:var(--bz-bg);color:var(--bz-fg);font-size:13px;min-width:0}',
      '.bz-input--grow{flex:1 1 220px}',
      '.bz-input:disabled,.bz-select:disabled{cursor:not-allowed;color:var(--bz-fg-mute);background:var(--bz-bg-alt)}',
      '.bz-input[aria-invalid="true"],.bz-select[aria-invalid="true"]{border-color:var(--bz-err)}',
      '.bz-select{min-width:220px}',
      '.bz-tools{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:0 0 8px}',
      '.bz-chips{display:flex;flex-wrap:wrap;gap:6px;margin:0 0 8px}',
      '.bz-chip{height:24px;padding:0 10px;border:1px solid var(--bz-border);border-radius:var(--bz-r-full);',
      'background:var(--bz-bg-alt);color:var(--bz-fg-dim);font-size:11px;font-weight:600;cursor:pointer}',
      '.bz-chip[data-on="true"]{background:var(--bz-sel-bg);color:var(--bz-fg);border-color:var(--bz-fg)}',
      '.bz-active{padding:10px 12px;border:1px solid var(--bz-border);border-radius:var(--bz-r-sm);background:var(--bz-bg-alt)}',
      '.bz-details{margin:4px 0 0}',
      '.bz-details>summary{cursor:pointer;font-size:11px;font-weight:600;color:var(--bz-fg-dim);list-style:none}',
      '.bz-details>summary::-webkit-details-marker{display:none}',
      '.bz-state-block{padding:10px 12px;border:1px solid var(--bz-border);border-radius:var(--bz-r-sm);background:var(--bz-bg-alt)}',
      '.bz-state-block--error{border-color:var(--bz-danger-line);background:var(--bz-danger-bg);color:var(--bz-fg)}',
      '.bz-state-block--loading{background:var(--bz-bg-alt)}',
      '.bz-state-block b{font-size:13px;font-weight:600}',
      '.bz-skel{height:9px;margin:8px 0 0;border-radius:var(--bz-r-full);',
      'background:linear-gradient(90deg,var(--bz-bg-alt),var(--bz-bg),var(--bz-bg-alt));',
      'background-size:200% 100%;animation:bz-skel 1.2s ease-in-out infinite}',
      '.bz-skel--w40{width:40%}.bz-skel--w60{width:60%}.bz-skel--w80{width:80%}',
      /* ── 设置页（屏 A）──────────────────────────────────────────────── */
      '.bz-settings{max-width:1080px;margin:0 auto;padding:0}',
      '.bz-settings__head{display:flex;flex-wrap:wrap;gap:8px;align-items:flex-start;justify-content:space-between}',
      '.bz-settings__head--pane{margin:0 0 8px}',
      '.bz-settings__meta{display:flex;flex-wrap:wrap;gap:8px;align-items:center;color:var(--bz-fg-dim);font-size:12px}',
      '.bz-title{margin:0;font-size:16px;font-weight:600;line-height:1.35}',
      '.bz-tabs{display:flex;flex-wrap:nowrap;gap:6px;overflow-x:auto;margin:10px 0;padding-bottom:2px}',
      '.bz-tab{display:inline-flex;gap:6px;align-items:center;height:28px;padding:0 10px;border:1px solid var(--bz-border);',
      'border-radius:var(--bz-r-full);background:var(--bz-bg-alt);color:var(--bz-fg-dim);font-size:12px;',
      'font-weight:500;cursor:pointer;white-space:nowrap}',
      '.bz-tab[data-on="true"]{background:var(--bz-sel-bg);color:var(--bz-fg);border-color:var(--bz-fg)}',
      '.bz-tab[data-error="true"]{color:var(--bz-err);border-color:var(--bz-danger-line)}',
      '.bz-banner{display:flex;flex-wrap:wrap;gap:10px;align-items:center;justify-content:space-between;',
      'padding:10px 12px;margin:0 0 12px;border:1px solid var(--bz-border);border-radius:var(--bz-r-md);',
      'background:var(--bz-bg-alt)}',
      '.bz-banner[data-enabled="true"]{border-color:var(--bz-ok-line);background:var(--bz-ok-bg)}',
      '.bz-banner--compact{padding:8px 10px;margin-bottom:8px}',
      '.bz-banner__meta{min-width:0}',
      '.bz-banner__title{display:flex;flex-wrap:wrap;align-items:center;gap:6px;font-size:13px;font-weight:600}',
      '.bz-banner__desc{margin:3px 0 0;font-size:12px;color:var(--bz-fg-dim)}',
      '.bz-cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:12px}',
      '.bz-cards--settings{grid-template-columns:minmax(0,1fr);gap:10px}',
      '.bz-cards[data-muted="true"]{opacity:.86}',
      '.bz-card{display:flex;flex-direction:column;gap:6px;padding:11px 12px;border:1px solid var(--bz-border);',
      'border-radius:var(--bz-r-md);background:var(--bz-bg)}',
      '.bz-card__head{display:flex;align-items:center;justify-content:space-between;gap:8px}',
      '.bz-card__title{margin:0;font-size:13px;font-weight:600}',
      '.bz-card--account .bz-field-hint{display:none}',
      '.bz-card--account .bz-field{margin-bottom:6px}',
      '.bz-list{list-style:none;margin:0;padding:0}',
      '.bz-list>li{display:flex;flex-wrap:wrap;gap:8px;align-items:center;justify-content:space-between;',
      'padding:7px 0;border-top:1px solid var(--bz-border)}',
      '.bz-list>li:first-child{border-top:0}',
      '.bz-empty{padding:14px;border:1px dashed var(--bz-border);border-radius:var(--bz-r-md);background:var(--bz-bg-alt)}',
      '.bz-empty h4{margin:0 0 6px;font-size:14px;font-weight:600;display:flex;gap:8px;align-items:center}',
      '.bz-update--inline{display:flex;flex-wrap:wrap;gap:8px;align-items:center;justify-content:space-between;',
      'margin:8px 0;padding:8px 10px;border:1px solid var(--bz-info-line);border-radius:var(--bz-r-sm);background:var(--bz-bg-alt)}',
      '.bz-update__card{margin-top:8px;padding:10px;border:1px solid var(--bz-info-line);border-radius:var(--bz-r-sm);background:var(--bz-bg)}',
      '.bz-update__confirm{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:8px}',
      '.bz-connector-toolbar{display:flex;flex-wrap:wrap;gap:8px;align-items:center;justify-content:space-between;margin:2px 0 4px}',
      '.bz-connector-search{flex:1 1 180px;min-width:0;height:28px;padding:0 9px;border:1px solid var(--bz-border);',
      'border-radius:var(--bz-r-full);background:var(--bz-bg-alt);color:var(--bz-fg);font-size:12px}',
      '.bz-connector-search:focus{outline:2px solid var(--bz-accent);outline-offset:1px}',
      '.bz-connector-footer{display:flex;flex-wrap:wrap;gap:6px;margin-top:6px}',
      '.bz-advanced{margin-top:10px;border:1px solid var(--bz-border);border-radius:var(--bz-r-md);background:var(--bz-bg-alt);padding:8px 10px}',
      '.bz-advanced>summary{cursor:pointer;font-size:12px;font-weight:600;color:var(--bz-fg-dim);list-style:none}',
      '.bz-advanced>summary::-webkit-details-marker{display:none}',
      '.bz-advanced__body{display:grid;gap:10px;margin-top:10px}',
      '.bz-advanced__actions{display:flex;justify-content:flex-end}',
      '.bz-note--tight{margin:2px 0 6px}',
      '.bz-error{margin:6px 0 0;color:var(--bz-err);font-size:12px}',
      '.bz-link{border:0;background:none;padding:0;color:inherit;text-decoration:underline;cursor:pointer;font-size:12px}',
      /* 二次确认：危险操作 */
      '.bz-confirm{position:fixed;inset:0;z-index:2030;display:flex;align-items:center;justify-content:center;',
      'background:var(--bz-mask);backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);',
      '-webkit-app-region:no-drag;animation:bz-fade .12s ease-out}',
      '.bz-confirm__box{width:min(460px,calc(100vw - 32px));background:color-mix(in srgb,var(--bz-bg) 96%,var(--bz-bg-alt));',
      'backdrop-filter:blur(24px);-webkit-backdrop-filter:blur(24px);border:1px solid var(--bz-border-strong);',
      'border-radius:var(--bz-r-md);padding:16px}',
      '.bz-confirm__title{margin:0 0 8px;font-size:14px;font-weight:600}',
      '.bz-confirm__body{margin:0;font-size:13px}',
      '.bz-confirm__actions{display:flex;gap:8px;justify-content:flex-end;margin-top:14px}',
      '.bz-confirm__box--wide{width:min(560px, calc(100vw - 32px))}',
      '.bz-confirm__link{margin:8px 0;font-size:12px;word-break:break-all}',
      '.bz-confirm__link a{color:var(--bz-accent);text-decoration:underline}',
      '.bz-confirm__hint{color:var(--bz-fg-dim)}',
      '.bz-confirm__input{width:100%;margin-top:6px;padding:7px 9px;font-size:13px;',
      'border:1px solid var(--bz-border);border-radius:var(--bz-r-sm);background:var(--bz-bg-alt);color:var(--bz-fg)}',
      '.bz-toast{flex:0 0 auto;margin:6px 12px 8px;padding:7px 10px;border-radius:var(--bz-r-sm);',
      'background:var(--bz-bg-alt);border:1px solid var(--bz-border);font-size:12px}',
      '.bz-toast[data-kind="error"]{background:var(--bz-danger-bg);border-color:var(--bz-danger-line);color:var(--bz-fg)}',
      '.bz-toast-float{position:fixed;left:50%;bottom:16px;transform:translateX(-50%);z-index:2015;',
      'max-width:min(520px,calc(100vw - 32px));pointer-events:none;box-shadow:0 8px 24px var(--bz-mask);',
      'backdrop-filter:blur(20px);-webkit-backdrop-filter:blur(20px);border-radius:var(--bz-r-sm)}',
      '.bz-toast-float>.bz-toast{margin:0}',
      '@keyframes bz-fade{from{opacity:0}to{opacity:1}}',
      '@keyframes bz-rise{from{transform:translateY(6px);opacity:0}to{transform:translateY(0);opacity:1}}',
      '@keyframes bz-skel{0%{background-position:0 0}100%{background-position:-200% 0}}',
      '@media (max-width:720px){.bz-popover{width:calc(100vw - 16px)}.bz-modal{max-height:92vh}}',
      '@media (max-width:640px){.bz-lib-grid,.bz-cards{grid-template-columns:1fr}}',
      '@media (prefers-reduced-motion:reduce){.bz-popover,.bz-overlay,.bz-confirm,.bz-skel{animation:none}}',
    ].join('')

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
    // ── 连接器授权（工作台与胶囊共用）────────────────────────────────────────
    //
    // 这套流程有两份调用方：会话面板工作台（`70-session-panel.js`）和输入框胶囊
    // （`80-picker-and-composer.js`）。它原本在两处各抄一遍、约 250 行 ×2，差异只有
    // 三处：定时器作用域、授权成功后的刷新动作、胶囊侧要不要记「常用」。抄两份的代价
    // 不是行数，而是**判据分叉**——轮询终止条件、`fallbackToToken` 的取用、`done`
    // 与 `success` 的组合只要有一处改漏，两个入口对同一次授权就会给出不同结论，
    // 而用户看到的是「工作台说授权成功、胶囊还在转」。
    //
    // 这里把差异收成四个注入点（`scope` / `refresh` / `onAuthorized` / `getCurrent`），
    // 判据只写一份。不能用 React context 共享（`test/ui-harness.mjs` 的假运行时只有
    // useState/useRef/useCallback/useMemo/useEffect），所以由调用方 `useMemo` 建一次
    // 再显式传下去。
    function createConnectorAuthKit(options) {
      var settings = options === null || options === undefined ? {} : options
      var scope = settings.scope
      var setBusy = settings.setBusy
      var setConnectorAuth = settings.setConnectorAuth
      var setDisabledConnectors = settings.setDisabledConnectors
      var showNotice = settings.showNotice
      var sessionId = textOf(settings.sessionId)
      // 授权成功后刷新域数据：工作台递增 tick 重算，胶囊重新拉 connector 域。
      // 返回 promise 也照样 await，调用方不必区分同步异步。
      var refresh = optional(settings, 'refresh')
      // 胶囊侧要记「常用」；工作台不记。默认空实现，避免每个分支都写 if。
      var onAuthorized = optional(settings, 'onAuthorized')
      // 读「当前正在进行的授权」必须走调用方的 ref：useState 的值在回调闭包里是旧的。
      var getCurrent = optional(settings, 'getCurrent', null)

      // 会话级停用/启用：两个入口的提示文案必须一致（同一个动作，用户不该在两处读到
      // 两种说法）。胶囊侧多一步「恢复时记常用」，由 `onEnabled` 注入。
      var onEnabled = optional(settings, 'onEnabled')
      // 断开要先过二次确认框；谁来渲染那个框由调用方决定（两屏各挂各的）。
      var setConfirm = optional(settings, 'setConfirm')

      function authKeyOf(row) {
        return 'connector-auth:' + itemKey(textOf(row.providerId), textOf(row.id))
      }

      /**
       * 本会话停用/启用一个连接器。
       *
       * `disabled` 是**全量替换**语义（服务端收到的是完整停用表），所以这里必须先读
       * 调用方手里的当前表再增删——拿服务端返回值去改会丢掉另一屏刚做的变更。
       */
      async function toggleConnector(row, disabledConnectors) {
        var current = Array.isArray(disabledConnectors) ? disabledConnectors.slice() : []
        var at = current.indexOf(row.id)
        if (at === -1) current.push(row.id)
        else current.splice(at, 1)
        setBusy(itemKey(row.providerId, row.id))
        try {
          await postJson(ROUTES.connectorsSession, {
            sessionId: sessionId,
            disabled: current,
          })
          setDisabledConnectors(current)
          // 停用不算「常用」，恢复时才算——所以只在这一个分支回调。
          if (at !== -1) onEnabled(row)
          showNotice(at === -1 ? '已在本会话停用该连接器。' : '已在本会话启用该连接器。')
        } catch (error) {
          showNotice('切换失败：' + messageOf(error), 'error')
        } finally {
          setBusy(null)
        }
        return current
      }

      function startPolling(request, intervalMs) {
        var interval = Number(intervalMs)
        scope.start(
          authKeyOf(request.row),
          function () {
            void pollConnectorAuth(request)
          },
          Math.max(1500, (Number.isFinite(interval) && interval > 0 ? interval : 5) * 1000),
        )
      }

      /**
       * 发起授权。四个 `mode` 分支的判据与取值顺序在两屏必须一致：
       * - `device-code`：有设备码，必须轮询；
       * - `oauth`：有会话可查，`authorizeUrl` 为空也算（扫码/确认型），弹层不该说「已打开」；
       * - `manual`：显式只给链接，不轮询；
       * - 其余（老形状）：有链接就给链接，没有就只提示。
       */
      async function authorizeConnector(row) {
        setBusy(itemKey(row.providerId, row.id))
        try {
          var body = await postJson(ROUTES.providerConnectorAction(row.providerId), {
            providerId: row.providerId,
            action: 'authorize',
            id: row.id,
            sessionId: sessionId,
          })
          onAuthorized(row)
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
            startPolling(devRequest, body.interval)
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
            startPolling(request, body.interval)
            return
          }
          if (mode === 'manual') {
            setConnectorAuth({
              row: row,
              phase: 'pending',
              sessionId: '',
              authorizeUrl: textOf(body.authorizeUrl),
              manual: true,
            })
            openExternalUrl(textOf(body.authorizeUrl))
            return
          }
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
          await refresh()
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
      }

      /** 轮询授权会话：判据只看 `done`；成功后刷新域数据让行状态跟上。 */
      async function pollConnectorAuth(request) {
        var key = authKeyOf(request.row)
        try {
          var body = await postJson(ROUTES.providerConnectorAction(request.row.providerId), {
            providerId: request.row.providerId,
            action: 'poll',
            id: request.row.id,
            sessionId: sessionId,
            authorizeSessionId: request.sessionId,
          })
          if (body.done !== true) return
          scope.stop(key)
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
            await refresh()
            return
          }
          setConnectorAuth({
            row: request.row,
            phase: body.expired === true || body.state === 'aborted' ? 'aborted' : 'failed',
            message: textOf(body.message),
          })
        } catch (error) {
          scope.stop(key)
          setConnectorAuth({
            row: request.row,
            phase: 'failed',
            message: messageOf(error),
          })
        }
      }

      /** 取消授权：停轮询、关弹层、通知服务端作废会话。 */
      async function cancelConnectorAuth() {
        var current = getCurrent()
        setConnectorAuth(null)
        if (current === null || current === undefined) return
        scope.stop(authKeyOf(current.row))
        if (textOf(current.sessionId) === '') return
        try {
          await postJson(ROUTES.providerConnectorAction(current.row.providerId), {
            providerId: current.row.providerId,
            action: 'cancel',
            id: current.row.id,
            sessionId: sessionId,
            authorizeSessionId: current.sessionId,
          })
        } catch (error) {
          void error
        }
      }

      /** 需要手填令牌的连接器：先连一次拿到「要填什么」，再弹表单。 */
      async function openConnectorNeedsToken(row) {
        setBusy(itemKey(row.providerId, row.id))
        try {
          var body = await postJson(ROUTES.providerConnectorAction(row.providerId), {
            providerId: row.providerId,
            action: 'connect',
            id: row.id,
            sessionId: sessionId,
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
          await refresh()
        } catch (error) {
          showNotice('连接失败：' + messageOf(error), 'error')
        } finally {
          setBusy(null)
        }
      }

      /** 提交手填令牌：与 OAuth 同一条收尾（granted / failed）。 */
      async function submitConnectorToken(token) {
        var current = getCurrent()
        if (current === null || current === undefined) return
        var row = current.row
        setBusy(itemKey(row.providerId, row.id))
        try {
          var body = await postJson(ROUTES.providerConnectorAction(row.providerId), {
            providerId: row.providerId,
            action: 'connect',
            id: row.id,
            sessionId: sessionId,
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
          await refresh()
        } catch (error) {
          setConnectorAuth({ row: row, phase: 'failed', message: messageOf(error) })
        } finally {
          setBusy(null)
        }
      }

      /**
       * 断开一个已连接的连接器。
       *
       * 与「清除授权」（设置页的 `remove`）不是一回事：`remove` 只删本 provider 的
       * 记录与令牌，宿主里挂着的 MCP 服务不动；`disconnect` 先卸挂载再删令牌，顺序
       * 不能倒——先删令牌再卸挂载，中途失败会留下一条「配置在、令牌没了」的连接，
       * 宿主每次解析都失败，而面板已经显示断开。
       *
       * 服务端对「本来就没挂载」回 `removed:false` 的幂等成功，对「由连接器管理页
       * 持有」的条目回 `CONNECTOR_EXTERNAL`——两种情况都不该被当成失败弹红。
       */
      async function disconnectConnector(row) {
        setBusy(itemKey(row.providerId, row.id))
        try {
          var body = await postJson(ROUTES.providerConnectorAction(row.providerId), {
            providerId: row.providerId,
            action: 'disconnect',
            id: row.id,
            sessionId: sessionId,
          })
          if (body.removed === false) {
            showNotice('该连接器本来就没有挂载，无需断开。')
          } else if (body.applied === false) {
            showNotice('已断开连接器：配置已写入 profile，重启 DSH 后生效。')
          } else {
            showNotice('已断开连接器：其工具随即不可用，需要时须重新授权。')
          }
          await refresh()
        } catch (error) {
          showNotice('断开失败：' + messageOf(error), 'error')
        } finally {
          setBusy(null)
        }
      }

      /**
       * 断开的确认框组装。
       *
       * 断开不可逆（卸挂载 + 删令牌），必须先过二次确认。此前两屏各抄一份、**连注释
       * 都一样**，唯一的差别本该只有「谁来渲染确认框」，抄两份只会让文案与 `action`
       * 标识各自漂——和 `requestUninstallSkill` 是同一个形状，收法也照它。
       *
       * 标题里的名字优先用 `displayName`（用户看到的那行字），缺了退回 `id`：
       * 只报 id 时用户在确认框里认不出自己点的是哪一个。
       */
      function requestDisconnectConnector(row) {
        setConfirm({
          title: '断开连接器',
          body:
            '将卸载「' +
            (textOf(row.displayName) === '' ? textOf(row.id) : textOf(row.displayName)) +
            '」在宿主 MCP 里的挂载并删除本机令牌，需要时须重新授权。',
          confirmLabel: '断开',
          action: 'disconnect-connector',
          run: function () {
            return disconnectConnector(row)
          },
        })
      }

      /**
       * 授权弹层（`ConnectorAuthDialog`）的接线。
       *
       * 这七个属性在会话面板与输入框胶囊里各写了一遍（约 40 行 ×2），**已经分叉过**：
       * 面板的 `onClose` 走 `refreshConnectorDomain()`（它要顺带刷停用表、且不认页签），
       * 胶囊走 `loadDomain('connector')`。差异本身是对的，问题在两份里各自散着三处
       * 「读当前授权 + 判空」——`onPoll` / `onRetry` / `onFallbackToken` 各写一遍，
       * 谁漏一次判空就是一次 `Cannot read properties of null (reading 'row')`。
       *
       * 所以收成一处：差异用 `afterClose` 表达，其余（含 `fallbackToToken` 那张
       * `needs-token` 卡片的三行文案）只有这一份。
       */
      function authDialogProps(request, options) {
        var settings = options === null || options === undefined ? {} : options
        var afterClose = settings.afterClose
        return {
          request: request,
          onPoll: function () {
            // 当前授权经 `getCurrent` 读（调用方的 ref）：`useState` 的值在闭包里是旧的。
            var current = getCurrent()
            if (current !== null && current !== undefined) void pollConnectorAuth(current)
          },
          onCancel: function () {
            void cancelConnectorAuth()
          },
          // 关弹层是**先**把授权状态清掉，再触发刷新：反过来的话刷新里若又开了下一次
          // 授权，会被随后那次 `setConnectorAuth(null)` 一起清掉。
          onClose: function () {
            setConnectorAuth(null)
            if (typeof afterClose === 'function') void afterClose()
            else void refresh()
          },
          onRetry: function () {
            var current = getCurrent()
            if (current !== null && current !== undefined) void authorizeConnector(current.row)
          },
          // 服务不支持自动浏览器 OAuth 时的退路：把同一条弹层翻成手填令牌态。
          onFallbackToken: function () {
            var current = getCurrent()
            if (current === null || current === undefined) return
            setConnectorAuth({
              row: current.row,
              phase: 'needs-token',
              credentialLabel: '访问令牌',
              credentialHelp: '粘贴从服务商获取的访问令牌 / Bearer Token',
              message: '该服务不支持自动浏览器 OAuth，可粘贴已有令牌直接连接。',
            })
          },
          onSubmitToken: function (token) {
            void submitConnectorToken(token)
          },
        }
      }

      return {
        toggleConnector: toggleConnector,
        authorizeConnector: authorizeConnector,
        pollConnectorAuth: pollConnectorAuth,
        cancelConnectorAuth: cancelConnectorAuth,
        openConnectorNeedsToken: openConnectorNeedsToken,
        submitConnectorToken: submitConnectorToken,
        disconnectConnector: disconnectConnector,
        requestDisconnectConnector: requestDisconnectConnector,
        authDialogProps: authDialogProps,
      }
    }

    /**
     * 技能安装 / 卸载：两屏共用一份实现。
     *
     * 这两个动作此前在两屏各写一遍，结果**已经漂了**：
     *   - 工作台无论 force 与否都说「已安装技能」，胶囊会说「已重装」——同一个
     *     重装操作在两处给用户两种说法。
     *   - 卸载成功的提示，工作台报的是真正被删的 `slug`，胶囊报的是市场条目 id
     *     `row.id`；包轴条目两者不同，用户按提示去找目录会找错。
     *
     * 判据收敛到这里：谁被删、算不算重装、失败也要刷新（已安装标记由服务端
     * `listInstalledSkills` 决定，本地猜不出来），只写一次。两屏的差异只有「成功后
     * 怎么刷新」——工作台 `setTick(+1)` 让整块重取，胶囊按域重拉。
     *
     * @param {object} options
     * @param {string} options.sessionId 当前会话 id，直接透传给路由。
     * @param {(key: string|null) => void} options.setBusy 行级忙标记。
     * @param {(text: string, kind?: string) => void} options.showNotice 顶部提示。
     * @param {() => (void|Promise<void>)} options.refresh 成功后与失败后的刷新。
     * @param {(next: object) => void} options.setConfirm 打开二次确认框。
     */
    function createSkillActionKit(options) {
      var opts = options === null || options === undefined ? {} : options
      var sessionId = textOf(opts.sessionId)
      // 四个注入点统一走 `20-utils.js` 的 `optional()`。手写 typeof 三元的代价不是行数，
      // 是漏一处的后果不对称：漏了 `refresh` 归一，调用方拿到的是 `undefined`，
      // 一次 `await refresh()` 就是 TypeError，而正确形态是「没注入就不刷新」。
      var setBusy = optional(opts, 'setBusy')
      var showNotice = optional(opts, 'showNotice')
      var refresh = optional(opts, 'refresh')
      var setConfirm = optional(opts, 'setConfirm')

      /**
       * 技能落盘在 `<projectRoot>/.dsh/skills/<slug>/`，卸载必须按 slug 定位目录。
       * `row.slug` 来自 `listInstalledSkills`，`row.id` 是市场条目 id——多数情况两者
       * 相同，但包轴条目 id 是 packageId，所以优先 slug。安装同理：`installId` 优先。
       */
      function skillIdOf(row) {
        return textOf(row.installId) || textOf(row.id)
      }

      function slugOf(row) {
        return textOf(row.slug) || textOf(row.id)
      }

      async function installSkill(row, force) {
        var reinstall = force === true
        setBusy(itemKey(row.providerId, row.id))
        try {
          await postJson(ROUTES.skillInstall, {
            sessionId: sessionId,
            providerId: row.providerId,
            skillId: skillIdOf(row),
            force: reinstall,
          })
          rememberRecent('skill', row)
          showNotice((reinstall ? '已重装' : '已安装') + '技能 ' + row.id + '。')
        } catch (error) {
          showNotice('安装失败：' + messageOf(error), 'error')
        } finally {
          setBusy(null)
          // 失败也要刷新：服务端可能已经落了一半（例如解压成功但登记失败），
          // 界面不能停留在「未安装」的旧快照上。
          await refresh()
        }
      }

      async function uninstallSkill(row) {
        var slug = slugOf(row)
        setBusy(itemKey(row.providerId, row.id))
        try {
          await postJson(ROUTES.skillUninstall, {
            sessionId: sessionId,
            providerId: row.providerId,
            slug: slug,
          })
          showNotice('已卸载技能 ' + slug + '。')
        } catch (error) {
          showNotice('卸载失败：' + messageOf(error), 'error')
        } finally {
          setBusy(null)
          await refresh()
        }
      }

      return {
        installSkill: installSkill,
        uninstallSkill: uninstallSkill,
        /**
         * 卸载会删掉磁盘上的 `.dsh/skills/<slug>/`，不可撤销，所以先过确认框。
         * 这里只组装请求，真正执行在 `run` 里——用户点「取消」时一个字节都不动。
         *
         * 两屏原先各抄一份（连注释都一样），唯一的差别本该只有「谁来渲染确认框」，
         * 抄两份只会让文案与 `action` 标识各自漂。所以连「目录用 slug 而不是 id」
         * 这条判据也收在这里，与 `uninstallSkill()` 共用同一个 `slugOf()`。
         */
        requestUninstallSkill: function (row) {
          var slug = slugOf(row)
          setConfirm({
            title: '卸载技能',
            body: '将从本机删除技能目录 .dsh/skills/' + slug + '/，需要时须重新安装。',
            confirmLabel: '卸载',
            action: 'uninstall-skill',
            run: function () {
              return uninstallSkill(row)
            },
          })
        },
      }
    }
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

    /**
     * 专家选择：两屏共用一份实现。
     *
     * 同一个动作此前在两屏各写一遍，回执文案与副作用都已经漂了：
     *   - 提示条一处是「已选择 X：下一条消息生效。」，另一处是「已选用 P · X（下一条
     *     消息生效）」——同一件事两种说法，用户在两屏看到的是两个产品的口吻。
     *   - 一屏选完清三域缓存（专家/技能/连接器都要按新库重取），另一屏不清，只把
     *     整块 tick 加一让面板自己重取。
     *   - 一屏在成功后还额外 setTick，另一屏靠 loadPanel 自己刷新。
     *
     * 判据收敛到这里：选中谁、退出怎么退、失败怎么说、成功后怎么刷新，只写一次。
     * 两屏的差异只有「怎么刷新」——工作台 setTick(+1) 让整块重取，胶囊清域缓存。
     *
     * 退出专家（clearExpert）此前也是两屏各一份：工作台的签名收一个从未被真正使用的
     * `row`（只在 catch 里 `void row` 一次），胶囊不收参数；失败文案同写「操作失败」，
     * 与选择失败的「选择失败」对不上同一个动作。参数与话术现在都只写一次。
     *
     * @param {object} options
     * @param {string} options.sessionId 当前会话 id，直接透传给路由。
     * @param {(key: string|null) => void} options.setBusy 行级忙标记。
     * @param {(text: string, kind?: string) => void} options.showNotice 顶部提示。
     * @param {(row: object) => string} [options.labelOf] 提示条里怎么称呼这家库；
     *   默认只报专家名，胶囊会传「库名 · 专家名」。
     * @param {() => (void|Promise<void>)} options.refresh 成功后的刷新。
     */
    function createExpertActionKit(options) {
      var opts = options === null || options === undefined ? {} : options
      var sessionId = textOf(opts.sessionId)
      // 三个空实现型注入点走 `optional()`，与两个 auth kit 同一个归一函数。
      var setBusy = optional(opts, 'setBusy')
      var showNotice = optional(opts, 'showNotice')
      var refresh = optional(opts, 'refresh')
      // `labelOf` 是这里唯一保留手写判据的注入点：它的缺省值带真实逻辑（取 `row.name`），
      // `optional()` 只能表达「缺省返回一个常量」。要换成 `optional()`，得先把「缺省用
      // 专家名」这个决定上提到调用方，那属于语义改动，不混进注入点归一这一刀。
      var fallbackLabel = function (row) {
        return textOf(row && row.name) || textOf(row && row.displayName) || textOf(row && row.id)
      }
      var labelOf =
        typeof opts.labelOf === 'function'
          ? function (row) {
              var label = textOf(opts.labelOf(row))
              // 装配层可能包一层动态 ref；注入值暂时为空时仍要报专家名，
              // 不能把提示条写成「已选择 undefined」。
              return label === '' ? fallbackLabel(row) : label
            }
          : fallbackLabel

      /**
       * 选中专家。providerId 必须跟着走：同一个专家 id 在两家的库里是两个专家，
       * 只发 expertId 会让服务端按当前活跃集猜，切库后就选错了。
       */
      async function pickExpert(row) {
        setBusy(itemKey(row.providerId, row.id))
        try {
          await postJson(ROUTES.select, {
            sessionId: sessionId,
            expertId: row.id,
            providerId: row.providerId,
          })
          rememberRecent('expert', row)
          showNotice('已选择 ' + labelOf(row) + '：下一条消息生效。')
          await refresh()
        } catch (error) {
          showNotice('选择失败：' + messageOf(error), 'error')
        } finally {
          setBusy(null)
        }
      }

      /**
       * 退出当前专家，恢复默认助手。
       *
       * 不收 `row`：这里退的是「本会话选中的那个专家」，不是「列表里的这一行」——
       * 旧实现在工作台收了 `row` 却只在 catch 里 `void row` 一次，是个纯摆设参数。
       */
      async function clearExpert() {
        try {
          await postJson(ROUTES.off, { sessionId: sessionId })
          showNotice('已退出当前专家，恢复默认助手。')
          await refresh()
        } catch (error) {
          showNotice('退出失败：' + messageOf(error), 'error')
        }
      }

      return { pickExpert: pickExpert, clearExpert: clearExpert }
    }
    // ── 图标 ──────────────────────────────────────────────────────────────────

    function svg(paths, size) {
      var box = size === undefined ? 14 : size
      return h(
        'svg',
        {
          viewBox: '0 0 16 16',
          width: box,
          height: box,
          fill: 'none',
          'aria-hidden': 'true',
          focusable: 'false',
        },
        paths,
      )
    }

    function strokePath(d, extra) {
      var attrs = {
        d: d,
        stroke: 'currentColor',
        'stroke-width': 1.5,
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
      }
      var keys = Object.keys(extra === undefined ? {} : extra)
      for (var index = 0; index < keys.length; index += 1) attrs[keys[index]] = extra[keys[index]]
      return h('path', attrs)
    }

    function personIcon(size) {
      return svg(
        [
          strokePath('M8 7.6a2.8 2.8 0 1 0 0-5.6 2.8 2.8 0 0 0 0 5.6Z'),
          strokePath('M3.2 13.6a4.8 4.8 0 0 1 9.6 0'),
        ],
        size,
      )
    }

    function boltIcon(size) {
      return svg([strokePath('M8.6 1.8 4 8.6h3.6L7 14.2l5.4-7H8.9l-.3-5.4Z')], size)
    }

    function plugIcon(size) {
      return svg(
        [
          strokePath(
            'M6 2.2v3M10 2.2v3M4 5h8v2.8A3.8 3.8 0 0 1 8.2 11.6h-.4A3.8 3.8 0 0 1 4 7.8V5Z',
          ),
          strokePath('M8 11.6v2.2'),
        ],
        size,
      )
    }

    /** 通用兜底图标：未知 kind 用它。记忆能力已从前端下线，它不再代表任何域。 */
    function memoryIcon(size) {
      return svg(
        [
          h('circle', { cx: 8, cy: 8, r: 5.6, stroke: 'currentColor', 'stroke-width': 1.35 }),
          strokePath('M8 4.8v3.4l2.2 1.4'),
        ],
        size,
      )
    }

    function searchIcon(size) {
      return svg(
        [
          h('circle', { cx: 7, cy: 7, r: 4.4, stroke: 'currentColor', 'stroke-width': 1.4 }),
          strokePath('M10.4 10.4l3.2 3.2'),
        ],
        size,
      )
    }

    function closeIcon(size) {
      return svg([strokePath('M4 4l8 8M12 4l-8 8', { 'stroke-width': 1.7 })], size)
    }

    function chevronIcon(size) {
      return svg([strokePath('M6.4 3.6 10.4 8l-4 4.4', { 'stroke-width': 1.8 })], size)
    }

    function gridIcon(size) {
      return svg(
        [
          h('rect', {
            x: 2.4,
            y: 2.4,
            width: 4.6,
            height: 4.6,
            rx: 1.2,
            stroke: 'currentColor',
            'stroke-width': 1.35,
          }),
          h('rect', {
            x: 9,
            y: 2.4,
            width: 4.6,
            height: 4.6,
            rx: 1.2,
            stroke: 'currentColor',
            'stroke-width': 1.35,
          }),
          h('rect', {
            x: 2.4,
            y: 9,
            width: 4.6,
            height: 4.6,
            rx: 1.2,
            stroke: 'currentColor',
            'stroke-width': 1.35,
          }),
          h('rect', {
            x: 9,
            y: 9,
            width: 4.6,
            height: 4.6,
            rx: 1.2,
            stroke: 'currentColor',
            'stroke-width': 1.35,
          }),
        ],
        size,
      )
    }

    function kindIcon(kind, size) {
      if (kind === 'expert') return personIcon(size)
      if (kind === 'skill') return boltIcon(size)
      if (kind === 'connector') return plugIcon(size)
      return memoryIcon(size)
    }

    // ── 基础组件 ──────────────────────────────────────────────────────────────

    /**
     * 状态徽标。`title` / `role` / `aria-busy` 要能透传——`unsupported` 条目的原因
     * （「CLI 命令行套件（无 MCP 端点）」）与「授权中」的忙态都挂在这三处上。
     * 之前只认 `kind` 与 `children`，传进来的 `title` 被静默丢弃，鼠标悬停看不到原因。
     */
    function Tag(props) {
      var attrs = {
        className: 'bz-tag',
        'data-kind': props.kind === undefined ? 'info' : props.kind,
      }
      if (typeof props.title === 'string' && props.title !== '') attrs.title = props.title
      if (typeof props.role === 'string' && props.role !== '') attrs.role = props.role
      if (props.busy === true) {
        attrs['aria-busy'] = 'true'
        if (attrs.role === undefined) attrs.role = 'status'
      }
      return h('span', attrs, props.children)
    }

    /**
     * 连接器一行的状态标签：`connectorActionPlan()` 给什么就显示什么，不做二次判定。
     *
     * `busy` 只在 `kind === 'loading'` 时给——`Tag` 会把它翻成 `aria-busy="true"` 与
     * `role="status"`，读屏才知道这一行正在等上游。抽之前只有设置页传了这一项。
     */
    function connectorStateTag(plan) {
      return h(
        Tag,
        {
          key: 'state',
          kind: plan.tag.kind,
          title: plan.tag.title,
          busy: plan.tag.kind === 'loading',
        },
        plan.tag.text,
      )
    }

    /**
     * 把 `connectorActionPlan()` 给的 action 描述摆成 `button` 节点。
     *
     * 抽之前的形态是「一份判定 + 两个各自组装的渲染器」，而这两份组装已经分叉：
     * 设置页只认三个 `data`（`connect-connector` / `authorize-connector` / `revoke`），
     * 会话面板认五个；`aria-pressed` 只有会话面板挂；`busyLabel` 只有会话面板用；
     * `onClick` 一层包一层只在设置页有。于是同一份 plan 过两个渲染器会得到两种结果，
     * 而任一侧给 plan 加一个新 `data`，另一侧会 `continue` 静默丢按钮、不报错。
     *
     * 现在只剩这一处组装：
     *   - `handlers` 由调用方显式给（两屏的 props 名字不同，但键就是 `data` 语义名）。
     *   - 缺 handler **不静默**：跳过并把 `data` 记进 `missing`，调用方可以断言，
     *     `test/connector-action-buttons.test.mjs` 就是拿它做反向控制的。
     *   - `onClick` 一律包一层并把 `options.target` 传进去：会话面板的 handler 已经
     *     闭包住了 row、忽略实参，设置页的 handler 需要实参——同一层包法两边都对。
     *   - `data-toggle-connector` 用 `options.rowId`（裸 id），其余用 `options.keyOf(target)`
     *     （`providerId:id`）：停用开关是「一行一个开关」，两屏的 e2e 用同一个选择器驱动。
     */
    function connectorActionButtons(plan, options) {
      var opts = options === undefined || options === null ? {} : options
      var handlers = opts.handlers === undefined || opts.handlers === null ? {} : opts.handlers
      var target = opts.target
      var busy = opts.busy === true
      var sessionDisabled = opts.sessionDisabled === true
      var nodes = []
      var missing = []
      for (var index = 0; index < plan.actions.length; index += 1) {
        var action = plan.actions[index]
        var handler = handlers[action.data]
        if (typeof handler !== 'function') {
          missing.push(action.data)
          continue
        }
        var attrs = {
          key: action.key,
          type: 'button',
          className:
            'bz-btn bz-btn--sm' +
            (action.kind === 'primary' ? ' bz-btn--primary' : '') +
            (action.kind === 'danger' ? ' bz-btn--danger' : ''),
          disabled: action.disabled === true,
          'aria-disabled': action.disabled === true ? 'true' : 'false',
          onClick: (function (fn, row) {
            return function () {
              fn(row)
            }
          })(handler, target),
        }
        attrs['data-' + action.data] =
          action.data === 'toggle-connector' ? opts.rowId : opts.keyOf(target)
        // 停用/启用是同一个开关的两个方向，光看文案读屏分不出当前态：
        // 按下 = 已启用，与 DESIGN.md 的连接器条目两行一致。
        if (action.data === 'toggle-connector') {
          attrs['aria-pressed'] = sessionDisabled === true ? 'false' : 'true'
        }
        nodes.push(h('button', attrs, busy === true ? action.busyLabel : action.label))
      }
      return { nodes: nodes, missing: missing }
    }

    /**
     * 一个字段：标签 + 值 + 说明。`invalid` 时挂 `aria-invalid` 与锚定说明 id，
     * 让「错在哪 / 怎么改」被读屏念出来，而不是只靠红边。
     */
    function Field(props) {
      var errorId = props.errorId === undefined ? null : props.errorId
      return h(
        'div',
        { className: 'bz-field' + (props.invalid === true ? ' bz-field--invalid' : '') },
        h(
          'div',
          { className: 'bz-field-label', id: props.labelId === undefined ? null : props.labelId },
          props.label,
          props.labelTag === undefined || props.labelTag === null ? null : props.labelTag,
        ),
        h('div', { className: 'bz-field-value' }, props.children),
        props.hint === undefined || props.hint === null
          ? null
          : h(
              'p',
              {
                className:
                  'bz-field-hint' + (props.invalid === true ? ' bz-field-hint--error' : ''),
                id: errorId,
              },
              props.hint,
            ),
      )
    }

    function StateBlock(props) {
      var error = props.kind === 'error'
      var loading = props.kind === 'loading'
      var attrs = {
        className:
          'bz-state-block' +
          (error ? ' bz-state-block--error' : loading ? ' bz-state-block--loading' : ''),
        role: error ? 'alert' : 'status',
      }
      if (loading === true) attrs['aria-busy'] = 'true'
      return h('div', attrs, h('b', null, props.title), props.children)
    }

    function Skeleton(props) {
      var widths = props.widths === undefined ? ['w80', 'w60', 'w80'] : props.widths
      var rows = []
      for (var index = 0; index < widths.length; index += 1) {
        rows.push(
          h('div', { key: 'skel-' + index, className: 'bz-skel bz-skel--' + widths[index] }),
        )
      }
      return h('div', { 'aria-hidden': 'true' }, rows)
    }

    function Notice(props) {
      var message = props.notice
      if (message === null || message === undefined || message.text === '') return null
      return h(
        'p',
        {
          className: 'bz-toast',
          'data-kind': message.kind === 'error' ? 'error' : 'ok',
          role: 'status',
        },
        message.text,
      )
    }

    /**
     * 所有 `.bz-confirm` 类遮罩的唯一挂载点：必须挂到 body，和 `.bz-popover-portal`
     * 处于同一层叠上下文，`z-index:2030` 才能压过弹层的 `2010`。留在会话/设置面板
     * 内部时，父级的 transform / overflow 会先造出一个局部层叠上下文，数值再高也没用。
     */
    function mountBodyOverlay(node) {
      if (
        typeof createPortal === 'function' &&
        typeof document !== 'undefined' &&
        document !== null &&
        document.body !== null &&
        document.body !== undefined
      ) {
        try {
          return createPortal(node, document.body)
        } catch {
          return node
        }
      }
      return node
    }

    function ConfirmDialog(props) {
      var request = props.request
      if (request === null || request === undefined) return null
      var dialog = h(
        'div',
        {
          className: 'bz-confirm',
          role: 'presentation',
          onMouseDown: function (event) {
            if (event.target === event.currentTarget) props.onCancel()
          },
        },
        h(
          'div',
          {
            className: 'bz-confirm__box',
            role: 'dialog',
            'aria-modal': 'true',
            'aria-label': request.title,
          },
          h('h4', { className: 'bz-confirm__title' }, request.title),
          h('p', { className: 'bz-confirm__body' }, request.body),
          h(
            'div',
            { className: 'bz-confirm__actions' },
            h('button', { type: 'button', className: 'bz-btn', onClick: props.onCancel }, '取消'),
            h(
              'button',
              {
                type: 'button',
                className: 'bz-btn bz-btn--danger',
                'data-confirm': request.action,
                onClick: props.onConfirm,
              },
              request.confirmLabel,
            ),
          ),
        ),
      )
      // 确认框必须和快捷弹层一样挂到 body：面板内部常带 overflow/transform 产生的
      // 独立层叠上下文，留在面板里时 z-index 再高也压不过 body 上的弹层。挂到同一层后
      // 由 `bz-confirm` 的 z-index 决定层级，断开连接器这类二次确认才不会被遮住。
      return mountBodyOverlay(dialog)
    }

    /**
     * 二次确认框的挂载点：`ConfirmDialog` 的「取消 / 确认」两个回调只写一处。
     *
     * 抽之前这段在三个屏（`50-settings.js:1105`、`70-session-panel.js:1092`、
     * `80-picker-and-composer.js:1504`）里逐字重复，十二行里只有 `request` 的来源不同。
     * 它不该被抄三份，因为里面藏着两条容易改坏的顺序：
     *
     * 1. **先关框、再执行**。反过来会让 `run()` 里的 `setConfirm(...)`（例如连接器授权
     *    失败后要改弹令牌框）先写入，随后被这一句 `setConfirm(null)` 清掉——用户看到
     *    确认框消失、什么也没发生，也没有任何报错。
     * 2. **`run` 可能是缺失或非函数**。`setConfirm(...)` 的调用方都传了 `run`，但它是
     *    跨 fragment 的记录对象，运行期拼错一个字母就变成一个空确认框；这里判 `typeof`
     *    之后什么都不做，而不是抛 `request.run is not a function` 把整屏 React 树带崩。
     *
     * 返回值可能是 `null`（`request` 为空时 `ConfirmDialog` 自己不渲染），调用方直接把它
     * 放进 `h(...)` 的子节点列表即可——React 会忽略 `null` 子节点。
     */
    function openConfirmDialog(confirmRequest, setConfirm) {
      return h(ConfirmDialog, {
        request: confirmRequest,
        onCancel: function () {
          setConfirm(null)
        },
        onConfirm: function () {
          var request = confirmRequest
          setConfirm(null)
          if (request === null || request === undefined) return
          if (typeof request.run === 'function') void request.run()
        },
      })
    }

    /** 会话面板与完整工作台共用的就地一键认证卡片（纯展示，无 Hook）。 */
    function InlineAuthBox(props) {
      var providerId = textOf(props.providerId)
      var providerName = textOf(props.providerName) || providerId
      var authState =
        props.authState === undefined || props.authState === null ? null : props.authState
      if (authState !== null && textOf(authState.loginId) !== '') {
        return h(
          'div',
          { className: 'bz-active', role: 'status' },
          h('b', null, providerName + ' · 等待浏览器完成认证'),
          h(
            'p',
            { className: 'bz-note' },
            '已在浏览器打开认证页，请在网页确认授权后自动生效（loginId ' +
              authState.loginId +
              '）。',
          ),
          textOf(authState.url) === ''
            ? null
            : h(
                'p',
                null,
                h(
                  'a',
                  {
                    className: 'bz-mono',
                    href: authState.url,
                    target: '_blank',
                    rel: 'noreferrer noopener',
                  },
                  authState.url,
                ),
              ),
          h(
            'div',
            { className: 'bz-row' },
            h(
              'button',
              {
                type: 'button',
                className: 'bz-btn bz-btn--primary bz-btn--sm',
                'data-inline-poll': providerId,
                onClick: function () {
                  if (typeof props.onPoll === 'function') props.onPoll()
                },
              },
              '我已完成',
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'bz-btn bz-btn--sm',
                'data-inline-cancel': providerId,
                onClick: function () {
                  if (typeof props.onCancel === 'function') props.onCancel()
                },
              },
              '取消',
            ),
          ),
        )
      }
      var busy = authState !== null && authState.busy === true
      return h(
        StateBlock,
        { kind: 'error', title: providerName + ' 尚未完成市场认证' },
        h(
          'p',
          { className: 'bz-note' },
          textOf(props.message) === ''
            ? '尚未完成市场认证，请点击「立即登录认证」完成网页授权（单凭证独立存储）。'
            : props.message,
        ),
        h(
          'div',
          { className: 'bz-row', style: { marginTop: '8px' } },
          h(
            'button',
            {
              type: 'button',
              className: 'bz-btn bz-btn--primary bz-btn--sm',
              'data-inline-login': providerId,
              disabled: busy,
              onClick: function () {
                if (typeof props.onStart === 'function') props.onStart()
              },
            },
            busy ? '正在拉起认证…' : '立即登录认证',
          ),
          typeof props.onRetry === 'function'
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'bz-btn bz-btn--sm',
                  'data-inline-retry': providerId,
                  onClick: function () {
                    props.onRetry()
                  },
                },
                '刷新状态',
              )
            : null,
        ),
      )
    }

    /**
     * 连接器授权弹层（纯展示，无 hook）。
     *
     * 一个连接器一次授权的完整生命周期都在这里呈现：发起（给出可点的授权链接）、
     * 等待（轮询由宿主组件的 interval 驱动，「我已完成授权」只是手动补一次轮询）、
     * 成功（说明挂载到了哪）、需要手填令牌、失败/中断（给出原因与重试入口）。
     * 遮罩刻意不做「点空白处关闭」：授权做到一半把流程状态丢掉，比多按一下「取消」
     * 更伤——所以关闭必须显式走按钮。
     */
    function ConnectorAuthDialog(props) {
      // hook 必须在函数顶层：本组件用「分支里放不同 body」而不是「提前 return null」
      // 来表达「没有请求就不渲染」，否则 useRef/useState 会落在条件 return 后面（hook-order 用例守着这条）。
      var tokenInputRef = React.useRef(null)
      var copiedPair = React.useState(false)
      var copied = copiedPair[0]
      var setCopied = copiedPair[1]
      var request = props.request
      if (request === null || request === undefined) return null
      var phase = textOf(request.phase)
      var row = request.row
      var name =
        row === undefined || row === null
          ? '连接器'
          : textOf(row.qualifiedName) ||
            textOf(row.name) ||
            textOf(row.displayName) ||
            textOf(row.id)
      var url = textOf(request.authorizeUrl)
      var userCode = textOf(request.userCode)
      var message = textOf(request.message)
      var credentialLabel = textOf(request.credentialLabel)
      var credentialHelp = textOf(request.credentialHelp)
      var close = function () {
        if (typeof props.onClose === 'function') props.onClose()
      }
      var cancel = function () {
        if (typeof props.onCancel === 'function') props.onCancel()
      }
      var retry = function () {
        if (typeof props.onRetry === 'function') props.onRetry()
      }
      var submitToken = function () {
        if (typeof props.onSubmitToken !== 'function') return
        var input = tokenInputRef.current
        props.onSubmitToken(input === null || input === undefined ? '' : input.value)
      }
      var copyUserCode = function () {
        if (userCode === '') return
        void copyText(userCode).then(function (ok) {
          if (ok === true) {
            setCopied(true)
            setTimeout(function () {
              setCopied(false)
            }, 2000)
          }
        })
      }
      // 分支里各自给 body 赋值；else 兜底是 failed/aborted/未知——不存在
      // 「body 未赋值」的路径，所以这里不做初始化（no-useless-assignment）。
      var body
      if (phase === 'device-code') {
        body = [
          h(
            'p',
            { className: 'bz-note' },
            '请打开授权页并输入下方一次性授权码完成授权（无需回调地址）。完成后本弹层会自动连接。',
          ),
          userCode === ''
            ? null
            : h(
                'div',
                {
                  className: 'bz-row',
                  style: {
                    alignItems: 'center',
                    gap: '8px',
                    padding: '8px 10px',
                    marginBottom: '8px',
                    borderRadius: '6px',
                    border: '1px solid var(--bz-border)',
                    background: 'var(--bz-bg-alt)',
                  },
                },
                h(
                  'code',
                  {
                    className: 'bz-mono',
                    'data-connector-user-code': textOf(
                      row === undefined || row === null ? '' : row.id,
                    ),
                    style: { fontSize: '18px', fontWeight: 700, letterSpacing: '2px' },
                  },
                  userCode,
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'bz-btn bz-btn--sm',
                    'data-connector-copy-code': textOf(
                      row === undefined || row === null ? '' : row.id,
                    ),
                    onClick: copyUserCode,
                  },
                  copied === true ? '已复制' : '复制授权码',
                ),
              ),
          url === ''
            ? null
            : h(
                'p',
                { className: 'bz-confirm__link' },
                h('a', { href: url, target: '_blank', rel: 'noreferrer noopener' }, url),
              ),
          h(
            'div',
            { className: 'bz-row' },
            h(
              'button',
              {
                type: 'button',
                className: 'bz-btn bz-btn--primary bz-btn--sm',
                'data-connector-poll': textOf(row === undefined || row === null ? '' : row.id),
                onClick: function () {
                  if (typeof props.onPoll === 'function') props.onPoll()
                },
              },
              '我已完成授权',
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'bz-btn bz-btn--sm',
                'data-connector-cancel': textOf(row === undefined || row === null ? '' : row.id),
                onClick: cancel,
              },
              '取消',
            ),
          ),
        ]
      } else if (phase === 'pending') {
        var manualMode = request.manual === true
        body = [
          h(
            'p',
            { className: 'bz-note' },
            manualMode
              ? '已在浏览器打开授权页。完成授权后点「我已完成授权」即可；豆包侧没有可自动轮询的会话。'
              : '已在浏览器打开授权页。完成授权后本弹层会自动更新；若浏览器没有自动弹出，请点下面的链接。',
          ),
          url === ''
            ? null
            : h(
                'p',
                { className: 'bz-confirm__link' },
                h('a', { href: url, target: '_blank', rel: 'noreferrer noopener' }, url),
              ),
          h(
            'div',
            { className: 'bz-row' },
            h(
              'button',
              {
                type: 'button',
                className: 'bz-btn bz-btn--primary bz-btn--sm',
                'data-connector-poll': textOf(row === undefined || row === null ? '' : row.id),
                onClick: function () {
                  if (typeof props.onPoll === 'function') props.onPoll()
                },
              },
              '我已完成授权',
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'bz-btn bz-btn--sm',
                'data-connector-cancel': textOf(row === undefined || row === null ? '' : row.id),
                onClick: cancel,
              },
              '取消',
            ),
          ),
        ]
      } else if (phase === 'granted') {
        var applied = request.applied !== false
        body = [
          h('p', { className: 'bz-note' }, message === '' ? '已连接。' : message),
          textOf(request.serverName) === ''
            ? null
            : h('p', { className: 'bz-note' }, 'MCP 服务名：' + textOf(request.serverName) + '。'),
          applied === true
            ? h('p', { className: 'bz-note' }, '连接器已挂进当前会话。')
            : request.providerSide === true
              ? h(
                  'p',
                  { className: 'bz-note bz-confirm__hint' },
                  '该连接器在豆包侧生效，本机没有挂载 MCP server，因此本会话里看不到它的工具。',
                )
              : h(
                  'p',
                  { className: 'bz-note bz-confirm__hint' },
                  '配置已写入 profile，重启 DSH 后生效。',
                ),
          h(
            'div',
            { className: 'bz-row' },
            h(
              'button',
              {
                type: 'button',
                className: 'bz-btn bz-btn--primary bz-btn--sm',
                'data-connector-close': textOf(row === undefined || row === null ? '' : row.id),
                onClick: close,
              },
              '完成',
            ),
          ),
        ]
      } else if (phase === 'needs-token') {
        body = [
          message === '' ? null : h('p', { className: 'bz-note' }, message),
          h(
            'p',
            null,
            h(
              'label',
              { htmlFor: 'bz-connector-token-input' },
              credentialLabel === '' ? '访问令牌' : credentialLabel,
            ),
            // 必填不是「颜色深一点」而是可判定的语义：读屏要念出 required，
            // 视觉侧用同一行文字，两者不靠颜色互相替代（DESIGN.md 的凭据输入框行）。
            h('span', { className: 'bz-field__required' }, '必填'),
          ),
          h('input', {
            id: 'bz-connector-token-input',
            ref: tokenInputRef,
            type: 'password',
            className: 'bz-input bz-confirm__input',
            placeholder: credentialHelp === '' ? '粘贴连接器要求的访问令牌' : credentialHelp,
            autoComplete: 'off',
            required: true,
            'aria-required': 'true',
            'aria-describedby': 'bz-connector-token-help',
          }),
          // 说明文案必须带 id 并被 aria-describedby 指向，否则「为什么需要它」只对
          // 看得见的人存在。没有说明时也保留节点：空描述比悬空引用安全。
          h(
            'p',
            { id: 'bz-connector-token-help', className: 'bz-note' },
            credentialHelp === ''
              ? '该连接器需要你手动粘贴访问令牌，令牌只保存在本机凭据库。'
              : credentialHelp,
          ),
          h(
            'div',
            { className: 'bz-row' },
            h(
              'button',
              {
                type: 'button',
                className: 'bz-btn bz-btn--primary bz-btn--sm',
                'data-connector-token-submit': textOf(
                  row === undefined || row === null ? '' : row.id,
                ),
                onClick: submitToken,
              },
              '保存并连接',
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'bz-btn bz-btn--sm',
                'data-connector-cancel': textOf(row === undefined || row === null ? '' : row.id),
                onClick: cancel,
              },
              '取消',
            ),
          ),
        ]
      } else {
        // failed / aborted / 未知：给出原因与重试入口；若支持手动令牌降级，增加「改用手动令牌连接」主按钮。
        var allowTokenFallback = request.fallbackToToken === true
        body = [
          h(
            'p',
            { className: 'bz-note', role: 'alert' },
            message === '' ? '授权未完成。' : message,
          ),
          h(
            'div',
            { className: 'bz-row' },
            allowTokenFallback
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'bz-btn bz-btn--primary bz-btn--sm',
                    'data-connector-fallback-token': textOf(
                      row === undefined || row === null ? '' : row.id,
                    ),
                    onClick: function () {
                      if (typeof props.onFallbackToken === 'function') props.onFallbackToken()
                    },
                  },
                  '改用手动令牌连接',
                )
              : null,
            h(
              'button',
              {
                type: 'button',
                className: allowTokenFallback
                  ? 'bz-btn bz-btn--sm'
                  : 'bz-btn bz-btn--primary bz-btn--sm',
                'data-connector-retry': textOf(row === undefined || row === null ? '' : row.id),
                onClick: retry,
              },
              '重新发起',
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'bz-btn bz-btn--sm',
                'data-connector-cancel': textOf(row === undefined || row === null ? '' : row.id),
                onClick: cancel,
              },
              '关闭',
            ),
          ),
        ]
      }
      var title =
        phase === 'granted'
          ? name + ' · 已连接'
          : phase === 'needs-token'
            ? name + ' · 填写凭据'
            : phase === 'failed' || phase === 'aborted'
              ? name + ' · 授权未完成'
              : name + ' · 等待授权'
      return mountBodyOverlay(
        h(
          'div',
          {
            className: 'bz-confirm',
            role: 'presentation',
            onMouseDown: function (event) {
              void event
            },
          },
          h(
            'div',
            {
              className: 'bz-confirm__box bz-confirm__box--wide',
              role: 'dialog',
              'aria-modal': 'true',
            },
            h('h3', { className: 'bz-confirm__title' }, title),
            h('div', { className: 'bz-confirm__body' }, body),
          ),
        ),
      )
    }

    // ── 能力域判定（契约字段的唯一解读点）────────────────────────────────────
    function declares(capabilities, domain) {
      return (
        capabilities !== null && typeof capabilities === 'object' && capabilities[domain] === true
      )
    }

    /**
     * provider 级自定义动作（契约里的 `actions`，投影后是键名数组）。
     *
     * 有的库没有 account 域（豆包就不声明：它不用宿主的凭据体系），但确实需要一个
     * 「打开浏览器把登录态拿回来」的入口。这类登录走 `actions.login`，不是账号域，
     * 所以判定必须看动作表而不是 capabilities —— 否则界面会以「未声明账号能力」为由
     * 把唯一的登录入口藏起来，用户永远拿不到需要登录态的专家列表。
     */
    function hasProviderAction(provider, name) {
      if (provider === null || typeof provider !== 'object') return false
      var actions = provider.actions
      if (!Array.isArray(actions)) return false
      return actions.indexOf(name) !== -1
    }

    /** 在 provider 列表里按 id 找一条；找不到返 null（调用方一律按「没有这个库」处理）。 */
    function providerById(items, providerId) {
      if (!Array.isArray(items)) return null
      for (var index = 0; index < items.length; index += 1) {
        if (items[index] !== null && items[index].id === providerId) return items[index]
      }
      return null
    }

    // ── 屏 A：设置页 ──────────────────────────────────────────────────────────

    function paneOf(panes, providerId) {
      var pane = panes[providerId]
      if (pane !== undefined) return pane
      return { phase: 'loading', status: null, accounts: null, connectors: null, message: null }
    }

    function uiOf(ui, providerId) {
      var state = ui[providerId]
      if (state !== undefined) return state
      return { busy: null, notice: null }
    }

    /** 屏 A 的单凭证市场认证块：未认证 / 等待授权 / 已认证（独立存储，无需多账号或区域选择）。 */
    /**
     * 没有 account 域、但有 `login` 动作的 provider 的登录块（豆包）。
     *
     * 与 AccountBlock 的区别：这类库不用宿主的凭据体系，登录态由 provider 自己存进自己的
     * vault，所以没有「账号列表 / 退出登录 / 刷新凭证」这些概念，只有一件事——拉起浏览器、
     * 把 cookie 拿回来。动作是同步阻塞的（最长 5 分钟），没有 loginId 可轮询，因此这里
     * 只表达「正在进行」与「可以开始」两态。
     */
    function ProviderLoginBlock(props) {
      var provider = props.provider
      var status = props.status
      var ui = props.ui
      var busy = ui.busy === 'login'
      var credential = status === null ? null : status.credential
      var source = credential === null || credential === undefined ? '' : textOf(credential.source)
      var hostOwned = source !== 'connector-missing'
      var rows = [
        h(
          Field,
          {
            key: 'state',
            label: '登录方式',
            hint: '该专家库用自己的登录态，不占用宿主凭据；登录结果单独存放，不与其他插件共用。',
          },
          h(Tag, { kind: hostOwned ? 'muted' : 'info' }, '库内浏览器登录'),
        ),
        h(
          Field,
          {
            key: 'login-action',
            label: '操作',
            hint: busy
              ? '浏览器窗口已打开：请在其中完成扫码或授权。完成后本页会自动刷新，不要关闭窗口。'
              : '点击后自动拉起浏览器打开登录页；登录成功后自动保存，最长等待 5 分钟。',
          },
          h(
            'button',
            {
              type: 'button',
              className: 'bz-btn bz-btn--primary bz-btn--sm',
              'data-provider-login': provider.id,
              disabled: busy,
              'aria-disabled': busy ? 'true' : 'false',
              onClick: function () {
                props.onLogin()
              },
            },
            busy ? '正在等待浏览器登录…' : '打开浏览器登录',
          ),
          busy ? h(Tag, { kind: 'muted' }, '等待中') : null,
        ),
      ]
      if (busy === true) {
        rows.push(
          h(
            'div',
            { key: 'busy', className: 'bz-active' },
            h(
              'p',
              { className: 'bz-note' },
              '正在读取浏览器登录结果：拿到登录态后会自动保存并刷新专家列表。',
            ),
          ),
        )
      }
      return h('div', null, rows)
    }

    function AccountBlock(props) {
      var provider = props.provider
      var status = props.status
      var accounts = props.accounts
      var ui = props.ui
      var accountDeclared = declares(provider.capabilities, 'account') === true
      var loginAction = hasProviderAction(provider, 'login')
      if (accountDeclared !== true && loginAction !== true) {
        return h(
          StateBlock,
          { kind: 'empty', title: '未声明账号能力' },
          h(
            'p',
            { className: 'bz-note' },
            '该 provider 未声明 account 能力：这里不渲染登录入口，调用该域返回 BAZAAR_CAPABILITY_UNDECLARED。',
          ),
        )
      }
      if (accountDeclared !== true) {
        return h(ProviderLoginBlock, {
          provider: provider,
          status: status,
          ui: ui,
          onLogin: props.onLogin,
        })
      }
      if (accounts === null || accounts.phase === 'loading') {
        return h(
          StateBlock,
          { kind: 'loading', title: '正在读取认证状态…' },
          h(Skeleton, { widths: ['w60', 'w40'] }),
        )
      }
      if (accounts.phase === 'error') {
        return h(
          StateBlock,
          { kind: 'error', title: '认证状态读取失败' },
          h('p', { className: 'bz-note' }, accounts.message),
          h(
            'button',
            {
              type: 'button',
              className: 'bz-btn bz-btn--primary bz-btn--sm',
              'data-retry': 'accounts-' + provider.id,
              onClick: function () {
                props.onRetry()
              },
            },
            '重试',
          ),
        )
      }
      var items = Array.isArray(accounts.items) ? accounts.items : []
      var credential = status === null ? null : status.credential
      var credSource =
        credential === null || credential === undefined ? '' : textOf(credential.source)
      var webAuthSupported = credSource === 'token-required' || credSource === 'provider-accounts'
      // 有的库根本不用宿主凭据（豆包把登录态存在自己的 vault 里，注册时也不给
      // credentialRef），注册层因此回 source='connector-missing'。这不是「配错了」，
      // 是「不适用」——把它染成红色「未配置」会让人以为要手动填 token，而实际该走
      // 库自己的登录入口。中性化只影响配色与文案，不改变任何能力判定。
      var hostCredentialNA = credSource === 'connector-missing'
      var configured =
        credential === null || credential === undefined || webAuthSupported || hostCredentialNA
          ? true
          : credential.configured === true
      var login = ui.login
      var rows = []
      if (items.length > 0) {
        var account = items[0]
        var tokenDead = account.expired === true && account.usable === false
        rows.push(
          h(
            Field,
            {
              key: 'logged',
              label: '认证状态',
              hint: '市场访问凭证独立存储在当前 Provider 专属目录，不依赖其他插件。',
            },
            h(Tag, { kind: tokenDead ? 'warn' : 'ok' }, tokenDead ? '凭证已过期' : '已认证'),
            h(Tag, { kind: 'readonly' }, '只读'),
          ),
          h(
            Field,
            { key: 'expiry', label: '凭证有效期' },
            h(
              'span',
              { className: 'bz-val bz-mono' },
              account.expired === true
                ? account.hasRefreshToken === true
                  ? '即将自动续期'
                  : '访问凭证已过期，请重新登录认证'
                : '到期 ' + fmtTime(account.expiresAt),
            ),
          ),
          h(
            Field,
            {
              key: 'logout',
              label: '操作',
              hint: '重新认证将自动覆盖旧凭证；退出登录会二次确认。',
            },
            account.hasRefreshToken === true
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'bz-btn bz-btn--sm',
                    'data-refresh-account': provider.id,
                    disabled: ui.busy === 'refresh',
                    onClick: function () {
                      if (typeof props.onRefresh === 'function') props.onRefresh(account)
                    },
                  },
                  ui.busy === 'refresh' ? '刷新中…' : '刷新凭证',
                )
              : null,
            h(
              'button',
              {
                type: 'button',
                className: 'bz-btn bz-btn--danger bz-btn--sm',
                'data-logout': provider.id,
                onClick: function () {
                  props.onLogout(account)
                },
              },
              '退出登录',
            ),
            h(Tag, { kind: 'danger' }, '危险'),
          ),
        )
        return h('div', null, rows)
      }
      rows.push(
        h(
          Field,
          {
            key: 'state',
            label: '认证状态',
            hint: '每个 Provider 仅需完成一次网页授权即可访问在线专家与技能市场（单凭证独立存储）。',
          },
          h(Tag, { kind: 'empty' }, '未认证'),
        ),
      )
      if (login !== undefined && login !== null && login.loginId !== undefined) {
        rows.push(
          h(
            'div',
            { key: 'waiting', className: 'bz-active' },
            h(
              'p',
              { className: 'bz-note' },
              '等待你在浏览器中完成网页授权；loginId ' + login.loginId,
            ),
            login.url === undefined || login.url === null
              ? null
              : h(
                  'p',
                  null,
                  h(
                    'a',
                    {
                      className: 'bz-mono',
                      href: login.url,
                      target: '_blank',
                      rel: 'noreferrer noopener',
                    },
                    login.url,
                  ),
                ),
            h(
              'div',
              { className: 'bz-row' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'bz-btn bz-btn--primary bz-btn--sm',
                  'data-login-poll': provider.id,
                  onClick: function () {
                    props.onPoll()
                  },
                },
                '我已完成',
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'bz-btn bz-btn--sm',
                  'data-login-cancel': provider.id,
                  onClick: function () {
                    props.onCancelLogin()
                  },
                },
                '取消',
              ),
            ),
          ),
        )
      } else {
        rows.push(
          h(
            Field,
            {
              key: 'login-action',
              label: '操作',
              hint:
                configured === true
                  ? '点击后自动拉起浏览器完成授权，授权成功即自动保存市场访问凭证。'
                  : '禁用原因：该 provider 的凭据 ' +
                    textOf(credential === null ? '' : credential.name) +
                    ' 尚未配置，登录必然失败，故不开放入口。',
            },
            h(
              'button',
              {
                type: 'button',
                className: 'bz-btn bz-btn--primary bz-btn--sm',
                'data-login': provider.id,
                disabled: configured !== true || ui.busy === 'login',
                'aria-disabled': configured === true ? 'false' : 'true',
                onClick: function () {
                  props.onLogin()
                },
              },
              ui.busy === 'login' ? '正在拉起认证…' : '立即登录认证',
            ),
            configured === true ? null : h(Tag, { kind: 'disabled' }, '禁用：凭据未配置'),
          ),
        )
      }
      return h('div', null, rows)
    }

    function CredentialBlock(props) {
      var provider = props.provider
      var status = props.status
      if (status === null) {
        return h(
          StateBlock,
          { kind: 'loading', title: '正在读取凭据状态…' },
          h(Skeleton, { widths: ['w60'] }),
        )
      }
      var credential = status.credential
      var configured = credential.configured === true
      var webAuthPending = configured !== true && textOf(credential.source) === 'token-required'
      // 与 AccountBlock 同一判据：不用宿主凭据的库回 connector-missing，属「不适用」，
      // 用中性态而不是「未配置」——后者会被读成「你漏填了 token」。
      var hostCredentialNA = textOf(credential.source) === 'connector-missing'
      var errorId = 'cred-' + provider.id + '-err'
      var labelId = 'cred-' + provider.id + '-label'
      var rows = [
        h(
          Field,
          {
            key: 'name',
            label: '凭证引用名',
            hint: '由 providerId 推导（默认 BAZAAR_<ID>_TOKEN），可被 providers.<id>.credentialRef 覆盖。',
          },
          h('code', { className: 'bz-mono' }, credential.name),
          h(Tag, { kind: 'readonly' }, '只读'),
        ),
        h(
          Field,
          { key: 'configured', label: '是否已配置' },
          h(
            Tag,
            {
              kind: configured ? 'ok' : webAuthPending || hostCredentialNA ? 'muted' : 'empty',
            },
            configured
              ? '已配置'
              : webAuthPending
                ? '待网页认证'
                : hostCredentialNA
                  ? '不适用'
                  : '未配置',
          ),
          h(
            'span',
            { className: 'bz-note' },
            hostCredentialNA
              ? '该库不使用宿主凭据：登录态由库自己的登录入口保存。'
              : '模式 ' + textOf(credential.mode) + ' · 来源 ' + textOf(credential.source),
          ),
        ),
      ]
      if (configured === true) {
        rows.push(
          h(
            Field,
            {
              key: 'value',
              label: '值',
              labelId: labelId,
              labelTag: h(Tag, { kind: 'readonly' }, '只读'),
              hint: '值永不回显、不可在此编辑；请到宿主凭据服务中维护。配置里出现内联密钥会被拒绝（BAZAAR_AUTH_INLINE）。',
            },
            h(
              'span',
              {
                role: 'textbox',
                'aria-readonly': 'true',
                'aria-labelledby': labelId,
                className: 'bz-val bz-mono bz-mask',
              },
              textOf(credential.masked) === '' ? '••••••' : credential.masked,
            ),
          ),
        )
      } else if (webAuthPending === true) {
        rows.push(
          h(
            Field,
            {
              key: 'value',
              label: '值',
              labelId: labelId,
              labelTag: h(Tag, { kind: 'readonly' }, '可选'),
              hint: '当前默认使用左侧「账号与登录」的独立网页认证凭证，无需手动填写宿主凭据。',
            },
            h(
              'span',
              {
                role: 'textbox',
                'aria-readonly': 'true',
                'aria-labelledby': labelId,
                className: 'bz-val',
              },
              '使用网页认证凭证（待登录）',
            ),
          ),
        )
      } else {
        rows.push(
          h(
            Field,
            {
              key: 'value',
              label: '值',
              labelId: labelId,
              labelTag: h(Tag, { kind: 'error' }, '出错'),
              invalid: true,
              errorId: errorId,
              hint:
                '错在哪：该 provider 的 ' +
                textOf(credential.name) +
                ' 尚未在宿主凭据服务中写入。怎么改：打开宿主凭据设置，新建名为 ' +
                textOf(credential.name) +
                ' 的条目并粘贴令牌；保存后回到本页。未配置前该库的在线市场与账号相关入口保持禁用（错误码 BAZAAR_AUTH_MISSING）。',
            },
            h(
              'span',
              {
                role: 'textbox',
                'aria-readonly': 'true',
                'aria-invalid': 'true',
                'aria-describedby': errorId,
                className: 'bz-val',
              },
              '未配置凭证',
            ),
          ),
        )
      }
      return h('div', null, rows)
    }

    function CacheBlock(props) {
      var provider = props.provider
      var status = props.status
      if (status === null) {
        return h(
          StateBlock,
          { kind: 'loading', title: '正在统计缓存…' },
          h(Skeleton, { widths: ['w40'] }),
        )
      }
      var cache = status.cache
      var bytes = Number(cache.bytes)
      var hasCache = Number.isFinite(bytes) === true && bytes > 0
      return h(
        'div',
        null,
        h(
          Field,
          {
            label: '占用',
            hint: '目录：' + textOf(cache.dir) + (cache.truncated === true ? '（统计已截断）' : ''),
          },
          h('span', { className: 'bz-val bz-mono' }, fmtBytes(bytes)),
          h(
            'span',
            { className: 'bz-note' },
            '共 ' + String(cache.entries === undefined ? 0 : cache.entries) + ' 个条目',
          ),
        ),
        h(
          Field,
          {
            label: '清理',
            hint:
              hasCache === true
                ? '清理会删除该库的缓存目录，下次取数需重新拉取；需二次确认。'
                : '禁用原因：该 provider 目前没有缓存占用。',
          },
          h(
            'button',
            {
              type: 'button',
              className: 'bz-btn bz-btn--danger bz-btn--sm',
              'data-clear-cache': provider.id,
              disabled: hasCache !== true,
              'aria-disabled': hasCache === true ? 'false' : 'true',
              onClick: function () {
                props.onClearCache()
              },
            },
            '清理缓存',
          ),
          h(Tag, { kind: 'danger' }, '危险'),
          hasCache === true ? null : h(Tag, { kind: 'disabled' }, '禁用：当前无缓存'),
        ),
      )
    }

    function ConnectorBlock(props) {
      var provider = props.provider
      var connectors = props.connectors
      // 设置页默认只显示「已连接 + 少量可连接」的五项，搜索/展开才看全量。
      // 343 项一次性铺开会把整页拖成一条长表，用户真正要操作的通常只有已连接几条。
      var queryPair = React.useState('')
      var query = queryPair[0]
      var setQuery = queryPair[1]
      var expandedPair = React.useState(false)
      var expanded = expandedPair[0]
      var setExpanded = expandedPair[1]
      var hostedPair = React.useState(false)
      var showHosted = hostedPair[0]
      var setShowHosted = hostedPair[1]
      if (declares(provider.capabilities, 'connectorMarket') !== true) {
        return h(
          StateBlock,
          { kind: 'empty', title: '未声明连接器能力' },
          h(
            'p',
            { className: 'bz-note' },
            '该 provider 未声明 connectorMarket 能力，本块不渲染连接器列表。',
          ),
        )
      }
      if (connectors === null || connectors.phase === 'loading') {
        return h(
          StateBlock,
          { kind: 'loading', title: '正在读取连接器…' },
          h(Skeleton, { widths: ['w80', 'w60'] }),
        )
      }
      if (connectors.phase === 'error') {
        return h(
          StateBlock,
          { kind: 'error', title: '连接器读取失败' },
          h('p', { className: 'bz-note' }, connectors.message),
          h(
            'button',
            {
              type: 'button',
              className: 'bz-btn bz-btn--primary bz-btn--sm',
              'data-retry': 'connectors-' + provider.id,
              onClick: function () {
                props.onRetry()
              },
            },
            '重试',
          ),
        )
      }
      var items = Array.isArray(connectors.items) ? connectors.items : []
      var inactive = props.disabled === true
      if (items.length === 0) {
        return h(
          StateBlock,
          { kind: 'empty', title: '没有可用连接器' },
          h('p', { className: 'bz-note' }, '该 provider 当前没有返回连接器条目。'),
        )
      }

      function displayOf(item) {
        return textOf(item.displayName) || textOf(item.name) || textOf(item.id)
      }

      function connectedOf(item) {
        var key = textOf(item.stateKey) || textOf(item.state)
        return item.connected === true || key === 'connected' || key === 'session-disabled'
      }

      var needle = textOf(query).trim().toLowerCase()
      var matched =
        needle === ''
          ? items
          : items.filter(function (item) {
              return [displayOf(item), item.id, item.summary, item.category]
                .join(' ')
                .toLowerCase()
                .includes(needle)
            })
      var connectedRows = matched.filter(connectedOf)
      var hostRows = matched.filter(function (item) {
        return connectedOf(item) !== true && item.providerHosted === true
      })
      var actionableRows = matched.filter(function (item) {
        return connectedOf(item) !== true && item.providerHosted !== true
      })
      var orderedRows = connectedRows.concat(actionableRows, hostRows)
      // 「显示云端托管」是切换视图，不是把 22 条追加到 321 条后面：后者在
      // 默认 5 行/展开 50 行的窗口里永远滚不到，按钮看起来就是坏的。
      var scopedRows =
        needle === '' && showHosted === true
          ? hostRows
          : needle === '' && showHosted !== true
            ? orderedRows.filter(function (item) {
                return item.providerHosted !== true
              })
            : orderedRows
      var visibleLimit = expanded === true || needle !== '' || showHosted === true ? 50 : 5
      var visibleItems = scopedRows.slice(0, visibleLimit)
      var expandableCount = connectedRows.length + actionableRows.length
      var connectedCount = items.filter(connectedOf).length
      var hostedCount = items.filter(function (item) {
        return item.providerHosted === true
      }).length
      var actionableCount = items.length - hostedCount - connectedCount
      var rows = visibleItems.map(function (item) {
        var toolCount = Array.isArray(item.tools)
          ? item.tools.length
          : Number(item.tools === undefined ? 0 : item.tools) || 0
        // 状态标签与动作按钮的判定不在这里：`connectorActionPlan()` 是唯一判定点，
        // 本函数只负责把它给的标签与按钮摆成设置页的 `ul > li` 布局。
        // `scope: 'settings'` 让已连接行的危险动作是 `remove`（只删本 provider 的
        // 授权记录），而不是会话面板那边的 `disconnect`（卸挂载 + 删令牌）。
        var plan = connectorActionPlan(item, { scope: 'settings', inactive: inactive, busy: false })
        var built = connectorActionButtons(plan, {
          target: item,
          busy: false,
          rowId: item.id,
          keyOf: function () {
            return itemKey(provider.id, item.id)
          },
          handlers: {
            'connect-connector': props.onConnect,
            'authorize-connector': props.onAuthorize,
            revoke: props.onRevoke,
          },
        })
        var stateTag = connectorStateTag(plan)
        var metaText =
          item.providerHosted === true ? '' : toolCount > 0 ? String(toolCount) + ' 个工具' : ''
        return h(
          'li',
          { key: item.id },
          h(
            'div',
            null,
            h(
              'div',
              { className: 'bz-row' },
              h('span', { className: 'bz-val' }, displayOf(item)),
              metaText === '' ? null : h('span', { className: 'bz-note' }, metaText),
              stateTag,
              inactive === true ? h(Tag, { kind: 'disabled' }, '该 Provider 已禁用') : null,
            ),
            plan.reason === null || item.providerHosted === true
              ? null
              : h('p', { className: 'bz-note' }, plan.reason),
          ),
          h('div', { className: 'bz-workbench-item__side' }, built.nodes),
        )
      })
      return h(
        'div',
        null,
        h(
          'div',
          { className: 'bz-connector-toolbar' },
          h('input', {
            type: 'search',
            className: 'bz-connector-search',
            placeholder: '搜索连接器',
            value: query,
            'data-connector-search': provider.id,
            onChange: function (event) {
              setQuery(event.target.value)
            },
          }),
          h(
            'span',
            { className: 'bz-note' },
            '已连接 ' +
              String(connectedCount) +
              ' · 可操作 ' +
              String(Math.max(0, actionableCount)) +
              ' · 云端 ' +
              String(hostedCount),
          ),
        ),
        h(
          'p',
          { className: 'bz-field-hint' },
          needle === ''
            ? '默认只显示已连接与前 5 项；可用搜索或“查看全部”展开。'
            : '搜索“' + textOf(query) + '”命中 ' + String(matched.length) + ' 项。',
        ),
        visibleItems.length === 0
          ? h(
              StateBlock,
              { kind: 'empty', title: '没有匹配的连接器' },
              h('p', { className: 'bz-note' }, '换个关键词，或展开云端托管条目。'),
            )
          : h('ul', { className: 'bz-list' }, rows),
        h(
          'div',
          { className: 'bz-connector-footer' },
          orderedRows.length > visibleItems.length &&
            expanded !== true &&
            needle === '' &&
            showHosted !== true
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'bz-btn bz-btn--quiet bz-btn--sm',
                  'data-connector-expand': provider.id,
                  onClick: function () {
                    setExpanded(true)
                  },
                },
                '查看全部 ' + String(expandableCount) + ' 项',
              )
            : null,
          hostedCount > 0 && showHosted !== true && needle === ''
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'bz-btn bz-btn--quiet bz-btn--sm',
                  'data-connector-hosted': provider.id,
                  onClick: function () {
                    setShowHosted(true)
                  },
                },
                '显示云端托管 ' + String(hostedCount) + ' 项',
              )
            : null,
          expanded === true || showHosted === true
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'bz-btn bz-btn--quiet bz-btn--sm',
                  'data-connector-collapse': provider.id,
                  onClick: function () {
                    setExpanded(false)
                    setShowHosted(false)
                  },
                },
                '收起',
              )
            : null,
        ),
        h(
          'p',
          { className: 'bz-field-hint' },
          inactive === true
            ? '禁用原因：该 Provider 已在上方全局禁用，重新启用后可操作。'
            : '连接器工作台：连接后挂进本会话；云端托管条目只在豆包客户端内运行，需要本机能力可在技能市场安装对应技能。',
        ),
      )
    }

    function SettingsPane(props) {
      var provider = props.provider
      var pane = props.pane
      var muted = props.muted === true
      var head = h(
        'div',
        { className: 'bz-settings__head bz-settings__head--pane' },
        h('h3', { className: 'bz-title' }, provider.displayName),
      )
      if (pane.phase === 'loading') {
        return h(
          'div',
          {
            className: 'bz-pane',
            role: 'tabpanel',
            id: 'pane-' + provider.id,
            'aria-labelledby': 'tab-' + provider.id,
          },
          head,
          h(
            StateBlock,
            { kind: 'loading', title: '加载中' },
            h(Skeleton, { widths: ['w60', 'w80', 'w40'] }),
            h('p', { className: 'bz-note' }, '只加载当前页签的内容；其他页签的加载状态不受影响。'),
          ),
        )
      }
      if (pane.phase === 'error') {
        return h(
          'div',
          {
            className: 'bz-pane',
            role: 'tabpanel',
            id: 'pane-' + provider.id,
            'aria-labelledby': 'tab-' + provider.id,
          },
          head,
          h(
            StateBlock,
            { kind: 'error', title: provider.displayName + ' 加载失败' },
            h('p', { className: 'bz-note' }, pane.message),
            h(
              'div',
              { className: 'bz-row' },
              h(
                'span',
                { className: 'bz-note' },
                '只有本页签内容报错；页签条仍可切换，其他专家库不受影响，也不隐藏本页签。',
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'bz-btn bz-btn--primary bz-btn--sm',
                  'data-retry-settings': provider.id,
                  onClick: function () {
                    props.onRetry()
                  },
                },
                '重试',
              ),
            ),
          ),
        )
      }
      return h(
        'div',
        {
          className: 'bz-pane',
          role: 'tabpanel',
          id: 'pane-' + provider.id,
          'aria-labelledby': 'tab-' + provider.id,
        },
        head,
        muted === true
          ? h(
              'p',
              { className: 'bz-note bz-note--tight' },
              '该 Provider 已在设置页全局禁用：内容仍可查看，重新启用后恢复。',
            )
          : null,
        h(
          'div',
          {
            className: 'bz-cards bz-cards--settings',
            'data-muted': muted === true ? 'true' : 'false',
          },
          h(
            'article',
            { className: 'bz-card bz-card--account' },
            h(
              'div',
              { className: 'bz-card__head' },
              h('h4', { className: 'bz-card__title' }, '账号与登录'),
            ),
            h(AccountBlock, {
              provider: provider,
              status: pane.status,
              accounts: pane.accounts,
              ui: props.ui,
              onLogin: props.onLogin,
              onPoll: props.onPoll,
              onCancelLogin: props.onCancelLogin,
              onRefresh: props.onRefresh,
              onLogout: props.onLogout,
              onRetry: props.onRetryAccounts,
            }),
          ),
          h(
            'article',
            { className: 'bz-card bz-card--connectors' },
            h(
              'div',
              { className: 'bz-card__head' },
              h('h4', { className: 'bz-card__title' }, '连接器'),
              h(
                Tag,
                { kind: 'muted' },
                String(
                  pane.connectors === null || Array.isArray(pane.connectors.items) !== true
                    ? 0
                    : pane.connectors.items.length,
                ) + ' 项',
              ),
            ),
            h(ConnectorBlock, {
              provider: provider,
              status: pane.status,
              connectors: pane.connectors,
              disabled: muted,
              onAuthorize: props.onAuthorize,
              onConnect: props.onConnect,
              onRevoke: props.onRevoke,
              onRetry: props.onRetryConnectors,
            }),
          ),
        ),
        h(
          'details',
          { className: 'bz-advanced', 'data-advanced-settings': provider.id },
          h('summary', null, '高级设置与诊断'),
          h(
            'div',
            { className: 'bz-advanced__body' },
            h(
              'article',
              { className: 'bz-card' },
              h(
                'div',
                { className: 'bz-card__head' },
                h('h4', { className: 'bz-card__title' }, '宿主凭据'),
                h(
                  Tag,
                  {
                    kind:
                      pane.status === null
                        ? 'muted'
                        : pane.status.credential.configured === true
                          ? 'ok'
                          : textOf(pane.status.credential.source) === 'token-required' ||
                              textOf(pane.status.credential.source) === 'connector-missing'
                            ? 'muted'
                            : 'error',
                  },
                  pane.status === null
                    ? '读取中'
                    : pane.status.credential.configured === true
                      ? '已配置'
                      : textOf(pane.status.credential.source) === 'token-required'
                        ? '待网页认证'
                        : textOf(pane.status.credential.source) === 'connector-missing'
                          ? '不适用'
                          : '未配置',
                ),
              ),
              h(CredentialBlock, { provider: provider, status: pane.status }),
            ),
            h(
              'article',
              { className: 'bz-card' },
              h(
                'div',
                { className: 'bz-card__head' },
                h('h4', { className: 'bz-card__title' }, '本地缓存'),
                h(
                  'span',
                  { className: 'bz-mono bz-note' },
                  pane.status === null
                    ? '统计中'
                    : fmtBytes(pane.status.cache.bytes) +
                        ' · ' +
                        String(
                          pane.status.cache.entries === undefined ? 0 : pane.status.cache.entries,
                        ) +
                        ' 条',
                ),
              ),
              h(CacheBlock, {
                provider: provider,
                status: pane.status,
                onClearCache: props.onClearCache,
              }),
            ),
            h(
              'div',
              { className: 'bz-advanced__actions' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'bz-btn bz-btn--quiet bz-btn--sm',
                  'data-replay-settings': provider.id,
                  onClick: function () {
                    props.onRetry()
                  },
                },
                '重新加载本页签',
              ),
            ),
          ),
        ),
      )
    }

    /**
     * 设置页的「版本与更新」区块：进入页面即查 GitHub latest Release，
     * 有新版本显示卡片与「立即更新」按钮（危险操作，走二次确认）。
     * 检查只读、安装才写；两者状态分开，检查失败不该把整页拖进错误态。
     */
    function VersionUpdateBlock(props) {
      var infoPair = React.useState({ phase: 'loading', data: null, message: null })
      var info = infoPair[0]
      var setInfo = infoPair[1]
      var busyPair = React.useState(false)
      var busy = busyPair[0]
      var setBusy = busyPair[1]
      var confirmPair = React.useState(false)
      var confirm = confirmPair[0]
      var setConfirm = confirmPair[1]

      var loadUpdate = React.useCallback(async function () {
        setInfo({ phase: 'loading', data: null, message: null })
        try {
          var body = await getJson(ROUTES.update)
          setInfo({
            phase: 'ready',
            data: body.update === undefined || body.update === null ? {} : body.update,
            message: typeof body.error === 'string' ? body.error : null,
          })
        } catch (error) {
          setInfo({ phase: 'error', data: null, message: messageOf(error) })
        }
      }, [])

      React.useEffect(
        function () {
          void loadUpdate()
        },
        [loadUpdate],
      )

      var data = info.data === null ? {} : info.data
      var available = data.updateAvailable === true
      // 没更新时整块不渲染；有更新时才占一行。版本号不再常驻设置页首屏。
      if (info.phase !== 'ready' || available !== true) return null
      return h(
        'section',
        { className: 'bz-update bz-update--inline', 'aria-label': '版本更新' },
        h(
          'span',
          { className: 'bz-note' },
          '发现新版本 v' + String(data.latestVersion) + '，重启 DSH 后生效。',
        ),
        confirm === false
          ? h(
              'button',
              {
                type: 'button',
                className: 'bz-btn bz-btn--primary bz-btn--sm',
                'data-update-confirm': 'true',
                onClick: function () {
                  setConfirm(true)
                },
              },
              '立即更新',
            )
          : h(
              'span',
              { className: 'bz-update__confirm' },
              h('span', null, '确认更新？'),
              h(
                'button',
                {
                  type: 'button',
                  className: 'bz-btn bz-btn--primary bz-btn--sm',
                  'data-update-apply': 'true',
                  disabled: busy === true,
                  onClick: async function () {
                    setBusy(true)
                    try {
                      var result = await postJson(ROUTES.updateAction, {})
                      var text = textOf(result?.message) || '已提交更新。'
                      props.onNotice?.(text, result?.ok === false ? 'error' : 'ok')
                      setConfirm(false)
                      void loadUpdate()
                    } catch (error) {
                      props.onNotice?.(messageOf(error), 'error')
                    } finally {
                      setBusy(false)
                    }
                  },
                },
                busy === true ? '更新中…' : '确认更新',
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'bz-btn bz-btn--sm',
                  onClick: function () {
                    setConfirm(false)
                  },
                },
                '取消',
              ),
            ),
      )
    }

    /**
     * 屏 A 容器：Provider 栏（一 provider 一页签）+ 全局启用/禁用联动 + 每页签四块卡片。
     *
     * 加载状态按 providerId 分键存放（`panes`），所以「切页签」只是换渲染对象，
     * 不会把别的 provider 的 loading/error 状态一起重置。
     */
    /**
     * 设置页自己的定时器作用域。
     *
     * 卸载清理只停本作用域登记的表项。此前这里遍历的是模块级共享表 `timers`，
     * 于是设置页一卸载就顺手停掉了胶囊/面板正在跑的授权与登录轮询——用户扫完码
     * 永远等不到结果，而面板那边看不出任何异常（详见 `openTimerScope` 的注释）。
     */
    var loginScope = openTimerScope('login:')

    function SettingsScreen(props) {
      var listPair = React.useState({
        phase: 'loading',
        items: [],
        activeProviders: [],
        defaultProvider: null,
        message: null,
      })
      var list = listPair[0]
      var setList = listPair[1]
      var activePair = React.useState(null)
      var active = activePair[0]
      var setActive = activePair[1]
      var loadProviders = React.useCallback(
        async function () {
          setList(function (previous) {
            return Object.assign({}, previous, { phase: 'loading', message: null })
          })
          try {
            var fetched = await fetchProviders(props.sessionId)
            var items = fetched.items
            setList({
              phase: 'ready',
              items: items,
              activeProviders: fetched.activeProviders,
              defaultProvider: fetched.defaultProvider,
              message: null,
            })
            setActive(function (previous) {
              if (previous !== null) {
                for (var index = 0; index < items.length; index += 1) {
                  if (items[index].id === previous) return previous
                }
              }
              return items.length === 0 ? null : items[0].id
            })
          } catch (error) {
            setList({
              phase: 'error',
              items: [],
              activeProviders: [],
              defaultProvider: null,
              message: messageOf(error),
            })
          }
        },
        [props.sessionId],
      )

      // 面板取数线收进 useSettingsPanes（v1.2.75）：panes state、patchPane、
      // loadPane（三块一起取）与 reloadAccounts/reloadConnectors（单块重取）。
      var paneLine = useSettingsPanes({ sessionId: props.sessionId })
      var panes = paneLine.panes
      var loadPane = paneLine.loadPane
      var reloadAccounts = paneLine.reloadAccounts
      var reloadConnectors = paneLine.reloadConnectors
      // 提示条三件套（notice / noticeScope / showNotice）也归 `useScreenCore`
      // （第二十刀）：与两屏同一份实现，本屏不再自建 `openNoticeScope`。
      var core = useScreenCore()
      var notice = core.notice
      var noticeScope = core.noticeScope
      var showNotice = core.showNotice
      React.useEffect(
        function () {
          return function () {
            noticeScope.clear()
          }
        },
        [noticeScope],
      )
      // 动作线收进 useSettingsLogin（v1.2.76）：ui/confirm/tokenTarget 三份 state
      // 与七段动作（连接器动作 / 本页连接 / 令牌提交 / 登录轮询 / 发起登录 /
      // 刷新凭证 / 取消登录）、全局启用开关与 pending 续轮询。
      var actions = useSettingsLogin({
        scope: loginScope,
        sessionId: props.sessionId,
        reloadAccounts: reloadAccounts,
        loadPane: loadPane,
        reloadConnectors: reloadConnectors,
        loadProviders: loadProviders,
        readListItems: function () {
          return list.items
        },
        showNotice: showNotice,
      })
      var ui = actions.ui
      var setConfirm = actions.setConfirm

      React.useEffect(
        function () {
          void loadProviders()
          return function () {
            loginScope.stopAll()
          }
        },
        [loadProviders],
      )

      React.useEffect(
        function () {
          if (active === null) return
          if (panes[active] !== undefined) return
          void loadPane(active)
        },
        [active, loadPane, panes],
      )

      // 等待中的授权要能跨重挂活下来（判据收进 hook 的 `resumePendingLogin`）：
      // `/accounts` 的 `pending` 是服务端的进程内状态，前端只丢了 loginId，「关掉
      // 设置页再打开」就等于放弃这次轮询——按服务端的 pending 续上轮询定时器。
      // effect 只剩页签守卫；`panes` / `ui` 的读取都在 hook 内经 ref 判。
      React.useEffect(
        function () {
          if (active === null) return
          actions.resumePendingLogin(active, paneOf(panes, active))
        },
        [active, actions.resumePendingLogin, panes],
      )

      var confirmRequest = actions.confirm
      var currentProvider = null
      for (var index = 0; index < list.items.length; index += 1) {
        if (list.items[index].id === active) currentProvider = list.items[index]
      }
      var currentPane = active === null ? null : paneOf(panes, active)
      var currentUi = active === null ? null : uiOf(ui, active)

      function requestConfirm(request) {
        setConfirm(request)
      }

      function handleClearCache() {
        if (currentProvider === null || currentPane === null || currentPane.status === null) return
        var cache = currentPane.status.cache
        var providerId = currentProvider.id
        requestConfirm({
          title: '清理 ' + currentProvider.displayName + ' 的缓存',
          body:
            '将删除 ' +
            textOf(cache.dir) +
            ' 下的 ' +
            String(cache.entries) +
            ' 个条目（' +
            fmtBytes(cache.bytes) +
            '）。下次取数需重新拉取，其他专家库不受影响。',
          confirmLabel: '清理缓存',
          action: 'clear-cache',
          run: async function () {
            try {
              var body = await postJson(ROUTES.providerCacheClear(providerId), {
                providerId: providerId,
                sessionId: props.sessionId,
              })
              showNotice(
                '已清理 ' +
                  fmtBytes(cache.bytes) +
                  ' 缓存（移除 ' +
                  String(body.removedEntries) +
                  ' 个条目）。',
              )
              await loadPane(providerId)
            } catch (error) {
              showNotice('清理失败：' + messageOf(error), 'error')
            }
          },
        })
      }

      function handleLogout(item) {
        if (currentProvider === null) return
        var providerId = currentProvider.id
        var displayName = currentProvider.displayName
        requestConfirm({
          title: '退出 ' + displayName + ' 的账号',
          body: '将删除该专家库账号目录下的登录记录，之后需要重新扫码登录。当前会话的选择不受影响。',
          confirmLabel: '退出登录',
          action: 'logout',
          run: async function () {
            try {
              await postJson(ROUTES.providerAccountsAction(providerId), {
                providerId: providerId,
                action: 'remove',
                accountId: item.accountId,
                sessionId: props.sessionId,
              })
              showNotice('已退出登录，请重新登录。')
              await reloadAccounts(providerId)
              await loadPane(providerId)
            } catch (error) {
              showNotice('退出失败：' + messageOf(error), 'error')
            }
          },
        })
      }

      if (list.phase === 'loading') {
        return h(
          'div',
          { className: 'bz-settings' },
          h('h3', { className: 'bz-title' }, '集市设置'),
          h(
            StateBlock,
            { kind: 'loading', title: '正在读取 Provider 栏…' },
            h(Skeleton, { widths: ['w60', 'w80'] }),
          ),
          h(Notice, { notice: notice }),
        )
      }
      if (list.phase === 'error') {
        return h(
          'div',
          { className: 'bz-settings' },
          h('h3', { className: 'bz-title' }, '集市设置'),
          h(
            StateBlock,
            { kind: 'error', title: 'Provider 注册表读取失败' },
            h('p', { className: 'bz-note' }, list.message),
            h(
              'button',
              {
                type: 'button',
                className: 'bz-btn bz-btn--primary bz-btn--sm',
                onClick: function () {
                  void loadProviders()
                },
              },
              '重试',
            ),
          ),
          h(Notice, { notice: notice }),
        )
      }
      if (list.items.length === 0) {
        return h(
          'div',
          { className: 'bz-settings' },
          h('h3', { className: 'bz-title' }, '集市设置'),
          h(
            'div',
            { className: 'bz-empty' },
            h('h4', null, '暂无已注册的专家库', ' ', h(Tag, { kind: 'empty' }, '空数据')),
            h(
              'p',
              { className: 'bz-sub' },
              '注册表为空。安装并启用一个 provider 后，Provider 栏会按 displayName 自动出现页签，无需改界面代码。',
            ),
          ),
          h(Notice, { notice: notice }),
        )
      }
      var enabledCount = 0
      for (var countIndex = 0; countIndex < list.items.length; countIndex += 1) {
        if (list.items[countIndex].enabled !== false) enabledCount += 1
      }
      var tabs = list.items.map(function (item) {
        var pane = paneOf(panes, item.id)
        return h(
          'button',
          {
            key: item.id,
            type: 'button',
            role: 'tab',
            id: 'tab-' + item.id,
            className: 'bz-tab',
            'data-on': active === item.id ? 'true' : 'false',
            'data-error': pane.phase === 'error' ? 'true' : 'false',
            'data-disabled': item.enabled === false ? 'true' : 'false',
            'aria-selected': active === item.id ? 'true' : 'false',
            'aria-controls': 'pane-' + item.id,
            tabIndex: active === item.id ? 0 : -1,
            onClick: function () {
              setActive(item.id)
              setConfirm(null)
            },
          },
          h('span', null, item.displayName),
          pane.phase === 'loading' ? h(Tag, { kind: 'loading' }, '加载中') : null,
          pane.phase === 'error' ? h(Tag, { kind: 'error' }, '出错') : null,
          item.enabled === false ? h(Tag, { kind: 'disabled' }, '已禁用') : null,
        )
      })
      var defaultHint = null
      var defaultId = textOf(list.defaultProvider)
      if (defaultId !== '' && list.activeProviders.indexOf(defaultId) === -1) {
        var registered = false
        for (var j = 0; j < list.items.length; j += 1) {
          if (list.items[j].id === defaultId) registered = true
        }
        if (registered === false) {
          defaultHint = h(
            'p',
            { className: 'bz-error' },
            '默认专家库 ' +
              defaultId +
              ' 未注册：已回落为首个已注册的专家库，请修正 defaultProvider。',
          )
        }
      }
      var banner =
        currentProvider === null
          ? null
          : h(
              'div',
              {
                className: 'bz-banner bz-banner--compact',
                'data-enabled': currentProvider.enabled === false ? 'false' : 'true',
              },
              h(
                'div',
                { className: 'bz-banner__meta' },
                h(
                  'div',
                  { className: 'bz-banner__title' },
                  h('span', null, currentProvider.displayName),
                  h(
                    Tag,
                    { kind: currentProvider.enabled === false ? 'disabled' : 'ok' },
                    currentProvider.enabled === false ? '已禁用 · 不在会话面板显示' : '已启用',
                  ),
                ),
                currentProvider.enabled === false
                  ? h(
                      'p',
                      { className: 'bz-banner__desc' },
                      '会话里已做的选择会被冻结保留，重新启用即恢复。',
                    )
                  : null,
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'bz-switch-pill',
                  role: 'switch',
                  'aria-checked': currentProvider.enabled === false ? 'false' : 'true',
                  'aria-label': '启用 ' + currentProvider.displayName,
                  'data-settings-switch': currentProvider.id,
                  'data-on': currentProvider.enabled === false ? 'false' : 'true',
                  onClick: function () {
                    if (currentProvider === null) return
                    void actions.toggleProviderEnabled(
                      currentProvider.id,
                      currentProvider.enabled === false,
                    )
                  },
                },
                h('span', { className: 'bz-switch-track', 'aria-hidden': 'true' }),
                h('span', null, currentProvider.enabled === false ? '已禁用' : '已启用'),
              ),
            )
      return h(
        'div',
        { className: 'bz-settings' },
        h(
          'div',
          { className: 'bz-settings__head' },
          h(
            'div',
            null,
            h('h3', { className: 'bz-title' }, '集市设置'),
            h(
              'p',
              { className: 'bz-sub' },
              '按 Provider 分页管理；当前启用 ' +
                String(enabledCount) +
                ' / ' +
                String(list.items.length) +
                ' 个。',
            ),
          ),
        ),
        h('div', { className: 'bz-tabs', role: 'tablist', 'aria-label': 'Provider 栏' }, tabs),
        defaultHint,
        banner,
        enabledCount === 0
          ? h(
              'div',
              { className: 'bz-inline-alert', role: 'alert' },
              h(
                'span',
                null,
                '所有 Provider 都已在设置页禁用：会话面板将显示空态并引导回到本页启用。',
              ),
            )
          : null,
        h(VersionUpdateBlock, { onNotice: showNotice }),
        currentProvider === null
          ? null
          : h(SettingsPane, {
              provider: currentProvider,
              pane: currentPane,
              muted: currentProvider.enabled === false,
              ui: currentUi,
              onLogin: function () {
                if (currentProvider === null) return
                void actions.startLogin(currentProvider.id)
              },
              onPoll: function () {
                if (currentProvider === null || currentUi === null) return
                if (currentUi.login === null || currentUi.login === undefined) return
                void actions.pollLogin(currentProvider.id, currentUi.login.loginId)
              },
              onCancelLogin: function () {
                if (currentProvider === null) return
                void actions.cancelLogin(currentProvider.id)
              },
              onRefresh: function (item) {
                if (currentProvider === null) return
                void actions.refreshAccount(currentProvider.id, item)
              },
              onLogout: function (item) {
                handleLogout(item)
              },
              onClearCache: function () {
                handleClearCache()
              },
              onAuthorize: function (item) {
                if (currentProvider === null) return
                void actions.runConnectorAction(currentProvider.id, item, 'authorize')
              },
              onConnect: function (item) {
                // 设置页不挂会话，但仍要走同一条 connect 通路：端点已下发、且不需要
                // 本机凭据的连接器，在这里就能直接挂进宿主 MCP，不必绕豆包 OAuth。
                if (currentProvider === null) return
                void actions.connectConnectorHere(currentProvider.id, item)
              },
              onRevoke: function (item) {
                if (currentProvider === null) return
                var providerId = currentProvider.id
                requestConfirm({
                  title: '清除连接器授权',
                  body: '将移除该连接器的授权记录，其工具随即不可用；需要时须重新授权。',
                  confirmLabel: '移除授权',
                  action: 'revoke',
                  run: function () {
                    return actions.runConnectorAction(providerId, item, 'remove')
                  },
                })
              },
              onRetry: function () {
                if (currentProvider === null) return
                void loadPane(currentProvider.id)
              },
              onRetryAccounts: function () {
                if (currentProvider === null) return
                void reloadAccounts(currentProvider.id)
              },
              onRetryConnectors: function () {
                if (currentProvider === null) return
                void reloadConnectors(currentProvider.id)
              },
            }),
        h(Notice, { notice: notice }),
        h(ConnectorAuthDialog, {
          request:
            actions.tokenTarget === null || actions.tokenTarget === undefined
              ? null
              : {
                  row: actions.tokenTarget.item,
                  phase: 'needs-token',
                  credentialLabel: actions.tokenTarget.credentialLabel,
                  credentialHelp: actions.tokenTarget.credentialHelp,
                  message: actions.tokenTarget.message,
                },
          onCancel: function () {
            actions.setTokenTarget(null)
          },
          onClose: function () {
            actions.setTokenTarget(null)
          },
          onSubmitToken: function (token) {
            void actions.submitToken(token)
          },
        }),
        openConfirmDialog(confirmRequest, setConfirm),
      )
    }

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
      var actions = deps.actions

      /**
       * providerId → 显示名。候选列表的策略在 `20-utils.js` 的 `providerNamer`，
       * 与胶囊同一份（此前两屏各写各的，胶囊漏了退回全量列表）。
       */
      var displayNameOf = providerNamer(enabledProviders, allProviders)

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
            // 「读最新槽 + 判 loginId」的判据在 kit 的 `pollCurrentInlineAuth` 一处，
            // 与胶囊、与 `cancelInlineAuth` 共用同一份（原先三处各写一遍）。
            void actions.pollCurrentInlineAuth(pid)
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
      // 「骨架 state 段」（停用表 / 忙标志 / 提示条 / 重取计数 / 确认框 / 自动激活
      // ref / 提示条作用域 / 翻页 loadingMore + 搜索防抖）在 `60-market-data.js` 的
      // `useScreenCore()`：抽之前这段样板在两个屏体内逐字重复。
      var core = useScreenCore({ loadingMore: true })
      var disabledConnectors = core.disabledConnectors
      var setDisabledConnectors = core.setDisabledConnectors
      var busy = core.busy
      var setBusy = core.setBusy
      var notice = core.notice
      var tick = core.tick
      var setTick = core.setTick
      var loadingMore = core.loadingMore
      var setLoadingMore = core.setLoadingMore
      var searchDebounce = core.searchDebounce
      var confirmRequest = core.confirmRequest
      var setConfirm = core.setConfirm
      var noticeScope = core.noticeScope
      var showNotice = core.showNotice
      // providers 集合与 panel 信封也归 `useScreenCore`（第十九刀）：两屏头部
      // 这两段 state 逐字相同，此处只解构。
      var providers = core.providers
      var setProviders = core.setProviders
      var panel = core.panel
      var setPanel = core.setPanel

      // 「动作装配线」（四个 kit + 两个授权 state + toggleConnector）与胶囊共用
      // `60-market-data.js` 的 `useMarketActions()`：原先两屏各装配一遍约 200 行，
      // 且 `connectorAuthKit` 的 deps 已经分叉（工作台六项、胶囊七项）。本屏差异
      // 只剩注入闭包——三个 refresh（递增 tick）、无 labelOf（提示只报专家名）、
      // 无 onAuthorized / onEnabled（不记「常用」）。
      var actions = useMarketActions({
        scope: panelScope,
        sessionId: props.sessionId,
        providers: providers,
        showNotice: showNotice,
        setBusy: setBusy,
        setConfirm: setConfirm,
        setDisabledConnectors: setDisabledConnectors,
        refreshInlineAuth: function () {
          setTick(function (previous) {
            return previous + 1
          })
        },
        refreshExpert: async function () {
          await loadPanel()
          setTick(function (previous) {
            return previous + 1
          })
        },
        refreshSkill: function () {
          setTick(function (previous) {
            return previous + 1
          })
        },
        refreshConnector: function () {
          setTick(function (previous) {
            return previous + 1
          })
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

      var activeKey = activeProviderIds(providers).join(',') + '#' + String(tick)

      // 「读面板状态」走 `60-market-data.js` 的 `usePanelLoader()`；本屏多注入
      // `onStateChange`（把同一份 payload 往上传，胶囊不传——内嵌面板自己带回调）。
      var loadPanel = usePanelLoader({
        sessionId: props.sessionId,
        setPanel: setPanel,
        onStateChange: props.onStateChange,
      }).load

      // 「单域取数线」（单份 domain + 远端搜索 + 加载更多 + 单库重试 + 授权后只刷
      // 连接器域）在 `60-market-data.js` 的 `useSessionPanelDomain()`：原先这约
      // 180 行长在组件体里。本屏差异只剩注入项——`readLoadingMore` / `setLoadingMore`
      // 归组件体（翻页胶囊渲染要读 loadingMore），停用表回写经 `onDisabledIds` 注入。
      var panelDomain = useSessionPanelDomain({
        sessionId: props.sessionId,
        tab: tab,
        providers: providers,
        showNotice: showNotice,
        readLoadingMore: function () {
          return loadingMore
        },
        setLoadingMore: setLoadingMore,
        onDisabledIds: setDisabledConnectors,
      })
      var domain = panelDomain.domain
      var setDomain = panelDomain.setDomain
      var domainRef = panelDomain.domainRef
      var runRemoteSearch = panelDomain.runRemoteSearch
      var loadMore = panelDomain.loadMore
      var retryGroup = panelDomain.retryGroup
      var refreshConnectorDomain = panelDomain.refreshConnectorDomain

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

      // 「切换本会话启用的库」与「读 Provider 集合」都走 `60-market-data.js` 的
      // hook：本屏没有域缓存要清（换库靠 `activeKey` 变化触发重取），
      // 所以 `useActiveSwitcher` 不传 `resetDomains`；换会话重置已归
      // `useProviderLoaders` 内部。
      var applyActive = useActiveSwitcher({
        sessionId: props.sessionId,
        setProviders: setProviders,
        setTick: setTick,
        showNotice: showNotice,
      }).apply
      var loadProviders = useProviderLoaders({
        sessionId: props.sessionId,
        setProviders: setProviders,
        applyActive: applyActive,
      }).loadProviders

      // 四个 kit 与 toggleConnector 已经在组件体上方的 `useMarketActions()` 里装配；
      // 这里只把两屏消费面要用到的动作解出来。
      var expertActions = actions.expertActions
      var pickExpert = expertActions.pickExpert
      var clearExpert = expertActions.clearExpert
      var installSkill = actions.skillActions.installSkill
      var requestUninstallSkill = actions.skillActions.requestUninstallSkill

      // 断开不可逆（卸挂载 + 删令牌），确认框与执行都在 `25-connector-auth.js`。
      var requestDisconnectConnector = actions.connectorAuthKit.requestDisconnectConnector

      var authorizeConnector = actions.connectorAuthKit.authorizeConnector
      var openConnectorNeedsToken = actions.connectorAuthKit.openConnectorNeedsToken
      var toggleConnector = actions.toggleConnector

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
          // 手动补轮询走 kit 的 `pollCurrentInlineAuth`——它自己经 `getCurrent` 读最新槽
          // 并判 loginId，工厂不再需要 `inlineAuthRef`，也不再手抄那段判空。
          pollCurrentInlineAuth: pollCurrentInlineAuth,
          cancelInlineAuth: cancelInlineAuth,
          // retryGroup 从 hook 返回值直取（`:813` 的局部绑定），工厂两个重试
          // 入口（内联认证框与库卡错误分区）都走它。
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
        // 弹层接线在 `25-connector-auth.js` 的 `authDialogProps()` 一处（两屏原先各写
        // 一遍且 `onClose` 已经分叉）；这一屏的差异只有「关掉后刷哪一域」。
        h(
          ConnectorAuthDialog,
          actions.connectorAuthKit.authDialogProps(connectorAuth, {
            afterClose: refreshConnectorDomain,
          }),
        ),
        openConfirmDialog(confirmRequest, setConfirm),
      )
    }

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
