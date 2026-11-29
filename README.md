# dsh-bazaar

DeepSeek Harness 的**多 provider 集市**：一个 provider 注册表 + 五域编排（专家 / 技能 / 记忆 / 连接器 / 账号）+ 两个前端屏。
上游事实（域名、端点、凭据、市场模式、页面结构、连接器目录）不再写在插件里，而是下沉进 `providers/<providerId>`。

当前内置两家 provider：`workbuddy`（五域全开）与 `doubao`（1.2.0 起，专家 / 技能 / 连接器三域，记忆与账号未声明）。新增一家库不需要改插件代码——注册后它的页签、开关、分区、路由与工具参数会按声明自动出现。

- 记忆域（`memoryMarket`）在契约里保留、面板不再消费：1.0.7 起技能分区只列 `skillMarket` 一列来源，`status` 里的 `mnemon` 字段仅表示「记忆插件探测到的安装状态」。
- 连接器市场归 provider 所有（WorkBuddy、豆包各有自家市场），插件核心只提供与上游无关的通用能力。见 [`docs/connector-market.md`](docs/connector-market.md)。
- 契约：provider 声明 `apiVersion: 1` 与 `capabilities`（五域任意组合），缺失能力显示「未声明 · 不适用」而不是空态。
- 身份：`providerId` 参与目录与凭据名推导，是唯一身份；界面只显示 `displayName`，id 仅作只读限定标签。
- 隔离：任一 provider 出错只红它自己的分区/页签，其它库的条目与状态不受影响；连接器工具门控与出网白名单同样逐 provider 独立。

## 安装

```bash
# 从 GitHub 装（当前发布形态，最新版见 releases）
dsh plugin --profile <profile> add git+https://github.com/awswt/dsh-bazaar.git

# 开发时装工作树
dsh plugin --profile <profile> add file:/path/to/dsh-bazaar
```

`cordis.patch.yml` 会把插件层插进 profile 的 patch 层，宿主半侧随之挂载；重复安装/热重载不会堆叠路由（注册同一前缀时先清掉自己前缀的陈旧条目）。

- peer：`@deepseek-ai/dsh >=0.2.0-rc.1 <0.4.0-0`
- engines：`^22.19.0 || >=24.0.0`
- 运行依赖：`fflate` / `tar` / `yaml`
- 宿主内部包不进运行依赖：工具定义由 `lib/tool-def.js` 本地实现（`defineTool` 的等价物），`dependencies` 里没有任何 `@deepseek-ai/*`。把宿主内部包写成运行依赖时，包管理器会在 profile 里装一份副本；宿主升级后启动预检按运行时版本判定这份副本不兼容，把它置为 `disabled`，`tools` 服务随之失去提供者，所有依赖工具的插件一起挂起、宿主根本起不来。这起事故修过一次，`test/tool-def.test.mjs` 守着这两条不变量。
- **不发布 npm**：`publishConfig` 字段保留，物料只推 GitHub。

## 两个界面

### 屏 A · 设置页（设置 → bazaar）

页签集合由 `GET /dsh-bazaar/providers` 驱动：一家库一个页签，标题取 `displayName`，`role="tablist"` + `aria-selected`；单个库加载失败只让该页签内容报错，页签条照常可切换。注册表为空时整块给空态，不渲染假页签。

每个页签固定四块，顺序不变：

| 块         | 内容                                                                                                                                                                                                                                                             |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 账号       | **零表单一键网页认证**：未认证时只有一个「立即登录认证」按钮，不做区域选择、不列多账号。点下去打开上游网页授权页，面板轮询到授权完成即落地凭据（单凭证模型：新授权自动覆盖旧凭证）。已认证显示只读账号标识与到期时间；过期给「访问凭证已过期，请重新登录认证」。 |
| 凭据       | 凭证名 + 是否已配置 + **脱敏值**（`role="textbox" aria-readonly="true"`，没有编辑入口）。值永不回显、不可在此编辑；配置里出现内联密钥会被拒绝（`BAZAAR_AUTH_INLINE`）。                                                                                          |
| 缓存       | 占用大小与条目数；「清理缓存」是危险操作，二次确认里写明影响范围与目录。                                                                                                                                                                                         |
| 连接器授权 | 该库自家连接器市场的条目列表：名称 / 厂商 / 说明 / 授权类型 / 工具数。按授权类型分流——OAuth 弹「等待浏览器授权」，token 类弹字段表单。连上后条目变「已连接」，可「本会话停用」或「断开」。未启用库的连接器禁用并写明「该专家库未启用」。                         |

### 屏 B · 会话面板（输入框左侧「集市」）

- **专家库开关组**：`role="group"`，标题「选择专家库（可多选）」+「可选」标签；每个开关 `role="switch"` + `aria-checked`，另带「已启用 / 未启用」文字标签。**不是必填项**：全不勾选是合法空态，显示「尚未选择专家库」与入口，且不阻断浏览/搜索。
- **专家分区**：按勾选的库并列成组，每组自带搜索框、分类 chips、库内分页；条目四态可辨——`当前使用` / `应用中` / `已选` / `禁用：未选择该专家库`；跨库同名才加 `<displayName> ·` 前缀，不改真实 id。单库失败只红该分区并给「重试」。
- **技能分区**：只列 `skillMarket` 一列来源（记忆能力入口已在 1.0.7 下线）；跨库同名冲突显示「冲突」+ 禁用安装 +「禁用：已被 X 安装」+「查看已有安装」。

连接器与账号只在屏 A；屏 B 只保留会话级的选择（专家库 / 专家 / 技能安装）。

## 模型工具与命令

### `bazaar_helper`（工具）

| action           | 关键参数                                                                                              | 说明                                                                                        |
| ---------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `status`         | —                                                                                                     | 当前会话的专家、技能、连接器摘要                                                            |
| `providers`      | —                                                                                                     | **列举注册表**：每家的 `id` / `displayName` / `capabilities` / `active` / `defaultProvider` |
| `experts`        | `provider=<id>` `query` `categoryId` `page` `pageSize`                                                | 分组并列的专家列表                                                                          |
| `expert`         | `expertId` `provider=<id>`                                                                            | 专家详情                                                                                    |
| `off`            | —                                                                                                     | 清空当前会话的选择                                                                          |
| `skills`         | —                                                                                                     | 当前技能作用域                                                                              |
| `skills install` | `skillId` `provider=<id>` `--force`                                                                   | 安装技能包（归属由库决定）                                                                  |
| `set-skills`     | `provider=<id>` `mode=all\|selected` `names=` `expertNames=`                                          | 设置某库的技能选择                                                                          |
| `skill-market`   | `provider=<id>` `query` `page` `pageSize`                                                             | 技能市场（只有 `skillMarket` 一列来源）                                                     |
| `connector`      | `connectorAction=list\|state\|authorize\|poll\|cancel\|copy-config\|remove` `connectorId`             | 连接器列表 / 状态 / 授权 / 复制配置片段 / 清除授权                                          |
| `account`        | `accountAction=list\|login\|poll\|cancel\|refresh\|remove` `accountId` `region=cn\|global` `loginId=` | 账号登录与维护（`region` 缺省 `cn`，无区域必选）                                            |
| `market`         | `query`                                                                                               | 内置库的专家市场检索                                                                        |
| `categories`     | —                                                                                                     | 专家分类                                                                                    |

`provider=<id>` 是跨动作的通用开关：不传时按当前会话的活跃集解析，**活跃集为空或有多个库时返回 `BAZAAR_PROVIDER_REQUIRED`**（提示里给出可用的 `provider` 值），不静默猜一家。

### `/bazaar`（斜杠命令）

```
/bazaar status
/bazaar providers
/bazaar experts provider=workbuddy 数据
/bazaar expert <expertId> provider=workbuddy
/bazaar off
/bazaar skills
/bazaar skills install <skillId> provider=workbuddy [--force]
/bazaar skills installed
/bazaar connector <list|state|authorize|poll|cancel|copy-config|remove> [id]
/bazaar account <list|login|poll|refresh|remove> [id] [region=cn|global] [loginId=<id>]
/bazaar market <query>
```

`provider=` / `categoryId=` 可以出现在任意位置（先摘开关再取位置参数）；缺省 action 是 `status`。

## 配置

插件配置是**一层扁平键**（`lib/index.js:57 apply(ctx, config)` 直接读），不存在 `config.providers.<id>` 的嵌套读取。下面分两栏只是说明「哪些键由插件入口解释、哪些键下沉给内置 provider 用」，实际都写在同一个 `config:` 下。

```yaml
- id: bazaar
  name: dsh-bazaar
  config:
    enabled: true
    defaultProvider: '' # 空串 = 没有默认库，绝不静默取注册顺序第一家
    dataDir: '' # 空 = <DSH_HOME>/bazaar
    # 下面这些是内置 workbuddy provider 使用的键（同层，不嵌套）
    marketMode: portal
    portalBaseUrl: https://www.workbuddy.cn
    authMode: auto
    connectorRegion: cn
    allowHosts:
      [
        www.workbuddy.cn,
        www.workbuddy.ai,
        www.codebuddy.cn,
        www.codebuddy.ai,
        openplatform-cdn.codebuddy.cn,
        acc-1258344699.cos.accelerate.myqcloud.com,
      ]
    allowInsecureLoopback: false
    githubClientId: '' # 可选：覆盖内置 GitHub Device Flow 公开 client_id（非密钥）
    oauthClients: {} # 可选：按 OAuth issuer 覆盖公开 client_id / scope
    timeoutMs: 20000
    retries: 1
    cacheTtlMs: 21600000
    staleWhileErrorMs: 604800000
```

插件级（`lib/index.js` 解释、影响整个插件）：

| 键                | 默认                | 说明                                                                                   |
| ----------------- | ------------------- | -------------------------------------------------------------------------------------- |
| `enabled`         | `true`              | `false` 时整个插件不挂载                                                               |
| `defaultProvider` | `''`                | 指向未注册 id 时报 `BAZAAR_PROVIDER_UNKNOWN` 并回落首个已注册 provider，同时在面板提示 |
| `dataDir`         | `<DSH_HOME>/bazaar` | 插件数据根目录                                                                         |

内置 provider 使用的键（同一层，`lib/index.js` 解析后以 `config` 传给 `registerWorkbuddyProvider`）：

| 键                                     | 默认                                                                | 说明                                                                                                                                                   |
| -------------------------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `authMode`                             | `auto`                                                              | `auto` / `workbuddy-connector` 走本插件自己的单凭证账号库；`none` / `bearer` / `header` / `cookie` 用于对接宿主凭据服务。`auto` 是默认值，不需要手动填 |
| `headerName`                           | `Authorization`                                                     | 认证头名；`header` 模式必填，缺失 → `BAZAAR_AUTH_HEADER_MISSING`                                                                                       |
| `headerPrefix`                         | `Bearer `                                                           | 头值前缀；`header` 模式默认空串                                                                                                                        |
| `credentialRef`                        | `BAZAAR_<UPPER_SNAKE(providerId)>_TOKEN`                            | 覆盖凭据名（必须仍以 `BAZAAR_` 开头且不含别家 id，否则 `resolveCredentialName` 拒）                                                                    |
| `connectorRegion`                      | 由 `portalBaseUrl` 推导（`www.workbuddy.ai` → `global`，否则 `cn`） | 选号偏好；**不是界面上的必选区域**，面板不暴露区域选择                                                                                                 |
| `allowHosts`                           | 内置四个市场域名 + 两个登录域名                                     | 出网白名单，逐 provider 独立                                                                                                                           |
| `allowInsecureLoopback`                | `false`                                                             | 仅对本 provider 放行本机 http                                                                                                                          |
| `portalBaseUrl`                        | `https://www.workbuddy.cn`                                          | 门户市场地址                                                                                                                                           |
| `portalPrefix`                         | `/portal`                                                           | 门户路由前缀（连接器目录端点走 `noPrefix`，不受此项影响）                                                                                              |
| `marketBaseUrl`                        | 快照市场地址                                                        | 快照市场地址                                                                                                                                           |
| `marketMode`                           | `portal`                                                            | `portal` 只走需要账号 token 的在线市场，不回落公开快照；`cos` / `auto` 仅在显式配置时可用                                                              |
| `manifestPath`                         | `/expert_center.json`                                               | 专家中心清单路径                                                                                                                                       |
| `timeoutMs` / `retries`                | `20000` / `1`                                                       | 出网超时与重试                                                                                                                                         |
| `cacheTtlMs` / `staleWhileErrorMs`     | `21600000` / `604800000`                                            | 市场缓存 TTL 与出错时旧缓存窗口                                                                                                                        |
| `maxPromptChars` / `maxSelectedSkills` | `60000` / `64`                                                      | 系统提示词注入的技能文本上限、技能选择上限                                                                                                             |
| `dshHome` / `accountsDir` / `cacheDir` | 按 `dataDir` 与 `providerLayout()` 推导                             | 覆盖落点（受 `safeJoin` 约束，不能跳出 provider 子树）                                                                                                 |
| `localRoots`                           | `~/.workbuddy/plugins/marketplaces/{experts,my-experts}`            | 本地专家包扫描目录                                                                                                                                     |
| `allowPublicMarketAuth`                | `false`                                                             | 仅当 `authMode=workbuddy-connector` 且市场主办方要求时置 `true`，否则拒把令牌发往公开市场主机                                                          |
| `githubClientId`                       | 内置公开客户端 `client_id`                                          | 可选：覆盖 GitHub RFC 8628 设备码流（无需回调 URI）所使用的公开 OAuth App `client_id`（非密钥）                                                        |
| `oauthClients`                         | `{}`                                                                | 可选：按 OAuth `issuer` URL 映射到 `{ clientId, scope }`，供无 DCR 的标准 OAuth 服务商走设备码流                                                       |
| `fetchImpl`                            | 未设置（回落全局 `fetch`）                                          | **仅供测试注入 HTTP 替身**，生产配置不要设置                                                                                                           |

`marketMode` 默认为 `portal`：只走需要账号 token 的在线市场，不再回落到公开快照。`cos` / `auto` 仅在显式配置时可用。

## 配置键的历史（1.0.0 曾声称的移除，与当前代码的对账）

1.0.0 的发布说明把下面这些当成已移除。逐条对账后，**只有一条仍然成立**，其余要么回来了、要么从来没删掉——留在这里是为了避免有人照旧文档改配置。

| 曾经的宣称                                                                                                              | 当前事实                                                                                                                                                                 |
| ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `authMode` 移除 `auto` / `workbuddy-connector`                                                                          | **不成立**。`lib/index.js:80` 的默认值就是 `auto`，`:101` 与 `:165`/`:203` 仍有 `workbuddy-connector` 分支；1.0.5 起 `auto` 走本插件自己的单凭证账号库，不再依赖旧 vault |
| `connectorRegion` / `allowPublicMarketAuth` / `accountsDir` / `localRoots` / `manifestPath` / `portalPrefix` 已收进常量 | **不成立**。这些键仍在 `lib/index.js:70-99` 被读取，只是不写进默认 patch                                                                                                 |
| `dshHome` / `vaultDir` 已随兼容层删除                                                                                   | **部分不成立**：`vaultDir` 确实不再读，`dshHome` 仍是 `settings.dshHome`（`:92`）                                                                                        |
| `marketMode` 等已下沉 `providers.<id>`                                                                                  | **不成立**。`config.providers` 在 `lib/index.js` 出现 0 次，全部是扁平键（见上一节表格）                                                                                 |
| `regions` 决定登录区域下拉                                                                                              | **已废弃**。1.0.5 移除区域下拉与多账号列表；现在由 `connectorRegion` 与 `portalBaseUrl` 推导选号偏好，面板不暴露区域                                                     |
| `maxPackageBytes` / `maxEntries` / `maxTotalBytes` 可配                                                                 | **不成立**。技能包上限是 `lib/skill-install.js:21-23` 的常量：32 MiB / 400 条 / 96 MiB                                                                                   |
| 错误码 `BAZAAR_CONNECTOR_MISSING` / `BAZAAR_CONNECTOR_NO_TOKEN` 已并入 `BAZAAR_AUTH_MISSING`                            | 成立                                                                                                                                                                     |
| 连接器动作收敛为七动作、写宿主配置留待 1.1.0                                                                            | **1.1.0 起推翻**，见 [`docs/connector-market.md`](docs/connector-market.md)                                                                                              |
| 账号动作移除 `import`                                                                                                   | 成立（动作集为 `list` / `login` / `poll` / `cancel` / `refresh` / `remove`）                                                                                             |
| 不再读 dsh-armory 的军械库桥接                                                                                          | 成立（`test/legacy-name-scan.test.mjs` 把 `remote` + `mcpManager` 组成的字面量列进禁止表）                                                                               |

## 数据与凭据

```
<DSH_HOME>/bazaar/
├── preferences.json                    # Provider 全局启用/禁用（缺省即启用，只记显式 false）
├── providers/<providerId>/
│   ├── accounts/<region>/<accountId>.json  # 账号密文库（version 2，AES-256-GCM 密文 + 0600，目录 0700）
│   ├── vault/                          # 加密主密钥（Windows 下 DPAPI 封装 .vault-key.dpapi）与连接器 refresh 密文（connectors/*.json）
│   │                                   # 豆包另存 session.json：浏览器登录换来的 cookie（sealJson 封装 + 0600）
│   ├── cache/                          # 该库的市场缓存（可整目录删除，自动重建）
│   └── connectors.json                 # 该库的连接器授权与配置记录（仅元信息，不含明文令牌）
└── sessions/<sha256(sessionId)>.json
```

会话状态按会话分文件，内部按 `providerId` 分组（`{ schemaVersion, sessionId, activeProviders, experts, skills, revision, updatedAt }`），原子写入；切换专家库不会覆盖另一家的选择。

凭据与个人隐私隔离原则：

- **静态加密存储**：账号票据与用户身份信息在落盘前全部由 `lib/secret-seal.js` 以 AES-256-GCM（12 字节随机 IV + 16 字节认证标签）封装；Windows 下主密钥经系统 DPAPI（`DataProtectionScope.CurrentUser`）保护在 `.vault-key.dpapi`，磁盘上绝不出现明文 `accessToken`、`refreshToken`、`clientSecret` 或 `uid`/`uin`/`nickname`。连接器的 `refreshToken` 同样只进 `vault/connectors/<hash>.json` 密文库，不再以 `_REFRESH` 明文写入 `.credentials.yaml`。读取历史 v1 明文账密文件时自动原地重封为 v2 密文。
- **不暴露个人数据**：`bazaar_helper` 工具、`describeAccount()`、`accounts.list()` 与 WebUI 接口严格剥离 `uid`、`uin`、`nickname`、`avatarUrl`、明文令牌以及本机用户路径（`dir`/`file`/`patchPath`），仅暴露不可逆哈希 `accountId` 与脱敏状态摘要。
- **市场凭据命名**：恒由 `providerId` 推导（`BAZAAR_<UPPER_SNAKE(providerId)>_TOKEN`，内置库即 `BAZAAR_WORKBUDDY_TOKEN`），可被 `credentialRef` 覆盖。值只经宿主凭据服务解析，永不出现在任何响应体或日志里；配置里出现明文密钥一律以 `BAZAAR_AUTH_INLINE` 拦下。连接器访问令牌使用 `BAZAAR_<PROVIDER>_<CONNECTOR>_TOKEN` 经宿主凭据服务写入并配合 `${credential:REF}` 模板解析。
- **豆包走浏览器登录态**：`skillMarket` / `connectorMarket` 用 `www.doubao.com` 的普通 cookie，`expertMarket` 还要 `aily.doubao.com` 的 `user_token` + `LARK_SUITE_ACCESS_TOKEN`。这套凭据拿不到也不需要令牌服务——只能靠一次真人浏览器交互换来，落 `<DSH_HOME>/bazaar/providers/doubao/vault/session.json`（`sealJson` 封装 + 0600），**不读也不写别的插件的登录态**。未登录时 `expertMarket` 返 `BAZAAR_AUTH_MISSING` 信封，不返空列表——空列表会被读成「这个库没有专家」。细节见 [`docs/provider-integration.md`](docs/provider-integration.md) §5.2。

## 不做的两件事

- **不迁移旧数据**：不探测、不提示、不读取 1.0.0 之前的数据目录与兼容层 vault 目录（旧名逐条列在 `CHANGELOG.md` 的移除清单里）。升级后需重新登录、重新选择专家库、重新授权连接器。
- **不发布 npm**：物料只推 GitHub，安装走 `dsh plugin --profile <profile> add <spec>`。

## 开发与校验

| 命令                                      | 作用                                                                                             |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `npm test`                                | `node --test test/*.test.mjs`（59 文件 / 673 条用例）                                            |
| `npm run check`                           | 质量门：EOL / `node --check` / 用例数（下限 672）/ ESLint（含压制清单）/ 压制增量门禁 / Prettier |
| `npm run lint`                            | ESLint + `eslint-suppressions.json`                                                              |
| `npm run lint:live`                       | 不吃压制清单，看真实违规                                                                         |
| `npm run format:check` / `npm run format` | Prettier 检查 / 写入（只覆盖受管文件，清单见 `.prettierignore`）                                 |
| `npm run eol` / `npm run eol:write`       | 行尾规范化 dry-run / 写入                                                                        |
| `node scripts/e2e.mjs --plan ui`          | 两屏界面离线回放：不装包、不起模型、不出网                                                       |
| `node scripts/e2e.mjs`                    | 装到隔离 home 的全链路 e2e（需要本机 DSH CLI）                                                   |
| `npm run release`                         | 跑测试 → bump patch → 打包 → 写发布说明 → commit/tag/push → 发 GitHub Release                    |

## 文档

- [`docs/connector-market.md`](docs/connector-market.md)：连接器市场与热挂载（1.1.0 改造设计与实施依据）
- [`docs/architecture.md`](docs/architecture.md)：模块分层与依赖方向
- [`docs/provider-integration.md`](docs/provider-integration.md)：接入一家新 provider 的契约与步骤
- [`docs/e2e-baseline.md`](docs/e2e-baseline.md)：e2e 基线与用例矩阵
- [`docs/releases/`](docs/releases)：逐版发布说明（v1.0.0 – v1.0.7）
- [`CHANGELOG.md`](CHANGELOG.md)：逐条破坏性变更与移除项
