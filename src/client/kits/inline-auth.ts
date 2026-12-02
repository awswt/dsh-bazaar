/**
 * 登录回执三段式判据（设置页 / 工作台 / 胶囊共用）与市场内联认证 kit。
 */
import { ROUTES } from '../core/constants.ts'
import { openExternalUrl, optional, pendingLoginError, textOf } from '../core/format.ts'
import {
  httpError,
  messageOf,
  postJson,
  type ClientHttpError,
  type ClientRecord,
} from '../core/http.ts'
import {
  hasProviderAction,
  patchMapState,
  providerById,
  type ProviderLike,
} from '../domain/provider-selection.ts'

export type LoginPollOutcome =
  { state: 'pending' } | { state: 'failed'; error: ClientHttpError } | { state: 'ok' }

export type LoginStartOutcome =
  | { state: 'ok'; loginId: string; url: string | null; region: unknown }
  | { state: 'failed'; error: ClientHttpError }

export type LoginDirectOutcome =
  { state: 'ok'; message: string } | { state: 'failed'; error: ClientHttpError }

export interface InlineAuthSlot {
  busy?: boolean
  loginId?: string
  url?: string | null
  [key: string]: unknown
}

export type InlineAuthMap = Record<string, InlineAuthSlot>

export interface InlineAuthScope {
  start: (suffix: unknown, fn: () => void, ms: number) => unknown
  stop: (suffix: unknown) => void
  markDriven: (loginId: unknown, suffix: unknown) => void
  releaseDriven: (loginId: unknown) => void
}

export interface InlineAuthKitOptions {
  scope: InlineAuthScope
  setInlineAuth: (updater: (previous: InlineAuthMap) => InlineAuthMap) => void
  providers: { items?: readonly (ProviderLike | null | undefined)[] | null }
  showNotice: (text: string, kind?: string) => unknown
  sessionId?: unknown
  refresh?: () => unknown
  getCurrent?: () => InlineAuthMap | null | undefined
}

export interface InlineAuthKit {
  patchInlineAuth: (providerId: string, nextVal: Partial<InlineAuthSlot> | null) => void
  pollInlineAuth: (providerId: string, loginId: string) => Promise<void>
  pollCurrentInlineAuth: (providerId: string) => boolean
  startInlineAuth: (providerId: string) => Promise<void>
  cancelInlineAuth: (providerId: string) => Promise<void>
}

// ── 登录判据（设置页 / 工作台 / 胶囊三处共用）────────────────────────────

/** 解 `accounts/action` 的 `{ok, result}` 信封；`result` 缺失按空对象处理。 */
export function loginResultOf(body: ClientRecord | null | undefined): ClientRecord {
  if (body === null || body === undefined || typeof body !== 'object') return {}
  const result = body.result
  return result === undefined || result === null || typeof result !== 'object'
    ? {}
    : (result as ClientRecord)
}

/** 把回执里的 `{code, error}` 折成异常；`code` 缺失时给稳定码 `BAZAAR_LOGIN_FAILED`。 */
export function loginErrorOf(failure: ClientRecord): ClientHttpError {
  const code =
    failure.code === undefined || failure.code === null ? 'BAZAAR_LOGIN_FAILED' : failure.code
  return httpError(String(code), messageOf(failure.error), failure)
}

/** 轮询回执的三段式：`{state:'pending'}` / `{state:'failed', error}` / `{state:'ok'}`。 */
export function readLoginPoll(body: ClientRecord | null | undefined): LoginPollOutcome {
  const result = loginResultOf(body)
  if (result.done !== true) return { state: 'pending' }
  const failure = pendingLoginError(result)
  if (failure !== null) return { state: 'failed', error: loginErrorOf(failure) }
  return { state: 'ok' }
}

/** 发起回执：`{state:'ok', loginId, url, region}` / `{state:'failed', error}`。 */
export function readLoginStart(
  body: ClientRecord | null | undefined,
  missingLoginId?: unknown,
): LoginStartOutcome {
  const result = loginResultOf(body)
  if (result.code !== undefined) return { state: 'failed', error: loginErrorOf(result) }
  if (typeof result.loginId !== 'string' || result.loginId === '') {
    return {
      state: 'failed',
      error: httpError('BAZAAR_LOGIN_UNEXPECTED', textOf(missingLoginId) + JSON.stringify(result)),
    }
  }
  return {
    state: 'ok',
    loginId: result.loginId,
    url: result.verificationUri === undefined ? null : (result.verificationUri as string | null),
    region: result.region,
  }
}

/**
 * 同步 `login` 动作的回执（豆包这类同步阻塞浏览器登录，无 loginId 无轮询）。
 *
 * 兼容裸返回与 `{result}` 包裹两种形状；`message` 为空串表示使用调用方缺省文案。
 */
export function readLoginDirect(body: ClientRecord | null | undefined): LoginDirectOutcome {
  if (body === null || body === undefined || typeof body !== 'object') {
    return { state: 'failed', error: loginErrorOf({}) }
  }
  const outcome =
    body.result === undefined || body.result === null ? body : (body.result as ClientRecord)
  if (outcome.code !== undefined) return { state: 'failed', error: loginErrorOf(outcome) }
  return { state: 'ok', message: textOf(outcome.message) }
}

// ── 市场内联认证 kit（工作台与胶囊共用）──────────────────────────────────

export function createInlineAuthKit(options?: InlineAuthKitOptions | null): InlineAuthKit {
  const settings =
    options === null || options === undefined ? ({} as InlineAuthKitOptions) : options
  const rawSettings = settings as unknown as ClientRecord
  const scope = settings.scope
  const setInlineAuth = settings.setInlineAuth
  const providers = settings.providers
  const showNotice = settings.showNotice
  const sessionId = textOf(settings.sessionId)
  const refresh = optional(rawSettings, 'refresh')
  const getCurrent = optional(rawSettings, 'getCurrent', null)

  /** 按 providerId 改一个认证槽：`nextVal` 为 null 表示真删键，否则与旧值浅合并。 */
  function patchInlineAuth(providerId: string, nextVal: Partial<InlineAuthSlot> | null): void {
    setInlineAuth((previous) => {
      if (nextVal === null) {
        const removed = patchMapState<InlineAuthSlot, undefined>(previous, providerId, undefined)
        delete removed[providerId]
        return removed as InlineAuthMap
      }
      return patchMapState(previous, providerId, Object.assign({}, previous[providerId], nextVal))
    })
  }

  /** 轮询一次登录态：`done !== true` 时直接返回，不提前下结论。 */
  async function pollInlineAuth(providerId: string, loginId: string): Promise<void> {
    try {
      const body = await postJson(ROUTES.providerAccountsAction(providerId), {
        providerId,
        action: 'poll',
        loginId,
        sessionId,
      })
      const outcome = readLoginPoll(body)
      if (outcome.state === 'pending') return
      if (outcome.state === 'failed') throw outcome.error
      scope.releaseDriven(loginId)
      scope.stop('inline-auth:' + providerId)
      patchInlineAuth(providerId, null)
      showNotice('市场认证成功，已自动加载最新数据。')
      await refresh()
    } catch (error) {
      scope.releaseDriven(loginId)
      scope.stop('inline-auth:' + providerId)
      patchInlineAuth(providerId, null)
      showNotice('认证失败：' + messageOf(error), 'error')
    }
  }

  /** 发起认证：声明了 `login` 动作走同步直连，否则走 accounts/action 拿 loginId 轮询。 */
  async function startInlineAuth(providerId: string): Promise<void> {
    if (hasProviderAction(providerById(providers.items, providerId), 'login')) {
      patchInlineAuth(providerId, { busy: true })
      try {
        const direct = await postJson(ROUTES.providerAction(providerId, 'login'), {
          providerId,
          sessionId,
        })
        const directOutcome = readLoginDirect(direct)
        if (directOutcome.state === 'failed') throw directOutcome.error
        patchInlineAuth(providerId, null)
        showNotice(
          directOutcome.message === ''
            ? '登录完成：已保存该专家库的登录态。'
            : directOutcome.message,
        )
        await refresh()
      } catch (error) {
        patchInlineAuth(providerId, null)
        showNotice('登录没有完成：' + messageOf(error), 'error')
      }
      return
    }
    patchInlineAuth(providerId, { busy: true })
    try {
      const body = await postJson(ROUTES.providerAccountsAction(providerId), {
        providerId,
        action: 'login',
        sessionId,
      })
      const outcome = readLoginStart(body, '认证请求未返回 loginId：')
      if (outcome.state === 'failed') throw outcome.error
      patchInlineAuth(providerId, { busy: false, loginId: outcome.loginId, url: outcome.url })
      if (outcome.url !== null) openExternalUrl(outcome.url)
      scope.markDriven(outcome.loginId, 'inline-auth:' + providerId)
      scope.start(
        'inline-auth:' + providerId,
        () => {
          void pollInlineAuth(providerId, outcome.loginId)
        },
        1500,
      )
    } catch (error) {
      patchInlineAuth(providerId, null)
      showNotice('未能发起认证：' + messageOf(error), 'error')
    }
  }

  /** 「此刻这一家有没有正在等的 loginId」的唯一读法，返回原值不 trim。 */
  function currentLoginId(providerId: string): string {
    const currentMap = getCurrent() as InlineAuthMap | null | undefined
    if (currentMap === null || currentMap === undefined) return ''
    const current = currentMap[providerId]
    if (current === undefined || current === null) return ''
    return current.loginId === undefined ? '' : current.loginId
  }

  /** 「我已完成授权」——手动补一次轮询；返回是否真的发出了请求。 */
  function pollCurrentInlineAuth(providerId: string): boolean {
    const loginId = currentLoginId(providerId)
    if (textOf(loginId) === '') return false
    void pollInlineAuth(providerId, loginId)
    return true
  }

  /** 取消：先读槽，再停定时器并清本地槽，最后通知服务端。 */
  async function cancelInlineAuth(providerId: string): Promise<void> {
    const loginId = currentLoginId(providerId)
    scope.stop('inline-auth:' + providerId)
    patchInlineAuth(providerId, null)
    if (textOf(loginId) === '') return
    try {
      await postJson(ROUTES.providerAccountsAction(providerId), {
        providerId,
        action: 'cancel',
        loginId,
        sessionId,
      })
    } catch (error) {
      void error
    }
  }

  return {
    patchInlineAuth,
    pollInlineAuth,
    pollCurrentInlineAuth,
    startInlineAuth,
    cancelInlineAuth,
  }
}
