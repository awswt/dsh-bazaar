/**
 * 账号视图的脱敏：**账号条目与总览字段名只在这里出现一次**。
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
] as const)

export type RedactedAccountField = (typeof REDACTED_ACCOUNT_FIELDS)[number]

export interface AccountViewLike {
  own?: unknown
  all?: unknown
  pending?: unknown
  summary?: unknown
  [key: string]: unknown
}

/**
 * 删掉一条账号条目里的敏感字段，返回新对象（不改入参）。
 *
 * `null` / `undefined` / 非对象原样返回：调用点常直接 `.map(redactAccount)`，
 * 上游给个 `null` 不该让整条路由 500。浅拷贝后再删，避免把调用方持有的对象
 * 改成缺字段的形状——同一份 view 可能还要被别处读。
 */
export function redactAccount<T>(
  entry: T,
): T extends Record<string, unknown> ? Omit<T, RedactedAccountField> : T
export function redactAccount(entry: unknown): unknown {
  if (entry === null || entry === undefined || typeof entry !== 'object') return entry
  const copy: Record<string, unknown> = { ...(entry as Record<string, unknown>) }
  for (const field of REDACTED_ACCOUNT_FIELDS) delete copy[field]
  return copy
}

/**
 * 删掉总览里的本机路径。
 *
 * `summary` 只该有 `{ count, usableCount, ownCount }`，这里只删已知的路径字段，
 * 不挡住未来新增的合法计数。
 */
export function redactAccountSummary<T>(
  summary: T,
): T extends Record<string, unknown> ? Omit<T, 'dir'> : T
export function redactAccountSummary(summary: unknown): unknown {
  if (summary === null || summary === undefined || typeof summary !== 'object') return summary
  const copy: Record<string, unknown> = { ...(summary as Record<string, unknown>) }
  delete copy.dir
  return copy
}

/**
 * 把一条 `{ own, all, pending, summary }` 视图整体脱敏。
 */
export function redactAccountView<T>(view: T): T
export function redactAccountView(view: unknown): unknown {
  if (view === null || view === undefined || typeof view !== 'object') return view
  const record = view as AccountViewLike
  const redactList = (list: unknown): unknown =>
    Array.isArray(list) ? list.map((item) => redactAccount(item)) : list
  return {
    ...record,
    ...(record.own === undefined ? {} : { own: redactList(record.own) }),
    ...(record.all === undefined ? {} : { all: redactList(record.all) }),
    ...(record.pending === undefined ? {} : { pending: redactList(record.pending) }),
    ...(record.summary === undefined ? {} : { summary: redactAccountSummary(record.summary) }),
  }
}
