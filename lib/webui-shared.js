/**
 * lib/webui-shared.js — `/dsh-bazaar/*` 路由的纯格式化与视图助手（从 webui.js 拆出的只读段）。
 *
 * 这里只放「不依赖 ctx、不依赖路由闭包」的映射与投影：失败信封 → HTTP 状态码、
 * 账号视图投影、目录分类缓存、分页参数归一、本地专家包合并。路由注册本体仍在
 * `webui.js` 的 `registerWebUi()`；`FAILURE_STATUS` / `failureStatus` 由 webui.js
 * re-export（对外契约面不变，`test/failure-status.test.mjs` 等消费方零改动）。
 */

import { redactAccountView } from './account-view.js'
import { send } from './http.js'

export const CATEGORY_TTL_MS = 10 * 60 * 1000

/**
 * 域方法的失败信封 → HTTP 状态码。分组返回层把「哪家库坏了」写进 groups，
 * 但整个请求仍可能因为参数非法、provider 未注册这类原因整体失败；那种情况
 * 必须给出对应状态码，而不是一律 500——500 会让面板把参数错误当成服务端故障，
 * 重试按钮点下去还是同一个错。
 *
 * **这张表必须与 `lib/provider/errors.js` 的 `CODES` 等长**。此前它只有 40 个码里的
 * 28 个，剩下 12 个静默落到 `failureStatus()` 的 `?? 500`：用户把令牌粘成了半截
 * （`CREDENTIAL_INVALID`）、条目归别家管（`CONNECTOR_EXTERNAL`）、授权服务器连不上
 * （`OAUTH_DISCOVERY`）——三类都能自己处置，却全被说成「服务端故障」，重试按钮
 * 点下去还是同一个错。新增码必须同时登记到这里，`test/failure-status.test.mjs`
 * 会对账，漏一个就红。
 *
 * 键写成字面量而不是 `CODES.X`：这张表是「给 HTTP 面看的码名」，字面量让人一眼
 * 扫得到全文；漏登与拼错由上面那条对账用例兜住，不靠眼睛。
 */
export const FAILURE_STATUS = {
  BAZAAR_PARAM_INVALID: 400,
  BAZAAR_PROVIDER_REQUIRED: 400,
  BAZAAR_PROVIDER_INVALID_ID: 400,
  BAZAAR_PROVIDER_UNKNOWN: 404,
  BAZAAR_PROVIDER_DISABLED: 409,
  BAZAAR_PROVIDER_ID_MISMATCH: 400,
  BAZAAR_CAPABILITY_UNDECLARED: 400,
  BAZAAR_EXPERT_NOT_FOUND: 404,
  BAZAAR_SKILL_NAME_CONFLICT: 409,
  BAZAAR_SKILL_SLUG_INVALID: 400,
  BAZAAR_SKILL_PACKAGE_TOO_LARGE: 413,
  BAZAAR_CONNECTOR_NOT_FOUND: 404,
  BAZAAR_CONNECTOR_ACTION_UNSUPPORTED: 400,
  BAZAAR_MEMORY_UNAVAILABLE: 503,
  BAZAAR_MARKET_UNAVAILABLE: 503,
  BAZAAR_MARKET_RATE_LIMITED: 429,
  BAZAAR_MARKET_AUTH_REQUIRED: 401,
  BAZAAR_PORTAL_AUTH_REQUIRED: 401,
  BAZAAR_AUTH_MISSING: 401,
  BAZAAR_AUTH_INLINE: 400,
  BAZAAR_AUTH_MODE: 400,
  BAZAAR_AUTH_HEADER_MISSING: 400,
  BAZAAR_CREDENTIALS_MISSING: 401,
  BAZAAR_LOGIN_EXPIRED: 401,
  BAZAAR_HOST_DENIED: 403,
  BAZAAR_URL_INVALID: 400,
  BAZAAR_URL_INSECURE: 400,
  BAZAAR_URL_USERINFO: 400,
  // 注册期契约违规：都是实现方的 bug，用户没有可执行的下一步，只能是 500。
  BAZAAR_PROVIDER_API_VERSION: 500,
  BAZAAR_PROVIDER_THROWN: 500,
  // 声明了能力、实现却缺席：能力当下不可用，与 routes.js 里同类情形回 503 对齐。
  BAZAAR_PROVIDER_IMPL_MISSING: 503,
  // 同一个 id 注册两遍：冲突，不是服务端炸了。
  BAZAAR_PROVIDER_DUPLICATE: 409,
  // 三个连接器 409：都是「当前状态与你要求的改动冲突」，重试同一个请求不会变好。
  //  - EXTERNAL：条目归 dsh-mcp-connector 持有，本插件拒绝改写别家的 patch；
  //  - NOT_INSTALLED：凭据还在、挂载没了（多半手工删过 patch），要重新连接；
  //  - HOT_APPLY：已落盘但没即时挂载，重启宿主后生效，属部分成功。
  BAZAAR_CONNECTOR_EXTERNAL: 409,
  BAZAAR_CONNECTOR_NOT_INSTALLED: 409,
  BAZAAR_CONNECTOR_HOT_APPLY: 409,
  // 令牌形状不合格（空、序列化残渣、超长、带控制符、残留 ${…}）：改一下就能过。
  BAZAAR_CREDENTIAL_INVALID: 400,
  // 授权服务器连不上 / 返回的不是 OAuth 元数据：上游不可用。
  BAZAAR_OAUTH_DISCOVERY: 503,
  // 上游明确不支持 PKCE S256，本插件拒绝降级成 plain：请求本身不合规。
  BAZAAR_OAUTH_PKCE: 400,
  // 授权被拒、授权码无效、等回调超时：都要人重来一次授权，与另外三个 401 同类。
  BAZAAR_OAUTH_DENIED: 401,
  BAZAAR_OAUTH_TIMEOUT: 401,
}

/**
 * 码 → 状态码。表里没登记的码就是 `CODES` 又长了但没人来登记，
 * 只能按「未知服务端故障」回 500；这条对账由 `test/failure-status.test.mjs` 守着。
 * @param {unknown} code 失败信封里的 `code`
 * @returns {number} HTTP 状态码
 */
export function failureStatus(code) {
  return FAILURE_STATUS[code] ?? 500
}

export function sendFailure(response, failure) {
  const body = { ...failure, ok: false }
  delete body.impl
  send(response, failureStatus(failure.code), body)
}

export function text(value) {
  return typeof value === 'string' ? value : ''
}

/**
 * 从 `listAccounts()` 的分组信封里取出内置库那一组的扁平账号视图。
 *
 * 分组层把「全部账号」投影到 `group.items`、`own`/`pending`/`summary` 留在组上
 * （见 `lib/provider/domains.js` 的 `listAccounts`）。扁平路由只要一家的视图，
 * 所以优先取 `status === 'ok'` 的组；没有 ok 组时退回第一个组，再没有就是空视图。
 */
export function accountViewOf(outcome) {
  const usable = (item) => item !== null && typeof item === 'object'
  // 两种形状都要认：listAccounts() 回分组信封（groups[]），而 accountAction({action:'list'})
  // 回的是 provider 的裸视图（own/all/pending/summary 直接平铺在 ok 下面）。
  const groups = Array.isArray(outcome.groups) ? outcome.groups : []
  const source =
    groups.length > 0
      ? (groups.find((item) => usable(item) && item.status === 'ok') ?? groups.find(usable) ?? {})
      : usable(outcome)
        ? outcome
        : {}
  const own = Array.isArray(source.own) ? source.own : []
  const all = Array.isArray(source.all)
    ? source.all
    : Array.isArray(source.items)
      ? source.items
      : []
  const pending = Array.isArray(source.pending) ? source.pending : []
  const summary = source.summary === undefined || source.summary === null ? null : source.summary
  return redactAccountView({ own: own, all: all, pending: pending, summary: summary })
}

/** 动作之后的账号快照；取不到就是 null（1.x 用 `accounts === null` 表示没有快照）。 */
export async function accountSnapshotOf(views, providerId) {
  const outcome = await views.listAccounts({ providers: [providerId] })
  if (outcome === undefined || outcome === null || outcome.ok === false) return null
  return accountViewOf(outcome)
}

export function list(value) {
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string') : undefined
}

export function createCategoryCache(market) {
  let cache
  return async () => {
    if (cache !== undefined && Date.now() - cache.at < CATEGORY_TTL_MS) return cache.value
    let value
    try {
      value = await market.categories()
    } catch {
      value = []
    }
    cache = { at: Date.now(), value }
    return value
  }
}

/**
 * 分页参数原样透传给分组返回层：非正整数必须由它拦下并指明字段，
 * 面板才能把错误贴在对应输入框上。这里只把空值折成 undefined，
 * 解析不出来的保持原样（字符串），让校验器报出用户真正填的内容。
 */
export function intParam(url, name) {
  const raw = url.searchParams.get(name)
  if (raw === null || raw.trim() === '') return undefined
  const value = Number(raw)
  return Number.isInteger(value) ? value : raw
}

export function matchesLocal(item, query, categoryId) {
  if (categoryId !== undefined && item.categoryId !== categoryId) return false
  if (query === '') return true
  return [item.id, item.plugin, item.agentName, item.displayName, item.profession, item.description]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
    .includes(query)
}

/**
 * 本地已装的专家包并进它所属的那一家库。
 *
 * 本地包不是一家「库」：它是某家库的专家被装到磁盘上之后的副本，另立一个
 * providerId 会让「同一专家的两个身份」在面板里并排出现。所以只往内置库
 * 的分区里追加，并且只追加库里还没有的行（remote 行赢在 plugin 名上）。
 * 内置库不在活跃集里时不追加——未点亮的库不渲染任何条目。
 */
export function withLocalExperts(groups, localItems, builtinProviderId, query, categoryId) {
  if (builtinProviderId === undefined) return groups
  const target = groups.find((group) => group.providerId === builtinProviderId)
  if (target === undefined || target.status !== 'ok') return groups
  const remote = groups.flatMap((group) => group.items)
  const localOnly = localItems
    .filter((item) => !remote.some((row) => row.plugin === item.plugin || row.id === item.id))
    .filter((item) => matchesLocal(item, query.toLowerCase(), categoryId))
    .map((item) => ({
      ...item,
      providerId: builtinProviderId,
      qualifiedName: item.displayName ?? item.id,
      source: 'local',
      installed: true,
      marketExpertId: null,
      avatar: null,
    }))
  if (localOnly.length === 0) return groups
  return groups.map((group) =>
    group === target
      ? { ...group, items: [...localOnly, ...group.items], total: group.total + localOnly.length }
      : group,
  )
}
