# dsh-bazaar 架构说明

本文描述当前版本的分层、依赖方向、四处全局挂载点（会话门控、出网校验、凭据写入、
连接器挂载）、会话状态的承载与写入语义，以及各版本刻意不交付的能力。它与
`openspec/changes/migrate-to-dsh-bazaar/` 下的 specs 同源：本文解释「为什么这样切」，
spec 定义「必须做到什么」。源码行号不再写进正文（迁移到 TS 后行号易漂移），定位一律用「文件 + 符号名」。`1.2.x` 及更早版本是 JavaScript 架构（`lib/` + `lib/client.js` 分片产物）；`0.0.1` 起为 TypeScript 标准仓（`src/` 四层 + `dist/` 构建产物），下文只描述当前架构。

## 1. 分层与依赖方向

依赖只朝一个方向流动，下层不认识上层：

```
插件入口 src/index.ts                  挂宿主能力、装配、生命周期（编译为 dist/index.js）
        │
        ├── provider/               注册与契约层（11 个模块，只认识自己）
        │        registry.ts                provider 集合的唯一写/读口
        │        contract.ts                契约校验（注册前）
        │        active-set.ts              会话活跃集 + 全局启用偏好
        │        preferences.ts             全局启用/禁用（缺省即启用，只记显式 false）
        │        dispatch.ts                域方法派发（谁家的哪个方法）
        │        domains.ts                 跨 provider 分组返回层（补 providerId/qualifiedName）
        │        paths.ts                   providerId 白名单 + 目录/凭据名推导
        │        routes.ts                  provider 集合 HTTP 路由
        │        status.ts                  设置页「凭据 / 缓存」投影
        │        errors.ts                  统一 BAZAAR_* 错误信封
        │        index.ts                   注册层对外的统一出口
        │
        ├── core/                   共享基建与纯业务（31 个模块，可离线单测，无宿主运行期 import）
        │        auth.ts                     assertAllowedUrl：所有上游与技能包出网的唯一闸门
        │        connectors.ts              会话级工具门控 connectorNamesFor / applyNow
        │        connector-flow.ts connector.ts connectors-shared.ts   连接动作与状态机
        │        connector-provision.ts      连接器热挂载（ctx.loader + patch 双写）
        │        connector-credentials.ts    连接器令牌写入（credentials 服务）
        │        net-proxy.ts                WinINET / 环境系统代理 CONNECT 隧道穿透
        │        oauth-flow.ts oauth-session.ts   OAuth 2.1 + PKCE + RFC 8628 设备码流
        │        secret-seal.ts dpapi.ts     AES-256-GCM + Windows DPAPI 静态密文保险箱
        │        patch-writer.ts mcp-patch.ts session.ts session-plugin.ts
        │        skill-install.ts skill-providers.ts bundle.ts mnemon.ts update.ts util.ts tool-def.ts
        │        wb-login.ts wb-vault.ts wb-accounts.ts account-view.ts
        │        http.ts                     send / readBody / sameOrigin / sessionIdOf
        │        actions.ts                  bazaar_helper 动作层：一次调用 = 一个 action
        │        webui.ts webui-shared.ts    HTTP 路由与两屏所需的服务端投影
        │
        ├── providers/workbuddy/    第一家上游（8 个模块：index / market / portal /
        │                           connector-catalog / connector-plugins / connector-store /
        │                           connector-store-shared / retry）
        ├── providers/doubao/       第二家上游（11 个模块：index / auth / http / login /
        │                           experts / skills / connectors / connectors-shared /
        │                           cookies / hosts / paths）
        │
        ├── types/                  宿主类型镜像（common.ts / dsh-host.ts，只给 import type 用）
        └── client/                 前端两屏：34 个 TS 模块 + 4 个 CSS，esbuild 打包为 dist/client.js
                 ├── components/    展示块与渲染工厂（面板 / picker / settings / 对话框）
                 ├── composer/      输入框上方的胶囊选择器
                 ├── core/          无 React 依赖的判定与纯函数（connectorActionPlan 等）
                 ├── domain/        五域数据装载、分页与 provider 选择
                 ├── hooks/         useScreenCore / useMarketActions / useSettingsPanes …
                 ├── kits/          授权与动作 kit
                 ├── session/       会话面板与运行时状态
                 └── settings/      设置页分区与登录/授权流程
```

规矩：

- `src/index.ts` 只负责装配，不自己算「该用哪家库」——集合、活跃集、派发各只有一处实例，
  面板（HTTP）、模型工具、斜杠命令读的是同一批对象，因此"四处一致"是结构性成立。
- provider 实现不认识 `src/index.ts`，也不认识 `webui.ts` / `session.ts` / `client/*`，
  只依赖 `src/provider/` 的契约类型与 `src/core/` 的共享基建。
- `src/core/` 是可离线单测的纯逻辑，不含宿主运行期 import；宿主能力一律从 `src/index.ts` 注入。
- 工具定义工厂（`src/core/tool-def.ts`）是本地实现：宿主 `@deepseek-ai/dsh-tools` 的 `defineTool`
  在 0.2.x 各版本里是纯工厂（展开参数 spec、校验 `output.render`、包一层参数校验），不依赖模块身份。
  自己实现这几十行，换来的是「插件不把宿主内部包写进 `dependencies`」。**全仓对 `@deepseek-ai/*`
  的运行期 import 数为零**，由 `test/tool-def.test.ts` 双向守着（源码扫描 + `package.json` 依赖表，
  均带反向控制）；`src/types/` 只放 `import type` 用的最小类型镜像。
- 新增一家 provider = 实现五域契约 + `bazaar.providers.register()`，不改入口。
- **编译与产物**：`tsc -p tsconfig.build.json` 把 `src/` 编译到 `dist/`（ESM `.js` + `.d.ts`，保留目录结构），
  `npm run build` 同时构建服务端与前端。宿主加载的是 `dist/index.js` 与 `dist/client.js`，`dist/` 不入 git，
  由 `prepack` 在发版/安装时重建。
- **前端产物是生成的**：宿主只为每个包加载一个 client bundle（`exports["./client"]`，`dist/client.js`），
  源码是 `src/client/` 下的 34 个 TS 模块 + 4 个 CSS（入口 `src/client/index.ts`）。改前端改模块，
  跑 `npm run build` 由 esbuild（`react` / `react-dom` external）打包成符合宿主 `ModuleLoader` 契约的单产物，
  `node scripts/build-client.mjs --check` 或质量门核对产物是否落后。产物字节由
  `test/client-build.test.ts` 逐字节对账（反向控制：手改产物必须被检测到）。
- **依赖方向是可执行基线**：`test/layering.test.ts` 把本文的两条规矩变成用例——
  注册层（`src/provider/*`）不得 import 任何 `providers/` 上游；provider 实现不得 import
  装配层的 `index.ts` / `webui.ts` / `session.ts` / `client/*`。外加一条**只减不增**的计数基线：
  `src/core/webui.ts` 对上游私有服务的 `deps.<name>` 引用数（当前 `upstream` 基线为空，
  `portal` / `market` / `bundles` / `accounts` 全部清零），任何回流立即失败。

## 2. 四处全局挂载点

有四件事**必须**挂在统一的层上，绝不能下放进单个连接器/账号工具的实现里——
否则每新增一个入口就多一处漏判。

### 2.1 会话级工具门控（`src/core/connectors.ts`）

- 判定集中在 `connectorNamesFor(agent)`：它按 providerId 收集「本会话停用的工具」与
  「全局停用的连接器工具」，归一成一份 `deny` 名字表。**这是唯一的 deny 计算点**，
  要改门控语义就改这里并补齐用例，不要在钩子里各算一遍。
- 落地集中在 `applyNow(agent)`（`:1168`）：算一次 `deny`，用**本次刚算出的** `deny`
  生成 key（`deny.slice().sort().join(',')`），与 applied 比较，有变化才调用一次
  `scoped.restrict({ deny })`，返回的 dispose 用于释放旧限制。
- 四个生命周期钩子驱动重算，接线保持不变：`agent/created`、`agent/disposed`、
  `agent/pre-step`、`tools/change`。任一钩子失败只记 warn，不中断该步。
- 并发安全靠 per-agent promise 队列（`applyQueue: WeakMap`，`:446`），不是模块级布尔。
  旧实现用 `applying` 布尔做重入保护，而 `setSession()` 自己会调一次 `reapply()`，
  紧接着调用方的重放命中布尔直接返回——「取消本会话停用」这类真实变更被静默吞掉。
- `reapply(agent)` 不传 agent 时只遍历 `live` 集合，**绝不调 `ctx.get('agents')` 当兜底**
  （热重载时会抛 `cannot get required service ... in inactive context`）。
- 连接器目录、授权状态与动作由 provider 的 `connectorMarket` 域提供；`dsh-mcp-connector`
  已建立的连接只读桥接（`source: 'shared'`），写操作一律拒绝。

### 2.2 出网校验（`src/core/auth.ts` 的 `assertAllowedUrl`）

- `assertAllowedUrl(raw, urlConfig)` 是唯一落点，产出四个稳定错误码：
  `BAZAAR_URL_INVALID`、`BAZAAR_URL_USERINFO`、`BAZAAR_URL_INSECURE`、`BAZAAR_HOST_DENIED`。
- `urlConfig` 由 `src/index.ts` 从声明的 `allowHosts` / `allowInsecureLoopback`
  派生并冻结，随实现对象持有，不作为方法入参传递——调用方无法临时放宽某一家库的白名单。
- 五个出网点都经此函数：在线市场、公开快照、登录、连接器刷新、技能包下载。
  唯一例外是 `src/core/update.ts`（GitHub 版本检查与 tgz 下载）：它是运维端点不是 provider 市场
  域名，URL 由代码写死，asset 地址另走 `assertAssetUrl` 的 host 白名单。
- `allowInsecureLoopback` 默认 false；即使打开也只放行回环地址，不对其它 host 生效。
- 凭据名恒由 providerId 推导（`BAZAAR_<ID>_TOKEN`，`src/provider/paths.ts`），`credentialRef`
  可显式覆盖，但跨库引用被拒（`resolveCredentialName` 的两道判定）；凭据未配置直接
  `BAZAAR_AUTH_MISSING`，绝不带着空值冲向上游。错误、日志与持久化只写引用名（`redact`），不写明文。

### 2.3 连接器令牌写入（`credentials` 服务）

1.1.0 引入。`@deepseek-ai/dsh-mcp-client` 的配置支持 `${credential:REF}` 模板，并监听
`credentials/reference-updated`：模板里的 ref 一改值，mcp-client 自己重新解析并重连。
因此**连接器令牌永远不进 profile patch**，只写宿主 `~/.dsh/.credentials.yaml`。

- 写入唯一落点：新建的 `src/core/connector-credentials.ts`（`set` / `unset` / `describe` + 形状守卫）。
- 刷新令牌必须走 `credentials.modifyRecord(key, mutate)`——它是跨进程加锁的唯一读改写入口。
- 插件入口**不硬 inject `credentials`**：沿用 `src/index.ts` 的 `ctx.get('credentials')`
  探测，取不到就降级（`BAZAAR_CREDENTIALS_MISSING`），界面写明原因。
- 详见 [`docs/connector-market.md`](connector-market.md) §7。

### 2.4 连接器挂载（`loader` 服务，`src/core/connector-provision.ts`）

「点连接当场生效」只有一条路：`ctx.loader.create/update/remove`。写 profile 的
`cordis.patch.yml` 靠 HMR 自动 recompose 这条更漂亮的路**实测走不通**（2026-11-29 探针：
追加一条 stdio 条目后等 15 秒，宿主毫无反应），所以是双写：

1. `cordis.patch.yml`：落盘持久化，重启后仍在；
2. `ctx.loader`：立刻挂载/卸载，当前进程内即时生效。

顺序是刻意的：**先落盘，再挂载**。反过来会得到「本进程能用、重启就消失」的幽灵连接。
断开时顺序相反（先卸载再删盘），落盘失败最多留下一条「重启后又出现」的条目，
不会出现「本该断开却仍在跑」。

- 并发：`cordis.patch.yml` 是全 profile 共享文档，`dsh-mcp-connector`、`dsh-market`
  也在写。读-改-写走每进程一条队列 + 内容 sha256 版本校验（`patch changed since it was read`），
  不是 mtime（同毫秒两次改，mtime 可能不变而内容一定变）。
- 命名空间：条目 id `bz-<provider>-<connector>`、serverName 强制 `bz_` 前缀，
  与 `dsh-mcp-connector` 的 `mcp-<key>` 刻意分开——撞名时宿主只报 "already in use"，
  看不出是谁的。
- 挂载失败是**部分成功**：落盘已生效，回滚反而更糟（用户重启一次本可以生效）。
  返回 `{persisted:true, applied:false}`，面板据此说「重启后生效」。
- 插件入口不硬 inject `loader`：`ctx.get('loader')` 每次重新探（热重载后旧 ctx 的服务失效），
  取不到就降级为「只落盘」。`patchPath` 传的是**函数**而不是值——`connectors` 在本模块之后
  创建，直接读会撞上 `const` 的暂时性死区，而 `apply()` 是同步的，那一抛等于插件不加载。

## 3. 会话状态：一文件、按 provider 分组、原子写

- 落点：`<DSH_HOME>/bazaar/sessions/<sha256(sessionId)>.json`（`src/core/session.ts`）。
  文件名用 sessionId 的哈希，避免任意字符变成非法路径片段。
- 一个会话一个文件，内含 `activeProviders`、`experts`（按 providerId 分组）、
  `skills`（按 providerId 分组）、`revision`、`updatedAt`。切库只改自己那组，
  不互相覆盖。`SCHEMA_VERSION = 2`；1.1.0 增加 `disabledConnectors` 后升到 3（旧文件缺该字段按空数组）。
- **只有一个写者**：`src/core/session.ts` 的 `saveState()`（注释原文 "The only writer.
  Nothing else may touch the sessions directory."）。写入前 `ensureDir`，再 `writeJsonAtomic`
  整体替换——不做「读-改-写」的原地拼接，避免半写文件。同一会话的写走一条队列（`queue()`，`:230`）。
- 读路径给默认值（`readJson(..., undefined)`），文件不存在就是空态，不报错；
  启动时按目录清扫回收已消失会话的状态。
- 账号与连接器授权按 provider 分目录**加密落盘**，并严格隔离个人身份信息：
  - `providers/<providerId>/accounts/<region>/<accountId>.json`（`version: 2`，`accountId` 是 `uid` 的 SHA-256 哈希；`account` 与 `auth` 全量经 `src/core/secret-seal.ts` 以 AES-256-GCM 密封，主密钥在 Windows 下经 DPAPI `DataProtectionScope.CurrentUser` 封存于 `vault/.vault-key.dpapi`，文件 0600、目录 0700，读取历史 v1 明文记录时自动升级重写为 v2；列表/状态/`bazaar_helper`/WebUI 路由绝不暴露 `uid`、`uin`、`nickname`、`avatarUrl`、明文令牌或磁盘路径 `dir`/`file`）；
  - `providers/<providerId>/connectors.json`（授权元信息按 id 分组，**不含 headers/env/token/refreshToken/clientSecret**）；
  - `providers/<providerId>/vault/connectors/<sha256(id)>.json`（连接器 `refreshToken` 与 `clientSecret` 仅以此密文信封保存，不再以 `_REFRESH` 明文写入 `.credentials.yaml`）。
- 登录三段式（发起 / 轮询 / 刷新）成功后**立刻落盘**，落库失败绝不呈现"已登录"；
  登录标识 `bz_` 前缀、进程内不落盘，重启即作废。
- 全局启用偏好另落 `preferences.json`（`src/provider/preferences.ts`）：缺省即启用，只记显式 `false`。
  它与会话活跃集是两件事——活跃集回答「这次对话用了哪几家」，偏好回答「这台机器允不允许它出现」。
- 账号总览 `summary` 只含 `{count, usableCount, ownCount}`（不暴露 `dir`、`vaultCount` 或 `source`）。

## 4. 写路由的 providerId 一致性

`/dsh-bazaar/providers/<providerId>/connectors/session` 与
`.../connectors/action` 是全插件仅有的「一个请求里出现两个 providerId」的形态：
路径段用于定位，请求体用于防误投。比对发生在路由入口、交给 provider 之前，
不在连接器实现内部，也不在单个动作分支里。字段缺失或值不同返回
`BAZAAR_PROVIDER_ID_MISMATCH`，错误同时指出路径值与请求体值，且两个 provider 都不写入。
绕过界面直接构造请求走同一处校验。

同理，连接器域的三个方法（`listConnectors` / `getConnector` / `connectorAction`）在
`src/provider/domains.ts` 缺 `providerId` 直接 `PROVIDER_REQUIRED`——同一 id
在不同库里可能是两个连接器，授权状态按库隔离，写入必须落到确定的一家。

## 5. 界面与服务端同源

两屏的必填/禁用/只读语义都在服务端有对应的拒绝用例，界面不是唯一防线：

- 账号认证：1.0.5 起**零表单**——没有区域下拉、没有多账号列表。界面只有一个
  「立即登录认证」按钮，服务端 `accountAction=login` 未传 `region` 时默认 `cn`，
  显式传非法值仍以 `BAZAAR_PARAM_INVALID` 拦截。`required` / `aria-required` / 「必选」
  三个标记已从前端彻底移除（`dist/client.js` 计数均为 0）。
- 凭据未配置：界面禁用登录按钮；服务端 `BAZAAR_AUTH_MISSING`，不入上游。
- 账号动作集为 `list|login|poll|cancel|refresh|remove`；`import` 已移除。
- 连接器动作集在 1.0.x 为 `list|state|authorize|poll|cancel|copy-config|remove`；
  1.1.0 扩为 11 个（新增 `connect|disconnect|enable|disable`），其余仍报
  `BAZAAR_CONNECTOR_ACTION_UNSUPPORTED` 并附 `supported` 清单（`src/core/actions.ts`）。
  `repair/repairConnect/reauthorize/unbind/updateHeaders/updateEnv/setPatchedDisabled`
  七个修复类动作仍未开放，见 [`docs/connector-market.md`](connector-market.md)。
- 桥接的外部连接（`source: 'shared'`）在界面上标「已连接（外部管理）」并 `aria-readonly`，
  服务端对它的写操作报 `BAZAAR_CONNECTOR_EXTERNAL`。

### 遗留项（1.2.x 评审后待收口）

上一轮架构评审把两处「界线画错层」的问题记在这里，避免下次重新发现：

- **HTTP 管道已收口，扁平路由尚未收口。** `send` / `readBody` / `sameOrigin` / `sessionIdOf`
  现在只有 `src/core/http.ts` 一份（此前 `src/core/webui.ts` 与 `src/provider/routes` 各抄一份，
  且两版 `readBody` 的空体语义不同：一个返回 `{}`、一个返回 `undefined`）。剩下的问题是
  `src/core/webui.ts` 的扁平路由仍直接依赖 WorkBuddy 的私有服务——`deps.portal.listBuddyConnectors()`
  （目录翻页）、`deps.connector.status()`、`deps.bundles.listLocal()`、`deps.accounts.*`——
  也就是说「面板读不到某一家库」这类故障在这一层不可能按库隔离。收口方向是把这些读取
  改走 `src/provider/routes.ts` 的 `/dsh-bazaar/providers/<id>/...`，扁平路由只留「按会话活跃集取数」
  的一条兼容通道；前端已经大量改用 provider 路由，剩下的是逐条迁移与删除。
  其中 `deps.accounts` 这一条已单独核过：**能力不缺，缺的是词表与信封**。五域契约的
  `account` 域本来就回 `{ own, all, pending, summary }`，差的是第一步动词（扁平路由叫
  `start`、契约叫 `login`）与动作返回形状（`{ ok, action, ...outcome }` vs `{ action, result }`），
  所以它不能靠「换个调用」收口，得做一次带兼容期的动词/信封迁移——细节与对照表见
  `docs/provider-integration.md` §2.5.1。当前扁平账号路由在客户端**零调用**，不要新增调用方。
  耦合进度由 `test/layering.test.ts` 的 `WEBUI_DEPS_BASELINE`（`accounts: 11` 等）逐条对账：
  收掉一条同批下调数字，清零就删条目。
- **模型工具面已收口到 `src/core/actions.ts`，但内置库分支仍在。** `status` / `market` / `categories`
  与 `account` 的登录子流程读的是内置 provider 的服务（账号库、门户探测），`expert` / `skills` /
  `skill-market` / `connector` 已走 `views`（活跃集派发）。这条界线的判据是：需要「本插件自带
  一家库」的事实在这一层是允许的，能按库隔离的读取必须走视图。
- **`src/core/connectors.ts` 接口偏宽。** `createConnectorController()` 返回约 30 个键，内部同时管
  profile/patch 路径、热挂载、凭证写入、共享状态读、会话级门控与视图投影。门控的唯一判定点
  （`connectorNamesFor()`）是对的，但「谁能调用什么」缺少收窄——面板、webui、动作层拿到的是同一个
  大对象。收口方向是按能力切成几个小接口（视图 / 动作 / 门控），门控判定点不动。

## 6. Roadmap 与当前状态

| 能力 | 状态 |
| --- | --- |
| 连接器「一键写入宿主配置并生效」 | **1.1.0 已交付**：`ctx.loader` 即时挂载 + patch 落盘 + `${credential:REF}` 模板。`connect/disconnect/enable/disable/refresh` 全部开放；支持 OAuth 2.1 PKCE、RFC 8628 设备码流、WorkBuddy `server-side` 代理与手动令牌降级。设计与验收见 [`docs/connector-market.md`](connector-market.md) |
| 票据静态加密与个人隐私隔离       | **1.1.0 已交付**：`src/core/secret-seal.ts`（AES-256-GCM + Windows DPAPI），账密全密文落盘；工具与 HTTP 路由零个人数据、零明文密钥、零目录泄露 |
| 连接器目录归属                   | **1.1.0 收敛**：从「读 `dsh-mcp-connector` 的 `storages` 文件」改为 provider 自家市场（WorkBuddy 1200 条 + 官方插件包） |
| OAuth 无回调设备码流与 `server-side` 代理 | **1.1.0 已交付**：GitHub 走 RFC 8628 Device Flow（内置公开 `client_id` + `githubClientId` 可配）；`ima-mcp` 等官方托管连接器走 WorkBuddy `/v2/as/connector/oauth/*` |
| provider 拆成可独立发布的包 | 未做。注册表契约不变，`apiVersion` 仍为 `1`；届时再评估 `apiVersion: 2` 的边界 |
| 第二个真实上游接入 | **1.2.0 已交付**：`src/providers/doubao/` 实现专家 / 技能 / 连接器三域，注册层与插件入口零改动（只多一行 `registerDoubaoProvider`）。它同时暴露了本文的一处判断失误——「归注册层」与「归内置库」的界线原先划在 HTTP 与工具层，见 §5 的遗留项 |
| 记忆市场升格为独立 provider | **不做**。1.0.7 已把记忆能力入口从面板移除，`memoryMarket` 仅在契约里保留（`src/provider/contract`），`src/core/mnemon.ts` 的探测只用于 `status` 里报告安装状态 |
| 旧插件 `dsh-connect-workbuddy` 目录迁移 | 不提供。1.0.5 起彻底剥离 |
| 多账号自动轮换与故障转移 | 不提供。1.0.5 起单凭证模型（新授权覆盖旧凭证），401/403 只做同库内的换号重试 |

## 7. 与本文相关的规格

- 契约与接入步骤：`docs/provider-integration.md`
- 连接器改造设计与实施：`docs/connector-market.md`
- e2e 基线与用例矩阵：`docs/e2e-baseline.md`
- 视觉与状态语义：`DESIGN.md`
