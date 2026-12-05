import os from 'node:os'
import path from 'node:path'

import type { PlainObject } from './types/common.js'
import type { BazaarPluginConfig, HostContext, WebServerService } from './types/dsh-host.js'
import { createActionRunner, formatActionResult, type ActionArgs } from './core/actions.js'
import {
  AuthError,
  type AuthConfig,
  type AuthCredentialDescription,
  type AuthCredentialsSource,
  type AuthMode,
  type ConnectorRegion,
  describeAuth,
  redact,
  resolveAuth,
} from './core/auth.js'
import { BundleStore } from './core/bundle.js'
import {
  createCredentialChannel,
  type HostCredentialsService,
} from './core/connector-credentials.js'
import { createConnectorProvisioner } from './core/connector-provision.js'
import { WorkBuddyConnector } from './core/connector.js'
import { createConnectorController } from './core/connectors.js'
import { createMnemonDetector } from './core/mnemon.js'
import { CALLBACK_PATH, createOAuthSessions } from './core/oauth-session.js'
import { SessionManager, type SessionAgent } from './core/session.js'
import { defineTool } from './core/tool-def.js'
import { createThirdPartyMarketService } from './core/third-party-markets.js'
import { createUpdateService } from './core/update.js'
import { expandHome, messageOf, resolveDshHome } from './core/util.js'
import { createAccountService } from './core/wb-accounts.js'
import { type MarketCatalogAdapter, registerWebUi } from './core/webui.js'
import { createActiveProviderSet, type ActiveProviderSet } from './provider/active-set.js'
import { CONNECTOR_ACTIONS } from './provider/contract.js'
import { createDomainDispatcher } from './provider/dispatch.js'
import { createDomainViews, type DomainViews } from './provider/domains.js'
import { providerLayout } from './provider/paths.js'
import { createProviderPreferences } from './provider/preferences.js'
import { createProviderRegistry } from './provider/registry.js'
import { registerProviderRoutes } from './provider/routes.js'
import { createProviderStatus, providerLayoutOf } from './provider/status.js'
import { registerDoubaoProvider } from './providers/doubao/index.js'
import { createConnectorPluginSource } from './providers/workbuddy/connector-plugins.js'
import { registerWorkbuddyProvider } from './providers/workbuddy/index.js'
import type { OAuthClientOverride } from './providers/workbuddy/connector-store.js'
import { MarketClient } from './providers/workbuddy/market.js'
import { PortalMarket } from './providers/workbuddy/portal.js'

const DEFAULT_HOST = 'acc-1258344699.cos.accelerate.myqcloud.com'
const DEFAULT_BASE = `https://${DEFAULT_HOST}/workbuddy/expert-marketplace`
const PORTAL_HOSTS = ['www.workbuddy.cn', 'www.workbuddy.ai']
const CDN_HOSTS = ['openplatform-cdn.codebuddy.cn']
const PLUGIN_HOSTS = ['static.workbuddy.cn']
const LOGIN_HOSTS = ['www.codebuddy.cn', 'www.codebuddy.ai']

/** 内置默认 providerId（参与目录与凭据名推导）。 */
export const BUILTIN_PROVIDER_ID = 'workbuddy'

export const name = 'dsh-bazaar'
export const inject = ['tools', 'agents', 'systemPrompt', 'skills'] as const

function asConnectorRegion(value: unknown): ConnectorRegion | undefined {
  return value === 'cn' || value === 'global' ? value : undefined
}

function asMarketMode(value: unknown): 'portal' | 'cos' {
  return value === 'cos' ? 'cos' : 'portal'
}

function asOAuthClients(value: unknown): Record<string, OAuthClientOverride> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  return value as Record<string, OAuthClientOverride>
}

export function apply(ctx: HostContext, config: BazaarPluginConfig = {}): void {
  if (config.enabled === false) return

  const resolvedDataDir = expandHome(config.dataDir ?? path.join(resolveDshHome(), 'bazaar'))
  const resolvedProviderId = config.providerId ?? BUILTIN_PROVIDER_ID
  const builtinLayout = providerLayout(resolvedDataDir, resolvedProviderId)
  const defaultAccountsDir =
    builtinLayout.ok === true
      ? builtinLayout.accounts
      : path.join(resolvedDataDir, 'providers', resolvedProviderId, 'accounts')
  const defaultCacheDir =
    builtinLayout.ok === true
      ? builtinLayout.cache
      : path.join(resolvedDataDir, 'providers', resolvedProviderId, 'cache')

  const settings = {
    marketMode: asMarketMode(config.marketMode),
    marketBaseUrl: config.marketBaseUrl ?? DEFAULT_BASE,
    manifestPath: config.manifestPath ?? '/expert_center.json',
    portalBaseUrl: config.portalBaseUrl ?? 'https://www.workbuddy.cn',
    portalPrefix: config.portalPrefix ?? '/portal',
    timeoutMs: config.timeoutMs ?? 20000,
    retries: config.retries ?? 1,
    cacheTtlMs: config.cacheTtlMs ?? 6 * 60 * 60 * 1000,
    staleWhileErrorMs: config.staleWhileErrorMs ?? 7 * 24 * 60 * 60 * 1000,
    authMode: (config.authMode ?? 'auto') as AuthMode | string,
    providerId: resolvedProviderId,
    defaultProvider: config.defaultProvider ?? '',
    credentialRef: config.credentialRef,
    headerName: config.headerName ?? 'Authorization',
    headerPrefix: config.headerPrefix ?? 'Bearer ',
    connectorRegion: asConnectorRegion(config.connectorRegion),
    allowHosts: config.allowHosts ?? [DEFAULT_HOST, ...PORTAL_HOSTS, ...CDN_HOSTS, ...PLUGIN_HOSTS],
    allowInsecureLoopback: config.allowInsecureLoopback === true,
    maxPromptChars: config.maxPromptChars ?? 60000,
    maxSelectedSkills: config.maxSelectedSkills ?? 64,
    githubClientId:
      typeof config.githubClientId === 'string' ? config.githubClientId.trim() : undefined,
    oauthClients: asOAuthClients(config.oauthClients),
    dataDir: resolvedDataDir,
    dshHome: expandHome(config.dshHome ?? resolveDshHome()),
    accountsDir: expandHome(config.accountsDir ?? defaultAccountsDir),
    cacheDir: expandHome(config.cacheDir ?? defaultCacheDir),
    localRoots: config.localRoots ?? [
      path.join(os.homedir(), '.workbuddy', 'plugins', 'marketplaces', 'experts', 'plugins'),
      path.join(os.homedir(), '.workbuddy', 'plugins', 'marketplaces', 'my-experts'),
    ],
  }

  if (settings.authMode === 'workbuddy-connector' && config.allowPublicMarketAuth !== true) {
    try {
      if (new URL(settings.marketBaseUrl).hostname.toLowerCase() === DEFAULT_HOST) {
        throw new Error(
          'refusing to send a WorkBuddy token to the public market host; use authMode=none, or set allowPublicMarketAuth=true only if the market operator requires it',
        )
      }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('refusing')) throw error
    }
  }

  const urlConfig = Object.freeze({
    allowHosts: Object.freeze(
      Array.from(
        new Set([
          ...settings.allowHosts,
          ...LOGIN_HOSTS.filter((host) => settings.allowHosts.includes(host) === false),
        ]),
      ),
    ),
    allowInsecureLoopback: settings.allowInsecureLoopback,
  })

  const connector = new WorkBuddyConnector({
    dshHome: settings.dshHome,
    providerId: settings.providerId,
    accountsDir: settings.accountsDir,
    urlConfig,
  })
  const accounts = createAccountService({
    connector,
    fetchImpl: config.fetchImpl,
    urlConfig,
  })

  // 宿主 credentials 服务是异步就绪的可选 Service：optional inject + 动态 ctx.get 实时解析。
  const credentialsHost: { service: HostCredentialsService | null } = { service: null }
  if (typeof ctx?.inject === 'function') {
    try {
      ctx.inject(['credentials'], (scoped) => {
        credentialsHost.service =
          (scoped?.credentials as HostCredentialsService | undefined) ?? null
        try {
          if (typeof scoped?.effect === 'function') {
            scoped.effect(
              () => () => {
                credentialsHost.service = null
              },
              'bazaar: credentials',
            )
          }
        } catch {
          // 夹具 ctx 的 scoped 可能没有 effect。
        }
      })
    } catch {
      // 不支持可选注入的极简宿主退回 ctx.get('credentials')。
    }
  }
  const resolveCredentials = (): HostCredentialsService | undefined => {
    if (credentialsHost.service !== null && credentialsHost.service !== undefined) {
      return credentialsHost.service
    }
    try {
      return ctx?.get?.<HostCredentialsService>('credentials')
    } catch {
      return undefined
    }
  }

  const credentials: AuthCredentialsSource = {
    async resolve(ref) {
      const svc = resolveCredentials()
      if (svc === undefined || svc === null || typeof svc.resolve !== 'function') return undefined
      try {
        const hit = await svc.resolve(ref)
        if (hit === undefined || hit === null) return undefined
        return {
          ...hit,
          value: typeof hit.value === 'string' ? hit.value : undefined,
        }
      } catch {
        return undefined
      }
    },
    async describe(ref): Promise<AuthCredentialDescription> {
      const svc = resolveCredentials()
      if (svc === undefined || svc === null || typeof svc.describe !== 'function') {
        return { configured: false, source: 'unavailable', writable: false }
      }
      try {
        const result = await svc.describe(ref)
        return result !== null && typeof result === 'object'
          ? (result as AuthCredentialDescription)
          : { configured: false, source: 'unavailable', writable: false }
      } catch {
        return { configured: false, source: 'unavailable', writable: false }
      }
    },
  }

  const authConfig: AuthConfig = {
    mode: settings.authMode,
    providerId: settings.providerId,
    credentialRef: settings.credentialRef,
    headerName: settings.headerName,
    headerPrefix: settings.headerPrefix,
    connectorRegion: settings.connectorRegion,
    allowHosts: settings.allowHosts,
    allowInsecureLoopback: settings.allowInsecureLoopback,
  }
  const sources = { credentials, connector }

  const portalAuthMode: AuthMode | string =
    settings.authMode === 'auto' || settings.authMode === 'workbuddy-connector'
      ? 'auto'
      : settings.authMode
  const portal = new PortalMarket({
    baseUrl: settings.portalBaseUrl,
    prefix: settings.portalPrefix,
    timeoutMs: settings.timeoutMs,
    retries: settings.retries,
    allowHosts: settings.allowHosts,
    allowInsecureLoopback: settings.allowInsecureLoopback,
    authProvider: (extra = {}) =>
      resolveAuth(
        {
          ...authConfig,
          mode: portalAuthMode,
          portalBaseUrl: settings.portalBaseUrl,
          ...(Array.isArray(extra?.excludeAccountIds)
            ? { excludeAccountIds: extra.excludeAccountIds }
            : {}),
        },
        sources,
      ),
  })

  const market = new MarketClient({
    baseUrl: settings.marketBaseUrl,
    manifestPath: settings.manifestPath,
    timeoutMs: settings.timeoutMs,
    retries: settings.retries,
    cacheTtlMs: settings.cacheTtlMs,
    staleWhileErrorMs: settings.staleWhileErrorMs,
    cacheDir: settings.cacheDir,
    allowHosts: settings.allowHosts,
    allowInsecureLoopback: settings.allowInsecureLoopback,
    mode: settings.marketMode,
    portal,
    authProvider: () =>
      resolveAuth(
        {
          ...authConfig,
          mode:
            settings.authMode === 'auto' || settings.authMode === 'workbuddy-connector'
              ? 'none'
              : settings.authMode,
        },
        sources,
      ),
  })

  const connectorPlugins = createConnectorPluginSource({
    cacheDir: settings.cacheDir,
    urlConfig,
    logger: ctx.logger,
  })

  const bundles = new BundleStore({
    cacheDir: settings.cacheDir,
    market,
    localRoots: settings.localRoots,
    maxPromptChars: settings.maxPromptChars,
  })

  const runtime: { views?: DomainViews; activeProviders?: ActiveProviderSet } = {}

  const sessions = new SessionManager({
    ctx,
    market,
    bundles,
    config: settings,
    getViews: () => runtime.views,
  })

  const connectorProvisioner = createConnectorProvisioner({
    ctx,
    resolvePatchPath: () => connectors.patchPath,
    logger: ctx.logger,
  })

  const connectorCredentials = createCredentialChannel(resolveCredentials)

  const connectors = createConnectorController(ctx, {
    dataDir: settings.dataDir,
    provisioner: connectorProvisioner,
    providerGate: {
      defaultProviderId: settings.providerId,
      activeProvidersOf: (sessionId) =>
        runtime.activeProviders === undefined ? [] : runtime.activeProviders.activeFor(sessionId),
    },
    sessionStore: {
      read: (sessionId) => sessions.readDisabledConnectors(sessionId),
      write: (sessionId, ids) => sessions.writeDisabledConnectors(sessionId, ids),
    },
    sessionEnabledStore: {
      read: (sessionId) => sessions.readEnabledConnectors(sessionId),
      write: (sessionId, ids, servers) => sessions.writeEnabledConnectors(sessionId, ids, servers),
    },
  })
  connectors.init()

  const mnemonState = createMnemonDetector({
    dshHome: resolveDshHome(),
    profileDir: () => connectors.profileDir,
  })

  const updateService = createUpdateService({ logger: ctx.logger })
  const oauthSessions = createOAuthSessions()

  const webHost: { server: WebServerService | null } = { server: null }
  const redirectUriFor = (): string | null => {
    const webServer = webHost.server as (WebServerService & { getOrigin?: () => unknown }) | null
    const getOrigin = webServer?.getOrigin
    if (typeof getOrigin !== 'function') return null
    try {
      const origin = getOrigin.call(webServer)
      if (typeof origin !== 'string' || origin === '') return null
      return origin.replace(/\/+$/, '') + CALLBACK_PATH
    } catch {
      return null
    }
  }

  // 通过通用 MarketCatalogAdapter 收口分类、市场摘要、远端连接器目录与本地专家包，
  // 使 src/core/webui.ts 彻底不持有 WorkBuddy 私有服务引用（零上游耦合）。
  const marketCatalog: MarketCatalogAdapter = {
    categories: () => market.categories(),
    marketSize: () => market.marketSize(),
    liveAvailable: () => portal.available(),
    listConnectors: async (params) => {
      const result = await portal.listBuddyConnectors(params)
      return {
        items: result.items as unknown as PlainObject[],
        total: result.total,
        hasMore: result.hasMore,
        source: BUILTIN_PROVIDER_ID,
      }
    },
    listLocalExperts: async () =>
      (await bundles.listLocal()).map((item) => ({
        ...item,
        id: item.id,
        plugin: item.plugin ?? undefined,
        agentName: item.agentName ?? undefined,
        displayName: item.displayName ?? undefined,
        profession: item.profession ?? undefined,
        description: item.description ?? undefined,
        categoryId: item.categoryId ?? undefined,
      })),
    thirdParty: createThirdPartyMarketService({
      dataDir: settings.dataDir,
      logger: ctx.logger,
    }),
  }

  registerWebUi(ctx, {
    sessions,
    update: updateService,
    oauthSessions,
    onWebServer: (server) => {
      webHost.server = server
    },
    getViews: () => runtime.views,
    getActive: () => runtime.activeProviders,
    builtinProviderId: BUILTIN_PROVIDER_ID,
    marketCatalog,
    connector,
    connectors,
    mnemon: mnemonState,
    allowHosts: settings.allowHosts,
    allowInsecureLoopback: settings.allowInsecureLoopback,
  })

  const preferences = createProviderPreferences({ dataDir: settings.dataDir })

  const registry = createProviderRegistry({
    session: {
      async clearProvider(providerId) {
        return sessions.clearProvider(providerId)
      },
    },
    onChange(event) {
      ctx.logger?.info?.(`bazaar: provider ${event.type}: ${String(event.providerId ?? '')}`)
    },
  })

  const activeProviders = createActiveProviderSet(registry, {
    defaultProvider: settings.defaultProvider,
    preferences,
    session: {
      readActive: (sessionId) => sessions.readActive(sessionId),
      writeActive: (sessionId, providerIds) => sessions.writeActive(sessionId, providerIds),
    },
    onNotice: (notice) => {
      ctx.logger?.warn?.(`bazaar: ${notice.message}`)
    },
  })
  runtime.activeProviders = activeProviders

  const dispatcher = createDomainDispatcher(registry, {
    resolveActive: () => [],
  })
  const views = createDomainViews({ registry, active: activeProviders, dispatcher })
  runtime.views = views

  const providerStatus = createProviderStatus({
    registry,
    layoutOf: providerLayoutOf(settings.dataDir),
    activeOf: (sessionId) => activeProviders.activeFor(sessionId),
    describeCredential: (providerId, record) =>
      describeAuth({ ...authConfig, providerId, credentialRef: record?.credentialRef }, sources),
  })

  const bazaarService = {
    providers: {
      register: (candidate: unknown) => registry.register(candidate),
      async unregister(providerId: unknown) {
        const result = await registry.unregister(providerId)
        if (result.ok === true) await activeProviders.clearProvider(providerId)
        return result
      },
      list: () => registry.list(),
      get: (providerId: unknown) => registry.get(providerId),
    },
  }

  if (typeof ctx.provide === 'function') ctx.provide('bazaar', bazaarService)
  else ctx.bazaar = bazaarService

  void registerWorkbuddyProvider(registry, {
    portal,
    market,
    connectors,
    accounts,
    connectorPlugins,
    connectorProvisioner,
    credentials: connectorCredentials,
    oauthSessions,
    redirectUriFor,
    sessionEnabledFor: async (sessionId, connectorId, source) => {
      if (sessionId === undefined || sessionId === '') return true
      if (source === 'plugin') {
        const disabledIds = await connectors.disabledOfPersisted(sessionId)
        return disabledIds.includes(connectorId) === false
      }
      const [enabledIds, disabledIds] = await Promise.all([
        connectors.enabledOfPersisted(sessionId),
        connectors.disabledOfPersisted(sessionId),
      ])
      return enabledIds.includes(connectorId) && disabledIds.includes(connectorId) === false
    },
    onSessionConnect: async (sessionId, connectorId, serverName) => {
      await connectors.setSessionConnectorEnabled(sessionId, connectorId, true, serverName)
    },
    config: {
      allowHosts: settings.allowHosts,
      allowInsecureLoopback: settings.allowInsecureLoopback,
      dataDir: settings.dataDir,
      githubClientId: settings.githubClientId,
      oauthClients: settings.oauthClients,
    },
  }).then(
    (result) => {
      if (result?.ok === false) {
        ctx.logger?.warn?.(`bazaar: 内置 provider 注册失败 ${result.code}: ${result.message}`)
      }
    },
    (error) => {
      ctx.logger?.warn?.(`bazaar: 内置 provider 注册异常 ${messageOf(error)}`)
    },
  )

  void registerDoubaoProvider(registry, {
    connectorProvisioner,
    credentials: connectorCredentials,
    oauthSessions,
    redirectUriFor,
    sessionEnabledFor: async (sessionId, connectorId) => {
      if (sessionId === undefined || sessionId === '') return true
      const [enabledIds, disabledIds] = await Promise.all([
        connectors.enabledOfPersisted(sessionId),
        connectors.disabledOfPersisted(sessionId),
      ])
      return enabledIds.includes(connectorId) && disabledIds.includes(connectorId) === false
    },
    onSessionConnect: async (sessionId, connectorId, serverName) => {
      await connectors.setSessionConnectorEnabled(sessionId, connectorId, true, serverName)
    },
    config: {
      allowHosts: settings.allowHosts,
      allowInsecureLoopback: settings.allowInsecureLoopback,
      bazaarDir: settings.dataDir,
      logger: ctx.logger,
    },
  }).then(
    (result) => {
      if (result?.ok === false) {
        ctx.logger?.warn?.(`bazaar: 豆包 provider 注册失败 ${result.code}: ${result.message}`)
      }
    },
    (error) => {
      ctx.logger?.warn?.(`bazaar: 豆包 provider 注册异常 ${messageOf(error)}`)
    },
  )

  const releaseProviderRoutes = registerProviderRoutes(ctx, {
    active: activeProviders,
    getViews: () => views,
    status: providerStatus,
    preferences,
    getRecord: (providerId) => registry.getRecord(providerId),
  })

  const { run } = createActionRunner({
    activeProviders,
    sessions,
    connector,
    accounts,
    market,
    portal,
    bundles,
    connectors,
    mnemonState,
    settings,
    getViews: () => views,
    describeAuth: () => describeAuth(authConfig, sources),
  })

  if (ctx.tools !== undefined && typeof ctx.tools.register === 'function') {
    ctx.tools.register(
      defineTool({
        name: 'bazaar_helper',
        description:
          'Inspect or change the expert, skill and connector selection of the CALLING session. ' +
          'Actions: status, providers, experts, expert, off, skills, set-skills, skill-market, connector, account, market, categories. ' +
          'providers lists every registered marketplace with its capabilities and whether this session has it active; pass provider=<id> to target one library explicitly. ' +
          'expert and set-skills REQUIRE provider: one session can light several libraries at once, so the same expert id in two libraries is two different experts. ' +
          "accountAction=list|login|poll|cancel|refresh|remove signs in to WorkBuddy in-process (no dsh-connect-workbuddy needed) and stores the token in this plugin's own account store. " +
          'market queries the live WorkBuddy marketplace, which requires a signed-in account token. ' +
          'The selection is session-scoped: it never changes another session and never writes global configuration. ' +
          'connectorAction=' +
          CONNECTOR_ACTIONS.join('|') +
          ' drives the WorkBuddy connector catalog for this session; ' +
          'authorize returns status connected|connecting|action-required|failed, and action-required carries the token form or OAuth handoff to finish.',
        parameters: {
          action: {
            type: 'string',
            required: true,
            description:
              'status | expert | off | skills | set-skills | skill-market | connector | account | market | categories',
          },
          skillAction: {
            type: 'string',
            description:
              'Skill sub-action for action=skills: install (needs skillId) | installed (list what is on disk in the workspace).',
          },
          skillId: {
            type: 'string',
            description:
              'Market skill id (skill_...) used with action=skills, skillAction=install.',
          },
          force: {
            type: 'boolean',
            description:
              'Skill install: break a leftover .lock-<slug> directory instead of waiting it out. Use only when you know the previous install died; it can interrupt a live one.',
          },
          page: {
            type: 'number',
            description: 'Page number for action=skill-market (default 1).',
          },
          pageSize: {
            type: 'number',
            description: 'Page size for action=skill-market (default 12, max 24).',
          },
          expertId: {
            type: 'string',
            description: 'Expert id, plugin slug or agentName used by action=expert.',
          },
          connectorAction: {
            type: 'string',
            description:
              'Connector sub-action for action=connector: list (default) | state | authorize | poll | cancel | ' +
              'copy-config | remove | connect | disconnect | enable | disable | refresh. ' +
              'repair / repairConnect / reauthorize / unbind / updateHeaders / updateEnv are retired and refused with a reason.',
          },
          connectorId: {
            type: 'string',
            description:
              'Connector id from the catalog or a connector plugin name, used with connectorAction.',
          },
          accountAction: {
            type: 'string',
            description:
              "Account sub-action for action=account: list (default) | login | poll | cancel | refresh | remove. login returns a verificationUri a human must open; poll with the returned loginId stores the single market credential in this plugin's own provider directory.",
          },
          accountId: {
            type: 'string',
            description:
              'Account id from accountAction=list, used with accountAction=refresh or remove.',
          },
          loginId: {
            type: 'string',
            description:
              'Login id returned by accountAction=login, used with accountAction=poll or cancel.',
          },
          region: {
            type: 'string',
            description:
              'WorkBuddy realm for accountAction=login/poll: cn (default) or global. A token issued by one realm is rejected by the other, so pick the realm the human actually uses.',
          },
          token: {
            type: 'string',
            description:
              'Credential for connectorAction=connect when the connector authorises by api-key or bearer token.',
          },
          provider: {
            type: 'string',
            description:
              'Target provider id (^[a-z][a-z0-9-]{0,31}$). action=providers lists the registered set and which are active for this session. ' +
              'An unknown or malformed id is refused with BAZAAR_PROVIDER_UNKNOWN / BAZAAR_PROVIDER_INVALID_ID instead of guessing another library.',
          },
          query: {
            type: 'string',
            description:
              'Search text used by action=market, experts, skill-market and connector. For action=connector with connectorAction=list it searches both the installed connector plugins and every active library connector catalog; matched catalog rows come back under providerConnectors with id/providerId/state.',
          },
          mode: {
            type: 'string',
            description: 'Global skill mode for action=set-skills: all or selected.',
          },
          names: {
            type: 'string',
            description: 'Comma-separated global skill names for action=set-skills.',
          },
          expertNames: {
            type: 'string',
            description: 'Comma-separated expert skill names for action=set-skills.',
          },
          categoryId: {
            type: 'string',
            description:
              'Category filter for action=experts. Combines with query inside each library partition.',
          },
        },
        output: {
          schema: { type: 'string' },
          render: (_args, value) => [{ type: 'text', text: String(value) }],
        },
        async execute(args, exec) {
          const agent = exec?.agent as SessionAgent | undefined
          if (agent === undefined) return 'ERROR: bazaar_helper requires a calling session'
          try {
            const result = await run(agent, args.action, args as ActionArgs)
            return formatActionResult(result)
          } catch (error) {
            const message =
              error instanceof AuthError
                ? `${error.code}: ${redact(error.message, [])}`
                : redact(messageOf(error), [])
            return `ERROR: ${message}`
          }
        },
      }),
    )
  }

  const commands = ctx.get?.<{ register?: (command: PlainObject) => unknown }>('commands')
  if (commands !== undefined && typeof commands.register === 'function') {
    commands.register({
      name: 'bazaar',
      description: "Select or inspect this session's expert, skills and connectors.",
      input: {
        hint: 'status | providers | experts [provider=<id>] [query] | expert <id> provider=<id> | off | skills [install <skillId> provider=<id> [--force] | installed] | connector <list|state|authorize|poll|cancel|copy-config|remove|connect|disconnect|enable|disable> [id] [query] | account <list|login|poll|refresh|remove> [id] | market <query>',
      },
      async handler(payload: { agent?: SessionAgent; rawInput?: unknown }) {
        const agent = payload?.agent
        if (agent === undefined) return { kind: 'error', text: 'no calling session' }
        const tokens = String(payload?.rawInput ?? '')
          .trim()
          .split(/\s+/)
          .filter(Boolean)
        const action = tokens.shift() ?? 'status'
        const args: ActionArgs = {}
        for (const token of [...tokens]) {
          const [key, value] = token.split('=')
          if (key === 'provider') {
            args.provider = value
            tokens.splice(tokens.indexOf(token), 1)
          }
          if (key === 'categoryId') {
            args.categoryId = value
            tokens.splice(tokens.indexOf(token), 1)
          }
        }
        if (action === 'expert') args.expertId = tokens.join(' ')
        if (action === 'experts' || action === 'market' || action === 'skill-market') {
          args.query = tokens.join(' ')
        }
        if (action === 'skills') {
          const sub = tokens.shift()
          if (sub === 'install' || sub === 'installed') {
            args.skillAction = sub
            const rest = tokens.filter((token) => token !== '--force')
            if (sub === 'install') args.skillId = rest.shift() ?? ''
            args.force = tokens.indexOf('--force') >= 0
          }
        }
        if (action === 'connector') {
          args.connectorAction = tokens.shift() ?? 'list'
          const rest = tokens.join(' ').trim()
          if (rest !== '') args.connectorId = rest
        }
        if (action === 'account') {
          args.accountAction = tokens.shift() ?? 'list'
          for (const token of [...tokens]) {
            const [key, value] = token.split('=')
            if (key === 'region') {
              args.region = value
              tokens.splice(tokens.indexOf(token), 1)
            }
            if (key === 'loginId') {
              args.loginId = value
              tokens.splice(tokens.indexOf(token), 1)
            }
          }
          const target = tokens.join(' ').trim()
          if (target !== '') {
            if (args.accountAction === 'poll' || args.accountAction === 'cancel') {
              args.loginId = target
            } else {
              args.accountId = target
            }
          }
        }
        if (action === 'set-skills') {
          for (const token of tokens) {
            const [key, value] = token.split('=')
            if (key === 'mode') args.mode = value
            if (key === 'names') args.names = value
            if (key === 'expertNames') args.expertNames = value
          }
        }
        try {
          return { kind: 'success', text: formatActionResult(await run(agent, action, args)) }
        } catch (error) {
          return { kind: 'error', text: redact(messageOf(error), []) }
        }
      },
    })
  }

  ctx.on?.('agent/created', (payload: unknown) => {
    const agent = (payload as { agent?: SessionAgent } | null | undefined)?.agent
    if (agent !== undefined) void sessions.onAgentCreated(agent)
  })
  ctx.on?.('agent/disposed', (payload: unknown) => {
    const agent = (payload as { agent?: { id?: string } } | null | undefined)?.agent
    if (agent?.id !== undefined) sessions.onAgentDisposed(agent.id)
  })

  if (typeof ctx.effect === 'function') {
    ctx.effect(
      () => () => {
        if (typeof releaseProviderRoutes === 'function') releaseProviderRoutes()
        connectors.dispose()
        oauthSessions.clear()
        void sessions.disposeAll()
      },
      'bazaar: dispose session fibers',
    )
  }

  queueMicrotask(() => {
    void sessions.reconcile().catch((error) => {
      ctx.logger?.warn?.('bazaar: reconcile failed: %s', String(error))
    })
  })
}
