# e2e 基线

本文件记录**当前（1.0.7）的验收基线**：跑在什么环境、用哪个假服务、覆盖了哪些用例、哪些还没覆盖。改测试或改基线，同一次提交里同步更新这里的条数与矩阵。

基线是**可对账的**：§3 的条数与 `test/baseline.test.ts` 的下限断言、`scripts/quality-gate.mjs` 的 `MIN_TESTS` 三方必须同时对得上。数字对不上时以实跑为准，并回改本节。

适用范围：本仓 `src/`（四层，编译到 `dist/`）、`scripts/`、`test/`。不覆盖：真实上游（WorkBuddy 专家中心 / COS 市场 / 登录站点 / 连接器 OAuth）的线上行为、宿主 DSH 内部实现、浏览器渲染层。

## 1. 运行环境基线

| 项                               | 值                                                                                                                                                                  |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 支持面（`package.json` engines） | `^22.19.0 \|\| >=24.0.0`                                                                                                                                            |
| 本地已实测                       | Node **v22.18.0**（Windows，`D:\Program Files\NodeJs\node.exe`，npm 11.5.2）                                                                                        |
| 第二条线（Node 24）              | **未在本机实测**：本机无 nvm/volta/fnm，仓库也没有 CI 矩阵（`.github/workflows/` 为空），因此 24.x 只按 engines 声明支持，未取证                                    |
| 已知偏差                         | 实测版本 22.18.0 比 engines 下限 22.19.0 低一个补丁号；用例全部通过，但这是**验证缺口**，升级到 ≥22.19.0 或补 CI 后需复验                                           |
| 包管理                           | `npm`（无 workspace、无 monorepo）                                                                                                                                  |
| 依赖                             | 运行时只有 `fflate` / `tar` / `yaml`；测试**不引入** jsdom、playwright、msw 等新依赖                                                                                |
| 出网                             | `test/` 全部用例不出网；`node scripts/e2e.mjs --plan ui` 不出网；只有全链路 e2e（`--plan full` / `connector-only` / `skills-only`）会访问上游，且需要本机 `dsh` CLI |

判定口径：一条用例只有在**真实代码 + 真实 HTTP + 真实 fetch** 上跑过才算数。前端两屏用 `test/ui-harness.ts` 提供的迷你 React 运行时执行**真实 `dist/client.js` 组件**（不是复制一份实现），因此测的是交付物本身；但它是 DOM 替身，见 §7 的未覆盖面。

## 2. 本地假服务基线

两屏回放（`test/two-screen-e2e.test.ts`）与部分服务端用例使用同一个本地假集市，特征固定：

- **监听**：`node:http` 起在 `127.0.0.1:0`（系统分配端口），`startBazaar()` 返回 `{state, baseUrl, close()}`；每个用例 `finally` 里 `close()`，不留监听。
- **禁止**：不接受外部网络、不读真实 `DSH_HOME`、不写仓库内文件；请求记录只存在内存里（`state.requests`），用例按 pathname 后缀取用。
- **两个 provider 夹具**：
  - `WORKBUDDY`（`id: workbuddy`，`displayName: WorkBuddy 专家库`）——五域能力全声明；
  - `DEMO`（`id: demo`，`displayName: 示例库`）——`capabilities.memoryMarket: false`，用来验证「域未声明 → 前端不渲染该来源」。
- **可注入的故障旋钮 / 场景**（`createBazaar(config)`，全部随 `...config` 覆盖 `state`）：
  - `failStatus: Set<providerId>`——该库 `/status` 回 500 `BAZAAR_PROVIDER_THROWN`（会话级失败隔离）；
  - `failExperts: Set<providerId>`——该库专家分组 `status:'error'`；
  - `authRequiredProviders: Set<providerId>`——专家分组回 `BAZAAR_MARKET_AUTH_REQUIRED`；
  - `credentialConfigured: { workbuddy: true, demo: false }`——凭据未配置时登录禁用；
  - `installed: { pdf: 'workbuddy' }`——`pdf` 已被 `workbuddy` 安装，验证跨库同名冲突；
  - `disabledProviders: Set<providerId>`——**全局**启用开关（缺省全启用，只记显式 false，与 `src/provider/preferences` 同口径）；
  - `pendingPolls: number`——让 `poll` 先回若干次 `{done:false,pending:true,code:11217}`，验证前端不把 pending 当失败；
  - `initialized: boolean`、`defaultProvider`、`extraSkills`、`totalExperts`、`expertsHasMore`、`skillIdMap`、`cache`、`accounts`。

假服务实现的路由（13 条，全部与真服务同形）：

| 方法 | 路径                                           | 用途 / 关键语义                                                                                                                                |
| ---- | ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| GET  | `/dsh-bazaar/providers`                        | 列举注册表 + `activeProviders` + `storedActiveProviders` + `disabledProviders` + `defaultProvider` + 可选 `initialized`                        |
| POST | `/dsh-bazaar/providers/active`                 | 写活跃集；非数组 → 400 `BAZAAR_PARAM_INVALID`（field `activeProviders`）；未知 id → 400 `BAZAAR_PROVIDER_UNKNOWN`；**空数组 200**              |
| GET  | `/dsh-bazaar/state`                            | 会话状态（`activeProviders` / `experts` / `expert` / `skills` / `categories` / `warnings`）                                                    |
| GET  | `/dsh-bazaar/experts?provider=`                | 单库专家分组；`failExperts` 时该分组 `status:'error'` + `BAZAAR_PROVIDER_THROWN`                                                               |
| GET  | `/dsh-bazaar/skill-market?provider=`           | **只回 `skillMarket` 一个来源**（记忆能力 1.0.7 下线，夹具不再产出 `memoryMarket`）+ `installedBy`                                             |
| POST | `/dsh-bazaar/skill-install`                    | 跨库同名且非 `force` → 409 `BAZAAR_SKILL_NAME_CONFLICT`                                                                                        |
| POST | `/dsh-bazaar/select`                           | 选专家，回写 `state.expert`                                                                                                                    |
| POST | `/dsh-bazaar/off`                              | 取消选择，`state.expert` 置 null                                                                                                               |
| GET  | `/dsh-bazaar/providers/<id>/status`            | provider 声明 + 凭据（`derived:true`、`mode:'auto'`、脱敏 `••••9f3c`、`writable:false`）+ 缓存；`failStatus` → 500                             |
| GET  | `/dsh-bazaar/providers/<id>/enabled`           | 全局启用偏好的读写                                                                                                                             |
| GET  | `/dsh-bazaar/providers/<id>/accounts`          | 账号分组（带 `pending` 登录会话投影，供重挂后续上轮询）                                                                                        |
| POST | `/dsh-bazaar/providers/<id>/accounts/action`   | `login`：`region` 缺省落 `cn`，非 `{cn, global}` → 400 `BAZAAR_PARAM_INVALID`（field `region`，`admitted:['cn','global']`）；`poll` / `remove` |
| GET  | `/dsh-bazaar/providers/<id>/connectors`        | 连接器列表（`github`，`transport:'http'`，2 个工具；仅 `workbuddy` `state.connected:true`）                                                    |
| POST | `/dsh-bazaar/providers/<id>/connectors/action` | 连接器动作（`remove` 回 `{removed:true}`）                                                                                                     |
| POST | `/dsh-bazaar/providers/<id>/cache/clear`       | 清缓存，回 `removedEntries`                                                                                                                    |

其余路径一律 404——**假服务不猜**：前端要是打错路由，用例会红，而不是被兜底数据掩盖。

**夹具的自我约束**：`test/two-screen-e2e.test.ts:171-172` 有一条注释——「与真实服务端一致：技能列表只聚合各 provider 自己的 `skillMarket`。记忆能力已下线，夹具不再产出 `memoryMarket` 来源，否则用例会测一个界面上根本不存在的东西」。改夹具前先读这条。

## 3. 用例矩阵（121 个文件 / 1097 条）

条数为逐文件真跑（`node --test test/<file>`）的汇总，与全量一次跑完的 `# tests 1097` 一致（2026-12-02，v1.2.105）。新增 `doubao-login`（9 条）、`doubao-http`（2 条）与 `doubao-provider` 的登录编排 3 条。

| 域                      | 文件                                      | 条数 |
| ----------------------- | ----------------------------------------- | ---- |
| 契约与注册表            | `test/provider-contract.test.ts`          | 9    |
|                         | `test/provider-contract-matrix.test.ts`   | 8    |
|                         | `test/provider-registry.test.ts`          | 10   |
|                         | `test/provider-active-set.test.ts`        | 12   |
|                         | `test/provider-paths.test.ts`             | 8    |
|                         | `test/provider-dispatch.test.ts`          | 9    |
|                         | `test/provider-entry.test.ts`             | 12   |
| 五域编排                | `test/expert-market-domain.test.ts`       | 12   |
|                         | `test/skill-market-domain.test.ts`        | 10   |
|                         | `test/provider-accounts-route.test.ts`    | 6    |
|                         | `test/provider-isolation.test.ts`         | 5    |
|                         | `test/provider-routes.test.ts`            | 18   |
| HTTP 路由               | `test/webui.test.ts`                      | 16   |
|                         | `test/api-http-chain.test.ts`             | 6    |
| 前端两屏                | `test/two-screen-e2e.test.ts`             | 21   |
|                         | `test/hook-order.test.ts`                 | 4    |
|                         | `test/panel-renderers.test.ts`            | 15   |
|                         | `test/login-judgement.test.ts`            | 5    |
|                         | `test/picker-renderers.test.ts`           | 7    |
|                         | `test/screen-core-hook.test.ts`           | 4    |
|                         | `test/notice-scope.test.ts`               | 4    |
|                         | `test/market-remote-search.test.ts`       | 4    |
|                         | `test/provider-selection.test.ts`         | 4    |
|                         | `test/domain-state.test.ts`               | 4    |
|                         | `test/domain-pager.test.ts`               | 7    |
|                         | `test/domain-reloader.test.ts`            | 8    |
|                         | `test/provider-loader.test.ts`            | 5    |
|                         | `test/provider-loader-hook.test.ts`       | 3    |
|                         | `test/active-switcher-hook.test.ts`       | 4    |
|                         | `test/panel-loader.test.ts`               | 6    |
|                         | `test/domain-carry.test.ts`               | 3    |
|                         | `test/composer-market.test.ts`            | 9    |
|                         | `test/market-actions-hook.test.ts`        | 6    |
|                         | `test/session-panel-domain.test.ts`       | 11   |
|                         | `test/settings-login.test.ts`             | 10   |
|                         | `test/settings-panes.test.ts`             | 6    |
| 连接器                  | `test/connector-controller.test.ts`       | 10   |
|                         | `test/connector-gate.test.ts`             | 10   |
|                         | `test/connector-flow.test.ts`             | 11   |
|                         | `test/connector-layered.test.ts`          | 10   |
|                         | `test/connector-provider-store.test.ts`   | 24   |
|                         | `test/connector-real-shapes.test.ts`      | 5    |
|                         | `test/connector-shared-state.test.ts`     | 14   |
|                         | `test/connector-tool-enumeration.test.ts` | 3    |
|                         | `test/connectors.test.ts`                 | 4    |
|                         | `test/connector-auth-kit.test.ts`         | 18   |
|                         | `test/connector-action-plan.test.ts`      | 4    |
|                         | `test/connector-action-buttons.test.ts`   | 8    |
|                         | `test/connector-domain-status.test.ts`    | 4    |
|                         | `test/connector-disabled-ids.test.ts`     | 4    |
|                         | `test/connector-provision.test.ts`        | 21   |
| WorkBuddy 上游          | `test/portal-market.test.ts`              | 12   |
|                         | `test/wb-login.test.ts`                   | 31   |
|                         | `test/wb-vault.test.ts`                   | 20   |
|                         | `test/wb-accounts.test.ts`                | 16   |
|                         | `test/wb-egress-urlconfig.test.ts`        | 9    |
|                         | `test/oauth-flow.test.ts`                 | 43   |
| 技能安装 / 记忆 / patch | `test/skill-install.test.ts`              | 29   |
|                         | `test/mnemon.test.ts`                     | 7    |
|                         | `test/mcp-patch.test.ts`                  | 9    |
|                         | `test/client-skill-actions.test.ts`       | 5    |
|                         | `test/client-expert-actions.test.ts`      | 5    |
| 账号与令牌              | `test/doubao-cookies.test.ts`             | 13   |
| 核心工具函数            | `test/url-join.test.ts`                   | 4    |
|                         | `test/error-message.test.ts`              | 8    |
|                         | `test/auth-required-codes.test.ts`        | 5    |
|                         | `test/confirm-dialog.test.ts`             | 6    |
|                         | `test/pagination-clamp.test.ts`           | 6    |
|                         | `test/map-state.test.ts`                  | 5    |
|                         | `test/optional-injection.test.ts`         | 6    |
|                         | `test/core.test.ts`                       | 14   |
|                         | `test/dpapi-shared.test.ts`               | 4    |
|                         | `test/retry-shared.test.ts`               | 6    |
|                         | `test/unknown-provider-shared.test.ts`    | 4    |
|                         | `test/action-sets-shared.test.ts`         | 5    |
|                         | `test/secret-seal.test.ts`                | 4    |
| 工程约束（元测试）      | `test/baseline.test.ts`                   | 5    |
|                         | `test/dead-exports.test.ts`               | 1    |
|                         | `test/popover-anchor.test.ts`             | 4    |
|                         | `test/layering.test.ts`                   | 6    |
|                         | `test/client-build.test.ts`               | 4    |
|                         | `test/rename-retry.test.ts`               | 7    |
|                         | `test/quality-gate.test.ts`               | 8    |
|                         | `test/legacy-name-scan.test.ts`           | 5    |
|                         | `test/find-dups.test.ts`                  | 4    |
|                         | `test/tool-def.test.ts`                   | 19   |
|                         | `test/temp-dirs.test.ts`                  | 2    |
|                         | `test/harness-guards.test.ts`             | 3    |
|                         | `test/e2e-helpers.test.ts`                | 5    |
|                         | `test/release-script.test.ts`             | 19   |
|                         | `test/a11y-semantics.test.ts`             | 4    |
|                         | `test/account-view.test.ts`               | 6    |
|                         | `test/actions.test.ts`                    | 4    |
|                         | `test/client-name-helpers.test.ts`        | 6    |
|                         | `test/client-providers-fetch.test.ts`     | 4    |
|                         | `test/client-timer-scope.test.ts`         | 4    |
|                         | `test/connector-auth-dialog.test.ts`      | 9    |
|                         | `test/connector-catalog.test.ts`          | 12   |
|                         | `test/connector-credentials.test.ts`      | 10   |
|                         | `test/connector-plugins.test.ts`          | 23   |
|                         | `test/connector-refresh-guard.test.ts`    | 5    |
|                         | `test/connector-store-shared.test.ts`     | 6    |
|                         | `test/connectors-shared-doubao.test.ts`   | 9    |
|                         | `test/connectors-shared.test.ts`          | 11   |
|                         | `test/doubao-connectors.test.ts`          | 40   |
|                         | `test/doubao-experts.test.ts`             | 13   |
|                         | `test/doubao-provider.test.ts`            | 18   |
|                         | `test/doubao-login.test.ts`               | 9    |
|                         | `test/doubao-http.test.ts`                | 2    |
|                         | `test/doubao-skills.test.ts`              | 21   |
|                         | `test/failure-status.test.ts`             | 7    |
|                         | `test/http-gates.test.ts`                 | 10   |
|                         | `test/inline-auth-kit.test.ts`            | 7    |
|                         | `test/net-proxy.test.ts`                  | 4    |
|                         | `test/panel-load-more.test.ts`            | 4    |
|                         | `test/patch-writer.test.ts`               | 6    |
|                         | `test/route-lifecycle.test.ts`            | 2    |
|                         | `test/session-connectors.test.ts`         | 8    |
|                         | `test/settings-card.test.ts`              | 6    |
|                         | `test/update.test.ts`                     | 6    |
|                         | `test/webui-shared.test.ts`               | 11   |

门禁三方对账（三者必须同时成立）：

| 位置                                      | 断言                                                                                                                                                | 当前值                                 |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| `scripts/quality-gate.mjs`（`MIN_TESTS`） | `MIN_TESTS = 1096`，node --test 步校验 `pass >= MIN_TESTS && failed === 0`                                                                          | 实跑 1108 ≥ 1096 ✅                    |
| `test/baseline.test.ts`（声明条数）       | `total >= 1096` 的声明条数下限                                                                                                                      | 声明 1107 ≥ 1096 ✅                    |
| `test/baseline.test.ts`（文件清点）       | 文件数下限 `src ≥ 50` / `scripts ≥ 4` / `test ≥ 100`（只数 `.test.ts`），且必须含 `src/provider/registry.ts` 与 `src/providers/workbuddy/market.ts` | `src` 99 / `scripts` 9 / `test` 123 ✅ |

声明条数按 `^\s*(test|it)\(` 静态数出，实跑条数含循环展开，二者天然有 1 条左右的口径差。

当前实测：`# tests 1108 / # pass 1108 / # fail 0`（声明 1107）。

## 4. 两屏离线回放矩阵（21 条用例）

命令：`node scripts/e2e.mjs --plan ui`（不安装、不启模型、不出网，是最干净的验收入口）。它只跑 `test/two-screen-e2e.test.ts` 一个文件，判定只认子进程的 TAP 汇总行 `# pass N` / `# fail M`——退出码 1 无法区分「跑完了但有红」与「压根没跑起来」（`scripts/e2e.mjs` 的 TAP 汇总判定）。

「屏 A」= 设置页（`settings.section`），「屏 B」= 会话面板（`conversation.input.left`），「上浮面板」= 输入框上方的三胶囊条。两屏都用 `test/ui-harness.ts` 的迷你 React 运行时执行**真实 `dist/client.js`**。

| #   | 用例（`test/two-screen-e2e.test.ts`）                                         | 覆盖点                                                                                                                          |
| --- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| 1   | 屏 A：页签由注册表驱动，每页签固定四块，凭据只读                              | `role=tablist` + `aria-selected` + `aria-controls`；每页签固定四块；凭据 `role="textbox" aria-readonly="true"` 且脱敏           |
| 2   | 屏 A：Provider 栏内建全局启用开关，禁用后写明它不在会话面板显示               | 全局开关与「本会话选了没」是两件事；禁用文案点名影响面                                                                          |
| 3   | 屏 B：全部 Provider 被全局禁用时给空态引导，且一条条目请求都不发              | 全禁用 → 空态引导 + **0 次条目请求**                                                                                            |
| 4   | 屏 A：注册表为空时整块空态，且不渲染页签条                                    | 「暂无已注册的专家库」                                                                                                          |
| 5   | 屏 A：单库失败只红自己，切页签不污染别人，重试与重放各自只打一家              | 只有该页签 `data-error='true'`；切页签不发新请求；「重试」只重发失败那一家                                                      |
| 6   | 屏 A：清理缓存与退出登录都要二次确认，取消不执行                              | 取消发 0 次、确认发 1 次；确认文案点名对象与影响范围                                                                            |
| 7   | 登录轮询：上游 11217「还没扫码」是等待而不是失败                              | `{done:false,pending:true,code:11217}` 不停轮询；授权完成后自动生效                                                             |
| 8   | 登录轮询：设置页在等待授权期间被关掉再打开，仍续上轮询                        | 服务端 `accounts` 分组带 `pending[]`；重挂后按 pending 续轮询并自动变已认证                                                     |
| 9   | 屏 A 与屏 B：零表单单凭证认证，未认证时就地一键认证并自动刷出列表             | 断言 `data-region` 为 `null`（**不再渲染区域下拉**）；绕过界面传 `region:'mars'` → 400 `BAZAAR_PARAM_INVALID`（field `region`） |
| 10  | 屏 B：来源开关组可选（不是必填），全不选时给空态入口                          | `role=group`；全屏 `aria-required` 计数为 **0**；空集被服务端 200 接受                                                          |
| 11  | 屏 B：多库分组并列、跨库同名冲突禁用安装、技能分区只列各库自己的技能市场      | 跨库同名给「冲突」+ 禁用安装 + 0 次请求；绕过 → 409 `BAZAAR_SKILL_NAME_CONFLICT`；**技能分区只有 `skillMarket` 一个来源**       |
| 12  | 屏 B：单分区失败只红自己，重试只重发该库，搜索与分类只在本分区内筛            | 失败隔离；`重试` 只带 `provider=demo`；搜索防抖后带 `provider` + `query`                                                        |
| 13  | 屏 B：当前使用 / 已选 / 未启用来源三种态互相可区分，providerId 只读           | 「选择」→ 一次 `/select` → 「当前使用」+ 禁用「已选」；`providerId` 以只读标签展示                                              |
| 14  | 上浮面板：三个胶囊各自切换，搜索走本地筛，完整面板入口常驻                    | 胶囊切换不重复拉取；本地筛；常驻入口                                                                                            |
| 15  | 上浮面板：新会话 `initialized=false` 自动激活已启用来源，选专家后可退出       | 自动激活；退出走 `/off`；报错不谎报空集                                                                                         |
| 16  | 上浮面板：安装技能提交真实 `skill_id` 而非 slug，本地已装专家行按 plugin 高亮 | 提交 `skillId`（真实 id）；已装行按 `plugin` 高亮                                                                               |
| 17  | 屏 A：`defaultProvider` 为空串时不误报未注册警告，未知 id 时如实提示          | 空串 ≠ 未知；未知 id 如实报                                                                                                     |

**服务端必拒 / 必收清单**（同一批断言里逐条取证）：

- 必拒：非法 `region` → `BAZAAR_PARAM_INVALID`（点名字段；`region` 缺省落 `cn`，不再有「必选」语义）；跨库同名安装 → `BAZAAR_SKILL_NAME_CONFLICT`；路径段与请求体 `providerId` 不一致 → `BAZAAR_PROVIDER_ID_MISMATCH`；未知 provider → `BAZAAR_PROVIDER_UNKNOWN`。
- 必收：`activeProviders: []` 必须以 200 接受（空活跃集是合法状态，不是错误）。
- 只读：凭据值不可写（前端只读容器 + 服务端内联密钥 `BAZAAR_AUTH_INLINE` 拒绝）。

## 5. 全链路 e2e（需要本机 `dsh` CLI）

`node scripts/e2e.mjs [--plan full|connector-only|skills-only|ui]`，产物写 `<out>/report.json`（默认 `.workbuddy/e2e/run`，已 git-ignore）：

| plan             | 证明什么                                                                                         | 前置           |
| ---------------- | ------------------------------------------------------------------------------------------------ | -------------- |
| `ui`             | 两屏离线回放 21 条全绿（TAP `# pass` / `# fail` 写进 `report.json`）                             | 仅 Node        |
| `connector-only` | 安装 → `--dump-config` 能加载本插件 → `bazaar_helper` 的 `action=connector&connectorAction=list` | 本机 `dsh` CLI |
| `skills-only`    | `action=skills` → `action=expert`（选专家）→ 再 `action=skills`（验证提示词合并后的技能清单）    | 同上           |
| `full`           | `connector` + `skills-only` 的全部步骤                                                           | 同上 + 网络    |

驱动方式是**假模型**（`startFakeModel`，说 OpenAI Chat Completions 流式协议），按 `PROMPTS` 计划逐步回工具调用（`scripts/e2e.mjs:329-344`）；每一步的请求体都被记录，用来断言「工具真的被调用过、参数长什么样」。

另有 `--regression`：用 `BAZAAR_LIB_ROOT` 把 `test/connector-shared-state.test.ts` 跑在**已安装的副本**上而不是工作树（`scripts/e2e.mjs:298-300`）——这条闸门是为 0.5.0 那次「同版本号不同字节的陈旧 tgz 溜过去」加的。

e2e 一律用临时 `DSH_HOME`（`--keep-home` 可保留现场排查），**绝不碰真实 `DSH_HOME`**；安装 spec 是 `git+https://github.com/awswt/dsh-bazaar.git`（`--source local` 时用 `file:<repo>`）。`pnpm` 的 `GIT_DEP_PREPARE_NOT_ALLOWED` / `allowBuilds` 构建闸门会被识别为可重试并自动重试一次（`scripts/e2e.mjs:481-489`），其它错误原样报出。

## 6. 静态扫描的反向控制

扫描类用例都自带「反例必须先被抓住」的控制组，否则扫描器写坏了也会全绿：

| 文件                            | 反向控制                                                                                                                                           |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `test/hook-order.test.ts`       | 植入「条件 return 后调 hook」的坏函数必须被抓到；植入「pill 在 boundary 内」必须判 false；植入缺 `getDerivedStateFromError` 的 boundary 必须判失败 |
| `test/settings-card.test.ts`    | 植入两个字面量 id 必须被判出 `uses 0 / literals 2`；植入 `.armory-panel` 必须被判为外来选择器                                                      |
| `test/baseline.test.ts`         | 已知在忽略清单里的老文件必须判「被忽略」，一个不存在的假文件必须判「未忽略」；`.prettierignore` 不接受通配                                         |
| `test/legacy-name-scan.test.ts` | 允许事实表（`workbuddy`、四个上游 host、`BAZAAR_WORKBUDDY_TOKEN`、`providers/workbuddy`）必须命中时**不**报错                                      |
| `test/quality-gate.test.ts`     | 压制清单按 `file+rule` 记计数：新条目与计数增长都判失败；构造一条假违规必须被判出差异                                                              |
| `test/harness-guards.test.ts`   | 逐块结论切分：把多个断言塞进一块必须失败                                                                                                           |

## 7. 未覆盖的面（明确记账）

- **真实浏览器渲染**：`test/ui-harness.ts` 是迷你 React 运行时，覆盖组件树、状态机、`aria-*` 属性与文案，不覆盖 CSS 布局、层叠、焦点环、滚动与真实点击命中。两屏的样式一致性以 `DESIGN.md` 为准，靠人工对照 `design/prototype` 与设置页实机确认。
- **真实上游**：专家中心分页、COS 市场快照、扫码登录、连接器 OAuth 全程未在 CI 里跑；`--plan full` 只在有人值守时手动执行。
- **连接器目录与插件包解包（1.1.0 已补）**：`test/connector-plugins.test.ts`（22 条）用内存里拼的真 zip 覆盖中央目录解析、Range 请求、inflate、缓存与并发合并，`test/connector-catalog.test.ts`（12 条）覆盖游标翻页、页数/墙钟上限、`partial` 标记与三路来源合并。**仍未覆盖**：43.9 MB 真实插件包（`static.workbuddy.cn`）——离线用例里它永远是夹具，包结构变更只能靠真机覆盖安装副本发现。
- **连接器热挂载与凭据通道（1.1.0 已补）**：`test/connector-provision.test.ts`（21 条）用假 loader 覆盖「先落盘再挂载」的顺序、patch 写失败时一次都不碰 loader、`update` 而非重复 `create`、灌载失败时保留落盘的部分成功、卸载幂等、`setDisabled` 只切挂载状态、并发三写、外部改动被版本校验拦下、写队列被失败打断后仍能继续；`test/connector-credentials.test.ts`（9 条）覆盖 ref 命名、六类形状守卫、清空走 `unset` 而不是 `set('')`、坏值与坏 ref 在触达宿主前被拦、宿主抛错折成信封、`describe` 永不回值。**仍未覆盖**：真宿主 `ctx.loader` 的 fiber 生命周期（假 loader 只记录调用）与真 `credentials` 服务的跨进程锁——两者都要真机覆盖安装副本才能验证。
- **Node 24**：见 §1 的验证缺口。
- **Windows 以外的路径/大小写行为**：本机只验了 Windows；`safeJoin` 与路径推导另有用例覆盖跨平台差异，但未在 Linux/macOS 实机跑过。
- **宿主 DSH 的 slot 契约**：用假 ctx（`recordingCtx`）验证注册行为，不验证真宿主的渲染槽位。

## 8. 变更纪律

- 新增/删除用例：同步更新 §3 的条数，并确认仍满足 `test/baseline.test.ts` 的 `total >= 1080` 与文件数下限（不需要改数字，除非把下限往上提）。
- 新增前端状态：先在 §4 矩阵里加一行，再写用例；文案要与 `design/prototype`、`DESIGN.md` 一致。
- 新增假服务路由：必须与真服务同形（错误码、字段名、状态码），并在 §2 的表格里登记。
- 任何「本地假服务掩盖了真服务」的妥协都要写进 §7，而不是留在代码注释里。
- 改了 §1 的环境事实（Node 版本、依赖、CI）必须重跑一次 `npm test` 并把实测数字回填到 §3 末尾。
