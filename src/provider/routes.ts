/**
 * provider 集合的 HTTP 路由：列举、单个查询、活跃集写入、按库分组的分域读写。
 */
import type { Disposer, PlainObject } from '../types/common.js'
import type { HostContext, HttpHandler } from '../types/dsh-host.js'
import {
  type HttpRequest,
  type HttpResponse,
  acceptBody,
  requireMethod,
  requireSessionId,
  send,
  sessionIdOf,
} from '../core/http.js'
import type { ActiveProviderSet } from './active-set.js'
import type { ProviderRecord } from './contract.js'
import type { DomainViews } from './domains.js'
import { CODES, fail, ok, unknownProviderFailure } from './errors.js'
import type { ProviderPreferences } from './preferences.js'
import type { ProviderStatusService } from './status.js'

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/** 与 src/core/webui.ts 的 PREFIX 同源。 */
export const PROVIDER_PREFIX = '/dsh-bazaar/providers'

export const PROVIDER_ROUTES = {
  list: PROVIDER_PREFIX,
  one: PROVIDER_PREFIX + '/',
  active: PROVIDER_PREFIX + '/active',
} as const

export const PROVIDER_SUBROUTES = Object.freeze({
  experts: 'experts',
  skillMarket: 'skill-market',
  accounts: 'accounts',
  connectors: 'connectors',
  status: 'status',
  enabled: 'enabled',
  skillInstall: 'skill-install',
  accountsAction: 'accounts/action',
  connectorSession: 'connectors/session',
  connectorAction: 'connectors/action',
  cacheClear: 'cache/clear',
} as const)

export interface ProviderRoutesDeps {
  active?: ActiveProviderSet
  getViews?: () => DomainViews | undefined
  views?: DomainViews
  status?: ProviderStatusService
  preferences?: ProviderPreferences
  getRecord?: (providerId: string) => ProviderRecord | undefined
}

function queryOf(url: URL, name: string): string | undefined
function queryOf(url: URL, name: string, fallback: string): string
function queryOf(url: URL, name: string, fallback?: string): string | undefined {
  const raw = url.searchParams.get(name)
  return raw === null ? fallback : raw
}

export function registerProviderRoutes(
  ctx: HostContext | null | undefined,
  deps?: ProviderRoutesDeps,
): Disposer | undefined {
  if (typeof ctx?.inject !== 'function') return undefined
  const active = deps?.active
  const viewsOf = () => (typeof deps?.getViews === 'function' ? deps.getViews() : deps?.views)
  const statusOf = () => deps?.status
  const preferencesOf = () => deps?.preferences
  const recordOfProvider = () =>
    typeof deps?.getRecord === 'function' ? deps.getRecord : undefined
  if (active === undefined && viewsOf() === undefined) return undefined

  const disposers: Disposer[] = []
  const release: Disposer = () => {
    while (disposers.length > 0) {
      const dispose = disposers.pop()
      try {
        if (dispose !== undefined) dispose()
      } catch {
        // 宿主可能已经撤掉了路由。
      }
    }
  }

  const wrap = (handler: (request: HttpRequest, response: HttpResponse) => Promise<void>): HttpHandler =>
    async (request, response) => {
      try {
        await handler(request, response)
      } catch (error) {
        const msg =
          error instanceof Error
            ? error.message
            : typeof error === 'object' && error !== null && 'message' in error
              ? String((error as PlainObject).message)
              : String(error)
        send(response, 500, {
          ok: false,
          code: CODES.PROVIDER_THROWN,
          error: msg,
        })
      }
    }

  ctx.inject(['webServer'], (scoped) => {
    const webServer = scoped?.webServer
    if (webServer === undefined || typeof webServer.register !== 'function') {
      ctx.logger?.warn?.('bazaar: webServer.register is unavailable; provider routes skipped')
      return
    }
    const register = (routePath: string, handler: HttpHandler, kind?: 'exact' | 'prefix') => {
      const dispose = webServer.register({ kind: kind ?? 'exact', path: routePath, handler })
      if (typeof dispose === 'function') disposers.push(dispose)
    }

    const writeBody = async (
      request: HttpRequest,
      response: HttpResponse,
      pathProviderId: string,
    ): Promise<PlainObject | undefined> => {
      const accepted = await acceptBody(request, response, {
        invalidBody: fail(CODES.PARAM_INVALID, 'invalid JSON body'),
      })
      if (!accepted.ok) return undefined
      const body = accepted.body
      const bodyProviderId = text(body.providerId)
      if (bodyProviderId === '' || bodyProviderId !== pathProviderId) {
        send(
          response,
          400,
          fail(
            CODES.PROVIDER_ID_MISMATCH,
            '请求体 providerId 与路径段不一致：路径=' +
              JSON.stringify(pathProviderId) +
              '，请求体=' +
              JSON.stringify(bodyProviderId),
            { pathProviderId, bodyProviderId },
          ),
        )
        return undefined
      }
      return body
    }

    register(
      PROVIDER_ROUTES.active,
      wrap(async (request, response) => {
        const accepted = await acceptBody(request, response, {
          invalidBody: fail(CODES.PARAM_INVALID, 'invalid JSON body'),
        })
        if (!accepted.ok) return
        const body = accepted.body
        const sessionId = requireSessionId(response, body.sessionId, {
          extra: { code: CODES.PARAM_INVALID },
        })
        if (sessionId === undefined) return
        if (active === undefined) {
          send(response, 503, fail(CODES.PROVIDER_THROWN, 'active provider service unavailable'))
          return
        }
        const result = await active.setActive(sessionId, body.activeProviders)
        send(response, result.ok === true ? 200 : 400, result)
      }),
    )

    register(
      PROVIDER_ROUTES.list,
      wrap(async (request, response) => {
        if (!requireMethod(request, response, 'GET')) return
        if (active === undefined) {
          send(response, 503, fail(CODES.PROVIDER_THROWN, 'active provider service unavailable'))
          return
        }
        const url = new URL(request.url ?? PROVIDER_ROUTES.list, 'http://localhost')
        const sessionId = sessionIdOf(url.searchParams.get('sessionId'))
        const result = await active.describeProviders(sessionId)
        send(response, 200, result)
      }),
    )

    register(
      PROVIDER_PREFIX,
      wrap(async (request, response) => {
        const url = new URL(request.url ?? PROVIDER_ROUTES.list, 'http://localhost')
        const rest = url.pathname.slice(PROVIDER_PREFIX.length).replace(/^\/+/, '')
        const segments = rest === '' ? [] : rest.split('/')
        const pathProviderId = segments[0] ?? ''
        const domainViews = viewsOf()
        const domainReady = domainViews !== undefined && typeof domainViews === 'object'

        const connectorWrite =
          request.method === 'POST' &&
          segments.length === 3 &&
          segments[1] === 'connectors' &&
          (segments[2] === 'session' || segments[2] === 'action')
        if (connectorWrite) {
          const body = await writeBody(request, response, pathProviderId)
          if (body === undefined) return
          if (domainReady === false || typeof domainViews.connectorAction !== 'function') {
            send(response, 503, fail(CODES.PROVIDER_THROWN, 'connector domain views unavailable'))
            return
          }
          const params: PlainObject = { ...body, providerId: pathProviderId }
          const action = segments[2] === 'session' ? 'state' : params.action
          const result = await domainViews.connectorAction({ ...params, action })
          send(response, result?.ok === false ? 400 : 200, result ?? ok({}))
          return
        }

        if (request.method === 'POST' && segments.length === 3 && segments[1] === 'actions') {
          const name = segments[2] ?? ''
          const body = await writeBody(request, response, pathProviderId)
          if (body === undefined) return
          const recordOf = recordOfProvider()
          if (recordOf === undefined) {
            send(response, 503, fail(CODES.PROVIDER_THROWN, 'provider registry unavailable'))
            return
          }
          const record = recordOf(pathProviderId)
          if (record === undefined || record === null) {
            send(response, 400, unknownProviderFailure(pathProviderId))
            return
          }
          const actions = record.actions
          const implementation =
            actions !== undefined && actions !== null && typeof actions[name] === 'function'
              ? actions[name]
              : undefined
          if (implementation === undefined) {
            send(
              response,
              400,
              fail(
                CODES.PARAM_INVALID,
                'provider ' +
                  pathProviderId +
                  ' 没有动作 "' +
                  name +
                  '"：可用动作 ' +
                  JSON.stringify(
                    actions === undefined || actions === null ? [] : Object.keys(actions),
                  ),
                { field: 'action', providerId: pathProviderId, action: name },
              ),
            )
            return
          }
          const result = (await implementation({ ...body, providerId: pathProviderId })) as
            | PlainObject
            | undefined
          send(response, result?.ok === false ? 400 : 200, result ?? ok({}))
          return
        }

        if (request.method === 'POST' && segments.length === 3 && segments[1] === 'accounts') {
          if (segments[2] !== 'action') {
            send(response, 400, fail(CODES.PARAM_INVALID, '账号子段只有 accounts/action'))
            return
          }
          const body = await writeBody(request, response, pathProviderId)
          if (body === undefined) return
          if (domainReady === false || typeof domainViews.accountAction !== 'function') {
            send(response, 503, fail(CODES.PROVIDER_THROWN, 'account domain views unavailable'))
            return
          }
          const result = await domainViews.accountAction({ ...body, providerId: pathProviderId })
          send(response, result?.ok === false ? 400 : 200, result ?? ok({}))
          return
        }

        if (request.method === 'POST' && segments.length === 2 && segments[1] === 'skill-install') {
          const body = await writeBody(request, response, pathProviderId)
          if (body === undefined) return
          if (domainReady === false || typeof domainViews.installSkill !== 'function') {
            send(response, 503, fail(CODES.PROVIDER_THROWN, 'skill domain views unavailable'))
            return
          }
          const result = await domainViews.installSkill({
            providerId: pathProviderId,
            skillId: body.skillId,
            force: body.force === true,
            workspace: body.workspace,
          })
          send(response, result?.ok === false ? 400 : 200, result ?? ok({}))
          return
        }

        if (request.method === 'POST' && segments.length === 3 && segments[1] === 'cache') {
          if (segments[2] !== 'clear') {
            send(response, 400, fail(CODES.PARAM_INVALID, '缓存子段只有 cache/clear'))
            return
          }
          const body = await writeBody(request, response, pathProviderId)
          if (body === undefined) return
          const status = statusOf()
          if (status === undefined || typeof status.clearCache !== 'function') {
            send(response, 503, fail(CODES.PROVIDER_THROWN, 'provider status service unavailable'))
            return
          }
          const result = await status.clearCache(pathProviderId)
          send(response, result?.ok === false ? 400 : 200, result ?? ok({}))
          return
        }

        if (segments.length === 2 && segments[1] === PROVIDER_SUBROUTES.enabled) {
          const preferences = preferencesOf()
          if (preferences === undefined || typeof preferences.setEnabled !== 'function') {
            send(response, 503, fail(CODES.PROVIDER_THROWN, 'provider preferences unavailable'))
            return
          }
          if (request.method === 'GET') {
            if (active === undefined) {
              send(
                response,
                503,
                fail(CODES.PROVIDER_THROWN, 'active provider service unavailable'),
              )
              return
            }
            const described = await active.describeProviders(undefined)
            const known =
              described.ok === true &&
              Array.isArray(described.items) &&
              described.items.some((item) => item.id === pathProviderId)
            if (known !== true) {
              const registered = described.ok === true ? described.items.map((i) => i.id) : []
              send(response, 400, unknownProviderFailure(pathProviderId, registered))
              return
            }
            const enabled = await preferences.isEnabled(pathProviderId)
            send(response, 200, ok({ providerId: pathProviderId, enabled }))
            return
          }
          if (!requireMethod(request, response, 'POST')) return
          const body = await writeBody(request, response, pathProviderId)
          if (body === undefined) return
          if (typeof body.enabled !== 'boolean') {
            send(
              response,
              400,
              fail(CODES.PARAM_INVALID, '请求体 enabled 必须是布尔值', { field: 'enabled' }),
            )
            return
          }
          const result = await preferences.setEnabled(pathProviderId, body.enabled)
          send(response, result?.ok === false ? 400 : 200, result ?? ok({}))
          return
        }

        if (request.method === 'GET' && segments.length === 2) {
          const sub = segments[1] ?? ''
          const sessionId = sessionIdOf(url.searchParams.get('sessionId'))
          if (sub === 'status') {
            const status = statusOf()
            if (status === undefined || typeof status.describe !== 'function') {
              send(
                response,
                503,
                fail(CODES.PROVIDER_THROWN, 'provider status service unavailable'),
              )
              return
            }
            const result = await status.describe(pathProviderId, sessionId)
            send(response, result?.ok === false ? 400 : 200, result ?? ok({}))
            return
          }
          const readers: Record<
            string,
            'listExperts' | 'listSkills' | 'listAccounts' | 'listConnectors'
          > = {
            experts: 'listExperts',
            'skill-market': 'listSkills',
            accounts: 'listAccounts',
            connectors: 'listConnectors',
          }
          const method = readers[sub]
          if (method === undefined) {
            send(
              response,
              400,
              fail(
                CODES.PARAM_INVALID,
                'provider 路由未识别：GET 支持 /providers、/providers/<id>、/providers/<id>/{' +
                  Object.keys(readers).join(',') +
                  ',status,' +
                  PROVIDER_SUBROUTES.enabled +
                  '}，POST 支持 /providers/active、/providers/<id>/{' +
                  [
                    PROVIDER_SUBROUTES.skillInstall,
                    PROVIDER_SUBROUTES.accountsAction,
                    PROVIDER_SUBROUTES.cacheClear,
                    PROVIDER_SUBROUTES.enabled,
                    'connectors/session',
                    'connectors/action',
                    'actions/<name>',
                  ].join(',') +
                  '}',
                { path: url.pathname, segments: segments.slice(0) },
              ),
            )
            return
          }
          if (domainReady === false || typeof domainViews[method] !== 'function') {
            send(response, 503, fail(CODES.PROVIDER_THROWN, 'domain views unavailable'))
            return
          }
          const params: PlainObject = {
            sessionId,
            providers: [pathProviderId],
            query: queryOf(url, 'query', ''),
            page: queryOf(url, 'page'),
            pageSize: queryOf(url, 'pageSize'),
          }
          if (sub === 'experts') params.categoryId = queryOf(url, 'categoryId')
          if (sub === 'connectors') params.status = queryOf(url, 'status', '')
          const result = await domainViews[method](params)
          send(response, result?.ok === false ? 400 : 200, result ?? ok({}))
          return
        }

        const list = request.method === 'GET' && rest === ''
        if (list) {
          if (active === undefined) {
            send(response, 503, fail(CODES.PROVIDER_THROWN, 'active provider service unavailable'))
            return
          }
          const sessionId = sessionIdOf(url.searchParams.get('sessionId'))
          send(response, 200, await active.describeProviders(sessionId))
          return
        }
        if (!requireMethod(request, response, 'GET')) return
        if (segments.length !== 1 || pathProviderId === '') {
          send(response, 400, {
            ok: false,
            code: CODES.PARAM_INVALID,
            error: 'provider route needs exactly /providers/<id>',
          })
          return
        }
        if (active === undefined) {
          send(response, 503, fail(CODES.PROVIDER_THROWN, 'active provider service unavailable'))
          return
        }
        const result = await active.resolveProvider(
          sessionIdOf(url.searchParams.get('sessionId')),
          pathProviderId,
        )
        if (result.ok === false) {
          send(response, 400, result)
          return
        }
        send(response, 200, result)
      }),
      'prefix',
    )

    ctx.logger?.info?.('bazaar: provider routes registered at ' + PROVIDER_PREFIX)
  })

  return release
}
