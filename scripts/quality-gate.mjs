/**
 * 一条命令跑完全部质量门：行尾 → 逐文件语法 → 用例与条数 → ESLint（存量走抑制清单）→
 * ESLint 抑制清单增量门禁 → Prettier。
 *
 * 为什么要「跑两遍 ESLint」：`--suppress-all` 的清单是按 file+rule 记**计数**的，
 * 只看退出码的话，同一个文件同一条规则再犯一次会被既有计数默默吃掉，CI 照样绿。
 * 所以第二遍用一份空的抑制清单拿**原始违规**，与提交的 eslint-suppressions.json 对账：
 * 任何新增条目或计数增长都判失败。这就是任务 1.5 要求的「新增抑制条目数必须为 0」
 * 与「新增违规确实会报错」两条门禁；自测见 test/quality-gate.test.mjs。
 *
 * Prettier 的强制面 = 未被 .prettierignore 排除的文件；该文件逐个点名排除源仓搬来的存量，
 * 因此「本次新建/改动的物料必须格式化」是默认效果（组 5 再加静态扫描断言新增文件都在面内）。
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import { forward, tapPassCount } from './spawn-util.mjs'

// 1.1.0 入仓时是 226 条；1.2.0 引入豆包 provider 后升到 672；1.2.2 补三条缓存失效用例后升到 677；
// 1.2.5 补连接器授权七条用例后升到 684；1.2.22 补连接器动作判定五条用例后升到 789；1.2.23 补死导出守卫与豆包白名单覆盖后升到 791；
// 1.2.25 把 ComposerEntry 的锚点测量抽成 usePopoverAnchor 并补四条用例后升到 799；
// 1.2.26 把三屏各抄一份的提示条与两屏各抄一份的搜索防抖抽成 openNoticeScope / openDebounce，
// 补四条用例后升到 803；
// 1.2.27 把「这个域还能不能问远端」的三处判定（输入防抖 / 切分类 / 清空搜索）从两个屏
// 收成 supportsRemoteSearch / reloadOnCategory / hasRemoteFilter，补四条用例后升到 807；
// 1.2.28 把「本会话启用哪几家库」的增删、读 id 列表、新会话自动全选、以及切换本身
// 收成 toggleInList / activeProviderIds / autoActivatePlan / createActiveSwitcher，
// 补四条用例后升到 811；
// 1.2.29 把域取数状态的字面量收成 domainState()（八字段一次写全）、让单库重试复用
// mergeDomainGroups()（原先另写一份只替换不去重，重试一次就让同一行出现两遍，还把
// hasMore/page/total 一起丢了），补四条用例后升到 815；
// 1.2.32 把「选中专家」收成 createExpertActionKit()：两屏的回执文案（「已选择 X：下一条
// 消息生效」vs「已选用 P · X（下一条消息生效）」）与副作用（一屏清三域缓存、一屏加 tick）
// 都已漂；补三条用例后升到 825。
// 1.2.31 把「取数中 / 取数失败」的收场收成 domainLoading() / domainFailed()：旧实现里
// 单库重试失败只弹提示不改 phase，那一域永久停在 loading（分组还在、hasMore 已是 false，
// 界面一直转圈且没有出口）；换搜索词失败则整域换成错误页，把已经取好的内容一起抹掉。
// 补三条用例后升到 822。
// 1.2.30 把「本会话停用了哪些连接器」的读法收成 disabledIdsOf()（各分组挂的是同一份
// 全量表，按并集去重取；原先三处只读 groups[0] 且「读到数组才写回」，分组为空时旧表
// 留着不清，切库后新库的行被上一家的停用 id 误标成「本会话停用」），补四条用例后升到 819。
// 1.2.63 把会话面板剩下五块纯渲染（页签键盘漫游、Provider 前置三态、面板失败横幅、
// 工作台正文三支、加载更多）也切进 createPanelRenderers()，补五条用例后升到 966。
// 1.2.64 把授权弹层接线（authDialogProps 七个属性）从两屏各写一遍收进 25-connector-auth.js
// 一处（onClose 已分叉、needs-token 退路文案两屏各写、「读当前授权 + 判空」各散三处），
// 补四条用例后升到 970。
// 1.2.65 把两屏各手拼的「先查已启用、再退回全量」候选列表收成 providerNamer() 一处
// （胶囊漏了退回档，会让已禁用的冲突来源显示成裸 id），补三条用例后升到 975。
// 1.2.66 把 §6 的重复块扫描提成 scripts/find-dups.mjs（极大连续相同块，替掉
// 全是样板噪声的内联 N=6 滑窗），配套四条可证伪用例后升到 979。
// 门槛只升不降：它守的是「不许有人删用例让检查变绿」，不是「当前有多少条」。
// 口径取「行首 test(/it( 的静态声明数」，与 test/baseline.test.mjs 同一套计数；node --test 实跑会
// 多 1 条（api-http-chain 的 CHAINS 循环把一条声明展开成两条），所以这里留 1 条余量而不是卡死。
export const MIN_TESTS = 1081
const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const SUPPRESSIONS = path.join(root, 'eslint-suppressions.json')
const ESLINT_BIN = path.join(root, 'node_modules', 'eslint', 'bin', 'eslint.js')
const PRETTIER_BIN = path.join(root, 'node_modules', 'prettier', 'bin', 'prettier.cjs')
const TARGETS = ['lib', 'scripts', 'test']

/** 读抑制清单为 Map（key = '相对路径::规则'）；文件不存在按空基线处理。 */
export function readBaselineSuppressions(file) {
  let raw
  try {
    raw = readFileSync(file, 'utf8')
  } catch {
    return new Map()
  }
  const out = new Map()
  for (const [fileKey, rules] of Object.entries(JSON.parse(raw))) {
    for (const [rule, spec] of Object.entries(rules || {})) {
      out.set(fileKey + '::' + rule, Number(spec && spec.count) || 0)
    }
  }
  return out
}

/** 把 { 'file': { 'rule': n } } 折算成与基线同一套 key。 */
export function flattenViolations(byFile) {
  const out = new Map()
  for (const [fileKey, rules] of Object.entries(byFile)) {
    for (const [rule, count] of Object.entries(rules || {})) {
      out.set(fileKey + '::' + rule, Number(count) || 0)
    }
  }
  return out
}

/**
 * 基线之外出现的新条目、或既有条目的计数增长，都算「新增违规」。
 * 返回条目而不是布尔值，报错才能指名道姓（哪个文件哪条规则从几涨到几）。
 */
export function diffSuppressionBaseline(current, baseline) {
  const growth = []
  for (const [key, count] of current) {
    const allowed = baseline.get(key)
    if (allowed === undefined) growth.push({ key, before: 0, after: count, kind: 'new-entry' })
    else if (count > allowed)
      growth.push({ key, before: allowed, after: count, kind: 'count-growth' })
  }
  return growth
}

/** ESLint --format json → { '相对/路径': { '规则': 条数 } }（只计 severity 2）。 */
export function countErrors(report, rootDir) {
  const byFile = {}
  for (const entry of report) {
    const key = path.relative(rootDir, entry.filePath).split(path.sep).join('/')
    for (const message of entry.messages || []) {
      if (message.severity !== 2) continue
      byFile[key] = byFile[key] || {}
      const rule = message.ruleId || '(parse-error)'
      byFile[key][rule] = (byFile[key][rule] || 0) + 1
    }
  }
  return byFile
}

function shell(cmd, args, options = {}) {
  const result = spawnSync(cmd, args, { cwd: root, encoding: 'utf8', ...options })
  return {
    status: result.status,
    stdout: String(result.stdout || ''),
    stderr: String(result.stderr || ''),
  }
}

const checks = []
function record(name, ok, detail) {
  checks.push({ name, ok, detail })
  // 走 forward()（process.stdout.write）而不是 console.log：本文件在 scripts/ 下，
  // no-console 对 scripts/ 生效，而门禁的输出是被用例断言的契约。用现成的转发口，
  // 不给自己的新文件开抑制条目（新文件必须零新增条目，见上面的纪律）。
  forward((ok ? 'PASS' : 'FAIL') + '  ' + name + (detail ? '  — ' + detail : '') + '\n')
}

export async function main() {
  // [1/6] 行尾：dry-run 诊断；真有 CRLF 漂移就说明有人绕过了 .gitattributes。
  const eol = shell(process.execPath, ['scripts/normalize-eol.mjs'])
  const eolOut = (eol.stdout + eol.stderr).trim()
  const eolMatch = /rewrite (\d+)\/\d+/.exec(eolOut)
  record(
    'eol=lf（normalize-eol.mjs dry-run）',
    eol.status === 0 && eolMatch !== null && Number(eolMatch[1]) === 0,
    eolOut,
  )

  // [2/6] 逐文件 node --check：lib/*.js、scripts/*.mjs、test/*.mjs 一个都不能漏。
  // 逻辑在 scripts/check-syntax.mjs：独立文件而非内联 -e（内联时字符串里的换行转义会被
  // 外层模板字面量吃掉一层，语法检查自己先 SyntaxError——1.5 落位时真踩过）。
  const syntax = shell(process.execPath, ['scripts/check-syntax.mjs'])
  const syntaxOut = (syntax.stdout + syntax.stderr).trim().replace(/\r?\n/g, '; ')
  record(
    'node --check（' + syntaxOut + '）',
    syntax.status === 0 && !syntaxOut.includes('CHECK_FAIL'),
    '',
  )

  // [3/6] 用例：全绿且条数 ≥ MIN_TESTS（口径与 test/baseline.test.mjs 的静态计数一致）。
  // `--test-reporter=tap` 是必需的：node 22+ 的默认 spec 报告器输出 `ℹ pass 698`，
  // 而 tapPassCount 读的是 TAP 的 `# pass 698`。不带这个参数时 pass 恒为 null，
  // 门禁会把「读不到」当成「没过」——本机 node 26 上真踩过这一条。
  const tests = shell(process.execPath, ['--test', '--test-reporter=tap', 'test/*.test.mjs'])
  const pass = tapPassCount(tests.stdout)
  const failMatch = /^# fail (\d+)$/m.exec(tests.stdout)
  const failed = failMatch === null ? null : Number(failMatch[1])
  record(
    'node --test（pass ' +
      (pass === null ? '?' : pass) +
      ' / fail ' +
      (failed === null ? '?' : failed) +
      '，口径 ≥ ' +
      MIN_TESTS +
      '）',
    tests.status === 0 && pass !== null && pass >= MIN_TESTS && failed === 0,
    tests.status === 0 ? '' : tests.stdout.slice(-400) + tests.stderr.slice(-200),
  )

  // ── ESLint 三段：顺序与写法都是被一次真实事故逼出来的 ─────────────────────
  //
  // 纪律：`--suppress-all` 会**改写** `--suppressions-location` 指向的文件。把它指向提交进
  // 仓库的 eslint-suppressions.json 时，门禁每跑一次就把当轮新违规自动登记进基线；下一遍
  // 再拿同一份文件当基线比对，增量恒为 0 —— 「新增违规必须报错」在结构上不可能失败，而且
  // 不报任何错。1.5 落位时真翻过车：植入 2 条真违规，门禁仍 6/6 绿。
  //
  // 因此检查路径全程只读，三段都用临时清单；要重建基线只能显式跑 npm run lint:baseline。
  const scratch = mkdtempSync(path.join(tmpdir(), 'bazaar-gate-'))
  const emptyLedger = path.join(scratch, 'empty-suppressions.json')
  writeFileSync(emptyLedger, '{}', 'utf8')
  const ledgerBefore = readFileSync(SUPPRESSIONS, 'utf8')

  // [4/6] 原始违规扫描：空清单跑一遍，拿到不被任何历史抑制掩盖的真实违规，再与基线对账。
  const raw = shell(
    process.execPath,
    [ESLINT_BIN, ...TARGETS, '--suppressions-location', emptyLedger, '--format', 'json'],
    { maxBuffer: 64 * 1024 * 1024 },
  )
  let growth
  let detail = ''
  try {
    growth = diffSuppressionBaseline(
      flattenViolations(countErrors(JSON.parse(raw.stdout || '[]'), root)),
      readBaselineSuppressions(SUPPRESSIONS),
    )
  } catch (error) {
    growth = undefined
    detail = 'ESLint JSON 解析失败：' + (error && error.message)
  }
  if (growth !== undefined) {
    detail =
      growth.length === 0
        ? '原始违规与 eslint-suppressions.json 逐条相符'
        : growth.map((g) => g.key + ' ' + g.before + '→' + g.after + '(' + g.kind + ')').join('; ')
  }
  record(
    'eslint 抑制清单增量门禁（新增条目必须为 0）',
    growth !== undefined && growth.length === 0,
    detail,
  )

  // [5/6] 按提交的清单放行存量：不带 --suppress-all，因此这一遍只读。
  const honoring = shell(process.execPath, [
    ESLINT_BIN,
    ...TARGETS,
    '--suppressions-location',
    './eslint-suppressions.json',
  ])
  record(
    'eslint（存量走抑制清单，只读）',
    honoring.status === 0,
    (honoring.stdout + honoring.stderr).trim().slice(0, 400),
  )
  // 门禁跑完必须一个字节都不改基线：改了等于下一轮看不见新增违规。
  record(
    'eslint-suppressions.json 未被门禁改写',
    ledgerBefore === readFileSync(SUPPRESSIONS, 'utf8'),
    '',
  )

  // [6/6] Prettier：只约束强制面（新建/改动文件），存量按 .prettierignore 逐个点名放行。
  const pretty = shell(process.execPath, [PRETTIER_BIN, '--check', '.'])
  record(
    'prettier --check（强制面 = 新建/改动文件）',
    pretty.status === 0,
    (pretty.stdout + pretty.stderr).trim().slice(-500),
  )

  const notOk = checks.filter((c) => !c.ok)
  // 临时清单是脚本自己的产物，跑完必须带走：留一个 `bazaar-gate-*` 目录就等于每次
  // `npm run check` 都在 %TEMP% 里加一份（q5-005 的对账口径就包含它）。
  rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  forward(
    '\nquality gate: ' + (checks.length - notOk.length) + '/' + checks.length + ' checks passed\n',
  )
  if (notOk.length > 0) {
    forward('failed: ' + notOk.map((c) => c.name).join(' | ') + '\n')
    return 1
  }
  forward('OK: 一条命令质量门全绿（npm run check）\n')
  return 0
}

if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  process.exitCode = await main()
}
