# Changelog

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 与语义化版本。

**版本序列已重置**：旧 `1.x` JavaScript 架构（`1.0.0` – `1.2.114`，源码在 `lib/`）于 2026-12-02 整体退役，仓库从 `0.0.1` 重新起算（TypeScript 标准仓库）。旧版本的变动记录保留在文末「历史归档」，对应的 GitHub Release 与 Tag 已清除。

逐版的安装包哈希、字节数与改动文件清单由 `npm run release` 生成在 `docs/releases/vX.Y.Z.md`，本文件只记变动本身。

## 0.0.2

### 新增

- **内置第三方市场源**（`src/core/third-party-markets.ts`）：技能市场支持并列接入第三方索引源，内置「精选」`official.json` 与 `https://skills.sh`；设置页新增「内置第三方市场」区块，可按 **技能 / 专家 / 连接器** 三组添加（GitHub `owner/repo` 或 JSON 索引 URL）、启用/停用与移除，状态持久化到 `<DSH_HOME>/bazaar/third-party-markets.json`（原子替换 + 串行写队列）。第三方技能与内置来源同屏分组展示，安装仍落 `<projectRoot>/.dsh/skills/<slug>/`，并复用跨源同名冲突保护。专家与连接器源当前为预留配置位（Demo），不执行远端拉取。
- **旧式 SSE 连接器桥**（`src/core/legacy-sse-bridge.mjs`）：宿主 MCP 只接受 `stdio` / `streamable-http`，声明 `transport: sse` 的连接器原先会被 schema 拒绝、表现为「连上了但 tools/list = 0」。现在挂载时自动改写为 `stdio` + 本机桥，把 HTTP+SSE 端点的 JSON-RPC 原样转发；构建期由 `scripts/copy-assets.mjs` 同步到 `dist/core/`。
- **会话级连接器启用态持久化**：会话连接器从「单向停用名单」升级为 `enabled` / `disabled` 双态，记录 `serverName`，重启后按 epoch 回灌（并发写不会用陈旧快照覆盖），并按会话串行写队列落盘；`connectorNamesFor()` 判定前先等回灌完成。
- **会话技能按来源分组**：会话内的市场技能状态由扁平数组改为按 `providerId` 分组（`marketSkills: Record<string, SessionMarketSkillRef[]>`），新增 `flattenMarketSkills()` / `countMarketSkills()`；技能 provider 以 `bazaar-market-skills-<suffix>` 命名空间挂载，失效时统一 `invalidate()`。
- **第三方市场 HTTP 面**：新增 `GET/POST /dsh-bazaar/third-party-markets`（列表 / 添加 / 启停 / 移除）；`/dsh-bazaar/skill-market` 在「技能市场」分类下并列返回第三方源分组；`/dsh-bazaar/skill-install` 支持 `tp:` 前缀与 `providerId=third-party-market` 的第三方技能安装。
- **对话栏自适应收纳**（`src/client/hooks/composer-responsive.ts`）：胶囊按宽度在「全展开 → 紧凑副标 → 无副标 → 逐项收纳进 `···`」之间切换，只测量同级兄弟与尾随按钮，避免 ResizeObserver 振荡；收纳项保持键盘可达与 `aria-*` 语义。

### 变更

- **模型工具输出统一走 `formatActionResult()`**：`JSON.stringify(undefined)` 返回 `undefined` 会让宿主播报 `invalid output: value is not lossless JSON`；空结果统一折成 `null`。
- **多来源视图并行化**（`src/provider/domains.ts`）：专家 / 技能 / 连接器分组由串行 `for + await` 改为 `Promise.all`；连接器域增加 `pageOptions()` 校验与服务端分页（`offset` / `hasMore`），total 跨组汇总；技能域透传 `skillsRootDir`。
- **目录摘要 30s 缓存**：`catalogSummary` 加 30 秒缓存（WorkBuddy 门户单次 0.5~0.9s），只在装卸插件时失效。
- **连接器条目紧凑投影**：豆包 300+ 条目录带长文本，列表只回紧凑字段，批量接口不再整包回传。

### 修复

- **OAuth 并发轮询一次性 code 被重复消费**：标准 MCP OAuth 增加 state 单飞锁与 60s 完成结果缓存，晚到轮询幂等返回同一终态，不再穿透到豆包上游 `/oauth/status`；state 记录带 TTL 自动清理。
- **豆包空快照被当成新鲜缓存**：登录前的一次空响应会把 `[]` 存成 TTL 内的真相，之后带 query 的列表恒为空；现在空快照不再视为有效缓存。
- **已存凭据仍反复要求授权**：扫描宿主 credentials 中已保存的本机凭据，已存凭据的条目默认视作已授权。
- **credential 模板被 URL 编码**：查询参数必须拼原始模板串，走 `URLSearchParams` 会把 `${...}` 编成 `%24%7B...%7D`，宿主再也认不出凭据模板。
- **「已清除授权」是假话**：断开连接器时同步清掉宿主 credentials 里该连接器留下的全部字段令牌（多字段连接器逐字段清理），否则下次连接会复用旧 token。
- **标称免鉴权端点假挂载**：对声明 `authMode: none` 的远端 HTTP 端点，连接前做一次轻量 401 探测；确认要求 Bearer / OAuth 时切入授权流程，离线与网络异常一律不误伤。
- **DCR 403 被一句 404 掩盖**：平台公开动态注册端点但以 403 拒绝非受信任回调时，先尝试转入平台代管授权；平台同样未开通（404）时保留并合并原始 403 原因。
- **设置页清除连接器授权语义**：统一走 `disconnect`（卸载 + 清凭据），不再发 provider 级 `remove`；`docs/connector-market.md` §6.3 / §9.1 同步补齐双写顺序与 SSE 桥说明。

## 0.0.1

### 升级须知（破坏性版本序列变更）

- 已安装 `1.2.x` 的 DSH 实例内置更新器按语义化版本比较，会判定「本地版本更高」而**不会**提示更新。请手动安装一次 `dsh-bazaar-0.0.1.tgz`（`dsh plugin --profile <profile> add <tgz 路径>`），此后 `0.0.2+` 恢复正常自更新。

### 重构

- **全量迁移为严格 TypeScript 标准仓库**：源码收敛到 `src/`（`types` / `provider` / `core` / `providers` / `client` 四层单向依赖），`tsc` 编译到 `dist/`（ESM `.js` + `.d.ts`），包入口统一走 `exports` 的 `types` + `import` 条件导出。
- **前端真模块化**：原 `lib/client/` 14 个共享 `var` 闭包切片改为 38 个独立 TS 模块 + 4 个 CSS 文件，经 esbuild（`react`/`react-dom` external）打包为符合 DSH `ModuleLoader` 契约的单产物 `dist/client.js`；三处历史 ESLint/Prettier 免检豁免全部取消。
- **工程底座**：`tsconfig.json` / `build` / `client` / `test` 四份严格配置（`strict`、`noUncheckedIndexedAccess`、`verbatimModuleSyntax`、`erasableSyntaxOnly`），ESLint 10 + typescript-eslint 抑制基线清零，Prettier 覆盖全部 `src` / `test` / `scripts`。
- **质量门升级**：`npm run check` 新增三份 tsconfig 类型检查与 `dist/client.js` 逐字节一致性校验，共 9 项全绿；`npm run typecheck` 会先编译服务端产物，保证 `test/` 对 `dist/` 的类型引用可解析。
- **测试套件**：123 个 `.test.ts` / 1107 条用例全部迁移到 `test/`，对编译产物 `dist/` 运行；`layering`、`tool-def`、`client-build`、`dead-exports`、`hook-order`、`a11y-semantics`、`legacy-name-scan` 等静态守卫保留反向控制。
- **历史清零**：删除 123 份 `docs/releases/v1.*.md`、122 个本地发布包目录，并清除远端 119 个旧 Release 与 121 个旧 Tag（`v1.0.6` / `v1.0.7` 为无 Release 的孤儿标签），从 `v0.0.1` 重新发版。

## 历史归档（旧 JavaScript 架构，已退役）

## 1.2.3

### 新增

- `package.json` 的 `exports` 补 `./providers/doubao`：此前豆包 provider 只能被 `lib/index.js` 内部 import，第三方宿主与探针脚本只能写包内相对路径（或 `file:///…` 绝对路径）。现在可按 `dsh-bazaar/providers/doubao` 直接取 `createDoubaoProvider` / `registerDoubaoProvider`。

## 1.2.2

### 修复

- **豆包技能 / 连接器分页游标读错字段**：上游 `plugins` / `skill_packages` 分页块只有 `has_more` / `items` / `next_page_token` / `total`，没有 `page_token`；`connectors.js` 与 `skills.js` 都读 `page_token`，恒得空串后循环第一轮就 break——表现为「连接器只有 51 条、技能只有 71 条」而**不报错**。改读 `next_page_token` 后实测连接器 327 条、技能 203 条（153 个技能包带预览）。`experts.js` 本来就读对。
- **三域 `invalidate()` 只清内存不删磁盘快照**：`load()` 在 `refresh !== true` 时会读盘，盘上快照仍在 TTL 内就复用，于是 `actions.invalidate()` 名义生效、实际读回旧数据（刚扫码登录仍看到旧空态即此因）。`lib/util.js` 新增 `removeFileQuietly()`，三域 `invalidate()` 保持同步签名、内部 fire-and-forget 删掉各自的缓存文件；三个测试文件各补一条反向用例（写盘 → `invalidate()` → 断言文件已消失 → 再 load 必须打到上游）。

## 1.2.1

### 文档

- README 首段写明内置 `workbuddy` + `doubao` 两家 provider，豆包只声明 `expertMarket` / `skillMarket` / `connectorMarket` 三域。
- 数据与凭据目录树补 `vault/session.json`；补豆包浏览器登录态的凭据原则与「未登录返 `BAZAAR_AUTH_MISSING` 信封而非空列表」的契约。
- 开发与校验表的用例口径更新为 59 文件 / 673 条、下限 672。

## 1.2.0

### 新增

- `lib/providers/doubao/`：豆包作为第二个 provider 接入，专家 96、技能包 156（203 技能）、连接器 161 三域全接入。登录态走本库自己的 vault（`sealJson` + 0600），**不读别家 vault**、不依赖 `dsh-connect-doubao`；未登录时 `expertMarket` 返 `BAZAAR_AUTH_MISSING` 信封而不是空列表。
- 技能安装三级降级：`local-copy`（本地 `.skills` 目录整包复制）→ `markdown-only`（只有 `SKILL.md`，标 `partial`）→ 失败。上游没有整包下载通道（`get_download_link` / `batch_get_package_urls` 恒空），唯一正文通道是 `manage/get_detail` + `include_markdown:true`。
- 连接器：有明文 `mcp_config` 标 `connectable`、无则标 `needs-config`（走豆包侧 OAuth，本机拿不到端点）；写动作收敛为 `copy-config`（`dz_` 前缀的 cordis patch 片段），其余 8 个动作显式返 `CONNECTOR_ACTION_UNSUPPORTED`。缓存三级 memory → disk → live，上游不可用但有旧值时返 `source: 'stale'` 而不是谎报「没有连接器」。
- `lib/util.js` 新增 `renameWithRetry()`：修掉 Windows 上三处同源的 `EPERM rename` 竞态（`writeJsonAtomic` 与技能安装的 `renameIntoPlace` 共用一处重试）。
- 新增 74 条用例（cookies 13 / experts 12 / skills 19 / connectors 24 / provider 14），条数门槛 226 → 672。

## 1.1.0

### 新增

- `lib/net-proxy.js`：Windows 系统代理（WinINET `ProxyEnable` / `ProxyServer`）与 `HTTPS_PROXY` / `HTTP_PROXY` HTTP `CONNECT` 隧道自动穿透，解决 `github.com` 等外部 OAuth 端点在开启系统代理的 Windows 环境下主进程 `fetch()` 直连超时的问题；同时为设备码轮询增加瞬时网络抖动容错，单次 `fetch failed` / 超时不中断会话。
- `lib/secret-seal.js`：认证票据静态加密保险箱（AES-256-GCM 密文信封 `{ v: 1, alg: 'aes-256-gcm', iv, tag, data }` + Windows DPAPI `DataProtectionScope.CurrentUser` 主密钥 `.vault-key.dpapi`，冷启动自动加解密，子进程显式环境变量白名单隔离宿主环境变量；非 Windows 环境退回 0600 `.vault-key`）。
- 无回调 RFC 8628 设备码流（Device Flow）：`lib/oauth-flow.js` 新增 `requestDeviceCode()` / `pollDeviceToken()` 与 `normalizeServerMetadata()` 的 `deviceAuthorizationEndpoint` 解析；`connector-store.js` 为 GitHub 等不支持 DCR 但提供设备码端点的服务商提供一键无回调授权（内置公开 `client_id`，支持配置 `githubClientId` / `oauthClients` 覆盖）；前端 `ConnectorAuthDialog` 新增 `device-code` 态（8 位授权码 + 一键复制 + 验证链接 + 自动轮询）。
- WorkBuddy `server-side` 官方代理通道：`lib/providers/workbuddy/portal.js` 新增 `/v2/as/connector/oauth/<oauthName>/{start,status,accesstoken,revoke}` 接口，`ima-mcp` 等不公开标准 PRM/OAuth 元数据的连接器可在已登录 WorkBuddy 后一键走官方代理授权。
- 动态客户端注册（DCR）受信任平台白名单拒收（如 QQ 邮箱 403 / 自选股 400）与无标准 OAuth 元数据连接器的友好中文诊断及 `fallbackToToken` 手动令牌降级表单。
- `lib/providers/workbuddy/connector-plugins.js`：WorkBuddy 官方连接器插件包的按需读取。43.9 MB 的 zip 只用两次 Range 请求就能取到单个连接器的 `mcp.json` 与 `.codebuddy-plugin/plugin.json`——先用尾部 1.5 MB 窗口拿中央目录，再按偏移取本地头 + 压缩体，`inflateRawSync` 解开。索引（带 `mcp.json` / CLI 分类识别）落 `<cacheDir>/connector-plugins-index.json`，带 TTL；服务端若对 Range 回 200，直接判「不可用」而不是把 43 MB 读进内存。
- `lib/providers/workbuddy/connector-catalog.js`：provider 自己的连接器目录。按上游的 `start` 游标翻页（`page_size` 硬上限 20），一次刷新同时受「页数」与「墙钟」两道闸门约束，到点如实标 `partial` 而不是假装拉全了；内存 → 落盘 → 刷新的三级缓存，并发调用合并成一次。
- `lib/connector-provision.js`：连接器的热挂载通道。`ctx.loader` 的 `create/update/remove` 让「点连接」当场生效，profile 的 `cordis.patch.yml` 负责重启后仍在——**先落盘、再挂载**（反过来会得到「本进程能用、重启就消失」的幽灵连接），断开时顺序相反。读-改-写走每进程一条队列 + 内容 sha256 版本校验，`profile patch changed since it was read` 拦住并发覆盖。条目 id 用 `bz-` 前缀、serverName 强制 `bz_` 前缀，避开 `dsh-mcp-connector` 的命名空间。
- `lib/connector-credentials.js`：连接器令牌的写入通道（入口动态探测 `ctx.get('credentials')` + `ctx.inject(['credentials'])`）。访问凭据落宿主的 credentials 服务（本机 `~/.dsh/.credentials.yaml`），MCP 条目里只写 `Bearer ${credential:REF}` 模板，`expandTemplates: true` 显式打开；`refreshToken` 与 `clientSecret` 仅存入 `vault/connectors/<sha256(id)>.json` 加密保险箱，绝不写进明文 `.credentials.yaml` `_REFRESH` 键或 `connectors.json`。令牌形状守卫拦六类真实事故值；清空走 `unset`；`describe` 只回存在性，永不回值。
- `lib/oauth-flow.js` 与 `lib/oauth-session.js`：OAuth 2.1 协议层（RFC 9728 受保护资源元数据、RFC 8414 授权服务器元数据、PKCE S256、RFC 7591 动态客户端注册、RFC 8628 设备码流、授权码兑换与刷新）与纯内存会话表（快照刻意省略 `verifier` / `clientSecret` / `deviceCode` / `tokens`）。
- 会话级停用表落盘：`lib/session.js` 新增 `disabledConnectors`，`readDisabledConnectors` / `writeDisabledConnectors` 走既有唯一写入口；`test/secret-seal.test.mjs`、`test/connector-plugins.test.mjs`、`test/connector-catalog.test.mjs`、`test/connector-provision.test.mjs`、`test/connector-credentials.test.mjs`、`test/oauth-flow.test.mjs`、`test/session-connectors.test.mjs`、`test/connector-auth-dialog.test.mjs` 全面覆盖新增路径及反向控制。
- 授权轮询撞名与单飞修复：前端授权会话 id 改走 `authorizeSessionId`，服务端并发 `poll` 加 `exchanging` 单飞锁防止重复消耗一次性授权码，失败后自动清理 `authorizing` 状态不卡死；插件 `timeout` 秒/毫秒单位自适应归一（`< 1000` 乘 `1000`）。

### 安全与隐私强化

- `lib/wb-vault.js` 上升到 `version: 2` 密文格式：`account` 与 `auth` 全量密封存储，读取旧 `version: 1` 明文记录时自动升级重写为密文格式。
- `describeAccount()`、`wb-vault.summary()`、`wb-accounts.list()`、`connector.status()`、`bazaar_helper` 工具（`status` / `account` / `connector`）及 WebUI 路由彻底剥离 `uid`、`uin`、`nickname`、`avatarUrl`、明文令牌和本机文件系统路径（`dir` / `file` / `patchPath`），防止通过插件获取或泄露个人用户数据与凭据。

### 改变

- `listBuddyConnectors` 改用游标翻页（`start` / `page_size: 20`）；`normalizeBuddyConnector` 识别 CLI-only / skill-only 套件为 `unsupported` 且列表排序排在可连接 MCP 之后。
- `combinedConnectorViews()` 重写为三路来源合并（`plugin` / `catalog` / `external`），`connector-store.js` 上到 schema v2 与 12 个动作（新增 `connect` / `disconnect` / `enable` / `disable` / `refresh`），外部管理连接以 `BAZAAR_CONNECTOR_EXTERNAL` 只读保护。
- `lib/mcp-patch.js` 增加 `expandTemplates` 支持；`lib/webui.js` 注册 `GET /dsh-bazaar/oauth/callback`；`allowHosts` 增加 `static.workbuddy.cn`。

### 文档

- 更新 `README.md`、`docs/architecture.md`、`docs/connector-market.md`、`docs/provider-integration.md`、`docs/e2e-baseline.md` 与 `DESIGN.md`，同步加密存储、无回调设备码流、`server-side` 官方代理通道、配置选项及完整基线计数。

## 1.0.7

移除记忆能力入口。

### 改变

- 移除「记忆能力」分类标签与技能分区的「记忆市场」段落；服务端技能列表不再聚合 `memoryMarket` 来源。契约里的 `memoryMarket` 域保留（第三方 provider 仍可声明），但面板不消费它；`bazaar_helper` 的 `status` 里 `mnemon` 字段只表示「记忆插件是否安装」，不代表有记忆页签。

### 修复

- 发布脚本生成的版本日志尾部多空行导致 `prettier` 判红。

## 1.0.6

修认证完成后面板仍显示未登录。

### 修复

- 登录轮询把上游 `11217`（「还没扫码」）当成失败——`{done:false, pending:true}` 现在按正常等待处理。
- 等待中的授权会话可跨设置页重挂恢复：重新打开设置页会按 pending 续上轮询，扫码完成后自动变已认证。

## 1.0.5

彻底剥离外部插件依赖，升级为 Provider 独立单凭证一键认证与会话面板就地登录。

### 破坏性变更

- 移除对 `~/.dsh/workbuddy-vault` 与 `dsh-connect-workbuddy` 的探测、读取与导入；市场凭证 100% 独立存放在 `~/.dsh/bazaar/providers/<id>/accounts/`。
- 移除登录的区域必选下拉框与多账号列表：`region` 未传时默认 `cn`，前端不再渲染区域控件（`data-region` 为 `null`，全屏 `aria-required` 计数为 0）；显式传非法 `region` 仍以 `BAZAAR_PARAM_INVALID` 拦截。

### 改变

- 单凭证模型：每个 provider 只保留唯一一份市场访问凭证，新授权落盘后自动清理旧凭证，支持自动续期、手动刷新与安全退出。
- 零表单一键网页认证：点「立即登录认证」直接拉起浏览器完成网页授权。

### 修复

- 未认证或凭证失效时绝不静默回落公开快照：设置页、会话上浮面板与完整工作台统一展示中文引导，就地完成认证后自动刷新列表。

## 1.0.4

修复 WorkBuddy 市场 401 / COS 降级 / 技能安装 / 连接器视图，并完成上浮面板真机打磨。

### 修复

- 多区域账号令牌混用导致市场 401：按区域优先选号，401/403 时自动换号重试一次；门户不可用时正确回落 COS 公开快照并把提示透传给界面。
- 新会话未自动激活已启用来源（含并发 `GET /state` 与 `GET /providers` 时 `SessionManager.readActive` 的竞态）；退出专家保留本会话已选来源。
- 前端技能安装透传真实 `skill_id`，服务端按 slug 兜底解析，支持一键落盘至项目 `.dsh/skills/<slug>/`。

### 改变

- 连接器列表合并「真实有工具的已装插件」与「本地目录连接器」，透传真实连接状态、工具数与目录只读标记。
- 上浮面板与完整工作台：单行胶囊、Portal 毛玻璃、真实专家分类、全库搜索与翻页、快捷退出专家与行内高亮、Toast 自动消退。
- 修复设置页 `defaultProvider` 为空串时的误报红字。

## 1.0.3

按 design 原型 v2.1 重写前端两屏与上浮面板。

### 新增

- 设置页 Provider 栏内建全局启用/禁用开关：禁用后该 provider 的专家 / 技能 / 连接器不在会话面板与完整面板显示；全部禁用时给空态并引导回设置页。
- 输入栏入口收敛为专家 / 技能 / 连接器三个胶囊；新增上浮面板（来源胶囊 + 分类标签 + 常用/推荐分区 + 底置搜索）与常驻的完整面板入口。

### 改变

- 工作台按域分页签、分类本地筛、单库重试、跨库同名冲突详情、`memoryMarket` 未声明态如实表达、连接器目录只读并可复制片段。

## 1.0.2

### 修复

- 发布脚本对 5xx 重试，Release 创建改为幂等。

## 1.0.1

### 新增

- GitHub Release 发布与插件内自更新（设置页「版本与更新」检查 latest Release，就地下载 tgz 覆盖安装副本并提示重启）。

## 1.0.0

单上游插件升级为**多 provider 集市**：插件只保留 provider 注册表、五域编排与两个前端屏，
上游事实（域名、端点、凭据、市场模式）下沉到 `providers/<providerId>`。全部旧标识不留别名。

> 这一节的原始表述保留为历史记录。其中若干「移除」在后续版本被实测证伪或已被推翻，逐条对账见
> `README.md` 的「配置键的历史」表；连接器相关的条目已在 1.1.0 重新设计，见 `docs/connector-market.md`。

### 破坏性变更

- **包名**：`dsh-workbuddy-helper` → `dsh-bazaar`；仓库地址 `awswt/dsh-bazaar`。
- **模型工具名**：`workbuddy_helper` → `bazaar_helper`，并新增 `provider` 参数与 `providers` 列举动作。
- **斜杠命令**：`/workbuddy-helper` → `/bazaar`（含 `/bazaar providers`）。
- **HTTP 路由前缀**：`/dsh-workbuddy-helper/*` → `/dsh-bazaar/*`，按 provider 取数的路由新增 `/providers/<providerId>` 分组段，并新增 provider 列举与活跃集写入两条。
- **设置项 id**：`workbuddy-helper-account` → `bazaar-account`（`order` 保持 `25`）。
- **会话面板入口 id**：`workbuddy-helper-expert-picker` → `bazaar-expert-picker`（`order` 保持 `26`）。
- **CSS 类名前缀**：`wbh-` → `bz-`。
- **错误码前缀**：`WORKBUDDY_HELPER_*` → `BAZAAR_*`（消息文案同步）。
- **凭据名**：`WB_EXPERT_TOKEN` → 由 providerId 推导的 `BAZAAR_<UPPER_SNAKE(providerId)>_TOKEN`（内置库即 `BAZAAR_WORKBUDDY_TOKEN`），可被 `providers.<id>.credentialRef` 覆盖。
- **数据目录**：`<DSH_HOME>/workbuddy-helper` → `<DSH_HOME>/bazaar`，并按 provider 分区：`bazaar/providers/<providerId>/{accounts,vault,cache}/` 与 `bazaar/providers/<providerId>/connectors.json`。
- **会话状态结构**：由「单专家 + 单技能组」改为按 providerId 分组——`{ schemaVersion, sessionId, activeProviders, experts, skills, revision, updatedAt }`；文件名仍为 `sessions/<sha256(sessionId)>.json`。
- **bundle 元文件**：`.workbuddy-helper-bundle.json` → `.bazaar-bundle.json`。
- **登录 id 前缀**：`wbh_` → `bz_`。
- **e2e 环境变量**：`WBH_LIB_ROOT` → `BAZAAR_LIB_ROOT`。
- **prompt 分区与技能 provider 名**：`workbuddy-helper:*` / `workbuddy-helper-expert-*` / `workbuddy-helper-filter-*` → `bazaar:*` / `bazaar-expert-*` / `bazaar-filter-*`。
- **自探测包名**：`node_modules/dsh-workbuddy-helper` → `node_modules/dsh-bazaar`。
- **exports 合并**：`./wb-login`、`./wb-vault`、`./wb-accounts`、`./connector-flow`、`./skill-providers`、`./market`、`./portal`、`./connector` 八个 subpath 合并进新结构，新增 `./provider` 与 `./providers/workbuddy`；仓外 `import 'dsh-bazaar/connector'` 一类旧写法一律失效。
- **peerDependencies 放宽**：`@deepseek-ai/dsh` 由 `>=0.2.0-rc.1 <0.3.0-0` 改为 `>=0.2.0-rc.1 <0.4.0-0`。

### 移除

- **dsh-armory 复用**：连接器面板不再借用宿主内部 `remote.mcpManager`，两处取值与全部降级分支删除，不留回退。
- **账号 `import` 动作**：不再从外部 vault 目录导入账号记录。
- **连接器写入类动作**：`repair`/`repairConnect`/`reauthorize`/`unbind`/`enable`/`disable`/`disconnect` 与「一键写入宿主配置并重载」全部移除，动作集收敛为 `list`/`state`/`authorize`/`poll`/`cancel`/`copy-config`/`remove`；写入类动作返回 `BAZAAR_CONNECTOR_ACTION_UNSUPPORTED`，「复制配置片段」只产出文本。（**该决定已在 1.1.0 推翻**，见上。）
- **`authMode` 两个枚举值**：`auto` 与 `workbuddy-connector` 依赖旧 vault 兼容层，本版删除，保留 `none`（默认）/`bearer`/`header`/`cookie`。（**与代码不符**：`lib/index.js` 至今默认 `auto`，见 README 对账表。）
- **七个配置键**：`connectorRegion`、`allowPublicMarketAuth`、`accountsDir`、`legacyVaultDir`、`localRoots`、`manifestPath`、`portalPrefix`——其语义或收进内置 provider 内部常量，或下沉为 `providers.<id>` 下的对应键。（**与代码不符**：这些键仍在被读取，且 `config.providers` 从未实现，见 README 对账表。）
- **两个仅服务兼容层的配置键**：`dshHome`、`vaultDir` 随 vault 兼容层一并删除。
- **两个错误码**：`BAZAAR_CONNECTOR_MISSING`、`BAZAAR_CONNECTOR_NO_TOKEN`（原 `WORKBUDDY_HELPER_*` 同名码），连接器缺失/无凭据改由 provider 级 `BAZAAR_AUTH_MISSING` 与 `BAZAAR_CONNECTOR_NOT_FOUND` 表达。（**与代码不符**：`BAZAAR_CONNECTOR_MISSING` 仍在 `lib/provider/errors.js` 的 `CODES` 里。）
- **过时文档与截图**：连接器逆向报告、自有登录说明、安装与测试报告（含连接器升级测试报告）、旧设计文档共五份 md 与五张 UI png 删除，内容由重写的 `README.md`/`docs/architecture.md`/`docs/provider-integration.md`/`docs/e2e-baseline.md` 承接。

### 保留

- `providers.<id>.fetchImpl`：测试注入 HTTP 替身的唯一入口，删除会让「源仓 226 条用例原样跑通」不成立，故保留。
- 上游事实：`providerId = workbuddy`、上游域名、桌面端目录 `.codebuddy-plugin` / `.workbuddy-plugin` 保持原样。
- 运行依赖（`fflate` / `tar` / `yaml`）、`engines`（`^22.19.0 || >=24.0.0`）、`scripts/release.mjs` 机制与 `docs/releases/vX.Y.Z.md` 约定、`publishConfig` 字段。
- 界面插槽与排序：`conversation.input.left`、`settings.section` / `settings.section.icon`，`order` 25 / 26 不变。

### 修复

- **深色模式下界面几乎不可读（1.0.0 内测事故）**：样式表把 `--bz-bg-alt` 接到 `--dsw-static-neutral-bluish-50`，那是**恒定色**——宿主只靠 `body[data-ds-dark-theme]` 重定义 `--dsw-alias-*` 来翻转主题，`--dsw-static-*` 不参与翻转，于是浅色底被原样搬进深色界面，徽标、页签、搜索框、骨架屏全成白斑；另有 20 处硬编码 hex（`#e6faed`/`#fef2f2`/`#570c0c`/`#f2c7c7`/`#eef2ff`/`#1e2a5a`/`#eceef1`/`#f6f7f8`/`#8fd6a8`/`#233c2c`/`#fef5e7`/`#27241f` 等）全是照浅色方案挑的值。修法：全部改为消费宿主 `--dsw-alias-*`，派生底色/边线用 `color-mix()` 从语义色与 `--bz-bg` 现算，**不写任何深色覆盖、不写 `prefers-color-scheme`**——别名一翻转整套颜色跟着翻。`test/settings-card.test.mjs` 断言裸 hex 只能出现在 `var()` 的 fallback 里，并禁止 `--dsw-static-*`、`prefers-color-scheme`、`data-ds-dark-theme` 出现在自有样式表中，带反向控制。
- **安装后宿主启动失败（1.0.0 内测事故）**：`@deepseek-ai/dsh-tools` 曾写在 `dependencies` 里，安装时被包管理器提升进 profile 成为一份独立副本；宿主升级后启动预检按运行时版本判定该副本的 `peerDependencies` 不兼容，把它置成 `disabled`，`tools` 服务失去提供者，`tool-executor-native` 与 `agent-loop` 两个 required 插件未激活，宿主以 fatal 退出。修法两半：工具定义改由 `lib/tool-def.js` 本地实现（与宿主 `defineTool` 同形，`ToolsService.register()` 的行为不变），且 `package.json` 的 `dependencies` 不再声明任何 `@deepseek-ai/*`。两半缺一即复发，`test/tool-def.test.mjs` 对「`dependencies` 里零宿主包」与「`lib/` 下零宿主 import」各有断言并带反向控制。
- **面板两处「读取失败」：插件根本没加载完（1.0.0 内测事故）**：`apply()` 里用裸赋值挂 `ctx.bazaar`，而宿主 cordis 的 `ctx` 是 Proxy，set trap 对未声明的属性直接抛 `cannot set property "bazaar" without provide`。`apply()` 是同步执行的，这一抛等于插件未加载——`ctx.inject(['webServer'])` 回调永不触发，13 条 `/dsh-bazaar/*` 路由一条也没注册，`ctx.tools.register()` 也没跑到，前端设置页报「专家库注册表读取失败」、会话面板报「会话状态读取失败」（两者都是 `/dsh-bazaar/providers`、`/dsh-bazaar/state` 拿到 404）。修法：`ctx.provide('bazaar', service)`，裸对象 ctx（测试夹具、第三方宿主）没有 `provide` 时退回普通赋值。`test/provider-entry.test.mjs` 的 `cordisLikeCtx()` 复现宿主 set trap 语义，先反证裸赋值会抛、再正向断言 provide 挂上了且路由注册成功。

### 不做的事

- **不迁移旧数据**：不探测、不提示、不读取旧数据目录（`<DSH_HOME>/workbuddy-helper`、`<DSH_HOME>/workbuddy-vault`）下的任何残留，升级后需重新登录并重新选择专家库。
- **不发布 npm**：`publishConfig` 字段保留，但 1.0.0 不执行 `npm publish`；物料只推 GitHub。
- **不交付连接器写宿主配置**：留待 1.1.0（见 `docs/architecture.md` Roadmap；该能力的设计已落到 `docs/connector-market.md`）。
