/**
 * 基线守护：用例条数、逐文件语法、文件清点，以及「谁在 prettier 的强制面内」。
 *
 * 1.1 记录过入仓基线（226 条用例 / 49 个实现文件 / 16,513 行）。后续每组的改动都要能
 * 对着这份数字说话：条数只增不减，文件清单变化必须是显式的新增（provider 化会加目录）。
 * 1.2 引入豆包 provider 后条数基线升到 672（+446：五组 provider 用例 + 新增域用例）；
 * 1.2.2 补三条缓存失效反向用例后升到 678。
 *
 * 组 5 追加的一条是双向的：`.prettierignore` 既是「存量免检名单」，也是「新文件登记表」。
 * 只做单向检查（新文件在强制面内）会漏掉另一半——重写过的存量文件忘记从名单里划掉时，
 * 它既没被 prettier 守，也没人发现。
 */
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))

/**
 * 递归收集某个目录下的实现文件（POSIX 相对路径）。
 *
 * 必须是递归的：组 2 起实现分层了（`lib/provider/`、`lib/providers/<id>/`，
 * 组 3/4 还会加更多），单层 readdir 会「扫过目录、没扫到文件」，让这道地基变成假绿灯——
 * 文件真被删掉时它也照样照绿。
 */
function collectSources(dir) {
  const out = []
  const walk = (rel) => {
    for (const entry of readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const next = `${rel}/${entry.name}`
      if (entry.isDirectory()) walk(next)
      else if (entry.name.endsWith('.js') || entry.name.endsWith('.mjs')) out.push(next)
    }
  }
  walk(dir)
  return out.sort()
}

/** 计数口径与 1.1 基线一致：每个 .test.mjs 里行首的 test( / it( 各算一条。 */
function countCasesPerFile() {
  const dir = path.join(root, 'test')
  const out = {}
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.test.mjs')) continue
    const text = readFileSync(path.join(dir, name), 'utf8')
    out[name] = text.split('\n').filter((line) => /^\s*(test|it)\(/.test(line)).length
  }
  return out
}

test('the suite carries at least the 1081 cases it arrived with', () => {
  const perFile = countCasesPerFile()
  const total = Object.values(perFile).reduce((a, b) => a + b, 0)
  // 口径是「行首 test(/it( 的静态声明数」，比 node --test 报的条数少 1：有一处用例在循环里
  // 动态展开成两条。两个数字都只增不减，对账时按各自口径看。
  assert.ok(total >= 1081, `expected ≥1081 declared cases, got ${total}`)
})

test('every implementation directory keeps its 1.1 file inventory as a floor', () => {
  // 下限是「源仓搬来的文件一个都不许凭空消失」这道地基；分层后的新文件只会把实际值抬高。
  const floors = { lib: 20, scripts: 4, test: 22 }
  for (const [dir, floor] of Object.entries(floors)) {
    const files = collectSources(dir)
    const testFiles = dir === 'test' ? files.filter((f) => f.endsWith('.test.mjs')) : files
    assert.ok(
      testFiles.length >= floor,
      `${dir}: expected ≥${floor} files, got ${testFiles.length}`,
    )
  }
  // 分层目录必须真的被扫到，否则上面的下限只是在数顶层。
  const lib = collectSources('lib')
  for (const nested of ['lib/provider/registry.js', 'lib/providers/workbuddy/market.js']) {
    assert.ok(lib.includes(nested), `file inventory missed the nested module ${nested}`)
  }
})

test('no stray CRLF made it into the tracked sources', () => {
  // .gitattributes 声明 eol=lf；工作区只要混进 CRLF，release.mjs 就会被 git 的 stderr 警告坑到。
  // 递归：分层目录里的新文件同样是发布产物，漏扫等于给它们开免检。
  for (const dir of ['lib', 'scripts', 'test']) {
    for (const rel of collectSources(dir)) {
      const text = readFileSync(path.join(root, rel), 'utf8')
      assert.ok(
        !text.includes('\r\n'),
        `${rel} contains CRLF — run node scripts/normalize-eol.mjs --write`,
      )
    }
  }
})

/* ------------------------------------------------------------------ *
 * prettier 强制面：清单 = 登记表
 * ------------------------------------------------------------------ */

/**
 * 把 `.prettierignore` 读成「目录前缀」与「精确文件」两张表。
 *
 * 这里刻意不实现通配：清单里出现 `*` 时直接判违规，因为通配会让两种错误同时隐形——
 * 新文件自动被排除（没人发现它没进强制面），存量文件被顺手豁免（没人发现它没被守）。
 */
function readIgnoreList() {
  const text = readFileSync(path.join(root, '.prettierignore'), 'utf8')
  const dirs = []
  const files = []
  const wildcards = []
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#')) continue
    if (line.includes('*') || line.includes('{') || line.includes('?')) {
      wildcards.push(line)
      continue
    }
    const normalized = line.replace(/^\//, '')
    if (line.endsWith('/')) dirs.push(normalized)
    else files.push(normalized)
  }
  return { dirs, files, wildcards }
}

/** 相对路径是否被清单排除（= 免检）。 */
function ignoredBy(rel, list) {
  if (list.files.includes(rel)) return true
  return list.dirs.some((dir) => rel === dir.slice(0, -1) || rel.startsWith(dir))
}

/** 本仓（组 2 起）新建/重写的文件：必须在强制面内。 */
const ENFORCED_BY_CONSTRUCTION = [
  'lib/client.js',
  'lib/provider/status.js',
  'lib/provider/routes.js',
  'lib/provider/registry.js',
  'lib/provider/contract.js',
  'lib/provider/active-set.js',
  'test/hook-order.test.mjs',
  'test/settings-card.test.mjs',
  'test/route-lifecycle.test.mjs',
  'test/baseline.test.mjs',
  'test/ui-harness.mjs',
  'test/two-screen-e2e.test.mjs',
  'test/temp.mjs',
  'test/temp-dirs.test.mjs',
  'test/harness-guards.test.mjs',
  // 豆包 provider（1.2.0）：五个新用例文件与它的实现目录同批入仓，必须一起落在强制面内。
  'test/doubao-cookies.test.mjs',
  'test/doubao-experts.test.mjs',
  'test/doubao-skills.test.mjs',
  'test/doubao-connectors.test.mjs',
  'test/doubao-provider.test.mjs',
  'lib/providers/doubao/index.js',
  'lib/providers/doubao/hosts.js',
  'lib/providers/doubao/paths.js',
  'lib/providers/doubao/cookies.js',
  'lib/providers/doubao/auth.js',
  'lib/providers/doubao/login.js',
  'lib/providers/doubao/http.js',
  'lib/providers/doubao/experts.js',
  'lib/providers/doubao/skills.js',
  'lib/providers/doubao/connectors.js',
  'docs/e2e-baseline.md',
  'docs/connector-market.md',
  // 1.2.12：patch 写入口提成独立模块，读-改-写这道闸从此只有一处判定。
  'lib/patch-writer.js',
  'test/patch-writer.test.mjs',
  // 1.2.13：连接器状态词表跨层一致性（分组层曾另起一套词表，把 provider 筛过的结果滤空）。
  'test/connector-domain-status.test.mjs',
  // 1.2.14：连接器授权五动作提成共用模块，两屏只注入差异。
  // 分片源在 `/lib/client/` 免检目录里（见 `test/client-build.test.mjs` 的登记），
  // 所以这里只登记它的用例；产物由构建核对守住。
  'test/connector-auth-kit.test.mjs',
  // 1.2.15：两屏重复的显示名/冲突归属、技能安装卸载各收敛成一份实现。
  'test/client-name-helpers.test.mjs',
  'test/client-skill-actions.test.mjs',
  // 专家选择两屏共用一份实现：回执文案、副作用（清三域缓存 vs 加 tick）、providerId
  // 是否随行发出，原先两屏各一套。
  'test/client-expert-actions.test.mjs',
  'test/client-providers-fetch.test.mjs',
  'test/account-view.test.mjs',
  // 1.2.20：两条路由树共用的前置闸（405 / 同源 403 / 读体 400）收进 lib/http.js，
  // 22 处手写样板清零；这条用例守的是三件闸的形状与放行条件。
  'test/http-gates.test.mjs',
  // 1.2.21：市场内联认证四动作提成共用模块，两屏只注入差异（scope / refresh /
  // getCurrent）。分片源在 `/lib/client/` 免检目录里，所以只登记用例。
  'test/inline-auth-kit.test.mjs',
  // 1.2.60：登录回执判据归一。四条判据（信封解开 / `done !== true` 是等待 /
  // `pendingLoginError` 才算终态失败 / 发起回执必须有 loginId）此前在设置页与
  // 两个内联入口的四个函数里各写一遍且逐字相同。真分叉的后果是：同一个库在
  // 设置页能登录、在工作台把「还没扫码」当失败，用户扫完码那个入口永远停在未认证。
  'test/login-judgement.test.mjs',
  // 1.2.66：跨文件重复块扫描从 §6 的内联 N=6 滑窗提成脚本——旧写法跑出来全是
  // `useState` 样板噪声（两屏天然相同），等于「扫描器写坏了照样全绿」。脚本本身
  // 必须可证伪：极大长度、阈值挡噪声、client.js 排除、注释不算分叉，各带反向控制。
  'scripts/find-dups.mjs',
  'test/find-dups.test.mjs',
  // 1.2.61：工作台三块无状态渲染（一行条目 / 内联认证框 / 技能分区）从 `SessionPanel`
  // 这个一千多行单函数里切出来。分片源在 `/lib/client/` 免检目录里，所以只登记用例。
  // 切它的理由是可测性：切之前「连接器行带不带工具数」「市场未认证退不退到认证框」
  // 这类判据只能靠人工看界面，`test/hook-order.test.mjs` 只保住了「hook 不许写在
  // 条件 return 之后」这条底线。
  'test/panel-renderers.test.mjs',
  // 1.2.22：连接器「状态标签 + 动作按钮」的判定从两屏各自的分支收敛成
  // `lib/client/20-utils.js` 的 connectorActionPlan()；屏 A 的 ConnectorBlock 是
  // 从未删除的第二套判定，两屏已经漂移（external 一边有清除授权、一边没有）。
  'test/connector-action-plan.test.mjs',
  // 1.2.52：判定与组装再分一层。`connectorActionPlan()` 只给描述，把它摆成 button
  // 的那段组装曾写在两个渲染器里且已分叉：设置页只认三个 data、会话面板认五个；
  // `aria-pressed` / `busyLabel` / onClick 包一层各只有一边有。收敛到
  // `connectorActionButtons()` 后，缺 handler 也不再静默——`missing` 会报出来。
  'test/connector-action-buttons.test.mjs',
  // 1.2.53：注入点归一。`typeof settings.x === 'function' ? x : 空实现` 在两个
  // auth kit 里共写七遍，漏归一的后果是 `settings.refresh()` 直接 TypeError，
  // 而正确形态是「没注入就不刷新」的静默降级。
  'test/optional-injection.test.mjs',
  // 1.2.54：DPAPI 子进程调用提成独立模块（安全边界，抽之前两处各写一遍）
  'test/dpapi-shared.test.mjs',
  // 1.2.55：上游重试语义提成独立模块（RetryableError 必须同一个类，两份实现会让 instanceof 恒 false）
  'test/retry-shared.test.mjs',
  // 1.2.56：未注册 provider 的信封（码 / 文案 / 已注册清单）收成
  // lib/provider/errors.js 的 unknownProviderFailure() 一处。
  'test/unknown-provider-shared.test.mjs',
  // 1.2.57：连接器/账号动作集收成契约层一处
  'test/action-sets-shared.test.mjs',
  // 1.2.23：死导出守卫。`CONNECTOR_STATES` 与 `providerRouteOf` 都曾长期零消费——
  // 前者被改成转发后没人 import，后者从写下的那天起没人调过。
  'test/dead-exports.test.mjs',
  // 1.2.24：无障碍语义守卫。DESIGN.md 的 `## Components` 表逐行写了「视觉承载 /
  // 程序承载」，但表本身不执行——`aria-required`、`aria-controls`、roving tabIndex
  // 漏掉时界面「看起来没问题」，读屏侧什么都没有。这条用例把那张表变成可判定条件。
  'test/a11y-semantics.test.mjs',
  // 1.2.25：`ComposerEntry` 932 行、17 个 state，第一步先把 75 行纯 DOM 的锚点测量
  // 抽成 `usePopoverAnchor`。它自己只取决于三件事：量哪个节点、点在哪算「里面」、
  // 什么时候关——留在原地时改胶囊任何一处都要穿过它才能读到 render。
  'test/popover-anchor.test.mjs',
  // 提示条与搜索防抖的共用 scope：抽之前三屏各抄一份提示条逻辑，其中设置页那份
  // 根本没有定时器（提示条永久留在屏幕上）；两屏各抄一份防抖，「回车前取消待发
  // timer」这一步少清一次就会按旧词、新词各查一遍。两条都不是渲染问题，两屏 e2e
  // 照不到——只能直接驱动 scope。
  'test/notice-scope.test.mjs',
  // 两个屏各写一份「这个域还能不能问远端」，四处已经漂移：屏 B 的搜索框那份
  // 忘了判域，连接器域的输入也会排一次远端请求。抽成三个函数后由这条用例守着。
  'test/market-remote-search.test.mjs',
  // 「本会话启用哪几家库」原先两个屏各写一份：一份拿已算好的布尔决定增删、一份
  // 拿 indexOf 的 -1；读 id 列表一份按 Array.isArray、一份按 phase === 'ready'
  // （后者在回填后必然返回空数组，表现为刚勾上的库当场从胶囊里消失）；新会话自动
  // 全选一份内联 POST、一份复用切换函数，副作用不同。
  'test/provider-selection.test.mjs',
  // 域取数状态的八字段原先在两个屏手写六次，字段集互不一致：retryGroup 的 loading
  // 只写三字段，hasMore 变 undefined，下游 `current.hasMore !== true` 静默早退——
  // 「点一次单库重试，加载更多按钮就没了」。合并分组也是两份，一份去重一份不去重。
  'test/domain-state.test.mjs',
  // 同一份「本会话停用了哪些连接器」有三个回填点，都只读 `groups[0].disabled`，且都写成
  // 「读到数组时才写回」。分组为空时（没启用任何库、或该域取数失败）什么都不写，旧表留在
  // `disabledConnectors` 里——切库之后新库的行会被上一家的停用 id 误标成「本会话停用」，
  // 「已停用」分类还会列出已经不属于当前集合的条目。各分组挂的本来就是同一份全量表，
  // 按并集去重取即可。
  'test/connector-disabled-ids.test.mjs',
  // 取数中与取数失败的收场：旧实现三种写法——换搜索词保住全部字段、单库重试只保 groups、
  // 胶囊整域加载连 groups 都不保；失败侧一处整域换错误页、一处只弹提示不改 phase。
  'test/domain-carry.test.mjs',
  // 「读 Provider 集合」原先两个屏各一份，三处漂移：成功分支一处不写 `message`
  // （退化成 `undefined`）、失败分支一处 `void error` 把原因吞掉且根本没有 error 态
  // 渲染（三个胶囊的数字全变 0，看起来像「我什么都没选」）、自动全选一处内联
  // `postJson` 一处复用 `applyActive`（前者没有回填、没有 tick、没有换库后作废域缓存）。
  'test/provider-loader.test.mjs',
  // 「读本会话面板状态」原先两个屏各一份，装成两种形状：屏 A 带 `{phase, data, message}`
  // 信封、失败把 `messageOf(error)` 落进 `message`；屏 B 是裸 payload、失败 `setPanel(null)`
  // 且 `void error`——「读失败」与「还没取」都是 `null`，专家胶囊的副标题在失败时退化成
  // 空串，和「一个专家都没用过」长得一样。而面板承载专家与分类两组数据，读不到就整片
  // 退回「没有专家」+「内置分类」，是一个看起来完全正常的空态。
  'test/panel-loader.test.mjs',
  // 分页参数归一原先有四份实现（workbuddy 上限 24、豆包 experts 与 skills 各一份上限 60、
  // webui 目录视图第三份手写 `Math.min(..., 60)`），四个上限四个默认值，改一处不生效。
  // 收敛到 `lib/util.js` 的 clampPage/clampPageSize 后，这条用例除了驱函数本身，还静态扫
  // 那四个文件，确认没人又长出第五份。
  'test/pagination-clamp.test.mjs',
  // 错误文案归一原先有 4 份同名 messageOf（connector / connector-credentials / wb-accounts /
  // wb-login）加 22 处内联三元，另有一处 `String(error ?? '')`。同一个入参三种文案：null 得到
  // "null" 或 ""，裸对象得到 "[object Object]" —— 这两串在本仓被当成事故形态登记在
  // `test/connector-credentials.test.mjs:66`。收敛到 lib/util.js 后由这条用例守着：一半驱函数，
  // 一半静态扫那 16 个文件，确认没人又长出第二份。
  'test/error-message.test.mjs',
  // URL 拼接原先在 workbuddy 的 market.js:17 与 portal.js:7 各有一份逐字相同的实现。
  // 它们拼出来的地址紧接着要过 assertAllowedUrl()，而白名单判的是 new URL(url).host ——
  // 两份实现一旦分叉（少一个分隔斜杠），host 就会解析成别的值，白名单不是被绕过就是被误拦。
  'test/url-join.test.mjs',
  // 二次确认框的挂载原先三个屏各抄一份十二行回调。里面藏着两条顺序：「先关框再执行 run」
  // （反了会让 run 里弹出的下一个框被随后的 setConfirm(null) 清掉，用户看到框闪一下什么都没
  // 发生），以及「run 缺失或不是函数时只关框不抛」。收敛到 openConfirmDialog 后，这条用例
  // 一半驱函数、一半静态扫三屏，判据钉在「谁直接挂了 ConfirmDialog」而不是 onCancel 这个名字
  // （后者别的对话框也在用，拿它当判据会误伤 ConnectorTokenDialog / InlineAuthBox）。
  'test/confirm-dialog.test.mjs',
  // 「哪些错误码算需要人再授权一次」原先有三份后端实现（workbuddy 的 isAuthFailure、
  // connector-store 内联在 OAuth catch 里的同一组码、webui 的 FAILURE_STATUS 把五个码映射
  // 401）加一份前端实现，成员各不相同。分歧是有后果的：把 CREDENTIALS_MISSING 当成「需要
  // 授权」，宿主没装凭据服务时面板会弹一个永远登录不成功的框；把 LOGIN_EXPIRED 算进去，
  // 一次扫码超时会让市场分区顶着「未认证」标签。收敛到 lib/provider/errors.js 的
  // isAuthRequiredCode() 后，这条用例一半驱函数钉成员集，一半静态对账钉住「后端只剩一份
  // 清单」与「前端那份逐字一致」。
  'test/auth-required-codes.test.mjs',
  'test/failure-status.test.mjs',
  // 「取下一页」必须按域取数：`createDomainPager()` 收 `loadMore(kind)`，而会话面板
  // 原先的调用点是零参 `loadMore()`、`readDomain` 也忽略入参——两边各让一步恰好能跑。
  // 任一侧对齐（把 `readDomain` 改成按入参取，这本来是正确写法）就会让按钮永久失效
  // 且不报错，而且没有任何既有用例会变红。
  'test/panel-load-more.test.mjs',
  'test/connector-refresh-guard.test.mjs',
  // 1.2.68：两屏四段 kit 装配（inlineAuth / expert / skill / connectorAuthKit + 两镜像
  // ref + toggleConnector）收进 60-market-data.js 的 useMarketActions() 一处——第七刀
  // 切完市场浏览线后，剩下的「技能安装线 + 连接器授权线」也整线搬走，两屏注入差异
  // （refresh 目标、labelOf、onAuthorized/onEnabled、停用表来源），判据逐字迁移。
  // 镜像 ref 不在返回面（消费方只读 state，ESLint 抓过解构死别名）。
  'test/market-actions-hook.test.mjs',
  // 1.2.70：会话面板的取数动作（domain state + 镜像 ref + 远端搜索 / 单库重试 /
  // 授权后刷新连接器域）收进 60-market-data.js 的 useSessionPanelDomain() ——
  // 第六刀（useComposerMarket）同款：守卫与收场判据只写一处，面板体只剩装配。
  // 旧静态守卫（connector-refresh-guard / panel-load-more）锚点随实现搬家。
  'test/session-panel-domain.test.mjs',
  // 1.2.71：连接器纯函数段（14 函数 + SELF_PACKAGE/MCP_PREFIX + 兜底）从 connectors.js
  // 抽成 lib/connectors-shared.js——只读切分，行为零变化，门控红线（connectorNamesFor /
  // applyNow）未触碰。用例一半驱动搬走的纯函数，一半静态守卫「connectors.js 不再内联、
  // shared 必须导出全套」。
  'lib/connectors-shared.js',
  'test/connectors-shared.test.mjs',
  // 1.2.72：/dsh-bazaar/* 路由的失败信封映射与纯视图/格式化助手抽成 lib/webui-shared.js
  // ——只读切分，行为零变化；FAILURE_STATUS / failureStatus 经 webui.js re-export，
  // 消费方契约面不变。用例驱动全部助手 + 静态守卫「webui.js 不再内联、shared 导出全套」。
  'lib/webui-shared.js',
  'test/webui-shared.test.mjs',
  // 1.2.73：workbuddy 连接器库的顶层常量与空 store 构造抽成
  // lib/providers/workbuddy/connector-store-shared.js——只读切分，行为零变化；
  // DEFAULT_DEVICE_FLOW_CLIENTS 经 connector-store.js re-export，契约面不变。
  // 工厂体内函数全部闭包共享（stores Map + options 注入），无第二切线。
  'lib/providers/workbuddy/connector-store-shared.js',
  'test/connector-store-shared.test.mjs',
  // 1.2.74：doubao 连接器上游的顶层纯段（25 个常量与纯函数）抽成
  // lib/providers/doubao/connectors-shared.js——只读切分，行为零变化；
  // PROVIDER_ID / describeConnector / buildPatchSnippet 经 connectors.js re-export，
  // 测试契约面不变。切分脚本一次性锚点成刀（行号无关），避免逐段删的行号漂移。
  'lib/providers/doubao/connectors-shared.js',
  'test/connectors-shared-doubao.test.mjs',
  // 1.2.75：SettingsScreen 的「面板取数线」（panes state + loadPane + refreshPane
  // + reloadAccounts/reloadConnectors）收进 lib/client/60-market-data.js 的
  // useSettingsPanes——前端 hook 线，判据逐字搬（状态块失败整页进错误态、
  // 单块重取共用 paneEntries 相位判定）；paneEntries 顺手搬进 20-utils.js
  // （纯函数，50/60 两个分片都要用）。
  'test/settings-panes.test.mjs',
  // 1.2.76：SettingsScreen 的「动作线」（ui/confirm/tokenTarget 三份 state +
  // 七段动作 + 启用开关 + pending 续轮询）收进 useSettingsLogin——判据逐字搬，
  // 直登分流改走注入的 readListItems（列表 state 留在组件体，「保留当前选中项」
  // 语义不走 hook）；login-judgement 的调用锚随刀搬到 60 分片。
  'test/settings-login.test.mjs',
]

test('新建与重写的文件都在 prettier 强制面内（含反向控制）', () => {
  const list = readIgnoreList()
  assert.deepEqual(list.wildcards, [], '免检名单不接受通配：它必须逐条点名')

  // 反向控制：一个真实存量文件必须落在免检面，否则「新文件不在免检面」可能只是因为整张表读空了。
  assert.equal(ignoredBy('lib/auth.js', list), true, '存量文件 lib/auth.js 应仍在免检名单里')
  // 反向控制：清单里没登记的路径必须判成「在强制面内」，避免判定函数恒真。
  assert.equal(ignoredBy('lib/brand-new-module.js', list), false)

  const missing = ENFORCED_BY_CONSTRUCTION.filter((rel) => {
    assert.equal(existsSync(path.join(root, rel)), true, `${rel} 不存在，登记表已过期`)
    return ignoredBy(rel, list)
  })
  assert.deepEqual(
    missing,
    [],
    `这些文件被 .prettierignore 排除了，等于既没被 prettier 守也没人发现：\n${missing.join('\n')}`,
  )
})

/**
 * .gitignore 里逐行点名的「本机才有的产物」（如 package-lock.json）允许被
 * .prettierignore 登记却不要求存在于磁盘——干净克隆没有它，不等于死条目。
 * 只认精确文件名与目录行，与 readIgnoreList 同一纪律：不接受通配。
 */
function readGitignoredNames() {
  const text = readFileSync(path.join(root, '.gitignore'), 'utf8')
  const out = new Set()
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#') || line.includes('*')) continue
    out.add(line.replace(/^\//, ''))
  }
  return out
}

test('免检名单与磁盘双向对账：没有漏登记，也没有已重写的死条目', () => {
  const list = readIgnoreList()
  const gitignored = readGitignoredNames()
  const walked = [
    ...collectSources('lib'),
    ...collectSources('scripts'),
    ...collectSources('test'),
    ...collectDocs(),
    'README.md',
  ]

  // 死条目：清单里点名了，磁盘上却找不到——通常是文件改名/删除后忘了划掉。
  // 例外：.gitignore 逐行点名的本机产物（package-lock.json 等）在干净克隆里本就不存在，
  // 登记它是为了让「本地有它时」也别被 prettier 改写，不算死条目。
  const dead = list.files.filter((rel) => !existsSync(path.join(root, rel)) && !gitignored.has(rel))
  assert.deepEqual(dead, [], `免检名单里有已不存在的文件，请划掉：\n${dead.join('\n')}`)

  // 漏登记的反面：被免检的文件必须就是清单点名的文件（目录前缀下的存量按目录整体免检）。
  const ignored = walked.filter((rel) => ignoredBy(rel, list))
  const named = new Set(list.files)
  const unorthodox = ignored.filter((rel) => {
    if (named.has(rel)) return false
    return !list.dirs.some((dir) => rel.startsWith(dir) && !isThisGroupsRewrite(rel))
  })
  assert.deepEqual(
    unorthodox,
    [],
    `这些文件被某个目录前缀顺手豁免，但它们不是该目录的存量：\n${unorthodox.join('\n')}`,
  )
})

/** 组 5 重写过的文件：不允许被「目录整体免检」这种模糊理由塞回免检面。 */
function isThisGroupsRewrite(rel) {
  return (
    rel === 'docs/e2e-baseline.md' || rel === 'docs/releases/v1.0.0.md' || rel === 'lib/client.js'
  )
}

function collectDocs() {
  const out = []
  const walk = (rel) => {
    for (const entry of readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const next = `${rel}/${entry.name}`
      if (entry.isDirectory()) walk(next)
      else if (entry.name.endsWith('.md')) out.push(next)
    }
  }
  walk('docs')
  return out.sort()
}
