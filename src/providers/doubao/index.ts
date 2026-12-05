/**
 * 豆包 provider（`doubao`）的装配与注册。
 *
 * 这个文件只做三件事：把各域实现拼起来、声明能力面、把出网白名单固定下来。域逻辑一律在
 * 各自的文件里（`experts.ts` / `skills.ts` / `connectors.ts`），这里不复制也不改写它们的行为，
 * 否则「界面上看到的」与「单测验证过的」会变成两套逻辑。
 *
 * 三个刻意的选择：
 *
 * 1. **只声明真实现的域。** 声明了却缺方法，注册期直接 `PROVIDER_IMPL_MISSING`；实现了却没
 *    声明，派发层会以 `BAZAAR_CAPABILITY_UNDECLARED` 拒绝——两边都不做「差不多能用」的妥协。
 *    豆包没有记忆市场、账号体系也不归本插件管，所以 `memoryMarket` / `account` 一律不声明。
 *
 * 2. **失败一律返信封，绝不 throw。** 抛出去的异常会被边界层折成 `BAZAAR_PROVIDER_THROWN`，
 *    丢掉真正的错误码；而 `MARKET_AUTH_REQUIRED` 这类码是要被视图层折成「error 分区 + 提示」
 *    的，折成 PROVIDER_THROWN 就只剩一句「provider 抛错了」。
 *
 * 3. **`allowHosts` 在注册时固定，不接受调用方临时放宽。** 出网白名单下沉到 provider 级
 *    （`assertAllowedUrl` 只做 host 精确匹配，没有通配），所以豆包要用的 131 个 host 必须
 *    以常量形式带进来：`mergeAllowHosts(config.allowHosts)` 把宿主给的集合与豆包集合求并，
 *    注册层从 provider 的 `allowHosts` 派生冻结的 urlConfig，之后任何调用方都改不动它。
 */

import type {
  ProviderCapabilities,
  ProviderContractInput,
  ProviderDeclarationProjection,
} from '../../provider/contract.js'
import { ok } from '../../provider/errors.js'
import type { ProviderRegistry } from '../../provider/registry.js'
import type { FailEnvelope, LoggerLike, OkEnvelope, PlainObject } from '../../types/common.js'
import type { OAuthSessionStore } from '../../core/oauth-session.js'
import { createDoubaoSession, hasAilyCredentials } from './auth.js'
import type {
  ClearSessionResult,
  DescribeSessionResult,
  DoubaoSession,
  EnsureSessionResult,
} from './auth.js'
import { createDoubaoConnectors } from './connectors.js'
import type {
  ConnectorActionParams,
  ConnectorActionResult,
  DoubaoConnectorProvisioner,
  DoubaoCredentialsChannel,
  GetConnectorParams,
  GetConnectorResult,
  ListConnectorsParams,
  ListConnectorsResult,
  SessionConnectCallback,
  SessionEnabledForFn,
} from './connectors.js'
import { createDoubaoExperts } from './experts.js'
import type {
  GetExpertParams,
  GetExpertResult,
  ListExpertsParams,
  ListExpertsResult,
} from './experts.js'
import { mergeAllowHosts } from './hosts.js'
import { createDoubaoHttp } from './http.js'
import type { DoubaoFetchLike, DoubaoHttpClient } from './http.js'
import { performDoubaoLogin } from './login.js'
import type { DoubaoLoginOptions, DoubaoLoginResult } from './login.js'
import { doubaoPaths } from './paths.js'
import type { DoubaoPaths } from './paths.js'
import { createDoubaoSkills } from './skills.js'
import type {
  InstallDoubaoSkillParams,
  InstallDoubaoSkillResult,
  ListSkillsParams,
  ListSkillsResult,
} from './skills.js'

export const PROVIDER_ID = 'doubao'
export const DISPLAY_NAME = '豆包'

/** 宿主没给 allowHosts 时的兜底：只放豆包自己的核心域，连接器端点靠 mergeAllowHosts 并入。 */
const DEFAULT_TIMEOUT_MS = 20000
const DEFAULT_RETRIES = 1
const DEFAULT_TTL_MS = 6 * 60 * 60 * 1000

export interface DoubaoProviderConfig {
  allowHosts?: readonly string[]
  allowInsecureLoopback?: boolean
  bazaarDir?: string
  userDataDir?: string
  profileName?: string
  timeoutMs?: number
  retries?: number
  ttlMs?: number
  fetchImpl?: DoubaoFetchLike
  logger?: LoggerLike
}

export interface DoubaoProviderDeps {
  config?: DoubaoProviderConfig
  paths?: DoubaoPaths
  session?: DoubaoSession
  http?: DoubaoHttpClient
  loginImpl?: (options?: DoubaoLoginOptions) => Promise<DoubaoLoginResult>
  connectorProvisioner?: DoubaoConnectorProvisioner | null
  credentials?: DoubaoCredentialsChannel | null
  oauthSessions?: OAuthSessionStore | null
  redirectUriFor?: (() => string | null) | null
  sessionEnabledFor?: SessionEnabledForFn
  onSessionConnect?: SessionConnectCallback
}

export type DoubaoLoginActionResult =
  | OkEnvelope<{
      message: string
      cookieCount: number
      hasAily: boolean
      savedAt: string
      partial: boolean
      seedSource: string
    }>
  | FailEnvelope

export type DoubaoProviderActions = {
  login: (options?: DoubaoLoginOptions | PlainObject) => Promise<DoubaoLoginActionResult>
  describeSession: () => Promise<DescribeSessionResult>
  ensureSession: () => Promise<EnsureSessionResult>
  clearSession: () => Promise<ClearSessionResult>
  invalidate: () => void
  paths: () => DoubaoPaths
}

export type DoubaoProviderImpl = {
  expertMarket: {
    listExperts: (params?: ListExpertsParams | PlainObject) => Promise<ListExpertsResult>
    getExpert: (params?: GetExpertParams | PlainObject) => Promise<GetExpertResult>
  }
  skillMarket: {
    listSkills: (params?: ListSkillsParams | PlainObject) => Promise<ListSkillsResult>
    installSkill: (
      params?: InstallDoubaoSkillParams | PlainObject,
    ) => Promise<InstallDoubaoSkillResult>
  }
  connectorMarket: {
    listConnectors: (params?: ListConnectorsParams | PlainObject) => Promise<ListConnectorsResult>
    getConnector: (params?: GetConnectorParams | PlainObject) => Promise<GetConnectorResult>
    connectorAction: (
      params?: ConnectorActionParams | PlainObject,
    ) => Promise<ConnectorActionResult>
  }
}

export type DoubaoProvider = {
  apiVersion: 1
  id: typeof PROVIDER_ID
  displayName: typeof DISPLAY_NAME
  capabilities: ProviderCapabilities
  allowHosts: string[]
  allowInsecureLoopback: boolean
  impl: DoubaoProviderImpl
  actions: DoubaoProviderActions
}

export type RegisterDoubaoProviderResult =
  | OkEnvelope<{ provider: ProviderDeclarationProjection }>
  | OkEnvelope<{ skipped: true; reason: string }>
  | FailEnvelope

/**
 * 组装一个豆包 provider。
 */
export function createDoubaoProvider(deps: DoubaoProviderDeps = {}): DoubaoProvider {
  const config = deps.config ?? {}
  const logger = config.logger ?? {}
  const loginImpl = typeof deps.loginImpl === 'function' ? deps.loginImpl : performDoubaoLogin

  const paths =
    deps.paths ??
    doubaoPaths({
      bazaarDir: config.bazaarDir,
      userDataDir: config.userDataDir,
      profileName: config.profileName,
    })

  // 出网白名单：宿主给的集合 ∪ 豆包常量集合。顺序固定，便于出错时比对。
  const allowHosts = mergeAllowHosts(config.allowHosts)
  const allowInsecureLoopback = config.allowInsecureLoopback === true

  const session =
    deps.session ??
    createDoubaoSession({
      paths,
      logger,
    })

  const http =
    deps.http ??
    createDoubaoHttp({
      allowHosts,
      allowInsecureLoopback,
      // 每次请求都重新取一遍登录态：cookie 会在会话中途被刷新，缓存住会拿到过期的头。
      cookieProvider: function () {
        return session.ensureSession()
      },
      timeoutMs:
        typeof config.timeoutMs === 'number' && Number.isFinite(config.timeoutMs)
          ? config.timeoutMs
          : DEFAULT_TIMEOUT_MS,
      retries:
        typeof config.retries === 'number' && Number.isFinite(config.retries)
          ? config.retries
          : DEFAULT_RETRIES,
      fetchImpl: config.fetchImpl,
      logger,
    })

  const ttlMs =
    typeof config.ttlMs === 'number' && Number.isFinite(config.ttlMs)
      ? config.ttlMs
      : DEFAULT_TTL_MS

  const experts = createDoubaoExperts({ http, cacheDir: paths.cache, logger, ttlMs })

  // skills.ts 读的是 `paths.cacheDir`，而 doubaoPaths 产出的键叫 `cache`（沿注册层的
  // providerLayout 命名）。这里显式映射一次，别指望两个模块用同一个字段名。
  const skills = createDoubaoSkills({
    http,
    paths: {
      cacheDir: paths.cache,
      localSkillsDir: paths.localSkillsDir,
      root: paths.root,
    },
    logger,
    ttlMs,
  })

  // 连接器的 connect/disconnect/enable/disable 要真的改写宿主 MCP，必须拿到挂载通道
  // 与本机凭据通道；没注入时这四个动作会明确报「挂载通道不可用」，而不是假装成功。
  // 标准 MCP OAuth 的 fetch 需要标准签名；复用 provider 注入的 DoubaoFetchLike，
  // 把 Request/字符串归一成 URL，测试与生产走同一条出网通道。
  const oauthFetch =
    config.fetchImpl === undefined
      ? undefined
      : (input: string | URL | Request, init?: RequestInit): Promise<Response> =>
          config.fetchImpl!(new URL(input instanceof Request ? input.url : String(input)), init)
  const connectors = createDoubaoConnectors({
    http,
    paths,
    logger,
    ttlMs,
    provisioner: deps.connectorProvisioner,
    credentials: deps.credentials,
    oauthSessions: deps.oauthSessions,
    redirectUriFor: deps.redirectUriFor,
    fetchImpl: oauthFetch,
    sessionEnabledFor: deps.sessionEnabledFor,
    onSessionConnect: deps.onSessionConnect,
  })

  async function listExperts(
    params: ListExpertsParams | PlainObject = {},
  ): Promise<ListExpertsResult> {
    return experts.listExperts(params)
  }

  async function getExpert(params: GetExpertParams | PlainObject = {}): Promise<GetExpertResult> {
    return experts.getExpert(params)
  }

  async function listSkills(
    params: ListSkillsParams | PlainObject = {},
  ): Promise<ListSkillsResult> {
    return skills.listSkills(params)
  }

  async function installSkill(
    params: InstallDoubaoSkillParams | PlainObject = {},
  ): Promise<InstallDoubaoSkillResult> {
    // providerId 由本 provider 自己钉死：技能落盘目录跨库共用，装的时候必须记清归属。
    return skills.installSkill({ ...params, providerId: PROVIDER_ID })
  }

  async function listConnectors(
    params: ListConnectorsParams | PlainObject = {},
  ): Promise<ListConnectorsResult> {
    return connectors.listConnectors(params)
  }

  async function getConnector(
    params: GetConnectorParams | PlainObject = {},
  ): Promise<GetConnectorResult> {
    return connectors.getConnector(params)
  }

  async function connectorAction(
    params: ConnectorActionParams | PlainObject = {},
  ): Promise<ConnectorActionResult> {
    return connectors.connectorAction({ ...params, providerId: PROVIDER_ID })
  }

  const provider: DoubaoProvider = {
    apiVersion: 1,
    id: PROVIDER_ID,
    displayName: DISPLAY_NAME,
    capabilities: {
      expertMarket: true,
      skillMarket: true,
      memoryMarket: false,
      connectorMarket: true,
      account: false,
    },
    allowHosts,
    allowInsecureLoopback,
    impl: {
      expertMarket: { listExperts, getExpert },
      skillMarket: { listSkills, installSkill },
      connectorMarket: { listConnectors, getConnector, connectorAction },
    },
    // 以下不进入契约承诺的方法面（`methodSurface()` 只暴露必需方法），供宿主面板与
    // 「登录」「刷新缓存」这类非市场动作直接调用，不经派发层。
    actions: {
      /**
       * 拉起浏览器把登录态拿回来并**立刻存进本库自己的 vault**。
       *
       * 只跑 `performDoubaoLogin` 是不够的：那个函数只负责「拿到 cookie」，不负责落盘。
       * 少了 saveSession 这一步，用户会在界面上看到登录成功、专家列表却依然是
       * `BAZAAR_MARKET_AUTH_REQUIRED`——因为下一次请求读的还是那份空的 vault。
       */
      login: async function (
        options: DoubaoLoginOptions | PlainObject = {},
      ): Promise<DoubaoLoginActionResult> {
        // 先看现有登录态：只要已经含伙伴市场凭据，就不必再起浏览器。
        // 这也让「登录成功过一次」之后重复点击不会再弹窗。
        const seed = await session.loginSeed()
        if (hasAilyCredentials(seed.cookies)) {
          const saved = await session.saveSession({
            cookies: seed.cookies,
            accountHint: 'login-seed',
          })
          if (saved.ok === false) return saved
          experts.invalidate()
          skills.invalidate()
          connectors.invalidate()
          return ok({
            message: '当前登录态已包含伙伴市场凭据，无需重新登录。',
            cookieCount: saved.cookieCount,
            hasAily: saved.hasAily,
            savedAt: saved.savedAt,
            partial: false,
            seedSource: seed.source,
          })
        }

        // 种子 cookie 会先注入临时浏览器，让 SSO 静默补发 LARK_SUITE_ACCESS_TOKEN；
        // 只有静默续期失败时才需要用户真的扫码。
        const outcome = await loginImpl({
          ...(options as DoubaoLoginOptions),
          seedCookies: seed.cookies,
          logger,
        })
        if (outcome.ok === false) return outcome
        const saved = await session.saveSession({
          cookies: outcome.cookies,
          accountHint: outcome.accountHint,
        })
        if (saved.ok === false) return saved

        // 登录态变了，三份市场缓存都必须作废；否则界面还会拿旧空列表。
        experts.invalidate()
        skills.invalidate()
        connectors.invalidate()

        const partial = outcome.partial === true || saved.hasAily !== true
        return ok({
          message:
            partial && typeof outcome.message === 'string' && outcome.message !== ''
              ? outcome.message
              : '登录成功：已保存 ' +
                String(saved.cookieCount) +
                ' 条 cookie，其中伙伴市场凭据' +
                (saved.hasAily === true ? '已拿到' : '尚未拿到，专家列表可能仍为空') +
                '。',
          cookieCount: saved.cookieCount,
          hasAily: saved.hasAily,
          savedAt: saved.savedAt,
          partial,
          seedSource: seed.source,
        })
      },
      describeSession: function () {
        return session.describeSession()
      },
      ensureSession: function () {
        return session.ensureSession()
      },
      clearSession: function () {
        return session.clearSession()
      },
      invalidate: function () {
        experts.invalidate()
        skills.invalidate()
        connectors.invalidate()
      },
      paths: function () {
        return { ...paths }
      },
    },
  }

  return provider satisfies ProviderContractInput
}

/**
 * 把豆包 provider 注册进注册表。
 *
 * registry 不可用时返回 `{ok:true, skipped:true}` 而不是抛错：宿主早期启动阶段拿不到注册表
 * 属于可恢复状态，抛出去会让整个插件的 `apply()` 中断，后面所有域都不再注册。
 */
export async function registerDoubaoProvider(
  registry?: Pick<ProviderRegistry, 'register'> | null,
  deps: DoubaoProviderDeps = {},
): Promise<RegisterDoubaoProviderResult> {
  if (registry === undefined || registry === null || typeof registry.register !== 'function') {
    return ok({ skipped: true as const, reason: 'registry unavailable' })
  }
  return registry.register(createDoubaoProvider(deps))
}
