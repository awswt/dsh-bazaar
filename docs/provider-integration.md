# provider 契约与接入手册（apiVersion 1）

本文件是 bazaar 的 **provider 契约手册**：写给要把自己的专家库、技能市场、连接器目录接进 bazaar 的人，也写给在本仓里改注册表与派发层的人。可运行的活样例是 [`examples/minimal-provider/`](../examples/minimal-provider/)（193 行，只读本地 JSON，不联网不登录不写盘；不进 `package.json` 的 `files`，因此不随包发布）——先跑它，再回来看这一页，比反过来快：

```bash
node examples/minimal-provider/index.mjs
```

- 契约的机检实现在 [`lib/provider/contract.js`](../lib/provider/contract.js)（306 行），注册表在 [`lib/provider/registry.js`](../lib/provider/registry.js)（167 行），域入口判定在 [`lib/provider/dispatch.js`](../lib/provider/dispatch.js)（201 行），目录与凭据名推导在 [`lib/provider/paths.js`](../lib/provider/paths.js)（209 行）。
- 对外只需要 import 一个入口：`dsh-bazaar/provider`（源码位置 [`lib/provider/index.js`](../lib/provider/index.js)）。它导出常量、错误码、`validateContract`、`createProviderRegistry`、`createDomainDispatcher`，**不是**第二条注册通道——运行期注册只走 `ctx.bazaar.providers.register`。
- 连接器域在 1.1.0 扩容（条目字段、热挂载、凭据模板、OAuth），设计与验收见 [`docs/connector-market.md`](connector-market.md)；本文件只描述**契约面**必须长什么样。

---

## 1. 契约由两段组成

一份 provider 契约 = **声明面**（元信息，可 JSON 化）+ **行为面**（承载域方法的 `impl` 对象）。

```js
{
  apiVersion: 1,                       // 声明面：本版唯一合法值
  id: 'minimal-example',               // 声明面：同时是目录名与凭据名的来源
  displayName: '本地 JSON 示例库',      // 声明面：界面只显示它
  capabilities: { expertMarket: true },// 声明面：逐域能力开关
  allowHosts: [],                      // 可选：该库可出网的 host 白名单
  allowInsecureLoopback: false,        // 可选：仅对本库放行本机 http
  credentialRef: undefined,            // 可选：覆盖默认凭据名
  impl: {                              // 行为面：只要求"已声明域"的必需方法
    expertMarket: { listExperts, getExpert },
  },
}
```

两段都在**登记之前**校验完（`validateContract`）：任何一段不通过都直接返回失败信封，**不产出记录、不占用该 id**。这样注册表里不存在"登记了但用不了"的条目，失败的 id 也不会挡住后续一次合法的注册。

### 1.1 声明面字段

| 字段 | 必填 | 类型 | 说明 |
| --- | --- | --- | --- |
| `apiVersion` | 是 | 整数 | 本版只接受 `1`；写成字符串 `'1'` 或 `2` 都拒（`BAZAAR_PROVIDER_API_VERSION`） |
| `id` | 是 | string | 必须匹配 `^[a-z][a-z0-9-]{0,31}$`；小写字母开头，仅小写字母/数字/连字符，≤ 32 字符 |
| `displayName` | 是 | string | 人读名；空串视为缺失 |
| `capabilities` | 是 | object | 键只能取五域之一，值必须是布尔 |
| `icon` | 否 | string | 非空字符串，界面图标 |
| `allowHosts` | 否 | string[] | 每项必须是非空字符串；`[]` 合法（= 不放行任何 host） |
| `allowInsecureLoopback` | 否 | boolean | 默认 `false` |
| `credentialRef` | 否 | string | 非空字符串，形状须为 `BAZAAR_<NAME>_TOKEN` |

三处刻意的严格化，都是为了让"写错了"在注册期就炸，而不是在界面上表现为少一块：

1. **未知能力键一律拒绝。** 把 `expertMarket` 拼成 `expertmarket` 若被静默忽略，那条域等价于"没声明"——用户看到的是界面上少了一块，而不是一条错误。
2. **`allowHosts: []` 合法，给了字符串或混型拒。** 空数组的语义是"这个库不出网"，不是"没配"。
3. **可选字段形状不合按参数非法拒，不静默回落默认值。** 静默回落会让"我明明配了 `allowHosts`"的故障查不出来。

### 1.2 `id` 的两种用途

`id` 不只是标识符，它直接参与两处拼装，因此注册期与拼装期用的是**同一个正则**（`PROVIDER_ID_PATTERN`，两处都从 [`lib/provider/contract.js`](../lib/provider/contract.js) 取，不各抄一份）：

- **数据目录**：`<DSH_HOME>/bazaar/providers/<id>/`，其下三个子目录 `accounts` / `vault` / `cache`，外加连接器 store `connectors.json`。这四个落点由 [`providerLayout()`](../lib/provider/paths.js) 恒由 `providerId` 推导，**调用方不能指定目录**。
- **凭据名**：默认 `BAZAAR_<UPPER_SNAKE(id)>_TOKEN`（连字符转下划线并大写）。

第二道防线在 `safeJoin()`：即使注册被绕过、或调用方自己传了拼接片段，落点仍必须在该 provider 自己的子树内，锚点是 `providers/<id>` 而不是 `providers/`。绝对路径片段同样拦下（`escaped: true`）。`paths` 模块是**纯函数**：只算路径，绝不 `mkdir`、绝不读写——所以非法 id 不会在 `providers/` 下留下任何目录。

### 1.3 五域与必需方法

| 域 | 必需方法 |
| --- | --- |
| `expertMarket` | `listExperts`、`getExpert` |
| `skillMarket` | `listSkills`、`installSkill` |
| `memoryMarket` | `listMemorySkills`、`searchMemory` |
| `connectorMarket` | `listConnectors`、`getConnector`、`connectorAction` |
| `account` | `listAccounts`、`accountAction` |

这张表就是 v1 的公开 ABI。**增删其中任何一个方法都必须提升 `apiVersion` 并在 spec 登记新集合**；在 v1 下静默增删属破坏性变更。

- 只对 `capabilities.<域> === true` 的域要求方法。`impl` 里多写的方法既不被依赖，也不会被自动接进任何入口——入口只从 `methodSurface()` 取方法名。
- 声明零个能力域合法（此时不要求 `impl`），用于"先注册占位、后开域"的场景。

### 1.4 行为面纪律

四条，全部由边界兑现，provider 自己不用重复实现：

1. **不抛异常穿透。** 域方法抛了异常，派发层（`createDomainDispatcher().call()`）会把它折成 `BAZAAR_PROVIDER_THROWN` 并带上 `providerId`/`domain`/`method`。带 `code` 的错误原码透传。
2. **失败用返回码。** 返回 `{ ok: false, code, message }`（可平铺更多定位字段），而不是 throw。
3. **成功返回领域结构，不套 `ok`。** 直接返回 `{ items, total, source }` 这类领域对象；派发层统一补 `{ ok: true }`。`providerId` 与 `qualifiedName` 由分组返回层补，provider 不要自己补，否则两处各归一一次。
4. **不另立 DTO。** 同一语义的条目结构在各 provider 之间必须一致，调用方不需要按 provider 分支解析。

---

## 2. 五域方法签名与返回形状

入参一律是**单个普通对象**（不是位置参数），全部字段可选性如下。返回体的字段名固定，不允许换名。

### 2.1 `expertMarket`

```js
listExperts({ query?, categoryId?, page?, pageSize? })  // → { items, total, source, warning? }
getExpert({ id })                                       // → { item }
```

- `source` 标明这批条目来自哪条数据源（如 `'portal'`、`'snapshot'`、`'local-json'`），界面据此提示"当前为快照"。
- `warning` 可选，用于"数据可用但已降级"（例如门户失败回落快照）。降级必须留痕，否则用户以为看的是实时数据。
- `getExpert` 找不到时返回 `{ ok: false, code: 'BAZAAR_EXPERT_NOT_FOUND', message }`，**不要**返回 `{ item: null }`——后者会让界面渲染成一条空专家。

### 2.2 `skillMarket`

```js
listSkills({ query?, page?, pageSize? })  // → { items, total }
installSkill({ skillId, force? })         // → { slug, installedPath, providerId }
```

- `skillId` 是**市场技能 id**；`slug` 是从市场元数据推导出的落盘名，属**返回体字段**而非入参，落位为 `<projectRoot>/.dsh/skills/<slug>/`。
- 跨库同名安装必须返回 `BAZAAR_SKILL_NAME_CONFLICT`，不得覆盖已有目录。

### 2.3 `memoryMarket`

```js
listMemorySkills({ query?, page?, pageSize? })  // → { items, total }
searchMemory({ query, limit? })                 // → { items, total }
```

**面板不再消费这个域。** 技能分区只列每个 provider 自己的 `skillMarket`，前端没有记忆能力
的页签、分类标签与段落，`listSkills` 也不再聚合 `sources.memoryMarket`。

契约本身保留：已声明 `memoryMarket` 的 provider 仍会被校验，域方法也仍可通过工具与路由
单独调用；宿主未安装 `dsh-mnemon` 时返回 `{ ok: false, code: 'BAZAAR_MEMORY_UNAVAILABLE' }`，
**不要**返回空列表——空列表会让调用方以为"记忆市场是空的"，而实际是"这个能力根本不可用"。

### 2.4 `connectorMarket`

```js
listConnectors({ query?, status?, sessionId? })  // → { items, total, categories }
// status 取值 = CONNECTOR_STATUS_FILTERS（contract.js）：七个状态键 + enabled | disabled。
// 状态键必须与 item.stateKey 同一套词表；筛选在 provider 侧完成，分组层不再按第二套词表重筛。
getConnector({ id })                             // → { item }
connectorAction({ action, id?, params? })        // → { action, result }
```

- `item` 结构（1.1.0 起，见 [`docs/connector-market.md`](connector-market.md) §11.1）：

  ```js
  {
    id, providerId, qualifiedName,
    name, vendor, category, summary, icon,
    examplesZh: [],          // 授权弹层里的示例问法，来自插件包 display.examples_zh
    authType: '',            // oauth | token | api-key | bearer | server-side | none | ''
    serverName, url, transport, timeoutMs,
    pluginSha256, pluginSize,
    state,                   // 与 stateKey 同值（老形状只带 state）
    stateKey,                // connectable | needs-config | authorizing | connected | session-disabled | external | unsupported
    toolCount, credentialRef, external, lastReason
  }
  ```

  1.0.x 的旧形状 `{ id, name, packageName, version, description, toolCount, sampleTool, prefixes }` 只保留给「DSH 插件型连接器」，1.1.0 起与市场型连接器共用上表结构（插件型额外带 `packageName` / `version` / `prefixes`）。
- **明文凭据永不出现在 `item` 里**：`connector-store.js:128` 注释原文「明确不含 headers/env/credentials/token：列表与详情都不回明文密钥」。要展示「已配置」用 `credentialRef` + `credentials.describe(ref)`。
- 「移除」（本会话停用）与「断开」（删 loader 条目 + patch 条目 + 凭据）是两个动作，语义见 connector-market.md §9.1。`remove` 在 1.0.x 指「删本库授权记录」，1.1.0 收紧为「仅本会话停用」，删记录改由 `disconnect` 承担。
- 不支持的 `action` 返回 `BAZAAR_CONNECTOR_ACTION_UNSUPPORTED`，并在信封里给出 `supported` 数组。
- 对非本库持有的连接（外部管理，`external: true`）做写操作必须返回 `BAZAAR_CONNECTOR_EXTERNAL`（1.1.0 新增码），不得改写别人的 patch 条目或凭据。

### 2.5 `account`

```js
listAccounts({})  // → { own, all, pending, summary }
accountAction({ action, accountId?, region?, token?, loginId? })  // → { action, result }
```

- `own` / `all` 是本库自己的账号与全局可见账号两个视图（仅含脱敏 `accountId` / `region` / 到期信息，绝不含 `uid` / `uin` / `nickname` / `avatarUrl` / 文件路径 / 明文令牌）；`pending` 是进行中的登录会话。
- `summary` 只含 `{ count, usableCount, ownCount }`。**不含 `dir`、`vaultCount` 或 `source`**：既避免泄露本机文件路径，也屏蔽已删除的旧 vault 语义。
- 1.0.5 起是**单凭证模型**：新授权覆盖旧凭证，没有多账号列表；`region` 未传时默认 `cn`，显式传非法值仍以 `BAZAAR_PARAM_INVALID` 拦截。
- 已声明 `account` 但当前无人登录 = **正常空态**，返回未登录状态与登录入口，不是错误。

#### 2.5.1 扁平 `/dsh-bazaar/accounts*` 已收口（1.2.19）

仓库里曾有两条账号路径：按 provider 分组的 `/dsh-bazaar/providers/<id>/accounts[/action]`（前端两屏在用）与最初的扁平 `/dsh-bazaar/accounts[/action]`。1.2.19 起扁平路由不再直连内置库的账号服务对象，改为**对分组域的薄转发**——两条路径现在是同一套流程的两种入口，不是两套实现：

| 项 | 收口前 | 收口后 |
| --- | --- | --- |
| 取数路径 | `deps.accounts.list()` / `.action()`（HTTP 层认识具体上游） | `viewsOf().listAccounts()` / `.accountAction()`（与专家、技能、连接器同一条域入口） |
| 第一步动词 | `start` | `login`（`start` 在兼容期内仍被接受，服务端归一成 `login`） |
| 读取 | `GET /accounts` → `{ ok, available, own, all, pending, summary }` | 同形状不变，值改由分组信封投影而来 |
| 动作返回 | `{ ok, action, ...outcome }` | `{ ok, action, result, ...result }`：契约信封 `{ action, result }` 保留在 `result` 字段，同时把 `result` 的键平铺到顶层——兼容期双写，老调用方读到的字段名不变 |
| 轮询快照 | 轮询成功时附 `accounts` | 同（`refresh` / `remove` 也附，`poll` 仅在带 `account` 时附） |
| provider 定位 | 固定内置库 | 扁平路由固定 `deps.builtinProviderId`；分组路由必须显式带 `providerId` |
| region 校验 | 路由层做一遍、服务对象再做一遍 | **只在服务对象**（`lib/wb-accounts.js` 的 `start()`）判定，路由不重复 |

判定口径：

- 新代码一律走按 provider 分组的接口；扁平 `/accounts` 只为老调用方保留，不新增能力。
- 扁平路由不再 import 任何内置库的私有服务对象——`test/layering.test.mjs` 里 `WEBUI_DEPS_BASELINE.upstream.accounts` 条目已随本次收口删除，**再出现 `deps.accounts` 一律按回归处理**（计数基线已归零，新增一处即红）。
- 动词归一与信封双写都只在 `lib/webui.js` 的扁平两条路由里做；分组路由与域方法始终是 `login` + `{ action, result }`，不掺兼容分支。

### 2.6 声明了域但没有数据 ≠ 错误

这是最容易踩反的一条：**能不能用看 `capabilities`，有没有数据看返回体**。已声明域的空结果必须是空列表 + 成功状态；把空态渲染成错误态，用户会去查一个并不存在的问题。

---

## 3. 注册、注销、列举、查询

运行期只有四个方法，挂在 `ctx.bazaar.providers`：

```js
await ctx.bazaar.providers.register(contract)   // → { ok:true, provider } | 失败信封
await ctx.bazaar.providers.unregister(providerId) // → { ok:true, providerId } | 失败信封
ctx.bazaar.providers.list()                      // → 声明面数组（注册顺序）
ctx.bazaar.providers.get(providerId)             // → { ok:true, provider } | PROVIDER_UNKNOWN
```

设计要点：

- **`list()` / `get()` 只给声明面投影**（`declarationOf()`），不含 `impl`。`impl` 里是上游闭包与凭据链，序列化时会变成不可 JSON 化的值。编排层需要 `impl` 时走内部口 `getRecord()`，那个口**不经 `ctx.bazaar` 暴露**。
- **重复注册被拒**（`BAZAAR_PROVIDER_DUPLICATE`），不覆盖既有记录。热更新若静默覆盖，正在被会话引用的 `impl` 会被悄悄换掉，而用户没做任何操作。要换实现必须先 `unregister`。
- **`unregister` 在同一临界区内清会话分区**：按 `providerId` 只清 `activeProviders` / `experts` / `skills` 中该库的那一份，其它库的条目逐字段原样保留。清除失败则**整笔作废**（表里保留该 provider），避免"表里没了、会话还指着它"的半状态。
- **注册与注销都串行化**（内部 enqueue 链）。它们同时动"provider 表"与"会话分区"两处状态，交错执行会留下上面说的那种窗口。单次失败不会毒化整条链。
- **注销后同名重注册放行**，按全新注册处理；该会话的 `activeProviders` 里已不含它（需用户重新勾选）。
- `onChange` 通知（`registered` / `unregistered`）用于让面板、路由、会话门控重算。监听器抛错不改变注册结果。

内置 provider（`id: 'workbuddy'`，见 [`lib/providers/workbuddy/index.js`](../lib/providers/workbuddy/index.js)）在 `apply()` 里自注册，注册失败只记 `warn` 日志、不阻断宿主启动——一个上游库注册不上，不该让整个插件加载失败。

---

## 4. 出网白名单与回环例外

每个 provider 只拿**自己那一份** `allowHosts` 与 `allowInsecureLoopback`，不存在全局名单：

| 情况 | 结果 |
| --- | --- |
| 目标 host 在该库 `allowHosts` 内，且为 https | 放行 |
| host 不在白名单内 | `BAZAAR_HOST_DENIED` |
| 非 https，且该库未开 `allowInsecureLoopback` | `BAZAAR_URL_INSECURE` |
| 非 https，但目标为本机回环**且**该库显式 `allowInsecureLoopback: true` | 放行（只对该库生效） |
| URL 带 userinfo | `BAZAAR_URL_USERINFO` |
| URL 解析失败 | `BAZAAR_URL_INVALID` |

`allowInsecureLoopback` 默认 `false`；置 `true` 只放行本机回环地址。A 库开的回环例外对 B 库无效——校验函数无全局状态、不读环境变量、不做记忆化。

---

## 5. 凭据

- **默认名由 `providerId` 推导**：`BAZAAR_<UPPER_SNAKE(id)>_TOKEN`。`id: 'my-lib-2'` → `BAZAAR_MY_LIB_2_TOKEN`；内置库 → `BAZAAR_WORKBUDDY_TOKEN`。
- **`credentialRef` 可覆盖**，但覆盖名必须先过两道判定：
  1. 形状必须是 `BAZAAR_<NAME>_TOKEN`（`/^BAZAAR_[A-Z0-9_]+_TOKEN$/`）；
  2. **反查归属**：把覆盖名反解成 `providerId`，若命中另一个已注册库，就是跨库取凭据，返回 `BAZAAR_PARAM_INVALID` 并在信封里给出 `ownerProviderId`。
- 自定义名（不等于任何库的推导名）允许存在。
- 形状不合**不静默回落到推导名**：静默回落会让"我明明配了 `credentialRef`"的故障查不出来。

为什么这么严：凭据名就是隔离边界本身。允许自由传入时，`alpha` 一句 `resolveCredentialName('BAZAAR_BETA_TOKEN')` 就能读到 `beta` 的令牌。所以只有两种合法来源——`providerId` 推导，或该库自己的 `credentialRef` 覆盖。

令牌只经宿主 `credentials` 服务解析，**配置文件里不出现明文密钥**；出现即 `BAZAAR_AUTH_INLINE`。

### 5.1 连接器令牌（1.1.0）

连接器是**第二类凭据**，与市场令牌分属不同命名空间，不共用 `BAZAAR_<PROVIDER>_TOKEN`：

- 名字：`BAZAAR_<PROVIDER>_<CONNECTOR>_TOKEN`（连接器 id 转 UPPER_SNAKE），例如 `BAZAAR_WORKBUDDY_QQ_MAIL_TOKEN`。
- 落点：宿主 `credentials` 服务的记录（本机为 `~/.dsh/.credentials.yaml`），**不进** `cordis.patch.yml`、**不进** `connectors.json`。
- 引用方式：写进 patch 的是模板而不是值——`headers.Authorization = 'Bearer ${credential:BAZAAR_WORKBUDDY_QQ_MAIL_TOKEN}'`。`@deepseek-ai/dsh-mcp-client` 在建连时解析模板，并在 `credentials/reference-updated` 事件上自动重连，所以**刷新令牌只需要改凭据记录，不需要改配置、不需要重启**。
- 写入必须走 `modifyRecord(key, mutate)`（跨进程加锁的序列化读改写），不要 `set` 覆盖整条记录——refresh token 与 access token 可能由不同进程先后更新。
- 详细设计与形状守卫见 [`docs/connector-market.md`](connector-market.md) §7。

### 5.2 浏览器 Cookie 登录态（豆包，1.2.0）

有些上游不是「一个令牌打通全部接口」，而是**每个域各自认一套 cookie**。豆包就是这种形状，它的接法值得当成第三类凭据写下来：

| 域 | 上游 | 需要的凭据 | 说明 |
| --- | --- | --- | --- |
| `skillMarket` / `connectorMarket` | `www.doubao.com` | 普通站点 cookie | 读本机豆包客户端已登录的 cookie 库即可 |
| `expertMarket` | `aily.doubao.com` | `LARK_SUITE_ACCESS_TOKEN` | 飞书 aPaaS play API；2026-12 实测 `user_token` 已不再签发，suite token 单独即可 200 |

三条必须照抄的判定：

1. **只能走 `Cookie` 头，不能走 `Authorization: Bearer`。** 给 `aily.doubao.com` 加 Bearer 会回 `401 {"code":99991641,…,"LogoutReason":1}`——它不认令牌，只认 cookie。`resolveAuth` 的 `cookie` 模式（`header: 'Cookie'`）就是为这种上游准备的。
2. **cookie 解密要校验 `host_key` 摘要。** Chromium v10 密文解出来是 `sha256(host_key)`（32 字节）+ 值，DPAPI 解出的 32 字节 AES key 只能解同一台机器同一用户封的密文。**必须校验前 32 字节再切掉**，否则会把 A 域的 cookie 当 B 域的用——这类错误不会报错，只会静默 401。
3. **登录态是「一次真人交互」或「本机桌面端已有登录」换来的，不能凭空造。** 旧实现把判据写成 `user_token + LARK_SUITE_ACCESS_TOKEN`，但 2026-12 实测 `user_token` 已不再签发，导致浏览器里明明已登录也永远判失败。现在的流程是：先读本库 vault，其次读本机豆包桌面端 cookie 库作为种子（`loginSeed()`），注入临时 profile 直接跑 SSO；先停在 `https://www.doubao.com/chat` 约 6 秒让 suite token 补发，再跳 `https://aily.doubao.com/doubao/market/buddies`；轮询 `Storage.getCookies`（退回 `Network.getAllCookies`），只认 `LARK_SUITE_ACCESS_TOKEN` 为完全成功。浏览器提前关闭时若四枚主站核心 cookie（`sessionid`/`sessionid_ss`/`sid_tt`/`uid_tt`）齐全，则保存为 **partial** 并明确提示「还缺伙伴市场凭据」，不把半截会话说成完整成功；否则失败不落盘。

落点与隔离：`<DSH_HOME>/bazaar/providers/<id>/vault/session.json`，用 `sealJson`（AES-256-GCM + DPAPI）封装，**不读、不写别的插件的登录态**（不读 `dsh-connect-doubao` 的存储，也不读别家 vault）。

未登录时的行为是契约的一部分：`expertMarket` 返 `BAZAAR_AUTH_MISSING` 信封（视图层折成 `status: 'error'` 分区），**不是**空列表——空列表会被读成「这个库没有专家」。`skillMarket` / `connectorMarket` 不依赖飞书凭据，未登录照常可用，这个非对称是上游事实，不是实现偷懒。

`allowHosts` 的代价：`assertAllowedUrl` 只做 host 精确匹配、没有通配，所以 161 个连接器背后的 host 必须逐个硬编码进 `lib/providers/doubao/hosts.js`。上游新增连接器时要人工补清单；被拒时的报错会带具体 host，照着补即可。

---

## 6. 错误码表

全部码名以 [`lib/provider/errors.js`](../lib/provider/errors.js) 的 `CODES` 为唯一清单（新增码必须先登记到那里，再回到本表）。前缀统一 `BAZAAR_`。

### 契约与注册表

| 码 | 触发条件 |
| --- | --- |
| `BAZAAR_PROVIDER_API_VERSION` | `apiVersion` 缺失或不等于 `1` |
| `BAZAAR_PROVIDER_INVALID_ID` | `id` 不匹配 `^[a-z][a-z0-9-]{0,31}$`（含路径穿越片段、大写、下划线、超长） |
| `BAZAAR_PROVIDER_IMPL_MISSING` | 已声明域缺 `impl.<域>` 或其中某个必需方法不是函数 |
| `BAZAAR_PROVIDER_DUPLICATE` | 同一 `id` 重复注册 |
| `BAZAAR_PROVIDER_UNKNOWN` | 查询/注销/派发一个未注册的 `id` |
| `BAZAAR_PROVIDER_REQUIRED` | 派发时既没显式传 `providerId`、活跃集也不是恰好一家 |
| `BAZAAR_PROVIDER_ID_MISMATCH` | `impl` 自报的 `id` 与声明不一致 |
| `BAZAAR_PROVIDER_THROWN` | 域方法抛了不带 `code` 的异常（边界折算） |
| `BAZAAR_CAPABILITY_UNDECLARED` | 调用该库未声明的域；信封含 `providerId` / `domain` / `declared` |
| `BAZAAR_PARAM_INVALID` | 入参、字段形状、路径拼装越界、`credentialRef` 越权等参数类问题 |

### 专家与市场

| 码 | 触发条件 |
| --- | --- |
| `BAZAAR_EXPERT_NOT_FOUND` | 指定 id 的专家不存在 |
| `BAZAAR_MARKET_AUTH_REQUIRED` | 市场要求鉴权但当前没有可用令牌 |
| `BAZAAR_MARKET_RATE_LIMITED` | 上游限流 |
| `BAZAAR_MARKET_UNAVAILABLE` | 上游不可达且无可回落的数据源 |
| `BAZAAR_PORTAL_AUTH_REQUIRED` | 在线门户要求登录态 |

### 技能

| 码 | 触发条件 |
| --- | --- |
| `BAZAAR_SKILL_NAME_CONFLICT` | 目标 slug 已被另一个库的技能占用 |
| `BAZAAR_SKILL_SLUG_INVALID` | 从市场元数据推导出的 slug 不合法 |
| `BAZAAR_SKILL_PACKAGE_TOO_LARGE` | 技能包超过体积上限 |
| `BAZAAR_MEMORY_UNAVAILABLE` | 记忆市场依赖的 `dsh-mnemon` 未安装（面板已不消费该域） |

### 连接器

已全部登记于 `lib/provider/errors.js`：

| 码 | 触发条件 |
| --- | --- |
| `BAZAAR_CONNECTOR_NOT_FOUND` | 指定 id 的连接器不存在 |
| `BAZAAR_CONNECTOR_ACTION_UNSUPPORTED` | 该库不支持被请求的动作；信封含 `supported` |
| `BAZAAR_CONNECTOR_MISSING` | 连接器条目缺少 `url` 与 `command`，无法折成 MCP server |
| `BAZAAR_CONNECTOR_EXTERNAL` | 该连接由外部连接器管理页持有（`external: true`），本插件不改写 |
| `BAZAAR_CONNECTOR_NOT_INSTALLED` | 连接器插件包里找不到该条目的 `mcp.json` 或属 CLI 套件 |
| `BAZAAR_CONNECTOR_HOT_APPLY` | 挂载失败 / patch 被别家改动 / 落盘失败 |

### 认证与凭据

已全部登记于 `lib/provider/errors.js`：

| 码 | 触发条件 |
| --- | --- |
| `BAZAAR_AUTH_MISSING` | 需要凭据但宿主凭据服务里没有条目 |
| `BAZAAR_AUTH_INLINE` | 配置里出现明文密钥 |
| `BAZAAR_AUTH_MODE` | `authMode` 取值非法或与当前能力不匹配 |
| `BAZAAR_AUTH_HEADER_MISSING` | `header` 模式下缺少 `headerName` |
| `BAZAAR_CREDENTIALS_MISSING` | 宿主未提供凭据服务 |
| `BAZAAR_CREDENTIAL_INVALID` | 令牌未过形状守卫（空串 / `[object Object]` / 未替换的 `${…}` / 控制符 / 超 8192 字节） |
| `BAZAAR_LOGIN_EXPIRED` | 登录态过期，需要重新登录 |

### OAuth（已登记于 `lib/provider/errors.js`）

| 码 | 触发条件 |
| --- | --- |
| `BAZAAR_OAUTH_DISCOVERY` | RFC 9728/8414 元数据发现失败、缺少 DCR 且无 Device Flow，或 `resource` 与 MCP 端点不同源 |
| `BAZAAR_OAUTH_PKCE` | 上游明确不支持 `S256` |
| `BAZAAR_OAUTH_DENIED` | 上游拒绝授权（4xx 或 `access_denied`） |
| `BAZAAR_OAUTH_TIMEOUT` | 5 分钟内未收到回调或设备授权码过期 |

### 出网

| 码 | 触发条件 |
| --- | --- |
| `BAZAAR_HOST_DENIED` | 目标 host 不在该库 `allowHosts` 内 |
| `BAZAAR_URL_INVALID` | URL 无法解析 |
| `BAZAAR_URL_INSECURE` | 非 https 且未获回环例外 |
| `BAZAAR_URL_USERINFO` | URL 带 userinfo |

---

## 7. 抄示例时最容易写错的三件事

活样例在 [`examples/minimal-provider/`](../examples/minimal-provider/)（读本地 JSON、不联网、不登录，不进 `lib/`，也不进发布白名单）：

```bash
node examples/minimal-provider/index.mjs
```

1. **只声明你实现了的域。** 声明了 `skillMarket` 就必须实现 `listSkills` 与 `installSkill`，缺一个注册就失败。反过来，没声明的域不用写空方法——写了也不算进契约承诺。
2. **失败返信封，不 throw。** `return { ok: false, code, message }`；throw 只会被折成 `BAZAAR_PROVIDER_THROWN`，丢掉你自己给的定位信息。
3. **成功返领域结构，不套 `ok`。** `return { items, total, source }`；边界会补 `{ ok: true }`。嵌套一层 `{ ok: true, data: ... }` 会让调用方拿不到 `items`。

---

## 8. 相关规格

- [`docs/connector-market.md`](connector-market.md)——连接器市场归属、热挂载、凭据模板与 OAuth 的设计与实施。
- [`docs/architecture.md`](architecture.md)——分层、三处全局挂载点与会话状态语义。
- [`openspec/changes/migrate-to-dsh-bazaar/specs/provider-registry/spec.md`](../openspec/changes/migrate-to-dsh-bazaar/specs/provider-registry/spec.md)——契约、注册表、隔离的 MUST 条款与场景。
- [`openspec/changes/migrate-to-dsh-bazaar/specs/account-auth/spec.md`](../openspec/changes/migrate-to-dsh-bazaar/specs/account-auth/spec.md)——凭据名推导与出网校验的 MUST 条款。
- [`DESIGN.md`](../DESIGN.md)——视觉体系与组件状态语义。
