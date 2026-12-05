/**
 * bazaar_helper 的动作层：模型工具「一次调用 = 一个 action」的唯一实现。
 *
 * 这里只回答「这个 action 读到/写到什么」，不回答「怎么装配」——服务实例由
 * src/index.ts 传进来（依赖注入，不在模块里 new），因此每个分支都能在单测里
 * 用假依赖跑通，不必起宿主、不必读真实 profile。
 *
 * 两类分支必须分得开：
 * - provider 域分支（expert/skills/skill-market/connector/account）走 views/dispatcher，
 *   由当前活跃集决定打到哪一家库；
 * - 内置库分支（status/market/categories 与 account 的登录子流程）仍需要 WorkBuddy 的
 *   账号服务与门户探测：那是「本插件自带一家库」的事实，不是注册层的契约缺口。
 *
 * 改动这里时记得同步入口里 bazaar_helper 的输入 schema 与 USAGE 帮助文本：
 * 面板与模型看到的能力描述必须和实际分支一致，否则模型会照着不存在的 action 编参数。
 */
import { ACCOUNT_ACTIONS, CONNECTOR_ACTIONS } from '../provider/contract.js'
import type { FailEnvelope, OkEnvelope, PlainObject } from '../types/common.js'
import { redactAccount, redactAccountSummary } from './account-view.js'
import { listInstalledSkills } from './skill-install.js'

export interface ActionAgentLike {
  id: string
  session?: {
    header?: {
      cwd?: string
    }
    cwd?: string
    workspace?: string
  }
  [key: string]: unknown
}

export interface ActionArgs {
  provider?: string | null
  expertId?: string
  skillAction?: string
  skillId?: string
  force?: boolean
  query?: string
  categoryId?: string
  page?: number
  pageSize?: number
  mode?: string
  names?: string
  expertNames?: string
  connectorAction?: string
  connectorId?: string
  loginId?: string
  sessionId?: string
  region?: string
  token?: string
  accountAction?: string
  accountId?: string
  [key: string]: unknown
}

export type ActionRunResult =
  { ok: true; data: unknown } | { ok: false; text?: string; code?: string; data?: unknown }

/**
 * 把一次动作结果折成模型读到的文本。
 *
 * 宿主要求工具输出是「无损 JSON」：`JSON.stringify(undefined)` 返回的是 undefined
 * 而不是字符串，会把整条调用判成 `invalid output: value is not lossless JSON`。
 * 空结果在这里统一折成 null，新增分支不必各自记得这条约束。
 */
export function formatActionResult(result: ActionRunResult): string {
  if (result.ok === false) return result.text ?? 'ERROR: request failed'
  return JSON.stringify(result.data === undefined ? null : result.data, null, 2) ?? 'null'
}

export interface ActionActiveProvidersLike {
  resolveProvider: (
    sessionId: string,
    explicitProvider?: unknown,
  ) => Promise<{ ok: true; providerId: string } | FailEnvelope>
  describeProviders: (sessionId: string) => Promise<unknown>
}

export interface ActionSessionsLike {
  view: (sessionId: string) => object
  skillsCacheDir?: (providerId: string) => string | undefined
  listMarketSkills?: (sessionId: string) => Promise<unknown[]>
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
  selectExpert: (
    sessionId: string,
    expertId: string,
    options?: { providerId?: string },
  ) => Promise<unknown>
  clear: (sessionId: string) => Promise<unknown>
  listSkills: (sessionId: string) => Promise<unknown>
  setSkills: (
    sessionId: string,
    patch: {
      providerId?: string
      globalMode?: 'all' | 'selected'
      globalNames?: string[]
      expertNames?: string[]
    },
  ) => Promise<unknown>
}

export interface ActionConnectorStatusLike {
  status: () => Promise<{
    accountCount?: number
    usableAccountCount?: number
    [key: string]: unknown
  }>
}

export interface ActionAccountSummaryLike {
  count?: number
  ownCount?: number
  usableCount?: number
  [key: string]: unknown
}

export interface ActionAccountListViewLike {
  summary?: ActionAccountSummaryLike
  own?: unknown[]
  all?: unknown[]
  pending: unknown[]
}

export interface ActionAccountsLike {
  list: () => Promise<ActionAccountListViewLike>
  start: (region?: string) => Promise<{
    error?: unknown
    loginId?: string
    verificationUri?: string
    expiresIn?: number
    region?: string
  }>
  poll: (
    loginId: string,
    options?: { region?: 'cn' | 'global' },
  ) => Promise<{
    error?: unknown
    done?: boolean
    account?: unknown
  }>
  cancel: (loginId: string) => boolean
  refresh: (accountId?: string) => Promise<unknown>
  remove: (accountId?: string) => Promise<object>
}

export interface ActionMarketExpertItem {
  id?: unknown
  plugin?: unknown
}

export interface ActionMarketListResult {
  items: ActionMarketExpertItem[]
  total: number
  source?: unknown
  stale?: unknown
  fetchedAt?: unknown
  warning?: unknown
}

export interface ActionMarketLike {
  listExperts: (params: { query: string; limit: number }) => Promise<ActionMarketListResult>
  marketSize: () => Promise<number>
  categories: () => Promise<unknown>
}

export interface ActionPortalLike {
  available: () => Promise<boolean>
}

export interface ActionLocalExpertItem {
  id?: string | null
  plugin?: string | null
  agentName?: string | null
  displayName?: string | null
  profession?: string | null
  description?: string | null
  [key: string]: unknown
}

export interface ActionBundlesLike {
  listLocal: () => Promise<ActionLocalExpertItem[]>
}

export interface ActionConnectorStateItem {
  configId: string
  source: string
  bound?: boolean
  enabled?: boolean
  connected?: boolean
  connecting?: boolean
  toolCount: number
  tools: string[]
  authMode?: string
  credentialReady?: boolean
  reason?: { code?: string; message?: string } | null
}

export interface ActionConnectorsLike {
  connectorViews: () => Promise<{ items: unknown[]; total: number }>
  catalog: () => Promise<{ total: number; categories: string[] }>
  states: (sessionId?: string) => Promise<Record<string, ActionConnectorStateItem | undefined>>
  shared: () => Promise<{
    available: boolean
    connections: { size: number }
    byConnector: { keys: () => Iterable<string> }
  }>
  disabledOf: (sessionId?: string) => Iterable<string>
  pendingOperations: () => string[]
  stateOf: (id: string, sessionId?: string) => Promise<unknown>
}

export interface ActionSettingsLike {
  marketMode?: string
  [key: string]: unknown
}

export interface ActionViewsLike {
  installSkill: (params: PlainObject) => Promise<OkEnvelope | FailEnvelope>
  listSkills: (params: PlainObject) => Promise<OkEnvelope | FailEnvelope>
  listExperts: (params: PlainObject) => Promise<OkEnvelope | FailEnvelope>
  /**
   * 跨库连接器目录检索。可选：老装配只暴露动作面时仍能跑（此时 `connector list
   * query=` 只搜本机插件连接器，结果里会明确标注 provider 域不可用）。
   */
  listConnectors?: (params: PlainObject) => Promise<OkEnvelope | FailEnvelope>
  connectorAction: (params: PlainObject) => Promise<OkEnvelope | FailEnvelope>
}

export interface ActionRunnerDependencies {
  activeProviders: ActionActiveProvidersLike
  sessions: ActionSessionsLike
  connector: ActionConnectorStatusLike
  accounts: ActionAccountsLike
  market: ActionMarketLike
  portal: ActionPortalLike
  bundles: ActionBundlesLike
  connectors: ActionConnectorsLike
  settings: ActionSettingsLike
  mnemonState: () => Promise<unknown>
  getViews: () => ActionViewsLike
  describeAuth: () => Promise<unknown> | unknown
}

export interface ActionRunner {
  run: (agent: ActionAgentLike, action: string, args?: ActionArgs) => Promise<ActionRunResult>
}

export const USAGE: string = [
  'bazaar_helper actions:',
  '  status',
  '  providers',
  '  experts [provider=<id>] [query] [categoryId] [page] [pageSize]',
  '  expert <expertId> provider=<id>',
  '  off',
  '  skills',
  '  skills install <skillId> provider=<id> [--force]',
  '  set-skills provider=<id> <mode=all|selected> [names=a,b] [expertNames=c,d]',
  '  skill-market [provider=<id>] [query] [page] [pageSize]',
  '  connector [connectorAction=' + CONNECTOR_ACTIONS.join('|') + '] [connectorId] [query]',
  '  account [accountAction=' +
    ACCOUNT_ACTIONS.join('|') +
    '] [accountId] [region=cn|global] [loginId=...]',
  '  market [query]',
  '  categories',
].join('\n')

function parseList(value: unknown): string[] | undefined {
  if (typeof value !== 'string' || value.trim() === '') return undefined
  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
}

function recordOf(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && Array.isArray(value) === false
    ? (value as Record<string, unknown>)
    : {}
}

/** 插件连接器只在有 query 时才过滤；字段形状由各家 provider 决定，按常见展示字段拼文本。 */
function filterPluginConnectors(items: readonly unknown[], query: string): unknown[] {
  const needle = query.toLowerCase()
  return items.filter((item) => {
    const record = recordOf(item)
    const text = [
      record.id,
      record.name,
      record.displayName,
      record.title,
      record.description,
      record.summary,
      record.category,
    ]
      .filter((value): value is string => typeof value === 'string')
      .join(' ')
      .toLowerCase()
    return text.includes(needle)
  })
}

/**
 * 目录检索结果只回模型真正要用的字段。
 *
 * 豆包目录单条带 `description`/`authFields`/`lastReason` 等长文本，336 条全量塞回
 * 工具结果会把上下文吃掉；这里保留「我是谁、能不能挂、现在什么状态」。
 */
function compactConnectorItem(item: unknown): PlainObject {
  const record = recordOf(item)
  const compact: PlainObject = {
    id: record.id ?? record.connectorId,
    providerId: record.providerId,
    name: record.name ?? record.displayName ?? record.title,
    category: record.category,
    state: record.state ?? record.stateKey,
    stateKey: record.stateKey,
    mountable: record.mountable,
    enabled: record.enabled,
    connected: record.connected,
    toolCount: record.toolCount,
  }
  for (const key of Object.keys(compact)) {
    if (compact[key] === undefined) delete compact[key]
  }
  return compact
}

/**
 * 造一个动作执行器。依赖全部显式传入（接口就是测试面）：
 * 谁要执行动作就拿一个 runner，不必知道插件入口里那些装配顺序。
 */
export function createActionRunner(dependencies: ActionRunnerDependencies): ActionRunner {
  const {
    activeProviders,
    sessions,
    connector,
    accounts,
    market,
    portal,
    bundles,
    connectors,
    settings,
  } = dependencies
  const mnemonState = dependencies.mnemonState
  const viewsOf = (): ActionViewsLike => dependencies.getViews()
  const describeAuth = (): Promise<unknown> | unknown => dependencies.describeAuth()

  const run = async (
    agent: ActionAgentLike,
    action: string,
    args: ActionArgs = {},
  ): Promise<ActionRunResult> => {
    // 显式 provider 参数在进任何 action 前先校验：非法 id 绝不能被当成「没传」而继续跑，
    // 那会让拼错的库名静默落到默认路径上。域动作按 provider 派发随组 3/4 接进来。
    if (args.provider !== undefined && args.provider !== null && args.provider !== '') {
      const resolved = await activeProviders.resolveProvider(agent.id, args.provider)
      if (resolved.ok === false) return { ok: false, text: resolved.code + ': ' + resolved.message }
    }
    switch (action) {
      case 'providers':
        return { ok: true, data: await activeProviders.describeProviders(agent.id) }
      case 'status': {
        const view = sessions.view(agent.id)
        const [connectorAccountStatus, accountView, connectorStates] = await Promise.all([
          connector.status(),
          accounts.list().catch(() => undefined),
          typeof connectors.states === 'function'
            ? connectors.states(agent.id).catch(() => undefined)
            : Promise.resolve(undefined),
        ])
        const disabledConnectors =
          typeof connectors.disabledOf === 'function'
            ? Array.from(connectors.disabledOf(agent.id))
            : []
        const connectorEntries =
          connectorStates === undefined
            ? []
            : Object.entries(connectorStates).flatMap(([configId, state]) => {
                if (state === undefined) return []
                return [
                  {
                    configId,
                    source: state.source,
                    bound: state.bound === true,
                    connected: state.connected === true,
                    enabled: state.enabled === true,
                    toolCount: state.toolCount,
                    authMode: state.authMode,
                    sessionDisabled: disabledConnectors.includes(configId),
                    reason:
                      state.reason === null || state.reason === undefined
                        ? null
                        : { code: state.reason.code, message: state.reason.message },
                  },
                ]
              })
        const connectedConnectors = connectorEntries.filter((entry) => entry.connected)
        const authStatus = await describeAuth()
        return {
          ok: true,
          data: {
            ...view,
            // 这里才是「连接器」：宿主 MCP 的实际挂载/工具状态。`connector.status()`
            // 是 WorkBuddy 账号鉴权快照（accountCount/usableAccountCount），旧版误挂
            // 在 connector 名下，导致状态 JSON 看起来「有账号没有连接器」。
            connector: {
              available: connectorStates !== undefined,
              configuredCount: connectorEntries.filter((entry) => entry.bound).length,
              totalCount: connectorEntries.length,
              connectedCount: connectedConnectors.length,
              disabled: disabledConnectors,
              entries: connectorEntries,
            },
            accountConnector: connectorAccountStatus,
            // 1.0.0 没有兼容层：账号只在本 provider 的分目录库里。
            // 严禁把 dir / uid / uin / nickname / 明文票据暴露给模型工具。
            accounts:
              accountView === undefined
                ? null
                : {
                    count: accountView.summary?.count,
                    ownCount: accountView.summary?.ownCount,
                    usableCount: accountView.summary?.usableCount,
                    pending: accountView.pending.length,
                  },
            auth: authStatus,
            market: {
              mode: settings.marketMode,
              portal: await portal.available(),
            },
            // 面板的「记忆系统技能市场」页签靠这个决定是否出现；模型也能据此知道
            // 本机有没有那套技能管理页可指路。
            mnemon: await mnemonState(),
          },
        }
      }
      case 'expert': {
        if (typeof args.expertId !== 'string' || args.expertId.trim() === '') {
          return { ok: false, text: 'expertId is required for action=expert' }
        }
        // 选择必须带库：同一 id 在不同库里可能是两个专家，猜错库就写错分区。
        // requireProviderId 在活跃集为空或有多个库时抛 BAZAAR_PROVIDER_REQUIRED。
        return {
          ok: true,
          data: await sessions.selectExpert(agent.id, args.expertId.trim(), {
            providerId: typeof args.provider === 'string' ? args.provider : undefined,
          }),
        }
      }
      case 'off':
        return { ok: true, data: await sessions.clear(agent.id) }
      case 'skills': {
        // skillAction=install 直接把市场技能装进当前工作区；默认只列会话里的技能。
        if (args.skillAction === 'install') {
          const skillId = typeof args.skillId === 'string' ? args.skillId.trim() : ''
          if (skillId === '') {
            return {
              ok: false,
              text: 'skillId is required for action=skills, skillAction=install',
            }
          }
          const workspace = agent?.session?.header?.cwd ?? process.cwd()
          // 走分组返回层而不是直接调 skill-install：归属（providerId）由库决定，
          // 冲突检测与「谁装的」元数据都靠它，绕过它装出来的技能没有归属。
          const target = await activeProviders.resolveProvider(agent.id, args.provider)
          if (target.ok === false) return { ok: false, text: target.code + ': ' + target.message }
          const skillsRootDir =
            typeof sessions.skillsCacheDir === 'function'
              ? sessions.skillsCacheDir(target.providerId)
              : undefined
          const result = await viewsOf().installSkill({
            providerId: target.providerId,
            skillId,
            workspace,
            ...(skillsRootDir !== undefined ? { skillsRootDir } : {}),
            // force=true 只在操作者明确知道残留锁是自己的死进程留下时使用；
            // 它跳过 stale 等待直接破锁，代价是可能打断另一个真在跑的安装。
            force: args.force === true,
          })
          if (result.ok === false) {
            return { ok: false, text: result.code + ': ' + result.message }
          }
          const installedDetail = recordOf(result.installed)
          const installedSlug =
            typeof result.slug === 'string' && result.slug !== ''
              ? result.slug
              : typeof installedDetail?.slug === 'string'
                ? installedDetail.slug
                : ''
          const installedPath =
            typeof result.installedPath === 'string' && result.installedPath !== ''
              ? result.installedPath
              : typeof installedDetail?.path === 'string'
                ? installedDetail.path
                : ''
          if (
            installedSlug !== '' &&
            installedPath !== '' &&
            typeof sessions.enableMarketSkill === 'function'
          ) {
            await sessions.enableMarketSkill(agent.id, target.providerId, {
              slug: installedSlug,
              skillId,
              name:
                typeof installedDetail?.name === 'string' ? installedDetail.name : installedSlug,
              displayName:
                typeof installedDetail?.displayName === 'string'
                  ? installedDetail.displayName
                  : installedSlug,
              description:
                typeof installedDetail?.description === 'string' ? installedDetail.description : '',
              path: installedPath,
            })
          }
          // 信封的 ok 是传输层字段，不进结果体：data 里再出现一个 ok 会让面板
          // 无法区分「域调用成功」与「安装本身成功」。
          const installed: PlainObject = { ...result }
          delete installed.ok
          return {
            ok: true,
            data: {
              action: 'skills',
              subaction: 'install',
              workspace,
              providerId: target.providerId,
              sessionScoped: typeof sessions.enableMarketSkill === 'function',
              ...installed,
            },
          }
        }
        if (args.skillAction === 'installed') {
          const workspace = agent?.session?.header?.cwd ?? process.cwd()
          const items =
            typeof sessions.listMarketSkills === 'function'
              ? await sessions.listMarketSkills(agent.id)
              : await listInstalledSkills(workspace)
          return {
            ok: true,
            data: {
              action: 'skills',
              subaction: 'installed',
              workspace,
              items,
            },
          }
        }
        return { ok: true, data: await sessions.listSkills(agent.id) }
      }
      case 'skill-market': {
        // 技能市场按库分组，两个来源（skillMarket / memoryMarket）并列标注；
        // 分页参数非法时由 pageOptions 拦下并指明字段，不静默兜底。
        return {
          ok: true,
          data: await viewsOf().listSkills({
            sessionId: agent.id,
            providers: args.provider === undefined ? undefined : [args.provider],
            query: typeof args.query === 'string' ? args.query.trim() : '',
            page: args.page,
            pageSize: args.pageSize,
          }),
        }
      }
      case 'experts': {
        // 分组并列的专家列表：每组带 providerId / displayName / status，
        // 未激活的库不出现，也不会为它发出网请求。
        return {
          ok: true,
          data: await viewsOf().listExperts({
            sessionId: agent.id,
            providers: args.provider === undefined ? undefined : [args.provider],
            query: typeof args.query === 'string' ? args.query.trim() : '',
            categoryId: typeof args.categoryId === 'string' ? args.categoryId.trim() : undefined,
            page: args.page,
            pageSize: args.pageSize,
          }),
        }
      }
      case 'set-skills': {
        const mode = args.mode === 'selected' ? 'selected' : args.mode === 'all' ? 'all' : undefined
        const globalNames = parseList(args.names)
        const expertNames = parseList(args.expertNames)
        return {
          ok: true,
          data: await sessions.setSkills(agent.id, {
            providerId: typeof args.provider === 'string' ? args.provider : undefined,
            globalMode: mode,
            globalNames,
            expertNames,
          }),
        }
      }
      case 'connector': {
        const sub = String(
          args.connectorAction ?? (typeof args.connectorId === 'string' ? 'status' : 'list'),
        ).trim()
        const connectorId = typeof args.connectorId === 'string' ? args.connectorId.trim() : ''
        if (sub === 'list' || sub === 'catalog' || sub === 'status') {
          const query = typeof args.query === 'string' ? args.query.trim() : ''
          const [view, catalog, states, accountSummary, shared] = await Promise.all([
            connectors.connectorViews(),
            connectors.catalog(),
            connectors.states(agent.id),
            connector.status().catch(() => undefined),
            connectors.shared().catch(() => undefined),
          ])
          const connected = Object.values(states).filter(
            (state): state is ActionConnectorStateItem => state?.connected === true,
          )
          // 插件连接器（本机 dsh-mcp-connector 目录）与 provider 目录是两套东西：
          // 前者是「装进宿主的东西」，后者是「各库市场里能挂的东西」。模型找百度网盘
          // 时只看前者会得到「没有这个连接器」的错误结论（这正是本轮排查的起点）。
          // 带 query 时同时检索两边，并把命中的目录条目压成可读字段。
          const plugins = query === '' ? view.items : filterPluginConnectors(view.items, query)
          let providerConnectors: PlainObject | null = null
          if (query !== '') {
            const listConnectors = viewsOf().listConnectors
            if (typeof listConnectors !== 'function') {
              providerConnectors = {
                ok: false,
                code: 'BAZAAR_PROVIDER_THROWN',
                message: 'provider 域未提供 listConnectors，无法检索各库连接器目录',
              }
            } else {
              const sessionId = agent.id
              const params: PlainObject = {
                sessionId,
                query,
                page: args.page,
                pageSize: args.pageSize ?? 12,
              }
              if (args.provider !== undefined) params.providers = [args.provider]
              let outcome: OkEnvelope | FailEnvelope
              try {
                outcome = await listConnectors(params)
              } catch (error) {
                outcome = {
                  ok: false,
                  code: 'BAZAAR_PROVIDER_THROWN',
                  message: error instanceof Error ? error.message : String(error),
                }
              }
              if (outcome.ok === false) {
                providerConnectors = {
                  ok: false,
                  code: outcome.code,
                  message: outcome.message,
                }
              } else {
                const items = Array.isArray(outcome.items) ? outcome.items : []
                providerConnectors = {
                  ok: true,
                  query,
                  total: outcome.total ?? items.length,
                  matchedTotal: outcome.matchedTotal ?? items.length,
                  hasMore: outcome.hasMore === true,
                  items: items.map(compactConnectorItem),
                }
              }
            }
          }
          return {
            ok: true,
            data: {
              action: 'connector',
              subaction: sub,
              query,
              catalogTotal: catalog.total,
              categories: catalog.categories,
              pluginTotal: plugins.length,
              plugins,
              // 有 query 才发生目录检索：空 query 维持原来的轻量汇总，不替用户预取全库。
              providerConnectors,
              accounts:
                accountSummary === undefined
                  ? null
                  : {
                      accountCount: accountSummary.accountCount,
                      usableAccountCount: accountSummary.usableAccountCount,
                    },
              // 连接器管理页（dsh-mcp-connector）那边的连接；不向工具调用方泄露本机用户路径。
              connectorUi:
                shared === undefined
                  ? null
                  : {
                      available: shared.available,
                      connectionCount: shared.connections.size,
                      connectors: [...shared.byConnector.keys()],
                    },
              connectedCount: connected.length,
              connected: connected.map((state) => ({
                id: state.configId,
                source: state.source,
                toolCount: state.toolCount,
                tools: state.tools,
              })),
              disabled: [...connectors.disabledOf(agent.id)],
              pending: connectors.pendingOperations(),
            },
          }
        }
        if (connectorId === '') {
          return { ok: false, text: `connectorId is required for connectorAction=${sub}` }
        }
        const sessionId = agent.id
        // 动作集来自契约（`src/provider/contract.ts` 的 `CONNECTOR_ACTIONS`），本文件不再
        // 自带一份子集。此前这里是一张手写清单，比 provider 侧少了 `refresh`，于是
        // 「令牌快过期」这条唯一低成本出路在工具面根本调不到——provider 明明实现了，
        // 工具只回一句 `unknown connectorAction: refresh`，用户以为这家库不支持刷新。
        //
        // 下面这张是**废弃动作表**，不是支持集：命中它要给出比「未知动作」更有用的说明。
        // 它们要么与 OAuth 流程耦合（repairConnect / reauthorize / unbind），要么绕过
        // 凭据通道直接写明文（updateHeaders / updateEnv），在 P2 落地前一律明确拒绝，
        // 而不是半实现。
        const SUPPORTED: readonly string[] = CONNECTOR_ACTIONS.filter(
          (connectorAct) => connectorAct !== 'list',
        )
        const LEGACY_WRITE: readonly string[] = [
          'repair',
          'repairConnect',
          'reauthorize',
          'unbind',
          'updateHeaders',
          'updateEnv',
          'setPatchedDisabled',
        ]
        if (LEGACY_WRITE.includes(sub)) {
          return {
            ok: false,
            code: 'BAZAAR_CONNECTOR_ACTION_UNSUPPORTED',
            text: `connectorAction=${sub} is not supported yet; supported: ${SUPPORTED.join(', ')}`,
          }
        }
        if (SUPPORTED.includes(sub) === false) {
          return { ok: false, text: `unknown connectorAction: ${sub}` }
        }
        // 支持形如 `doubao:360760321538` 的带库前缀标识：多库同时活跃时自动解析目标库并剥离前缀。
        let targetProvider: unknown = args.provider
        let targetConnectorId = connectorId
        if (targetProvider === undefined || targetProvider === null || targetProvider === '') {
          const colonAt = connectorId.indexOf(':')
          if (colonAt > 0 && colonAt < connectorId.length - 1) {
            const prefix = connectorId.slice(0, colonAt).trim()
            const bareId = connectorId.slice(colonAt + 1).trim()
            if (/^[a-z0-9][a-z0-9_-]*$/i.test(prefix) && bareId !== '') {
              targetProvider = prefix
              targetConnectorId = bareId
            }
          }
        }
        // state 保留旧只读视图（面板依赖其字段形状）；其余动作经 provider 域派发，
        // 让授权状态按库隔离、copy-config 不写宿主配置的规则只有一处实现。
        if (sub === 'state') {
          const state = await connectors.stateOf(targetConnectorId, sessionId)
          if (state !== undefined) return { ok: true, data: state }
          // 核心控制器只认它自己维护的目录/插件连接；豆包等 provider 的连接不在它的
          // configMap 里，直接返回 undefined 会被宿主判成「value is not lossless JSON」，
          // 整条调用作废。查不到时交给 provider 域的 state，两边都没有才回 not-found。
          const resolved = await activeProviders.resolveProvider(agent.id, targetProvider)
          if (resolved.ok === false) {
            return {
              ok: false,
              code: resolved.code,
              text: `${resolved.code}: ${resolved.message} (connector "${connectorId}")`,
            }
          }
          const result = await viewsOf().connectorAction({
            providerId: resolved.providerId,
            action: 'state',
            id: targetConnectorId,
            sessionId,
          })
          if (result.ok === false) {
            return { ok: false, code: result.code, text: result.code + ': ' + result.message }
          }
          return { ok: true, data: result }
        }
        const resolved = await activeProviders.resolveProvider(agent.id, targetProvider)
        if (resolved.ok === false) {
          return { ok: false, text: resolved.code + ': ' + resolved.message }
        }
        const result = await viewsOf().connectorAction({
          providerId: resolved.providerId,
          action: sub,
          id: targetConnectorId,
          sessionId: args.loginId ?? args.sessionId ?? sessionId,
          region: args.region,
          // connect 需要令牌时由调用方显式给；空值时 provider 返回结构化的
          // `needsToken` 让面板弹表单，而不是抛出「缺少参数」。
          token: typeof args.token === 'string' ? args.token : undefined,
        })
        if (result.ok === false) {
          return { ok: false, text: result.code + ': ' + result.message }
        }
        return { ok: true, data: result }
      }
      case 'account': {
        const sub = String(args.accountAction ?? 'list').trim()
        switch (sub) {
          case 'list': {
            const view = await accounts.list()
            const summary = redactAccountSummary(view.summary ?? {})
            return {
              ok: true,
              data: {
                action: 'account',
                subaction: sub,
                ...summary,
                own: (view.own ?? []).map((item) => redactAccount(item)),
                all: (view.all ?? []).map((item) => redactAccount(item)),
                pending: view.pending,
              },
            }
          }
          case 'login': {
            const started = await accounts.start(args.region)
            if (started.error !== undefined) {
              return {
                ok: false,
                text: `could not start the WorkBuddy sign-in: ${String(started.error)}`,
              }
            }
            return {
              ok: true,
              data: {
                action: 'account',
                subaction: sub,
                loginId: started.loginId,
                verificationUri: started.verificationUri,
                expiresIn: started.expiresIn,
                region: started.region,
                next: 'open verificationUri in a browser, then poll with accountAction=poll and this loginId',
              },
            }
          }
          case 'poll': {
            const loginId = String(args.loginId ?? '').trim()
            if (loginId === '') {
              return { ok: false, text: 'loginId is required for accountAction=poll' }
            }
            const outcome = await accounts.poll(loginId, {
              ...(args.region === 'global' || args.region === 'cn' ? { region: args.region } : {}),
            })
            const data = {
              action: 'account',
              subaction: sub,
              loginId,
              done: outcome.done,
              ...(outcome.error === undefined ? {} : { error: outcome.error }),
              ...(outcome.account === undefined ? {} : { account: redactAccount(outcome.account) }),
            }
            return outcome.error === undefined ? { ok: true, data } : { ok: false, data }
          }
          case 'cancel': {
            const cancelled = accounts.cancel(String(args.loginId ?? '').trim())
            const data = { action: 'account', subaction: sub, cancelled }
            return cancelled ? { ok: true, data } : { ok: false, data }
          }
          case 'refresh': {
            const rawId = args.accountId === undefined ? undefined : String(args.accountId).trim()
            return {
              ok: true,
              data: {
                action: 'account',
                subaction: sub,
                account: redactAccount(await accounts.refresh(rawId)),
              },
            }
          }
          case 'remove': {
            const rawId = args.accountId === undefined ? undefined : String(args.accountId).trim()
            return {
              ok: true,
              data: { action: 'account', subaction: sub, ...(await accounts.remove(rawId)) },
            }
          }
          default:
            return { ok: false, text: `unknown accountAction: ${sub}\n${USAGE}` }
        }
      }
      case 'market': {
        const query = String(args.query ?? '')
          .trim()
          .toLowerCase()
        const [remote, local, portalAvailable] = await Promise.all([
          market.listExperts({ query: args.query ?? '', limit: 10 }),
          bundles.listLocal(),
          portal.available(),
        ])
        const localPlugins = new Set<unknown>(local.map((item) => item.plugin))
        const remoteItems = remote.items.map((item) => ({
          ...item,
          installed: localPlugins.has(item.plugin),
        }))
        const localOnly = local
          .filter(
            (item) =>
              !remoteItems.some(
                (remoteItem) => remoteItem.plugin === item.plugin || remoteItem.id === item.id,
              ),
          )
          .filter(
            (item) =>
              query === '' ||
              [
                item.id,
                item.plugin,
                item.agentName,
                item.displayName,
                item.profession,
                item.description,
              ]
                .filter(Boolean)
                .join(' ')
                .toLowerCase()
                .includes(query),
          )
          .slice(0, 10)
        const items = [
          ...localOnly.map((item) => ({ ...item, source: 'local' })),
          ...remoteItems,
        ].slice(0, 20)
        const marketTotal = portalAvailable ? await market.marketSize() : remote.total
        return {
          ok: true,
          data: {
            source: remote.source,
            marketTotal,
            matchedTotal: remote.total,
            publicTotal: marketTotal,
            localTotal: local.length,
            matched: items.length,
            portalAvailable,
            stale: remote.stale,
            fetchedAt: remote.fetchedAt,
            warning: remote.warning,
            items,
          },
        }
      }
      case 'categories': {
        return {
          ok: true,
          data: {
            source: (await portal.available()) ? 'portal' : 'cos',
            items: await market.categories(),
          },
        }
      }
      default:
        return { ok: false, text: USAGE }
    }
  }

  return { run }
}
