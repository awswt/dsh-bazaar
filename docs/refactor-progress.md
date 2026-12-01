# 重构进度与待办

> 本文是**跨会话的工作交接**：接手的人（或下一个会话的 agent）读完这一份就能继续，不必翻提交历史。
> 起于 2026-11-28，最后一次更新见文末「更新记录」。
> 面向的是「按 code review → 架构分析 → 重构优化」这条线做下来的四十一轮整改，目标是**同一件事只判定一处**。

---

## 1. 现在的状态（基线）

| 项           | 值                                       | 位置                                     |
| ------------ | ---------------------------------------- | ---------------------------------------- |
| 版本         | `1.2.75`                                 | `package.json`                           |
| 用例         | **1048 条 / 114 个 `.test.mjs`**         | `npm test` 报 1049（有一处在循环里展开） |
| 静态声明底线 | `MIN_TESTS = 1048`                       | `scripts/quality-gate.mjs:58`            |
| 质量门       | 7/7 全绿                                 | `npm run check`                          |
| 客户端产物   | `lib/client.js` 411363 bytes / 14 个分片 | `node scripts/build-client.mjs --check`  |
| 两屏离线回放 | 21 passed                                | `node scripts/e2e.mjs --plan ui`         |
| 最近发布     | `v1.2.75`                                | `docs/releases/v1.2.75.md`               |

**每条提交对应一个 GitHub Release**，这是既定要求，不要只打 tag。

---

## 2. 判定标准：什么算「该重构的问题」

四十二轮下来，真正值得动的问题只有一类：

> **同一件事被写了两遍以上，而且两份已经（或即将）分叉，分叉的后果是静默的。**

反例（查过、明确判定**不做**，别再重复调研）：

- 纯 JSX 形状重复（`h('button', { className: 'bz-btn bz-btn--sm' })` 21 处、`bz-btn bz-btn--primary bz-btn--sm` 17 处）——抽象收益低于维护成本。
- 一行工具函数重复（`nowMs`、`nowIso`）——抽出来只是多一层跳转。
- 语义不同的同名函数（`safeJoin` 两份返回类型不同、`text` 一份带 `trim` 一份不带、`describeConnector` 两处取不同字段集）——合并会把差异藏进参数。
- **已判定保留的 7 处 `catch {}`**：`lib/client/20-utils.js` 4 处（`window.open`、`clearInterval`、`JSON.parse`、`setItem`）、`lib/client/25-connector-auth.js:257 cancelConnectorAuth`、`lib/client/27-inline-auth.js:179 cancelInlineAuth`、`lib/client/60-market-data.js:322` 停用表读取。各有正当降级理由。
- **18 处 `{ ok: false, error: … }` 旧信封**：`lib/webui.js` 13 处是 1.x 兼容面（`test/webui.test.mjs:508` 深相等锁着）、`lib/http.js` 4 处是另一条路由树自己的策略（该文件头明确写了「两条树各自保留错误映射策略」）、`lib/client/20-utils.js` 1 处。
- 后端跨文件重复块（N=6 行窗口、排除 `lib/client*`、跳过空行与注释、过滤 <120 字符的块）只数出 3–4 块，且**全部是同一段** `.filter(v => typeof v === 'string').join(' ').toLowerCase()` 查询归一（`lib/provider/domains.js` 与 `lib/providers/workbuddy/connector-store.js` 各一份），不同窗口数出几个只是切分位置不同。

---

## 3. 已完成（四十二轮，按时间倒序）

每一轮都是「找出分叉的两份 → 收成一处 → 写用例证明分叉不会回来 → 抬基线 → 发版」。

| 版本 | 收成了什么 | 分叉的后果 |
| v1.2.85 | vnode 遍历辅助七件（`flatten` / `textOfTree` / `findAllByName` / `findAllByType` / `findAllByAttr` / `tagsOf` / `stateTitles`）收进 `test/kit-fixtures.mjs` 一处——第二十二刀切 `createPickerRenderers` 时 picker 侧照 panel 侧抄了一份遍历辅助，find-dups 立刻报两块新逐字重复（27L + 12L）；两文件删本地定义改 import，用例零变化 | 辅助函数抄一份是这一类分叉的标准诞生方式：下一个写渲染测试的人再抄第三份，改断言口径时只有两份被想起 |
| v1.2.86 | test 面可选链合规收尾（第二十四刀）：盘点 test/ 全目录的老式守卫（`if (!x)` 判空调用、`(x || {}).field`、`match() || []`、计数器 `|| 0`、`stderr || ''`、`error && error.message`），真候选只有 6 处——temp.mjs 的错误信息拼串改 `error?.message ?? String(error)`、dead-exports 两处 `(match(...) || [])` 改 `?? []`（match 返回 null 或数组，nullish 语义更准）、quality-gate.test 两处计数器 `|| {}`/`|| 0` 改 `??`、temp-dirs 的 `stderr || ''` 改 `??`。显式合同判定（`typeof fn === 'function'` 判 dispose 契约、`handle !== undefined` 判定时器句柄、`init !== undefined` 判注入形状）是断言对象的一部分，刻意保留；lib 分片不适用 ?.（ui-harness 手写 React 的对象树语义），范围钉死 test/ | `||` 与 `??` 的差异在这批点上是潜伏的：一旦某个兜底值是 `0` / `''`（合法值），`||` 会静默吞掉真值；合规化让 nullish 判定显式化，下一次扩表格不会复制错误范式 |
| v1.2.87 | oauth-flow.js 内部样板归一（第二十五刀）：6 处 AbortController+setTimeout+宽松 JSON 脚手架收进 requestJsonWithTimeout（返回 {response,text,json}，json 宽松解析），5 处 catch 包装收进 wrapOAuthFailure（OAuthError 透传 / AbortError→timeoutMessage / 其余→failureMessage+errorDetailText，errorText 槽位保住动态注册旧文案不附 cause）；probeChallenge 失败返 null、fetchJson 严格 JSON、pollDeviceToken 五分支业务逻辑保留原样。补 H 段 3 条用例（网络失败折错 / AbortError 超时文案 / OAuthError 透传），npm test 1077→1080。消费面仅 connector-store.js，OAuthError 定义面不变。 |
| v1.2.88 | pollOAuthSession 三分支挂载失败收场归一（第二十六刀）：设备码 / 服务端 / 授权码换令牌三处在 `finishOAuthConnect` 失败后的 18 行收场块（message 提炼 + `endSession(failed, markFailed, CONNECTOR_HOT_APPLY)` + 终态 poll 信封）逐字相同（仅缩进差），收进 `failedMountResult(providerId, store, sessionId, session, finished)` 一处，三处改一行调用，+26/-48 纯提取零行为变化；文件 1977→1955 行 | 同一收场判据写三遍：改超时文案或失败码要想起三处，漏一处就是「设备码失败说 A 文案、授权码失败说 B 文案」的分叉温床 |
| v1.2.89 | connectorActionFor/connectFor 动作入口目录前置归一（第二十七刀）：authorize / enable-disable / copy-config / connect 四处「findItem + CONNECTOR_NOT_FOUND 六行信封」逐字同形块收进 equireCatalogItem(providerId, id) 一处（返回 {item} 或 fail 信封，调用方 if (found.ok === false) return found），+28/-28 纯提取；state 分支（getConnectorFor）文案带 provider 前缀、disconnectFor 块形不同（item 缺席也继续走），两处刻意不收并留档 | 同一前置写四遍：改 NOT_FOUND 文案或信封字段要想起四处；收编判据必须「逐字同形」——文案差一个 provider 前缀就是行为面差异 |

| v1.2.84  | MarketPopover 三块纯渲染切进 80-picker-and-composer.js 的 createPickerRenderers(deps)（renderBody 七态收场 / renderSourcePills 来源开关组 / renderCurrentExpertBar 当前专家条），组件体只剩数据整形与外壳；90 分片导出工厂； est/picker-renderers.test.mjs 新增 7 条（读不到集合必须排在全部禁用之前、auth-required 退内联认证框、空集清除筛选、分页 totalSuffix、来源胶囊 data-on/aria-pressed 同源、当前专家条只挂专家页签 + 反向静态守卫禁 MarketPopover 体内再内联七态文案与属性名，data-popover-retry 例外——alerts 告警条合法共用） | 七态收场散在 557 行单函数里：错序把「读取失败」说成「全部已在设置页禁用」且没有重试入口；改一处状态文案要翻整屏找；胶囊的三块渲染没法单独测试                                             |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| v1.2.81  | 测试夹具三形状归一 → `test/kit-fixtures.mjs` 一处：`withFetchScript`（索引式）/`withFetchQueue`（队列严格）/`stubFetch` 三形状 /`loadActionKit` /`makeKit`，12 个测试文件纯搬家；剩余 14 块按 §2 判「同名真差异，不并」留档                                                                                                                                                                                                                                                                                                              | 夹具改一处忘五处：回放脚本用尽后回退默认 ok 的语义散在 4 份、`stubFetch` 的 handler 合同各文件自定——扫描器只能看 lib 面，test 面的分叉全靠这份表挡                                        |
| v1.2.67  | ComposerEntry 的「市场浏览线」→ `60-market-data.js` 末尾的 `useComposerMarket()`：domains/queryMap/categoryMap/loadingMore 四个 state、三个镜像 ref、searchDebounce、loadDomain / domainPager / domainReloader、kind 打开首载 effect 整线搬走，判据逐字迁移；连接器停用表回写经 `onDisabledIds` 注入（hook 不认识连接器线）                                                                                                                                                                                                              | 十六条 useState 互相纠缠、市场取数判据埋在组件体里只能整屏回放才测得到；「空库早退」「保住 groups 不闪骨架」「停用表无条件回写」三条无法单独测试                                          |
| v1.2.66  | 两屏各自手拼的「候选列表」→ `20-utils.js` 的 `providerNamer(enabled, all)`：`client-name-helpers` 记的「同一技能两屏徽标不一样」在 v1.2.15 只收敛了取名动作，**列表拼法仍是两份**（工作台写了 `.concat(全量)`、胶囊没写）                                                                                                                                                                                                                                                                                                                | 已禁用但装过某技能的库，在工作台显示成「豆包」、在胶囊显示成裸 id `doubao`——`providerNameOf` 查不到就退回 id，分叉只是挪了位置没被消除                                                    |
| v1.2.65  | 「读最新槽 + 判 loginId」的判据 → `27-inline-auth.js` 的 `currentLoginId()`（`pollCurrentInlineAuth` 与 `cancelInlineAuth` 共用），两屏 onPoll 接线各写的那份删掉                                                                                                                                                                                                                                                                                                                                                                        | 点「我已完成授权」时漏判空，就发一个 `loginId: undefined` 的请求——空 loginId 服务端怎么回不在前端契约里，症状是「有时报错有时什么都不发生」，且两屏各查各的                               |
| v1.2.64  | 授权弹层接线 → `lib/client/25-connector-auth.js` 的 `authDialogProps(request, { afterClose })`：`ConnectorAuthDialog` 的七个属性原先在会话面板与胶囊各写一遍（约 40 行 ×2），`onClose` 已分叉（一边 `refreshConnectorDomain()`、一边 `loadDomain('connector')`），`needs-token` 退路那三行文案两屏逐字重复，「读当前授权 + 判空」每份里各散三处                                                                                                                                                                                          | 同一次授权在两个入口关弹层后刷的不是同一份数据；某处漏判空就是 `Cannot read properties of null (reading 'row')`；退路文案改一处忘一处                                                     |
| v1.2.63  | `SessionPanel` 第三刀：剩下五块纯渲染也切进 `createPanelRenderers()`——**三域页签与键盘漫游**（`renderTabs`，含 `PANEL_TABS` 提到模块级）、**Provider 前置三态**（`renderProviderGate`）、**面板失败横幅**（`renderPanelErrorBanner`）、**工作台正文三支**（`renderPanelBody`）、**加载更多**（`renderLoadMore`）。面板体 844 → **645 行**                                                                                                                                                                                                | 切之前页签的左右键走法与 Home/End 两端只在体内写一份、和页签渲染共读同一个 `tabDefs`；「面板读取失败」那一层读了 `panel.phase` 却没有渲染分支，失败时与「真的一个专家都没选」长得一模一样 |
| v1.2.62  | `SessionPanel` 第二刀：**来源开关组**（`renderProviderSwitches`）与**库卡**（`renderProviderCard` / `renderProviderCards`）也切进 `createPanelRenderers()`；`SessionPanel` 从 `:208` 移到 `:371`，面板体 969 → **844 行**                                                                                                                                                                                                                                                                                                                | 切之前「开关点亮态」「六种收场（认证 / 局部故障 / 未声明 / 筛空 / 有行 / 未分区）」全埋在 `items.map` 里，只能整屏回放才测得到                                                            |
| v1.2.61  | 工作台三块无状态渲染 → `lib/client/70-session-panel.js` 的 `createPanelRenderers()`（`renderWorkbenchItem` / `renderInlineAuthFor` / `renderSkillSections` 从 `SessionPanel` 单函数里切出，`SessionPanel` 从 1114 行降到 1177 行含工厂、真正面板体 969 行）                                                                                                                                                                                                                                                                              | 切之前这三个渲染器没有任何测试入口，「连接器行带不带工具数」「市场未认证退不退到认证框」只能靠人工看界面                                                                                  |
| v1.2.60  | 登录回执判据 → `lib/client/27-inline-auth.js` 的 `loginResultOf` / `loginErrorOf` / `readLoginPoll` / `readLoginStart` / `readLoginDirect`（四条判据在 kit 与设置页各写一遍，消费方归零）                                                                                                                                                                                                                                                                                                                                                | 上游 `code:11217 / login ing...` 在一边被判成「登录失败」、在另一边是「等待」；发起回执缺 `loginId` 时一边起空轮询、一边抛错                                                              |
| v1.2.59  | 动作 kit 与分页器的注入点归一 → `lib/client/20-utils.js` 的 `optional()`（八处手写 `typeof` 三元归零，注入点从 7 抬到 15）                                                                                                                                                                                                                                                                                                                                                                                                               | 漏归一 → 调用方拿到 `undefined`，一次调用就 TypeError；`onError` 的 `null` 缺省还留着一条恒真判据                                                                                         |
| v1.2.57  | 连接器/账号动作集 → `lib/provider/contract.js` 的 `CONNECTOR_ACTIONS` / `ACCOUNT_ACTIONS`                                                                                                                                                                                                                                                                                                                                                                                                                                                | `refresh` provider 侧已实现但工具层不认，模型得到 `unknown connectorAction: refresh`                                                                                                      |
| v1.2.56  | 未注册 provider 信封 → `lib/provider/errors.js` 的 `unknownProviderFailure()`                                                                                                                                                                                                                                                                                                                                                                                                                                                            | 同一条故障五个入口五句话，有的带「可用 providers 动作重新列举」有的不带                                                                                                                   |
| v1.2.55  | 上游重试语义 → `lib/providers/workbuddy/retry.js`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | 两个同名 `RetryableError` 跨文件 `instanceof` 恒 false（429 被判不可重试）；`retry-after` 秒当毫秒（重试风暴）                                                                            |
| v1.2.54  | Windows DPAPI 子进程调用 → `lib/dpapi.js`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | 环境变量白名单两份，改一边等于有一份泄露宿主 API Key                                                                                                                                      |
| v1.2.53  | 注入点归一 → `lib/client/20-utils.js` 的 `optional()`（两个 auth kit 共 7 处）                                                                                                                                                                                                                                                                                                                                                                                                                                                           | 漏归一 → 调用方拿到 `undefined`，一次调用就 TypeError                                                                                                                                     |
| v1.2.52  | 连接器按钮组装 → `connectorActionButtons` / `connectorStateTag`                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | 设置页只认 3 个 data、会话面板认 5 个；`aria-pressed` / `busyLabel` 各只有一边有                                                                                                          |
| v1.2.51  | 「加载更多」按域取数（`createDomainPager` 补空库守卫）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | 胶囊漏守卫把分组清空                                                                                                                                                                      |
| v1.2.50  | 连接器状态刷新失败要说话 + 不许把当前页签灌成别的域                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | 授权完关弹层，连接器行不翻状态且一个字不说                                                                                                                                                |
| v1.2.49  | `FAILURE_STATUS` 补齐 12 个缺失码并导出                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | 表 28 项 vs 码 40 项，12 个码一律落到默认 500                                                                                                                                             |
| v1.2.48  | 授权码清单 → `isAuthRequiredCode()`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | 前端与后端各列一遍码表                                                                                                                                                                    |
| ≤v1.2.47 | 依次收口：二次确认框、URL 拼接、错误文案、分页归一、会话闸、面板/Provider 两个 loader、域重取、map 型 state、连接器停用表、域状态字面量、会话闸、远端搜索判定、提示条与搜索防抖、`usePopoverAnchor`、连接器状态判定、市场内联认证、HTTP 前置闸、账号路由脱敏……                                                                                                                                                                                                                                                                           | 详见 `git log --oneline` 与 `docs/releases/`                                                                                                                                              |

**这一批的共同特征**：都是在「消除静默不一致」，不是「缩短行长」。

---

## 4. 待办（按性价比排序，建议按此顺序做）

### ~~4.1 【小 · 零风险】7 处 `typeof opts.X === 'function'` 换成 `optional()`~~ ✅ v1.2.59 已完成

`optional(settings, name, fallbackValue)` 已在 `lib/client/20-utils.js`，v1.2.53 只清了两个 auth kit，动作 kit 里的八处已在本轮归零：

| 文件                              | 改动                                                                                          |
| --------------------------------- | --------------------------------------------------------------------------------------------- |
| `lib/client/26-skill-actions.js`  | `setBusy` `showNotice` `refresh` `setConfirm` 四处 → `optional(opts, '…')`                    |
| `lib/client/28-expert-actions.js` | `setBusy` `showNotice` `refresh` 三处 → `optional(opts, '…')`；`labelOf` **保留**手写（见下） |
| `lib/client/60-market-data.js`    | `onError` → `optional(opts, 'onError')`，并删掉下游 `if (onError !== null)` 这条恒真判据      |

**两处判定保留（不是遗漏，别再改）**：

- `lib/client/28-expert-actions.js:33-37` 的 `labelOf`：默认值是 `function (row) { return textOf(row.name) }`，带真实逻辑，`optional` 只能表达常量缺省。要换得先把「默认取 `row.name`」上提到调用方——收益不抵改动面。
- `lib/client/60-market-data.js` 的 `onError` 归一后**恒为函数**，所以下游 `if (onError !== null)` 已连判据一起去掉。留着它就是死代码。

护栏在 `test/optional-injection.test.mjs` 的两条新用例：先反证扫描器抓得住 5 种旧形状，再断言 `26`/`60` 的 `typeof opts.` 计数为 0、`28` 为 1（且必须是 `labelOf`）、`optional(opts,` 总计数为 8；另一条驱动 `createDomainPager` 证明「没注入」与「注入了」行为等价（都只返回 `false`、都不抛）。

### ~~4.2 【中】登录三段式判据归一~~ ✅ v1.2.60 已完成

原来这四条判据在四个函数里各写一遍、逐字相同：

| 位置                           | 函数              | 现状                |
| ------------------------------ | ----------------- | ------------------- |
| `lib/client/27-inline-auth.js` | `pollInlineAuth`  | 只留 scope 与落状态 |
| `lib/client/27-inline-auth.js` | `startInlineAuth` | 只留 scope 与落状态 |
| `lib/client/50-settings.js`    | `pollLogin`       | 只留 scope 与落状态 |
| `lib/client/50-settings.js`    | `startLogin`      | 只留 scope 与落状态 |

**四条判据搬到了** `lib/client/27-inline-auth.js` 顶部（`createInlineAuthKit` 之前），只判据、不落状态，也不碰定时器：

| 函数                                | 判据                                                                                          | 返回                                            |
| ----------------------------------- | --------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| `loginResultOf(body)`               | 解 `{ ok, result }` 信封；缺 `result` 给 `{}`                                                 | 裸 result 对象                                  |
| `loginErrorOf(failure)`             | `httpError(String(code), messageOf(error), failure)`；**`code` 缺失给 `BAZAAR_LOGIN_FAILED`** | `Error`                                         |
| `readLoginPoll(body)`               | `done !== true` 一律 pending（`11217` 不是失败）；`pendingLoginError` 非空才算失败            | `{state:'pending'}` / `failed` / `ok`           |
| `readLoginStart(body, missingHint)` | 没有 `loginId` 必须抛 `BAZAAR_LOGIN_UNEXPECTED`；`verificationUri` 缺省给 `url: null`         | `{state:'ok', loginId, url, region}` / `failed` |
| `readLoginDirect(body)`             | 同步动作两种形状（`body.result ?? body`）；`message` 过 `textOf`                              | `{state:'ok', message}` / `failed`              |

**五个坑在抽的时候一并补上（都不是纯搬运）**：

1. **`code` 缺失时的兜底**：旧代码 `String(failure.code)` 在没有 `code` 时给的是字面量 `'undefined'`，错误对象上挂一个叫 `undefined` 的码。现在统一落 `BAZAAR_LOGIN_FAILED`。
2. **恒假判据删掉**：四处都有一句 `if (typeof result.error === 'string' && result.error !== '')`——`pendingLoginError(result)` 已经把「有 `error`」完全覆盖，这句永远不成立。留着就是死代码。
3. **设置页的自扫循环删掉**：`for (var scan = 0; scan < list.items.length; scan += 1)` 手找 provider，改成 `providerById(list.items, providerId)`——两份扫描器里只有一处会跟着列表形状演进。
4. **文案保留为注入**：kit 是「认证失败 / 市场认证成功，已自动加载最新数据 / 未能发起认证」，设置页是「登录失败 / 登录成功：已保存该专家库的账号 / 登录没有发起」；缺 `loginId` 那条的文案由调用方传入（kit「认证请求未返回 loginId：」，设置页「登录申请没有返回 loginId：」）。**文案统一是产品判断，不在重构里顺手改。**
5. **`region` 用 `in` 判**：`{state:'ok', loginId, url, region}` 三个字段一次写全，落状态的两边各自决定要不要存 `region`。

**真实差异仍然保留在三处**（这是刻意的，不是遗漏）：

1. **定时器作用域**：kit 用 `scope.start('inline-auth:' + providerId, …)`，设置页用 `loginScope.start(providerId, …)`。
2. **落状态的方式**：kit 写 `patchInlineAuth(providerId, …)`，设置页写 `patchUi(providerId, …)`（三态：`{busy:'login'}` / `{busy:null, login:{…}}` / `{login:null, busy:null}`）。
3. **成功后的刷新**：kit `await refresh()`（重取市场），设置页 `await reloadAccounts()` + `await loadPane()`（重取账号并刷新页签）。

护栏在 `test/login-judgement.test.mjs`（5 条）：三条驱核心函数（poll 的 pending 三态与终态、start 的 loginId 四种形状、direct 的两种信封），一条静态守卫（`LEGACY_SHAPES` 四条旧形状在 `27-inline-auth.js` 里**恰好各一次**、在 `50-settings.js` / `70-session-panel.js` / `80-picker-and-composer.js` 里**各 0 次**；`scan < list.items.length` 必须 0 次且必须含 `providerById(list.items, providerId)`）。

> 断言写法上的一条经验：静态扫描不能拿「整行含 `var result = …`」当形状——抽完之后核心函数里的写法正是 `var result = body.result`，整行匹配必然 0。要匹配短片段（`body.result === undefined` 这类）。

### 4.3 【大】三个超大单体函数

**终态（v1.2.82）**：三个大单体全部拆完。`50-settings.js` 1053→656 行、`70-session-panel.js` 面板体 645 行（工厂另计）、`80-picker-and-composer.js` 1301 行（胶囊弹层接线为主）；三条线全部进了 hook 或工厂（4.3.1 第一~九刀 + 4.3.2 第十~二十刀），对外契约（slot 名 / order / id / CSS 前缀）零变化。后端 4.4 三文件只读切分完成。测试面与库面 `find-dups` 全部清零或判档。

这是**真正的架构债务**，收益是「可测试性」而不是「消除分叉」，所以代价大得多。

| 位置                                                     | 体量                                                                                  | 状况                                                                                                                                                                                    |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lib/client/80-picker-and-composer.js:759 ComposerEntry` | 组件体 11 个 `useState`（第七刀 -4、第八刀 -5）、`useMarketActions` 收走四段 kit 装配 | 市场浏览 / 技能安装 / 连接器授权三条线已全部搬进 hook（v1.2.67 / v1.2.68）；第十九刀（v1.2.79）providers/panel 头部 state 也进 `useScreenCore`，组件体只剩 open/fullTab/kind 三个 UI 态 |
| `lib/client/70-session-panel.js:670 SessionPanel`        | 面板体 **约 440 行**（文件 1107 行，前 669 行是渲染工厂）                             | 纯渲染切完（三刀）、四段 kit 装配进 `useMarketActions`（v1.2.68）、单域取数线进 `useSessionPanelDomain`（v1.2.70）                                                                      |
| `lib/client/50-settings.js:171 SettingsScreen`           | 约 810 行（文件 1053 行，仅 `VersionUpdateBlock` 是独立组件）                         | 面板取数线进 `useSettingsPanes`（v1.2.75，`paneEntries` 随迁 `20-utils.js`）；剩余三条动作线（连接器动作/登录轮询/Provider 开关）待切                                                   |

#### 4.3.1 已完成第一刀：`SessionPanel` 的三块无状态渲染（v1.2.61）

切出来的是**不持有 state、不持有 hook** 的那三块，收成 `createPanelRenderers(deps)`：

| 切出的函数                                         | 原本在 `SessionPanel` 体内的活                                                  |
| -------------------------------------------------- | ------------------------------------------------------------------------------- |
| `renderWorkbenchItem(row, provider, activeIdsNow)` | 一行条目：标题 + 描述 + 右侧 `RowActions`，按页签分流出工具数/传输方式/冲突详情 |
| `renderInlineAuthFor(provider, message)`           | 市场要再认证时摆进分区的内联认证框                                              |
| `renderSkillSections(provider, group, rows, ids)`  | 技能分区四态（正常 / 未认证 / 未声明 / 读取失败）                               |

三件事想清楚才动的手：

- **为什么收 deps 对象而不是位置参数**：三个渲染器互相引用（技能分区要调行渲染，行渲染的失败要退到内联认证），位置参数会让「少传一个」变成运行时的 `undefined is not a function`；deps 在入口显式解构，缺项一眼可见。
- **为什么加了 `displayNameOf` / `conflictOwnerOf` 两个内部小函数**：原来 `providerNameOf(enabledProviders.concat(allProviders), …)` 和 `conflictOwnerNameOf(row, …)` 在行渲染里各写两遍（`ConflictDetails` 一次、`RowActions` 一次），切出去时顺手归一成一处。
- **为什么把 `enabled` 过滤留在外面**：`providers.items.filter(item => item.enabled !== false)` 只判一处，工厂只消费调用方算好的 `enabledProviders`。

护栏在 `test/panel-renderers.test.mjs`（7 条）：条目/分区/认证框三块的渲染断言（每条带反向控制——同一行数据换页签就必须变）、`needs-config` 与 `ready` 的授权分流、`onPoll` 读 `inlineAuthRef.current` 的最新值、以及一条静态守卫（三个渲染器不许再定义回 `SessionPanel` 体内，`var X = renderers.X` 各恰好一次）。

> 两条踩坑记录：
>
> 1. **组件引用不能拿 `__internals` 比对**。写用例时本想 `findAllByType(tree, internals.RowActions)`，但 `RowActions` / `InlineAuthBox` / `ConflictDetails` 都不在 `__internals` 里——为了测试好写就往导出面加三个只被测试读的符号，正好是 `test/dead-exports.test.mjs` 要拦的那类假接口。改成按 `child.type.name` 匹配。
> 2. **前端这份 `isAuthRequiredCode` 认的是带前缀的全码**（`BAZAAR_PORTAL_AUTH_REQUIRED` / `BAZAAR_MARKET_AUTH_REQUIRED` / `BAZAAR_AUTH_MISSING`，在 `lib/client/20-utils.js:199`），服务端那份是另一套。用例里写裸 `PORTAL_AUTH_REQUIRED` 会被判成「非认证类失败」，认证框自然不出现——这个坑值得记，因为它会以「用例写错了」的形式出现在下一次重构里。

#### 4.3.1b 第二刀：来源开关组与库卡（v1.2.62）

同一座工厂又收进三个渲染器，`SessionPanel` 体内那两段内联 `items.map`（约 128 行）缩成两行：

| 切出的函数                                           | 原本在 `SessionPanel` 体内的活                                                                                                |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `renderProviderSwitches(items, activeIdsNow)`        | 来源开关组：一颗 `role="switch"` 胶囊，`data-on` 与 `aria-checked` 同源，点击 `applyActive(toggleInList(activeIdsNow, id))`   |
| `renderProviderCard(provider, domainNow, rows, ids)` | 一张库卡：卡头（`displayName` + id + 已启用/未启用 Tag）+ 六种收场（认证 / 局部故障 / 未声明 / 技能分区 / 筛空 / 未分区两态） |
| `renderProviderCards(items, domainNow, rows, ids)`   | 把上者按 `items` 摊开                                                                                                         |

四个刻意留下的判据（都写在函数注释里）：

- **`toggleInList` 是「切换」不是「只留一个」**：点已启用的那一家会把它**摘掉**（等于关掉），用例的期望值是 `[['applyActive', []]]` 而不是 `['workbuddy']`。第一版断言按「单选」写，被实际行为当场纠正——这条留在这里，因为它最容易被下一个人再写错一遍。
- **`group.status === 'error'` 才有两条出路**：认证类码（`isAuthRequiredCode`，前端认带 `BAZAAR_` 前缀的全码）退内联认证框，其余才说「只有本分区报错」。顺序反了会把网络故障说成「要重新认证」，让人去扫一次根本没必要的码。
- **分区缺失 ≠ 没有条目**：`domain.groups` 里找不到这一家时，启用中给「正在读取…」+ `Skeleton`，未启用给「本会话未启用该来源」+ 「未启用不等于没有内容」。「加载」被说成「空」，用户会以为这家库真的没东西。
- **分组告警必须排在行之前**：`group.warning` 是数据新鲜度的一部分（「部分结果来自缓存」），摆在行下面等于让人看完内容才知道它可能是旧的。

护栏在 `test/panel-renderers.test.mjs`（本轮 7 → **10 条**）：新增开关组的点亮态与切换语义、库卡的六种收场（含「认证类不许说成局部故障」「告警排在行之前」两条反向控制）、库卡按 `providerId` 过滤行且缺分区走加载态；静态守卫从「三个渲染器不许定义回体内」扩到六个，并且反向钉住「面板体不许再取那四个工厂内部互调的渲染器」——上一版留了三个 `var X = renderers.X` 死别名，是靠 `no-unused-vars` 才发现的。

> 两条本轮踩坑记录：
>
> 1. **工厂返回对象漏一个键，用例报的是「不是函数」**：`renderProviderCard` 写了实现却没加进 `return {…}`，`renderProviderCards` 内部调它直接 `undefined is not a function`。这类漏项在消费方（面板体）不会暴露——因为面板只调外层那个。
> 2. **拼字符串改文件会吃掉换行**：`str.replace` 掉旧断言时把 `].join('\n')` 与下一行 `assert` 粘成一行，`node --test` 报 `SyntaxError: Unexpected identifier 'assert'`。改测试文件用 `edit` 工具带上下文替换，别用一次性脚本按字符串拼。

#### 4.3.1c 第三刀：五块收尾渲染（v1.2.63）

第三刀把 `SessionPanel` 剩下**所有**不持 state 的渲染都搬进工厂，面板体从 844 行降到 **645 行**（`SessionPanel` 现在从 `:671` 起，前 670 行全是渲染工厂）：

| 切出的函数                                  | 原本在 `SessionPanel` 体内的活                                                                                             |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `renderTabs(tabNow)`                        | 三域页签：`role="tablist"` + roving `tabIndex` + `ArrowLeft/Right` 循环 + `Home/End` 到两端；`PANEL_TABS` 同时被提到模块级 |
| `renderProviderGate(providers, enabled, n)` | Provider 前置三态：还在读 / 读取失败要重试 / 一家都没启用时给指路按钮（回调缺失退化成一句话，而不是把按钮删掉）            |
| `renderPanelErrorBanner(panelNow)`          | 面板读取失败横幅：只在 `phase === 'error'` 出现，空 message 有兜底文案，重试按钮带 `data-panel-retry`                      |
| `renderPanelBody(body)`                     | 工作台正文三支：没选来源（给「启用 X」一键按钮）/ 域读取失败（标题按页签 + 重试）/ 正常（摆卡 + 加载更多）                 |
| `renderLoadMore(body)`                      | 分页胶囊：`hasMore` 才出现，`已加载 N / 总数` 两个数都印，加载中禁用并换文案                                               |

四条刻意留下的判据：

- **`loadedCount` 用未过滤的已加载数，不是 `rows.length`**：`rows` 是筛过的可见行，搜索一下只剩 3 条不代表「只加载了 3 条」，用它会让人以为翻页丢数据。
- **`total` 未知（0）时不印「/ 0」**：`已加载 20 / 0 项` 比只印 `已加载 20 项` 更难懂。
- **页签顺序只有一份**：`PANEL_TABS` 提到模块级，因为键盘漫游的「下一个」和渲染的顺序必须是同一个数组；放在体内就是两份（历史上真的是两份）。
- **`canGotoSettings` 是布尔入参，不是「渲染里调一次跳转看返回」**：第一版写成 `actions.gotoSettings() === true` 决定按钮文案，等于在渲染期执行副作用——回调真去切路由时会把这次渲染打断。

护栏在 `test/panel-renderers.test.mjs`（10 → **15 条**）：新增页签键盘漫游（循环、Home/End、未知键不吞）、Provider 三态的三种动作分流（含 `canGotoSettings` 反向控制）、失败横幅的空 message 兜底、正文三支、加载更多（`/ 0` 不许出现、加载中禁用）。静态守卫扩到**十一个**渲染器，并新增「`PANEL_TABS` 只声明一次、页签字面量不许在体内再抄一份」。

> 两条本轮踩坑记录：
>
> 1. **产物也要过 prettier，分片却免检**：`lib/client/` 在 `.prettierignore` 里（分片是同一 factory 的连续字节，单独格式化会改坏），但合成后的 `lib/client.js` 在强制面内。把长字符串拼成四行时产物就被判成不合法，`npm run check` 卡在最后一步。分片里写成一行的形状与 prettier 的输出一致，才不会每次构建都红。
> 2. **静态守卫的扫描口径要跟着搬家一起改**：调用点从面板体搬进工厂后，`test/panel-load-more.test.mjs:57` 报「一个 loadMore 调用点都没找到」。判据没变（必须把页签传进去、不许零参），只是接收者从裸 `loadMore(tab)` 变成 `actions.loadMore(body.tabNow)`——扫描改成按**参数内容**匹配，而不是按调用者名字。

#### 4.3.1d 第四刀：授权弹层接线（v1.2.64）

这一刀不在 `createPanelRenderers()` 里，而在 `25-connector-auth.js`——因为 `SessionPanel` 的纯渲染已经切干净，剩下的分叉在**另一条线**上。

`ConnectorAuthDialog` 那七个属性原本两屏各写一遍（各约 33 行），而且**已经分叉**：

| 属性                         | 会话面板                                 | 胶囊                      | 收成一处之后                              |
| ---------------------------- | ---------------------------------------- | ------------------------- | ----------------------------------------- |
| `onClose`                    | `refreshConnectorDomain()`               | `loadDomain('connector')` | 注入项 `afterClose`，缺省退回 `refresh()` |
| `onPoll`                     | 读 `connectorAuthRef.current` + 判空     | 同一份                    | 走 `getCurrent`（本来就是这个注入点）     |
| `onRetry`                    | 同上再 `authorizeConnector(current.row)` | 同一份                    | 一处                                      |
| `onFallbackToken`            | 同上再写三行 `needs-token` 文案          | **逐字相同**的三行        | 一处（文案全仓只有一份）                  |
| `onCancel` / `onSubmitToken` | 各写一遍                                 | 各写一遍                  | 一处                                      |

判据本身（哪些算「当前没有授权」）只写一份，两屏差异只剩 `afterClose` 一个注入项。随带删掉两屏各三个变成死引用的 kit 别名（`pollConnectorAuth` / `cancelConnectorAuth` / `submitConnectorToken`）——这是 `no-unused-vars` 抓出来的，不是自觉。

护栏在 `test/connector-auth-kit.test.mjs`（14 → **18 条**）：三处判空（先反证 `null.row` 真的会 TypeError）、`onClose` 的**先清态再刷新**顺序（反了会让刷新里新开的下一次授权被随后那次 `setConnectorAuth(null)` 一起清掉，与 `confirm-dialog` 那条「先关框再执行 run」是同一类坑）、`afterClose` 存在时不许再跑一遍默认 `refresh`、令牌原样透传，加一条静态守卫钉住「两屏不许再手拼 `h(ConnectorAuthDialog, {…})`、`needs-token` 三行文案全仓只在 kit 里出现一次」。

> 一条记录：**判据搬进 kit 之后面板体行数会跟着降**（645 → 617 → 618），但这是「换个文件长」不是「总量变小」——搬走的行只是从一片挪进另一片。所以 v1.2.63 那行「面板体 844 → 645 行」保留原值（那是那一刀发布时的状态），当前实测写在体量表里。

#### 4.3.1e 第五刀：两屏各写的「读槽判 loginId」收进 kit（v1.2.65）

这一刀的落点不在 `SessionPanel` 也不在弹层，而是搬渲染时**顺出来**的第三份判据：`renderInlineAuthFor` 的 `onPoll` 与胶囊 `MarketPopover` 接线的 `onPollAuth`，各自手写「先读 `inlineAuthRef.current[pid]`、再判 `textOf(loginId) !== ''`、才调 `pollInlineAuth`」——和 `cancelInlineAuth` 里那条「槽里没有 loginId 就不发请求」本是同一件事，一共三份。

| 位置                           | 收之前                                                    | 收之后                                                                               |
| ------------------------------ | --------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `27-inline-auth.js`            | `cancelInlineAuth` 内联 `getCurrent()[providerId]` + 判空 | 唯一读法 `currentLoginId(providerId)`；新增 `pollCurrentInlineAuth(providerId)` 走它 |
| 会话面板 `renderInlineAuthFor` | `onPoll` 手抄三步                                         | `void actions.pollCurrentInlineAuth(pid)` 一行委派，工厂**不再解构 `inlineAuthRef`** |
| 胶囊 `MarketPopover` 接线      | `onPollAuth` 手抄同样三步                                 | `void pollCurrentInlineAuth(providerId)` 一行委派                                    |

一个**特意保住的语义**，差点在收口时夹带改掉：原代码判空用 `textOf(loginId)`（会 trim），但发给服务端的 `loginId` 是**原值不 trim**。第一版 `currentLoginId` 直接 `return textOf(current.loginId)`，等于顺手把发送值也 trim 了——那是行为改动，不是去重。改回「判据归一、发送值保序」，并专门加一条用例钉住：`loginId: ' login-9 '` 发出去必须还是 `' login-9 '`。

护栏：`test/inline-auth-kit.test.mjs` 5 → **7 条**——`pollCurrentInlineAuth` 的判空（空脚本反证「没 loginId 照发会打出一个 `loginId: undefined` 请求」）、原值不 trim、以及一条静态守卫（`currentLoginId` 只声明一次、`getCurrent()[providerId]` 只出现一次、`poll + cancel` 各调一次、cancel 不许再自己写 `textOf(current.loginId)`）。`test/panel-renderers.test.mjs` 那条 onPoll 用例从「验工厂自己读 ref 判空」改成「验工厂只委派 providerId」，并反向钉住「工厂不再解构 `inlineAuthRef`」。

> 为什么这一刀值得做：它不是"为了让面板变短"，是文档 §2 判据里那类——**同一件事写三遍、后果静默**。判空漏一处，点「我已完成授权」就发一个空 loginId 请求，服务端怎么回不在前端契约里，症状是"有时报错有时什么都不发生"，排查时两屏还各查各的。

#### 4.3.1f 第六刀：两屏各拼的「候选列表」收进 providerNamer（v1.2.66）

它由 §6 那条重复块自查暴露：原先的内联 N=6 滑窗全是样板噪声，换成求 pairwise **极大连续相同块**（≥12 行、去空白 ≥180 字符）后跨文件只剩 4 处——3 处是 kit 装配脚手架（真差异，不并），第 4 处就是这里。该扫描现已固化成 `scripts/find-dups.mjs`（用例 `test/find-dups.test.mjs`），不再是一次性内联脚本。

`client-name-helpers.test.mjs` 开头记着一个已经发生过的分叉：冲突徽标「谁装过」在工作台显示成「豆包」、在胶囊显示成裸 id `doubao`。v1.2.15 的处理是把**取名动作**收成 `providerNameOf(items, id)`——但**候选列表怎么拼**仍是两屏各自手写的：

| 位置                     | 收之前                                                      | 分叉表现                               |
| ------------------------ | ----------------------------------------------------------- | -------------------------------------- |
| 会话面板 `displayNameOf` | `providerNameOf(enabledProviders.concat(allProviders), id)` | 已禁用的库也能查到名字                 |
| 胶囊 `displayNameOf`     | `providerNameOf(props.providers, id)`（只有已启用）         | 已禁用的冲突来源查不到 → **退回裸 id** |

`installedBy`（谁装过这个技能）与报错来源都可能是**当前已禁用**的库：它装过技能，后来被关掉。`providerNameOf` 找不到就退回 id，于是同一个技能在两屏的徽标说法不一样——**v1.2.15 只是把分叉挪了个位置，没消除它**。

收成一座工厂，「先查哪份、退回落哪份」只有一处能决定：

```js
function providerNamer(enabled, all) {
  var candidates = (Array.isArray(enabled) ? enabled : []).concat(Array.isArray(all) ? all : [])
  return function nameOf(providerId) {
    return providerNameOf(candidates, providerId)
  }
}
```

胶囊因此必须拿到退回档：`MarketPopover` 新增 `allProviders: providers.items` 入参（只有一个渲染点，已核对）。`concat` 只做一次——返回的 `nameOf` 在渲染里被多次调用（每行冲突、每个报错分组），不能在热路径上反复拼数组。

护栏在 `test/client-name-helpers.test.mjs`（3 → **6 条**）：已启用优先、**未命中退回全量**（这条正向钉住被禁用库要显示名字）、坏入参不抛、已启用压过全量同 id 的不同名字；反向控制拿 `providerNamer(ENABLED, [])` 复现胶囊旧错法（吐裸 id），并断言两屏对同一来源不许给出不同名字；再加一条静态守卫钉住「两屏不许再出现 `.concat(allProviders)` 手拼、且胶囊必须真的传了 `allProviders: providers.items`」。

> 一条方法记录：**同名的两个函数不等于同一件事，但同名 + 同构 + 只差一个入参，几乎一定是**。这次两侧都叫 `displayNameOf`、都是 `return providerNameOf(<列表>, id)`，只有列表不同——这种形状比"文件很大"更值得先扫。用极大连续相同块（≥12 行）扫全 `lib/`，跨文件只出 4 处，其中 3 处是 kit 装配脚手架（真差异，不并），第 4 处就是这里。**别用 N=6 的滑窗**——`var xPair = React.useState(...)` 这种三行样板会淹没结果，本次先跑了 N=6/N=10 都是噪声，改成 pairwise 极大块才干净。

#### 4.3.1g 第七刀：`ComposerEntry` 的「市场浏览线」收成 `useComposerMarket`（v1.2.67）

4.3.1 那六刀全是「搬渲染」，从这一刀起进入「搬状态」——4.3.2 原先标注的风险等级从这一刀开始兑现，纪律也相应收紧：每次只切**一条交互线**，切完立刻 `build:client` + `e2e --plan ui` + `npm test`。

`ComposerEntry` 十六个 `useState` 按「市场浏览 / 技能安装 / 连接器授权」三条线圈定后，第一条线整线搬走：

| 搬进 hook 的                                                                                                                                 | 留在组件体的                                                                                                                                          |
| -------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `domains` / `queryMap` / `categoryMap` / `loadingMore` 四个 state + `domainsRef`/`queryRef`/`categoryRef` 三镜像 + `searchDebounce`（350ms） | `providers` / `panel` / `kind` / `open` 等其余十二个 state、`disabledConnectors` 的 `disabledPair`、`noticeScope`/`popScope`/`inlineAuthRef` 等作用域 |

hook 放 `lib/client/60-market-data.js` 末尾（`disabledIdsOf` 之后）而不是新建 55 分片：它依赖的 `fetchDomain` / `domainPager` / `domainReloader` / `domainLoading` 全在同文件，分片按两位前缀拼接，55 会把依赖顺序倒置。`90-exports.js` 的 `__internals` 补导出 `useComposerMarket`。

接口与语义（全部逐字搬，判据不许变）：

```js
useComposerMarket({ sessionId, providers, kind, showNotice, onDisabledIds })
// → { domains, setDomains, domainsRef, queryMap, setQueryMap, queryRef,
//      categoryMap, setCategoryMap, categoryRef, loadingMore,
//      loadDomain, loadMoreFor, domainReloader, searchDebounce }
```

- 连接器域成功后的停用表回写（`disabledIdsOf(result)`）经 `onDisabledIds` 注入——**hook 不认识连接器线**，`ComposerEntry` 传 `setDisabledConnectors`。无条件回写，空表也是答案。
- `loadDomain` 的依赖数组刻意保持 `[props.sessionId, providers.activeProviders, providers.phase]`，不含 `onDisabledIds`/`showNotice`（稳定 setter，带上会每帧重建）。`showNoticeOf(props, message)` 兜底：没注入就静默。
- 卸载清理拆开：`searchDebounce.cancel()` 移入 hook 自己的 effect，组件体卸载 effect 只剩 `popScope.stopAll()` + `noticeScope.clear()`。
- 返回值保留 `queryRef`/`categoryRef`（hook 内部 reload 判据自读）——组件体解构时别把没人用的别名带出来（第一版带了，ESLint `no-unused-vars` 抓出，已在收口时删掉）。

施工时踩的一个坑：`disabledPair` 那两行（`useState` + `useMemo`）顺手删了会直接 `setDisabledConnectors is not defined`——它是 hook 唯一需要的注入项，必须留在组件体。

护栏在 `test/composer-market.test.mjs`（新增 **9 条**，模式抄 `popover-anchor` 先例：`loadClientModule` + Probe 组件 + `stubFetch` 桩 `globalThis.fetch`）：kind 关闭不发请求 / 打开发一次 / 已有数据不重发；空库早退写 `ready` 不出网；非 append 重取先 `domainLoading` 保住 groups 不闪骨架；停用表无条件回写且第二次取数用空表**覆盖**旧表；append 失败走提示条带原因、非 append 失败手上无分组才让位错误页；防抖 `cancel` 不补发、到期只发一次；静态守卫钉住组件体不许再内联取数判据、`90-exports` 必须导出 hook。

组件体 `useState` 16 → 12。

#### 4.3.1h 第八刀：两屏四段 kit 装配收成 `useMarketActions`（v1.2.68）

第七刀切完市场浏览线后，两屏剩下的重复在**四段 kit 装配**上：`inlineAuthKit` / `expertActions` / `skillActions` / `connectorAuthKit` 在 `ComposerEntry` 与 `SessionPanel` 里各拼一遍，每段约 30-50 行，且已经漂移——`connectorAuthKit` 的 deps 一边七项一边六项、`expertActions` 的 `labelOf` / `onAuthorized` / `onEnabled` 只有胶囊有（工作台不记常用）、`refresh` 注入的目标两屏各不相同（一边 `setDomains+tick`、一边 `setTick`）。这一刀把四段装配连着 `inlineAuth` / `connectorAuth` 两个 state、两个镜像 ref、`toggleConnector` 一起收进 `60-market-data.js` 的 `useMarketActions(input)`：

```js
useMarketActions({
  scope,
  sessionId,
  providers,
  showNotice,
  setBusy,
  setConfirm,
  setDisabledConnectors,
  readDisabledConnectors,
  refreshInlineAuth,
  refreshExpert,
  refreshSkill,
  refreshConnector,
  labelOf,
  onAuthorized,
  onEnabled,
})
// → { inlineAuth, setInlineAuth, connectorAuth, setConnectorAuth,
//      inlineAuthKit, expertActions, skillActions, connectorAuthKit, toggleConnector }
```

四条刻意留下的判据：

- **镜像 ref 不在返回面**：`inlineAuthRef` / `connectorAuthRef` 是 kit 私有 `getCurrent` 的注入来源，消费方只该读 state——第一版把它俩放进返回对象，两屏解构后没人消费，`no-unused-vars` 在产物里抓出来（7342/7343 行）。
- **四个 kit 的 useMemo deps 只剩稳定引用**：闭包注入类（`refresh*` / `labelOf` / `onAuthorized` / `onEnabled`）全部经 ref 转发（每帧 `xxxRef.current = props.xxx`），kit 引用稳定但调的是最新闭包；两屏原先 deps 的分叉（七项 vs 六项）随之统一成一份。
- **`toggleConnector` 的停用表语义**：调 `props.readDisabledConnectors()` 拿**调用方手里当前**的表（全量替换语义），经 `onDisabledIds` 注入——注入缺失退空表起算，不抛。
- **两屏差异只在注入项**：胶囊给 `labelOf`（`库名 · 条目名`）与 `onAuthorized`/`onEnabled`（记常用），工作台不给；`refreshExpert` 胶囊是 `setDomains(null)+loadPanel()`、工作台是 `await loadPanel()+setTick`。

施工时四条测试红的根因**全是测试自身**：stub 的发起回执回 `{done}` 形状被 `readLoginStart` 判失败清槽（真实上游是 `loginId` 形状）、Probe 组件内定义稳定 setter 导致 deps 失真（稳定 setter 必须定义在 Probe 外模拟 React setState 引用稳定）、断言引用了不存在的返回面字段、stub 缺 `authorize` 分支。hook/kit 代码自始至终没改过一行逻辑。

护栏在 `test/market-actions-hook.test.mjs`（新增 **6 条**）：授权槽读写（发起认证后 state 拿到 `loginId` 回执、`cancelConnectorAuth` 经 ref 读到当前授权并清空）、四类注入真的被传进 kit（`refreshExpert` 计数、`labelOf` 拼接、`onAuthorized` 记行）、`toggleConnector` 全量替换语义（三组期望值）、kit 引用稳定 + ref 转发（props 未变二次 render 拿同一个 kit、计数清零再触发走最新闭包）、`setBusy`/`setConfirm` 被用上（卸载确认框零请求、busy 序列 `[id, null]`）、静态守卫钉住两屏不许再内联四段装配、`90-exports` 必须导出 hook。

两屏组件体 `useState` 16 → 11（胶囊）/ 16 → 12（工作台）；`SessionPanel` 面板体 618 → **563 行**。

#### 4.3.1i 第九刀：`SessionPanel` 的单域取数线收成 `useSessionPanelDomain`（v1.2.70）

第七、八刀把 `ComposerEntry` 切空之后，`SessionPanel` 里剩下的重复状态是**单域取数线**：`domain` state + `domainRef` 镜像、`runRemoteSearch`（远端搜索先 `domainLoading` 保住旧分组、失败 `domainFailed` 退 ready 带文案）、`retryGroup`（单库重试只带一个 provider id、合并去重、失败退 ready）、`refreshConnectorDomain`（停用表**无条件**回写、页签守卫、失败收场）与 `loadMore`（经 `createDomainPager` 注入 `readDomain`/`readLoadingMore`）——这些判据和第八刀收走的那批一样，只能靠整屏回放才测得到。这一刀把它们整线收进 `60-market-data.js` 的 `useSessionPanelDomain(input)`：

```js
useSessionPanelDomain({
  sessionId,
  tab,
  providers, // provider 状态（activeProviders 只读）
  showNotice, // 失败文案统一走 showNoticeOf(props, …, 'error')
  readLoadingMore, // () => loadingMore（分页防重入）
  setLoadingMore,
  onDisabledIds, // 停用表回写注入（hook 不认识连接器线，同第七刀 onDisabledIds）
})
// → { domain, setDomain, runRemoteSearch, retryGroup, loadMore, refreshConnectorDomain }
```

四条刻意留下的判据：

- **`domain` 的初始与首载都归组件体**：hook 只有 `domain` state，没有首载 effect——首载仍走面板体的单域取数 effect。这一刀只收「后续动作」，切面清晰、行为零变化。
- **失败文案统一带 kind**：`showNoticeOf(props, message, kindOfNotice)` 扩成三参转发 kind；hook 里四处失败提示（搜索失败 / 加载更多失败 / 重试失败 / 连接器状态刷新失败）全部带 `'error'`——缺省 kind 会被 `noticeScope.show` 归一成 `'ok'`，错误会显示成绿色。
- **`refreshConnectorDomain` 的停用表无条件回写**：经 `onDisabledIds` 注入（每帧 ref 转发），页签守卫（`tab === 'connector'` 才把取数结果灌进 `domain`）与回写（无条件）分开判——回写不属于连接器页签，属于「页面刚显示了停用开关」。
- **`retryGroup` 走 `actions.retryGroup`**：渲染工厂 `createPanelRenderers` 的闭包里只有 `deps.actions`，组件体的局部 `retryGroup` 在渲染器闭包里是 `undefined`——`panel-renderers` 用例抓到的真实 `ReferenceError`。装配点把局部闭包挂进 actions（`retryGroup: retryGroup`）。

两条测试侧的踩坑（写 hook 测试的既定模式补充）：

- **同步 throw 的 stub 抓不到 loading 中间态**：`ui-harness` 的 `flush(rounds)` 只要 `dirty` 就继续跑到稳定，async 函数里的同步 throw 当轮就走完 catch → setState → 稳定。抓中间态要用**永不自动决**的 Promise（手动 release），`flush(1)` 停在 loading，release 后再 flush 到终态。
- **hook 没有首载 effect，测试要先摆 ready 域**：依赖「先有一次成功取数」的测试直接 `setDomain(readyDomain({hasMore:true,page:1,total:4}))` + flush，再触发动作；pager 的 `hasMore !== true` 守卫会让初始 loading 域的第一次 `loadMore` 直接早退。

全量跑出的 **7 条红全是旧静态守卫的锚点搬家**，不是行为回归：`test/connector-refresh-guard.test.mjs` 的 `refreshBlock` 锚与 `test/panel-load-more.test.mjs` 的 `pagerWiring` 锚原先钉在 70 分片（实现已搬进 60 分片 hook），测试改读新锚点、判据语义逐字保留（`pagerWiring` 用 `lastIndexOf` ——60 分片里 Composer 那份 `createDomainPager` 在前、面板这份在后）。文件头注释补一句 1.2.70 起注入搬进 hook。

护栏在 `test/session-panel-domain.test.mjs`（新增 **11 条**）：远端搜索中间态保分组 + 失败收场、搜索成功换域、空库守卫、pager 三守卫（无下一页 / 域未落地 / 一家库都没启用）、`loadingMore` 防重入不重发、续页合并去重 + 失败提示、单库重试只带一个 provider id（URL 含 `provider=workbuddy`）+ 去重合并、重试失败退 ready 带 message、授权刷新 connector 页签写域 + 无条件停用表回写、切页签只写停用表不灌 domain、刷新失败提示；外加静态守卫（70 分片不许再有 `domainLoading(previous` / `mergeDomainGroups(previous.groups` 内联副本、60 分片必须定义 hook、90 分片必须导出 hook、渲染器重试入口必须走 `void actions.retryGroup(…)`）。

`SessionPanel` 文件 1192 → **1107 行**（前 669 行渲染工厂不变，面板体 563 → 约 440 行）；`60-market-data.js` 1402 行（`useComposerMarket` + `useMarketActions` + `useSessionPanelDomain` 三个 hook 同文件分层）。产物 411363 bytes。基线抬到 1005 条静态声明 / `npm test` 1006 条（109 个用例文件）。

#### 4.3.2 下一步候选

- ~~`SessionPanel` 剩下的 563 行里仍是真状态：`domain` / `tick` / `retryGroup` / 单域取数 effect / `loadMore` / `panelLoader` / `providerLoader` / `activeSwitcher` / `searchDebounce`~~——第九刀已收走 `domain` / `retryGroup` / `loadMore` / `refreshConnectorDomain` / `runRemoteSearch` 整线；剩 `panelLoader` / `providerLoader` / `activeSwitcher` / `searchDebounce` / `tick`（已无独立成线的紧迫性，工作量与收益比前几刀差）。
- `ComposerEntry` 剩余部分已没有可独立成线的装配（三条线都进了 hook，第十九刀再把 providers/panel 两段头部 state 收进 `useScreenCore`），剩的是纯渲染与胶囊弹层接线。第二十二刀把 `MarketPopover` 的三块纯渲染切进 `createPickerRenderers`（v1.2.84）——胶囊弹层至此只剩接线。
- ~~`SettingsScreen`（4.3 表第三行）~~——全部收口：第十五刀面板取数线（v1.2.75）、第十六刀动作线 `useSettingsLogin`（v1.2.76）、第二十刀 notice 三件套进 `useScreenCore`（v1.2.80）。剩 `listPair`/`activePair`/`loadProviders` 是页面自有骨架，无跨屏重复。
- ~~4.4 后端三文件的**只读切分**（不切行为）~~——三刀切完（v1.2.71/72/73/74），能只读搬的都搬走了。

**为什么值得拆**：现在无法单独测试任何一个交互，`hook-order` 用例只保住了「hook 不许写在条件 return 之后」这条底线。反证是已有的：`lib/client/80-picker-and-composer.js` 的锚点测量在 v1.2.25 抽成 `usePopoverAnchor` 之后，`test/popover-anchor.test.mjs` 才写得出来（Escape 关一次、点面板内部不关、点外面才关、收起摘监听、无 DOM 降级）。

**施工纪律**（每条都是踩过的坑）：

- 每次只切**一条交互线**，切完立刻 `npm run build:client` + 跑 `node scripts/e2e.mjs --plan ui`，再 `npm test`。
- 钩子只能在函数顶层：拆出去的子组件里，每个 `return` 必须排在全部 `React.use*` 之后（`test/hook-order.test.mjs` 守着）。
- 状态必须有文字：加载 / 空 / 出错 / 禁用 / 只读都用文字标签 + `aria-*`，颜色只做辅助（`test/a11y-semantics.test.mjs` 守着）。
- 对外契约不许动：`conversation.input.left` / `settings.section` / `settings.section.icon` 三个 slot 名、`order`（25 / 26）、id（`bazaar-account` / `bazaar-expert-picker`）、CSS 前缀只用 `bz-`。

### 4.4 【中·需先调研】后端两个超大文件 —— 第一只读切分完成（v1.2.71）

| 文件                                         | 行数     | 现状                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| -------------------------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lib/providers/workbuddy/connector-store.js` | **2011** | 单 provider 的存储 + 12 个动作 + 授权流程 + patch 全塞在一起——顶层常量段（`DEFAULT_DEVICE_FLOW_CLIENTS`/`SUPPORTED_ACTIONS`/`PASSLESS_AUTH`/`SESSION_TTL_MS`/`STORE_VERSION`/`emptyStore`）已抽 `connector-store-shared.js`（v1.2.73，`DEFAULT_DEVICE_FLOW_CLIENTS` 经 store re-export 契约面不变）；工厂体内 ~1850 行全部闭包共享（stores Map + options 注入），**无第二切线**；两个巨函数（`pollOAuthSession` ~350 行 / `connectorActionFor` ~390 行）要拆只能改行为面，留给有真实修改需求时再做 |
| `lib/connectors.js`                          | **1741** | 含门控 `connectorNamesFor()`（`:980`）与 `applyNow()`（`:1060`）——纯函数段 14 函数 + 兜底已抽成 `lib/connectors-shared.js`（v1.2.71），controller 本体 ~1330 行（**4.4 至此切完**：能只读搬的都搬走了）                                                                                                                                                                                                                                                                                            |
| `lib/webui.js`                               | **1241** | 13 条 `register()`（`:459`–`:1149`）——纯格式化段（`FAILURE_STATUS`/`failureStatus`/`sendFailure`/`text`/`accountViewOf`/`accountSnapshotOf`/`list`/`createCategoryCache`/`intParam`/`matchesLocal`/`withLocalExperts`）已抽 `webui-shared.js`（v1.2.72，`FAILURE_STATUS`/`failureStatus` 经 webui.js re-export 契约面不变）                                                                                                                                                                        |

这四条既定约束不变：

- `lib/connectors.js` 的门控是「只判定一处」的红线（见 `AGENTS.md` 的两条铁律），拆文件必须保持「deny 集合只在 `connectorNamesFor()` 里算、`applyNow()` 只调一次 `restrict`」——v1.2.71 切分未触碰门控，红线原样。
- `lib/webui.js` 的 13 条路由里有 12 处 `{ ok: false, error: … }` 是 1.x 兼容面。
- `connector-store.js` 的 `load` / `save` 与 `lib/connectors.js` 的 `loadStore` / `saveStore` **不是同一件事**（前者按 `providerId` 分文件、`{version, configs, sessions}` 两区；后者全局单 store、`{version:1, configs, sessions, uiOpens}` 三区），判定不合并。
- 只做**只读切分**：函数搬家 + import 回接，导出面与行为零变化；不顺手改行为。

---

### 4.5 【已完成】测试基建的逐字重复归一（v1.2.81，第二十一刀）

`node scripts/find-dups.mjs test` 在 lib 面清零之后报 test 面 **19 块**跨文件逐字重复——全是测试夹具各写一份。本刀收掉 5 组（→14 块）：

| 夹具                            | 原本                                                                                                               | 现在                                                                                                                                                                                       |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `withFetchScript`（索引式回放） | `client-expert-actions` / `client-skill-actions` 逐字同两份；`connector-auth-kit` / `inline-auth-kit` 队列式另两份 | `test/kit-fixtures.mjs` 导出 `withFetchScript`（用尽回退默认 ok）与 `withFetchQueue`（`shift` 严格用尽抛错 + `remaining()`）——两种语义刻意不合并，统一要么放松严格版要么重写全部回退版用例 |
| `stubFetch`                     | 8 份分三个形状：url-only（3 份逐字同）/ payload（2 份）/ init（2 份）                                              | 同文件导出 `stubFetch` / `stubFetchPayload` / `stubFetchInit`——handler 合同是断言写法的一部分，统一签名会重写 A 类 `calls` 断言，按 §2 判「同名真差异」只归一「装回原 fetch + restore」壳  |
| `loadKit`                       | 两份只差工厂名                                                                                                     | `loadActionKit(name, label)`                                                                                                                                                               |
| `makeKit`                       | 两份逐字同                                                                                                         | `makeKit(kit, overrides)` 原名导出                                                                                                                                                         |

改动 12 个文件全部是**纯搬家**：删本地定义 + import 接线 + B/C 形状调用点改名（`withFetchScript(`→`withFetchQueue(`、`stubFetch(`→`stubFetchPayload(`/`stubFetchInit(`），用例数与断言强度零变化。剩余 14 块按 §2 逐条判过：CATALOG 目录数据（32L，`connector-provider-store` 与 `api-http-server` 各自的货架夹具，内容真的不同）、假 active-set（23L，状态形状随用例分叉）、HTTP 请求辅助（22L，`provider-routes` 与 `provider-accounts-route` 的 chunked 请求写法）等，均为「真差异，不并」或收益不足，留档不再追。

---

## 5. 环境铁律（踩过的坑，省下一次返工）

### 5.1 改前端

```bash
# 改的是 lib/client/*.js 分片，不是 lib/client.js（那是产物）
npm run build:client
node scripts/build-client.mjs --check   # 应为 "client bundle is up to date (14 fragments, N bytes)"
node scripts/e2e.mjs --plan ui          # 21 passed
```

- 分片**不能** `node --check`（`lib/client/90-exports.js` 末尾是 `return module.exports`）。
- `lib/client.js` 手改会在下一次构建被覆盖。

### 5.2 质量门

```bash
npm run check > /tmp/qg.txt 2>&1   # 必须重定向，否则看不到前面几步的输出
```

失败多半是 prettier：

```bash
npx prettier --write <改动文件>
```

**注意 prettier 会折行**：长字符串拼接（如 `'  account [accountAction=' + ACCOUNT_ACTIONS.join('|')`）会被折成三行，把断言写成逐字匹配会红。判据要允许 `\s*` 跨行，并配一条反向控制。

**质量门报 `FAIL` 时先看日志里 `FAIL node --test（pass N / fail 1…）` 后面那段**，那里有 `expected:` 的原文；不要因为单文件跑过了就当成偶发。

### 5.3 临时脚本

- `.tmp-*.mjs` / `.tmp-*.py` 用完**立刻** `rm -f`，prettier 的强制面会扫仓库根的新建文件。
- python 补丁脚本后缀写 `.py`；写成 `.mjs` 会 `SyntaxError: Unexpected identifier`。
- 补丁脚本分两批跑比写一个大脚本稳：第一批失败时前面成功的替换已经落盘，第二批只补剩余。`rep()` 报 `MISS path expected N got M` 就是锚点已经被前一批改过。

### 5.4 提交与发布

```bash
# Windows 上多行中文 commit message 必须走文件
node scripts/release.mjs -m "$(cat /e/DSH/workspace/.dsh-msg.txt)" -w "<本次新增>" -w "<本次修复>"
```

- `-m` / `-w` 参数**必须单引号**。
- 发布前删 `CON`：`node /e/DSH/workspace/.tmp-con.mjs`（输出 `CON removed` 或 `no CON`）。
- 核对 Release 用 `GET /repos/awswt/dsh-bazaar/releases/tags/vX.Y.Z`——`/releases/latest` 与 `?per_page=N` 有 CDN 缓存会滞后。
- 抬基线三件套：`scripts/quality-gate.mjs` 里的 `export const MIN_TESTS`、`test/baseline.test.mjs` 的用例名与断言消息（两处同值），以及 `ENFORCED_BY_CONSTRUCTION` 数组追加新用例文件名。`MIN_TESTS` = `npm test` 实跑数 − 1。

### 5.5 `AGENTS.md` 六处计数（该文件不入 git，但会重注入）

改完用例数要同步这六处，否则规范与实际脱节：

1. 顶部命令表的「N 个文件 / M 条」
2. 「质量门六步」那段的 `MIN_TESTS = X`
3. 文件索引表里「质量门本身」行的 `MIN_TESTS = X 在 :N`（`N` 按实际行号写，别照抄旧值）
4. 「用例索引」标题的「N 个 `.test.mjs`」
5. 「工程约束」里「X 条静态声明底线 … 报 Y，差 1」
6. 「三条验证路径」里的「`npm test`（Y 条，约 15s）」

外加用例索引里那一行新条目。**往表格行插入时，新内容接在旧行最后一个 ` |` 之前，不要新增 `|` 前缀。**

---

## 6. 立即可跑的三条自查

```bash
cd /e/DSH/workspace/dsh-bazaar

# 1. 有没有新的「同一件事写两遍」——求两两文件之间的**极大连续相同块**
#    为什么不用 N=6/N=10 定长滑窗：'var xPair = React.useState([])' 这类三行样板
#    会把结果淹成几十条噪声（实测踩过）。极大块 + >=12 行 + 有效字符下限，跨文件
#    通常只剩个位数，且每一处都能立刻判断是不是「真差异不该并」。
node scripts/find-dups.mjs            # 阈值/排除规则见文件头；用例 test/find-dups.test.mjs

# 2. 还有多少手写 typeof 归一（可选，只在 26/28/60 三个文件扫）
#    期望：只有 1 条，且必须是 28-expert-actions.js 的 labelOf（见 4.1 的保留判定）
grep -n "typeof opts\.\w* === 'function'" lib/client/26-skill-actions.js lib/client/28-expert-actions.js lib/client/60-market-data.js

# 3. 当前基线
node -p "require('./package.json').version" && grep -n "MIN_TESTS" scripts/quality-gate.mjs | head -1
```

---

## 7. 更新记录

| 日期       | 变更                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 2026-12-01 | 建档。记录到 v1.2.57（第三十三刀）。待办按 4.1 → 4.4 排序，建议先做 4.1（7 处 `optional()`）。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 2026-12-01 | v1.2.59（第三十四刀）：待办 4.1 完成——动作 kit 与分页器八处手写 `typeof` 归一为 `optional()`，注入点 7 → 15；`60-market-data.js` 的 `onError` 恒真判据一并删除。基线抬到 946 条静态声明 / `npm test` 947 条。剩余待办 4.2 → 4.4 未动。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 2026-12-01 | v1.2.60（第三十五刀）：待办 4.2 完成——登录回执四条判据收成 `readLoginPoll` / `readLoginStart` / `readLoginDirect`（外加 `loginResultOf` / `loginErrorOf` 两个底座），kit 与设置页两个消费方归零；顺带补上三个真实缺陷（`String(undefined)` 当错误码、四处恒假的 `result.error` 判据、设置页自扫列表）。新增 `test/login-judgement.test.mjs`（5 条）。基线抬到 951 条静态声明 / `npm test` 952 条。剩余待办 4.3 → 4.4 未动。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 2026-12-01 | v1.2.61（第三十六刀）：待办 4.3 开工——`SessionPanel` 的三块无状态渲染切进 `createPanelRenderers()`（`renderWorkbenchItem` / `renderInlineAuthFor` / `renderSkillSections`），顺带把行渲染里各写两遍的 `displayNameOf` / `conflictOwnerOf` 归一。新增 `test/panel-renderers.test.mjs`（7 条，全部带反向控制 + 一条静态守卫）。基线抬到 958 条静态声明 / `npm test` 959 条。剩余：`SessionPanel` 的开关组与页签两块、`ComposerEntry`、`SettingsScreen`，以及待办 4.4。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 2026-12-01 | v1.2.62（第三十七刀）：`SessionPanel` 第二刀——来源开关组（`renderProviderSwitches`）与库卡（`renderProviderCard` / `renderProviderCards`）切进 `createPanelRenderers()`，面板体 969 → 844 行。`test/panel-renderers.test.mjs` 从 7 条扩到 10 条（开关的切换语义、库卡六种收场、按 provider 过滤行），静态守卫扩到六个渲染器并反向钉住「面板体不许再取工厂内部互调的渲染器」。基线抬到 961 条静态声明 / `npm test` 962 条。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 2026-12-01 | v1.2.63（第三十八刀）：`SessionPanel` 第三刀——剩下五块纯渲染（页签与键盘漫游、Provider 前置三态、面板失败横幅、工作台正文三支、加载更多）全部切进 `createPanelRenderers()`，`PANEL_TABS` 提到模块级，面板体 844 → 645 行；纯渲染至此切干净。`test/panel-renderers.test.mjs` 从 10 条扩到 15 条，静态守卫扩到十一个渲染器并新增「页签定义只写一处」。顺带把 `test/panel-load-more.test.mjs` 的扫描口径从「按接收者名」改成「按参数内容」，因为调用点搬进了工厂。基线抬到 966 条静态声明 / `npm test` 967 条。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| 2026-12-01 | v1.2.64（第三十九刀）：授权弹层接线收成 `25-connector-auth.js` 的 `authDialogProps(request, { afterClose })` 一处——`ConnectorAuthDialog` 七个属性原先两屏各写一遍（约 40 行 ×2），`onClose` 已分叉（一边 `refreshConnectorDomain()`、一边 `loadDomain('connector')`），`needs-token` 退路三行文案两屏逐字重复，`onPoll`/`onRetry`/`onFallbackToken` 的「读当前授权 + 判空」每份各散三处。差异收成注入项 `afterClose`，其余只有一份。两屏各删三个随之无人引用的 kit 别名（`pollConnectorAuth` / `cancelConnectorAuth` / `submitConnectorToken`）。`test/connector-auth-kit.test.mjs` 新增四条（判空、关弹层先清态再刷、令牌透传、静态守卫钉住两屏不许再手拼）。基线抬到 970 条静态声明 / `npm test` 971 条。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 2026-12-01 | v1.2.65（第四十刀）：两屏 onPoll 的「读最新槽 + 判 loginId」收进 `27-inline-auth.js` 的 `currentLoginId()`——它与 `cancelInlineAuth` 里的同一条判据本是三处复制（会话面板工厂、胶囊接线、kit 取消）。新增 `pollCurrentInlineAuth(providerId)`，两屏各一行委派；工厂随之不再解构 `inlineAuthRef`（那是第二处「读最新槽」的入口），面板体各删一个变死的 `pollInlineAuth` 别名。收口时特意保住既有语义：**判据用 `textOf` 归一，发给服务端的仍是原值不 trim**（写成返回 trim 值就是夹带行为改动，用例有一条专门钉它）。`test/inline-auth-kit.test.mjs` 5 → 7 条（判空、原值不 trim、读槽只一处），`test/panel-renderers.test.mjs` 那条 onPoll 用例改成验委派。基线抬到 972 条静态声明 / `npm test` 973 条。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 2026-12-01 | v1.2.66（第四十一刀）：两屏各自手拼的「先查已启用、再退回全量」候选列表收成 `20-utils.js` 的 `providerNamer(enabled, all)` 一处。`client-name-helpers.test.mjs` 开头记的「同一技能两屏徽标不一样」在 v1.2.15 只收敛了**取名动作**，**列表拼法**仍是两份——工作台写了 `.concat(allProviders)`、胶囊只传已启用列表，于是「装过技能但已被禁用」的库在工作台显示成「豆包」、在胶囊显示成裸 id `doubao`。胶囊随带补 `allProviders: providers.items` 入参（唯一渲染点已核对），`concat` 只做一次、不在渲染热路径上反复拼数组。`test/client-name-helpers.test.mjs` 3 → 6 条（未命中退回全量、已启用压过全量、反向控制用 `providerNamer(ENABLED, [])` 复现胶囊旧错法、静态守卫钉住两屏不许再出现 `.concat(allProviders)`）。顺带把 §6 的第 1 条自查从内联 N=6 滑窗提成 `scripts/find-dups.mjs`——旧写法跑出来全是 `useState` 样板噪声（两屏天然相同），已等于「扫描器写坏了照样全绿」；脚本求两两文件的**极大连续相同块**，配 4 条可证伪用例（极大长度、阈值挡噪声、`client.js` 排除、注释不算分叉）。基线抬到 979 条静态声明 / `npm test` 980 条（106 个用例文件）。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 2026-12-01 | v1.2.67（第四十二刀）：`ComposerEntry` 的「市场浏览线」收成 `60-market-data.js` 末尾的 `useComposerMarket({sessionId, providers, kind, showNotice, onDisabledIds})` 一处——domains/queryMap/categoryMap/loadingMore 四个 state、三镜像 ref、searchDebounce、loadDomain / domainPager / domainReloader、kind 首载 effect 整线搬走，判据逐字迁移（空库早退 ready、非 append 先 domainLoading 保住 groups、连接器停用表经 `onDisabledIds` 无条件回写、append 失败走提示条、非 append 失败无分组才让位错误页、deps 刻意不含注入 setter）。hook 放 60 分片不放新 55：依赖全在同文件，55 会倒置分片拼接顺序；卸载清理里 `searchDebounce.cancel()` 随线进 hook。`test/composer-market.test.mjs` 新增 9 条（首载守卫 / 空库早退 / 保 groups / 停用表覆盖 / 两种失败收场 / 防抖 cancel / 静态守卫），模式抄 `popover-anchor` 先例（loadClientModule + Probe + stubFetch）。组件体 useState 16 → 12。收口时 ESLint 抓出解构出的 `queryRef`/`categoryRef` 死别名，已删（hook 返回值保留）。基线抬到 988 条静态声明 / `npm test` 989 条（107 个用例文件），产物 401833 bytes。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 2026-12-01 | v1.2.68（第四十三刀）：两屏四段 kit 装配（inlineAuthKit / expertActions / skillActions / connectorAuthKit + inlineAuth/connectorAuth 两 state + 两镜像 ref + toggleConnector）收进 `60-market-data.js` 的 `useMarketActions(input)` 一处——第七刀切完市场浏览线后剩下的「技能安装线 + 连接器授权线」整线搬走；两屏差异只剩注入项（refresh 目标、labelOf、onAuthorized/onEnabled、readDisabledConnectors），判据逐字迁移。闭包注入全部经 ref 转发（kit 引用稳定但调最新闭包，两屏 deps 分叉 7 项 vs 6 项随之统一）；镜像 ref 不在返回面（ESLint 在产物里抓出解构死别名 7342/7343 行）。`test/market-actions-hook.test.mjs` 新增 6 条（授权槽读写 / 四类注入 / toggleConnector 全量替换 / kit 引用稳定 + ref 转发 / setBusy·setConfirm / 静态守卫），bootHook 模式踩坑记录：稳定 setter 必须定义在 Probe 外模拟 React setState 引用稳定、stub 的发起回执必须是 loginId 形状（`{done}` 形状被 readLoginStart 判失败清槽）。四条测试红根因全是测试自身，hook/kit 逻辑零改动。两屏 useState 16→11（胶囊）/16→12（工作台），SessionPanel 面板体 618→563 行。基线抬到 994 条静态声明 / `npm test` 995 条（108 个用例文件），产物 407112 bytes。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 2026-12-01 | v1.2.69（与第四十三刀同一提交）：v1.2.68 那轮 release 在打 tag 前中断，同一提交重发为 v1.2.69（两份 release 文档同在 e79c297），tgz 680326 bytes。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 2026-12-01 | v1.2.70（第四十四刀 = 4.3.1i 第九刀）：`SessionPanel` 单域取数线（domain state + 镜像 ref + runRemoteSearch + retryGroup + refreshConnectorDomain + domainPager 的 readDomain/readLoadingMore 注入）收进 `60-market-data.js` 的 `useSessionPanelDomain()` 一处——domain 初始与首载仍归组件体（零行为变化），hook 只收后续动作；`showNoticeOf` 扩三参转发 kind，hook 四处失败提示全部带 `'error'`（缺省会被归一成 ok 显示成绿色）；停用表回写经 `onDisabledIds` 无条件注入；`retryGroup` 必须走 `actions.retryGroup`（渲染工厂闭包里只有 deps.actions，组件体局部闭包进去是 undefined——panel-renderers 抓到的真实 ReferenceError）。`test/session-panel-domain.test.mjs` 新增 11 条；两条测试侧踩坑：同步 throw 的 stub 抓不到 loading 中间态（flush 会跑到稳定，要用永不自动决的 Promise + flush(1)）、hook 无首载 effect（依赖 ready 域的测试先 setDomain 摆状态）。全量跑出 7 条红全是旧静态守卫锚点搬家（connector-refresh-guard 的 refreshBlock 锚、panel-load-more 的 pagerWiring 锚从 70 分片改读 60 分片，判据语义逐字保留，lastIndexOf 区分同文件两份 createDomainPager）。SessionPanel 1192→1107 行（面板体 563→约 440）。基线抬到 1005 条静态声明 / `npm test` 1006 条（109 个用例文件），产物 411363 bytes。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 2026-12-01 | v1.2.70 发版事故记录：`npm run release` 在 [3/7] pack 之后、写 release notes 前抛错中断（rtk 截断了当时的错误输出；事后重放 `renderNotes` / `formatNotes` 均成功，怀疑是瞬时写盘失败）。半成品状态：package.json 已 bump、tgz 已 pack、notes/commit/tag/Release 全缺。**收口走手工补齐**（不能重跑整个脚本——会对已 bump 的版本再 bump 一次）：renderNotes 生成 notes → commit → tag -a -F → push HEAD+tag → 幂等重跑 `publishGithubRelease`（release 已存在走 PATCH body 分支 + 检测 assets 缺同名补传 tgz）→ GET /releases/latest 核对。最终 v1.2.70 完整落地（HEAD 1e9d06e / tag b381efa / tgz 682485B）。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| 2026-12-01 | v1.2.71（第四十五刀 = 4.4 第一只读切分）：`lib/connectors.js` 顶层纯函数段（14 函数：`plainStringMap` / `isConnectorPackage` / `extractPrefixes` / `scanPackageLib` / `connectorToolOwner` / `profileFromArgv` / `findProfileDir` / `primaryServer` / `serverNameOf` / `mcpPrefixOf` / `authOf` / `nowMs` / `readSharedConnectorState` / `toolNamesForPrefix` + 常量 `SELF_PACKAGE` / `MCP_PREFIX` + `MAX_SCAN_FILES`/`MAX_SCAN_BYTES`）抽成新文件 `lib/connectors-shared.js`（16 个命名导出，行为与搬移前逐字一致）；controller 内 `findProfileDir()` 失败后的 fileURLToPath 兜底抽成 `packageRootFromModuleUrl()`（同目录搬移，`import.meta.url` 起点等价）。门控红线未触碰（deny 只在 `connectorNamesFor()` 算、`applyNow()` 只调一次 restrict）。顺带消掉死 import `readMcpServers`（旧版就是 unused），压制基线清死条目 `lib/connectors.js no-unused-vars count:1`（`--prune-suppressions` 与 `--suppress-all` 互斥须分两步跑）。`connector-store.js` 单工厂无干净切线（本刀跳过）；`webui.js` 纯格式化段待抽（下刀）。`test/connectors-shared.test.mjs` 新增 11 条（正向驱动 + 静态守卫「connectors.js 不再内联、shared 必须导出全套」）。基线抬到 1016 条静态声明 / `npm test` 1017 条（110 个用例文件）。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 2026-12-01 | v1.2.72（第四十六刀 = 4.4 第二只读切分）：`lib/webui.js` 顶层纯格式化段（`FAILURE_STATUS` 表 + `failureStatus` / `sendFailure` / `text` / `accountViewOf` / `accountSnapshotOf` / `list` / `createCategoryCache` / `intParam` / `matchesLocal` / `withLocalExperts` 十函数 + `CATEGORY_TTL_MS`）抽成新文件 `lib/webui-shared.js`，`FAILURE_STATUS` / `failureStatus` 经 webui.js re-export（消费方契约面不变）。切分手法：锚点 slice（start = FAILURE_STATUS 的 JSDoc 起点，end = registerWebUi 的 JSDoc 起点），不用行扫描脚本——第一次尝试用花括号深度行扫描误删了 registerWebUi 体内缩进两格的局部定义（releaseRoutes / routeDisposers / activeOf / viewsOf / categories），十六个 no-undef；git show 恢复后改锚点法一次成。顺带真修 `createCategoryCache` 的 `let value = []` useless-assignment（`let value` + catch 内 `[]`），webui.js 压制 count 4 → 3（prune-suppressions 调准）。两条测试源码锚搬家：`failure-status.test.mjs` 表源码改读 webui-shared + 新增 re-export 断言；`auth-required-codes.test.mjs` 同搬家。`test/webui-shared.test.mjs` 新增 11 条（驱动全部助手 + 静态守卫 + CODES 等长快速对账）；踩坑：`matchesLocal` 的查询词契约是「调用方已 lower」（路由体 `text(...).trim().toLowerCase()`），用例传大写必红。webui.js 1241 → 982 行。基线抬到 1027 条静态声明 / `npm test` 1028 条（111 个用例文件）。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 2026-12-01 | v1.2.73（第四十七刀 = 4.4 第三刀收口）：`lib/providers/workbuddy/connector-store.js` 顶层常量段（`DEFAULT_DEVICE_FLOW_CLIENTS` / `SUPPORTED_ACTIONS` / `PASSLESS_AUTH` / `SESSION_TTL_MS` / `STORE_VERSION` / `emptyStore`）抽成新文件 `lib/providers/workbuddy/connector-store-shared.js`，`DEFAULT_DEVICE_FLOW_CLIENTS` 经 store re-export（消费方契约面不变）。调研结论落档：工厂体内 ~1850 行全部闭包共享（stores Map + options 注入），`resolveDeviceClientConfig` 闭包 `customOAuthClients`/`customGithubClientId` 不是纯函数，**无第二切线**；`pollOAuthSession` ~350 行 / `connectorActionFor` ~390 行要拆只能改行为面，留给有真实修改需求时再做——4.4 三文件至此切完。顺带消掉 store 的死 import `CONNECTOR_ACTIONS`（动作集经 shared 间接引用）。相对路径踩坑：shared 在 `lib/providers/workbuddy/` 下，契约在 `lib/provider/`，是 `../../provider/contract.js`（三层向上）不是四层。`test/connector-store-shared.test.mjs` 新增 6 条（表冻结/无 secret 字段/SUPPORTED_ACTIONS 引用相等/PASSLESS_AUTH 排除 server-side/emptyStore 三区/静态守卫）；`action-sets-shared.test.mjs` 的源码锚 `const SUPPORTED_ACTIONS = CONNECTOR_ACTIONS` 随实现搬家（判据语义不变），import 行锚用 `/\n {2}SUPPORTED_ACTIONS,\n/`（正则两个空格必须写 `{2}`，否则 no-regex-spaces 红）。基线抬到 1033 条静态声明 / `npm test` 1034 条（112 个用例文件）。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 2026-12-01 | v1.2.74（第四十八刀 = 4.4 延伸收口）：`lib/providers/doubao/connectors.js`（931 行）顶层纯段 25 个声明（`PROVIDER_ID` / `UNSUPPORTED_ACTIONS` / `SUPPORTED_ACTIONS` / `PASSLESS_AUTH` / 五条上游 API 路径 / `OAUTH_RETURN_URL` / `SKILL_TYPE` / `UPSTREAM_PAGE_SIZE` / `MAX_PAGES` / `CACHE_FILE` / `DEFAULT_TTL_MS` / `TRANSPORT_BY_TYPE` / `AUTH_TYPE_BY_CODE` / `asString` / `asArray` / `transportOf` / `authTypeOf` / `describeConnector` / `flattenPlugins` / `indexInstalled` / `buildPatchSnippet`）抽成新文件 `lib/providers/doubao/connectors-shared.js`，`PROVIDER_ID` / `describeConnector` / `buildPatchSnippet` 经 connectors.js re-export（测试与文档契约面不变）。切分手法：一次性锚点脚本（`.tmp-split-doubao.mjs`，start = `export const PROVIDER_ID` 行、end = `createDoubaoConnectors` 行，行号无关）——上一轮逐段删死在行号漂移上（删段后行号全变，第二段锚算出 removed 0 还留下一份重复的工厂声明行）。踩坑三连记：①node -e 的 `\$1` 在 pwsh 双引号里被 shell 吃掉，批量 `const X =` → `export const X =` 的 replace 全部把声明名与等号吃掉（`export  ['remove']`），要用临时 .mjs 脚本带显式名值表修；②对照原文件时发现 `AUTH_TYPE_BY_CODE` 是六码（`1:token / 3:api-key / 4:bearer / 5:server-side`），先按记忆写的四码表让 doubao 用例红了一条（`api-key ≠ server-side`），改回原表——**切分文件的表必须逐字对照原文件，凭记忆写必翻车**；③逐块对照的切块边界取 `\n\n` 会把我补的注释行卷进来造成假 DIFF，行级「去注释去空行序列」对照 + 声明种类归一后 `DECL_SEQ_EQUAL` 全绿。工厂体（~670 行）闭包 `http/paths/provisioner` 等注入，无第二切线。`test/connectors-shared-doubao.test.mjs` 新增 9 条（支持集派生/免鉴权集合/六码表/transport 归一/authType 双通道/re-export 同函数/摊平/索引/静态守卫二十五声明）；`action-sets-shared.test.mjs` 的 doubao 侧字面量锚搬 shared。基线抬到 1042 条静态声明 / `npm test` 1043 条（113 个用例文件）。 |
| 2026-12-01 | v1.2.75（第四十九刀 = 4.3.2 第十五刀）：`SettingsScreen` 的面板取数线（panes state + `patchPane` + `loadPane` 三块一起取 + `refreshPane` 单块重取 + `reloadAccounts`/`reloadConnectors` 偏包装）收进 `60-market-data.js` 的 `useSettingsPanes()`——判据逐字搬（状态块是面板骨架，失败整页进 error 态不渲染假数据；单块重取共用 `paneEntries` 相位判定，同一块数据不会出现两种失败长相），组件体经 `var paneLine = useSettingsPanes({ sessionId: props.sessionId })` 接线（`patchPane` 无组件体消费，不进解构面）。`paneEntries`（`{groups}/{items}` 折相位纯函数）随迁 `20-utils.js` 全局层——50/60 两个分片都要用，它是本刀新发现的小分叉（hook 与组件各持一份会再现「改文案只改一处」）。测试侧踩坑三连：①`bootHook` 返回对象里的 `bump` 是**求值快照**（`return { bump }` 在 mount 前执行时是 null），要包 `bumpFn = () => bump()` 再返回；②hook 返回值是旧帧快照，`loadPane` 后必须 `bump()` + `flush` 再从 `ui.seen.at(-1)` 取新 `panes`；③fetch URL 是 `/providers/<id>/accounts`（不是 `/provider-accounts`）。**产物格式收敛坑（本刀最耗时）**：`lib/client.js` 在 prettier 强制面内且 `build-client --check` 要求产物与分片逐字节一致，新增段落的「双空行 / if 换行 return / 单行 return 对象」都会让两道检查互搏；收敛法 = build → prettier --write 产物 → 首差异行 → 回分片源改同位置（双空行收单行、if 折单行、return 对象折多行），循环到 CLEAN。基线抬到 1048 条静态声明 / `npm test` 1049 条（114 个用例文件）。                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 2026-12-02 | v1.2.76（第五十刀 = 4.3.2 第十六刀）：`SettingsScreen` 的账号动作线（直登分流 / 登录轮询 / 令牌提交 / 连接器动作 / 停用开关 / 挂起登录续接）收进 `60-market-data.js` 的 `useSettingsLogin()`——九段 return 一次给全（ui/confirm/tokenTarget 三 state + 镜像 ref 归 hook，ref 不进返回面，消费方只读 state；`resumePendingLogin` 提炼自原 effect，六档守卫序逐字）；直登分流改 `hasProviderAction(readListItems(), providerId, "login")`（`readListItems` 经装配段注入，连带把「已启用优先」的候选列表读法也归一）；`showNotice` 走 `showNoticeOf(props, ...)`、`startLogin` 判定走 `hasProviderAction`，两处都是为静态守卫留锚。50 分片七段 useCallback（runConnectorAction/connectConnectorHere/submitSettingsToken/pollSettingsLogin/startSettingsLogin/refreshSettingsAccount/toggleProviderEnabled）全删，两个收尾 effect（`connectors==null` 首载与挂起登录续接）保留在组件体、续接改调 `actions.resumePendingLogin(active, pane)`。测试侧踩坑：①bootHook 必须注入 `showNotice`（hook 内经 `showNoticeOf(props, ...)` 读 `props.showNotice`，真实屏经 noticeScope.show 注入——50 分片 noticePair/noticeScope 段已挪到 actions 装配之前）；②Routes 真形状 `/providers/<id>/actions/<name>`（复数 actions）、`/accounts/action`、`/connectors/action`、`/providers/<id>/enabled`；③login-judgement 的锚搬家：readLoginPoll/Start/Direct 调用锚 50→60 分片，providerById 锚改 `typeof props.readListItems === "function" ? props.readListItems() : []` 形状，`list.items.length` 判 50+60 拼接。基线抬到 1058 条静态声明 / `npm test` 1059 条（115 个用例文件）。                                                                                                                                                                                                                                                                                                        |
| 2026-12-02 | v1.2.77（第五十一刀 = 4.3.2 第十七刀）：find-dups 报两块跨文件重复一次收掉。**A 段 `useScreenCore`**：两屏骨架 state 段（`disabledConnectors`/`busy`/`notice`/`tick` 四组 useState + `confirmPair` + `autoActivatedRef` + `noticeScope`（useMemo openNoticeScope）+ `showNotice` + `searchDebounce`（useMemo openDebounce(350)）+ `loadingMore` 开关（`options.loadingMore === true` 才有效否则恒 null））收进 `60-market-data.js` 的 `useScreenCore(options)`，返回面 16 字段一次给全；70 分片 `{ loadingMore: true }`、80 分片无参接线，两屏的 `notice` 从 `core.notice` 单独取回（渲染器消费）。**B 段 `useProviderLoaders`**：providerLoader 装配段（getSessionId/setProviders/readAutoActivated/markAutoActivated/autoActivate silent + deps）收进 60 分片新 hook，`autoActivatedRef` 归 hook 持有，两屏只接 `{sessionId, setProviders, applyActive}`——第一版误接 `actions.loadProviders`（useMarketActions 没这个字段，undefined），改成直接调 hook。**find-dups 0 命中**（跨文件 ≥12 行极大块清零）。测试新增 `screen-core-hook` 4 条 + `provider-loader-hook` 3 条；踩坑五连：①here-string 里 hook 模板字符串内注释带反引号 `silent` 会提前终止模板（Unexpected identifier），payload 改数组 join 拼接；②替换锚要含完整旧函数体，否则 ghost 段残留 Illegal return；③Set-Content 写文件带 1 个 CRLF，normalize-eol 报 rewrite 0 但 baseline 扫得到，手工把 CRLF 换 LF；④ui-harness mount 渲染两帧，断言 seen.length ≥ 1；⑤本刀 prettier FAIL 真凶是残留 .tmp-fix.mjs（强制面扫到临时文件），临时文件用完即删。产物格式收敛同上刀（wantsLoadingMore 折两行 + 两处 useMemo 折单行）。基线抬到 1065 条静态声明 / `npm test` 1066 条（116 个用例文件）。                                                                                                                                                                                                              |
| 2026-12-02 | v1.2.78（第五十二刀 = 4.3.2 第十八刀）：find-dups 最后一块 26 行跨屏重复收掉——`useActiveSwitcher` + `usePanelLoader` 两个装配 hook 落在 `60-market-data.js`（useProviderLoaders 之后），90-exports 导出。`useActiveSwitcher`：70/80 仅 resetDomains 差异，**内联函数经 resetDomainsRef 转发、不进 useMemo deps**——第一版把内联函数放进 deps 曾让 apply 每帧新引用、连带 useProviderLoaders 的 loadProviders 每帧重建、80 分片首载 effect 每帧重跑成请求风暴（two-screen-e2e 两条用例红、单条 27s；修法照 useMarketActions 的 ref 转发同款，deps 只剩 [sessionId, setProviders, setTick, showNotice]）。`usePanelLoader`：70 带 onStateChange、80 不带，deps [onStateChange, sessionId, setPanel] 随实参自然分叉。autoActivatedRef 换会话重置 effect 归 `useProviderLoaders` 内自做（deps [sessionId]），两屏删各自 effect。测试 `active-switcher-hook` 4 条（bootHook 模式 + 反向静态守卫：两屏禁 createActiveSwitcher(/createPanelLoader( 内联装配、禁 autoActivatedRef.current = false、90 必须导出两 hook；screen-core-hook 的「骨架 state 归 hook 持有」改断言 core.autoActivatedRef === undefined）。事故与恢复链路记录：write 工具写含中文 .cjs 逐字符打散（60 分片坏过一次，git cat-file -p HEAD:<path> > tmp 恢复——CC Safety Net 拦 git restore；git archive HEAD                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | tar -x 做对照实验定位本刀回归；残留 .tmp/lib/client-head-tmp 必删否则质量门红）。基线抬到 1069 条静态声明 / `npm test` 1070 条（117 个用例文件）。 |
| 2026-12-02 | v1.2.79（第五十三刀 = 4.3.2 第十九刀）：两屏头部装配线收尾——`providers` 集合六行对象（phase/items/activeProviders/message）与 `panel` 信封三行（{phase, data, message}，phase 区分「还没取 / 取到了 / 取失败」）收进 `useScreenCore`，返回面加 providers/setProviders/panel/setPanel 四字段（全 20 字段）；70 分片删 :671-681 十一行、80 分片删 :769-781 十三行（含两行注释），两屏只解构 `core.providers`/`core.setPanel`。纯 state 搬家零行为变化：不动 deps、不动 effect，无第十八刀式引用风暴风险。测试 screen-core-hook 扩展：初始形状 deepEqual 钉死两个对象 + 反向静态守卫禁字面量加到八种并断言解构存在（用例数不变 1070）。施工路径优化：中文注释不进 ASCII 脚本（行号切割 + splice），node -e 内嵌转义在 PowerShell 双引号串里会爆——脚本走 .cjs 文件 + Set-Content，纯 ASCII 字符串用单引号字面量。产物 425167B。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 2026-12-02 | v1.2.80（第五十四刀 = 4.3.2 第二十刀）：设置页接线收口——`SettingsScreen` 的 notice 三件套（`noticePair` 三行 + `openNoticeScope` useMemo + `showNotice`）换成 `useScreenCore()` 解构，卸载清理改用 `core.noticeScope`，`openNoticeScope` 在 50 分片清零；`screen-core-hook` 反向守卫禁令扩到三个分片（50/70/80），`providers`/`setPanel` 正向解构断言只对两屏（设置页没有这两个 state）。用例数不变 1070。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 2026-12-02 | v1.2.81（第二十一刀 = 4.5 测试基建归一）：`node scripts/find-dups.mjs test` 报的 19 块跨文件逐字重复收掉 5 组（→14 块）——`test/kit-fixtures.mjs` 新增 `withFetchScript` / `withFetchQueue`（两种语义刻意不合并）/ `stubFetch` 三形状（handler 合同是断言写法的一部分）/ `loadActionKit` / `makeKit`；12 个测试文件纯搬家，用例数与断言强度零变化；剩余 14 块按 §2 逐条判「真差异不并」留档。至此 lib / test / scripts 三面 find-dups 全部清零或判档完毕                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 2026-12-02 | v1.2.84（第二十二刀 = 4.3.2 收尾）：MarketPopover 三块纯渲染（body 七态收场 / 来源开关组 / 当前专家条）从 557 行单函数切进 createPickerRenderers(deps)，组件体只剩数据整形与外壳； est/picker-renderers.test.mjs 新增 7 条。行抽取式施工（按行界搬原文再 shift 包装）比手转录稳，但机器拼装的分节错了四次：工厂段漏 return（sourcePills/body undefined）、组件体残留空 enderCurrentExpertBar(){ }（函数声明提升覆盖完整版，HEAD 对照法定位）、分片双空行让产物 prettier 假 diff 399 行（过滤空行逐行比确认只动空行）。静态守卫一条踩坑：data-popover-retry 不能进禁令——alerts 告警条合法共用，e2e 抓的。基线抬到 1076 条静态声明 / pm test 1077 条（118 个用例文件）。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 2026-12-02 | v1.2.85（第二十三刀 = 测试面收尾）：第二十二刀在 `picker-renderers.test.mjs` 照抄 panel 侧的 vnode 遍历辅助，find-dups 随即报回两块新逐字重复（flatten 段 27L + `findAllByType` 12L）——「切渲染制造新分叉」的现成案例。七件辅助（`flatten`/`textOfTree`/`findAllByName`/`findAllByType`/`findAllByAttr`/`tagsOf`/`stateTitles`，含各自的判据注释）收进 `test/kit-fixtures.mjs`，两文件删本地定义改 import；删除用平衡花括号脚本（锚点回吃紧邻注释块），删完无残留双空行。用例数零变化（15+7 条照旧跑绿），find-dups test 面 16 → 14 块，剩余全部在 4.5 判档名单内。基线维持 1076 条静态声明 / `npm test` 1077 条。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 2026-12-02 | v1.2.86（第二十四刀 = test 面可选链合规收尾）：`no-unnecessary-condition` 在 `no-restricted-syntax` 下不可用，改为人工盘点——test/ 面本已大面积使用 `??`/`?.`（168 处），真候选收敛到 6 处 `                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |                                                                                                                                                    | `兜底与 1 处`error && error.message`，全部改写为 `??`/`?.`形状；显式合同判定（dispose 契约的`typeof fn === 'function'`、计时器句柄的 `!== undefined`、注入形状的 `init !== undefined`）属断言对象，刻意保留并在此留档。用例数零变化，基线维持 1076 / 1077，find-dups 无新块，prettier 顺带修了 §3 表 v1.2.85 行的多余空格。 |
| 2026-12-02 | v1.2.87（第二十五刀 = oauth-flow 内部归一）：6 处超时脚手架（AbortController+setTimeout+sendFetch+text+clearTimeout）与 5 处宽松 JSON 解析收进 equestJsonWithTimeout（返回 {response,text,json}，json 为空/非 JSON 回退 {}），5 处 catch 包装（OAuthError 透传 + AbortError 判超时 + errorDetailText）收进 wrapOAuthFailure——rrorText 槽位保住动态注册旧文案形状（String(error?.message ?? error) 不附 cause，与 errorDetailText 的差异是行为面，写进用例钉死）。probeChallenge 失败返 null、fetchJson 严格 JSON（空响应单独分支）、pollDeviceToken 五分支业务逻辑保留。补 H 段 3 条：网络失败折成 OAuthError（where 前缀）、AbortError 折超时文案（默认 15000ms 与自定义 1234ms 各验一条 + transient/terminal 标志）、OAuthError 原样透传。npm test 1077→1080（108 个文件），基线 1079。踩坑：对账 diff 抓出 registerClient 文案差异——统一 errorDetailText 属于顺手改行为，靠「原文形状逐字对账」拦住；基线下限测试里有三处数字锚（test 名 / assert 文案 / total 比较），漏一处就整条红。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 2026-12-02 | v1.2.88（第二十六刀 = pollOAuthSession 收场归一）：设备码 / 服务端 / 授权码换令牌三处在 inishOAuthConnect 失败后的 18 行收场块逐字相同（仅缩进差 2 级），收进 ailedMountResult(providerId, store, sessionId, session, finished) 一处（endSession 之后），三处改一行调用；+26/-48 纯提取零行为变化，文件 1977→1955 行。用例数零变化（1080 条照旧绿）。施工踩坑：三处块体实为 18 行（if 行 + 17 行体），首试 17 行窗口把 }) 尾行错判——先打印三处原行再定窗口；逐字比对确认 b1===b2、b2/b3 仅缩进差后才动手。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 2026-12-02 | v1.2.89（第二十七刀 = 动作入口目录前置归一）：四处「findItem(await catalogItems(), id) + CONNECTOR_NOT_FOUND 信封」逐字同形前置块收进 requireCatalogItem(providerId, id) 一处（findItem 定义之后），调用方统一「const found = await requireCatalogItem(...); if (found.ok === false) return found; const item = found.item」三行；+28/-28 纯提取零行为变化，用例数零变化（1080 照旧绿）。刻意不收：getConnectorFor（state 分支）文案带 provider 前缀、disconnectFor 块形不同（item 缺席仍继续）——收编只认逐字同形。施工事故：两段式脚本第一段（插 helper）实际未落盘、第二段已把四处改掉，单文件测试当场 ReferenceError 抓住——多段脚本每段跑完立刻 node --check + 跑对应用例，不攒批。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
