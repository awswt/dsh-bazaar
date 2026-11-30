/**
 * 账号视图的脱敏：**账号条目与总览字段名只在这里出现一次**。
 *
 * 为什么单独成模块：同一份脱敏此前抄了三处（`lib/webui.js` 的扁平
 * `/dsh-bazaar/accounts`、`lib/actions.js` 的 `bazaar_helper account`、
 * `lib/wb-accounts.js` 的 provider 侧 `list()`），三处字段表各不相同——
 * provider 侧删 5 个、两处路由层删 8 个。加字段时只改一处就会漏出另一处，
 * 而漏出去的正是 `accessToken` / `refreshToken` / `uid` / `uin` 这类半张凭据。
 *
 * 判定口径（与 `docs/provider-integration.md` §2.5 一致）：账号条目只许带
 * 脱敏后的 `accountId` / `region` / 到期信息；`summary` 只许带
 * `{ count, usableCount, ownCount }`。文件路径（`file` / `dir`）一并删——
 * 它泄露的是本机目录布局，不是账号本身。
 */

/**
 * 账号条目里永不出服务端的字段。
 *
 * 前四个是身份（`uid` / `uin` / `nickname` / `avatarUrl`），中间两个是本机路径
 * （`file` / `dir`），最后两个是明文凭据。顺序即文档里的列举顺序，方便对照。
 */
export const REDACTED_ACCOUNT_FIELDS = Object.freeze([
  'uid',
  'uin',
  'nickname',
  'avatarUrl',
  'file',
  'dir',
  'accessToken',
  'refreshToken',
])

/**
 * 删掉一条账号条目里的敏感字段，返回新对象（不改入参）。
 *
 * `null` / `undefined` / 非对象原样返回：调用点常直接 `.map(redactAccount)`，
 * 上游给个 `null` 不该让整条路由 500。浅拷贝后再删，避免把调用方持有的对象
 * 改成缺字段的形状——同一份 view 可能还要被别处读。
 */
export function redactAccount(entry) {
  if (entry === null || entry === undefined || typeof entry !== 'object') return entry
  const copy = { ...entry }
  for (const field of REDACTED_ACCOUNT_FIELDS) delete copy[field]
  return copy
}

/**
 * 删掉总览里的本机路径。
 *
 * `summary` 只该有 `{ count, usableCount, ownCount }`，但 provider 实现里
 * 曾经顺手带上 `dir`（账号目录绝对路径）。这里按「白名单之外全删」更狠，
 * 但白名单会挡住未来新增的合法计数——所以选择只删已知的路径字段，
 * 并在 `docs/provider-integration.md` §2.5 里把「不含 dir」写成硬约束。
 */
export function redactAccountSummary(summary) {
  if (summary === null || summary === undefined || typeof summary !== 'object') return summary
  const copy = { ...summary }
  delete copy.dir
  return copy
}

/**
 * 把一条 `{ own, all, pending, summary }` 视图整体脱敏。
 *
 * 三处调用点要的都是这同一件事，各自拼一遍 `map` + 删 `dir` 就是三次机会
 * 把某一项漏掉（`pending` 里虽只有 loginId/region，但将来加了字段同样要过）。
 */
export function redactAccountView(view) {
  if (view === null || view === undefined || typeof view !== 'object') return view
  const redactList = (list) => (Array.isArray(list) ? list.map(redactAccount) : list)
  return {
    ...view,
    ...(view.own === undefined ? {} : { own: redactList(view.own) }),
    ...(view.all === undefined ? {} : { all: redactList(view.all) }),
    ...(view.pending === undefined ? {} : { pending: redactList(view.pending) }),
    ...(view.summary === undefined ? {} : { summary: redactAccountSummary(view.summary) }),
  }
}
