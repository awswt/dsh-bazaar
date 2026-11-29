/**
 * OAuth 授权会话（`docs/connector-market.md` §8.5）。
 *
 * 一次「点连接」到「拿到令牌」之间，进程里要记住五样东西：`state`、PKCE
 * verifier、client id、redirect_uri、连接器标识。它们只在几分钟内有用，
 * 因此**纯内存**——落盘反而制造一个「重启后仍然存在的半截授权」，
 * 那比丢掉更麻烦（用户会以为流程还在，其实授权码早就过期了）。
 *
 * 重启后的表现是刻意的：面板 `poll` 会拿到 `state: 'aborted'` 与一句
 * 「授权流程已中断（宿主重启过），请重新发起」。这比让人对着转圈等 5 分钟好。
 *
 * 回调走宿主 `webServer` 的一个路由（`/dsh-bazaar/oauth/callback`），
 * 不自己起监听端口：① 端口在 `webServer.getOrigin()` 里本来就有，
 * ② 起独立端口意味着又要处理 CORS、又要用户放行防火墙，而这条回调
 * 只在本机浏览器与宿主之间走一跳。
 */

import { randomBytes } from 'node:crypto'

import { CODES } from './provider/errors.js'

/** 一次授权最多等 5 分钟。超时后 `poll` 如实报过期，不无限挂起。 */
export const AUTHORIZE_TTL_MS = 5 * 60 * 1000

/** 回调路由的固定路径，注册在宿主 webServer 上。 */
export const CALLBACK_PATH = '/dsh-bazaar/oauth/callback'

/**
 * 回调页的 HTML。
 *
 * 用固定模板而不是模板引擎：这里只有三个变量，且都必须转义——授权页回来的
 * `error_description` 是上游可控字符串，直接拼进 HTML 就是一处 XSS。
 * @param {string} title 标题（已转义）。
 * @param {string} message 正文（已转义）。
 * @param {'ok'|'error'} tone 语义，决定配色。
 * @returns {string}
 */
function callbackHtml(title, message, tone) {
  const accent = tone === 'ok' ? '#16a34a' : '#dc2626'
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>${title}</title>
<style>body{font:15px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif;margin:0;padding:48px 24px;
background:#0b0b0c;color:#e8e8ea;text-align:center}main{max-width:520px;margin:0 auto}
h1{font-size:20px;margin:0 0 12px;color:${accent}}p{margin:0;color:#a1a1aa}</style>
</head><body><main><h1>${title}</h1><p>${message}</p></main></body></html>`
}

/**
 * HTML 文本转义。
 * @param {unknown} value 任意值。
 * @returns {string}
 */
function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * 建一个授权会话表。
 *
 * 只存内存，且按 providerId 分区：同一个连接器 id 在两个库里可能是两个东西
 * （`provider/domains.js:532` 的原因），会话也不能串。
 * @param {object} [options]
 * @param {number} [options.ttlMs] 会话有效期。
 * @param {() => number} [options.now] 时钟注入点。
 * @returns {object}
 */
export function createOAuthSessions(options = {}) {
  const ttlMs = Number(options.ttlMs ?? AUTHORIZE_TTL_MS) || AUTHORIZE_TTL_MS
  const now = typeof options.now === 'function' ? options.now : Date.now
  /** @type {Map<string, object>} */
  const sessions = new Map()

  /** 清扫过期会话。每次读写前调一次：没这个，长跑进程里 Map 会一直涨。 */
  function sweep() {
    const at = now()
    for (const [state, session] of sessions) {
      const deadline = session.expiresAtMs ?? session.createdAt + ttlMs
      if (at >= deadline) sessions.delete(state)
    }
  }

  /**
   * 登记一次授权。
   * @param {object} params
   * @param {string} params.providerId 哪一家的连接器。
   * @param {string} params.connectorId 连接器 id。
   * @param {string} params.state CSRF 值（`generateState()` 的产物）。
   * @param {string} params.verifier PKCE verifier（**不回给前端**）。
   * @param {string} params.clientId 动态注册得到的 client id。
   * @param {string} params.redirectUri 与授权请求完全一致的地址。
   * @param {string} params.authorizeUrl 用户要去打开的地址。
   * @param {string} [params.resource] RFC 8707 的 resource 指示器。
   * @param {string|null} [params.clientSecret] 机密客户端才有。
   * @param {object} [params.serverMetadata] 授权服务器元数据（换令牌要用 tokenEndpoint）。
   * @param {string} [params.scope] 申请的 scope。
   * @returns {object} 会话快照（不含 verifier）。
   */
  function create(params) {
    sweep()
    const flow =
      params.flow === 'device-code' || params.flow === 'server-side' ? params.flow : 'auth-code'
    const session = {
      state: params.state,
      flow,
      providerId: params.providerId,
      connectorId: params.connectorId,
      verifier: params.verifier ?? null,
      clientId: params.clientId ?? null,
      clientSecret: params.clientSecret ?? null,
      redirectUri: params.redirectUri ?? null,
      authorizeUrl: params.authorizeUrl ?? '',
      resource: params.resource ?? null,
      scope: params.scope ?? null,
      serverMetadata: params.serverMetadata ?? null,
      deviceCode: params.deviceCode ?? null,
      userCode: params.userCode ?? null,
      verificationUri: params.verificationUri ?? null,
      verificationUriComplete: params.verificationUriComplete ?? null,
      interval: Number.isFinite(Number(params.interval)) ? Number(params.interval) : 5,
      nextPollAt: Number.isFinite(Number(params.nextPollAt)) ? Number(params.nextPollAt) : 0,
      oauthName: params.oauthName ?? null,
      expiresAtMs: Number.isFinite(Number(params.expiresAtMs))
        ? Number(params.expiresAtMs)
        : now() + ttlMs,
      createdAt: now(),
      status: 'pending',
      code: null,
      error: null,
      tokens: null,
    }
    sessions.set(session.state, session)
    return snapshot(session)
  }

  /**
   * 对外的会话视图。
   *
   * 刻意不含 `verifier` / `clientSecret` / `deviceCode` / `tokens`：
   * PKCE 与 Device Code 秘密部分绝不出现在 HTTP 响应里。
   * @param {object} session 内部会话。
   * @returns {object}
   */
  function snapshot(session) {
    const base = {
      state: session.state,
      flow: session.flow ?? 'auth-code',
      providerId: session.providerId,
      connectorId: session.connectorId,
      status: session.status,
      authorizeUrl: session.authorizeUrl,
      expiresAt: session.expiresAtMs ?? session.createdAt + ttlMs,
      error: session.error,
      hasTokens: session.tokens !== null,
    }
    if (session.flow === 'device-code') {
      base.userCode = session.userCode
      base.verificationUri = session.verificationUri
      base.verificationUriComplete = session.verificationUriComplete
      base.interval = session.interval
    }
    if (session.flow === 'server-side') {
      base.oauthName = session.oauthName
    }
    return base
  }

  /**
   * 取一个会话（内部用，含 verifier）。
   * @param {string} state CSRF 值。
   * @returns {object|undefined}
   */
  function get(state) {
    sweep()
    return sessions.get(state)
  }

  /**
   * 前端轮询用的视图。会话不存在时返回 `aborted` 而不是抛错——
   * 「宿主重启过」与「你输错了 sessionId」对用户是同一件事：重新发起。
   * @param {string} state CSRF 值。
   * @returns {object}
   */
  function status(state) {
    sweep()
    const session = sessions.get(state)
    if (session === undefined) {
      return {
        state,
        status: 'aborted',
        message: '授权流程已中断（宿主重启过或已超时），请重新发起',
      }
    }
    return snapshot(session)
  }

  /**
   * 回调落地：把 `code` 或 `error` 记进会话。
   *
   * 校验 `state` 是这一步唯一的安全边界：没它，任何人都能往别人的会话里
   * 塞一个自己的授权码，从而让受害者连上攻击者的账户。
   * @param {object} params
   * @param {string} params.state 回调带的 state。
   * @param {string} [params.code] 授权码。
   * @param {string} [params.error] 上游错误码。
   * @param {string} [params.errorDescription] 上游错误描述。
   * @returns {{ok: boolean, session?: object, code?: string, message?: string}}
   */
  function settle(params) {
    sweep()
    const session = sessions.get(String(params.state ?? ''))
    if (session === undefined) {
      return {
        ok: false,
        code: CODES.OAUTH_DENIED,
        message: '授权回调的 state 不匹配任何进行中的会话',
      }
    }
    if (session.status !== 'pending') {
      // 重复回调不是错误：用户在浏览器里刷新回调页很常见。
      return { ok: true, session: snapshot(session) }
    }
    if (typeof params.error === 'string' && params.error !== '') {
      session.status = 'failed'
      session.error =
        params.errorDescription === undefined
          ? params.error
          : `${params.error}: ${params.errorDescription}`
      return { ok: true, session: snapshot(session) }
    }
    if (typeof params.code !== 'string' || params.code === '') {
      session.status = 'failed'
      session.error = '回调里既没有 code 也没有 error'
      return { ok: true, session: snapshot(session) }
    }
    session.status = 'code-received'
    session.code = params.code
    return { ok: true, session: snapshot(session) }
  }

  /**
   * 记录换到的令牌，把会话推到终态。
   * @param {string} state CSRF 值。
   * @param {object} tokens `exchangeCode` 的产物。
   * @returns {object|undefined}
   */
  function complete(state, tokens) {
    const session = sessions.get(state)
    if (session === undefined) return undefined
    session.tokens = tokens
    session.status = 'granted'
    return snapshot(session)
  }

  /**
   * 标记失败（换令牌被拒、DCR 失败等）。
   * @param {string} state CSRF 值。
   * @param {string} message 给用户看的原因。
   * @returns {object|undefined}
   */
  function fail(state, message) {
    const session = sessions.get(state)
    if (session === undefined) return undefined
    session.status = 'failed'
    session.error = String(message ?? '授权失败')
    return snapshot(session)
  }

  /**
   * 用户取消。删掉会话而不只是标态：取消的语义是「这次授权作废」，
   * 留着它只会让下一次 `poll` 看到一个永久的 `cancelled`。
   * @param {string} state CSRF 值。
   * @returns {boolean} 是否真的删掉了一个会话。
   */
  function cancel(state) {
    return sessions.delete(String(state ?? ''))
  }

  return {
    create,
    get,
    status,
    settle,
    complete,
    fail,
    cancel,
    /** 现有会话数（用例断言泄漏用）。 */
    size: () => sessions.size,
    /** 清空（插件 dispose 时调）。 */
    clear: () => sessions.clear(),
    callbackPath: CALLBACK_PATH,
  }
}

/**
 * 回调路由的请求处理。
 *
 * 返回 HTML 而不是 JSON：这一步是**浏览器**在跳转，用户看到的是一个页面。
 * 让浏览器显示 `{"ok":true}` 是最容易被误认为出错的表现形式。
 * @param {object} params
 * @param {object} params.sessions `createOAuthSessions` 的产物。
 * @param {URLSearchParams|Record<string, string>} params.query 查询参数。
 * @returns {{status: number, headers: Record<string, string>, body: string}}
 */
export function handleCallbackRequest({ sessions, query }) {
  const get = (key) => {
    if (typeof query?.get === 'function') return query.get(key)
    return query?.[key] ?? null
  }
  const state = get('state')
  const code = get('code')
  const error = get('error')
  const errorDescription = get('error_description')

  if (typeof state !== 'string' || state === '') {
    return {
      status: 400,
      headers: { 'content-type': 'text/html; charset=utf-8' },
      body: callbackHtml(
        '授权回调缺少 state',
        '这次回调无法与任何授权请求对应，请回到面板重新发起连接。',
        'error',
      ),
    }
  }

  const settled = sessions.settle({ state, code, error, errorDescription })
  if (settled.ok !== true) {
    return {
      status: 400,
      headers: { 'content-type': 'text/html; charset=utf-8' },
      body: callbackHtml('授权回调无法识别', escapeHtml(settled.message), 'error'),
    }
  }

  if (settled.session.status === 'failed') {
    return {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
      body: callbackHtml('授权未完成', escapeHtml(settled.session.error), 'error'),
    }
  }

  return {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8' },
    body: callbackHtml('授权成功', '可以关闭这个页面，回到 DeepSeek Harness 继续。', 'ok'),
  }
}

/**
 * 生成一个高熵的回调 `state`（与 `oauth-flow.js` 的同名函数同源，
 * 但这里独立导出，避免 `oauth-session.js` 依赖整个协议模块）。
 * @returns {string}
 */
export function newState() {
  return randomBytes(24)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
}
