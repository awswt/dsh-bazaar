# dsh-bazaar 功能审计报告

> 本报告由 `node scripts/feature-audit.mjs` 生成；编号定义在 `docs/feature-audit.map.mjs`。
> 生成时间：2026-12-02T05:06:52.077Z；层级：`all`；命令：`C:\Users\Administrator\AppData\Local\Doubao\User Data\sandbox_runtime\bases\fa694f517e5995233c80a9a8db5212c2\node\node.exe E:\DSH\workspace\dsh-bazaar\scripts\feature-audit.mjs --layer all`。

## 总览

| 状态 | 数量 |
| ---- | ---- |
| PASS | 119  |
| FAIL | 0    |
| SKIP | 7    |

**判定口径**：`PASS` 必须有本轮命令证据；`SKIP` 不计入通过，必须写原因；`FAIL` 表示该组引用的用例文件非 0 退出。

## 明细

| 编号 | 组                    | 检查项                                      | 状态 | 证据 / 原因                                                                                                                                                                                                                  |
| ---- | --------------------- | ------------------------------------------- | ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F01  | A 安装与宿主装配      | npm pack 包含 lib/client.js 与全部运行文件  | SKIP | 本机 pnpm 11.25.0 在隔离 profile 注册 store 项目时稳定 EBADF（symlink），换 C:/E: 两处 DSH_HOME 均复现；属于包管理器/本机符号链接环境问题，不是插件安装逻辑。F02/F03/F119 记 SKIP，不计 PASS。                               |
| F02  | A 安装与宿主装配      | 隔离 DSH_HOME 安装本地包成功                | SKIP | 本机 pnpm 11.25.0 在隔离 profile 注册 store 项目时稳定 EBADF（symlink），换 C:/E: 两处 DSH_HOME 均复现；属于包管理器/本机符号链接环境问题，不是插件安装逻辑。F02/F03/F119 记 SKIP，不计 PASS。                               |
| F03  | A 安装与宿主装配      | --dump-config 出现 loader 条目              | SKIP | 本机 pnpm 11.25.0 在隔离 profile 注册 store 项目时稳定 EBADF（symlink），换 C:/E: 两处 DSH_HOME 均复现；属于包管理器/本机符号链接环境问题，不是插件安装逻辑。F02/F03/F119 记 SKIP，不计 PASS。                               |
| F04  | A 安装与宿主装配      | boot 后 /dsh-bazaar/providers 路由注册      | PASS | 全部用例通过：provider-entry, route-lifecycle, optional-injection, provider-isolation, session-connectors                                                                                                                    |
| F05  | A 安装与宿主装配      | 热重载后旧路由不残留（精确前缀）            | PASS | 全部用例通过：provider-entry, route-lifecycle, optional-injection, provider-isolation, session-connectors                                                                                                                    |
| F06  | A 安装与宿主装配      | 缺 loader/credentials/webServer 时降级      | PASS | 全部用例通过：provider-entry, route-lifecycle, optional-injection, provider-isolation, session-connectors                                                                                                                    |
| F07  | A 安装与宿主装配      | 重启后会话状态可读                          | PASS | 全部用例通过：provider-entry, route-lifecycle, optional-injection, provider-isolation, session-connectors                                                                                                                    |
| F08  | A 安装与宿主装配      | 子 fiber 不跨会话串台                       | PASS | 全部用例通过：provider-entry, route-lifecycle, optional-injection, provider-isolation, session-connectors                                                                                                                    |
| F09  | B 注册与契约          | register 成功并返回注册记录                 | PASS | 全部用例通过：provider-contract, provider-contract-matrix, provider-registry, provider-active-set, provider-dispatch, unknown-provider-shared, action-sets-shared                                                            |
| F10  | B 注册与契约          | list/get 只给声明面投影，不含 impl          | PASS | 全部用例通过：provider-contract, provider-contract-matrix, provider-registry, provider-active-set, provider-dispatch, unknown-provider-shared, action-sets-shared                                                            |
| F11  | B 注册与契约          | apiVersion/id/displayName/capabilities 校验 | PASS | 全部用例通过：provider-contract, provider-contract-matrix, provider-registry, provider-active-set, provider-dispatch, unknown-provider-shared, action-sets-shared                                                            |
| F12  | B 注册与契约          | 重复注册被拒且原记录不被替换                | PASS | 全部用例通过：provider-contract, provider-contract-matrix, provider-registry, provider-active-set, provider-dispatch, unknown-provider-shared, action-sets-shared                                                            |
| F13  | B 注册与契约          | 未知 provider 统一错误信封                  | PASS | 全部用例通过：provider-contract, provider-contract-matrix, provider-registry, provider-active-set, provider-dispatch, unknown-provider-shared, action-sets-shared                                                            |
| F14  | B 注册与契约          | 声明了域但缺方法被拒                        | PASS | 全部用例通过：provider-contract, provider-contract-matrix, provider-registry, provider-active-set, provider-dispatch, unknown-provider-shared, action-sets-shared                                                            |
| F15  | B 注册与契约          | 未声明域派发被拒                            | PASS | 全部用例通过：provider-contract, provider-contract-matrix, provider-registry, provider-active-set, provider-dispatch, unknown-provider-shared, action-sets-shared                                                            |
| F16  | B 注册与契约          | 活跃集读写与全局启用偏好                    | PASS | 全部用例通过：provider-contract, provider-contract-matrix, provider-registry, provider-active-set, provider-dispatch, unknown-provider-shared, action-sets-shared                                                            |
| F17  | B 注册与契约          | actions 键名不进入契约方法面                | PASS | 全部用例通过：provider-contract, provider-contract-matrix, provider-registry, provider-active-set, provider-dispatch, unknown-provider-shared, action-sets-shared                                                            |
| F18  | C 会话隔离与状态      | sessions schema v3 读写                     | PASS | 全部用例通过：core, provider-isolation, session-connectors, connector-disabled-ids, provider-active-set                                                                                                                      |
| F19  | C 会话隔离与状态      | 会话状态按 provider 分组                    | PASS | 全部用例通过：core, provider-isolation, session-connectors, connector-disabled-ids, provider-active-set                                                                                                                      |
| F20  | C 会话隔离与状态      | 单写者 + 原子写                             | PASS | 全部用例通过：core, provider-isolation, session-connectors, connector-disabled-ids, provider-active-set                                                                                                                      |
| F21  | C 会话隔离与状态      | 并发写不丢更新                              | PASS | 全部用例通过：core, provider-isolation, session-connectors, connector-disabled-ids, provider-active-set                                                                                                                      |
| F22  | C 会话隔离与状态      | A/B 会话专家互不影响                        | PASS | 全部用例通过：core, provider-isolation, session-connectors, connector-disabled-ids, provider-active-set                                                                                                                      |
| F23  | C 会话隔离与状态      | A/B 会话技能/停用连接器互不影响             | PASS | 全部用例通过：core, provider-isolation, session-connectors, connector-disabled-ids, provider-active-set                                                                                                                      |
| F24  | C 会话隔离与状态      | SessionExpertPlugin 挂载与卸载              | PASS | 全部用例通过：core, provider-isolation, session-connectors, connector-disabled-ids, provider-active-set                                                                                                                      |
| F25  | C 会话隔离与状态      | 注销 provider 清本会话分区                  | PASS | 全部用例通过：core, provider-isolation, session-connectors, connector-disabled-ids, provider-active-set                                                                                                                      |
| F26  | C 会话隔离与状态      | 旧文件缺字段按空态处理                      | PASS | 全部用例通过：core, provider-isolation, session-connectors, connector-disabled-ids, provider-active-set                                                                                                                      |
| F27  | D 专家域              | listExperts 分页与总数                      | PASS | 全部用例通过：doubao-experts, expert-market-domain, domain-pager, domain-state, domain-reloader                                                                                                                              |
| F28  | D 专家域              | getExpert 详情字段                          | PASS | 全部用例通过：doubao-experts, expert-market-domain, domain-pager, domain-state, domain-reloader                                                                                                                              |
| F29  | D 专家域              | 分类与搜索                                  | PASS | 全部用例通过：doubao-experts, expert-market-domain, domain-pager, domain-state, domain-reloader                                                                                                                              |
| F30  | D 专家域              | 缓存 TTL 命中                               | PASS | 全部用例通过：doubao-experts, expert-market-domain, domain-pager, domain-state, domain-reloader                                                                                                                              |
| F31  | D 专家域              | refresh/invalidate 清内存与磁盘             | PASS | 全部用例通过：doubao-experts, expert-market-domain, domain-pager, domain-state, domain-reloader                                                                                                                              |
| F32  | D 专家域              | 上游 401 折 AUTH_REQUIRED                   | PASS | 全部用例通过：doubao-experts, expert-market-domain, domain-pager, domain-state, domain-reloader                                                                                                                              |
| F33  | D 专家域              | 网络失败折 MARKET_UNAVAILABLE               | PASS | 全部用例通过：doubao-experts, expert-market-domain, domain-pager, domain-state, domain-reloader                                                                                                                              |
| F34  | D 专家域              | 单库失败不影响其它库                        | PASS | 全部用例通过：doubao-experts, expert-market-domain, domain-pager, domain-state, domain-reloader                                                                                                                              |
| F35  | D 专家域              | 未登录不返回空列表冒充成功                  | PASS | 全部用例通过：doubao-experts, expert-market-domain, domain-pager, domain-state, domain-reloader                                                                                                                              |
| F36  | E 技能域              | 技能市场聚合                                | PASS | 全部用例通过：doubao-skills, skill-market-domain, skill-install, client-skill-actions, domain-carry                                                                                                                          |
| F37  | E 技能域              | 技能分页                                    | PASS | 全部用例通过：doubao-skills, skill-market-domain, skill-install, client-skill-actions, domain-carry                                                                                                                          |
| F38  | E 技能域              | zip 安装                                    | PASS | 全部用例通过：doubao-skills, skill-market-domain, skill-install, client-skill-actions, domain-carry                                                                                                                          |
| F39  | E 技能域              | tar 安装                                    | PASS | 全部用例通过：doubao-skills, skill-market-domain, skill-install, client-skill-actions, domain-carry                                                                                                                          |
| F40  | E 技能域              | 目录结构与 slug 命名                        | PASS | 全部用例通过：doubao-skills, skill-market-domain, skill-install, client-skill-actions, domain-carry                                                                                                                          |
| F41  | E 技能域              | 幂等安装                                    | PASS | 全部用例通过：doubao-skills, skill-market-domain, skill-install, client-skill-actions, domain-carry                                                                                                                          |
| F42  | E 技能域              | 跨库同名冲突                                | PASS | 全部用例通过：doubao-skills, skill-market-domain, skill-install, client-skill-actions, domain-carry                                                                                                                          |
| F43  | E 技能域              | force 覆盖                                  | PASS | 全部用例通过：doubao-skills, skill-market-domain, skill-install, client-skill-actions, domain-carry                                                                                                                          |
| F44  | E 技能域              | 安装后 catalog 可见                         | PASS | 全部用例通过：doubao-skills, skill-market-domain, skill-install, client-skill-actions, domain-carry                                                                                                                          |
| F45  | F 连接器目录          | 连接器 list                                 | PASS | 全部用例通过：connector-catalog, connector-domain-status, connector-action-plan, connector-action-buttons, connector-refresh-guard                                                                                           |
| F46  | F 连接器目录          | 连接器搜索                                  | PASS | 全部用例通过：connector-catalog, connector-domain-status, connector-action-plan, connector-action-buttons, connector-refresh-guard                                                                                           |
| F47  | F 连接器目录          | 游标分页                                    | PASS | 全部用例通过：connector-catalog, connector-domain-status, connector-action-plan, connector-action-buttons, connector-refresh-guard                                                                                           |
| F48  | F 连接器目录          | 七态 stateKey 判定顺序                      | PASS | 全部用例通过：connector-catalog, connector-domain-status, connector-action-plan, connector-action-buttons, connector-refresh-guard                                                                                           |
| F49  | F 连接器目录          | status 筛选词表                             | PASS | 全部用例通过：connector-catalog, connector-domain-status, connector-action-plan, connector-action-buttons, connector-refresh-guard                                                                                           |
| F50  | F 连接器目录          | 外部管理只读                                | PASS | 全部用例通过：connector-catalog, connector-domain-status, connector-action-plan, connector-action-buttons, connector-refresh-guard                                                                                           |
| F51  | F 连接器目录          | unsupported 排序                            | PASS | 全部用例通过：connector-catalog, connector-domain-status, connector-action-plan, connector-action-buttons, connector-refresh-guard                                                                                           |
| F52  | F 连接器目录          | 空态/错误/未授权三态                        | PASS | 全部用例通过：connector-catalog, connector-domain-status, connector-action-plan, connector-action-buttons, connector-refresh-guard                                                                                           |
| F53  | F 连接器目录          | 缓存失效                                    | PASS | 全部用例通过：connector-catalog, connector-domain-status, connector-action-plan, connector-action-buttons, connector-refresh-guard                                                                                           |
| F54  | G 连接器执行          | token 表单校验                              | PASS | 全部用例通过：connector-flow, connector-controller, oauth-flow, connector-credentials, patch-writer, connector-gate, connector-layered, mcp-patch, connector-auth-kit, connector-auth-dialog, connector-provision, net-proxy |
| F55  | G 连接器执行          | token 探测                                  | PASS | 全部用例通过：connector-flow, connector-controller, oauth-flow, connector-credentials, patch-writer, connector-gate, connector-layered, mcp-patch, connector-auth-kit, connector-auth-dialog, connector-provision, net-proxy |
| F56  | G 连接器执行          | OAuth loopback DCR+PKCE                     | PASS | 全部用例通过：connector-flow, connector-controller, oauth-flow, connector-credentials, patch-writer, connector-gate, connector-layered, mcp-patch, connector-auth-kit, connector-auth-dialog, connector-provision, net-proxy |
| F57  | G 连接器执行          | device flow                                 | PASS | 全部用例通过：connector-flow, connector-controller, oauth-flow, connector-credentials, patch-writer, connector-gate, connector-layered, mcp-patch, connector-auth-kit, connector-auth-dialog, connector-provision, net-proxy |
| F58  | G 连接器执行          | server-side 流程                            | PASS | 全部用例通过：connector-flow, connector-controller, oauth-flow, connector-credentials, patch-writer, connector-gate, connector-layered, mcp-patch, connector-auth-kit, connector-auth-dialog, connector-provision, net-proxy |
| F59  | G 连接器执行          | fallbackToToken                             | PASS | 全部用例通过：connector-flow, connector-controller, oauth-flow, connector-credentials, patch-writer, connector-gate, connector-layered, mcp-patch, connector-auth-kit, connector-auth-dialog, connector-provision, net-proxy |
| F60  | G 连接器执行          | loader create/update/remove 顺序            | PASS | 全部用例通过：connector-flow, connector-controller, oauth-flow, connector-credentials, patch-writer, connector-gate, connector-layered, mcp-patch, connector-auth-kit, connector-auth-dialog, connector-provision, net-proxy |
| F61  | G 连接器执行          | patch 持久化+并发+版本校验                  | PASS | 全部用例通过：connector-flow, connector-controller, oauth-flow, connector-credentials, patch-writer, connector-gate, connector-layered, mcp-patch, connector-auth-kit, connector-auth-dialog, connector-provision, net-proxy |
| F62  | G 连接器执行          | refresh 热重连                              | PASS | 全部用例通过：connector-flow, connector-controller, oauth-flow, connector-credentials, patch-writer, connector-gate, connector-layered, mcp-patch, connector-auth-kit, connector-auth-dialog, connector-provision, net-proxy |
| F63  | G 连接器执行          | 本会话停用/启用                             | PASS | 全部用例通过：connector-flow, connector-controller, oauth-flow, connector-credentials, patch-writer, connector-gate, connector-layered, mcp-patch, connector-auth-kit, connector-auth-dialog, connector-provision, net-proxy |
| F64  | G 连接器执行          | 断开三件套与外部只读拒绝                    | PASS | 全部用例通过：connector-flow, connector-controller, oauth-flow, connector-credentials, patch-writer, connector-gate, connector-layered, mcp-patch, connector-auth-kit, connector-auth-dialog, connector-provision, net-proxy |
| F65  | H 账号域（WorkBuddy） | 账号 list/pending 投影                      | PASS | 全部用例通过：wb-login, wb-vault, wb-accounts, portal-market, provider-accounts-route, settings-login                                                                                                                        |
| F66  | H 账号域（WorkBuddy） | region 校验                                 | PASS | 全部用例通过：wb-login, wb-vault, wb-accounts, portal-market, provider-accounts-route, settings-login                                                                                                                        |
| F67  | H 账号域（WorkBuddy） | login→poll→done                             | PASS | 全部用例通过：wb-login, wb-vault, wb-accounts, portal-market, provider-accounts-route, settings-login                                                                                                                        |
| F68  | H 账号域（WorkBuddy） | pending 不当失败                            | PASS | 全部用例通过：wb-login, wb-vault, wb-accounts, portal-market, provider-accounts-route, settings-login                                                                                                                        |
| F69  | H 账号域（WorkBuddy） | cancel/refresh/remove                       | PASS | 全部用例通过：wb-login, wb-vault, wb-accounts, portal-market, provider-accounts-route, settings-login                                                                                                                        |
| F70  | H 账号域（WorkBuddy） | 凭据脱敏                                    | PASS | 全部用例通过：wb-login, wb-vault, wb-accounts, portal-market, provider-accounts-route, settings-login                                                                                                                        |
| F71  | H 账号域（WorkBuddy） | 重开设置页续轮询                            | PASS | 全部用例通过：wb-login, wb-vault, wb-accounts, portal-market, provider-accounts-route, settings-login                                                                                                                        |
| F72  | I 豆包 provider       | 磁盘 cookie 解密                            | PASS | 全部用例通过：doubao-cookies, doubao-provider, doubao-login, doubao-http, doubao-experts, doubao-skills, doubao-connectors, connectors-shared-doubao                                                                         |
| F73  | I 豆包 provider       | host 摘要校验                               | PASS | 全部用例通过：doubao-cookies, doubao-provider, doubao-login, doubao-http, doubao-experts, doubao-skills, doubao-connectors, connectors-shared-doubao                                                                         |
| F74  | I 豆包 provider       | vault save/read/clear                       | PASS | 全部用例通过：doubao-cookies, doubao-provider, doubao-login, doubao-http, doubao-experts, doubao-skills, doubao-connectors, connectors-shared-doubao                                                                         |
| F75  | I 豆包 provider       | 30 天过期                                   | PASS | 全部用例通过：doubao-cookies, doubao-provider, doubao-login, doubao-http, doubao-experts, doubao-skills, doubao-connectors, connectors-shared-doubao                                                                         |
| F76  | I 豆包 provider       | hasAily 只认 suite token                    | PASS | 全部用例通过：doubao-cookies, doubao-provider, doubao-login, doubao-http, doubao-experts, doubao-skills, doubao-connectors, connectors-shared-doubao                                                                         |
| F77  | I 豆包 provider       | 浏览器登录成功（真机）                      | PASS | test/real/doubao-login.mjs：8730ms 完成，40 条 cookie，hasAily=true，vault 落盘，专家 96 条 / 13 分类                                                                                                                        |
| F78  | I 豆包 provider       | 登录超时失败信封                            | PASS | 全部用例通过：doubao-cookies, doubao-provider, doubao-login, doubao-http, doubao-experts, doubao-skills, doubao-connectors, connectors-shared-doubao                                                                         |
| F79  | I 豆包 provider       | 关浏览器从 profile 补读                     | PASS | 全部用例通过：doubao-cookies, doubao-provider, doubao-login, doubao-http, doubao-experts, doubao-skills, doubao-connectors, connectors-shared-doubao                                                                         |
| F80  | I 豆包 provider       | 登录后三域缓存失效                          | PASS | 全部用例通过：doubao-cookies, doubao-provider, doubao-login, doubao-http, doubao-experts, doubao-skills, doubao-connectors, connectors-shared-doubao                                                                         |
| F81  | I 豆包 provider       | skills/connectors 免 aily                   | PASS | 全部用例通过：doubao-cookies, doubao-provider, doubao-login, doubao-http, doubao-experts, doubao-skills, doubao-connectors, connectors-shared-doubao                                                                         |
| F82  | I 豆包 provider       | allowHosts 覆盖豆包域                       | PASS | 全部用例通过：doubao-cookies, doubao-provider, doubao-login, doubao-http, doubao-experts, doubao-skills, doubao-connectors, connectors-shared-doubao                                                                         |
| F83  | I 豆包 provider       | cookie 不进日志/返回值                      | PASS | 全部用例通过：doubao-cookies, doubao-provider, doubao-login, doubao-http, doubao-experts, doubao-skills, doubao-connectors, connectors-shared-doubao                                                                         |
| F84  | J 两屏 UI             | 设置页 provider tabs                        | PASS | 全部用例通过：two-screen-e2e, panel-renderers, picker-renderers, confirm-dialog, login-judgement, popover-anchor, a11y-semantics, hook-order, client-build, settings-panes, settings-login                                   |
| F85  | J 两屏 UI             | 账号/凭据/缓存/连接器四块                   | PASS | 全部用例通过：two-screen-e2e, panel-renderers, picker-renderers, confirm-dialog, login-judgement, popover-anchor, a11y-semantics, hook-order, client-build, settings-panes, settings-login                                   |
| F86  | J 两屏 UI             | 会话面板开关                                | PASS | 全部用例通过：two-screen-e2e, panel-renderers, picker-renderers, confirm-dialog, login-judgement, popover-anchor, a11y-semantics, hook-order, client-build, settings-panes, settings-login                                   |
| F87  | J 两屏 UI             | 专家分区                                    | PASS | 全部用例通过：two-screen-e2e, panel-renderers, picker-renderers, confirm-dialog, login-judgement, popover-anchor, a11y-semantics, hook-order, client-build, settings-panes, settings-login                                   |
| F88  | J 两屏 UI             | 技能分区                                    | PASS | 全部用例通过：two-screen-e2e, panel-renderers, picker-renderers, confirm-dialog, login-judgement, popover-anchor, a11y-semantics, hook-order, client-build, settings-panes, settings-login                                   |
| F89  | J 两屏 UI             | composer 三胶囊                             | PASS | 全部用例通过：two-screen-e2e, panel-renderers, picker-renderers, confirm-dialog, login-judgement, popover-anchor, a11y-semantics, hook-order, client-build, settings-panes, settings-login                                   |
| F90  | J 两屏 UI             | popover 首帧锚点（v1.2.104 回归）           | PASS | 全部用例通过：two-screen-e2e, panel-renderers, picker-renderers, confirm-dialog, login-judgement, popover-anchor, a11y-semantics, hook-order, client-build, settings-panes, settings-login                                   |
| F91  | J 两屏 UI             | 登录块三态                                  | PASS | 全部用例通过：two-screen-e2e, panel-renderers, picker-renderers, confirm-dialog, login-judgement, popover-anchor, a11y-semantics, hook-order, client-build, settings-panes, settings-login                                   |
| F92  | J 两屏 UI             | 连接器授权弹层                              | PASS | 全部用例通过：two-screen-e2e, panel-renderers, picker-renderers, confirm-dialog, login-judgement, popover-anchor, a11y-semantics, hook-order, client-build, settings-panes, settings-login                                   |
| F93  | J 两屏 UI             | notice/confirm                              | PASS | 全部用例通过：two-screen-e2e, panel-renderers, picker-renderers, confirm-dialog, login-judgement, popover-anchor, a11y-semantics, hook-order, client-build, settings-panes, settings-login                                   |
| F94  | J 两屏 UI             | a11y/键盘/焦点                              | PASS | 全部用例通过：two-screen-e2e, panel-renderers, picker-renderers, confirm-dialog, login-judgement, popover-anchor, a11y-semantics, hook-order, client-build, settings-panes, settings-login                                   |
| F95  | J 两屏 UI             | 真机布局无跳动                              | PASS | 真机三胶囊逐个点击弹层均在 1279×820 视口内，Esc 可关；完整面板在视口内；截图 .workbuddy/audit/shots/                                                                                                                         |
| F96  | K HTTP 与安全         | 非允许方法 405                              | PASS | 全部用例通过：http-gates, api-http-chain, provider-routes, auth-required-codes, url-join, provider-paths, secret-seal, dpapi-shared, webui-shared                                                                            |
| F97  | K HTTP 与安全         | 跨源请求 403                                | PASS | 全部用例通过：http-gates, api-http-chain, provider-routes, auth-required-codes, url-join, provider-paths, secret-seal, dpapi-shared, webui-shared                                                                            |
| F98  | K HTTP 与安全         | body 超限 400                               | PASS | 全部用例通过：http-gates, api-http-chain, provider-routes, auth-required-codes, url-join, provider-paths, secret-seal, dpapi-shared, webui-shared                                                                            |
| F99  | K HTTP 与安全         | providerId mismatch                         | PASS | 全部用例通过：http-gates, api-http-chain, provider-routes, auth-required-codes, url-join, provider-paths, secret-seal, dpapi-shared, webui-shared                                                                            |
| F100 | K HTTP 与安全         | 错误码/状态码矩阵                           | PASS | 全部用例通过：http-gates, api-http-chain, provider-routes, auth-required-codes, url-join, provider-paths, secret-seal, dpapi-shared, webui-shared                                                                            |
| F101 | K HTTP 与安全         | URL 白名单                                  | PASS | 全部用例通过：http-gates, api-http-chain, provider-routes, auth-required-codes, url-join, provider-paths, secret-seal, dpapi-shared, webui-shared                                                                            |
| F102 | K HTTP 与安全         | https/userinfo 拒绝                         | PASS | 全部用例通过：http-gates, api-http-chain, provider-routes, auth-required-codes, url-join, provider-paths, secret-seal, dpapi-shared, webui-shared                                                                            |
| F103 | K HTTP 与安全         | 凭据不回落明文                              | PASS | 全部用例通过：http-gates, api-http-chain, provider-routes, auth-required-codes, url-join, provider-paths, secret-seal, dpapi-shared, webui-shared                                                                            |
| F104 | K HTTP 与安全         | 不跨库取凭据                                | PASS | 全部用例通过：http-gates, api-http-chain, provider-routes, auth-required-codes, url-join, provider-paths, secret-seal, dpapi-shared, webui-shared                                                                            |
| F105 | K HTTP 与安全         | 响应不含 uid/token/path                     | PASS | 全部用例通过：http-gates, api-http-chain, provider-routes, auth-required-codes, url-join, provider-paths, secret-seal, dpapi-shared, webui-shared                                                                            |
| F106 | K HTTP 与安全         | vault 0600/目录 0700                        | PASS | 全部用例通过：http-gates, api-http-chain, provider-routes, auth-required-codes, url-join, provider-paths, secret-seal, dpapi-shared, webui-shared                                                                            |
| F107 | L 工具与命令          | bazaar_helper schema                        | PASS | 全部用例通过：tool-def, provider-entry, actions, provider-routes, account-view                                                                                                                                               |
| F108 | L 工具与命令          | status/providers 动作                       | PASS | 全部用例通过：tool-def, provider-entry, actions, provider-routes, account-view                                                                                                                                               |
| F109 | L 工具与命令          | experts/expert 动作                         | PASS | 全部用例通过：tool-def, provider-entry, actions, provider-routes, account-view                                                                                                                                               |
| F110 | L 工具与命令          | skills/install/set-skills 动作              | PASS | 全部用例通过：tool-def, provider-entry, actions, provider-routes, account-view                                                                                                                                               |
| F111 | L 工具与命令          | connector 动作                              | PASS | 全部用例通过：tool-def, provider-entry, actions, provider-routes, account-view                                                                                                                                               |
| F112 | L 工具与命令          | account 动作                                | PASS | 全部用例通过：tool-def, provider-entry, actions, provider-routes, account-view                                                                                                                                               |
| F113 | L 工具与命令          | /bazaar 解析与 provider 缺省                | PASS | 全部用例通过：tool-def, provider-entry, actions, provider-routes, account-view                                                                                                                                               |
| F114 | M 更新与发布          | update 路由                                 | PASS | 全部用例通过：update, release-script, client-build, baseline, quality-gate                                                                                                                                                   |
| F115 | M 更新与发布          | 版本比较                                    | PASS | 全部用例通过：update, release-script, client-build, baseline, quality-gate                                                                                                                                                   |
| F116 | M 更新与发布          | 资产白名单                                  | PASS | 全部用例通过：update, release-script, client-build, baseline, quality-gate                                                                                                                                                   |
| F117 | M 更新与发布          | package files                               | PASS | 全部用例通过：update, release-script, client-build, baseline, quality-gate                                                                                                                                                   |
| F118 | M 更新与发布          | client build 逐字节一致                     | PASS | 全部用例通过：update, release-script, client-build, baseline, quality-gate                                                                                                                                                   |
| F119 | M 更新与发布          | release 脚本与安装副本同步                  | SKIP | 本机 pnpm 11.25.0 在隔离 profile 注册 store 项目时稳定 EBADF（symlink），换 C:/E: 两处 DSH_HOME 均复现；属于包管理器/本机符号链接环境问题，不是插件安装逻辑。F02/F03/F119 记 SKIP，不计 PASS。                               |
| F120 | N 真机集成            | DSH 启动加载无抛错                          | PASS | 真机窗口《豆包工作会话测试》ready=complete，三胶囊存在；插件相关 console error=0（宿主 /api/changes.summary 404 已单列）                                                                                                     |
| F121 | N 真机集成            | 三胶囊首帧                                  | PASS | 真机 DOM 三胶囊：专家/技能/连接器，aria-label 与 data-kind 齐全                                                                                                                                                              |
| F122 | N 真机集成            | 设置页真机                                  | SKIP | 真机页面没有可定位的设置入口（未打开设置页），未做伪断言                                                                                                                                                                     |
| F123 | N 真机集成            | 会话面板真机                                | SKIP | 真机页面没有挂载会话面板（.bz-panel 不存在），未做伪断言                                                                                                                                                                     |
| F124 | N 真机集成            | 豆包登录真机                                | PASS | 真实 DSH 路由 POST /dsh-bazaar/providers/doubao/actions/login 200：40 条 cookie、hasAily=true、vault 落盘；UI 点「立即登录认证」后 toast「当前登录态已包含伙伴市场凭据」且专家列表出现豆包专家                               |
| F125 | N 真机集成            | 真实专家/技能/连接器（有限）                | PASS | 真实 DSH 路由 GET /providers/doubao/experts 200：total=96、首条 PPT 制作专家；UI 专家列表出现豆包来源条目                                                                                                                    |
| F126 | N 真机集成            | 跨会话隔离与工具可见                        | SKIP | 跨会话隔离与工具可见需要再开一个会话做写入/对比；本轮未执行，未做伪断言                                                                                                                                                      |

## 离线用例文件

| 文件                     | 结果 | tests | pass | fail |
| ------------------------ | ---- | ----- | ---- | ---- |
| a11y-semantics           | PASS | 4     | 4    | 0    |
| account-view             | PASS | 6     | 6    | 0    |
| action-sets-shared       | PASS | 5     | 5    | 0    |
| actions                  | PASS | 4     | 4    | 0    |
| api-http-chain           | PASS | 6     | 6    | 0    |
| auth-required-codes      | PASS | 5     | 5    | 0    |
| baseline                 | PASS | 5     | 5    | 0    |
| client-build             | PASS | 4     | 4    | 0    |
| client-skill-actions     | PASS | 5     | 5    | 0    |
| confirm-dialog           | PASS | 6     | 6    | 0    |
| connector-action-buttons | PASS | 8     | 8    | 0    |
| connector-action-plan    | PASS | 4     | 4    | 0    |
| connector-auth-dialog    | PASS | 9     | 9    | 0    |
| connector-auth-kit       | PASS | 18    | 18   | 0    |
| connector-catalog        | PASS | 12    | 12   | 0    |
| connector-controller     | PASS | 10    | 10   | 0    |
| connector-credentials    | PASS | 10    | 10   | 0    |
| connector-disabled-ids   | PASS | 4     | 4    | 0    |
| connector-domain-status  | PASS | 4     | 4    | 0    |
| connector-flow           | PASS | 11    | 11   | 0    |
| connector-gate           | PASS | 10    | 10   | 0    |
| connector-layered        | PASS | 10    | 10   | 0    |
| connector-provision      | PASS | 21    | 21   | 0    |
| connector-refresh-guard  | PASS | 5     | 5    | 0    |
| connectors-shared-doubao | PASS | 9     | 9    | 0    |
| core                     | PASS | 14    | 14   | 0    |
| domain-carry             | PASS | 3     | 3    | 0    |
| domain-pager             | PASS | 7     | 7    | 0    |
| domain-reloader          | PASS | 8     | 8    | 0    |
| domain-state             | PASS | 4     | 4    | 0    |
| doubao-connectors        | PASS | 40    | 40   | 0    |
| doubao-cookies           | PASS | 13    | 13   | 0    |
| doubao-experts           | PASS | 13    | 13   | 0    |
| doubao-http              | PASS | 2     | 2    | 0    |
| doubao-login             | PASS | 8     | 8    | 0    |
| doubao-provider          | PASS | 18    | 18   | 0    |
| doubao-skills            | PASS | 21    | 21   | 0    |
| dpapi-shared             | PASS | 4     | 4    | 0    |
| expert-market-domain     | PASS | 12    | 12   | 0    |
| hook-order               | PASS | 4     | 4    | 0    |
| http-gates               | PASS | 10    | 10   | 0    |
| login-judgement          | PASS | 5     | 5    | 0    |
| mcp-patch                | PASS | 9     | 9    | 0    |
| net-proxy                | PASS | 4     | 4    | 0    |
| oauth-flow               | PASS | 43    | 43   | 0    |
| optional-injection       | PASS | 6     | 6    | 0    |
| panel-renderers          | PASS | 15    | 15   | 0    |
| patch-writer             | PASS | 6     | 6    | 0    |
| picker-renderers         | PASS | 7     | 7    | 0    |
| popover-anchor           | PASS | 6     | 6    | 0    |
| portal-market            | PASS | 12    | 12   | 0    |
| provider-accounts-route  | PASS | 6     | 6    | 0    |
| provider-active-set      | PASS | 12    | 12   | 0    |
| provider-contract        | PASS | 9     | 9    | 0    |
| provider-contract-matrix | PASS | 8     | 8    | 0    |
| provider-dispatch        | PASS | 9     | 9    | 0    |
| provider-entry           | PASS | 12    | 12   | 0    |
| provider-isolation       | PASS | 5     | 5    | 0    |
| provider-paths           | PASS | 8     | 8    | 0    |
| provider-registry        | PASS | 10    | 10   | 0    |
| provider-routes          | PASS | 18    | 18   | 0    |
| quality-gate             | PASS | 8     | 8    | 0    |
| release-script           | PASS | 19    | 19   | 0    |
| route-lifecycle          | PASS | 2     | 2    | 0    |
| secret-seal              | PASS | 4     | 4    | 0    |
| session-connectors       | PASS | 8     | 8    | 0    |
| settings-login           | PASS | 10    | 10   | 0    |
| settings-panes           | PASS | 6     | 6    | 0    |
| skill-install            | PASS | 29    | 29   | 0    |
| skill-market-domain      | PASS | 10    | 10   | 0    |
| tool-def                 | PASS | 19    | 19   | 0    |
| two-screen-e2e           | PASS | 21    | 21   | 0    |
| unknown-provider-shared  | PASS | 4     | 4    | 0    |
| update                   | PASS | 6     | 6    | 0    |
| url-join                 | PASS | 4     | 4    | 0    |
| wb-accounts              | PASS | 16    | 16   | 0    |
| wb-login                 | PASS | 31    | 31   | 0    |
| wb-vault                 | PASS | 20    | 20   | 0    |
| webui-shared             | PASS | 11    | 11   | 0    |

## 已知边界

- `host` 层依赖本机 `dsh` CLI 与隔离 `DSH_HOME`，不是每个 CI 环境都能跑；没跑就记 SKIP。
- `real` 层依赖真实 DSH 与 CDP 端口；需要先带 `--remote-debugging-port` 启动。
- 离线用例里仍有假上游/假宿主；真实上游结果只作为 `real` 层证据，不混写。
