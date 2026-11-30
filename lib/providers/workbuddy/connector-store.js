/**
 * provider 级连接器授权库（组 4.1–4.3）。
 *
 * 为什么单独一层：会话门控（tools.restrict）必须留在 connectors.js 的工具集合层，
 * 不能下放进单个连接器 handler；但「某家库里这个连接器是否已授权、授权流程走到哪一步」
 * 是 provider 自己的状态，必须落在该 provider 的目录里。两者职责不同，文件也不同。
 *
 * 落点固定为 providerLayout(dataDir, providerId).connectorsFile，
 * 即 <dataDir>/providers/<providerId>/connectors.json；调用方无法指定别的路径。
 *
 * 1.1.0 起本库多了一件事：`connect` / `disconnect` 两条动作把连接落进宿主 MCP。
 * 但落点不在本库——本库只持「这条连接器的授权状态与令牌名」，
 * 真正的挂载与 patch 写入交给 `lib/connector-provision.js`，令牌交给
 * `lib/connector-credentials.js`。三个模块各自只碰自己那层，是因为三层失败
 * 的后果完全不同（授权状态丢了可以重连；patch 写坏会拖垮整个 profile 的启动；
 * 令牌落错地方是泄漏）。
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { providerLayout, assertProviderId } from '../../provider/paths.js'
import { CODES, fail, ok } from '../../provider/errors.js'
import { connectorCredentialRef, tokenProblem } from '../../connector-credentials.js'
import { buildEntry, entryIdFor, serverNameFor } from '../../connector-provision.js'
import { sealJson, unsealJson } from '../../secret-seal.js'
import { renameWithRetry } from '../../util.js'
import {
  OAuthError,
  buildAuthorizeUrl,
  discoverAuthorizationServer,
  discoverProtectedResource,
  exchangeCode,
  generateState,
  isTokenExpired,
  pkcePair,
  pollDeviceToken,
  refreshAccessToken,
  registerClient,
  requestDeviceCode,
} from '../../oauth-flow.js'

/**
 * 内置公开设备码客户端表（仅含公开 `client_id`，绝不含 `client_secret`）。
 * GitHub 授权服务器元数据未提供 DCR（`registration_endpoint: null`），但显式支持
 * RFC 8628 设备码流（`urn:ietf:params:oauth:grant-type:device_code`），因此无需回调 URI。
 * 宿主配置 `githubClientId` / `oauthClients` 可覆盖此处条目。
 */
export const DEFAULT_DEVICE_FLOW_CLIENTS = Object.freeze({
  'https://github.com/login/oauth': Object.freeze({
    clientId: 'Ov23liuua8dnqjsOi8jb',
    scope: 'repo read:org read:user user:email gist notifications',
  }),
})

/**
 * 动作集。`connect` / `disconnect` / `enable` / `disable` 是 1.1.0 放开的四个写动作，
 * 它们不再是 `BAZAAR_CONNECTOR_ACTION_UNSUPPORTED`——那四个码属于 1.0.x 的收敛策略
 * （见 `docs/connector-market.md` §2）。
 */
const SUPPORTED_ACTIONS = [
  'list',
  'state',
  'authorize',
  'poll',
  'cancel',
  'copy-config',
  'remove',
  'connect',
  'disconnect',
  'enable',
  'disable',
  // 刷新令牌：只改凭据记录，不碰 patch 与 loader。`credentials/reference-updated`
  // 会让 `dsh-mcp-client` 自己重连（见 `docs/connector-market.md` §7）。
  'refresh',
]

/**
 * 不需要任何凭据就能直连的鉴权模式。
 *
 * `server-side` 刻意**不在**这里：它到底靠什么鉴权没验证过
 * （`docs/connector-market.md` §8.4），按「未知」处理比按「免鉴权」放行安全——
 * 后者会把一条本该要令牌的连接挂上去，然后每次调用都 401。
 */
const PASSLESS_AUTH = new Set(['none', ''])

/** 授权会话有效期：超时后 poll 明确判过期，不无限挂起。 */
const SESSION_TTL_MS = 5 * 60 * 1000

/**
 * 落盘版本。
 *
 * 1 → 2 只加字段不删：v2 的每条记录多了 `serverName / url / transport / authMode /
 * credentialRef / lastReason`。读到 v1 文件时按 v2 形状归一（缺的字段留空），
 * 下一次写入才升级——迁移不需要单独一步，也不会因为读到旧文件而丢授权。
 */
const STORE_VERSION = 2

function emptyStore() {
  return { version: STORE_VERSION, configs: {}, sessions: {} }
}

/** 六态 + unsupported（`docs/connector-market.md` §10.1）：界面与门控都只认这一个字段。 */
export const CONNECTOR_STATES = Object.freeze([
  'connectable',
  'needs-config',
  'authorizing',
  'connected',
  'session-disabled',
  'external',
  'unsupported',
])

export function createConnectorStore(options = {}) {
  const dataDir = options.dataDir
  if (typeof dataDir !== 'string' || dataDir === '') {
    throw new Error('createConnectorStore 需要 dataDir')
  }
  // connectorViews / readCatalog / resolveTarget 由 workbuddy provider 注入，保持本库对宿主无依赖。
  const connectorViews =
    typeof options.connectorViews === 'function' ? options.connectorViews : null
  const readCatalog = typeof options.readCatalog === 'function' ? options.readCatalog : null
  // 「目录条目 → 真实端点（serverName / url / timeout）」的解析器。列表阶段不调用，
  // 只有详情与 copy-config 这类必须给出端点的动作才调用：解包一次是两个 Range 请求，
  // 一页 20 条都解就是 40 个请求，列表会被拖成秒级。
  const resolveTarget = typeof options.resolveTarget === 'function' ? options.resolveTarget : null
  // 挂载器与令牌通道。缺席时 connect 明确失败而不是「假装连上」——
  // 一个只写了 connectors.json 的「已连接」比报错难查得多。
  const provisioner = options.provisioner ?? null
  const credentials = options.credentials ?? null
  // 会话级停用的判据由上层（connectors.js 的唯一门控）注入，本库不自己算。
  const sessionEnabledFor =
    typeof options.sessionEnabledFor === 'function' ? options.sessionEnabledFor : null
  /**
   * OAuth 授权会话表与回调地址解析器（P2）。
   *
   * 两个都缺席时 `authorize` 退回 1.0.x 的假三段式：直接把调用方给的
   * `authorizeUrl` 存起来。留这条旧路不是为了向后兼容，而是为了
   * 「宿主没有 webServer / 拿不到 origin」时仍然能让用户手工打开一个地址——
   * 那种环境下真流程连回调都收不到，退化成「给个链接」是唯一可用的形态。
   */
  const oauthSessions = options.oauthSessions ?? null
  const redirectUriFor =
    typeof options.redirectUriFor === 'function' ? options.redirectUriFor : null
  const serverSideAuth =
    options.serverSideAuth !== null && typeof options.serverSideAuth === 'object'
      ? options.serverSideAuth
      : null
  const customOAuthClients =
    options.oauthClients !== null && typeof options.oauthClients === 'object'
      ? options.oauthClients
      : {}
  const customGithubClientId =
    typeof options.githubClientId === 'string' && options.githubClientId.trim() !== ''
      ? options.githubClientId.trim()
      : null
  const sealOptionsFor = (providerId) => ({
    keyDir: providerLayout(dataDir, providerId).vault,
    ...(options.useDpapi === undefined ? {} : { useDpapi: options.useDpapi }),
    ...(typeof options.protect === 'function' ? { protect: options.protect } : {}),
    ...(typeof options.unprotect === 'function' ? { unprotect: options.unprotect } : {}),
  })
  const secretFileFor = (providerId, connectorId) => {
    const slug = createHash('sha256').update(String(connectorId)).digest('hex').slice(0, 24)
    return path.join(providerLayout(dataDir, providerId).vault, 'connectors', `${slug}.json`)
  }
  async function saveConnectorSecret(providerId, connectorId, secret) {
    const hasRefresh = typeof secret?.refreshToken === 'string' && secret.refreshToken !== ''
    const hasClientSecret = typeof secret?.clientSecret === 'string' && secret.clientSecret !== ''
    if (!hasRefresh && !hasClientSecret) return false
    const file = secretFileFor(providerId, connectorId)
    const sealed = await sealJson(
      {
        ...(hasRefresh ? { refreshToken: secret.refreshToken } : {}),
        ...(hasClientSecret ? { clientSecret: secret.clientSecret } : {}),
      },
      sealOptionsFor(providerId),
    )
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
    const tmp = `${file}.tmp-${process.pid}`
    await fs.writeFile(
      tmp,
      JSON.stringify({ version: 1, connectorId, updatedAt: Date.now(), sealed }, null, 2),
      { encoding: 'utf8', mode: 0o600 },
    )
    await renameWithRetry(tmp, file)
    return true
  }
  async function readConnectorSecret(providerId, connectorId) {
    try {
      const parsed = JSON.parse(await fs.readFile(secretFileFor(providerId, connectorId), 'utf8'))
      if (!parsed?.sealed) return null
      return await unsealJson(parsed.sealed, sealOptionsFor(providerId))
    } catch {
      return null
    }
  }
  async function removeConnectorSecret(providerId, connectorId) {
    await fs.rm(secretFileFor(providerId, connectorId), { force: true }).catch(() => undefined)
  }
  function resolveDeviceClientConfig(issuer) {
    const key = String(issuer ?? '').replace(/\/+$/, '')
    const fallback = DEFAULT_DEVICE_FLOW_CLIENTS[key] ?? null
    const override = customOAuthClients[key] ?? customOAuthClients[issuer] ?? null
    if (key === 'https://github.com/login/oauth' && customGithubClientId !== null) {
      return {
        clientId: customGithubClientId,
        scope:
          typeof override?.scope === 'string'
            ? override.scope
            : (fallback?.scope ?? 'repo read:org read:user user:email gist notifications'),
      }
    }
    if (typeof override === 'string' && override.trim() !== '') {
      return { clientId: override.trim(), scope: fallback?.scope ?? '' }
    }
    if (
      override !== null &&
      typeof override === 'object' &&
      typeof override.clientId === 'string'
    ) {
      return {
        clientId: override.clientId.trim(),
        scope: typeof override.scope === 'string' ? override.scope : (fallback?.scope ?? ''),
      }
    }
    return fallback
  }
  const logger = options.logger
  const stores = new Map()
  // 正在执行 code 换令牌与挂载的 OAuth 会话 id：防止 1.5s 轮询并发重入把一次性授权码花两遍。
  const exchanging = new Set()

  function entryFor(providerId) {
    let entry = stores.get(providerId)
    if (entry === undefined) {
      entry = { cache: undefined, queue: Promise.resolve() }
      stores.set(providerId, entry)
    }
    return entry
  }

  function fileFor(providerId) {
    return providerLayout(dataDir, providerId).connectorsFile
  }

  async function load(providerId) {
    const entry = entryFor(providerId)
    if (entry.cache !== undefined) return entry.cache
    try {
      const parsed = JSON.parse(await fs.readFile(fileFor(providerId), 'utf8'))
      const configs = parsed?.configs && typeof parsed.configs === 'object' ? parsed.configs : {}
      const sessions =
        parsed?.sessions && typeof parsed.sessions === 'object' ? parsed.sessions : {}
      // 读到 v1 就按 v2 形状用；不在这里立刻回写，避免一次纯读操作也落盘。
      entry.cache = { version: STORE_VERSION, configs, sessions }
    } catch {
      entry.cache = emptyStore()
    }
    return entry.cache
  }

  function save(providerId) {
    const entry = entryFor(providerId)
    const snapshot = JSON.stringify(entry.cache ?? emptyStore(), null, 2)
    const file = fileFor(providerId)
    entry.queue = entry.queue
      .then(async () => {
        await fs.mkdir(path.dirname(file), { recursive: true })
        const tmp = `${file}.${process.pid}.tmp`
        await fs.writeFile(tmp, snapshot, 'utf8')
        await renameWithRetry(tmp, file)
      })
      .catch((error) => {
        logger?.warn?.(
          'bazaar: could not persist connector store for %s: %s',
          providerId,
          String(error),
        )
      })
    return entry.queue
  }

  function recordOf(store, id) {
    return store.configs[id] ?? null
  }

  function isLiveAuthorizing(store, record) {
    if (record?.authorizing !== true) return false
    const pendingId = record.pendingSession
    if (typeof pendingId !== 'string' || pendingId === '') return false
    if (oauthSessions !== null) {
      const live = oauthSessions.get(pendingId)
      if (live !== undefined) return live.status === 'pending' || live.status === 'code-received'
    }
    const persisted = store?.sessions?.[pendingId]
    if (persisted && persisted.state === 'pending') {
      return Date.now() - persisted.createdAt < SESSION_TTL_MS
    }
    return false
  }

  /**
   * 把「目录条目 + 本库记录」折成一条视图。
   *
   * `stateKey` 是状态唯一判定点（`docs/connector-market.md` §10.1），界面与门控
   * 都只读它，不再各自拿 `connected/enabled/bound` 拼条件——那样的结果一定是
   * 「三处算出三种态」。
   */
  function defaultView(item, record, context = {}) {
    const storeConnected = record?.bound === true && record?.authorized !== false
    const liveConnected = item.connected === true || item.state?.connected === true
    const connected = storeConnected || liveConnected
    const activeAuth = isLiveAuthorizing(context.store, record) || item.state?.connecting === true
    const connecting = activeAuth
    const tools = Array.isArray(item.tools)
      ? item.tools.length
      : Number(item.tools ?? item.toolCount ?? 0) || 0
    const summary = item.summary ?? item.description ?? ''
    const enabled = record?.enabled !== false && context.sessionEnabled !== false
    const sessionDisabled = context.sessionEnabled === false
    const external = item.external ?? null
    const mcpUnsupported = item.mcpAvailable === false

    // 状态顺序即优先级：外部管理 > 已连接 > 授权中 > 会话停用 > 非MCP套件 > 需填配置 > 可连接。
    // 顺序写死在一处，别在渲染层再排一次。
    let stateKey = 'connectable'
    let unsupportedReason = null
    if (external !== null) stateKey = 'external'
    else if (connected === true) stateKey = 'connected'
    else if (connecting === true) stateKey = 'authorizing'
    else if (sessionDisabled === true) stateKey = 'session-disabled'
    else if (mcpUnsupported === true) {
      stateKey = 'unsupported'
      unsupportedReason =
        item.kind === 'cli'
          ? 'CLI 命令行套件（无 MCP 端点），需通过命令行工具安装使用'
          : '该插件包不含 MCP 端点，暂不支持直接连接'
    } else if (
      record?.bound !== true &&
      (item.authMode === 'token' ||
        item.authMode === 'api-key' ||
        (Array.isArray(item.credentialFields) && item.credentialFields.length > 0))
    )
      stateKey = 'needs-config'

    return {
      id: item.id,
      name: item.name ?? item.id,
      displayName: item.displayName ?? item.name ?? item.id,
      transport: item.transport ?? item.auth?.mode ?? 'none',
      category: item.category,
      summary,
      description: summary,
      vendor: item.vendor,
      icon: item.icon ?? null,
      homepage: item.homepage ?? null,
      tags: Array.isArray(item.tags) ? item.tags.slice() : [],
      tools,
      source: item.source,
      kind: item.kind ?? null,
      mcpAvailable: item.mcpAvailable !== false,
      // 端点字段：列表阶段可能为 null（要解插件包才有），连接/详情时才有真值。
      serverName: item.serverName ?? record?.serverName ?? null,
      url: item.url ?? record?.url ?? null,
      authMode: item.authMode ?? record?.authMode ?? null,
      authType: item.authType ?? null,
      credentialRef: record?.credentialRef ?? null,
      examplesZh: Array.isArray(item.examplesZh) ? item.examplesZh.slice() : [],
      examplesEn: Array.isArray(item.examplesEn) ? item.examplesEn.slice() : [],
      catalogOnly: item.catalogOnly === true && storeConnected !== true,
      enabled,
      bound: record?.bound === true || liveConnected,
      authorized: record?.authorized === true || liveConnected,
      authorizing: activeAuth,
      connecting,
      connected,
      state: stateKey,
      stateKey,
      stateDetail: {
        connected,
        connecting,
        enabled,
        sessionDisabled,
        reason: unsupportedReason ?? record?.lastReason?.message ?? item.state?.reason ?? null,
        code: record?.lastReason?.code ?? null,
      },
      external,
      updatedAt: record?.updatedAt ?? 0,
      // 明确不含 headers/env/credentials/token：列表与详情都不回明文密钥。
    }
  }

  async function catalogItems() {
    if (connectorViews === null) return []
    const view = await connectorViews()
    return Array.isArray(view?.items) ? view.items : []
  }

  function findItem(items, id) {
    return items.find((item) => item.id === id || item.name === id)
  }

  /** 列表（4.1）：状态与关键词同时生效（AND），三入口共用这一处。 */
  async function listConnectorsFor(providerId, params = {}) {
    const admitted = assertProviderId(providerId)
    if (admitted.ok === false) return admitted
    const store = await load(providerId)
    const items = await catalogItems()
    const query = typeof params.query === 'string' ? params.query.trim().toLowerCase() : ''
    const status = typeof params.status === 'string' ? params.status.trim().toLowerCase() : ''
    // 会话级停用只由上层门控判定（`connectors.js` 的 `connectorNamesFor`）。
    // 这里问它一次，而不是自己再维护一份会话表——两份表一定会有一个先过期。
    const sessionEnabled = (id) => {
      if (sessionEnabledFor === null) return true
      try {
        return sessionEnabledFor(params.sessionId, id) !== false
      } catch {
        return true
      }
    }
    const views = items
      .map((item) =>
        defaultView(item, recordOf(store, item.id), {
          store,
          sessionEnabled: sessionEnabled(item.id),
        }),
      )
      .filter((item) => {
        if (query !== '') {
          const text = [
            item.id,
            item.name,
            item.displayName,
            item.vendor,
            item.summary,
            item.category,
            ...item.tags,
          ]
            .filter((value) => typeof value === 'string')
            .join(' ')
            .toLowerCase()
          if (text.includes(query) === false) return false
        }
        if (status !== '') {
          if (status === 'enabled') return item.enabled === true
          if (status === 'disabled') return item.enabled === false
          if (status === 'bound') return item.bound === true
          if (status === 'connected') return item.connected === true
          if (status === 'connecting') return item.connecting === true
          if (status === 'action-required')
            return item.connecting === false && item.connected === false
          if (status === 'disconnected') return item.bound !== true
        }
        return true
      })
      .sort((a, b) => {
        const rank = (entry) => {
          if (entry.connected === true) return 0
          if (entry.source === 'plugin') return 1
          if (entry.stateKey === 'unsupported') return 3
          return 2
        }
        return rank(a) - rank(b)
      })
    let categories = []
    if (readCatalog !== null) {
      const catalog = await readCatalog()
      categories = Array.isArray(catalog?.categories) ? catalog.categories : []
    }
    return ok({ items: views, total: views.length, categories: categories, query, status })
  }

  /** 详情（4.2）：双键定位，任何情况下都不返回明文密钥。 */
  async function getConnectorFor(providerId, id, params = {}) {
    const admitted = assertProviderId(providerId)
    if (admitted.ok === false) return admitted
    if (typeof id !== 'string' || id.trim() === '') {
      return fail(CODES.PARAM_INVALID, '连接器详情需要 id', { field: 'id' })
    }
    const key = id.trim()
    const store = await load(providerId)
    const item = findItem(await catalogItems(), key)
    if (item === undefined) {
      return fail(
        CODES.CONNECTOR_NOT_FOUND,
        'provider ' + providerId + ' 没有连接器 ' + JSON.stringify(key),
        {
          providerId,
          id: key,
        },
      )
    }
    const view = defaultView(item, recordOf(store, item.id), {
      store,
      sessionEnabled:
        sessionEnabledFor === null
          ? true
          : sessionEnabledFor(paramsSessionId(params), item.id) !== false,
    })
    // 详情页要能回答「点连接会连到哪」：端点、serverName、超时都来自插件包。
    // 解不出来不算错误——目录里有名字但包里没有 mcp.json 时，如实给 target:null，
    // 让界面说「拿不到端点」，而不是编一个 url 出来。
    const target = resolveTarget === null ? undefined : await resolveTarget(item)
    // 令牌只回「填过没有」，永不回值——详情面板、日志、错误文案都不该有它。
    const credentialRef = recordOf(store, item.id)?.credentialRef ?? null
    const credential =
      credentialRef === null || credentials === null
        ? null
        : await credentials.describe(credentialRef)
    // 令牌过期与「令牌不存在」是两种不同处境：前者点一下「刷新」就好，后者要重新
    // 走一遍授权。面板据此决定按钮是「刷新」还是「重新授权」，所以两者都得给出来。
    // 字段名刻意避开 token 字样：详情响应对外承诺「不含任何明文凭据字段」，
    // 契约用例是按子串扫的（`api-tests/script/connector-oauth-chain.http` 步骤 3）。
    const record = recordOf(store, item.id)
    const credentialExpired = isTokenExpired(record?.tokenExpiresAt ?? null)
    return ok({ item: { ...view, target: target ?? null, credential, credentialExpired } })
  }

  /** 从动作参数里取会话 id；面板可能用 `sessionId` 或 `loginId` 两种叫法传进来。 */
  function paramsSessionId(params) {
    if (typeof params?.sessionId === 'string' && params.sessionId.trim() !== '') {
      return params.sessionId.trim()
    }
    if (typeof params?.loginId === 'string' && params.loginId.trim() !== '') {
      return params.loginId.trim()
    }
    return undefined
  }

  function newSessionId() {
    return 'bz_' + randomBytes(12).toString('hex')
  }

  /**
   * 把一次授权所需的东西全部准备好：发现、注册、PKCE、授权 URL。
   *
   * 拆出来是因为 `authorize` 与 `poll` 都要用它算出的 `serverMetadata` 与
   * `clientId`——把它们塞在会话里比在 `poll` 时重新发现一遍可靠得多
   * （上游的 `.well-known` 在不同时刻可能给出不同的 registration_endpoint）。
   *
   * 失败一律抛 `OAuthError`，由调用方折成信封：这里不返回 `{ok:false}`
   * 是因为中间有 4 个可能失败的异步步骤，每步都折一次信封会让真正的原因
   * 被后一个「兜底」覆盖掉。
   *
   * @param {object} params
   * @param {string} params.providerId provider 标识。
   * @param {object} params.item 目录条目。
   * @param {string} params.itemId 归一后的连接器 id。
   * @param {string} params.streamUrl 连接器自己的 MCP 端点。
   * @param {string} params.scope 申请的 scope（空串表示不指定）。
   * @param {string|null} params.clientName 展示给用户的客户端名。
   * @returns {Promise<{state: string, authorizeUrl: string, verifier: string, clientId: string, redirectUri: string, resource: string, serverMetadata: object}>}
   */
  async function startServerSideFlow(params) {
    if (serverSideAuth === null) {
      throw new OAuthError(
        CODES.OAUTH_DISCOVERY,
        '该连接器未公开独立 OAuth 端点，且当前 Provider 未提供平台代管授权通道；如已有访问令牌，可改用手动填写令牌连接。',
        { fallbackToToken: true, reason: 'server-side-unavailable' },
      )
    }
    const oauthName = String(
      params.item?.pluginDir ?? params.item?.serverName ?? params.itemId ?? '',
    ).trim()
    let started
    try {
      started = await serverSideAuth.start(oauthName)
    } catch (error) {
      const code = error?.code
      if (
        code === CODES.PORTAL_AUTH_REQUIRED ||
        code === CODES.MARKET_AUTH_REQUIRED ||
        code === CODES.AUTH_MISSING
      ) {
        throw new OAuthError(
          code,
          '该连接器由 WorkBuddy 平台代管授权，请先在「设置 → 集市」或面板登录 WorkBuddy 账号；若您已有连接器访问令牌，也可直接手动填写连接。',
          { fallbackToToken: true, reason: 'server-side-auth-required' },
        )
      }
      throw new OAuthError(
        CODES.OAUTH_DISCOVERY,
        `平台代管授权启动失败（${String(error?.message ?? error)}）；如已有访问令牌，可改用手动填写令牌连接。`,
        { fallbackToToken: true, reason: 'server-side-start-failed' },
      )
    }
    const state = generateState()
    if (oauthSessions !== null) {
      oauthSessions.create({
        providerId: params.providerId,
        connectorId: params.itemId,
        state,
        flow: 'server-side',
        oauthName,
        authorizeUrl: started.authorizeUrl,
      })
    }
    return {
      flow: 'server-side',
      state,
      authorizeUrl: started.authorizeUrl,
      oauthName,
    }
  }

  async function prepareAuthorization(params) {
    const redirectUri = redirectUriFor()
    // ① 发现受保护资源 → 拿到 authorization_servers。
    //    若服务未公开标准 OAuth 发现端点（例如 ima-mcp）且具备 WorkBuddy 平台代管通道，转入 server-side 流程。
    let resource
    try {
      resource = await discoverProtectedResource(params.streamUrl)
    } catch (error) {
      if (error?.details?.reason === 'oauth-unsupported' && serverSideAuth !== null) {
        return startServerSideFlow(params)
      }
      throw error
    }
    // ② 用第一个授权服务器取元数据。多服务器时只用第一个：RFC 9728 允许列多个，
    //    但「让用户选一个授权服务器」是一件没人想做的事，而上游实际都只有一个。
    const issuer = resource.authorizationServers[0]
    const serverMetadata = await discoverAuthorizationServer(issuer, { issuers: [issuer] })

    // ③ 优先看动态客户端注册（RFC 7591）；不支持 DCR 时（如 GitHub）若声明了设备码流
    //    且本插件有可用公开 clientId，则自动走 RFC 8628 无回调设备码流。
    if (serverMetadata.registrationEndpoint === null) {
      const supportsDevice =
        typeof serverMetadata.deviceAuthorizationEndpoint === 'string' &&
        serverMetadata.deviceAuthorizationEndpoint !== '' &&
        (serverMetadata.grantTypesSupported.length === 0 ||
          serverMetadata.grantTypesSupported.includes(
            'urn:ietf:params:oauth:grant-type:device_code',
          ))
      const deviceClient = supportsDevice ? resolveDeviceClientConfig(serverMetadata.issuer) : null
      if (
        deviceClient !== null &&
        typeof deviceClient.clientId === 'string' &&
        deviceClient.clientId !== ''
      ) {
        const scope =
          typeof params.scope === 'string' && params.scope.trim() !== ''
            ? params.scope.trim()
            : typeof deviceClient.scope === 'string' && deviceClient.scope !== ''
              ? deviceClient.scope
              : resource.scopesSupported.join(' ')
        const device = await requestDeviceCode({
          metadata: serverMetadata,
          clientId: deviceClient.clientId,
          scope,
        })
        const state = generateState()
        const authorizeUrl = device.verificationUriComplete ?? device.verificationUri
        if (oauthSessions !== null) {
          oauthSessions.create({
            providerId: params.providerId,
            connectorId: params.itemId,
            state,
            flow: 'device-code',
            clientId: deviceClient.clientId,
            deviceCode: device.deviceCode,
            userCode: device.userCode,
            verificationUri: device.verificationUri,
            verificationUriComplete: device.verificationUriComplete,
            interval: device.interval,
            nextPollAt: Date.now() + device.interval * 1000,
            expiresAtMs: Date.now() + device.expiresIn * 1000,
            authorizeUrl,
            resource: resource.resource,
            scope,
            serverMetadata,
          })
        }
        return {
          flow: 'device-code',
          state,
          authorizeUrl,
          userCode: device.userCode,
          verificationUri: device.verificationUri,
          verificationUriComplete: device.verificationUriComplete,
          interval: device.interval,
          expiresIn: device.expiresIn,
          clientId: deviceClient.clientId,
          resource: resource.resource,
          serverMetadata,
        }
      }
      if (params.item?.authMode === 'server-side' && serverSideAuth !== null) {
        return startServerSideFlow(params)
      }
      throw Object.assign(
        new Error(
          '该授权服务器不支持动态客户端注册，无法自动完成授权；如已有访问令牌，可改用手动填写令牌连接。',
        ),
        {
          code: CODES.OAUTH_DISCOVERY,
          details: {
            issuer,
            metadataUrl: serverMetadata.metadataUrl,
            fallbackToToken: true,
            reason: 'dcr-unsupported',
          },
        },
      )
    }

    // ④ PKCE S256。上游明确不支持时**不降级**成 plain：公开客户端没有
    //    client_secret，降级等于把唯一的防护取掉。
    const methods = serverMetadata.codeChallengeMethodsSupported
    if (methods.length > 0 && methods.includes('S256') === false) {
      throw Object.assign(new Error('该授权服务器不支持 PKCE S256，无法安全地完成授权'), {
        code: CODES.OAUTH_PKCE,
        details: { issuer, methods },
      })
    }
    const pair = pkcePair()

    const client = await registerClient({
      registrationEndpoint: serverMetadata.registrationEndpoint,
      redirectUri,
      clientName: params.clientName ?? undefined,
    })

    const state = generateState()
    const scope = typeof params.scope === 'string' ? params.scope : ''
    const authorizeUrl = buildAuthorizeUrl({
      metadata: serverMetadata,
      clientId: client.clientId,
      redirectUri,
      state,
      challenge: pair.challenge,
      resource: resource.resource,
      scope,
    })

    if (oauthSessions !== null) {
      oauthSessions.create({
        providerId: params.providerId,
        connectorId: params.itemId,
        state,
        flow: 'auth-code',
        verifier: pair.verifier,
        clientId: client.clientId,
        clientSecret: client.clientSecret,
        redirectUri,
        authorizeUrl,
        resource: resource.resource,
        scope,
        serverMetadata,
      })
    }

    return {
      flow: 'auth-code',
      state,
      authorizeUrl,
      verifier: pair.verifier,
      clientId: client.clientId,
      redirectUri,
      resource: resource.resource,
      serverMetadata,
    }
  }

  /**
   * 把真流程拿到的令牌落到凭据服务并挂载。
   *
   * 与 `connectFor` 分开：`connectFor` 走的是「用户直接给一个令牌」那条路
   * （api-key / bearer），这里走的是「OAuth 换到令牌」那条路。两条路最后的
   * 落点相同（写凭据 → 建 spec → 挂载 → 记 bound），但前面那段的失败语义不同，
   * 混进一个函数会让「令牌写不进去」与「挂载失败」共用一套文案。
   *
   * @param {string} providerId provider 标识。
   * @param {string} connectorId 连接器标识。
   * @param {object} tokens `exchangeCode` 的产物。
   * @param {object} store 已加载的本库状态。
   * @returns {Promise<object>} 信封。
   */
  async function finishOAuthConnect(providerId, connectorId, tokens, store, oauthMeta = {}) {
    const item = findItem(await catalogItems(), connectorId)
    if (item === undefined) {
      return fail(CODES.CONNECTOR_NOT_FOUND, '没有连接器 ' + JSON.stringify(connectorId), {
        providerId,
        id: connectorId,
      })
    }
    if (provisioner === null) {
      return fail(
        CODES.CONNECTOR_HOT_APPLY,
        '挂载通道不可用（未注入 provisioner），令牌已拿到但没有写进宿主 MCP',
        { providerId, id: item.id },
      )
    }
    const target = resolveTarget === null ? undefined : await resolveTarget(item)
    if (target === undefined || target === null) {
      return fail(
        CODES.CONNECTOR_NOT_INSTALLED,
        '连接器 ' + JSON.stringify(item.id) + ' 在插件包里没有可用的 MCP 配置，无法连接',
        { providerId, id: item.id, pluginDir: item.pluginDir ?? null },
      )
    }

    const credentialRef = connectorCredentialRef(providerId, item.id)
    if (credentials === null) {
      return fail(CODES.CREDENTIALS_MISSING, '宿主没有提供 credentials 服务，无法保存连接器令牌', {
        providerId,
        id: item.id,
        credentialRef,
      })
    }
    const writtenToken = await credentials.write(credentialRef, tokens.accessToken)
    if (writtenToken.ok === false) return writtenToken

    // refreshToken 与 clientSecret 一律只进 DPAPI + AES-256-GCM 加密保险箱，
    // 绝不写进明文 `.credentials.yaml` 或 `connectors.json`；顺带清掉历史 `_REFRESH` 残留。
    await saveConnectorSecret(providerId, item.id, {
      refreshToken: tokens.refreshToken,
      clientSecret: oauthMeta.clientSecret,
    })
    await credentials.write(`${credentialRef}_REFRESH`, null).catch(() => {})

    const authMode = target.authMode ?? item.authMode ?? 'oauth2-pkce'
    const serverName = serverNameFor(providerId, item.id, target.serverName ?? item.serverName)
    const spec = buildEntry({ serverName, target, credentialRef, authMode })
    const entryId = entryIdFor(providerId, item.id)
    const written = await provisioner.connect({ id: entryId, spec })
    if (written.ok === false) return written

    const record = recordOf(store, item.id) ?? {}
    record.serverName = serverName
    record.url = target.url ?? null
    record.transport = spec.transport
    record.authMode = authMode
    record.credentialRef = credentialRef
    delete record.refreshCredentialRef
    if (typeof oauthMeta.flow === 'string' && oauthMeta.flow !== '') {
      record.authChannel = oauthMeta.flow
    }
    if (typeof oauthMeta.oauthName === 'string' && oauthMeta.oauthName !== '') {
      record.oauthName = oauthMeta.oauthName
    }
    if (typeof oauthMeta.clientId === 'string' && oauthMeta.clientId !== '') {
      record.clientId = oauthMeta.clientId
    }
    if (oauthMeta.serverMetadata && typeof oauthMeta.serverMetadata === 'object') {
      record.serverMetadata = oauthMeta.serverMetadata
    }
    record.enabled = true
    record.authorized = true
    record.authorizing = false
    record.bound = written.applied === true
    // 令牌的绝对过期时刻要留住：面板据此提示「授权即将过期」，
    // 而刷新逻辑（`refreshAccessToken`）需要知道现在还有没有效。
    record.tokenExpiresAt = tokens.expiresAt ?? null
    record.updatedAt = Date.now()
    delete record.pendingSession
    if (typeof oauthMeta.sessionId === 'string' && oauthMeta.sessionId !== '') {
      delete store.sessions[oauthMeta.sessionId]
    }
    if (written.applied === true) delete record.lastReason
    else {
      record.lastReason = {
        code: 'restart-required',
        message: '连接配置已写入 profile，重启 DSH 后生效',
      }
    }
    store.configs[item.id] = record
    await save(providerId)

    return ok({
      action: 'poll',
      done: written.applied === true,
      success: true,
      connectorId: item.id,
      entryId,
      serverName,
      applied: written.applied === true,
      persisted: written.persisted === true,
      credentialRef,
      authMode,
      state: written.applied === true ? 'connected' : 'connectable',
    })
  }

  /**
   * 动作分发（4.2/4.3）：动作集在入口收敛，写宿主配置类动作一律不支持。
   * authorize / poll / cancel / remove 是三段式与删除，全部即时持久化。
   */
  async function connectorActionFor(providerId, action, params = {}) {
    const admitted = assertProviderId(providerId)
    if (admitted.ok === false) return admitted
    if (SUPPORTED_ACTIONS.includes(action) === false) {
      return fail(
        CODES.CONNECTOR_ACTION_UNSUPPORTED,
        'provider ' + providerId + ' 不支持连接器动作 ' + JSON.stringify(action),
        { action, supported: SUPPORTED_ACTIONS.slice() },
      )
    }
    if (action === 'list') return listConnectorsFor(providerId, params)
    if (action === 'state') {
      const id = typeof params.id === 'string' ? params.id.trim() : ''
      if (id === '') return fail(CODES.PARAM_INVALID, 'state 需要 id', { field: 'id' })
      return getConnectorFor(providerId, id, params)
    }

    const store = await load(providerId)
    const id = typeof params.id === 'string' ? params.id.trim() : ''

    if (action === 'authorize') {
      if (id === '') return fail(CODES.PARAM_INVALID, 'authorize 需要 id', { field: 'id' })
      const item = findItem(await catalogItems(), id)
      if (item === undefined) {
        return fail(CODES.CONNECTOR_NOT_FOUND, '没有连接器 ' + JSON.stringify(id), {
          providerId,
          id,
        })
      }
      const existing = recordOf(store, item.id)
      // 单飞：同一连接器已有未过期 pending 会话就复用，不重复发起。
      if (existing?.authorizing === true && typeof existing.pendingSession === 'string') {
        // 真流程的会话在 oauthSessions 里；假三段式的在本库 sessions 里。两处都要看。
        if (oauthSessions !== null) {
          const live = oauthSessions.get(existing.pendingSession)
          if (live !== undefined && live.status === 'pending') {
            if (live.flow === 'device-code') {
              return ok({
                action,
                sessionId: existing.pendingSession,
                authorizeUrl: live.authorizeUrl,
                state: 'pending',
                mode: 'device-code',
                flow: 'device-code',
                userCode: live.userCode,
                verificationUri: live.verificationUri,
                verificationUriComplete: live.verificationUriComplete,
                interval: live.interval,
              })
            }
            return ok({
              action,
              sessionId: existing.pendingSession,
              authorizeUrl: live.authorizeUrl,
              state: 'pending',
              mode: 'oauth',
              flow: live.flow ?? 'auth-code',
            })
          }
        }
        const pending = store.sessions[existing.pendingSession]
        if (
          oauthSessions === null &&
          pending &&
          pending.state === 'pending' &&
          Date.now() - pending.createdAt < SESSION_TTL_MS
        ) {
          return ok({
            action,
            sessionId: existing.pendingSession,
            authorizeUrl: pending.authorizeUrl ?? '',
            state: 'pending',
            mode: 'manual',
          })
        }
      }

      // 真流程可用（有会话表 + 能算出回调地址）时走 RFC 9728/8414。
      // 解析不出端点就直接报错：连 MCP 端点都没有的连接器，授权了也没有对象可用。
      if (oauthSessions !== null && redirectUriFor !== null) {
        const target = resolveTarget === null ? undefined : await resolveTarget(item)
        if (target === undefined || target === null || typeof target.url !== 'string') {
          const isCli = item.kind === 'cli' || item.transport === 'cli'
          return fail(
            CODES.CONNECTOR_NOT_INSTALLED,
            isCli
              ? '连接器 ' +
                  JSON.stringify(item.name ?? item.id) +
                  ' 是 CLI 命令行套件（不含 MCP 端点），暂不支持在连接器面板直接发起 OAuth 授权。'
              : '连接器 ' +
                  JSON.stringify(item.name ?? item.id) +
                  ' 的插件包里没有 MCP 端点（mcp.json），无法发起授权',
            { providerId, id: item.id, pluginDir: item.pluginDir ?? null, kind: item.kind ?? null },
          )
        }
        let prepared
        try {
          prepared = await prepareAuthorization({
            providerId,
            item,
            itemId: item.id,
            streamUrl: target.url,
            scope: item.auth?.scope ?? '',
            clientName: item.auth?.clientName ?? null,
          })
        } catch (error) {
          // 发现 / 注册失败都折成信封：面板按 code 分支，不会去 catch。
          return fail(error?.code ?? CODES.OAUTH_DISCOVERY, String(error?.message ?? error), {
            providerId,
            id: item.id,
            ...(error?.details ?? {}),
          })
        }
        const sessionId = prepared.state
        store.sessions[sessionId] = {
          connectorId: item.id,
          state: 'pending',
          flow: prepared.flow ?? 'auth-code',
          createdAt: Date.now(),
        }
        store.configs[item.id] = {
          ...(existing ?? {}),
          authorizing: true,
          pendingSession: sessionId,
          enabled: existing?.enabled !== false,
          updatedAt: Date.now(),
        }
        await save(providerId)
        if (prepared.flow === 'device-code') {
          return ok({
            action,
            sessionId,
            authorizeUrl: prepared.authorizeUrl,
            state: 'pending',
            mode: 'device-code',
            flow: 'device-code',
            userCode: prepared.userCode,
            verificationUri: prepared.verificationUri,
            verificationUriComplete: prepared.verificationUriComplete,
            interval: prepared.interval,
            expiresIn: prepared.expiresIn,
          })
        }
        // `mode` 让面板知道这是真流程：它应该显示「正在等待浏览器授权」并开始轮询，
        // 而不是弹一个「请手动打开这个链接」的对话框。
        return ok({
          action,
          sessionId,
          authorizeUrl: prepared.authorizeUrl,
          state: 'pending',
          mode: 'oauth',
          flow: prepared.flow ?? 'auth-code',
          callbackReceived: false,
        })
      }

      const sessionId = newSessionId()
      const authorizeUrl = typeof params.authorizeUrl === 'string' ? params.authorizeUrl : ''
      store.sessions[sessionId] = {
        connectorId: item.id,
        state: 'pending',
        authorizeUrl,
        createdAt: Date.now(),
      }
      store.configs[item.id] = {
        ...(existing ?? {}),
        authorizing: true,
        pendingSession: sessionId,
        enabled: existing?.enabled !== false,
        updatedAt: Date.now(),
      }
      await save(providerId)
      return ok({ action, sessionId, authorizeUrl, state: 'pending', mode: 'manual' })
    }

    if (action === 'poll') {
      // 授权会话 id 与**对话会话 id** 在同一个请求里同时出现，字段必须分得开：
      // `authorizeSessionId` 是 authorize 返回的那张票据，`sessionId` 是面板的对话 id。
      // 前端两者都发；老调用方只发 `sessionId` 时按旧语义回落（授权会话就住在那里）。
      const sessionId =
        typeof params.authorizeSessionId === 'string' && params.authorizeSessionId.trim() !== ''
          ? params.authorizeSessionId.trim()
          : typeof params.sessionId === 'string'
            ? params.sessionId.trim()
            : ''
      if (sessionId === '')
        return fail(CODES.PARAM_INVALID, 'poll 需要 sessionId', { field: 'sessionId' })

      // 真流程：会话在 oauthSessions 里。它自己维护状态机与过期，
      // 所以这里先问它，再决定要不要落库。
      if (oauthSessions !== null && oauthSessions.get(sessionId) !== undefined) {
        return pollOAuthSession(providerId, sessionId, store)
      }

      const session = store.sessions[sessionId]
      if (session === undefined) {
        return fail(CODES.CONNECTOR_NOT_FOUND, '授权会话不存在或已结束', { providerId, sessionId })
      }
      if (Date.now() - session.createdAt >= SESSION_TTL_MS) {
        delete store.sessions[sessionId]
        const record = recordOf(store, session.connectorId)
        if (record) {
          record.authorizing = false
          delete record.pendingSession
          record.updatedAt = Date.now()
        }
        await save(providerId)
        return ok({ action, done: true, expired: true, state: 'expired' })
      }
      if (session.state === 'pending') return ok({ action, done: false, state: 'pending' })
      if (session.state === 'cancelled') {
        delete store.sessions[sessionId]
        await save(providerId)
        return ok({ action, done: true, cancelled: true, state: 'cancelled' })
      }
      if (session.state === 'granted') {
        const record = recordOf(store, session.connectorId) ?? {}
        record.authorized = true
        record.bound = true
        record.authorizing = false
        record.enabled = true
        record.updatedAt = Date.now()
        delete record.pendingSession
        store.configs[session.connectorId] = record
        delete store.sessions[sessionId]
        await save(providerId)
        return ok({ action, done: true, success: true, state: 'granted' })
      }
      return fail(CODES.PARAM_INVALID, '未知的授权会话状态', {
        field: 'state',
        state: session.state,
      })
    }

    if (action === 'cancel') {
      // 与 poll 同一条约定：`authorizeSessionId` 优先，`sessionId` 回落。
      const sessionId =
        typeof params.authorizeSessionId === 'string' && params.authorizeSessionId.trim() !== ''
          ? params.authorizeSessionId.trim()
          : typeof params.sessionId === 'string'
            ? params.sessionId.trim()
            : ''
      if (sessionId === '')
        return fail(CODES.PARAM_INVALID, 'cancel 需要 sessionId', { field: 'sessionId' })
      // 真流程的会话在 oauthSessions 里。两处都清，否则取消之后
      // 那个 state 还留在内存里，5 分钟内再来一次回调就会被它接住。
      if (oauthSessions !== null) oauthSessions.cancel(sessionId)
      const session = store.sessions[sessionId]
      if (session === undefined) return ok({ action, done: true, cancelled: true })
      session.state = 'cancelled'
      const record = recordOf(store, session.connectorId)
      if (record) {
        record.authorizing = false
        delete record.pendingSession
        record.updatedAt = Date.now()
      }
      await save(providerId)
      return ok({ action, done: true, cancelled: true, state: 'cancelled' })
    }

    if (action === 'refresh') {
      return refreshFor(providerId, id, store)
    }

    if (action === 'connect') {
      return connectFor(providerId, id, params, store)
    }

    if (action === 'disconnect') {
      return disconnectFor(providerId, id, store)
    }

    if (action === 'enable' || action === 'disable') {
      if (id === '') return fail(CODES.PARAM_INVALID, action + ' 需要 id', { field: 'id' })
      const item = findItem(await catalogItems(), id)
      if (item === undefined) {
        return fail(CODES.CONNECTOR_NOT_FOUND, '没有连接器 ' + JSON.stringify(id), {
          providerId,
          id,
        })
      }
      const record = recordOf(store, item.id) ?? {}
      const disabled = action === 'disable'
      record.enabled = disabled === false
      record.updatedAt = Date.now()
      store.configs[item.id] = record
      await save(providerId)
      // 只是把已挂载的条目切开/接通，不停连接、不动凭据：与「断开」是两件事，
      // 用户从列表上看到的是「本会话停用」而不是「没了」。
      const mounted =
        provisioner === null || record.serverName === undefined
          ? { ok: true, applied: false, reason: 'not-mounted' }
          : await provisioner.setDisabled(entryIdFor(providerId, item.id), disabled)
      if (mounted.ok === false) return mounted
      return ok({
        action,
        done: true,
        enabled: disabled === false,
        mounted: mounted.applied === true,
        state:
          disabled === true
            ? 'session-disabled'
            : record.bound === true
              ? 'connected'
              : 'connectable',
      })
    }

    if (action === 'copy-config') {
      if (id === '') return fail(CODES.PARAM_INVALID, 'copy-config 需要 id', { field: 'id' })
      const item = findItem(await catalogItems(), id)
      if (item === undefined) {
        return fail(CODES.CONNECTOR_NOT_FOUND, '没有连接器 ' + JSON.stringify(id), {
          providerId,
          id,
        })
      }
      const record = recordOf(store, item.id)
      // 端点优先取插件包里的真实配置；解不出来时回落到条目自身的字段。
      // 早前这里只给一个「名字 + 两坨空对象」的片段：粘到宿主 patch 里根本连不上，
      // 用户还以为复制成功了。宁可给出 target:null 并写清原因。
      const target = resolveTarget === null ? undefined : await resolveTarget(item)
      const serverName = target?.serverName ?? item.serverName ?? item.name ?? item.id
      // 只产文本：headers/env 来自调用方显式提供的覆盖值，绝不读宿主 patch，也绝不写回。
      const headers = params.headers && typeof params.headers === 'object' ? params.headers : {}
      const env = params.env && typeof params.env === 'object' ? params.env : {}
      const entry = {
        transport: target?.transport ?? item.transport ?? 'streamable-http',
        serverName,
        headers,
        env,
      }
      if (typeof target?.url === 'string' && target.url !== '') entry.url = target.url
      if (typeof target?.timeoutMs === 'number') entry.toolCallTimeoutMs = target.timeoutMs
      const text = JSON.stringify(
        {
          connector: item.id,
          providerId,
          serverName,
          entry,
          // 端点缺失时把原因写在文本里，而不是让用户粘一段连不上的配置。
          endpointAvailable: typeof target?.url === 'string' && target.url !== '',
          authorized: record?.authorized === true,
          note:
            target === undefined
              ? '这是可复制文本；该条目在插件包里没有 mcp.json，端点不可得，粘进宿主也连不上。'
              : '这是可复制文本；1.1.0 起点「连接」会直接写入宿主 MCP，无需手动复制。',
        },
        null,
        2,
      )
      return ok({ action, text, serverName, entry, written: false, reloaded: false })
    }

    // remove：只删本 provider 自己 store 里的授权记录。
    if (id === '') return fail(CODES.PARAM_INVALID, 'remove 需要 id', { field: 'id' })
    const removed = store.configs[id] !== undefined
    delete store.configs[id]
    for (const [sessionId, session] of Object.entries(store.sessions)) {
      if (session.connectorId === id) delete store.sessions[sessionId]
    }
    await removeConnectorSecret(providerId, id)
    await save(providerId)
    return ok({ action, removed, id })
  }

  /**
   * 轮询一次真 OAuth 会话，把它推进到下一步。
   *
   * 四个状态各自对应面板上的一句话：
   *   - `pending`：浏览器那边还没完成，继续等；
   *   - `code-received`：回调拿到了授权码，**在这一步换令牌并挂载**（幂等靠
   *     「换成功后会话转 granted」，重复 poll 不会再换一次）；
   *   - `granted`：已经落盘，报成功；
   *   - `failed` / 会话消失：如实报错，让用户重新发起。
   *
   * 换令牌失败**不**把会话标成永久 failed：网络抖动导致的失败重试一次就可能成功，
   * 而 failed 会让面板直接停掉轮询。所以这里只在会话已终态时才落库 failed，
   * 中途失败回 `{done:false, state:'exchanging', error}`，下次 poll 再试。
   *
   * @param {string} providerId provider 标识。
   * @param {string} sessionId state 值（真流程里它就是会话 id）。
   * @param {object} store 已加载的本库状态。
   * @returns {Promise<object>} 信封。
   */
  async function pollOAuthSession(providerId, sessionId, store) {
    const session = oauthSessions.get(sessionId)
    if (session === undefined) {
      // 会话表里已经没有了：多半是超时被 sweep 掉，或者宿主重启过。
      // 与「重启用 aborted」同义，让面板给「重新发起」而不是「未知错误」。
      return ok({
        action: 'poll',
        done: true,
        expired: true,
        state: 'aborted',
        message: '授权流程已中断（宿主重启过或已超时），请重新发起',
      })
    }

    if (session.status === 'pending' && session.flow === 'device-code') {
      const now = Date.now()
      if (now < (session.nextPollAt ?? 0)) {
        return ok({
          action: 'poll',
          done: false,
          state: 'pending',
          flow: 'device-code',
          userCode: session.userCode,
          verificationUri: session.verificationUri,
          verificationUriComplete: session.verificationUriComplete,
          interval: session.interval,
          connectorId: session.connectorId,
        })
      }
      if (exchanging.has(sessionId)) {
        return ok({
          action: 'poll',
          done: false,
          state: 'exchanging',
          flow: 'device-code',
          connectorId: session.connectorId,
        })
      }
      exchanging.add(sessionId)
      try {
        const outcome = await pollDeviceToken({
          metadata: session.serverMetadata,
          clientId: session.clientId,
          deviceCode: session.deviceCode,
        })
        if (outcome.status !== 'granted') {
          if (outcome.slowDown === true) {
            session.interval = Math.max((session.interval || 5) + 5, outcome.interval || 10)
          }
          session.nextPollAt = Date.now() + (session.interval || 5) * 1000
          return ok({
            action: 'poll',
            done: false,
            state: 'pending',
            flow: 'device-code',
            userCode: session.userCode,
            verificationUri: session.verificationUri,
            verificationUriComplete: session.verificationUriComplete,
            interval: session.interval,
            connectorId: session.connectorId,
          })
        }
        const finished = await finishOAuthConnect(
          providerId,
          session.connectorId,
          outcome.tokens,
          store,
          {
            flow: 'device-code',
            sessionId,
            clientId: session.clientId,
            serverMetadata: session.serverMetadata,
          },
        )
        if (finished.ok === false) {
          const message = String(finished.message ?? '连接器挂载或凭据保存失败')
          oauthSessions.fail(sessionId, message)
          delete store.sessions[sessionId]
          const record = recordOf(store, session.connectorId)
          if (record) {
            record.authorizing = false
            delete record.pendingSession
            record.lastReason = { code: finished.code ?? CODES.CONNECTOR_HOT_APPLY, message }
            record.updatedAt = Date.now()
            await save(providerId)
          }
          oauthSessions.cancel(sessionId)
          return ok({
            action: 'poll',
            done: true,
            success: false,
            failed: true,
            state: 'failed',
            code: finished.code ?? CODES.CONNECTOR_HOT_APPLY,
            message,
          })
        }
        oauthSessions.complete(sessionId, outcome.tokens)
        oauthSessions.cancel(sessionId)
        return finished
      } catch (error) {
        const message = String(error?.message ?? error)
        const terminal =
          error?.details?.terminal === true ||
          (error?.code === CODES.OAUTH_DENIED && error?.details?.transient !== true)
        if (
          !terminal &&
          (error?.details?.transient === true || error?.code === CODES.OAUTH_TIMEOUT)
        ) {
          // 网络抖动或瞬时超时不销毁进行中的设备码会话，推后一个间隔继续等待用户在浏览器确认。
          session.nextPollAt = Date.now() + (session.interval || 5) * 1000
          logger?.warn?.(
            'bazaar: transient device-code poll error for %s: %s',
            session.connectorId,
            message,
          )
          return ok({
            action: 'poll',
            done: false,
            state: 'pending',
            flow: 'device-code',
            userCode: session.userCode,
            verificationUri: session.verificationUri,
            verificationUriComplete: session.verificationUriComplete,
            interval: session.interval,
            connectorId: session.connectorId,
            warning: message,
          })
        }
        oauthSessions.fail(sessionId, message)
        delete store.sessions[sessionId]
        const record = recordOf(store, session.connectorId)
        if (record) {
          record.authorizing = false
          delete record.pendingSession
          record.lastReason = { code: error?.code ?? CODES.OAUTH_DENIED, message }
          record.updatedAt = Date.now()
          await save(providerId)
        }
        oauthSessions.cancel(sessionId)
        return ok({
          action: 'poll',
          done: true,
          success: false,
          failed: true,
          expired: error?.details?.reason === 'expired_token',
          state: error?.details?.reason === 'expired_token' ? 'expired' : 'failed',
          code: error?.code ?? CODES.OAUTH_DENIED,
          message,
        })
      } finally {
        exchanging.delete(sessionId)
      }
    }

    if (session.status === 'pending' && session.flow === 'server-side') {
      if (serverSideAuth === null) {
        return ok({
          action: 'poll',
          done: true,
          failed: true,
          state: 'failed',
          message: '平台代管通道不可用',
        })
      }
      if (exchanging.has(sessionId)) {
        return ok({
          action: 'poll',
          done: false,
          state: 'exchanging',
          flow: 'server-side',
          connectorId: session.connectorId,
        })
      }
      exchanging.add(sessionId)
      try {
        const st = await serverSideAuth.status(session.oauthName)
        if (st.connected !== true) {
          return ok({
            action: 'poll',
            done: false,
            state: 'pending',
            flow: 'server-side',
            connectorId: session.connectorId,
          })
        }
        const tokens = await serverSideAuth.fetchToken(session.oauthName)
        const finished = await finishOAuthConnect(providerId, session.connectorId, tokens, store, {
          flow: 'workbuddy-server',
          sessionId,
          oauthName: session.oauthName,
        })
        if (finished.ok === false) {
          const message = String(finished.message ?? '连接器挂载或凭据保存失败')
          oauthSessions.fail(sessionId, message)
          delete store.sessions[sessionId]
          const record = recordOf(store, session.connectorId)
          if (record) {
            record.authorizing = false
            delete record.pendingSession
            record.lastReason = { code: finished.code ?? CODES.CONNECTOR_HOT_APPLY, message }
            record.updatedAt = Date.now()
            await save(providerId)
          }
          oauthSessions.cancel(sessionId)
          return ok({
            action: 'poll',
            done: true,
            success: false,
            failed: true,
            state: 'failed',
            code: finished.code ?? CODES.CONNECTOR_HOT_APPLY,
            message,
          })
        }
        oauthSessions.complete(sessionId, tokens)
        oauthSessions.cancel(sessionId)
        return finished
      } catch (error) {
        const message = String(error?.message ?? error)
        if (error?.code === CODES.OAUTH_TIMEOUT) {
          return ok({
            action: 'poll',
            done: false,
            state: 'pending',
            flow: 'server-side',
            connectorId: session.connectorId,
            warning: message,
          })
        }
        oauthSessions.fail(sessionId, message)
        delete store.sessions[sessionId]
        const record = recordOf(store, session.connectorId)
        if (record) {
          record.authorizing = false
          delete record.pendingSession
          record.lastReason = { code: error?.code ?? CODES.OAUTH_DENIED, message }
          record.updatedAt = Date.now()
          await save(providerId)
        }
        oauthSessions.cancel(sessionId)
        return ok({
          action: 'poll',
          done: true,
          success: false,
          failed: true,
          state: 'failed',
          code: error?.code ?? CODES.OAUTH_DENIED,
          message,
        })
      } finally {
        exchanging.delete(sessionId)
      }
    }

    if (session.status === 'pending') {
      return ok({ action: 'poll', done: false, state: 'pending', connectorId: session.connectorId })
    }

    if (session.status === 'failed') {
      delete store.sessions[sessionId]
      const record = recordOf(store, session.connectorId)
      if (record) {
        record.authorizing = false
        delete record.pendingSession
        record.lastReason = { code: 'BAZAAR_OAUTH_DENIED', message: session.error }
        record.updatedAt = Date.now()
        await save(providerId)
      }
      oauthSessions.cancel(sessionId)
      return ok({
        action: 'poll',
        done: true,
        success: false,
        failed: true,
        state: 'failed',
        message: session.error ?? '授权失败',
      })
    }

    if (session.status === 'granted') {
      delete store.sessions[sessionId]
      const record = recordOf(store, session.connectorId) ?? {}
      record.authorized = true
      record.authorizing = false
      record.updatedAt = Date.now()
      delete record.pendingSession
      store.configs[session.connectorId] = record
      await save(providerId)
      oauthSessions.cancel(sessionId)
      return ok({
        action: 'poll',
        done: true,
        success: true,
        state: 'granted',
        connectorId: session.connectorId,
      })
    }

    // code-received：换令牌。这是整个流程里唯一会「花掉」授权码的一步，
    // 加单飞锁防 1.5s 轮询并发重入把一次性 code 花两遍；且只有在 finishOAuthConnect
    // 真正把令牌写进 credentials 之后才 complete，失败必须清理 authorizing，绝不卡死。
    if (exchanging.has(sessionId)) {
      return ok({
        action: 'poll',
        done: false,
        state: 'exchanging',
        connectorId: session.connectorId,
      })
    }
    exchanging.add(sessionId)
    try {
      const tokens = await exchangeCode({
        metadata: session.serverMetadata,
        clientId: session.clientId,
        clientSecret: session.clientSecret,
        code: session.code,
        redirectUri: session.redirectUri,
        verifier: session.verifier,
        resource: session.resource,
      })
      const finished = await finishOAuthConnect(providerId, session.connectorId, tokens, store, {
        flow: 'oauth',
        sessionId,
        clientId: session.clientId,
        clientSecret: session.clientSecret,
        serverMetadata: session.serverMetadata,
      })
      if (finished.ok === false) {
        const message = String(finished.message ?? '连接器挂载或凭据保存失败')
        oauthSessions.fail(sessionId, message)
        delete store.sessions[sessionId]
        const record = recordOf(store, session.connectorId)
        if (record) {
          record.authorizing = false
          delete record.pendingSession
          record.lastReason = { code: finished.code ?? CODES.CONNECTOR_HOT_APPLY, message }
          record.updatedAt = Date.now()
          await save(providerId)
        }
        oauthSessions.cancel(sessionId)
        return ok({
          action: 'poll',
          done: true,
          success: false,
          failed: true,
          state: 'failed',
          code: finished.code ?? CODES.CONNECTOR_HOT_APPLY,
          message,
        })
      }
      oauthSessions.complete(sessionId, tokens)
      oauthSessions.cancel(sessionId)
      return finished
    } catch (error) {
      const message = String(error?.message ?? error)
      // 授权码是一次性的：换失败说明这枚码已经不可用，重试同一个码不会成功。
      // 所以这里必须把它标成终态，而不是留给下一次 poll 再撞一遍。
      oauthSessions.fail(sessionId, message)
      delete store.sessions[sessionId]
      const record = recordOf(store, session.connectorId)
      if (record) {
        record.authorizing = false
        delete record.pendingSession
        record.lastReason = { code: error?.code ?? CODES.OAUTH_DENIED, message }
        record.updatedAt = Date.now()
        await save(providerId)
      }
      oauthSessions.cancel(sessionId)
      return ok({
        action: 'poll',
        done: true,
        success: false,
        failed: true,
        state: 'failed',
        code: error?.code ?? CODES.OAUTH_DENIED,
        message,
      })
    } finally {
      exchanging.delete(sessionId)
    }
  }

  /**
   * 刷新一条已连接连接器的令牌（`refreshAccessToken`）。
   *
   * 只在令牌快过期时才该被调用：面板在 `describe().expiresAt` 临近时触发，
   * 或者在某次工具调用 401 之后触发。刷新成功后**只改凭据记录**，
   * patch 与 loader 条目一个字节都不用动——`dsh-mcp-client` 监听
   * `credentials/reference-updated`（`Dcpc__connection.ts:278`）会自己重连。
   *
   * @param {string} providerId provider 标识。
   * @param {string} id 连接器标识。
   * @param {object} store 已加载的本库状态。
   * @returns {Promise<object>} 信封。
   */
  async function refreshFor(providerId, id, store) {
    if (id === '') return fail(CODES.PARAM_INVALID, 'refresh 需要 id', { field: 'id' })
    const record = recordOf(store, id)
    if (record === null) {
      return fail(CODES.CONNECTOR_NOT_FOUND, '连接器 ' + JSON.stringify(id) + ' 尚未连接', {
        providerId,
        id,
      })
    }
    if (typeof record.credentialRef !== 'string' || credentials === null) {
      return ok({ action: 'refresh', done: false, reason: 'no-token' })
    }
    const sealedSecret = await readConnectorSecret(providerId, id)
    const legacyRefresh =
      typeof record.refreshCredentialRef === 'string' && record.refreshCredentialRef !== ''
        ? await credentials.read(record.refreshCredentialRef)
        : undefined
    const refreshToken =
      typeof sealedSecret?.refreshToken === 'string' && sealedSecret.refreshToken !== ''
        ? sealedSecret.refreshToken
        : typeof legacyRefresh === 'string' && legacyRefresh !== ''
          ? legacyRefresh
          : typeof record.refreshToken === 'string' && record.refreshToken !== ''
            ? record.refreshToken
            : ''
    const clientSecret =
      typeof sealedSecret?.clientSecret === 'string' && sealedSecret.clientSecret !== ''
        ? sealedSecret.clientSecret
        : (record.clientSecret ?? null)
    if (refreshToken === '') {
      if (
        record.authChannel === 'workbuddy-server' &&
        serverSideAuth !== null &&
        typeof record.oauthName === 'string'
      ) {
        try {
          const next = await serverSideAuth.fetchToken(record.oauthName)
          const written = await credentials.write(record.credentialRef, next.accessToken)
          if (written.ok === false) return written
          record.tokenExpiresAt = next.expiresAt ?? null
          record.updatedAt = Date.now()
          store.configs[id] = record
          await save(providerId)
          return ok({ action: 'refresh', done: true, expiresAt: record.tokenExpiresAt })
        } catch {
          // 回退到下面需要重新授权的分支
        }
      }
      // 没有刷新令牌就只能让用户重新授权。这条不能静默失败：面板要据此
      // 把按钮从「刷新」换成「重新授权」。
      return ok({
        action: 'refresh',
        done: false,
        reason: 'no-refresh-token',
        message: '该连接没有刷新令牌，需要重新授权',
      })
    }
    try {
      const tokens = await refreshAccessToken({
        metadata: record.serverMetadata ?? null,
        clientId: record.clientId ?? '',
        clientSecret,
        refreshToken,
      })
      const written = await credentials.write(record.credentialRef, tokens.accessToken)
      if (written.ok === false) return written
      const nextRefresh =
        typeof tokens.refreshToken === 'string' && tokens.refreshToken !== ''
          ? tokens.refreshToken
          : refreshToken
      await saveConnectorSecret(providerId, id, {
        refreshToken: nextRefresh,
        clientSecret,
      })
      if (typeof record.refreshCredentialRef === 'string' && record.refreshCredentialRef !== '') {
        await credentials.write(record.refreshCredentialRef, null).catch(() => {})
        delete record.refreshCredentialRef
      }
      delete record.refreshToken
      delete record.clientSecret
      record.tokenExpiresAt = tokens.expiresAt ?? null
      record.updatedAt = Date.now()
      store.configs[id] = record
      await save(providerId)
      return ok({ action: 'refresh', done: true, expiresAt: record.tokenExpiresAt })
    } catch (error) {
      return fail(error?.code ?? CODES.OAUTH_DENIED, String(error?.message ?? error), {
        providerId,
        id,
      })
    }
  }

  /**
   * 连接一条连接器（1.1.0 核心路径）。
   *
   * 五步，顺序不能换：
   *   1. 解析端点——插件包里没有 mcp.json 的连接器**根本不该假装能连**；
   *   2. 判定它要不要凭据（`none` / 空鉴权免凭据，其余都要）；
   *   3. 要凭据就先写令牌：令牌写不进去时后面两步一步都别做，
   *      否则会留下一条「patch 里有条目、但模板引用的 ref 不存在」的连接，
   *      宿主每次解析都会失败，而用户看到的是「已连接」；
   *   4. 落盘 + 热挂载（`provisioner.connect` 内部先落盘后挂载）；
   *   5. 只有真的挂上了才写 `bound/authorized`。挂载失败时如实回报
   *      `applied:false` + 原因，不把「写进文件了」说成「已连接」。
   *
   * @param {string} providerId provider 标识。
   * @param {string} id 连接器标识（面板传的是目录里的 id 或 name）。
   * @param {object} params 动作参数，`token` 是本次提交的令牌。
   * @param {object} store 已加载的本库状态。
   * @returns {Promise<object>} 信封。
   */
  async function connectFor(providerId, id, params, store) {
    if (id === '') return fail(CODES.PARAM_INVALID, 'connect 需要 id', { field: 'id' })
    const item = findItem(await catalogItems(), id)
    if (item === undefined) {
      return fail(CODES.CONNECTOR_NOT_FOUND, '没有连接器 ' + JSON.stringify(id), {
        providerId,
        id,
      })
    }
    // 外部管理的连接一律不改写：它由别的插件持有授权与 patch 条目，
    // 两边同时写一份配置只会互相打架，而用户分不清是谁失效了。
    if (item.external !== undefined && item.external !== null) {
      return fail(
        CODES.CONNECTOR_EXTERNAL,
        '该连接由连接器管理页持有（serverName: ' +
          String(item.external.serverName ?? '') +
          '），本插件不改写它',
        { providerId, id: item.id, external: item.external },
      )
    }
    if (provisioner === null) {
      return fail(
        CODES.CONNECTOR_HOT_APPLY,
        '挂载通道不可用（未注入 provisioner），无法把连接写入宿主 MCP',
        {
          providerId,
          id: item.id,
        },
      )
    }

    const target = resolveTarget === null ? undefined : await resolveTarget(item)
    if (target === undefined || target === null) {
      return fail(
        CODES.CONNECTOR_NOT_INSTALLED,
        '连接器 ' + JSON.stringify(item.id) + ' 在插件包里没有可用的 MCP 配置，无法连接',
        { providerId, id: item.id, pluginDir: item.pluginDir ?? null },
      )
    }

    const authMode = target.authMode ?? item.authMode ?? item.auth?.mode ?? 'none'
    const needsCredential = PASSLESS_AUTH.has(String(authMode ?? '')) === false
    // `server-side` 是「上游替你做鉴权，具体机制未验证」（§8.4）。它不需要本地令牌，
    // 但也**不能**被当成「一定能连上」——下面会在结果里带一句提示。
    const serverSide = String(authMode) === 'server-side'
    const needsToken = needsCredential && serverSide === false

    const credentialRef = needsToken ? connectorCredentialRef(providerId, item.id) : null
    if (needsToken === true) {
      const token = typeof params.token === 'string' ? params.token : ''
      if (token === '') {
        const existing = recordOf(store, item.id)
        const already =
          existing?.credentialRef === credentialRef && credentials !== null
            ? await credentials.describe(credentialRef)
            : { configured: false }
        // 没有现成令牌时返回**结构化**的「需要填令牌」，而不是抛错：
        // 面板靠这个分支弹表单，抛错只能弹一个红条。
        if (already.configured !== true) {
          return ok({
            action: 'connect',
            done: false,
            needsToken: true,
            credentialRef,
            connectorId: item.id,
            credentialLabel: item.auth?.credentialName ?? '访问令牌',
            credentialHelp:
              item.auth?.credentialDescription ?? item.auth?.credentialHelpLabel ?? null,
            message: '该连接器需要访问令牌，请填写后重试',
          })
        }
      } else {
        const problem = tokenProblem(token)
        if (problem !== null) {
          return fail(CODES.CREDENTIAL_INVALID, problem, { providerId, id: item.id, credentialRef })
        }
        if (credentials === null) {
          return fail(
            CODES.CREDENTIALS_MISSING,
            '宿主没有提供 credentials 服务，无法保存连接器令牌',
            { providerId, id: item.id, credentialRef },
          )
        }
        const written = await credentials.write(credentialRef, token)
        if (written.ok === false) return written
      }
    }

    const serverName = serverNameFor(providerId, item.id, target.serverName ?? item.serverName)
    const spec = buildEntry({ serverName, target, credentialRef, authMode })
    const entryId = entryIdFor(providerId, item.id)
    const written = await provisioner.connect({ id: entryId, spec })
    if (written.ok === false) return written

    const record = recordOf(store, item.id) ?? {}
    record.serverName = serverName
    record.url = target.url ?? null
    record.transport = spec.transport
    record.authMode = authMode
    record.credentialRef = credentialRef
    record.enabled = true
    record.updatedAt = Date.now()
    // 只有真的挂上了才置 bound：`bound` 的含义是「宿主里有一条活着的连接」，
    // 不是「我写过一份配置」。这两个混用会让「断开」无从判断该卸什么。
    record.bound = written.applied === true
    record.authorized = needsToken === false || written.applied === true
    if (written.applied === true) delete record.lastReason
    else {
      record.lastReason = {
        code: 'restart-required',
        message: '连接配置已写入 profile，重启 DSH 后生效',
      }
    }
    store.configs[item.id] = record
    await save(providerId)

    return ok({
      action: 'connect',
      done: written.applied === true,
      connectorId: item.id,
      entryId,
      serverName,
      applied: written.applied === true,
      persisted: written.persisted === true,
      credentialRef,
      authMode,
      // server-side 的提醒必须写在结果里，而不是只留在文档里：
      // 用户点完连接看到「已连接」却没有工具，是这套流程里最容易被误判成 bug 的形态。
      note:
        serverSide === true
          ? '该连接器的鉴权由上游负责（server-side），本地不存令牌；若连接后拿不到工具，以上游授权状态为准。'
          : null,
      state: written.applied === true ? 'connected' : 'connectable',
    })
  }

  /**
   * 断开一条连接：卸挂载 + 删 patch 条目 + 删令牌 + 清本库记录。
   *
   * 与「本会话停用」的区别必须落在行为上而不是文案上：停用只改挂载状态与记录里的
   * `enabled`，令牌与 patch 条目都留着；断开是真删。删令牌放在最后——先删令牌再卸挂载，
   * 中间失败会留下一条「配置在、令牌没了」的连接，每次解析都失败。
   *
   * @param {string} providerId provider 标识。
   * @param {string} id 连接器标识。
   * @param {object} store 已加载的本库状态。
   * @returns {Promise<object>} 信封。
   */
  async function disconnectFor(providerId, id, store) {
    if (id === '') return fail(CODES.PARAM_INVALID, 'disconnect 需要 id', { field: 'id' })
    const item = findItem(await catalogItems(), id)
    const key = item?.id ?? id.trim()
    const record = recordOf(store, key)
    if (item !== undefined && item.external !== undefined && item.external !== null) {
      return fail(
        CODES.CONNECTOR_EXTERNAL,
        '该连接由连接器管理页持有，请在那边断开（serverName: ' +
          String(item.external.serverName ?? '') +
          '）',
        { providerId, id: key, external: item.external },
      )
    }
    if (record === null || record === undefined) {
      // 没有记录也没有挂载：幂等成功。用户重复点「断开」不该看到错误。
      return ok({ action: 'disconnect', done: true, removed: false, id: key })
    }

    const serverName = record.serverName ?? serverNameFor(providerId, key, item?.serverName)
    let unmounted = { ok: true, applied: false }
    if (provisioner !== null) {
      unmounted = await provisioner.disconnect({
        id: entryIdFor(providerId, key),
        serverName,
      })
      if (unmounted.ok === false) return unmounted
    }

    // 令牌放在卸载之后删：先删令牌再卸挂载，中途失败会留下一条「配置在、令牌没了」
    // 的连接，宿主每次解析都失败，而面板已经显示断开。
    let credentialRemoved = false
    if (typeof record.credentialRef === 'string' && credentials !== null) {
      const cleared = await credentials.write(record.credentialRef, null)
      credentialRemoved = cleared.ok === true
      if (cleared.ok === false) {
        logger?.warn?.(
          'bazaar: could not clear connector token %s: %s',
          record.credentialRef,
          String(cleared.message ?? ''),
        )
      }
      if (typeof record.refreshCredentialRef === 'string' && record.refreshCredentialRef !== '') {
        await credentials.write(record.refreshCredentialRef, null).catch(() => {})
      }
    }
    await removeConnectorSecret(providerId, key)
    if (
      record.authChannel === 'workbuddy-server' &&
      serverSideAuth !== null &&
      typeof record.oauthName === 'string'
    ) {
      await serverSideAuth.revoke?.(record.oauthName)?.catch?.(() => undefined)
    }

    delete store.configs[key]
    for (const [sessionId, session] of Object.entries(store.sessions)) {
      if (session.connectorId === key) delete store.sessions[sessionId]
    }
    await save(providerId)

    return ok({
      action: 'disconnect',
      done: true,
      removed: true,
      id: key,
      entryId: entryIdFor(providerId, key),
      serverName,
      applied: unmounted.applied !== false,
      credentialRemoved,
    })
  }

  /**
   * 授权回调入口：上游授权完成后由回调把会话推进到 granted/cancelled。
   * poll 观察到终态才落库，因此「即时持久化」发生在 poll 成功那一刻，
   * 而不是回调到达那一刻——用户必须轮询确认后才被呈现为已连接。
   */
  async function completeAuthorizationFor(providerId, sessionId, outcome = 'granted') {
    const admitted = assertProviderId(providerId)
    if (admitted.ok === false) return admitted
    const store = await load(providerId)
    const session = store.sessions[sessionId]
    if (session === undefined) {
      return fail(CODES.CONNECTOR_NOT_FOUND, '授权会话不存在', { providerId, sessionId })
    }
    session.state = outcome === 'cancelled' ? 'cancelled' : 'granted'
    await save(providerId)
    return ok({ sessionId, state: session.state })
  }

  return {
    listConnectorsFor,
    getConnectorFor,
    connectorActionFor,
    completeAuthorizationFor,
    supportedActions: () => SUPPORTED_ACTIONS.slice(),
    /** 仅供测试诊断：确认落点确实在 provider 目录。 */
    storePathFor: fileFor,
  }
}
