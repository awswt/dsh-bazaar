# dsh-bazaar TypeScript 标准仓库重构方案与任务清单

> 文档状态：**已执行**（P0–P7 完成，P8 发布收口）。  
> 基线时间：2026-12-02 · 迁移前分支 `main`（`v1.2.114`）· 本机运行时 Node `v26.13.1`（`engines.node: ^22.19.0 || >=24.0.0`）。
>
> **执行记录（2026-12-03）**：
>
> - 分支：`refactor/ts-standard-repo`；远端：`git@github.com:awswt/dsh-bazaar.git`。
> - 落地形态与计划一致：`src/` 四层（provider 11 / core 31 / workbuddy 8 / doubao 11 / client 34 TS + 4 CSS / types 2）+ `dist/` 构建产物；`lib/` 目录已整体删除。
> - 版本沿革：`1.2.x` 及更早为 **JavaScript 架构**（源码在 `lib/`，`lib/client.js` 为前端合成产物）；`0.0.1` 起为 **TypeScript 标准仓**（源码在 `src/`，构建产物在 `dist/`）。
> - 验收口径调整：按用户明确要求，P7.3 验收在**本机真实桌面 profile**（`C:\Users\Administrator\.dsh\profiles\desktop`）上完成——安装 `dsh-bazaar-0.0.1.tgz`、重启真实宿主、验证设置页/会话胶囊/完整工作台/`bazaar_helper` 真模型调用；隔离 `DSH_HOME` 实例仅用于初步冒烟（`/dsh-bazaar/providers` 200、`/zzz-control` 404），不作为验收依据。
> - 实施期发现并修复：`npm run clean` 后 `typecheck` 失败（`tsconfig.test.json` 依赖 `dist/*.d.ts`），已在 `typecheck` 前置 `build:server`；`release.mjs` 增加 `withVersion()` 以支持首版同号发布；`.tmp/` 纳入 `.gitignore`。
> - 首次发布版本：`0.0.1`（版本序列从 `1.2.114` 重置，兼容性声明见规则 7 与 README 顶部）。
> - 已知遗留：`asRecord` / `errorCodeOf` 两个小 helper 在 10 / 7 处复制（本次迁移引入，`find-dups` 已记录，留后续版本收敛）。

---

## 1. 现状基线与重构目标

### 1.1 仓库代码规模实测

| 区域               | 当前路径                                  |                          文件数 | 代码行数 |     体积 | 迁移方向                                             |
| ------------------ | ----------------------------------------- | ------------------------------: | -------: | -------: | ---------------------------------------------------- |
| 注册与契约层       | `lib/provider/`                           |                              11 |    3,115 |   129 KB | `src/provider/*.ts`                                  |
| 顶层基建与编排层   | `lib/*.js`（不含 `client.js`）            |                              32 |   12,903 |   520 KB | `src/core/*.ts` + `src/index.ts`                     |
| WorkBuddy 上游     | `lib/providers/workbuddy/`                |                               8 |    4,704 |   185 KB | `src/providers/workbuddy/*.ts`                       |
| 豆包上游           | `lib/providers/doubao/`                   |                              11 |    4,060 |   152 KB | `src/providers/doubao/*.ts`                          |
| 前端源码分片       | `lib/client/`（14 文本切片）              |                              14 |    9,940 |   426 KB | `src/client/**/*.ts` + `.css`                        |
| 前端合成产物       | `lib/client.js`                           |                               1 |    9,927 |   426 KB | 改为构建输出 `dist/client.js`                        |
| 工程脚本           | `scripts/`                                |                               9 |    2,492 |   103 KB | 保留 `.mjs` 或迁移 `.ts`（升级构建/质量门/发布路径） |
| 单元测试套件       | `test/*.test.mjs`                         |                             123 |   32,978 | 1,321 KB | 迁移/适配至 `test/**/*.test.ts`                      |
| 测试辅助模块       | `test/*.mjs`（非用例）                    |                              13 |    2,736 |    94 KB | 迁移至 `test/helpers/*.ts`                           |
| 外部 Provider 示例 | `examples/minimal-provider/`              |                               1 |      193 |     7 KB | 同步升级并补充 TS 类型引用示例                       |
| 历史版本资产       | `git tag` / `docs/releases/` / `release/` | 121 tags / 123 notes / 122 dirs |        — |        — | 备份后全量清零，新架构从 `v0.0.1` 起算               |

### 1.2 核心重构目标

1. **全量迁移为严格 TypeScript 标准仓库**：源码收敛到 `src/`，构建输出到 `dist/`（含 ESM `.js` 与 `.d.ts` 类型声明），符合现代 Node.js + TypeScript 开源包规范。
2. **服务产品长期北极星**：支撑「以会话为基本单位的多外部 Provider 通用市场、设置页可扩展添加外部 Provider、专家/技能/连接器会话级即插即用」——用编译期强类型把 `apiVersion: 1` 契约、五域能力与错误信封焊死，降低后续接入异构市场和安装适配器的成本。
3. **彻底终结前端「伪分片」债务**：将 `lib/client/` 14 个共享 `var` 闭包的非独立语法切片升级为真正独立的 TypeScript 模块 + 独立 CSS 文件，经 `esbuild` 打包为符合 DSH 宿主契约的单产物 `dist/client.js`，消灭全部历史 ESLint/Prettier 免检豁免。
4. **全量本地验证后再清零重发**：在独立重构分支完成所有编译、类型检查、单测、质量门与隔离 DSH 宿主真机验收后，先完整备份，再移除原仓库历史 GitHub Releases 与 Tags，将新架构合并回主线并发布首个版本 `v0.0.1`。

---

## 2. 目标 TypeScript 标准仓库架构

### 2.1 标准目录布局

```text
dsh-bazaar/
├── src/                               # TypeScript 唯一源码目录（替代 lib/）
│   ├── index.ts                       # 插件入口 apply(ctx, config) 与服务装配
│   ├── types/                         # 公共领域类型与 DSH 宿主最小结构化接口（纯 type，零运行依赖）
│   │   ├── dsh-host.ts                # HostContext / WebServer / CredentialsService / LoaderService / AgentLike
│   │   └── common.ts                  # JsonValue / ResultEnvelope / Logger 等基础类型
│   ├── provider/                      # 第一层：注册与契约层（只允许依赖 src/provider/ 与 src/types/）
│   │   ├── contract.ts                # apiVersion: 1 强类型契约、五域 ABI、动作集与状态词表
│   │   ├── errors.ts                  # ErrorCode 联合类型、CODES、fail/ok、isAuthRequiredCode
│   │   ├── paths.ts                   # providerLayout / safeJoin / resolveCredentialName
│   │   ├── registry.ts                # 串行注册/注销表
│   │   ├── preferences.ts             # 全局启用/禁用偏好
│   │   ├── active-set.ts              # 会话活跃集
│   │   ├── dispatch.ts                # 泛型域分发与异常折叠
│   │   ├── domains.ts                 # 跨 Provider 分组视图
│   │   ├── status.ts                  # 凭据与缓存状态投影
│   │   ├── routes.ts                  # /dsh-bazaar/providers/* 路由
│   │   └── index.ts                   # dsh-bazaar/provider 对外类型与函数统一出口
│   ├── core/                          # 第二层：共享基建与纯业务层（零 DSH 运行期 import）
│   │   ├── util.ts                    # joinUrl / messageOf / clampPage / renameWithRetry / writeJsonAtomic
│   │   ├── auth.ts                    # assertAllowedUrl（唯一出网闸门）与 resolveAuth
│   │   ├── dpapi.ts                   # Windows DPAPI 16 项环境白名单封装
│   │   ├── secret-seal.ts             # AES-256-GCM + DPAPI 加密保险箱
│   │   ├── http.ts                    # 公共 HTTP 前置闸（405 / 同源 403 / 读体 400）
│   │   ├── tool-def.ts                # 本地 defineTool 实现（强类型参数 Schema 推导）
│   │   ├── session.ts                 # 会话单写者（SCHEMA_VERSION = 3）
│   │   ├── session-plugin.ts          # SessionExpertPlugin（子 fiber 即插即用隔离）
│   │   ├── bundle.ts / mnemon.ts / mcp-patch.ts / patch-writer.ts
│   │   ├── skill-install.ts / skill-providers.ts
│   │   ├── connector.ts / connector-flow.ts / connector-credentials.ts
│   │   ├── connector-provision.ts / connectors-shared.ts / connectors.ts
│   │   ├── oauth-flow.ts / oauth-session.ts / net-proxy.ts
│   │   ├── wb-accounts.ts / wb-login.ts / wb-vault.ts / account-view.ts
│   │   ├── actions.ts / update.ts / webui-shared.ts / webui.ts
│   ├── providers/                     # 第三层：Provider 实现层（只向下依赖 src/provider/ 与 src/core/）
│   │   ├── workbuddy/                 # index.ts / market.ts / portal.ts / retry.ts / connector-*.ts
│   │   └── doubao/                    # index.ts / auth.ts / cookies.ts / http.ts / login.ts / experts.ts / skills.ts / connectors*.ts / hosts.ts / paths.ts
│   └── client/                        # 第四层：前端真正模块化 TS 源码（打包输出单产物 dist/client.js）
│       ├── index.ts                   # 入口：apply(ctx)、slot 注册与 __internals 兼容导出
│       ├── styles/                    # base.css / settings.css / session-panel.css / popover.css（保留 bz- 前缀）
│       ├── core/                      # constants.ts / routes.ts / http.ts / format.ts / scopes.ts
│       ├── domain/                    # market-fetch.ts / provider-selection.ts / connector-plan.ts / recent.ts
│       ├── kits/                      # connector-auth.ts / inline-auth.ts / skill-actions.ts / expert-actions.ts
│       ├── hooks/                     # screen-core.ts / market-actions.ts / composer-market.ts / session-domain.ts / settings-panes.ts / settings-login.ts / popover-anchor.ts
│       ├── components/                # icons.ts / primitives.ts / dialogs.ts / connector-auth-dialog.ts / market-row.ts
│       ├── settings/                  # settings-screen.ts / settings-pane.ts / version-update-block.ts / account-block.ts / credential-cache-blocks.ts / connector-block.ts
│       ├── session/                   # session-panel.ts / panel-renderers.ts
│       └── composer/                  # composer-entry.ts / market-popover.ts / picker-dialog.ts / picker-renderers.ts
├── dist/                              # 构建产物目录（.gitignore 忽略，npm pack via prepack 自动打包）
│   ├── index.js & index.d.ts
│   ├── provider/*.{js,d.ts}
│   ├── providers/{workbuddy,doubao}/*.{js,d.ts}
│   ├── core/*.{js,d.ts}
│   └── client.js                      # 单产物：window.__ModuleLoader__.load({ id: 'dsh-bazaar', factory })
├── scripts/                           # build-client.mjs / quality-gate.mjs / release.mjs / e2e.mjs / find-dups.mjs / normalize-eol.mjs / feature-audit.mjs / purge-legacy-releases.mjs
├── test/                              # 全量测试套件（*.test.ts + helpers/ + fixtures/）
├── examples/minimal-provider/         # 最小外部 Provider 契约样例（含类型说明）
├── docs/                              # architecture.md / provider-integration.md / connector-market.md / e2e-baseline.md / releases/
├── tsconfig.json                      # 公共严格编译选项基座
├── tsconfig.build.json                # 服务端与公共层编译（src -> dist，排除 src/client）
├── tsconfig.client.json               # 前端类型检查（lib: DOM + ES2024，noEmit: true）
├── tsconfig.test.json                 # 测试套件类型检查（noEmit: true）
├── eslint.config.mjs                  # ESLint 10 + typescript-eslint 严格平面配置
├── .prettierrc.json                   # 全量源码/测试统一格式，清空历史存量排除名单
├── cordis.patch.yml                   # DSH bundle patch（保持兼容）
└── package.json                       # version: "0.0.1"，exports 含 types + import 条件导出
```

### 2.2 双构建管线与 DSH 宿主对接方式

```mermaid
flowchart LR
  A["src/ 服务端与公共层 (.ts)"] -->|"tsc -p tsconfig.build.json"| B["dist/**/*.js + .d.ts"]
  C["src/client/**/*.ts + .css"] -->|"tsc -p tsconfig.client.json (--noEmit)"| D["前端严格类型检查"]
  C -->|"esbuild (external: react, react-dom)"| E["dist/client.js (单产物 ModuleLoader factory)"]
  B --> F["npm pack (prepack 自动构建)"]
  E --> F
  G["cordis.patch.yml + README.md + docs/"] --> F
  F --> H["dsh-bazaar-0.0.1.tgz (DSH 宿主安装与自更新产物)"]
```

### 2.3 关键工具链与 `package.json` 契约

- **新增开发依赖（仅 `devDependencies`，生产 `dependencies` 保持 `fflate` / `tar` / `yaml` 零新增！）**：
  - `typescript`（`^5.8`）
  - `@types/node`（匹配 Node 22/24+）
  - `@types/react`（仅类型，不打包进产物）
  - `esbuild`（仅用于把 `src/client/` 打包成符合 DSH 契约的单文件 `dist/client.js`，毫秒级构建，支持 `.css` text loader）
  - `typescript-eslint`（配合现有 ESLint 10 做全仓 TS 静态检查）
- **`package.json` 导出契约示例（向后兼容既有子路径，新增 `types` 条件导出）**：
  - `"version": "0.0.1"`（首个发版前初始化）
  - `"main": "./dist/index.js"`、`"types": "./dist/index.d.ts"`
  - `"exports"` 每个入口采用 `{ "types": "./dist/xxx.d.ts", "import": "./dist/xxx.js" }`，客户端固定 `"./client": "./dist/client.js"`
  - `"files"` 改为 `["dist", "cordis.patch.yml", "README.md", "CHANGELOG.md", "LICENSE", "docs/e2e-baseline.md", "docs/architecture.md", "docs/provider-integration.md", "docs/connector-market.md", "docs/releases"]`（不打包未编译 `src/` 或按需仅交付运行时 `dist/`，精简安装包体积）
  - `"scripts"` 新增 `build`（`build:server && build:client`）、`build:server`、`build:client`、`typecheck`、`clean`、`prepack`

---

## 3. 重构硬性规则（Rulebook）

整个迁移过程必须严格遵守以下七组不可妥协的红线：

### 规则 1：严格 TypeScript 类型纪律

- `tsconfig.json` 必须开启 `strict: true`、`noUncheckedIndexedAccess: true`、`exactOptionalPropertyTypes: true`（或按需在边界明确处理）、`noImplicitReturns: true`、`noFallthroughCasesInSwitch: true`、`verbatimModuleSyntax: true`。
- **禁止 `any` 泛滥**：禁止用 `as any`、`@ts-ignore`、`@ts-expect-error` 强行消错；外部不可信输入（HTTP body、上游 JSON、磁盘 JSON）一律先标 `unknown`，经类型守卫（type guard）收窄后再消费。
- **ESM 相对路径规范**：服务端 `module: "NodeNext"` 下所有相对 import 显式使用 `.js` 扩展名（TS 标准写法，编译后直接可被 Node 原生加载）。
- **错误码与契约联合类型唯一源**：`ErrorCode`、`CapabilityDomain`、`ConnectorStateKey`、`ConnectorAction`、`AccountAction` 全部由 `as const` 常量表通过 `typeof ...[number]` 派生，禁止手写第二份字符串联合类型。

### 规则 2：四层单向依赖与零宿主运行依赖红线

- `src/provider/` **只允许**依赖 `src/provider/` 与 `src/types/`，严禁 import 任何具体上游 `src/providers/*` 或 `src/core/*` 中的装配逻辑。
- `src/providers/*` **只允许**向下依赖 `src/provider/`、`src/core/` 与 `src/types/`，严禁 import `src/index.ts`、`src/core/webui.ts`、`src/core/session.ts` 或 `src/client/*`。
- **全仓运行期对 `@deepseek-ai/*` 的 import 必须为 0，且不得写入 `package.json` `dependencies`**。所有宿主服务契约以纯 `import type` 引用 `src/types/dsh-host.ts`（`verbatimModuleSyntax` 保证编译后完全擦除）。
- `src/core/webui.ts` 残留的内置库私有引用基线只减不增（优先评估在 Phase 3/4 顺手收口清零）。

### 规则 3：四处全局唯一挂载点与安全红线不变

- 会话级工具门控仍只在 `src/core/connectors.ts` 的 `connectorNamesFor()` + `applyNow()` + per-agent `applyQueue` 落地。
- 出网校验仍只在 `src/core/auth.ts` 的 `assertAllowedUrl()` 执行，`urlConfig` 逐 provider 冻结；唯一运维例外仍是 `src/core/update.ts` 的 `assertAssetUrl`。
- 连接器凭据写入仍只在 `src/core/connector-credentials.ts` 落地（`credentials.modifyRecord` + `${credential:REF}` 模板，不硬 inject `credentials`）。
- 连接器热挂载仍只在 `src/core/connector-provision.ts` + `src/core/patch-writer.ts` 双写（先落盘再挂载，断开相反，SHA-256 并发校验，`bz-`/`bz_` 命名空间，不硬 inject `loader`）。
- Windows 工程红线保留：全仓 LF 行尾、目录替换走 `renameWithRetry`、DPAPI 仅走 `src/core/dpapi.ts` 且保持 16 项环境白名单、静态敏感数据走 `secret-seal.ts`、响应与日志 PII/明文零暴露。

### 规则 4：前端单产物、对外契约与无障碍红线

- 不改三个 slot 名（`conversation.input.left`、`settings.section`、`settings.section.icon`）、order（25 / 26）、entry id（`bazaar-account`、`bazaar-expert-picker`）及 `bz-` CSS 前缀。
- `dist/client.js` 必须输出标准 `window.__ModuleLoader__.load({ id: 'dsh-bazaar', factory: function (require) { ... return module.exports } })` 包装格式，`react` 与 `react-dom` 必须外部化（external），绝不打包进产物。
- 所有 React 组件的 `React.use*` 必须位于全部条件 `return` 之前（继续由 `hook-order` 测试守卫）。
- 视觉与状态语义严格服从 `DESIGN.md`（仅用 `--dsw-*` 宿主令牌、无投影、文字 + `aria-*` 同源表达、`a11y-semantics` 守卫全绿）。
- 不允许在本次纯语言与仓库架构重构中**夹带未请求的新功能或改动业务语义**（行为等价迁移，除为设置页扩展预留干净模块边界外，绝不改变接口协议与交互逻辑）。

### 规则 5：测试、质量门与债务清零红线

- 现有 **123 个测试文件 / 1105+ 条用例** 全部迁移并保持通过，禁止通过删用例、降断言或跳过测试换取绿灯（`MIN_TESTS` 只升不降）。
- 所有静态守卫测试必须保留**反向控制**（先证违规会被抓到，再证当前源码零违规）。
- **彻底清零两类历史技术债**：
  - 清空 `eslint-suppressions.json` 中存量抑制条目（重构完每个 TS 文件必须零 ESLint 违规，不把旧债带入新仓库）；
  - 清理 `.prettierignore` 中对旧 JS 源码与 `lib/client/` 的历史豁免，所有 `src/`、`test/`、`scripts/` 全部落入 Prettier 强制面。
- `test/legacy-name-scan.test.ts` 旧名禁令持续覆盖 `src/`、`scripts/`、`test/`、`examples/` 与根目录文档。

### 规则 6：分支开发与高风险操作红线

- 重构全过程在独立分支执行（例如 `refactor/ts-standard-repo`），**未通过本地全量验收前严禁合并到 `main`、严禁推送 tag 或触发发版**。
- **删除远端全部 GitHub Releases 和 Git Tags 属于不可逆高风险操作**：
  1. 执行前必须先产出仓库外全量 `git bundle` 备份；
  2. 必须按「**先删 GitHub Releases → 再删远端 Tags → 最后删本地 Tags**」顺序执行，防止产生孤立的 `untagged-*` Release；
  3. 真正执行远端清理与 `v0.0.1` 发布前，必须再次向你展示将删除的数量与命令清单并获得明确同意。

### 规则 7：版本号重置后的兼容性声明

- 由于版本号从 `v1.2.114` 重置为 `v0.0.1`，已安装旧版 `1.2.x` 的 DSH 实例内置更新器执行 `compareVersions('1.2.114', '0.0.1')` 时会判定本地版本更高而不会弹窗提示更新。
- 必须在 `v0.0.1` Release Note 和 `README.md` 顶部醒目告知用户：旧版升级至新 TS 架构 `v0.0.1` 需手动重新安装一次 `.tgz`，之后 `v0.0.2+` 自动恢复正常自更新。

---

## 4. 分阶段实施步骤与完整任务清单

> 执行策略：**自底向上、每阶段独立编译与测试通过后再进下一阶段**，确保任何时刻都可定位问题与安全回滚。

### Phase 0：分支准备、全量备份与基线冻结

- [ ] **P0.1** 确认当前工作区干净（`git status` 无未提交改动）并记录当前 `main` 基线提交 SHA 与 `v1.2.114` 测试快照（`npm run check`）。
- [ ] **P0.2** 在仓库外生成全量历史备份包：`git bundle create ../dsh-bazaar-backup-v1.2.114.bundle --all` 并校验 `git bundle verify`。
- [ ] **P0.3** 从 `main` 切出独立重构分支：`git checkout -b refactor/ts-standard-repo`。
- [ ] **P0.4** 确认远端与本地历史分支（如 `change/migrate-to-dsh-bazaar`）及 `docs/feature-audit*` 文件的去留口径。

### Phase 1：TypeScript 工程底座与构建管线搭建

- [ ] **P1.1** 安装 `devDependencies`：`typescript`、`@types/node`、`@types/react`、`esbuild`、`typescript-eslint`（核实 `dependencies` 仍仅含 `fflate` / `tar` / `yaml`）。
- [ ] **P1.2** 创建标准 TS 配置矩阵：`tsconfig.json`、`tsconfig.build.json`、`tsconfig.client.json`、`tsconfig.test.json`。
- [ ] **P1.3** 编写 `src/types/dsh-host.ts` 与 `src/types/common.ts`，以最小结构化接口定义宿主 `ctx`、`webServer`、`credentials`、`loader`、`tools`、`commands`、`agents`、`systemPrompt`、`skills`、`slots` 类型。
- [ ] **P1.4** 重写 `scripts/build-client.mjs`：基于 `esbuild` 编译 `src/client/index.ts`（external `react`/`react-dom`，CSS 内联），包裹为 `window.__ModuleLoader__.load({ id: 'dsh-bazaar', factory: function (require) { ... return module.exports } })` 输出 `dist/client.js`，保留 `--check` 一致性模式。
- [ ] **P1.5** 升级 `eslint.config.mjs`（接入 `typescript-eslint`，覆盖 `src/`、`scripts/`、`test/`），更新 `.gitignore`（忽略 `dist/` 与 `*.tsbuildinfo`）与 `.prettierignore`（移除旧存量豁免）。
- [ ] **P1.6** 更新 `package.json` 的 `main`、`types`、`exports`、`files` 与构建脚本（`build`、`build:server`、`build:client`、`typecheck`、`clean`、`prepack`）。

### Phase 2：注册与契约层迁移（`lib/provider/` → `src/provider/`，11 文件）

- [ ] **P2.1** 迁移 `errors.ts`（`CODES`、`ErrorCode`、`FailEnvelope`、`OkEnvelope`、`isAuthRequiredCode`、`unknownProviderFailure`）。
- [ ] **P2.2** 迁移 `contract.ts`（`API_VERSION`、`ProviderContract`、`ProviderDeclaration`、`ProviderCapabilities`、`ProviderImpl`、`CONNECTOR_ACTIONS`、`ACCOUNT_ACTIONS`、`CONNECTOR_STATUS_FILTERS`、`validateContract`）。
- [ ] **P2.3** 迁移 `paths.ts`、`preferences.ts`、`registry.ts`、`active-set.ts`。
- [ ] **P2.4** 迁移 `dispatch.ts`、`domains.ts`、`status.ts`、`routes.ts`、`index.ts`。
- [ ] **P2.5** 跑通 `tsc -p tsconfig.build.json` 对注册层零报错，并执行注册层全部 11 组对应测试验收。

### Phase 3：共享基建与编排层迁移（`lib/*.js` → `src/core/` + `src/index.ts`，32 文件）

按依赖从底到顶分四批迁移：

- [ ] **P3.1 底层纯工具与安全加密**：迁移 `util.ts`、`dpapi.ts`、`secret-seal.ts`、`auth.ts`、`tool-def.ts`、`net-proxy.ts`、`account-view.ts`、`mnemon.ts`、`mcp-patch.ts`、`patch-writer.ts`。
- [ ] **P3.2 会话与技能核心**：迁移 `bundle.ts`、`skill-install.ts`、`skill-providers.ts`、`session-plugin.ts`、`session.ts`（确保 `SCHEMA_VERSION = 3` 与单写者队列语义原样保持）。
- [ ] **P3.3 连接器与 OAuth 全链路**：迁移 `oauth-flow.ts`、`oauth-session.ts`、`connector.ts`、`connector-flow.ts`、`connector-credentials.ts`、`connector-provision.ts`、`connectors-shared.ts`、`connectors.ts`、`wb-vault.ts`、`wb-login.ts`、`wb-accounts.ts`。
- [ ] **P3.4 HTTP、动作层与插件入口**：迁移 `http.ts`、`webui-shared.ts`、`webui.ts`、`actions.ts`、`update.ts` 及顶层入口 `src/index.ts`（确保 `ctx.provide('bazaar', ...)` 与可选注入 `credentials`/`loader`/`webServer` 类型及行为完全一致）。
- [ ] **P3.5 后端单测全量对齐验证**：`npm run build:server` 零报错，所有非前端测试通过。

### Phase 4：内置 Provider 实现层迁移（`lib/providers/` → `src/providers/`，19 文件）

- [ ] **P4.1 WorkBuddy Provider**（8 文件）：迁移 `retry.ts`、`market.ts`、`portal.ts`、`connector-catalog.ts`、`connector-plugins.ts`、`connector-store-shared.ts`、`connector-store.ts`、`index.ts`；验证 `createWorkbuddyProvider()` 严格满足 `ProviderContract` 编译期校验。
- [ ] **P4.2 豆包 Provider**（11 文件）：迁移 `hosts.ts`、`paths.ts`、`cookies.ts`、`auth.ts`、`http.ts`、`login.ts`、`experts.ts`、`skills.ts`、`connectors-shared.ts`、`connectors.ts`、`index.ts`；验证 `createDoubaoProvider()` 严格满足 `ProviderContract` 编译期校验。
- [ ] **P4.3 外部示例与分层验证**：迁移/对齐 `examples/minimal-provider/`，跑通 WorkBuddy + 豆包全部上游测试。

### Phase 5：前端真模块化 TypeScript 重构（`lib/client/` → `src/client/`，14 切片 → 分域 TS 模块）

> 借此次 TS 重构一并把原 9,940 行单闭包文本切片拆为标准 ESM TS 模块（每文件目标 150–400 行，彻底告别共享 `var` 闭包与 3 处免检登记）。

- [ ] **P5.1 样式与核心基础**：将 `10-styles.js` 拆为 `src/client/styles/{base,settings,session-panel,popover}.css`；将 `00-header-and-constants.js` + `20-utils.js` 拆分为 `src/client/core/*` 与 `src/client/domain/{provider-selection,connector-plan,recent}.ts`。
- [ ] **P5.2 动作与认证 Kits**：迁移 `25-connector-auth.js`、`26-skill-actions.js`、`27-inline-auth.js`、`28-expert-actions.js` 到 `src/client/kits/*.ts`，补齐入参/回执强类型。
- [ ] **P5.3 域数据与 React Hooks**：拆分原 2,124 行的 `60-market-data.js` 为 `src/client/domain/market-fetch.ts`、`src/client/components/market-row.ts` 与 `src/client/hooks/{screen-core,market-actions,composer-market,session-domain,settings-panes,settings-login,popover-anchor}.ts`。
- [ ] **P5.4 基础原语、弹窗与三屏组件**：拆分原 `30`、`40`、`50`、`70`、`80` 分片至 `src/client/components/`、`src/client/settings/`、`src/client/session/`、`src/client/composer/`，并以 `src/client/index.ts` 汇聚 `apply`、`inject` 与 `__internals`。
- [ ] **P5.5 产物与两屏回归验证**：执行 `tsc -p tsconfig.client.json --noEmit` + `npm run build:client` 产出 `dist/client.js`，删除旧 `lib/` 目录，跑通 `test/two-screen-e2e`、`test/hook-order`、`test/a11y-semantics`、`node scripts/e2e.mjs --plan ui`。

### Phase 6：测试套件、工程脚本与质量门全面升级

- [ ] **P6.1 测试辅助与套件迁移**：将 13 个测试辅助模块与 123 个 `.test.mjs` 迁移为 `.ts`（所有 `../lib/*.js` 引用升级为指向 `../dist/*.js` 编译产物或明确划分源码静态扫描路径 `src/`），`ui-harness.ts` 改为加载 `dist/client.js`。
- [ ] **P6.2 元守卫测试全面升级（保留反向控制）**：
  - `layering.test.ts`：扫描 `src/provider/`、`src/providers/`、`src/client/` 依赖方向；
  - `tool-def.test.ts`：扫描 `src/`、`dist/` 与 `package.json` 确认零 `@deepseek-ai/*` 运行依赖；
  - `client-build.test.ts`：校验 `dist/client.js` 单产物封装、external 依赖与源码一致性；
  - `dead-exports.test.ts`、`hook-order.test.ts`、`a11y-semantics.test.ts`、`rename-retry.test.ts`、`legacy-name-scan.test.ts`、`baseline.test.ts` 全部适配 `src/` + `dist/`。
- [ ] **P6.3 质量门与发布脚本升级**：
  - 升级 `scripts/quality-gate.mjs`：`eol=lf` → `typecheck`（三份 tsconfig）→ `build` → `node --test` → `eslint`（零抑制存量）→ `prettier --check .`；
  - 升级 `scripts/check-syntax.mjs`（校验 `dist/` 与 `scripts/`）、`scripts/find-dups.mjs`（默认扫描 `src/`，排除 `dist/`）；
  - 升级 `scripts/release.mjs`：发布前自动执行 `npm run check`（含 `typecheck` 与 `build`），新增 `--version <x.y.z>` 参数支持精确首版 `v0.0.1` 发布（解决 `bumpVersion` 只能从旧版递增的限制）。
- [ ] **P6.4 清理旧技术债**：清零 `eslint-suppressions.json`（确认空抑制清单全绿，或移除抑制机制改为全量零违规），确认 `.prettierignore` 仅保留构建目录与本地开发文档。

### Phase 7：本地全链路与真机隔离验收（发布前必过闸）

- [ ] **P7.1 静态与自动化门禁全绿**：
  - `npm run clean && npm run typecheck && npm run build` 0 错；
  - `npm run check` 全项 PASS；
  - `node scripts/e2e.mjs --plan ui` 全量 PASS；
  - `node scripts/find-dups.mjs src` 无非预期重复分叉。
- [ ] **P7.2 打包产物审计**：运行 `npm pack --dry-run` 核对 tgz 清单：必须包含 `dist/index.js`、`dist/index.d.ts`、`dist/client.js`、`dist/provider/*`、`dist/providers/{workbuddy,doubao}/*`、`cordis.patch.yml`、`README.md`，严禁混入 `src/` 测试夹具、本地临时文件或私密凭证。
- [ ] **P7.3 隔离 DSH_HOME 真机启动验证**：
  - 真实环境安装打出的 `dsh-bazaar-0.0.1.tgz`；
  - 启动 DSH 实例检查 stderr 零异常；
  - 验证 `GET /dsh-bazaar/providers` 返回 `200` 且列出 `workbuddy` + `doubao`，对照探针 `/zzz-control` 返回 `404`；
  - 验证设置页、会话胶囊、完整工作台三页签及 `bazaar_helper` 工具在本机中可用；
  - 验收完成后幂等清理进程与临时目录。
- [ ] **P7.4 文档全面同步**：更新 `README.md`（标注 TS 架构 `v0.0.1` 与旧版手动重装说明）、`docs/architecture.md`、`docs/provider-integration.md`（补充 TS 外部 Provider 类型导入指南）、`AGENTS.md` 与 `rule.md`。

### Phase 8：清零历史版本与 Tag，合并 `main` 并发布 `v0.0.1`

> ⚠️ **高风险不可逆阶段**：以下远端删除步骤仅在 Phase 7 全部实测通过、且经你再次确认后执行。

- [ ] **P8.1 仓库内历史版本文档与版本号重置**（仍在重构分支）：
  - 删除 `docs/releases/v1.*.md`（123 份旧版日志）与本地 `release/v1.*`（122 个旧包目录）；
  - 重置 `CHANGELOG.md` 顶部记录为 `0.0.1` 新架构起点；
  - 设定 `package.json` `version` 为 `0.0.1`（或 `0.0.0` 配合 `release.mjs` 首推 `0.0.1`）。
- [ ] **P8.2 合并重构分支到 `main`**：
  - 切换 `main` 并合并 `refactor/ts-standard-repo`（按确认的合并策略：普通合并或 squash 合并）；
  - 推送 `main` 到 `origin` 并核对 `git ls-remote origin HEAD`。
- [ ] **P8.3 清零远端 GitHub Releases（必须在删 Tag 之前！）**：
  - 运行只读预演脚本列举 `GET /repos/awswt/dsh-bazaar/releases?per_page=100` 确认总数；
  - 逐条调用 `DELETE /repos/awswt/dsh-bazaar/releases/{id}` 清空全部旧 Release，并复查列表为空（`[]`）。
- [ ] **P8.4 清零远端与本地全部旧 Tag**：
  - 分批删除远端全部 121 个旧 tag：`git push origin --delete <batch>`；
  - 删除本地全部旧 tag：`git tag -d ...`；
  - 校验 `git tag -l` 与 `git ls-remote --tags origin` 均为空。
- [ ] **P8.5 发布新架构首个正式版 `v0.0.1`**：
  - 执行 `npm run release -- --version 0.0.1 -m "feat: TypeScript 标准仓库重构发布 v0.0.1" -w "..."`；
  - 验证远端仅存在唯一 tag `v0.0.1`、唯一 GitHub Release `v0.0.1`，且 `GET /repos/awswt/dsh-bazaar/releases/latest` 的 `tag_name === 'v0.0.1'` 并附带 `dsh-bazaar-0.0.1.tgz`。

---

## 5. 风险矩阵与回滚预案

| 风险点                                                                  | 触发后果                                                                                                  | 预防与缓解措施                                                                                                                                               |
| ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| DSH 宿主加载 `dist/client.js` 失败                                      | 前端两屏报错「读取失败」或按钮消失                                                                        | `esbuild` 输出后严格保留 `window.__ModuleLoader__.load` 包装壳与 `react`/`react-dom` external；在 `test/client-build.test.ts` 与隔离宿主探针双重验证         |
| 测试套件静态锚点大面积断裂（当前 29 个用例硬编码 `lib/client/XX-*.js`） | 迁移前端时静态守卫批量报红                                                                                | Phase 5 与 Phase 6 同步将锚点迁至 `src/client/<domain>/*.ts` 并抽统一源码寻址辅助函数，绝不删减反向控制                                                      |
| `node --test` 运行 `.ts` 的运行时差异                                   | Node 版本或 `tsconfig` 特性不兼容（如 `enum` / parameter properties 不能被 Node type-stripping 直接执行） | 规则强制使用标准 `erasableSyntaxOnly` 风格（`as const` 对象替代 TS `enum`，禁用 parameter properties），且测试默认针对编译后的 `dist/` 或支持 `tsc` 完整校验 |
| 先删 Git Tag 再删 GitHub Release                                        | GitHub 残留上百条 `untagged-*` Draft Releases，列表脏乱                                                   | 严格执行「先调 API 删光 Release → 复查为 0 → 再删远端 Tag → 再删本地 Tag」顺序                                                                               |
| 老用户从 `1.2.x` 无法通过自更新升至 `0.0.1`                             | 桌面端更新卡片显示「已是最新版本」                                                                        | 在 `README.md` 与 `v0.0.1` Release Note 显式注明需手动重装一次 `dsh-bazaar-0.0.1.tgz`                                                                        |
| 删错历史数据需要追溯旧代码                                              | 无法查回旧版实现或排查回归                                                                                | Phase 0.2 在仓库外创建并校验 `dsh-bazaar-backup-v1.2.114.bundle` 完整快照，随时可 `git clone` 恢复任何历史提交或 tag                                         |
| `git+https://` 直装缺 `dist/`                                           | 若用户不用 tgz 而直接 git 链接安装且宿主跳过 `prepare`，会找不到 `dist/index.js`                          | 在开工前确认安装形态与 `dist/` 入库策略（见第 6 节决策项 2）                                                                                                 |

---

## 6. 开工前需要你确认的 5 个关键决策

请批复以下 5 项决策，确认后我即从 Phase 0 开始执行：

1. **分支命名与合并方式**：建议重构分支命名为 `refactor/ts-standard-repo`，验收完成后以**保留阶段提交的普通合并**（或 squash 为清晰里程碑）合入 `main`，不重写 `main` 既有历史提交。是否同意？（若你希望 `main` 连提交历史也做成全新 orphan 根提交，请明确说明，因那会涉及 `push --force`。）
2. **`dist/` 目录策略**：标准 TS 仓库通常 `.gitignore` 忽略 `dist/`，通过 `npm run release` 打入 `.tgz` 上传 GitHub Release，并配置 `prepare` 脚本兼容 git 安装。是否采用「`dist/` 不入 git、以 GitHub Release `.tgz` 为标准分发」？
3. **测试文件语言形态**：136 个测试文件（3.5 万行）建议同步转为 `.ts`（受 `tsconfig.test.json` 严格检查，统一标准 TS 仓库，且执行前编译 `dist/` 测真实产物），还是先保持测试为 `.mjs` 仅先迁 `src/`？
4. **顺带处理的两项遗留清理**：
   - `lib/webui.js` 仅剩 6 处历史 WorkBuddy 私有引用（`portal:3 / market:2 / bundles:1`），本次重构是保持纯行为等价迁移，还是顺带彻底清零？
   - 仓库内已有的 `change/migrate-to-dsh-bazaar` 旧分支与 `docs/feature-audit*` 审计文件，是否保留还是随本次清理？
5. **实施节奏**：由于全仓规模约 7.3 万行，建议按 **Phase 0 → Phase 8 分阶段推进**，每完成一个大阶段提交阶段检查点并向你汇报验证结果，待 Phase 7 全部本地与隔离真机验收通过后，再由你做最终授权执行 Phase 8 的远端 Release/Tag 清零与 `v0.0.1` 发布。是否按此节奏启动？
