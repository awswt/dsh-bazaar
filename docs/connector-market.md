# 连接器市场与热挂载

> 目标版本：1.1.0。本文是这次连接器改造的设计与实施依据，也是 1.0.7 之前「目录只读 / 复制片段」的替代说明。
> 相关代码：`src/core/connectors.ts`、`src/core/mcp-patch.ts`、`src/core/connector-flow.ts`、`src/providers/workbuddy/{portal,connector-store,index}.ts`、`dist/client.js`、`src/core/webui.ts`。

## 1. 这份文档解决什么

1.0.7 的连接器只有两种可做之事：看状态、复制一段配置片段。用户点一个连接器，得到的是一句「连接配置已写入 profile，重启 DSH 后生效」——重启之后还不一定有工具，因为片段里的凭据是明文、serverName 可能撞名、上游 token 也可能已经过期。

这次要把它改成一条完整的闭环：

```
点「连接」 → 弹授权（OAuth / 填 key） → 宿主当场挂上 MCP server → 本会话默认启用
                                                ↓
                                    授权过期 → 后台刷新 → 自动重连（不重启、不改配置）
```

并且明确区分两个容易被混为一谈的动作：

- **移除**：这个会话不再用它。全局配置与凭据原样保留，随时可以再启用。
- **断开**：这台机器不再连它。卸掉 loader 条目、删掉 profile 条目、删掉凭据。

本文的每一节都对应一处代码落点，读完应该能直接开工，不需要再猜上一版为什么这么写。

## 2. 现状（1.0.7）与问题

| 能力     | 1.0.7 现状                                                                                                            | 问题                                                                                                  |
| -------- | --------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| 目录来源 | 读 `~/.dsh/storages/mcp_connector.json` 的 `tables.catalog.remote.connectors`（`src/core/connectors.ts readCatalog`） | 别人的数据文件；`mcp-connector` 不装或换版本，目录就空                                                |
| 目录归属 | 插件核心直接读，与 provider 无关                                                                                      | 连接器市场应归 provider 所有（WorkBuddy、豆包各有自家市场），核心不该内置一家上游                     |
| 连接动作 | `connect()` 写 `cordis.patch.yml` 后等工具出现（`src/core/connectors.ts`）                                            | 写文件到工具出现之间没有通道，只能靠 HMR 或重启；`computeState` 因此恒落 `restart-required`（`:940`） |
| 凭据     | 折叠进 patch 的 `headers`（`specFor`，`:764`）                                                                        | 明文 token 落在 profile 配置文件里，`git diff` 就能看到                                               |
| 授权     | `oauth2-pkce` 一律交给 `/mcp-connector/ui` 深链（`handoff()`，`:1095`）                                               | 把用户踢到别人的管理页；别人没装就没有这条路                                                          |
| 令牌刷新 | 无                                                                                                                    | 过期即失效，用户需要重新走一遍外部页面                                                                |
| 会话停用 | `disabled` 是内存 `Map`（`:957 disabledOf`）                                                                          | 宿主重启后「本会话停用」丢失，与用户看到的列表不一致                                                  |
| 前端     | `catalogOnly = connected !== true` → 渲染「目录只读 / 复制片段」（`src/providers/workbuddy/index`、`dist/client.js`） | `connected` 依赖工具已注册，而工具注册依赖重启——死循环                                                |

一句话：**缺一条「配置 → 运行态」的即时通道**，于是所有能力都被压成了「只读」。

## 3. 目标形态

### 3.1 用户视角

| 步骤           | 界面                                                                                   | 后端                                                           |
| -------------- | -------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| 1. 浏览        | 屏 A「连接器」页签列出 provider 自家市场的条目（名称、厂商、说明、示例问法、授权类型） | `provider.connectorMarket.listConnectors()`                    |
| 2. 点连接      | 按授权类型分流：OAuth 弹「正在等待浏览器授权…」；token/api-key 弹字段表单              | `connectorAction('connect')`                                   |
| 3. 授权        | OAuth：自动开浏览器，回调落地后弹层转「已授权」；表单：提交后立即生效                  | `src/core/oauth-flow.ts` / `src/core/connector-credentials.ts` |
| 4. 就绪        | 条目变「已连接」，显示工具数；本会话立即可用                                           | `ctx.loader.create()` 完成，`tools/change` 触发重放            |
| 5. 停用        | 条目「本会话停用」，其它会话不受影响                                                   | 会话停用表落盘                                                 |
| 6. 移除 / 断开 | 两个按钮，文案写明差别                                                                 | 见 §9                                                          |

### 3.2 不追求的东西

- 不做「连接器自动安装 / 卸载」的上游反向同步：provider 市场的 `is_connected` 是它自己的账号态，我们不写回。
- 不复用 WorkBuddy 的 accessToken 当连接器令牌（实测被拒，见 §8.5）。
- 不接管 `dsh-mcp-connector` 已建立的连接：那类条目一律显示「已连接（外部管理）」，只读（见 §4.3）。

## 4. 归属划分

### 4.1 分工

| 能力                                                                 | 归属         | 落点                                                                                           |
| -------------------------------------------------------------------- | ------------ | ---------------------------------------------------------------------------------------------- |
| 连接器清单、分类、说明文案、示例问法                                 | **provider** | `src/providers/workbuddy/portal`（目录端点）+ `connector-plugins.js`（插件包内 `plugin.json`） |
| 连接器到 MCP server 的映射（url / transport / serverName / timeout） | **provider** | `connector-plugins.js` 解析包内 `mcp.json`                                                     |
| 授权状态、本会话启用状态、凭据引用名                                 | **provider** | `src/providers/workbuddy/connector-store` → `<dataDir>/providers/workbuddy/connectors.json`    |
| loader 挂载 / 卸载                                                   | bazaar 核心  | 新建 `src/core/connector-provision.ts`                                                         |
| 凭据写入 / 清除 / 描述                                               | bazaar 核心  | 新建 `src/core/connector-credentials.ts`（走宿主 `credentials` 服务）                          |
| OAuth 原子流程（发现、DCR、PKCE、换码、刷新）                        | bazaar 核心  | 新建 `src/core/oauth-flow.ts` + `src/core/oauth-session.ts`                                    |
| 回调路由                                                             | bazaar 核心  | `src/core/webui.ts` 新增 `GET /dsh-bazaar/oauth/callback`                                      |
| profile patch 落盘（重启后仍在）                                     | bazaar 核心  | `src/core/mcp-patch.ts`（补并发与版本校验）                                                    |
| 会话级 deny 判定                                                     | bazaar 核心  | `src/core/connectors.ts connectorNamesFor()`（存量唯一判定点，不新增第二个）                   |

判据：**与某一家上游有关的事实进 provider；与宿主能力（loader / credentials / webServer）有关的能力进核心。** 核心不认识任何具体连接器，provider 不碰宿主服务。

### 4.2 与既有契约的关系

`connectorMarket` 域的方法签名不变（`listConnectors` / `getConnector` / `connectorAction`），只扩充返回条目的字段。`docs/provider-integration.md` §2.4 会同步更新为本文 §11.1 的形状。

### 4.3 存量外部连接

`~/.dsh/storages/mcp_connector.json` 里已有的连接（本机实测 2 条：`custom-serena`、`custom-context7`）继续通过现有桥接只读展示：

- 视图标 `source: 'shared'`，条目标「已连接（外部管理）」，`aria-readonly`，不可点。
- `connect` / `disconnect` / `unbind` 对这类条目直接报错，错误码 `BAZAAR_CONNECTOR_EXTERNAL`，文案指向 `dsh-mcp-connector` 的管理页。
- **不复制**它的凭据，**不改写**它的 patch 条目。

## 5. 数据源：provider 自己的连接器市场

### 5.1 目录端点（已实测）

```
POST https://www.workbuddy.cn/api/v2/open-platform/buddy/connector/list
body: { platform: 'desktop', page_size: 20, start: <cursor?> }
→ { code, data: { list, has_more, next_start }, msg, requestId }

POST https://www.workbuddy.cn/api/v2/open-platform/buddy/connector/search
body: { platform: 'desktop', page_size: 20, keyword }
```

实测约束（写进 `portal.js` 的注释，防止后人「优化」掉）：

- **路由不带 `/portal` 前缀**。带前缀直接 404 `{"error_msg":"404 Route Not Found"}`。现有 `postPath(route, body)` 已经带 `{noPrefix: true}`（`src/providers/workbuddy/portal`），保持。
- **分页靠 `start` 游标，不是 `page`**。传 `page: 2` 返回的还是第一页。翻到 `has_more === false` 或 `next_start` 为空为止。
- **`page_size` 硬上限 20**。传 200 也回 20 条。翻满 60 页得 1200 条，去重后仍是 1200（`connector_id` 唯一）。
- 必须走 `src/core/auth.ts` 的 `assertAllowedUrl(url, this.urlConfig)`（`portal.js:385` 已有），并在 provider 的 `allowHosts` 里加入 `static.workbuddy.cn`（插件包域名）。

条目字段（全量并集）：`name`、`connector_id`、`server_connector_name`、`version`、`display_name_zh/en`、`description_zh/en`、`icon`、`auth_type`、`platform`、`lifecycle_status`、`examples_zh/en`、`plugin_sha256`、`plugin_size`、`is_connected`、`connected_at`、`expire_at`、`min_workbuddy_version`。

`auth_type` 实测分布（1200 条）：`server-side` 557、空串 255、`token` 385、`oauth` 3。

### 5.2 连接器插件包

连接器的真实配置不在列表接口里，而在官方插件包内：

```
https://static.workbuddy.cn/connector-agent-plugins/connector-plugins.zip
  200, application/zip, 43,898,685 B
```

包结构：顶层 `.codebuddy-plugin/marketplace.json`（235 KB，`plugins[642]`）+ `connectors/<name>/`（643 个目录）。其中 **537 个含 `mcp.json`**，80 个含 `ai.workbuddy/cli.json`。

`connectors/qq-mail/mcp.json`：

```json
{
  "$schema": "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
  "mcpServers": { "qq-mail": { "url": "https://api.mail.qq.com/mcp", "type": "streamable-http" } }
}
```

`connectors/<name>/.codebuddy-plugin/plugin.json`（节选）：

```json
{
  "name": "qq-mail",
  "version": "0.0.0+wb.<hash>",
  "keywords": ["mcp", "skills"],
  "extensions": {
    "ai.workbuddy": {
      "schemaVersion": "1.0.0",
      "display": { "name": "QQ邮箱", "examples_zh": ["…4 条…"] },
      "policy": { "mcpServers": { "qq-mail": { "timeout": 60000 } } },
      "auth": { "mode": "server-side" }
    }
  }
}
```

屏 A 授权弹层里那四条示例问法就是 `display.examples_zh`——不是我们编的文案。

**按需取包，不整包下载。** 44 MB 全量落盘对一次「点连接」太重。实测可行的做法：

1. `Range: bytes=-1500000` 一次取回 zip 尾部（中央目录 + EOCD），解析出 `entries` 与每个条目的 `local header offset`、`compressed size`。
2. 对目标条目再发一次 Range：先取 30 字节本地头（`nameLen = readUInt16LE(26)`、`extraLen = readUInt16LE(28)`），拼出数据起点，再取 `csize` 字节的压缩体，`zlib.inflateRawSync` 解出。

单连接器成本 ≈ 2 次 Range 请求、几十 KB。索引（哪个目录有 `mcp.json`、sha256、大小）落 `<dataDir>/providers/workbuddy/cache/connector-plugins-index.json`，TTL 24 小时；zip 的 `ETag` 或 `plugin_sha256` 变化即失效。

### 5.3 为什么不用 `dsh-mcp-connector` 的 registry

它的 `catalog.json`（143 条）是**别人的**目录，与本 provider 的市场重合度低且字段不同（没有 `plugin_sha256`、没有示例问法、serverName 由注册者自定）。桥接过来会得到两套真相。存量连接按 §4.3 只读展示即可。

## 6. 挂载通道：`ctx.loader` + patch 双写

### 6.1 为什么不是 HMR

实测结论（负结果，别再试一遍）：

- 往 `profiles/desktop/cordis.patch.yml` 追加一条 `@deepseek-ai/dsh-mcp-client` 条目并等待，**目标 MCP 没有被挂载**。15 秒后探针文件未出现。
- 源码侧的可疑点：`dsh-hmr` 的 `runReload` 先过 `appReady` 门（`runExclusive` 内 `if (await this.applicationReady) await operation()`）；`refresh()` 用 `JSON.stringify([bundles, ...patchFiles])` 与 `lastInputs` 去重；`reconcileProfile()` 走 `recompose()` 对 root Include 做 `entry.update({config: {...includeConfig, patches}})`。也就是说它是「按已声明的行重算」，新行能否因此激活没有保证。
- 因此不把 HMR 当主通道，改为 **loader 即时挂载（运行态）+ patch 落盘（持久态）双写**。HMR 是否顺带重算不影响正确性：loader 已经挂上了，patch 只负责重启后仍在。

### 6.2 loader 契约

宿主 `Loader extends EntryTree`，通过 `ctx.loader` 暴露（`ctx.reflect.provide('loader', this, ...)`）：

| 方法                                                         | 语义                                                  | 注意                                              |
| ------------------------------------------------------------ | ----------------------------------------------------- | ------------------------------------------------- |
| `resolve(id)`                                                | 按 `:` 分段下钻，找不到抛 `cannot resolve entry <id>` | 用它判存在，别判返回值真假                        |
| `create({ id, name, config, disabled }, parent?, position?)` | 在 parent 下插入并激活                                | `name` 必须是模块名 `@deepseek-ai/dsh-mcp-client` |
| `update(id, { config, disabled }, parent?, position?)`       | 原地改配置 / 开关                                     | 可跨 group 移动，本场景不用                       |
| `remove(id)`                                                 | 摘除                                                  | 幂等性由调用方保证                                |

`commit()` 在根 tree 上是 no-op（"Loader's root tree is in-memory; commits are no-ops."），所以**运行态不需要写文件**。这与 `dsh-mcp-connector` 的做法一致（它的 `src/core/mcp-provision.ts provision()` 就是这套）。

entry id 规则：`bz-<providerId>-<connectorId>`（`connectorId` 中的非 `[A-Za-z0-9_-]` 换成 `-`）。前缀 `bz-` 把我们自己的条目与别人的 `mcp-*` 区分开，排查时一眼看出归属。

### 6.3 双写顺序

```
1. 解析出 spec（url / transport / serverName / headers 模板）；`transport: sse` 在这里统一转成 stdio 桥（宿主只认 `stdio` / `streamable-http`，直写 sse 会被 schema 拒绝并表现为 tools/list = 0）
2. credentials.set(ref, token)            ← 先有凭据，否则 loader 挂上会因解析失败起不来
3. ctx.loader.create / update             ← 运行态立刻可用
4. upsertMcpServers(patch, [spec]) + 原子写 ← 重启后仍在（同一条 commit 里落盘）
5. 记录 connectors.json 的 bound / enabled / patchManaged / patchName
6. 等 tools/change 钩子重放 deny 集合
```

失败处理：第 3 步失败 → 回滚第 2 步（`credentials.unset`），返回 `needsConfig`；第 4 步失败 → **保留**第 3 步（运行态能用比持久化更重要），记 `lastReason.code = 'persist-failed'`，前端提示「已可用，但重启后需重连」。

### 6.4 并发与版本校验

现有 `src/core/connectors.ts writePatch()` 是 `tmp + rename`，**无锁、无版本比较**。两个连接器同时连会互相覆盖，`dsh-market` 之类的插件写同一个文件也会撞车。

补三件事（与 `dsh-armory` 同级做法）：

1. per-patch 文件的 promise 队列（`Map<path, Promise>`），同一路径串行。
2. 写前读一次并算 `sha256(content)`，与自己读到的那次比较，不等抛 `FS_STALE_VERSION`，由上层重读重试一次。
3. 原子写保持 `tmp + rename`，并在同目录内。

## 7. 凭据：`${credential:REF}` 模板

### 7.1 为什么

`@deepseek-ai/dsh-mcp-client` 原生支持 `${credential:REF}` 模板（`src/templates.ts`），并且监听凭据变更：

```ts
// src/connection.ts:278
ctx.on('credentials/reference-updated', (ref) => {
  if (binding.refs.has(String(ref))) requestCredentialRefresh()
})
```

**这是本次最关键的可复用机制**：令牌刷新只需要 `credentials.set(ref, newToken)`，mcp-client 自己重新解析并重连——不重启宿主、不改 patch 文件、不重建 loader 条目。比「刷新后回写配置」干净得多。

因此在 patch 与 loader config 里只写模板：

```yaml
- id: bz-workbuddy-qq-mail
  name: '@deepseek-ai/dsh-mcp-client'
  config:
    transport: streamable-http
    serverName: bz_qq-mail
    url: https://api.mail.qq.com/mcp
    headers:
      Authorization: 'Bearer ${credential:BAZAAR_WORKBUDDY_QQ_MAIL_TOKEN}'
```

明文 token 只在 `~/.dsh/.credentials.yaml` 里，0600。

### 7.2 宿主服务契约

`@deepseek-ai/dsh-credentials` 抽象类，本机由 `@deepseek-ai/dsh-credentials-local` 实现，落 `$DSH_HOME/.credentials.yaml`。核心方法：

| 方法                                                          | 用途                                                     |
| ------------------------------------------------------------- | -------------------------------------------------------- |
| `resolve(ref)`                                                | 取值（模板解析时由 mcp-client 调用）                     |
| `describe(ref)`                                               | 描述（永不回显明文）                                     |
| `set(ref, value)` / `unset(ref)`                              | 写 / 删                                                  |
| `modifyRecord(key, mutate)`                                   | 唯一的序列化读改写入口，跨进程加锁——**刷新令牌必须走它** |
| `listRecords()` / `describeRecord(key)` / `deleteRecord(key)` | 枚举与清理                                               |

事件：`credentials/reference-updated(ref)`、`credentials/record-updated(key)`。

`ref` 必须匹配 `/^[A-Za-z_][A-Za-z0-9_]*$/`（POSIX 环境变量名）。

插件入口**不硬 inject `credentials`**（1.0.7 的 `src/index.ts` 也没有），沿用现有做法：`const credentialsService = ctx.get('credentials')`（`:135`），取不到就降级——token 类连接器报 `BAZAAR_CREDENTIALS_UNAVAILABLE`，OAuth 路径同样禁用，界面写明原因。

### 7.3 命名与生命周期

```
BAZAAR_<PROVIDER_ID_UPPER_SNAKE>_<CONNECTOR_ID_UPPER_SNAKE>_TOKEN
例：BAZAAR_WORKBUDDY_QQ_MAIL_TOKEN
```

与既有的 `provider/paths.js:116 credentialNameFor()` 保持同一套字符规则（`-` → `_`，全大写）。provider 可以在自己的记录里存 `credentialRef` 覆盖，但必须仍以 `BAZAAR_` 开头且不含别家 id（复用 `resolveCredentialName()` 的两道判定）。

生命周期：

| 事件                       | 动作                                                       |
| -------------------------- | ---------------------------------------------------------- |
| 连接成功                   | `set(ref, token)`                                          |
| 令牌刷新                   | `modifyRecord` 或 `set(ref, newToken)`                     |
| 断开                       | `unset(ref)`                                               |
| 移除（仅会话）             | **不动**                                                   |
| 连接器从 provider 市场消失 | 不自动清；`describe(ref)` 能读到就留着，用户手动断开时再清 |

### 7.4 凭据形状守卫

上游返回垃圾值是常态（代理截断、OAuth 错误页、`[object Object]`）。`dsh-armory` 为此专门写了一组守卫（真实事故驱动），照抄：

- `BEARER_TOKEN_MAX = 8192`，超长直接拒。
- 拒空串、`[object Object]`、`undefined`、`null`、`NaN`。
- 拒未替换的模板残留：`${...}` 原样出现在值里。
- 拒控制符：`/[\u0000-\u001f\u007f\u0080-\u009f]/`。

写入前校验，失败报 `BAZAAR_CREDENTIAL_INVALID`，且**不覆盖**已有凭据。

## 8. 授权：三条路径

### 8.1 判定

```
auth_type / auth.mode
├─ oauth / oauth2-pkce            → OAuth 2.1 + PKCE（§8.2）
├─ token / api-key / bearer       → 字段表单（§8.3）
├─ server-side                    → 服务端代持，标记「未验证」（§8.4）
└─ 空 / 未知                       → 先探测：未授权就转 OAuth，可用则无需凭据
```

### 8.2 OAuth 2.1 + PKCE 与 RFC 8628 设备码流（无回调）

规范覆盖：RFC 9728（受保护资源元数据）、RFC 8414（授权服务器元数据）、RFC 7591（动态客户端注册 DCR）、RFC 7636（PKCE S256）、RFC 8628（Device Authorization Grant，无回调授权）。

流程：

1. 对 MCP 端点发 `initialize`，读 `401` 响应的 `WWW-Authenticate: Bearer resource_metadata="…"`；读不到就回退 `<origin>/.well-known/oauth-protected-resource`。
2. 拉授权服务器元数据，校验 `resource` origin 与 MCP 端点同源（不同源直接拒，防被引导到别的资源服务器）。
3. 按授权服务器能力分流：
   - **存在 `registration_endpoint`（DCR）**：校验 `S256` 支持 → DCR 注册公开客户端（`token_endpoint_auth_method: none`）→ 生成 `state` + PKCE 挑战，打开浏览器跳转 `/dsh-bazaar/oauth/callback` 回调完成换码。
   - **无 DCR 但存在 `device_authorization_endpoint`（如 GitHub）**：走 RFC 8628 设备码流（`requestDeviceCode` → `pollDeviceToken`），前端 `ConnectorAuthDialog` 展示 `device-code` 弹层（8 位授权码 + 一键复制按钮 + 验证链接，**无需回调 URI**）。GitHub 默认使用内置公开客户端 `client_id`（非密钥，可通过 `githubClientId` / `oauthClients` 配置项覆盖）。
   - **无 DCR 且无设备码端点，或 DCR 返回受信任域名白名单拒绝（403/400）**：若属 WorkBuddy `server-side` 托管连接器可转官方代理接口；否则抛带 `fallbackToToken: true` 的 `BAZAAR_OAUTH_DISCOVERY`，引导弹层切至「改用手动令牌连接」。
4. 拿到令牌后：`credentials.set(ref, access_token)` → loader 挂载；`refresh_token` 与 `clientSecret` 通过 `src/core/secret-seal.ts`（AES-256-GCM + Windows DPAPI `.vault-key.dpapi`）写入 `vault/connectors/<sha256(id)>.json`，**不写 `_REFRESH` 明文条目进 `.credentials.yaml`**。
5. 到期前用 `refresh_token` 刷新：读取密文保险箱解封 → 刷新令牌 → `credentials.set` 同一 ref 并回写加密保险箱，mcp-client 自动重连。

`src/core/oauth-flow.ts` 的核心函数：

```
discoverProtectedResource(streamUrl, options)
discoverAuthorizationServer(issuer, options)
registerClient({ registrationEndpoint, redirectUri, clientName, options })
pkcePair()                      → { verifier, challenge, method: 'S256' }
generateState()
buildAuthorizeUrl({ metadata, clientId, redirectUri, state, challenge, resource, scope })
exchangeCode({ metadata, clientId, clientSecret, code, redirectUri, verifier, resource, options })
requestDeviceCode({ metadata, clientId, scope, options })
pollDeviceToken({ metadata, clientId, deviceCode, options })
refreshAccessToken({ metadata, clientId, clientSecret, refreshToken, options })
```

### 8.3 字段表单

按 `auth.apiKeyHeader`（默认 `X-Api-Key`）或 bearer 分流。提交后：

1. 形状守卫（§7.4）。
2. 用新凭据对 MCP 端点探一次（`initialize` + 一个轻请求），`401/403` 就报「凭据被拒绝」并**不落库**。
3. 通过才 `credentials.set` + loader 挂载 + patch 落盘。

表单里已有值时显示 `KEEP_EXISTING` 哨兵，不回显明文（前端永远拿不到 token）。

### 8.4 `server-side` 官方代理通道

针对 `ima-mcp`、`tdx-connector` 等不公开标准 RFC 9728/8414 OAuth 元数据、由 WorkBuddy 平台官方托管客户端凭证的连接器，`portal.js` 已接入 WorkBuddy `/v2/as/connector/oauth/<oauthName>/{start,status,accesstoken,revoke}` 四段接口：

1. 发起授权：用户在「设置 → bazaar」登录 WorkBuddy 账号后，点击对应连接器的「授权」，经 `startServerSideConnectorAuth()` 拿到官方签名 `authorize_url` 并拉起浏览器。
2. 轮询落盘：面板定时调用 `poll` → 查询 `/status` → 变为 `connected` 后调用 `/accesstoken` 拉取连接器专属令牌并写入 `credentials` 与热挂载通道。
3. 断连回收：调用 `disconnect` 时同步调用 `revokeServerSideConnectorAuth()` 解除上游代持绑定。
4. 降级提示：若当前未登录 WorkBuddy 或平台暂不支持该条目的代持，返回中文错误说明并开放「改用手动令牌连接」降级入口。

### 8.5 回调降级与无回调通道

| 通道          | 触发                                                   | 做法                                                                                                                                                                                      |
| ------------- | ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ① loopback    | 支持 DCR + PKCE（默认）                                | 复用宿主 `webServer`：`redirect_uri = webServer.getOrigin() + '/dsh-bazaar/oauth/callback'`（本机形如 `http://127.0.0.1:<port>/dsh-bazaar/oauth/callback`）。端口随宿主变，**绝不硬编码** |
| ② Device Flow | 授权服务器无 DCR 但支持 RFC 8628（例如 GitHub）        | `requestDeviceCode` → 弹层 `device-code` 展示授权码与验证链接 → `pollDeviceToken` 轮询完成，**无需本地回调 URI**                                                                          |
| ③ 平台代理    | `server-side` 或 PRM 缺失的 WorkBuddy 官方连接器       | 调用 WorkBuddy `/v2/as/connector/oauth/<oauthName>/*` 完成官方页授权并下发专属令牌                                                                                                        |
| ④ 手填 token  | DCR 拒本机 loopback（如 QQ邮箱 403）、或用户已有 token | `fallbackToToken: true` 触发弹层「改用手动令牌连接」，走 §8.3 校验并写入宿主 `credentials`                                                                                                |

弹层状态机：`device-code` / `pending` / `needs-token` → `granted` / `failed` / `aborted`（`failed` 在 `fallbackToToken=true` 时提供手动令牌降级）。取消要能真正中止（清理 `oauth-session` 表与 `connectors.json` 挂起态）。

授权会话（`state` → PKCE / Device Code + 记录 key）**纯内存**，`TTL = 5 分钟`（或设备码有效期）。宿主重启后表丢失，弹层文案给「授权流程已中断，请重新发起」，而不是「授权中」永久转圈。

### 8.6 为什么不复用 WorkBuddy 的令牌

实测（这是本次改造的重要约束，写在注释里防止有人再试）：

| 探测                                                  | 结果                                                                             |
| ----------------------------------------------------- | -------------------------------------------------------------------------------- |
| `api.mail.qq.com/mcp` 无凭据                          | `401` + `WWW-Authenticate: Bearer realm="QQMail Service", resource_metadata="…"` |
| 同上 + WorkBuddy accessToken                          | `401` `{"code":40101,"message":"Invalid or expired access token"}`               |
| `txmcp.tdx.com.cn:3001/txmcp` + WorkBuddy accessToken | `401` `{"error":"unauthorized"}`                                                 |

**每个连接器跑自己的 OAuth**，WorkBuddy token 只是它自己平台的凭据。QQ 邮箱那次「先 200 后 401」是协议版本校验早于令牌校验，不是鉴权通过。

## 9. 会话语义

### 9.1 四个动作的精确定义

| 动作                   | loader | profile patch | credentials | 会话停用表 | 其它会话         |
| ---------------------- | ------ | ------------- | ----------- | ---------- | ---------------- |
| **启用**               | create | upsert        | set（如需） | 移除该 id  | 不受影响         |
| **本会话停用**（移除） | 保留   | 保留          | 保留        | 加入该 id  | 不受影响         |
| **断开**               | remove | remove        | unset       | 加入该 id  | 立即失去该组工具 |
| 外部管理（§4.3）       | 不碰   | 不碰          | 不碰        | 不碰       | 不碰             |

「移除」与「断开」在界面上必须是两个按钮，且「断开」二次确认里写明「其它会话也会失去这个连接器」。设置页的「清除授权」走 `disconnect`：先卸 loader 条目，再从宿主 `credentials` 清掉该连接器的令牌；不要发 provider 级 `remove`，否则会留下「记录删了、挂载和令牌还在」的幽灵授权。

### 9.2 落盘

会话停用表从内存迁到 `sessions/<sha256(sessionId)>.json`，**只经 `src/core/session.ts` 的唯一写入口**（`saveState()`，注释 "The only writer"）。字段：`disabledConnectors: string[]`，与既有 `activeProviders` / `experts` / `skills` 平级，`schemaVersion` 从 2 升到 3。

启动时读回；文件不存在即空态（沿用现有 `readJson(..., undefined)` 语义）。旧文件没有该字段时按空数组处理，不做迁移也不需要迁移。

### 9.3 门控唯一判定点

仍然是 `src/core/connectors.ts connectorNamesFor(agent)`，**不新增第二个判定点**。它读：

- provider 活跃集（未活跃的库整体 hidden）
- 本会话停用表（§9.2）
- `record.enabled === false`（全局禁用）

然后 `applyNow(agent)` 取并集，只调一次 `scoped.restrict({ deny })`；per-agent promise 队列（`applyQueue: WeakMap`）保证并发不吞变更。这四个钩子只负责触发重放：`agent/created`、`agent/disposed`、`agent/pre-step`、`tools/change`。

serverName 前缀会让 `toolNamesFor()` 的前缀匹配失效，必须同步改（`src/core/connectors.ts`）：从 `mcp__<serverName>__` 改为按条目记录的真实 `serverName` 拼，而不是按 `config.prefix` 猜。

## 10. 前端

### 10.1 条目状态机

```
未知 ──► 可连接 ──► 授权中 ──► 已连接 ──► 本会话停用
  │         │           │           │            │
  │         │           └─失败可重试 ┘            └─► 已连接
  │         └─► 需填凭据 ──► 已连接
  └─► 已连接（外部管理，只读）
```

七个状态键是**契约**（`src/provider/contract` 的 `CONNECTOR_STATE_KEYS`），不是某一家库的
内部表示：`item.stateKey` 只许取 `connectable` / `needs-config` / `authorizing` / `connected` /
`session-disabled` / `external` / `unsupported`，判定顺序即优先级（外部管理 > 已连接 > 授权中 >
本会话停用 > 非 MCP 套件 > 需填配置 > 可连接），写死在一处（`connector-store.js` 的
`defaultView`），渲染层不再自己排一次。

`listConnectors({ status })` 的合法取值是这七个状态键加 `enabled` / `disabled` 两个与状态正交的
开关位（`CONNECTOR_STATUS_FILTERS`）。**筛选只发生在 provider 一侧**：分组层（`src/provider/
domains.js` 的 `filterConnectors`）只做 query 兜底，不再按自己的词表重筛——两层各筛一次且词表
不同，`?status=connected` 会先被 provider 留下、再被分组层全部滤掉，HTTP 上永远返回空结果。

每个状态都要有文字标签（`aria-*` 配合），颜色只做辅助——沿用 `DESIGN.md` 既有纪律。

权限矩阵：

| 状态       | 主按钮       | 次按钮 | 禁用理由文案                 |
| ---------- | ------------ | ------ | ---------------------------- |
| 未选专家库 | 「连接」禁用 | —      | 禁用：未选择该专家库         |
| 可连接     | 连接         | —      | —                            |
| 需填凭据   | 填写凭据     | —      | —                            |
| 授权中     | 取消         | —      | 正在等待浏览器授权           |
| 已连接     | 本会话停用   | 断开   | —                            |
| 本会话停用 | 启用         | 断开   | 本会话已停用                 |
| 外部管理   | —            | —      | 该连接由外部连接器管理页持有 |

「复制配置片段」这一列是 1.1.0 的遗留：它把拼 `cordis.patch.yml` 的活推回给用户，而写盘、模板转义、串行写入、热挂载全在 `src/core/connector-provision.ts` 里，插件自己就能做。1.2.7 起前端所有复制入口删除，`connect`/`disconnect`/`enable`/`disable` 由 provider 注入 provisioner 后真实执行；provider 没拿到 provisioner 时明确报「挂载通道不可用」，不写一份「看起来已连接」的记录。

### 10.2 授权弹层

四区：标题与厂商图标 / 说明与示例问法（`examples_zh`）/ 主操作区（按状态切换）/ 底部提示（可能是「浏览器没弹出？点这里复制链接」）。

- 轮询间隔 1500 ms，最多 5 分钟，超时转「失败可重试」。
- 弹层关掉不取消授权（浏览器那边还在跑），下次打开接着显示当前状态——用 provider 侧的 pending 记录，不靠前端状态。

### 10.3 与 `DESIGN.md` 的对应

`DESIGN.md` 的 Components 表新增「连接器条目」行，覆盖上面七个状态；`Do's and Don'ts` 追加一条：**不要用「暂无条目」冒充「未授权」**。

## 11. 数据契约

### 11.1 连接器条目（`connectorMarket.listConnectors` 返回）

```js
{
  id: 'qq-mail',
  providerId: 'workbuddy',
  qualifiedName: 'workbuddy:qq-mail',
  name: 'QQ邮箱',
  vendor: '腾讯',
  category: '效率办公',
  summary: '收发、搜索和整理 QQ 邮件…',
  icon: 'https://…',
  examplesZh: ['找出最近两周来自 hr@company.com 的所有邮件…'],
  authType: 'oauth',              // oauth | token | api-key | bearer | server-side | none | ''
  serverName: 'bz_qq-mail',       // 加 bz_ 前缀后的实际值
  url: 'https://api.mail.qq.com/mcp',
  transport: 'streamable-http',
  timeoutMs: 60000,
  pluginSha256: '…',
  pluginSize: 95988,
  state: 'connectable',           // 见 §10.1；与 stateKey 同值，老形状才只带 state
  stateKey: 'connectable',        // 状态判定点，七态之一（contract.js CONNECTOR_STATE_KEYS）
  toolCount: 0,
  credentialRef: null,            // 连上后为 BAZAAR_WORKBUDDY_QQ_MAIL_TOKEN
  external: false,                // true = 外部管理，只读
  lastReason: null                // { code, message } | null
}
```

### 11.2 `connectors.json` 记录（provider 侧）

```js
{
  version: 2,
  configs: {
    'qq-mail': {
      serverName: 'bz_qq-mail',
      url: 'https://api.mail.qq.com/mcp',
      transport: 'streamable-http',
      timeoutMs: 60000,
      authMode: 'oauth',
      bound: true,
      enabled: true,
      authorized: true,
      credentialRef: 'BAZAAR_WORKBUDDY_QQ_MAIL_TOKEN',
      patchManaged: true,
      patchName: 'bz_qq-mail',
      entryId: 'bz-workbuddy-qq-mail',
      lastReason: null
    }
  },
  pending: {}   // 进行中的授权（state → { connectorId, createdAt }），5 分钟过期
}
```

明文 token 不在这里，`headers` / `env` 也不在这里（模板里只有 ref）。

### 11.3 新增错误码

全部错误码已登记于 `src/provider/errors` `CODES`：

| 码                               | 触发                                                | 用户可见文案                                     |
| -------------------------------- | --------------------------------------------------- | ------------------------------------------------ |
| `BAZAAR_CONNECTOR_EXTERNAL`      | 对 §4.3 的条目做写操作                              | 该连接由连接器管理页持有，本插件不改写它         |
| `BAZAAR_CONNECTOR_NOT_INSTALLED` | 插件包里找不到该连接器的 `mcp.json` 或属 CLI 套件   | 这个连接器在插件包里没有可用的 MCP 配置          |
| `BAZAAR_CONNECTOR_HOT_APPLY`     | 挂载失败 / patch 被别家改动 / 落盘失败              | 连接配置已写入 profile，重启 DSH 后生效          |
| `BAZAAR_CREDENTIAL_INVALID`      | 形状守卫拒绝、或宿主 `set` 抛错                     | 令牌格式不合法                                   |
| `BAZAAR_OAUTH_DISCOVERY`         | 元数据发现失败、无 DCR 且无设备码流、或同源校验失败 | 带中文诊断（支持手动令牌时附 `fallbackToToken`） |
| `BAZAAR_OAUTH_PKCE`              | 上游不支持 `S256`                                   | 授权服务器不支持 S256                            |
| `BAZAAR_OAUTH_DENIED`            | 上游拒绝（4xx / `access_denied`）                   | 上游拒绝本次授权                                 |
| `BAZAAR_OAUTH_TIMEOUT`           | 会话 5 分钟超时或设备码过期                         | 授权超时，请重新发起                             |

复用既有的 `BAZAAR_CREDENTIALS_MISSING`（宿主没有 credentials 服务）、
`BAZAAR_PARAM_INVALID`（ref 或 serverName 不合法）、`BAZAAR_CONNECTOR_NOT_FOUND`。

## 12. 分阶段实施

| 阶段      | 内容                                                                                                                                                                                                                                                                                                                         | 产出                                                                    | 验收                                                                                               |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| **P0** ✅ | 数据源改为 provider 自家市场：新建 `src/providers/workbuddy/connector-plugins`（Range 客户端 + 中央目录索引 + 按需解 `mcp.json`/`plugin.json`，24h 缓存）；`portal.js` 补 `start` 游标与 `auth_type` 归一；`combinedConnectorViews()` 改以自家市场为源                                                                       | 屏 A 列出 WorkBuddy 市场的连接器，带示例问法与授权类型                  | 已达成：540 条目录可翻、单连接器 79ms 解出 `url`/`serverName`                                      |
| **P1** ✅ | 热挂载通道：新建 `src/core/connector-provision.ts`（loader create/update/remove）；新建 `src/core/connector-credentials.ts`（credentials set/unset/describe + 形状守卫）；`connector-store.js` 放开写动作；`mcp-patch.js` 补 `expandTemplates`                                                                               | 点连接即挂载，`computeState` 不再落 `restart-required`                  | 已达成：`connect/disconnect/enable/disable/refresh` 全部走通                                       |
| **P2** ✅ | OAuth + 无回调设备码流 + 静态加密：`src/core/oauth-flow.ts` + `src/core/oauth-session.ts` + `src/core/secret-seal.ts`（AES-256-GCM + DPAPI）；GitHub 走 RFC 8628 Device Flow，`ima-mcp` 等走 WorkBuddy `/v2/as/connector/oauth/*`，DCR 被拒提供 `fallbackToToken` 手动令牌降级；`webui.js` 注册 `/dsh-bazaar/oauth/callback` | 各类 OAuth / Device Flow / server-side 连接器可一键授权且无明文密钥落盘 | 已达成：`oauth-flow` 40 条 + `secret-seal` 4 条 + `connector-provider-store` 23 条 + 实机 DSH 验证 |
| **P3** ✅ | 会话语义：停用表落盘（`session.js`，schema 3）；「移除」vs「断开」分成两个动作；CLI/skill-only 连接器识别为 `unsupported` 且排在可连接 MCP 之后                                                                                                                                                                              | 重启后本会话停用状态保留                                                | 已达成：`session-connectors` 8 条 + `connector-gate` 10 条（含「读盘失败一律放行」的反向控制）     |
| **P4** ✅ | 前端：`ConnectorAuthDialog` 多态弹层（`device-code` / `pending` / `granted` / `needs-token` / `failed` + `fallbackToToken` / `aborted`）+ SessionPanel 与 ComposerEntry 两处接线；`rowsOf` 认七态 `stateKey`（含 `unsupported`）                                                                                             | 七态可辨、无回调设备码与降级表单全可用                                  | `connector-auth-dialog` 9 条逐 phase 用例 + hook-order + 两屏回放 17 条通过                        |
| **P5** ✅ | 收尾：全量验证、`npm run check` 9 项质量门、两屏离线回放 17 条、覆盖本机桌面 DSH 副本并真机验证                                                                                                                                                                                                                              | 全绿 + 真机证据 + GitHub Release 打包                                   | 待本轮发布验证闭合                                                                                 |

每阶段独立可交付：P0 只改数据源不动挂载，出问题回退面最小；P1 不引入 OAuth，能用公开 MCP 端到端验证通道。

## 13. 风险与降级

| 风险                                                    | 概率 | 影响         | 降级                                                                                   |
| ------------------------------------------------------- | ---- | ------------ | -------------------------------------------------------------------------------------- |
| `ctx.get('loader')` 取不到（第三方宿主 / 精简 profile） | 中   | 无法即时挂载 | 降级为 `applied:false, reason:'loader-unavailable'`，写 patch 并提示重启，不报错       |
| serverName 撞名（别家已占 `bz_*`）                      | 低   | 挂载失败     | `bz_` 前缀 + `serverNameFor` 的哈希后缀已避开；仍撞则 `mount` 失败，落盘保留、提示重启 |
| 并发写 patch 覆盖别家条目                               | 中   | 配置丢失     | §6.4 三件套（队列 + sha256 版本校验 + 原子写）                                         |
| 上游拒 loopback 回调                                    | 中   | OAuth 走不通 | 三档降级（§8.5）                                                                       |
| OAuth 服务商不支持 DCR                                  | 中   | 注册失败     | 回退到手动填 `client_id`（配在 provider 常量里），仍走 PKCE                            |
| `server-side` 那 557 条鉴权未知                         | 高   | 连接即失败   | 文案写明「未验证」，失败展示上游原始状态                                               |
| 插件包结构变更（`mcp.json` 位置/字段）                  | 低   | 解析失败     | 索引里记录 schema 版本；解析失败只红该条，不回退整包                                   |
| `static.workbuddy.cn` 不在白名单                        | 低   | 取包被拒     | 加入 provider `allowHosts`（`src/providers/workbuddy/index`）                          |
| 令牌刷新与新授权并发写同一记录                          | 低   | 后写覆盖先写 | 一律走 `credentials.modifyRecord()`，不用读-改-写                                      |

## 14. 验证

### 14.1 端到端（真实上游）

| 场景         | 连接器                                     | 期望                                           |
| ------------ | ------------------------------------------ | ---------------------------------------------- |
| 无授权挂载   | 公开 MCP（`https://mcp.context7.com/mcp`） | 点连接 → 3 秒内工具出现 → 可在会话里调用       |
| OAuth 全流程 | `qq-mail`（`https://api.mail.qq.com/mcp`） | 浏览器授权 → 条目「已连接」→ 重启后仍连        |
| 令牌刷新     | 同上                                       | 手动改短 `expiresAt` → 刷新 → 不断线           |
| 本会话停用   | 任一连上项                                 | 停用后工具消失，另一会话仍有                   |
| 断开         | 同上                                       | loader 条目、patch 条目、凭据三者同时清掉      |
| 外部管理只读 | `custom-serena`（已存在）                  | 显示只读，写操作报 `BAZAAR_CONNECTOR_EXTERNAL` |

### 14.2 离线

- `npm test`：`connector-plugins`（22 条，假 Range 响应 + 真 zip 中央目录）、
  `connector-catalog`（12 条，游标翻页 / 双闸门 / `partial` / 三路合并）、
  `connector-provision`（21 条，假 loader：先落盘再挂载、并发三写、版本校验、断链自愈）、
  `connector-credentials`（9 条，假 credentials：ref 命名、形状守卫、清空语义）。
  P2 还要补 `oauth-flow`（假授权服务器，含 DCR 拒绝 loopback 的分支）。
- `npm run check`：9 项检查全绿；用例数下限 `MIN_TESTS = 1096`，实跑 1108、声明 1107（123 个 `.test.ts`，`src` 99 个 TS 文件 / `scripts` 9 个）。
- `node scripts/e2e.mjs --plan ui`：两屏离线回放覆盖七态。

### 14.3 真机

改仓库不等于改宿主。把改动覆盖到 `C:\Users\Administrator\.dsh\profiles\desktop\node_modules\dsh-bazaar\`，完全退出宿主（含托盘）后重启，再用真实账号验证上表。
