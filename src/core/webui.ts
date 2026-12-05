/**
 * 面板与工作台的扁平 HTTP 路由注册（/dsh-bazaar/*）。
 *
 * 与具体上游实现零耦合：分类、市场概览、连接器远端目录与本地专家包全部经通用
 * `deps.marketCatalog` 契约获取，不再持有任何特定上游的私有服务引用。
 */
import path from 'node:path'

import type { Disposer, PlainObject } from '../types/common.js'
import type {
  HostContext,
  HttpHandler,
  WebServerRoute,
  WebServerService,
} from '../types/dsh-host.js'
import type { ActiveProviderSet } from '../provider/active-set.js'
import type { DomainViews } from '../provider/domains.js'
import { CODES } from '../provider/errors.js'
import { AuthError } from './auth.js'
import { connectorUiHint, connectorUiUrl } from './connector-flow.js'
import {
  type HttpRequest,
  type HttpResponse,
  acceptBody,
  requireMethod,
  requireSessionId,
  requireWrite,
  send,
  sessionIdOf,
} from './http.js'
import { type OAuthSessionStore, handleCallbackRequest } from './oauth-session.js'
import { uninstallSkill } from './skill-install.js'
import {
  THIRD_PARTY_PROVIDER_ID,
  type ThirdPartyMarketKind,
  type ThirdPartyMarketService,
} from './third-party-markets.js'
import { clampPage, clampPageSize, messageOf } from './util.js'
import {
  type ExpertGroupLike,
  type LocalExpertItem,
  accountSnapshotOf,
  accountViewOf,
  createCategoryCache,
  intParam,
  list,
  sendFailure,
  text,
  withLocalExperts,
} from './webui-shared.js'

export { FAILURE_STATUS, failureStatus } from './webui-shared.js'

const PREFIX = '/dsh-bazaar'
const CATALOG_MAX_PAGE_SIZE = 60

const routeOwners = new WeakMap<object, Disposer>()

const ownRoutePath = (key: string): boolean => key === PREFIX || key.startsWith(PREFIX + '/')

export const ROUTES = {
  state: `${PREFIX}/state`,
  experts: `${PREFIX}/experts`,
  connectors: `${PREFIX}/connectors`,
  connectorsSession: `${PREFIX}/connectors/session`,
  connectorsAction: `${PREFIX}/connectors/action`,
  connectorsState: `${PREFIX}/connectors/state`,
  skillMarket: `${PREFIX}/skill-market`,
  skillInstall: `${PREFIX}/skill-install`,
  skillUninstall: `${PREFIX}/skill-uninstall`,
  accounts: `${PREFIX}/accounts`,
  accountsAction: `${PREFIX}/accounts/action`,
  select: `${PREFIX}/select`,
  skills: `${PREFIX}/skills`,
  off: `${PREFIX}/off`,
  update: `${PREFIX}/update`,
  updateAction: `${PREFIX}/update/action`,
  oauthCallback: `${PREFIX}/oauth/callback`,
  thirdPartyMarkets: `${PREFIX}/third-party-markets`,
} as const

export interface MarketCatalogAdapter {
  categories?: () => Promise<unknown[]> | unknown[]
  marketSize?: () => Promise<number | null>
  liveAvailable?: () => Promise<boolean>
  listConnectors?: (params: {
    query?: string
    page?: number
    pageSize?: number
  }) => Promise<{ items: PlainObject[]; total: number; hasMore?: boolean; source?: string }>
  listLocalExperts?: () => Promise<LocalExpertItem[]>
  thirdParty?: ThirdPartyMarketService
}

export interface WebUiSessionLike {
  getAgent?: (sessionId: string) => { session?: { header?: { cwd?: string } } } | undefined
  panelState: (sessionId: string) => Promise<object>
  skillsCacheDir?: (providerId: string) => string | undefined
  listMarketSkills?: (sessionId: string) => Promise<
    Array<{
      slug: string
      providerId: string
      skillId?: string
      name: string
      displayName: string
      description: string
      path: string
    }>
  >
  enableMarketSkill?: (
    sessionId: string,
    providerId: string,
    input: {
      slug: string
      skillId?: string
      name?: string
      displayName?: string
      description?: string
      path: string
    },
  ) => Promise<unknown>
  disableMarketSkill?: (
    sessionId: string,
    providerId: string | undefined,
    slug: string,
  ) => Promise<{ removed: boolean; slug: string; providerId: string | null }>
  selectExpert: (
    sessionId: string,
    expertId: string,
    options?: { providerId?: string },
  ) => Promise<unknown>
  setSkills: (
    sessionId: string,
    patch: {
      globalMode?: 'all' | 'selected'
      globalNames?: string[]
      expertNames?: string[]
    },
    options?: { providerId?: string },
  ) => Promise<unknown>
  clear: (sessionId: string, options?: { keepActive?: boolean }) => Promise<unknown>
}

export interface WebUiConnectorStatusLike {
  status: () => Promise<{
    installed?: boolean
    accountCount?: number
    usableAccountCount?: number
    source?: string | null
    own?: { count?: number; usableCount?: number }
  }>
}

export interface WebUiConnectorsControllerLike {
  connectorViews: () =>
    Promise<{ items: PlainObject[]; total: number }> | { items: PlainObject[]; total: number }
  catalog: () =>
    | Promise<{ items: PlainObject[]; total: number; categories: string[] }>
    | { items: PlainObject[]; total: number; categories: string[] }
  configs: () => Promise<{ items: PlainObject[]; total: number }>
  states?: (sessionId?: string) => Promise<Record<string, PlainObject>>
  stateOf: (id: string, sessionId?: string) => Promise<PlainObject | undefined>
  disabledOf: (sessionId?: string) => Iterable<string>
  disabledOfPersisted?: (sessionId?: string) => Promise<string[]>
  enabledOfPersisted?: (sessionId?: string) => Promise<string[]>
  setSession: (sessionId: string, ids: unknown) => string[]
  setSessionConnectorEnabled?: (
    sessionId: string,
    connectorId: string,
    enabled: boolean,
    serverName?: string,
  ) => Promise<{ enabled: string[]; disabled: string[] }>
  pendingOperations: () => string[]
  recordUiOpen?: (
    id: string,
    params: { serverName?: string; sessionId?: string },
  ) => Promise<unknown>
  uiCapability?: () => Promise<{ supported: boolean; param: string | null }>
  connect: (id: string, input: PlainObject) => Promise<PlainObject>
  cancelConnect: (id: string) => Promise<PlainObject>
  disconnect: (id: string) => Promise<PlainObject>
  unbind: (id: string) => Promise<PlainObject>
  updateHeaders: (id: string, headers: unknown) => Promise<PlainObject>
  updateEnv: (id: string, env: unknown) => Promise<PlainObject>
  setEnabled: (id: string, enabled: boolean, sessionId?: string) => Promise<PlainObject>
  setPatchedDisabled: (id: string, disabled: boolean) => Promise<PlainObject>
}

export interface WebUiUpdateLike {
  check?: () => Promise<object>
  install?: () => Promise<object>
}

export interface WebUiDeps {
  sessions: WebUiSessionLike
  update?: WebUiUpdateLike
  oauthSessions?: OAuthSessionStore | null
  onWebServer?: (webServer: WebServerService) => void
  getViews?: () => DomainViews | undefined
  getActive?: () => ActiveProviderSet | undefined
  views?: DomainViews
  active?: ActiveProviderSet
  builtinProviderId?: string
  marketCatalog?: MarketCatalogAdapter
  connector?: WebUiConnectorStatusLike
  connectors?: WebUiConnectorsControllerLike
  mnemon?: () => Promise<object>
  allowHosts?: readonly string[]
  allowInsecureLoopback?: boolean
}

function errorFieldOf(error: unknown, key: 'code' | 'details'): unknown {
  if (typeof error === 'object' && error !== null && key in error) {
    return (error as Record<string, unknown>)[key]
  }
  return undefined
}

export function registerWebUi(ctx: HostContext | null | undefined, deps: WebUiDeps): void {
  if (typeof ctx?.inject !== 'function') return
  const categories = createCategoryCache(deps.marketCatalog)
  const viewsOf = () => (typeof deps.getViews === 'function' ? deps.getViews() : deps.views)
  const activeOf = () => (typeof deps.getActive === 'function' ? deps.getActive() : deps.active)
  ctx.logger?.info?.('bazaar: registering web UI routes')
  const routeDisposers: Disposer[] = []
  const releaseRoutes: Disposer = () => {
    while (routeDisposers.length > 0) {
      const dispose = routeDisposers.pop()
      try {
        if (dispose !== undefined) dispose()
      } catch {
        // A route may already have been removed by the host.
      }
    }
  }
  try {
    ctx.inject(['webServer'], (scoped) => {
      const webServer = scoped?.webServer
      if (webServer === undefined || typeof webServer.register !== 'function') {
        ctx.logger?.warn?.('bazaar: webServer.register is unavailable')
        return
      }
      if (typeof deps.onWebServer === 'function') {
        try {
          deps.onWebServer(webServer)
        } catch (error) {
          ctx.logger?.warn?.('bazaar: onWebServer failed: %s', String(error))
        }
      }
      const priorRelease = routeOwners.get(webServer)
      if (typeof priorRelease === 'function') {
        try {
          priorRelease()
        } catch {
          // already released
        }
      }
      routeOwners.set(webServer, releaseRoutes)
      try {
        const table = (webServer as { exact?: unknown }).exact
        if (table instanceof Map) {
          for (const key of [...table.keys()]) {
            if (typeof key === 'string' && ownRoutePath(key)) table.delete(key)
          }
        }
      } catch {
        // Host internals are optional; the normal dispose path still works.
      }
      try {
        if (typeof scoped.effect === 'function') {
          scoped.effect(() => () => releaseRoutes(), 'bazaar: web routes')
        }
      } catch {
        // Older hosts may not expose effect on the injected scope.
      }
      const register = (route: WebServerRoute) => {
        const dispose = webServer.register(route)
        if (typeof dispose === 'function') routeDisposers.push(dispose)
        return dispose
      }
      try {
        const workspaceOf = (sessionId: string | undefined): string => {
          const agent = sessionId === undefined ? undefined : deps.sessions.getAgent?.(sessionId)
          const cwd = agent?.session?.header?.cwd
          return typeof cwd === 'string' && cwd.trim() !== '' ? cwd.trim() : process.cwd()
        }

        const mnemonState = async (): Promise<object> => {
          if (typeof deps.mnemon !== 'function') {
            return { available: false, version: null, path: null, source: null }
          }
          return deps.mnemon().catch(() => ({
            available: false,
            version: null,
            path: null,
            source: null,
          }))
        }

        const providerSummary = async (sessionId: string): Promise<PlainObject | null> => {
          const active = activeOf()
          if (active === undefined || typeof active.describeProviders !== 'function') return null
          try {
            const described = await active.describeProviders(sessionId)
            if (described.ok !== true) return null
            return {
              items: described.items,
              activeProviders: described.activeProviders,
              defaultProvider: described.defaultProvider,
            }
          } catch {
            return null
          }
        }

        // 面板壳每次都问一次远端目录总数；WorkBuddy 门户单次要 0.5~0.9s，
        // 而总数只在安装/卸载连接器插件时变化。缓存 30s，避免每次 /state 都等门户。
        let catalogSummaryCache: { at: number; count: number; source: string } | undefined

        const catalogSummary = async (
          fresh = false,
        ): Promise<{ count: number; source: string }> => {
          if (
            fresh !== true &&
            catalogSummaryCache !== undefined &&
            Date.now() - catalogSummaryCache.at < 30 * 1000
          ) {
            return {
              count: catalogSummaryCache.count,
              source: catalogSummaryCache.source,
            }
          }
          let answered: { count: number; source: string }
          try {
            if (typeof deps.marketCatalog?.listConnectors === 'function') {
              const catalog = await deps.marketCatalog.listConnectors({ page: 1, pageSize: 1 })
              answered = { count: catalog.total, source: catalog.source ?? 'workbuddy' }
            } else {
              throw new Error('no remote catalog')
            }
          } catch {
            try {
              const controller = deps.connectors
              if (controller === undefined) {
                answered = { count: 0, source: 'none' }
              } else {
                const local = await controller.catalog()
                answered = { count: local.total, source: 'local' }
              }
            } catch {
              answered = { count: 0, source: 'none' }
            }
          }
          catalogSummaryCache = { at: Date.now(), ...answered }
          return answered
        }

        const connectorSummary = async (sessionId: string, fresh = false): Promise<PlainObject> => {
          const controller = deps.connectors
          if (controller === undefined) {
            return {
              disabled: [],
              pluginCount: 0,
              catalogCount: 0,
              catalogSource: 'none',
              connectedCount: 0,
              boundCount: 0,
            }
          }
          const [plugins, catalogInfo, stateMap] = await Promise.all([
            Promise.resolve()
              .then(() => controller.connectorViews())
              .catch(() => ({ items: [] as PlainObject[], total: 0 })),
            catalogSummary(fresh),
            Promise.resolve()
              .then(() => controller.states?.(sessionId))
              .catch(() => ({}) as Record<string, PlainObject>),
          ])
          const states = Object.values(stateMap ?? {})
          const [disabledIds, enabledIds] = await Promise.all([
            controller.disabledOfPersisted?.(sessionId) ??
              Promise.resolve([...controller.disabledOf(sessionId)]),
            controller.enabledOfPersisted?.(sessionId) ?? Promise.resolve([]),
          ])
          return {
            disabled: disabledIds,
            enabled: enabledIds,
            enabledCount: enabledIds.length,
            pluginCount: plugins.total ?? plugins.items.length,
            catalogCount: catalogInfo.count,
            catalogSource: catalogInfo.source,
            connectedCount: states.filter((state) => state?.connected === true).length,
            boundCount: states.filter((state) => state?.bound === true).length,
          }
        }

        const panelState = async (sessionId: string, fresh = false): Promise<PlainObject> => {
          const state = await deps.sessions.panelState(sessionId)
          const [
            items,
            marketTotal,
            liveAvailable,
            connectorStatus,
            connectorsView,
            mnemon,
            providers,
            installedSkills,
          ] = await Promise.all([
            categories(),
            typeof deps.marketCatalog?.marketSize === 'function'
              ? deps.marketCatalog.marketSize().catch(() => null)
              : Promise.resolve(null),
            typeof deps.marketCatalog?.liveAvailable === 'function'
              ? deps.marketCatalog.liveAvailable().catch(() => false)
              : Promise.resolve(false),
            deps.connector !== undefined
              ? deps.connector.status().catch(() => undefined)
              : Promise.resolve(undefined),
            connectorSummary(sessionId, fresh),
            mnemonState(),
            providerSummary(sessionId),
            // 胶囊上的「已启用技能数」严格来自当前会话自己的市场技能清单，
            // 绝不扫描全局工作区 `.dsh/skills/`，保证新会话初始为 0、跨会话零串扰。
            typeof deps.sessions.listMarketSkills === 'function'
              ? deps.sessions.listMarketSkills(sessionId).catch(() => [])
              : Promise.resolve([]),
          ])
          const activeProviderIds = new Set(
            (state as { activeProviders?: readonly string[] }).activeProviders ?? [],
          )
          const installedSkillCount = installedSkills.filter(
            (skill) => activeProviderIds.size === 0 || activeProviderIds.has(skill.providerId),
          ).length
          return {
            ...state,
            installedSkillCount,
            providers,
            categories: items,
            market: {
              source: liveAvailable ? 'portal' : 'cos',
              marketTotal,
              portalAvailable: liveAvailable,
            },
            mnemon,
            connector:
              connectorStatus === undefined
                ? null
                : {
                    installed: connectorStatus.installed,
                    accountCount: connectorStatus.accountCount,
                    usableAccountCount: connectorStatus.usableAccountCount,
                    source: connectorStatus.source ?? null,
                    own:
                      connectorStatus.own === undefined
                        ? null
                        : {
                            count: connectorStatus.own.count,
                            usableCount: connectorStatus.own.usableCount,
                          },
                  },
            connectors: connectorsView,
          }
        }

        const sendPanelState = async (
          response: HttpResponse,
          sessionId: string,
          fresh = false,
        ): Promise<void> => {
          send(response, 200, { ok: true, state: await panelState(sessionId, fresh) })
        }

        const readPostedBody = async (
          request: HttpRequest,
          response: HttpResponse,
        ): Promise<PlainObject | undefined> => {
          const accepted = await acceptBody(request, response, { empty: {} })
          if (!accepted.ok) return undefined
          return accepted.body
        }

        const handle =
          (fn: (request: HttpRequest, response: HttpResponse) => Promise<void>): HttpHandler =>
          async (request, response) => {
            try {
              await fn(request, response)
            } catch (error) {
              if (error instanceof AuthError) {
                send(response, 401, { ok: false, error: `${error.code}: ${error.message}` })
                return
              }
              send(response, 500, {
                ok: false,
                error: messageOf(error),
              })
            }
          }

        register({
          kind: 'exact',
          path: ROUTES.state,
          handler: handle(async (request, response) => {
            if (!requireMethod(request, response, 'GET')) return
            const url = new URL(request.url ?? '/', 'http://localhost')
            const sessionId = requireSessionId(response, url.searchParams.get('sessionId'))
            if (sessionId === undefined) return
            await sendPanelState(response, sessionId, url.searchParams.get('fresh') === '1')
          }),
        })

        register({
          kind: 'exact',
          path: ROUTES.connectors,
          handler: handle(async (request, response) => {
            if (!requireMethod(request, response, 'GET')) return
            const controller = deps.connectors
            if (controller === undefined) {
              send(response, 200, { ok: true, view: 'plugins', items: [], total: 0, disabled: [] })
              return
            }
            const url = new URL(request.url ?? '/', 'http://localhost')
            const view = url.searchParams.get('view') === 'catalog' ? 'catalog' : 'plugins'
            const query = text(url.searchParams.get('query')).trim().toLowerCase()
            const category = text(url.searchParams.get('category')).trim() || undefined
            const sessionId = sessionIdOf(url.searchParams.get('sessionId'))
            const page = clampPage(url.searchParams.get('page'), 1)
            const pageSize = clampPageSize(
              url.searchParams.get('pageSize'),
              24,
              CATALOG_MAX_PAGE_SIZE,
            )

            if (view === 'catalog') {
              let source: string
              let items: PlainObject[]
              let total: number
              let catalogCategories: string[] = []
              let hasMore: boolean
              try {
                if (typeof deps.marketCatalog?.listConnectors !== 'function') {
                  throw new Error('remote connector catalog unavailable')
                }
                const remote = await deps.marketCatalog.listConnectors({ query, page, pageSize })
                source = remote.source ?? 'workbuddy'
                items = remote.items
                total = remote.total
                hasMore = remote.hasMore === true
              } catch (error) {
                ctx.logger?.warn?.('bazaar: connector market fallback: %s', messageOf(error))
                source = 'local'
                const catalog = await Promise.resolve()
                  .then(() => controller.catalog())
                  .catch(() => ({
                    items: [] as PlainObject[],
                    total: 0,
                    categories: [] as string[],
                  }))
                const filtered = catalog.items
                  .filter((item) => category === undefined || item.category === category)
                  .filter((item) => {
                    if (query === '') return true
                    const tags = Array.isArray(item.tags) ? item.tags : []
                    return [item.id, item.name, item.vendor, item.summary, item.category, ...tags]
                      .join(' ')
                      .toLowerCase()
                      .includes(query)
                  })
                total = filtered.length
                items = filtered.slice((page - 1) * pageSize, page * pageSize)
                catalogCategories = catalog.categories
                hasMore = page * pageSize < filtered.length
              }
              send(response, 200, {
                ok: true,
                view,
                source,
                total,
                categories: catalogCategories,
                page,
                pageSize,
                hasMore,
                items,
              })
              return
            }

            const pluginsView = await Promise.resolve()
              .then(() => controller.connectorViews())
              .catch(() => ({ items: [] as PlainObject[], total: 0 }))
            const filtered = pluginsView.items.filter((item) => {
              if (query === '') return true
              return [item.id, item.name, item.packageName, item.description]
                .join(' ')
                .toLowerCase()
                .includes(query)
            })
            send(response, 200, {
              ok: true,
              view,
              total: filtered.length,
              items: filtered,
              disabled: await (controller.disabledOfPersisted?.(sessionId) ??
                Promise.resolve([...controller.disabledOf(sessionId)])),
            })
          }),
        })

        register({
          kind: 'exact',
          path: ROUTES.connectorsSession,
          handler: handle(async (request, response) => {
            const body = await readPostedBody(request, response)
            if (body === undefined) return
            const controller = deps.connectors
            if (controller === undefined) {
              send(response, 200, { ok: false, error: 'connector controller unavailable' })
              return
            }
            const sessionId = requireSessionId(response, body.sessionId)
            if (sessionId === undefined) return
            const connectorId = text(body.connectorId ?? body.id).trim()
            if (
              connectorId !== '' &&
              typeof body.enabled === 'boolean' &&
              typeof controller.setSessionConnectorEnabled === 'function'
            ) {
              const source = text(body.source).trim()
              const providerId = text(body.providerId ?? body.provider).trim()
              let serverName = text(body.serverName).trim() || undefined
              if (source === 'plugin') {
                const current = new Set(
                  await (controller.disabledOfPersisted?.(sessionId) ??
                    Promise.resolve([...controller.disabledOf(sessionId)])),
                )
                if (body.enabled) current.delete(connectorId)
                else current.add(connectorId)
                const appliedIds = controller.setSession(sessionId, [...current])
                send(response, 200, {
                  ok: true,
                  disabled: appliedIds,
                  enabled: await (controller.enabledOfPersisted?.(sessionId) ??
                    Promise.resolve([])),
                  state: await panelState(sessionId, true),
                })
                return
              }
              // 已有凭据但当前尚未挂载的市场连接器：启用时静默复用已有凭据热挂载，无需重新授权。
              if (body.enabled === true && body.autoConnect === true && providerId !== '') {
                const views = viewsOf()
                if (views !== undefined) {
                  const connected = await views.connectorAction({
                    providerId,
                    action: 'connect',
                    id: connectorId,
                    sessionId,
                  })
                  if (connected.ok === false) {
                    sendFailure(response, connected)
                    return
                  }
                  if (
                    connected.done === false ||
                    connected.applied === false ||
                    connected.failed === true ||
                    connected.needsToken === true ||
                    connected.needsFields === true ||
                    connected.needsAuth === true
                  ) {
                    send(response, 409, {
                      ...connected,
                      ok: false,
                      error:
                        text(connected.message) ||
                        '连接器尚未完成挂载，请先重新授权或补全凭据后再启用',
                    })
                    return
                  }
                  if (typeof connected.serverName === 'string' && connected.serverName !== '') {
                    serverName = connected.serverName
                  }
                }
              }
              const updated = await controller.setSessionConnectorEnabled(
                sessionId,
                connectorId,
                body.enabled,
                serverName,
              )
              send(response, 200, {
                ok: true,
                disabled: updated.disabled,
                enabled: updated.enabled,
                state: await panelState(sessionId, true),
              })
              return
            }
            const appliedIds = controller.setSession(sessionId, body.disabled)
            send(response, 200, {
              ok: true,
              disabled: appliedIds,
              state: await panelState(sessionId, true),
            })
          }),
        })

        register({
          kind: 'exact',
          path: ROUTES.connectorsState,
          handler: handle(async (request, response) => {
            if (!requireMethod(request, response, 'GET')) return
            const controller = deps.connectors
            if (controller === undefined || typeof controller.states !== 'function') {
              send(response, 200, { ok: true, configs: [], states: {} })
              return
            }
            const url = new URL(request.url ?? '/', 'http://localhost')
            const sessionId = sessionIdOf(url.searchParams.get('sessionId'))
            const [configs, states] = await Promise.all([
              controller.configs(),
              controller.states(sessionId),
            ])
            send(response, 200, {
              ok: true,
              total: configs.total,
              configs: configs.items,
              states,
              pending: controller.pendingOperations(),
            })
          }),
        })

        register({
          kind: 'exact',
          path: ROUTES.connectorsAction,
          handler: handle(async (request, response) => {
            const body = await readPostedBody(request, response)
            if (body === undefined) return
            const controller = deps.connectors
            if (controller === undefined) {
              send(response, 200, { ok: false, error: 'connector controller unavailable' })
              return
            }
            const connectorId = text(body.connectorId ?? body.id).trim()
            if (connectorId === '') {
              send(response, 400, { ok: false, error: 'connectorId is required' })
              return
            }
            const sessionId = sessionIdOf(body.sessionId)
            const action = text(body.action ?? 'connect').trim()
            if (action === 'openConnectorUi') {
              const config =
                typeof controller.configs === 'function'
                  ? (await controller.configs()).items.find((item) => item.id === connectorId)
                  : undefined
              const serverName =
                text(body.serverName).trim() !== ''
                  ? text(body.serverName).trim()
                  : text(config?.serverName).trim()
              const entry =
                typeof controller.recordUiOpen === 'function'
                  ? await controller.recordUiOpen(connectorId, { serverName, sessionId })
                  : null
              const capability =
                typeof controller.uiCapability === 'function'
                  ? await controller.uiCapability()
                  : { supported: false, param: null }
              const stateMap =
                typeof controller.states === 'function' ? await controller.states(sessionId) : {}
              send(response, 200, {
                ok: true,
                action,
                connectorId,
                url: connectorUiUrl({
                  serverName,
                  configId: connectorId,
                  deepLinkParam: capability.supported === true ? (capability.param ?? '') : '',
                }),
                hint: connectorUiHint(config, stateMap[connectorId], {
                  deepLink: capability.supported === true,
                }),
                deepLink: capability.supported === true,
                uiOpen: entry,
                state: stateMap[connectorId] ?? null,
              })
              return
            }
            let result: PlainObject
            switch (action) {
              case 'connect':
              case 'repairConnect':
              case 'reauthorize':
                result = await controller.connect(connectorId, {
                  action,
                  sessionId,
                  token: typeof body.token === 'string' ? body.token : undefined,
                  header: typeof body.header === 'string' ? body.header : undefined,
                  headers: body.headers,
                  env: body.env,
                  credentials: body.credentials,
                })
                break
              case 'cancel':
                result = await controller.cancelConnect(connectorId)
                break
              case 'disconnect':
                result = await controller.disconnect(connectorId)
                break
              case 'unbind':
                result = await controller.unbind(connectorId)
                break
              case 'updateHeaders':
                result = await controller.updateHeaders(connectorId, body.headers)
                break
              case 'updateEnv':
                result = await controller.updateEnv(connectorId, body.env)
                break
              case 'setEnabled':
                result = await controller.setEnabled(connectorId, body.enabled !== false, sessionId)
                break
              case 'setPatchedDisabled':
                result = await controller.setPatchedDisabled(connectorId, body.disabled === true)
                break
              default:
                send(response, 400, { ok: false, error: `unknown action: ${action}` })
                return
            }
            send(response, 200, {
              ok:
                result?.success === true ||
                result?.status === 'connecting' ||
                result?.status === 'action-required',
              action,
              connectorId,
              result,
              state: await controller.stateOf(connectorId, sessionId),
            })
          }),
        })

        register({
          kind: 'exact',
          path: ROUTES.experts,
          handler: handle(async (request, response) => {
            if (!requireMethod(request, response, 'GET')) return
            const url = new URL(request.url ?? '/', 'http://localhost')
            const sessionId = sessionIdOf(url.searchParams.get('sessionId'))
            const providerParam = text(url.searchParams.get('provider')).trim()
            const views = viewsOf()
            if (views === undefined) {
              send(response, 503, { ok: false, error: 'expert market views are unavailable' })
              return
            }
            const grouped = await views.listExperts({
              sessionId,
              providers: providerParam === '' ? undefined : [providerParam],
              query: text(url.searchParams.get('query')).trim(),
              categoryId: text(url.searchParams.get('categoryId')).trim() || undefined,
              page: intParam(url, 'page'),
              pageSize: intParam(url, 'pageSize'),
            })
            if (grouped.ok !== true) {
              sendFailure(response, grouped)
              return
            }
            const localItems =
              typeof deps.marketCatalog?.listLocalExperts === 'function'
                ? await deps.marketCatalog.listLocalExperts().catch(() => [] as LocalExpertItem[])
                : []
            const localPlugins = new Set(localItems.map((item) => item.plugin))
            const rawGroups = Array.isArray(grouped.groups)
              ? (grouped.groups as ExpertGroupLike[])
              : []
            const groups = withLocalExperts(
              rawGroups.map((group) => ({
                ...group,
                items: group.items.map((item) => ({
                  ...item,
                  installed:
                    typeof item.plugin === 'string' ? localPlugins.has(item.plugin) : false,
                })),
              })),
              localItems,
              deps.builtinProviderId,
              text(url.searchParams.get('query')).trim(),
              text(url.searchParams.get('categoryId')).trim() || undefined,
            )
            const items = groups.flatMap((group) => group.items)
            const matchedTotal = groups.reduce((sum, group) => sum + (group.matchedTotal ?? 0), 0)
            send(response, 200, {
              ok: true,
              groups,
              items,
              activeProviders: grouped.activeProviders,
              matchedTotal,
              page: grouped.page,
              pageSize: grouped.pageSize,
              hasMore: groups.some((group) => group.hasMore === true),
            })
          }),
        })

        register({
          kind: 'exact',
          path: ROUTES.thirdPartyMarkets,
          handler: handle(async (request, response) => {
            const thirdParty = deps.marketCatalog?.thirdParty
            if (thirdParty === undefined) {
              send(response, 503, { ok: false, error: '第三方市场配置服务不可用' })
              return
            }
            const method = (request.method ?? 'GET').toUpperCase()
            if (method === 'GET') {
              const url = new URL(request.url ?? '/', 'http://localhost')
              const rawKind = text(url.searchParams.get('kind')).trim()
              const kind =
                rawKind === 'skill' || rawKind === 'expert' || rawKind === 'connector'
                  ? (rawKind as ThirdPartyMarketKind)
                  : undefined
              const refresh = url.searchParams.get('refresh') === '1'
              const markets = await thirdParty.listSources({ kind, refresh })
              send(response, 200, { ok: true, markets })
              return
            }
            const body = await readPostedBody(request, response)
            if (body === undefined) return
            const action = text(body.action).trim()
            const rawKind = text(body.kind).trim()
            const kind =
              rawKind === 'skill' || rawKind === 'expert' || rawKind === 'connector'
                ? (rawKind as ThirdPartyMarketKind)
                : undefined
            if (action === 'refresh') {
              const markets = await thirdParty.listSources({ kind, refresh: true })
              send(response, 200, { ok: true, markets })
              return
            }
            if (kind === undefined) {
              send(response, 400, { ok: false, error: 'kind must be skill | expert | connector' })
              return
            }
            if (action === 'add') {
              const outcome = await thirdParty.addSource({
                kind,
                url: text(body.url).trim(),
                name: text(body.name).trim() || undefined,
              })
              if (outcome.ok === false) {
                send(response, 400, { ok: false, error: outcome.error })
                return
              }
              const markets = await thirdParty.listSources({ kind, refresh: kind === 'skill' })
              send(response, 200, { ok: true, source: outcome.source, markets })
              return
            }
            if (action === 'toggle') {
              const outcome = await thirdParty.toggleSource({
                kind,
                id: text(body.id).trim(),
                enabled: body.enabled !== false,
              })
              if (outcome.ok === false) {
                send(response, 400, { ok: false, error: outcome.error })
                return
              }
              const markets = await thirdParty.listSources({ kind })
              send(response, 200, { ok: true, source: outcome.source, markets })
              return
            }
            if (action === 'remove') {
              const outcome = await thirdParty.removeSource({
                kind,
                id: text(body.id).trim(),
              })
              if (outcome.ok === false) {
                send(response, 400, { ok: false, error: outcome.error })
                return
              }
              const markets = await thirdParty.listSources({ kind })
              send(response, 200, { ok: true, removed: outcome.removed, markets })
              return
            }
            send(response, 400, { ok: false, error: `unknown action: ${action}` })
          }),
        })

        register({
          kind: 'exact',
          path: ROUTES.skillMarket,
          handler: handle(async (request, response) => {
            if (!requireMethod(request, response, 'GET')) return
            const url = new URL(request.url ?? '/', 'http://localhost')
            const sessionId = sessionIdOf(url.searchParams.get('sessionId'))
            const providerParam = text(url.searchParams.get('provider')).trim()
            const views = viewsOf()
            if (views === undefined) {
              send(response, 503, { ok: false, error: 'skill market views are unavailable' })
              return
            }
            const query = text(url.searchParams.get('query')).trim()
            const categoryId = text(url.searchParams.get('categoryId')).trim()
            const refresh = url.searchParams.get('refresh') === '1'
            const thirdParty = deps.marketCatalog?.thirdParty
            const [grouped, thirdPartyResult] = await Promise.all([
              views.listSkills({
                sessionId,
                providers: providerParam === '' ? undefined : [providerParam],
                query,
                page: intParam(url, 'page'),
                pageSize: intParam(url, 'pageSize'),
              }),
              categoryId === 'skillMarket' && providerParam === '' && thirdParty !== undefined
                ? thirdParty.querySkills({ query, refresh }).catch((error: unknown) => {
                    ctx.logger?.warn?.(
                      'bazaar: third-party skill market query failed: %s',
                      String(error),
                    )
                    return null
                  })
                : Promise.resolve(null),
            ])
            if (grouped.ok !== true && thirdPartyResult === null) {
              sendFailure(response, grouped)
              return
            }
            const workspace = workspaceOf(sessionId)
            let sessionSkills: Array<{ slug: string; providerId: string }> = []
            if (sessionId !== undefined && typeof deps.sessions.listMarketSkills === 'function') {
              try {
                sessionSkills = await deps.sessions.listMarketSkills(sessionId)
              } catch (error) {
                ctx.logger?.warn?.('bazaar: cannot list session market skills: %s', String(error))
              }
            }
            const installedPairs = new Set(
              sessionSkills.map((skill) => `${skill.providerId}\u0000${skill.slug}`),
            )
            const installedBySlug = new Map<string, string>()
            for (const skill of sessionSkills) {
              if (!installedBySlug.has(skill.slug))
                installedBySlug.set(skill.slug, skill.providerId)
            }
            const providerGroups =
              grouped.ok === true && Array.isArray(grouped.groups)
                ? (grouped.groups as ExpertGroupLike[])
                : []
            const thirdPartyGroups: ExpertGroupLike[] =
              thirdPartyResult !== null
                ? thirdPartyResult.groups.map((group) => ({
                    providerId: group.providerId,
                    displayName: group.displayName,
                    status: group.status,
                    message: group.message,
                    total: group.total,
                    matchedTotal: group.matchedTotal,
                    hasMore: group.hasMore,
                    items: group.items,
                  }))
                : []
            const rawGroups = [...thirdPartyGroups, ...providerGroups]
            const groups = rawGroups.map((group) => ({
              ...group,
              items: group.items.map((item) => {
                const slug = typeof item.slug === 'string' ? item.slug : ''
                const owner = slug === '' ? null : (installedBySlug.get(slug) ?? null)
                const matchedSelf =
                  slug !== '' && installedPairs.has(`${group.providerId}\u0000${slug}`)
                return {
                  ...item,
                  installed: matchedSelf,
                  installedBy: matchedSelf ? group.providerId : owner,
                }
              }),
            }))
            const items = groups.flatMap((group) => group.items)
            send(response, 200, {
              ok: true,
              groups,
              items,
              total: items.length,
              activeProviders: grouped.ok === true ? grouped.activeProviders : [],
              page: grouped.ok === true ? grouped.page : 1,
              pageSize: grouped.ok === true ? grouped.pageSize : items.length,
              hasMore: groups.some((group) => group.hasMore === true),
              workspace,
              installed: sessionSkills.map((skill) => skill.slug),
            })
          }),
        })

        register({
          kind: 'exact',
          path: ROUTES.skillInstall,
          handler: handle(async (request, response) => {
            const body = await readPostedBody(request, response)
            if (body === undefined) return
            const skillId = text(body.skillId).trim()
            if (skillId === '') {
              send(response, 400, { ok: false, error: 'skillId is required' })
              return
            }
            const sessionId = sessionIdOf(body.sessionId)
            const workspace = workspaceOf(sessionId)
            const views = viewsOf()
            if (views === undefined) {
              send(response, 503, { ok: false, error: 'skill market views are unavailable' })
              return
            }
            const explicit = text(body.providerId ?? body.provider).trim()
            if (explicit === THIRD_PARTY_PROVIDER_ID || skillId.startsWith('tp:')) {
              const thirdParty = deps.marketCatalog?.thirdParty
              if (thirdParty === undefined) {
                send(response, 503, { ok: false, error: '第三方技能市场服务不可用' })
                return
              }
              const targetRoot =
                (typeof deps.sessions.skillsCacheDir === 'function'
                  ? deps.sessions.skillsCacheDir(THIRD_PARTY_PROVIDER_ID)
                  : undefined) ?? path.join(workspace, '.dsh', 'skills')
              const installed = await thirdParty.installSkill({ skillId, targetRoot })
              if (installed.ok === false) {
                send(response, 400, { ok: false, error: installed.error, message: installed.error })
                return
              }
              if (
                sessionId !== undefined &&
                typeof deps.sessions.enableMarketSkill === 'function'
              ) {
                await deps.sessions.enableMarketSkill(sessionId, THIRD_PARTY_PROVIDER_ID, {
                  slug: installed.slug,
                  skillId,
                  name: installed.name,
                  displayName: installed.displayName,
                  description: installed.description,
                  path: installed.installedPath,
                })
              }
              send(response, 200, {
                ...installed,
                providerId: THIRD_PARTY_PROVIDER_ID,
                ok: true,
                sessionScoped: sessionId !== undefined,
              })
              return
            }
            let providerId = explicit === '' ? undefined : explicit
            if (providerId === undefined) {
              const active = activeOf()
              const resolved = await active?.resolveProvider?.(sessionId, undefined)
              if (resolved?.ok !== true) {
                sendFailure(
                  response,
                  resolved ?? {
                    code: CODES.PROVIDER_REQUIRED,
                    message: '安装技能必须带 providerId',
                  },
                )
                return
              }
              providerId = resolved.providerId
            }
            const skillsRootDir =
              typeof deps.sessions.skillsCacheDir === 'function'
                ? deps.sessions.skillsCacheDir(providerId)
                : undefined
            const result = await views.installSkill({
              providerId,
              skillId,
              workspace,
              ...(skillsRootDir !== undefined ? { skillsRootDir } : {}),
              force: body.force === true,
            })
            if (result.ok !== true) {
              if (
                result.code === CODES.PORTAL_AUTH_REQUIRED ||
                result.code === CODES.MARKET_AUTH_REQUIRED
              ) {
                send(response, 401, { ...result, ok: false, authRequired: true })
                return
              }
              sendFailure(response, result)
              return
            }
            const installedObj =
              result.installed !== null &&
              typeof result.installed === 'object' &&
              !Array.isArray(result.installed)
                ? (result.installed as PlainObject)
                : undefined
            const installedSlug = text(result.slug ?? installedObj?.slug).trim()
            const installedPath = text(result.installedPath ?? installedObj?.path).trim()
            if (
              sessionId !== undefined &&
              installedSlug !== '' &&
              installedPath !== '' &&
              typeof deps.sessions.enableMarketSkill === 'function'
            ) {
              await deps.sessions.enableMarketSkill(sessionId, providerId, {
                slug: installedSlug,
                skillId,
                name: text(installedObj?.name ?? body.name ?? installedSlug),
                displayName: text(
                  installedObj?.displayName ?? body.displayName ?? body.name ?? installedSlug,
                ),
                description: text(installedObj?.description ?? body.description),
                path: installedPath,
              })
            }
            ctx.logger?.info?.(
              'bazaar: enabled session skill %s -> %s (session=%s)',
              installedSlug,
              installedPath,
              sessionId ?? 'global',
            )
            send(response, 200, {
              ...result,
              ok: true,
              sessionScoped: sessionId !== undefined,
            })
          }),
        })

        register({
          kind: 'exact',
          path: ROUTES.skillUninstall,
          handler: handle(async (request, response) => {
            const body = await readPostedBody(request, response)
            if (body === undefined) return
            const slug = text(body.slug ?? body.skillId).trim()
            if (slug === '') {
              send(response, 400, { ok: false, error: 'slug is required' })
              return
            }
            const sessionId = sessionIdOf(body.sessionId)
            const workspace = workspaceOf(sessionId)
            const explicit = text(body.providerId ?? body.provider).trim()
            let providerId = explicit === '' ? undefined : explicit
            if (providerId === undefined) {
              const active = activeOf()
              const resolved = await active?.resolveProvider?.(sessionId, undefined)
              if (resolved?.ok !== true) {
                sendFailure(
                  response,
                  resolved ?? {
                    code: CODES.PROVIDER_REQUIRED,
                    message: '卸载技能必须带 providerId',
                  },
                )
                return
              }
              providerId = resolved.providerId
            }
            if (sessionId !== undefined && typeof deps.sessions.disableMarketSkill === 'function') {
              const disabled = await deps.sessions.disableMarketSkill(sessionId, providerId, slug)
              ctx.logger?.info?.(
                'bazaar: disabled session skill %s (session=%s removed=%s)',
                disabled.slug,
                sessionId,
                String(disabled.removed),
              )
              send(response, 200, {
                ok: true,
                removed: disabled.removed,
                slug: disabled.slug,
                providerId: disabled.providerId,
                sessionScoped: true,
              })
              return
            }
            let result: PlainObject
            try {
              result = await uninstallSkill({ workspace, slug, providerId })
            } catch (error) {
              const errCode = errorFieldOf(error, 'code')
              const errDetails = errorFieldOf(error, 'details')
              sendFailure(response, {
                code: typeof errCode === 'string' ? errCode : CODES.PARAM_INVALID,
                message: messageOf(error),
                ...(errDetails !== undefined ? { details: errDetails } : {}),
              })
              return
            }
            ctx.logger?.info?.(
              'bazaar: uninstalled skill %s from %s (removed=%s)',
              result.slug,
              result.path,
              String(result.removed),
            )
            send(response, 200, { ok: true, ...result })
          }),
        })

        register({
          kind: 'exact',
          path: ROUTES.accounts,
          handler: handle(async (request, response) => {
            if (!requireMethod(request, response, 'GET')) return
            const views = viewsOf()
            if (views === undefined || typeof views.listAccounts !== 'function') {
              send(response, 200, {
                ok: true,
                available: false,
                own: [],
                all: [],
                pending: [],
                summary: null,
              })
              return
            }
            const outcome = await views.listAccounts({ providers: [deps.builtinProviderId] })
            if (outcome.ok === false) {
              sendFailure(response, outcome)
              return
            }
            send(response, 200, { ok: true, available: true, ...accountViewOf(outcome) })
          }),
        })

        register({
          kind: 'exact',
          path: ROUTES.accountsAction,
          handler: handle(async (request, response) => {
            const body = await readPostedBody(request, response)
            if (body === undefined) return
            const requested = text(body.action ?? 'list').trim()
            const action = requested === 'start' ? 'login' : requested
            const views = viewsOf()
            if (views === undefined || typeof views.accountAction !== 'function') {
              send(response, 200, {
                ok: false,
                action: requested,
                error: 'account service unavailable',
              })
              return
            }
            try {
              const outcome = await views.accountAction({
                ...body,
                action,
                providerId: deps.builtinProviderId,
              })
              if (outcome.ok === false) {
                sendFailure(response, outcome)
                return
              }
              if (action === 'list') {
                send(response, 200, { ok: true, action: requested, ...accountViewOf(outcome) })
                return
              }
              const result = outcome.result
              const flat =
                result !== null && typeof result === 'object' && !Array.isArray(result)
                  ? (result as PlainObject)
                  : {}
              const payload: PlainObject = { ok: true, action: requested, result, ...flat }
              const builtinId = deps.builtinProviderId ?? ''
              if (
                (action === 'poll' && flat.account !== undefined) ||
                action === 'refresh' ||
                action === 'remove'
              ) {
                payload.accounts = await accountSnapshotOf(views, builtinId)
              }
              send(response, 200, payload)
            } catch (error) {
              ctx.logger?.warn?.('bazaar: account action %s failed: %s', action, String(error))
              send(response, 200, {
                ok: false,
                action: requested,
                error: messageOf(error),
              })
            }
          }),
        })

        register({
          kind: 'exact',
          path: ROUTES.select,
          handler: handle(async (request, response) => {
            const body = await readPostedBody(request, response)
            if (body === undefined) return
            const sessionId = sessionIdOf(body.sessionId)
            const expertId = text(body.expertId).trim()
            if (sessionId === undefined || expertId === '') {
              send(response, 400, { ok: false, error: 'sessionId and expertId are required' })
              return
            }
            const providerId = text(body.providerId ?? body.provider).trim()
            try {
              await deps.sessions.selectExpert(sessionId, expertId, {
                providerId: providerId === '' ? undefined : providerId,
              })
            } catch (error) {
              const errCode = errorFieldOf(error, 'code')
              if (typeof errCode === 'string') {
                const errDetails = errorFieldOf(error, 'details')
                const detailsObj =
                  errDetails !== null &&
                  typeof errDetails === 'object' &&
                  !Array.isArray(errDetails)
                    ? (errDetails as PlainObject)
                    : {}
                sendFailure(response, {
                  code: errCode,
                  message: messageOf(error),
                  ...detailsObj,
                })
                return
              }
              throw error
            }
            await sendPanelState(response, sessionId, true)
          }),
        })

        register({
          kind: 'exact',
          path: ROUTES.skills,
          handler: handle(async (request, response) => {
            const body = await readPostedBody(request, response)
            if (body === undefined) return
            const sessionId = requireSessionId(response, body.sessionId)
            if (sessionId === undefined) return
            const providerId = text(body.providerId ?? body.provider).trim()
            try {
              await deps.sessions.setSkills(
                sessionId,
                {
                  globalMode:
                    body.globalMode === 'selected'
                      ? 'selected'
                      : body.globalMode === 'all'
                        ? 'all'
                        : undefined,
                  globalNames: list(body.globalNames),
                  expertNames: list(body.expertNames),
                },
                { providerId: providerId === '' ? undefined : providerId },
              )
            } catch (error) {
              const errCode = errorFieldOf(error, 'code')
              if (typeof errCode === 'string') {
                const errDetails = errorFieldOf(error, 'details')
                const detailsObj =
                  errDetails !== null &&
                  typeof errDetails === 'object' &&
                  !Array.isArray(errDetails)
                    ? (errDetails as PlainObject)
                    : {}
                sendFailure(response, {
                  code: errCode,
                  message: messageOf(error),
                  ...detailsObj,
                })
                return
              }
              throw error
            }
            await sendPanelState(response, sessionId, true)
          }),
        })

        register({
          kind: 'exact',
          path: ROUTES.off,
          handler: handle(async (request, response) => {
            const body = await readPostedBody(request, response)
            if (body === undefined) return
            const sessionId = requireSessionId(response, body.sessionId)
            if (sessionId === undefined) return
            await deps.sessions.clear(sessionId, { keepActive: true })
            await sendPanelState(response, sessionId, true)
          }),
        })

        register({
          kind: 'exact',
          path: ROUTES.update,
          handler: handle(async (request, response) => {
            if (!requireMethod(request, response, 'GET')) return
            if (typeof deps.update?.check !== 'function') {
              send(response, 200, {
                ok: true,
                update: { updateAvailable: false, currentVersion: null, latestVersion: null },
              })
              return
            }
            try {
              const update = await deps.update.check()
              send(response, 200, { ok: true, update })
            } catch (error) {
              send(response, 200, {
                ok: true,
                update: { updateAvailable: false, currentVersion: null, latestVersion: null },
                error: messageOf(error),
              })
            }
          }),
        })

        register({
          kind: 'exact',
          path: ROUTES.updateAction,
          handler: handle(async (request, response) => {
            if (!requireWrite(request, response)) return
            if (typeof deps.update?.install !== 'function') {
              send(response, 400, { ok: false, error: 'update service unavailable' })
              return
            }
            const result = await deps.update.install()
            send(response, 200, result ?? { ok: true })
          }),
        })

        if (deps.oauthSessions !== undefined && deps.oauthSessions !== null) {
          const oauthSessions = deps.oauthSessions
          register({
            kind: 'exact',
            path: ROUTES.oauthCallback,
            handler: handle(async (request, response) => {
              if (request.method !== 'GET') {
                response.writeHead(405, { 'content-type': 'text/html; charset=utf-8' })
                response.end('<h1>405</h1><p>授权回调只接受 GET。</p>')
                return
              }
              const url = new URL(request.url ?? '/', 'http://localhost')
              const result = handleCallbackRequest({
                sessions: oauthSessions,
                query: url.searchParams,
              })
              response.writeHead(result.status, {
                ...result.headers,
                'cache-control': 'no-store',
                'content-length': Buffer.byteLength(result.body),
              })
              response.end(result.body)
            }),
          })
        }

        ctx.logger?.info?.('bazaar: web UI routes registered')
      } catch (error) {
        console.error('[bazaar] route registration failed', error)
      }
    })
  } catch (error) {
    ctx.logger?.warn?.('bazaar: web UI routes failed: %s', String(error))
  }
  try {
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => () => releaseRoutes(), 'bazaar: dispose web routes')
    }
  } catch {
    // The scoped effect above is the primary path.
  }
}
