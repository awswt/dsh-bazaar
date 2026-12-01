/**
 * BAZAAR_* 错误码登记表与统一信封封装。
 *
 * 为什么单独成模块：契约要求「域方法失败 MUST 以 {ok:false, code, message} 表达、
 * MUST NOT 抛异常穿透」（specs/provider-registry：provider 必须同时提供声明面与行为面）。
 * 这条只能在**边界处**兑现——注册表与路由层拿到 provider 的 impl 后统一经 toEnvelope()
 * 折算，否则第三方实现里一句 throw 就把异常顶到宿主 fiber 上，面板看到的是 500
 * 而不是可诊断的错误码。
 *
 * 码名纪律：本表是 1.0.0 的唯一码名清单，五域、注册表与路由层共用；新增码必须先登记
 * 到这里，再写进 docs/provider-integration.md 的码表（任务 2.7）。两个在 1.0.0 被移除的
 * 连接器码（BAZAAR_CONNECTOR_MISSING / BAZAAR_CONNECTOR_NO_TOKEN）刻意不入表——源仓那两处
 * 字面量由组 4 改写为 provider 级 BAZAAR_AUTH_MISSING / BAZAAR_CONNECTOR_NOT_FOUND。
 */

export const CODES = Object.freeze({
  PROVIDER_API_VERSION: 'BAZAAR_PROVIDER_API_VERSION',
  PROVIDER_INVALID_ID: 'BAZAAR_PROVIDER_INVALID_ID',
  PROVIDER_DUPLICATE: 'BAZAAR_PROVIDER_DUPLICATE',
  PROVIDER_IMPL_MISSING: 'BAZAAR_PROVIDER_IMPL_MISSING',
  PROVIDER_REQUIRED: 'BAZAAR_PROVIDER_REQUIRED',
  PROVIDER_UNKNOWN: 'BAZAAR_PROVIDER_UNKNOWN',
  // 已注册但被设置页全局禁用：与「未注册」必须分开——前者让人回设置页拨开关，
  // 后者让人去看装了什么。合成一个码就会把「去哪修」指错方向。
  PROVIDER_DISABLED: 'BAZAAR_PROVIDER_DISABLED',
  PROVIDER_ID_MISMATCH: 'BAZAAR_PROVIDER_ID_MISMATCH',
  // 契约要求域方法不抛异常；真抛了就是违约，必须给出可诊断的码，而不是让异常穿透。
  PROVIDER_THROWN: 'BAZAAR_PROVIDER_THROWN',
  CAPABILITY_UNDECLARED: 'BAZAAR_CAPABILITY_UNDECLARED',
  PARAM_INVALID: 'BAZAAR_PARAM_INVALID',
  EXPERT_NOT_FOUND: 'BAZAAR_EXPERT_NOT_FOUND',
  MARKET_AUTH_REQUIRED: 'BAZAAR_MARKET_AUTH_REQUIRED',
  MARKET_RATE_LIMITED: 'BAZAAR_MARKET_RATE_LIMITED',
  MARKET_UNAVAILABLE: 'BAZAAR_MARKET_UNAVAILABLE',
  PORTAL_AUTH_REQUIRED: 'BAZAAR_PORTAL_AUTH_REQUIRED',
  MEMORY_UNAVAILABLE: 'BAZAAR_MEMORY_UNAVAILABLE',
  SKILL_NAME_CONFLICT: 'BAZAAR_SKILL_NAME_CONFLICT',
  SKILL_SLUG_INVALID: 'BAZAAR_SKILL_SLUG_INVALID',
  SKILL_PACKAGE_TOO_LARGE: 'BAZAAR_SKILL_PACKAGE_TOO_LARGE',
  CONNECTOR_NOT_FOUND: 'BAZAAR_CONNECTOR_NOT_FOUND',
  CONNECTOR_ACTION_UNSUPPORTED: 'BAZAAR_CONNECTOR_ACTION_UNSUPPORTED',
  // 1.1.0 连接器热挂载：
  // - EXTERNAL 是「这条连接由 dsh-mcp-connector 持有，本插件不改写」——与 NOT_FOUND 分开，
  //   否则界面只能说「找不到」，而用户明明在列表里看见它。
  // - NOT_INSTALLED 是「宿主有凭据、但 loader 里没有对应条目」——多半是手工删过 patch。
  // - HOT_APPLY 是「条目已落盘但未能即时挂载」——重启后仍会生效，属于部分成功。
  CONNECTOR_EXTERNAL: 'BAZAAR_CONNECTOR_EXTERNAL',
  CONNECTOR_NOT_INSTALLED: 'BAZAAR_CONNECTOR_NOT_INSTALLED',
  CONNECTOR_HOT_APPLY: 'BAZAAR_CONNECTOR_HOT_APPLY',
  // 令牌形状不合格（空、序列化残渣、超长、带控制符、残留 ${…}）。
  // 与 CREDENTIALS_MISSING 分开：后者是「宿主没有凭据服务」，前者是「值本身不对」。
  CREDENTIAL_INVALID: 'BAZAAR_CREDENTIAL_INVALID',
  // 1.1.0 连接器 OAuth（`lib/oauth-flow.js`）：
  // - DISCOVERY 是元数据发现失败（连不上、返回非 JSON、缺 authorization_endpoint）。
  // - PKCE 是上游明确不支持 S256：公开客户端没有 client_secret，降级成 plain 等于取消防护，
  //   所以这里只报错，不让它退。
  // - DENIED 是上游拒绝（授权码无效、刷新令牌过期、client 不被承认），
  //   与 DISCOVERY 分开是因为它的处置完全不同：前者要重新授权，后者多半是网络或配置。
  // - TIMEOUT 是回调等不到（5 分钟）或令牌端点在超时内没有响应。
  OAUTH_DISCOVERY: 'BAZAAR_OAUTH_DISCOVERY',
  OAUTH_PKCE: 'BAZAAR_OAUTH_PKCE',
  OAUTH_DENIED: 'BAZAAR_OAUTH_DENIED',
  OAUTH_TIMEOUT: 'BAZAAR_OAUTH_TIMEOUT',
  AUTH_MISSING: 'BAZAAR_AUTH_MISSING',
  AUTH_INLINE: 'BAZAAR_AUTH_INLINE',
  AUTH_MODE: 'BAZAAR_AUTH_MODE',
  AUTH_HEADER_MISSING: 'BAZAAR_AUTH_HEADER_MISSING',
  CREDENTIALS_MISSING: 'BAZAAR_CREDENTIALS_MISSING',
  LOGIN_EXPIRED: 'BAZAAR_LOGIN_EXPIRED',
  HOST_DENIED: 'BAZAAR_HOST_DENIED',
  URL_INVALID: 'BAZAAR_URL_INVALID',
  URL_INSECURE: 'BAZAAR_URL_INSECURE',
  URL_USERINFO: 'BAZAAR_URL_USERINFO',
})

export class BazaarError extends Error {
  /**
   * @param {string} code CODES 中的码名
   * @param {string} message 人话说明，允许带 providerId / 域名 / 方法名等定位信息
   * @param {object} [details] 平铺进信封的附加字段（必须 JSON 可序列化）
   */
  constructor(code, message, details) {
    super(message === undefined || message === null ? String(code) : String(message))
    this.name = 'BazaarError'
    this.code = code
    if (details !== undefined && details !== null) this.details = details
  }
}

/** 失败信封：{ ok:false, code, message }，details 平铺在同一层（契约要求返回平铺 JSON）。 */
export function fail(code, message, details) {
  const envelope = {
    ok: false,
    code,
    message: message === undefined || message === null ? String(code) : String(message),
  }
  if (details !== undefined && details !== null) {
    for (const [key, value] of Object.entries(details)) envelope[key] = value
  }
  return envelope
}

/**
 * 成功信封：把领域返回体平铺到 { ok:true } 之下。
 * 刻意不另立 DTO——领域结构（items / total / source / item / slug …）原样上浮，外层只加 ok。
 */
export function ok(payload) {
  if (payload === undefined || payload === null) return { ok: true }
  if (typeof payload !== 'object') return { ok: true, result: payload }
  if (Array.isArray(payload)) return { ok: true, items: payload }
  return { ok: true, ...payload }
}

/**
 * 未注册 provider 的失败信封：码、文案、信封字段只在这里拼。
 *
 * 此前这段长在五个地方（domains / status / active-set / routes / dispatch），差别只有三个开关，
 * 于是同一个「这库没注册」在不同入口给出不同的可执行信息：有的在文案里追加「可用 providers
 * 动作重新列举」，有的不追加；有的把已注册清单写进文案，有的只放进信封；有的两者都没有。
 * 用户能不能看到「该改成什么」取决于他从哪个入口撞上，而这类差异在单点上永远看不出问题。
 *
 * 三个开关就是那五处差别的全部，别再加：
 * - `subject`：文案主语，缺省 `provider "<id>"`。带下标的场合（`activeProviders[1] = "ghost"`）
 *   由调用方给全串——那个下标是调用方的上下文，本函数不该知道。
 * - `list`：已注册清单要不要写进文案。缺省「给了清单就写」；派发与写活跃集这两处刻意只放进
 *   信封（它们的文案已经点了具体字段，再列一串 id 会把一行错误变成两行噪声）。
 * - `hint`：是否追加「可用 providers 动作重新列举」。只有入口本身就是「列举/派发」时才成立；
 *   设置页的 enabled 探询只是问「这家注册了吗」，给它指去别处是噪声。
 *
 * @param {string} providerId 被点名的 id（原样进 JSON.stringify）
 * @param {string[]|undefined} registered 已注册清单；给了就进信封的 `registered`
 * @param {object} [options] 见上
 */
export function unknownProviderFailure(providerId, registered, options = undefined) {
  const opts = options === undefined || options === null ? {} : options
  const subject =
    typeof opts.subject === 'string' ? opts.subject : 'provider ' + JSON.stringify(providerId)
  const list = Array.isArray(registered) ? registered.slice() : undefined
  const listed = list !== undefined && opts.list !== false
  let message = subject + ' 未注册'
  if (listed) {
    message += '（当前已注册：' + (list.length === 0 ? '无' : list.join(', '))
    if (opts.hint === true) message += '，可用 providers 动作重新列举'
    message += '）'
  }
  const details = { providerId: providerId }
  if (list !== undefined) details.registered = list
  if (opts.details !== undefined && opts.details !== null) Object.assign(details, opts.details)
  return fail(CODES.PROVIDER_UNKNOWN, message, details)
}

/**
 * 把「抛出来的东西」折算成契约要求的失败信封。
 *
 * - 带 code 的错误（BazaarError、源仓 AuthError、任何 {code,message} 形状）→ 原码保留；
 * - 不带 code 的异常 → BAZAAR_PROVIDER_THROWN，并保留 provider 归属与方法名，让
 *   「第三方实现抛了异常」在诊断时一眼可指认，而不是伪装成一次普通的上游失败。
 */
export function toEnvelope(error, context) {
  const hasCode = typeof error?.code === 'string' && error.code.length > 0
  const code = hasCode ? error.code : CODES.PROVIDER_THROWN
  const message = String(error?.message ?? error ?? 'provider call failed')
  const details = {}
  if (context !== undefined && context !== null) {
    if (context.providerId !== undefined) details.providerId = context.providerId
    if (context.domain !== undefined) details.domain = context.domain
    if (context.method !== undefined) details.method = context.method
  }
  if (
    typeof error?.details === 'object' &&
    error.details !== null &&
    !Array.isArray(error.details)
  ) {
    Object.assign(details, error.details)
  }
  return Object.keys(details).length === 0 ? fail(code, message) : fail(code, message, details)
}

/**
 * 「这个错误码是不是『需要人再来授权一次』」——注册层的唯一判定点。
 *
 * 抽之前这张清单在三个地方各写一遍，成员还各不相同：
 * - `lib/providers/workbuddy/index.js:333 isAuthFailure()`：PORTAL_AUTH_REQUIRED /
 *   MARKET_AUTH_REQUIRED / AUTH_MISSING
 * - `lib/providers/workbuddy/connector-store.js:557` 同一组三码，内联在 OAuth catch 里
 * - `lib/webui.js` 的 `FAILURE_STATUS` 把 **七个**码映射成 401，多出 CREDENTIALS_MISSING /
 *   LOGIN_EXPIRED / OAUTH_DENIED / OAUTH_TIMEOUT
 * 前端 `lib/client/20-utils.js:187 isAuthRequiredCode()` 是第四份（受「单产物不能 import
 * 后端模块」限制，只能各写一份，但两边的成员必须一致，由
 * `test/auth-required-codes.test.mjs` 静态对账）。
 *
 * 为什么 CREDENTIALS_MISSING 与 LOGIN_EXPIRED **不算**「需要重新授权」：
 * - `CREDENTIALS_MISSING` 是「宿主没有凭据服务」（`lib/auth.js:176`、
 *   `connector-store.js:792`），重新授权一万次也装不回一个不存在的服务。它的正确处置是
 *   告诉用户宿主侧缺能力，不是弹登录框。
 * - `LOGIN_EXPIRED` 是「这轮扫码的会话过期了」（`lib/wb-login.js:331/472`），重来一次
 *   登录即可，但它走的是**账号动作**的失败通道，从不落在市场/分组的 `code` 上；
 *   把它塞进市场预警会诱导前端渲染一个「未认证」标签去解释一个扫码超时。
 * 这四个码在 HTTP 面仍是 401（`FAILURE_STATUS` 现在登记了 401 的七个码），因为状态码只
 * 表达「你没被授权」这一大类；但「要不要弹授权入口」是另一件事，不能跟着状态码走——
 * `OAUTH_*` 那两条各自的处置是「重来一次授权」，与「去登录」不是同一个入口。
 */
const AUTH_REQUIRED_CODES = Object.freeze([
  CODES.PORTAL_AUTH_REQUIRED,
  CODES.MARKET_AUTH_REQUIRED,
  CODES.AUTH_MISSING,
])

export function isAuthRequiredCode(code) {
  if (typeof code !== 'string' || code === '') return false
  return AUTH_REQUIRED_CODES.includes(code)
}

/** 是不是失败信封（只认 ok===false 且有码有文案的对象；不把其它形状当失败）。 */
export function isFailure(value) {
  return (
    typeof value === 'object' &&
    value !== null &&
    value.ok === false &&
    typeof value.code === 'string' &&
    typeof value.message === 'string'
  )
}
