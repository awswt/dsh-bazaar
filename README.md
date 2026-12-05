# dsh-bazaar

> **升级提示（适用 1.2.x 老用户）**：`1.2.x` 及更早版本是 **JavaScript 架构**（源码在 `lib/`）；本仓库自 `0.0.1` 起整体迁移为 **TypeScript 标准架构**（源码在 `src/`、宿主加载 `dist/`），并把版本序列重置为 `0.0.1`。插件内置的更新器按语义化版本比较，会把 `1.2.x` 视为「更高版本」而不再提示更新——请**手动重装一次** `dsh-bazaar-0.0.1.tgz`（`dsh plugin --profile <profile> add <tgz 路径>`）；此后 `0.0.2+` 恢复正常自更新。

DeepSeek Harness（DSH）的**以会话为基本单位的多来源通用能力集市**。

一个插件即可在当前会话中统一浏览、启用与管理多个上游市场提供的 **专家**、**技能（Skills）** 与 **MCP 连接器**，支持会话级即插即用与独立隔离，互不串扰。

## 核心特性

- **会话级即插即用**：
  - 专家人设与专属技能仅挂载到当前会话，切换、退出或开启新会话互不影响。
  - 连接器支持在当前会话内快速「本会话停用 / 启用」，已连接的 MCP 服务由会话级门控隔离。
  - 工作台来源开关仅决定当前会话使用哪些市场来源，不会改动其他会话。
- **多 Provider 统一接入**：
  - 当前内置 **WorkBuddy** 与 **豆包（Doubao）** 两家上游市场。
  - 提供标准化的 `apiVersion: 1` 注册契约与五域能力模型，可接入更多外部 Provider；接入后设置页签、会话面板分组与模型工具参数自动生效。
- **内置第三方市场源**：
  - 除两家内置 Provider 外，技能市场可并列接入**第三方市场源**（内置「精选」`official.json` 与 `https://skills.sh`，也可在设置页添加 GitHub 仓库或 JSON 索引地址）。
  - 第三方技能与内置来源同屏展示、同源安装到当前项目 `.dsh/skills/<slug>/`，并按来源分组标注、去重与跨源同名冲突保护。
  - 专家与连接器域的第三方市场源目前是**预留配置位（Demo）**，只展示配置，不执行远端拉取。
- **旧式 SSE 连接器兜底**：
  - 宿主 MCP 桥只支持 `stdio` 与 `streamable-http`，声明 `transport: sse` 的旧式端点会被 schema 拒绝。
  - 插件在挂载这类连接器时自动改写成 `stdio` + 本机桥（`dist/core/legacy-sse-bridge.mjs`），把 HTTP+SSE 端点原样转成 JSON-RPC 转发，宿主侧只看到标准 stdio。
- **双入口交互体验**：
  - **输入栏快捷胶囊 + 完整工作台**：在对话输入栏一键筛选、检索、切换专家、安装技能、连接与授权连接器，未登录时支持就地内联认证。
  - **对话栏自适应收纳**：窗口变窄时，胶囊副标按「全展开 → 紧凑副标 → 无副标 → 逐项收纳进 `···`」逐级降级；展开态与收纳项始终键盘可达、带 `aria-*` 语义。
  - **集市设置页**：集中管理各 Provider 的全局启用开关、账号登录、凭据状态、本地缓存清理与插件版本更新。
- **本地加密与隐私隔离**：
  - 账号凭据与浏览器登录态按 Provider 分目录隔离并以本地加密保险箱（AES-256-GCM / Windows DPAPI）或宿主凭据服务保存。
  - 工具返回、状态接口与界面展示不暴露用户身份标识、明文令牌或本机敏感路径。

## 内置 Provider 能力一览

| Provider      | ID          | 专家市场                             | 技能市场                                                    | 连接器市场                                                                                   | 登录与认证                                                                         |
| ------------- | ----------- | ------------------------------------ | ----------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| **WorkBuddy** | `workbuddy` | 支持在线搜索、分类与快照模式         | 支持搜索与安装到当前项目 `.dsh/skills/<slug>/`              | 支持官方插件包与目录，支持 OAuth 2.1 PKCE、设备码流、官方代理、令牌接入与热挂载              | 设置页或面板内一键网页认证（单凭证独立存储）                                       |
| **豆包**      | `doubao`    | 支持伙伴（专家）列表、搜索与分类筛选 | 支持技能包搜索与安装（自动复用本地完整包或生成 `SKILL.md`） | 支持市场目录与即插连接/断开/启用/停用/复制配置片段，支持豆包侧 OAuth 授权（不支持 `remove`） | 技能与连接器自动复用本机豆包客户端登录态；专家市场支持一键拉起浏览器登录并静默续期 |

> 跨库同名冲突保护：当不同来源的技能对应同一本地目录名（`slug`）时，插件会提示归属冲突并阻止静默覆盖已有技能。

## 安装与更新

### 环境要求

- Node.js `^22.19.0 || >=24.0.0`
- DeepSeek Harness：`@deepseek-ai/dsh >=0.2.0-rc.1 <0.4.0-0`

### 安装方式

发布包下载地址：<https://github.com/awswt/dsh-bazaar/releases/latest>（直达当前版本的 `.tgz` 资产）。

```bash
# 从 GitHub Release 安装包安装（推荐：包内已含编译好的 dist/ 与服务端类型声明）
dsh plugin --profile <profile> add /absolute/path/to/dsh-bazaar-x.y.z.tgz

# 从本地仓库目录安装（会触发 prepare 构建，需要仓库内 devDependencies：typescript / esbuild）
dsh plugin --profile <profile> add file:/path/to/dsh-bazaar

# 直接从 GitHub 源码安装（同样走 prepare 构建；若宿主侧 pnpm 禁用了构建脚本会失败）
dsh plugin --profile <profile> add git+https://github.com/awswt/dsh-bazaar.git
```

> `dist/` 不入 git：仓库以 GitHub Release 的 `.tgz` 为标准分发形态，tgz 由 `npm run release` 在 `prepack` 中自动构建并上传。

### 插件内更新

打开 DSH **设置 → 集市**，顶部的 **版本与更新** 区块会自动检查 GitHub 最新 Release；发现新版本时点击「立即更新」，插件会自动下载安装包并备份当前版本后覆盖，重启 DSH 即可生效。

## 使用指南

### 1. 会话内使用（输入框左侧「专家 / 技能 / 连接器」）

对话输入框左侧提供 **专家**、**技能**、**连接器** 三个快捷胶囊及一个 **完整面板** 按钮：

- **快捷上浮面板**：
  - 顶部可快速切换**本会话**启用的市场来源与分类标签。
  - 中部按「常用 / 推荐」展示条目，底部支持关键词搜索（专家与技能支持防抖或回车远端检索）。
  - 当某个来源尚未认证时，分区内直接展示内联认证引导，无需跳出当前对话即可完成登录。
- **完整工作台弹窗**：
  - 包含 **专家 / 技能 / 连接器** 三个域页签，支持多来源并列对比与分页加载。
  - **专家**：点击「选择」立即在当前会话启用，点击「退出」移除。
  - **技能**：一键「安装」到当前项目 `<projectRoot>/.dsh/skills/<slug>/` 或「卸载」；已由其他来源安装的同名技能会标出归属并禁止覆盖。
  - **连接器**：
    - 支持直连、OAuth 网页授权、设备码（Device Flow）、手动填写令牌等多种接入方式。
    - 已连接后支持「本会话停用 / 启用」（仅影响当前会话，不改动本地配置）与「断开」（从宿主配置卸载并清理本连接器令牌）。
    - 由宿主外部连接器管理页持有的连接会标为只读状态，仅支持复制配置片段，不会被本插件误改写。
    - 任一来源出错只影响该来源自身分区并支持单独重试，不影响其他来源使用。

### 2. 设置页（设置 → 集市）

- **Provider 栏**：每个已注册的 Provider 对应一个独立页签，提供全局「已启用 / 已禁用」开关。全局禁用后，该来源不再出现在会话面板与完整工作台中，原有会话选择会被保留并在重新启用后恢复。
- **内置第三方市场**：按 **技能 / 专家 / 连接器** 三组管理第三方市场源，可添加地址（GitHub `owner/repo` 或 JSON 索引 URL）、启用/停用、移除；技能源在对话栏「技能 → 技能市场」分类下实时查询，专家与连接器源当前为 Demo 配置位。
- **版本与更新**：查看当前版本与最新版本状态，支持一键更新。
- **分库管理卡片**：
  - **账号与登录**：WorkBuddy 提供网页授权认证、令牌刷新与退出登录；豆包提供「打开浏览器登录」入口。
  - **宿主凭据**：只读展示凭据引用名与脱敏状态，永不回显明文密钥。
  - **本地缓存**：查看该 Provider 缓存占用大小与条目数，支持二次确认后单独清理。
  - **连接器授权**：查看该 Provider 下的连接器列表、传输方式、工具数量与授权状态，并可直接发起连接、授权或清除授权。

## 模型工具与斜杠命令

除界面操作外，对话中的模型与用户也可以直接通过工具 `bazaar_helper` 或斜杠命令 `/bazaar` 操作当前会话。

### `bazaar_helper` 工具动作

| action         | 常用参数                                                         | 说明                                                                                                                                             |
| -------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `status`       | —                                                                | 查看当前会话已选专家、技能作用域、连接器与市场状态摘要                                                                                           |
| `providers`    | —                                                                | 列举全部已注册 Provider 及其能力声明与当前会话激活状态                                                                                           |
| `experts`      | `provider`, `query`, `categoryId`, `page`, `pageSize`            | 按来源分组查询可用专家列表                                                                                                                       |
| `expert`       | `expertId`, `provider`                                           | 在当前会话选用指定专家                                                                                                                           |
| `off`          | —                                                                | 清空当前会话的专家与技能选择                                                                                                                     |
| `skills`       | `skillAction=install\|installed`, `skillId`, `provider`, `force` | 查看当前会话技能；传 `install` 安装到工作区，`installed` 列出本地已装技能                                                                        |
| `set-skills`   | `provider`, `mode=all\|selected`, `names`, `expertNames`         | 配置指定来源在本会话中的全局技能与专家技能过滤范围                                                                                               |
| `skill-market` | `provider`, `query`, `page`, `pageSize`                          | 检索技能市场                                                                                                                                     |
| `connector`    | `connectorAction`, `connectorId`, `provider`, `token`            | 支持 `list` / `state` / `authorize` / `poll` / `cancel` / `copy-config` / `remove` / `connect` / `disconnect` / `enable` / `disable` / `refresh` |
| `account`      | `accountAction`, `accountId`, `region`, `loginId`                | WorkBuddy 账号管理：`list` / `login` / `poll` / `cancel` / `refresh` / `remove`                                                                  |
| `market`       | `query`                                                          | 检索 WorkBuddy 专家市场（含本地专家包）                                                                                                          |
| `categories`   | —                                                                | 获取专家分类列表                                                                                                                                 |

> 多来源定位规则：当同时启用多个来源或当前会话未启用任何来源时，写操作与单库查询需显式传入 `provider=<id>`，否则会返回 `BAZAAR_PROVIDER_REQUIRED` 并列出可用来源。

### `/bazaar` 斜杠命令示例

```text
/bazaar status
/bazaar providers
/bazaar experts provider=workbuddy 数据
/bazaar expert <expertId> provider=doubao
/bazaar off
/bazaar skills
/bazaar skills install <skillId> provider=workbuddy [--force]
/bazaar skills installed
/bazaar set-skills provider=workbuddy mode=selected names=skill-a,skill-b
/bazaar skill-market provider=doubao 文档
/bazaar connector list
/bazaar connector connect <connectorId> provider=workbuddy
/bazaar connector disable <connectorId> provider=workbuddy
/bazaar account login
```

`provider=<id>` 与 `categoryId=<id>` 可写在命令参数任意位置；缺省动作等同于 `/bazaar status`。

## 可选配置

插件默认**零配置即可使用**。如需覆盖默认来源、数据目录或自定义 OAuth 客户端与域名白名单，可在 profile 的 `cordis.patch.yml` 中 `dsh-bazaar` 的 `config:` 下按扁平键配置：

```yaml
- id: bazaar
  name: dsh-bazaar
  config:
    enabled: true
    defaultProvider: '' # 可选：未配置时由会话首次加载自动选择已启用来源
    dataDir: '' # 可选：默认为 <DSH_HOME>/bazaar
    githubClientId: '' # 可选：覆盖 GitHub 设备码流公开 client_id
    oauthClients: {} # 可选：按 OAuth issuer 覆盖公开 clientId / scope
    maxPromptChars: 60000
    maxSelectedSkills: 64
```

常用配置项说明：

| 配置键                                 | 默认值                       | 说明                                                                              |
| -------------------------------------- | ---------------------------- | --------------------------------------------------------------------------------- |
| `enabled`                              | `true`                       | 设为 `false` 时不挂载本插件                                                       |
| `defaultProvider`                      | `''`                         | 指定默认来源 `id`（指向未注册 `id` 时回落首个已注册来源并在设置页提示）           |
| `dataDir`                              | `<DSH_HOME>/bazaar`          | 插件状态、加密账号库与缓存目录根路径                                              |
| `marketMode`                           | `'portal'`                   | WorkBuddy 市场模式：`portal`（仅在线市场）/ `auto` / `cos`                        |
| `portalBaseUrl`                        | `'https://www.workbuddy.cn'` | WorkBuddy 门户地址（如切换国际版可设为 `https://www.workbuddy.ai`）               |
| `allowHosts`                           | 内置各上游安全域名           | 追加或限定允许访问的上游主机名白名单（严格逐 Provider 校验 HTTPS）                |
| `allowInsecureLoopback`                | `false`                      | 仅在对接本机回环调试服务时放行 `http://127.0.0.1` / `localhost`                   |
| `githubClientId`                       | 内置公开 `client_id`         | 覆盖 GitHub RFC 8628 设备码流使用的公开 OAuth App `client_id`（非密钥）           |
| `oauthClients`                         | `{}`                         | 按 OAuth `issuer` URL 映射 `{ clientId, scope }`，供无动态注册的 OAuth 服务商使用 |
| `maxPromptChars` / `maxSelectedSkills` | `60000` / `64`               | 单会话注入系统的技能提示文本与技能数量上限                                        |

> 注意：请勿在配置文件中明文填写访问令牌，明文配置会被插件以 `BAZAAR_AUTH_INLINE` 拦截；请使用界面登录流程或 DSH 宿主凭据服务。

## 本地数据落盘位置

```text
<DSH_HOME>/bazaar/
├── preferences.json                  # 各 Provider 全局启用/禁用偏好
├── third-party-markets.json           # 内置第三方市场源（技能/专家/连接器，仅存地址与开关）
├── providers/<providerId>/
│   ├── accounts/                     # 加密账号凭据（0600 权限）
│   ├── vault/                        # 本地密封密钥、连接器 refresh 密文与浏览器登录态
│   ├── cache/                        # 市场与目录缓存（可安全删除或通过设置页清理）
│   └── connectors.json               # 连接器授权元数据（不含明文令牌）
└── sessions/<sha256(sessionId)>.json # 会话隔离状态（按 providerId 分组存储）
```

市场技能安装后统一落盘至当前项目目录 `<projectRoot>/.dsh/skills/<slug>/`。

## 扩展接入与开发验证

- **接入第三方 Provider**：外部插件可通过 `ctx.bazaar.providers.register(contract)` 按 `apiVersion: 1` 契约注册自有的专家、技能、连接器或账号能力，可先运行仓库内的离线示例体验注册与派发流程：

  ```bash
  node examples/minimal-provider/index.mjs
  ```

- **延伸文档**：
  - 接入契约与能力说明：[`docs/provider-integration.md`](docs/provider-integration.md)
  - 连接器市场与热挂载设计：[`docs/connector-market.md`](docs/connector-market.md)
  - 模块分层与依赖规范：[`docs/architecture.md`](docs/architecture.md)
  - 版本变更记录：[`CHANGELOG.md`](CHANGELOG.md)

- **本地开发与检查命令**：

  ```bash
  npm test                     # 运行全部测试（127 个 test/*.test.ts，对 dist/ 产物验证）
  npm run typecheck            # 三份 tsconfig 严格类型检查（先编译服务端到 dist/）
  npm run build                # 构建 dist/：tsc 服务端产物 + esbuild 打包 dist/client.js
  npm run check                # 全量质量门（EOL / 类型 / 产物一致性 / 语法 / 用例 / ESLint / Prettier）
  node scripts/e2e.mjs --plan ui  # 前端两屏离线端到端回放
  node scripts/e2e.mjs --source local  # 隔离 DSH_HOME 全链路（需本机 dsh CLI）
  ```

  源码目录为 `src/`（`provider` 注册契约 / `core` 共享基建 / `providers` 上游实现 / `client` 前端模块 / `types` 宿主类型），编译产物与前端单产物都落在 `dist/`，不要手改 `dist/`。
