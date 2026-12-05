/**
 * provider 级连接器授权库（组 4.1–4.3）。
 *
 * 为什么单独一层：会话门控（tools.restrict）必须留在 connectors.ts 的工具集合层，
 * 不能下放进单个连接器 handler；但「某家库里这个连接器是否已授权、授权流程走到哪一步」
 * 是 provider 自己的状态，必须落在该 provider 的目录里。两者职责不同，文件也不同。
 *
 * 落点固定为 providerLayout(dataDir, providerId).connectorsFile，
 * 即 <dataDir>/providers/<providerId>/connectors.json；调用方无法指定别的路径。
 *
 * 1.1.0 起本库多了一件事：`connect` / `disconnect` 两条动作把连接落进宿主 MCP。
 * 但落点不在本库——本库只持「这条连接器的授权状态与令牌名」，
 * 真正的挂载与 patch 写入交给 `src/core/connector-provision.ts`，令牌交给
 * `src/core/connector-credentials.ts`。三个模块各自只碰自己那层，是因为三层失败
 * 的后果完全不同（授权状态丢了可以重连；patch 写坏会拖垮整个 profile 的启动；
 * 令牌落错地方是泄漏）。
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import {
  providerLayout,
  assertProviderId,
  type ProviderLayoutSuccess,
} from '../../provider/paths.js'
import { CODES, fail, isAuthRequiredCode, ok } from '../../provider/errors.js'
import {
  connectorCredentialRef,
  tokenProblem,
  type CredentialDescribeResult,
  type CredentialWriteResult,
} from '../../core/connector-credentials.js'
import {
  buildEntry,
  entryIdFor,
  serverNameFor,
  type ConnectResult,
  type ConnectorTarget,
  type DisconnectResult,
  type SetDisabledResult,
} from '../../core/connector-provision.js'
import type { McpServerSpec } from '../../core/mcp-patch.js'
import {
  sealJson,
  unsealJson,
  type DpapiTransform,
  type SealOptions,
} from '../../core/secret-seal.js'
import { renameWithRetry } from '../../core/util.js'
import { fetchWithSystemProxy } from '../../core/net-proxy.js'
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
  type AuthorizationServerMetadata,
  type TokenResponse,
} from '../../core/oauth-flow.js'
import type { OAuthSessionRecord, OAuthSessionStore } from '../../core/oauth-session.js'
import type { FailEnvelope, LoggerLike, OkEnvelope, PlainObject } from '../../types/common.js'
// 顶层常量与空 store 构造只读段（v1.2.73 切分）：表与判定只这一处。
import {
  DEFAULT_DEVICE_FLOW_CLIENTS,
  PASSLESS_AUTH,
  SESSION_TTL_MS,
  SUPPORTED_ACTIONS,
  STORE_VERSION,
  emptyStore,
} from './connector-store-shared.js'
import type {
  ConnectorStoreData,
  ConnectorStoreRecord,
  ConnectorStoreSession,
  DeviceFlowClientConfig,
} from './connector-store-shared.js'

// 对外契约面不变：DEFAULT_DEVICE_FLOW_CLIENTS 的消费方（test/doubao-connectors、
// 文档）仍从本文件取，由这里转发。
export { DEFAULT_DEVICE_FLOW_CLIENTS } from './connector-store-shared.js'

export interface ConnectorExternalInfo {
  via?: string
  serverName?: string | null
  key?: string | null
  transport?: string | null
  authMode?: string | null
  authorized?: boolean
  grantExpiresAt?: number | null
  grantExpired?: boolean
  pendingAuthorization?: boolean
  lastError?: string | null
  [key: string]: unknown
}

export interface ConnectorItemAuthSpec {
  mode?: string
  scope?: string
  clientName?: string | null
  credentialName?: string
  credentialDescription?: string
  credentialHelpLabel?: string
  [key: string]: unknown
}

export interface ConnectorItemLiveState {
  connected?: boolean
  connecting?: boolean
  reason?: string | null
}

export interface ConnectorCatalogViewItem {
  id: string
  name?: string
  displayName?: string
  description?: string
  summary?: string
  vendor?: string
  category?: string
  tags?: string[]
  icon?: string | null
  homepage?: string | null
  transport?: string
  tools?: number | unknown[]
  toolCount?: number
  source?: string
  kind?: string | null
  mcpAvailable?: boolean
  serverName?: string | null
  url?: string | null
  authMode?: string | null
  authType?: string | null
  auth?: ConnectorItemAuthSpec
  credentialFields?: unknown[]
  pluginDir?: string | null
  pluginSha256?: string | null
  pluginSize?: number
  serverConnectorName?: string | null
  examplesZh?: string[]
  examplesEn?: string[]
  catalogOnly?: boolean
  connected?: boolean
  state?: ConnectorItemLiveState
  external?: ConnectorExternalInfo | null
  partialCatalog?: boolean
  [key: string]: unknown
}

export interface ResolvedConnectorTarget {
  id?: string
  serverName?: string | null
  url?: string | null
  transport?: string | null
  command?: string | null
  args?: string[] | null
  env?: Record<string, string> | null
  headers?: Record<string, string> | null
  timeoutMs?: number | null
  authMode?: string | null
  displayName?: string | null
  examplesZh?: string[]
  examplesEn?: string[]
  [key: string]: unknown
}

export interface ConnectorStoreProvisionerLike {
  connect: (params: { id: string; spec: McpServerSpec }) => Promise<ConnectResult>
  disconnect: (params: { id: string; serverName: string }) => Promise<DisconnectResult>
  setDisabled: (id: string, disabled: boolean) => Promise<SetDisabledResult>
  status?: (ids: readonly string[]) => { mounted?: string[]; missing?: string[] }
  toolCountFor?: (serverName: string) => number | null
}

export interface ConnectorStoreCredentialsLike {
  write: (ref: string, value: unknown) => Promise<CredentialWriteResult>
  describe: (ref: string) => Promise<CredentialDescribeResult>
  read: (ref: string) => Promise<string | undefined>
}

export interface ServerSideAuthChannel {
  start: (oauthName: string) => Promise<{ authorizeUrl: string; requestId?: string | null }>
  status: (oauthName: string) => Promise<{ status?: string; connected: boolean }>
  fetchToken: (oauthName: string) => Promise<TokenResponse>
  revoke?: (oauthName: string) => Promise<unknown>
}

export type OAuthClientOverride = string | { clientId?: string; scope?: string }

export interface CreateConnectorStoreOptions {
  dataDir?: string
  connectorViews?:
    | (() => Promise<{ items?: ConnectorCatalogViewItem[]; total?: number } | null | undefined>)
    | null
  readCatalog?: (() => Promise<{ categories?: unknown[] } | null | undefined>) | null
  resolveTarget?:
    ((item: ConnectorCatalogViewItem) => Promise<ResolvedConnectorTarget | null | undefined>) | null
  provisioner?: ConnectorStoreProvisionerLike | null
  credentials?: ConnectorStoreCredentialsLike | null
  sessionEnabledFor?:
    | ((
        sessionId: string | undefined,
        connectorId: string,
        source?: string,
      ) => boolean | Promise<boolean>)
    | null
  onSessionConnect?:
    ((sessionId: string, connectorId: string, serverName?: string) => Promise<void> | void) | null
  oauthSessions?: OAuthSessionStore | null
  redirectUriFor?: (() => string | null) | null
  serverSideAuth?: ServerSideAuthChannel | null
  oauthClients?: Record<string, OAuthClientOverride> | null
  githubClientId?: string | null
  useDpapi?: boolean
  protect?: DpapiTransform
  unprotect?: DpapiTransform
  probeFetch?: typeof globalThis.fetch | null
  logger?: LoggerLike
}

export interface ConnectorViewStateDetail {
  connected: boolean
  connecting: boolean
  enabled: boolean
  sessionDisabled: boolean
  reason: string | null
  code: string | null
}

export interface ConnectorView {
  id: string
  name: string
  displayName: string
  transport: string
  category: string | undefined
  summary: string
  description: string
  vendor: string | undefined
  icon: string | null
  homepage: string | null
  tags: string[]
  tools: number
  source: string | undefined
  kind: string | null
  mcpAvailable: boolean
  serverName: string | null
  url: string | null
  authMode: string | null
  authType: string | null
  credentialRef: string | null
  examplesZh: string[]
  examplesEn: string[]
  catalogOnly: boolean
  enabled: boolean
  bound: boolean
  authorized: boolean
  credentialReady?: boolean
  authorizing: boolean
  connecting: boolean
  connected: boolean
  state: string
  stateKey: string
  stateDetail: ConnectorViewStateDetail
  external: ConnectorExternalInfo | null
  updatedAt: number
}

export interface ConnectorDetailView extends ConnectorView {
  target: ResolvedConnectorTarget | null
  credential: CredentialDescribeResult | null
  credentialExpired: boolean
}

export interface ConnectorActionParams {
  id?: unknown
  query?: unknown
  status?: unknown
  sessionId?: unknown
  loginId?: unknown
  authorizeSessionId?: unknown
  authorizeUrl?: unknown
  token?: unknown
  headers?: unknown
  env?: unknown
  [key: string]: unknown
}

export interface ConnectorStore {
  listConnectorsFor: (
    providerId: string,
    params?: ConnectorActionParams,
  ) => Promise<
    | OkEnvelope<{
        items: ConnectorView[]
        total: number
        categories: unknown[]
        query: string
        status: string
      }>
    | FailEnvelope
  >
  getConnectorFor: (
    providerId: string,
    id: unknown,
    params?: ConnectorActionParams,
  ) => Promise<OkEnvelope<{ item: ConnectorDetailView }> | FailEnvelope>
  connectorActionFor: (
    providerId: string,
    action: string,
    params?: ConnectorActionParams,
  ) => Promise<OkEnvelope | FailEnvelope>
  completeAuthorizationFor: (
    providerId: string,
    sessionId: string,
    outcome?: string,
  ) => Promise<OkEnvelope<{ sessionId: string; state: string }> | FailEnvelope>
  supportedActions: () => string[]
  storePathFor: (providerId: string) => string
}

interface SealedConnectorSecret {
  refreshToken?: string
  clientSecret?: string
}

interface StoreCacheEntry {
  cache: ConnectorStoreData | undefined
  queue: Promise<void>
}

interface PrepareAuthorizationParams {
  providerId: string
  item: ConnectorCatalogViewItem
  itemId: string
  streamUrl: string
  scope: string
  clientName: string | null
  redirectUri: string
}

type PreparedAuthorization =
  | {
      flow: 'server-side'
      state: string
      authorizeUrl: string
      oauthName: string
    }
  | {
      flow: 'device-code'
      state: string
      authorizeUrl: string
      userCode: string
      verificationUri: string
      verificationUriComplete: string | null
      interval: number
      expiresIn: number
      clientId: string
      resource: string
      serverMetadata: AuthorizationServerMetadata
    }
  | {
      flow: 'auth-code'
      state: string
      authorizeUrl: string
      verifier: string
      clientId: string
      redirectUri: string
      resource: string
      serverMetadata: AuthorizationServerMetadata
    }

interface OAuthConnectMeta {
  flow?: string
  sessionId?: string
  chatSessionId?: string
  oauthName?: string
  clientId?: string | null
  clientSecret?: string | null
  serverMetadata?: AuthorizationServerMetadata | PlainObject | null
}

type RequireCatalogItemResult = { ok?: undefined; item: ConnectorCatalogViewItem } | FailEnvelope

function asRecord(value: unknown): PlainObject | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  return value as PlainObject
}

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code
    return typeof code === 'string' ? code : undefined
  }
  return undefined
}

function errorTextOf(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'message' in error) {
    const msg = (error as { message?: unknown }).message
    if (msg !== undefined && msg !== null) return String(msg)
  }
  return String(error)
}

function errorDetailsOf(error: unknown): PlainObject | undefined {
  if (typeof error === 'object' && error !== null && 'details' in error) {
    return asRecord((error as { details?: unknown }).details)
  }
  return undefined
}

function metadataToPlainObject(meta: AuthorizationServerMetadata): PlainObject {
  return {
    issuer: meta.issuer,
    authorizationEndpoint: meta.authorizationEndpoint,
    tokenEndpoint: meta.tokenEndpoint,
    registrationEndpoint: meta.registrationEndpoint,
    deviceAuthorizationEndpoint: meta.deviceAuthorizationEndpoint,
    revocationEndpoint: meta.revocationEndpoint,
    scopesSupported: meta.scopesSupported,
    grantTypesSupported: meta.grantTypesSupported,
    codeChallengeMethodsSupported: meta.codeChallengeMethodsSupported,
    tokenEndpointAuthMethodsSupported: meta.tokenEndpointAuthMethodsSupported,
    metadataUrl: meta.metadataUrl,
  }
}

function tokenEndpointOf(meta: unknown): string | undefined {
  const record = asRecord(meta)
  return typeof record?.tokenEndpoint === 'string' ? record.tokenEndpoint : undefined
}

function toProvisionTarget(target: ResolvedConnectorTarget): ConnectorTarget {
  return {
    ...(typeof target.transport === 'string' ? { transport: target.transport } : {}),
    ...(typeof target.timeoutMs === 'number' ? { timeoutMs: target.timeoutMs } : {}),
    ...(typeof target.command === 'string' ? { command: target.command } : {}),
    ...(Array.isArray(target.args) ? { args: target.args } : {}),
    ...(target.env !== null && target.env !== undefined ? { env: target.env } : {}),
    ...(typeof target.url === 'string' ? { url: target.url } : {}),
    ...(target.headers !== null && target.headers !== undefined ? { headers: target.headers } : {}),
  }
}

export function createConnectorStore(options: CreateConnectorStoreOptions = {}): ConnectorStore {
  const dataDir = options.dataDir
  if (typeof dataDir !== 'string' || dataDir === '') {
    throw new Error('createConnectorStore 需要 dataDir')
  }
  const validatedDataDir: string = dataDir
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
  // 会话级停用的判据由上层（connectors.ts 的唯一门控）注入，本库不自己算。
  const sessionEnabledFor =
    typeof options.sessionEnabledFor === 'function' ? options.sessionEnabledFor : null
  const onSessionConnect =
    typeof options.onSessionConnect === 'function' ? options.onSessionConnect : null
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
    options.serverSideAuth !== undefined &&
    options.serverSideAuth !== null &&
    typeof options.serverSideAuth === 'object'
      ? options.serverSideAuth
      : null
  const customOAuthClients: Record<string, OAuthClientOverride> =
    options.oauthClients !== undefined &&
    options.oauthClients !== null &&
    typeof options.oauthClients === 'object'
      ? options.oauthClients
      : {}
  const customGithubClientId =
    typeof options.githubClientId === 'string' && options.githubClientId.trim() !== ''
      ? options.githubClientId.trim()
      : null

  function layoutFor(providerId: string): ProviderLayoutSuccess {
    const layout = providerLayout(validatedDataDir, providerId)
    if (layout.ok === false) {
      throw new Error(layout.message)
    }
    return layout
  }

  const sealOptionsFor = (providerId: string): SealOptions => ({
    keyDir: layoutFor(providerId).vault,
    ...(options.useDpapi === undefined ? {} : { useDpapi: options.useDpapi }),
    ...(typeof options.protect === 'function' ? { protect: options.protect } : {}),
    ...(typeof options.unprotect === 'function' ? { unprotect: options.unprotect } : {}),
  })
  const secretFileFor = (providerId: string, connectorId: string): string => {
    const slug = createHash('sha256').update(String(connectorId)).digest('hex').slice(0, 24)
    return path.join(layoutFor(providerId).vault, 'connectors', `${slug}.json`)
  }
  async function saveConnectorSecret(
    providerId: string,
    connectorId: string,
    secret: { refreshToken?: string | null; clientSecret?: string | null } | null | undefined,
  ): Promise<boolean> {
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
  async function readConnectorSecret(
    providerId: string,
    connectorId: string,
  ): Promise<SealedConnectorSecret | null> {
    try {
      const raw: unknown = JSON.parse(
        await fs.readFile(secretFileFor(providerId, connectorId), 'utf8'),
      )
      const parsed = asRecord(raw)
      if (!parsed?.sealed) return null
      return await unsealJson<SealedConnectorSecret>(parsed.sealed, sealOptionsFor(providerId))
    } catch {
      return null
    }
  }
  async function removeConnectorSecret(providerId: string, connectorId: string): Promise<void> {
    await fs.rm(secretFileFor(providerId, connectorId), { force: true }).catch(() => undefined)
  }
  function resolveDeviceClientConfig(issuer: unknown): DeviceFlowClientConfig | null {
    const rawIssuer = typeof issuer === 'string' ? issuer : ''
    const key = String(issuer ?? '').replace(/\/+$/, '')
    const fallback = DEFAULT_DEVICE_FLOW_CLIENTS[key] ?? null
    const override =
      customOAuthClients[key] ??
      (rawIssuer !== '' ? customOAuthClients[rawIssuer] : undefined) ??
      null
    if (key === 'https://github.com/login/oauth' && customGithubClientId !== null) {
      const overrideScope =
        override !== null && typeof override === 'object' && typeof override.scope === 'string'
          ? override.scope
          : undefined
      return {
        clientId: customGithubClientId,
        scope:
          overrideScope ??
          fallback?.scope ??
          'repo read:org read:user user:email gist notifications',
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
  const probeFetchImpl =
    typeof options.probeFetch === 'function'
      ? options.probeFetch
      : (url: string | URL, init?: RequestInit) => fetchWithSystemProxy(url, init, globalThis.fetch)
  const stores = new Map<string, StoreCacheEntry>()
  // 正在执行 code 换令牌与挂载的 OAuth 会话 id：防止 1.5s 轮询并发重入把一次性授权码花两遍。
  const exchanging = new Set<string>()
  // 已完成的 OAuth 会话短时结果缓存（60s），避免前端并发晚到的 poll 看到会话已消失而误报中断。
  const oauthDoneCache = new Map<string, { at: number; result: OkEnvelope | FailEnvelope }>()
  const OAUTH_DONE_TTL_MS = 60_000

  function readOAuthDone(sessionId: string): OkEnvelope | FailEnvelope | undefined {
    const cached = oauthDoneCache.get(sessionId)
    if (cached === undefined) return undefined
    if (Date.now() - cached.at > OAUTH_DONE_TTL_MS) {
      oauthDoneCache.delete(sessionId)
      return undefined
    }
    return cached.result
  }

  function rememberOAuthDone(
    sessionId: string,
    result: OkEnvelope | FailEnvelope,
  ): OkEnvelope | FailEnvelope {
    const now = Date.now()
    for (const [key, entry] of oauthDoneCache) {
      if (now - entry.at > OAUTH_DONE_TTL_MS) oauthDoneCache.delete(key)
    }
    oauthDoneCache.set(sessionId, { at: now, result })
    return result
  }

  /**
   * 探测标称 `none`/免鉴权的远端 MCP 端点是否实际要求 Bearer / OAuth 鉴权。
   *
   * 仅在明确收到 HTTP 401（含 WWW-Authenticate 或 JSON-RPC 40101）时返回 true；
   * 离线环境/网络异常/非 401 一律返回 false，避免误伤真正公开的端点或离线单测。
   */
  async function probeEndpointRequiresAuth(url: string): Promise<boolean> {
    if (/^https?:\/\//i.test(url) === false) return false
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 3_500)
    try {
      const response = await probeFetchImpl(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'dsh-bazaar', version: '1' },
          },
        }),
        signal: controller.signal,
      })
      if (response.status === 401) return true
      const wwwAuth = response.headers?.get?.('www-authenticate') ?? ''
      if (wwwAuth !== '' && /bearer|oauth|resource_metadata/i.test(wwwAuth)) return true
      if (response.ok !== true && response.status === 403) {
        const body = await response.text().catch(() => '')
        if (/40101|bearer\s+token\s+is\s+missing|unauthorized/i.test(body)) return true
      }
      return false
    } catch {
      return false
    } finally {
      clearTimeout(timer)
    }
  }

  function entryFor(providerId: string): StoreCacheEntry {
    let entry = stores.get(providerId)
    if (entry === undefined) {
      entry = { cache: undefined, queue: Promise.resolve() }
      stores.set(providerId, entry)
    }
    return entry
  }

  function fileFor(providerId: string): string {
    return layoutFor(providerId).connectorsFile
  }

  async function load(providerId: string): Promise<ConnectorStoreData> {
    const entry = entryFor(providerId)
    if (entry.cache !== undefined) return entry.cache
    try {
      const raw: unknown = JSON.parse(await fs.readFile(fileFor(providerId), 'utf8'))
      const parsed = asRecord(raw)
      const configs =
        parsed?.configs !== null && typeof parsed?.configs === 'object'
          ? (parsed.configs as Record<string, ConnectorStoreRecord>)
          : {}
      const sessions =
        parsed?.sessions !== null && typeof parsed?.sessions === 'object'
          ? (parsed.sessions as Record<string, ConnectorStoreSession>)
          : {}
      // 读到 v1 就按 v2 形状用；不在这里立刻回写，避免一次纯读操作也落盘。
      entry.cache = { version: STORE_VERSION, configs, sessions }
    } catch {
      entry.cache = emptyStore()
    }
    return entry.cache
  }

  function save(providerId: string): Promise<void> {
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

  function recordOf(store: ConnectorStoreData, id: string): ConnectorStoreRecord | null {
    return store.configs[id] ?? null
  }

  function isLiveAuthorizing(
    store: ConnectorStoreData | undefined,
    record: ConnectorStoreRecord | null,
  ): boolean {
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
  function defaultView(
    item: ConnectorCatalogViewItem,
    record: ConnectorStoreRecord | null,
    context: {
      store?: ConnectorStoreData
      sessionEnabled?: boolean
      credentialReady?: boolean
      mounted?: boolean
      liveTools?: number | null
    } = {},
  ): ConnectorView {
    const storeConnected = record?.bound === true && record?.authorized !== false
    const liveConnected =
      item.connected === true || item.state?.connected === true || context.mounted === true
    const connected = storeConnected || liveConnected
    const credentialReady = context.credentialReady === true
    const authorized = record?.authorized === true || liveConnected || credentialReady
    const activeAuth = isLiveAuthorizing(context.store, record) || item.state?.connecting === true
    const connecting = activeAuth
    const tools =
      typeof context.liveTools === 'number'
        ? context.liveTools
        : Array.isArray(item.tools)
          ? item.tools.length
          : Number(item.tools ?? item.toolCount ?? 0) || 0
    const summary = item.summary ?? item.description ?? ''
    const enabled = record?.enabled !== false && context.sessionEnabled !== false
    const sessionDisabled = context.sessionEnabled === false
    const external = item.external ?? null
    const mcpUnsupported = item.mcpAvailable === false

    // 状态顺序即优先级：外部管理 > 已授权且本会话停用 > 已连接 > 已存凭据未挂载 > 授权中 > 插件会话停用 > 非MCP套件 > 需填配置 > 可连接。
    let stateKey = 'connectable'
    let unsupportedReason: string | null = null
    if (external !== null) stateKey = 'external'
    else if (authorized === true && sessionDisabled === true) stateKey = 'session-disabled'
    else if (connected === true) stateKey = 'connected'
    else if (credentialReady === true) stateKey = 'session-disabled'
    else if (connecting === true) stateKey = 'authorizing'
    else if (sessionDisabled === true && item.source !== 'catalog') stateKey = 'session-disabled'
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
    ) {
      stateKey = 'needs-config'
    }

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
      authorized,
      credentialReady,
      authorizing: activeAuth,
      connecting,
      connected,
      state: stateKey,
      stateKey,
      stateDetail: {
        connected,
        connecting,
        enabled,
        sessionDisabled: sessionDisabled || (credentialReady && !connected),
        reason: unsupportedReason ?? record?.lastReason?.message ?? item.state?.reason ?? null,
        code: record?.lastReason?.code ?? null,
      },
      external,
      updatedAt: record?.updatedAt ?? 0,
      // 明确不含 headers/env/credentials/token：列表与详情都不回明文密钥。
    }
  }

  async function catalogItems(): Promise<ConnectorCatalogViewItem[]> {
    if (connectorViews === null) return []
    const view = await connectorViews()
    return Array.isArray(view?.items) ? view.items : []
  }

  function findItem(
    items: ConnectorCatalogViewItem[],
    id: string,
  ): ConnectorCatalogViewItem | undefined {
    return items.find((item) => item.id === id || item.name === id)
  }

  /**
   * 动作入口的共同前置：按 id 从目录取条目，取不到就给 CONNECTOR_NOT_FOUND 信封。
   * 四个分支（authorize / enable-disable / copy-config / connect）前置判据逐字相同，只写这一处。
   * 调用前 id 必须已非空校验过。
   */
  async function requireCatalogItem(
    providerId: string,
    id: string,
  ): Promise<RequireCatalogItemResult> {
    const item = findItem(await catalogItems(), id)
    if (item === undefined) {
      return fail(CODES.CONNECTOR_NOT_FOUND, '没有连接器 ' + JSON.stringify(id), {
        providerId,
        id,
      })
    }
    return { item }
  }

  /**
   * poll 与 cancel 共用的授权会话 id 提取：`authorizeSessionId` 优先，老调用方只发
   * `sessionId` 时按旧语义回落（授权会话曾就住在那里）。判据只写这一处。
   */
  function authorizeSessionIdOf(params: ConnectorActionParams): string {
    return typeof params.authorizeSessionId === 'string' && params.authorizeSessionId.trim() !== ''
      ? params.authorizeSessionId.trim()
      : typeof params.sessionId === 'string'
        ? params.sessionId.trim()
        : ''
  }

  /** 会话收场时把 record 上的授权痕迹清干净（authorizing/pendingSession），并盖时间戳。 */
  function clearAuthorizing(record: ConnectorStoreRecord | null): void {
    if (record) {
      record.authorizing = false
      delete record.pendingSession
      record.updatedAt = Date.now()
    }
  }

  /** 列表（4.1）：状态与关键词同时生效（AND），三入口共用这一处。 */
  async function listConnectorsFor(
    providerId: string,
    params: ConnectorActionParams = {},
  ): Promise<
    | OkEnvelope<{
        items: ConnectorView[]
        total: number
        categories: unknown[]
        query: string
        status: string
      }>
    | FailEnvelope
  > {
    const admitted = assertProviderId(providerId)
    if (admitted.ok === false) return admitted
    const store = await load(providerId)
    const items = await catalogItems()
    const query = typeof params.query === 'string' ? params.query.trim().toLowerCase() : ''
    const status = typeof params.status === 'string' ? params.status.trim().toLowerCase() : ''
    const sessionIdParam = typeof params.sessionId === 'string' ? params.sessionId : undefined

    const mountedIds = new Set<string>()
    const liveToolsMap = new Map<string, number | null>()
    if (provisioner !== null && typeof provisioner.status === 'function') {
      const candidateIds: string[] = []
      const serverByItem = new Map<string, string>()
      for (const item of items) {
        if (item.source === 'plugin' || item.source === 'external') continue
        const rec = recordOf(store, item.id)
        const eid = entryIdFor(providerId, item.id)
        candidateIds.push(eid)
        const srv = serverNameFor(providerId, item.id, rec?.serverName ?? item.serverName)
        serverByItem.set(item.id, srv)
        const legacy = 'mcp-' + srv
        if (legacy !== eid) candidateIds.push(legacy)
      }
      const stat = provisioner.status(candidateIds)
      if (Array.isArray(stat?.mounted)) {
        for (const id of stat.mounted) mountedIds.add(id)
      }
      for (const item of items) {
        const srv = serverByItem.get(item.id)
        if (srv === undefined) continue
        const eid = entryIdFor(providerId, item.id)
        const legacy = 'mcp-' + srv
        if (mountedIds.has(eid) !== true && mountedIds.has(legacy) !== true) continue
        mountedIds.add(item.id)
        const toolCount =
          typeof provisioner.toolCountFor === 'function' ? provisioner.toolCountFor(srv) : null
        if (toolCount !== null) liveToolsMap.set(item.id, toolCount)
      }
    }

    const credentialReadySet = new Set<string>()
    if (credentials !== null && typeof credentials.describe === 'function') {
      await Promise.all(
        items.map(async (item) => {
          if (item.source === 'plugin' || item.source === 'external') return
          const rec = recordOf(store, item.id)
          const ref = rec?.credentialRef ?? connectorCredentialRef(providerId, item.id)
          try {
            const desc = await credentials.describe(ref)
            if (desc?.configured === true) credentialReadySet.add(item.id)
          } catch {
            // 忽略单条凭据检查错误。
          }
        }),
      )
    }

    const sessionEnabledMap = new Map<string, boolean>()
    if (sessionEnabledFor !== null) {
      await Promise.all(
        items.map(async (item) => {
          try {
            const okEnabled = await Promise.resolve(
              sessionEnabledFor(sessionIdParam, item.id, item.source),
            )
            sessionEnabledMap.set(item.id, okEnabled !== false)
          } catch {
            sessionEnabledMap.set(item.id, true)
          }
        }),
      )
    }

    const views = items
      .map((item) =>
        defaultView(item, recordOf(store, item.id), {
          store,
          sessionEnabled: sessionEnabledMap.get(item.id) ?? true,
          credentialReady: credentialReadySet.has(item.id),
          mounted: mountedIds.has(item.id),
          liveTools: liveToolsMap.get(item.id),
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
            .filter((value): value is string => typeof value === 'string')
            .join(' ')
            .toLowerCase()
          if (text.includes(query) === false) return false
        }
        if (status !== '') {
          // 状态词表以契约为准（`contract.ts` 的 CONNECTOR_STATUS_FILTERS）：provider 只按
          // 自己刚算出的 `stateKey` 筛，不再另立 bound/connecting/disconnected 那套老词——
          // 两套词表并存时，同一个 `?status=` 在两层各筛一次，结果只会是空。
          if (status === 'enabled') return item.enabled !== false
          if (status === 'disabled') return item.enabled === false
          if (item.stateKey !== status) return false
        }
        return true
      })
      .sort((a, b) => {
        const rank = (entry: ConnectorView): number => {
          if (entry.connected === true) return 0
          if (entry.source === 'plugin') return 1
          if (entry.stateKey === 'unsupported') return 3
          return 2
        }
        return rank(a) - rank(b)
      })
    let categories: unknown[] = []
    if (readCatalog !== null) {
      const catalog = await readCatalog()
      categories = Array.isArray(catalog?.categories) ? catalog.categories : []
    }
    return ok({ items: views, total: views.length, categories, query, status })
  }

  /** 详情（4.2）：双键定位，任何情况下都不返回明文密钥。 */
  async function getConnectorFor(
    providerId: string,
    id: unknown,
    params: ConnectorActionParams = {},
  ): Promise<OkEnvelope<{ item: ConnectorDetailView }> | FailEnvelope> {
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
    const record = recordOf(store, item.id)
    const credentialRef = record?.credentialRef ?? connectorCredentialRef(providerId, item.id)
    const credential =
      credentials === null ? null : await credentials.describe(credentialRef).catch(() => null)
    const sessionEnabled =
      sessionEnabledFor === null
        ? true
        : (await Promise.resolve(
            sessionEnabledFor(paramsSessionId(params), item.id, item.source),
          )) !== false
    const view = defaultView(item, record, {
      store,
      sessionEnabled,
      credentialReady: credential?.configured === true,
    })
    // 详情页要能回答「点连接会连到哪」：端点、serverName、超时都来自插件包。
    // 解不出来不算错误——目录里有名字但包里没有 mcp.json 时，如实给 target:null，
    // 让界面说「拿不到端点」，而不是编一个 url 出来。
    const target = resolveTarget === null ? undefined : await resolveTarget(item)
    // 令牌过期与「令牌不存在」是两种不同处境：前者点一下「刷新」就好，后者要重新
    // 走一遍授权。面板据此决定按钮是「刷新」还是「重新授权」，所以两者都得给出来。
    // 字段名刻意避开 token 字样：详情响应对外承诺「不含任何明文凭据字段」，
    // 契约用例是按子串扫的（`api-tests/script/connector-oauth-chain.http` 步骤 3）。
    const credentialExpired = isTokenExpired(record?.tokenExpiresAt ?? null)
    return ok({ item: { ...view, target: target ?? null, credential, credentialExpired } })
  }

  /** 从动作参数里取会话 id；面板可能用 `sessionId` 或 `loginId` 两种叫法传进来。 */
  function paramsSessionId(params: ConnectorActionParams | undefined): string | undefined {
    if (typeof params?.sessionId === 'string' && params.sessionId.trim() !== '') {
      return params.sessionId.trim()
    }
    if (typeof params?.loginId === 'string' && params.loginId.trim() !== '') {
      return params.loginId.trim()
    }
    return undefined
  }

  function newSessionId(): string {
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
   */
  async function startServerSideFlow(
    params: PrepareAuthorizationParams,
  ): Promise<Extract<PreparedAuthorization, { flow: 'server-side' }>> {
    if (serverSideAuth === null) {
      throw new OAuthError(
        CODES.OAUTH_DISCOVERY,
        '该连接器未公开独立 OAuth 端点，且当前 Provider 未提供平台代管授权通道；如已有访问令牌，可改用手动填写令牌连接。',
        { fallbackToToken: true, reason: 'server-side-unavailable' },
      )
    }
    const candidates = [
      params.item?.pluginDir,
      params.item?.serverConnectorName,
      params.item?.serverName,
      params.itemId,
    ]
      .map((value) => (typeof value === 'string' ? value.trim() : ''))
      .filter((value, idx, arr) => value !== '' && arr.indexOf(value) === idx)
    let oauthName = candidates[0] ?? ''
    let started: { authorizeUrl: string; requestId?: string | null } | undefined
    let lastError: unknown
    for (const candidate of candidates) {
      try {
        started = await serverSideAuth.start(candidate)
        oauthName = candidate
        break
      } catch (error) {
        lastError = error
        const code = errorCodeOf(error)
        if (code !== undefined && isAuthRequiredCode(code)) {
          throw new OAuthError(
            code,
            '该连接器由 WorkBuddy 平台代管授权，请先在「设置 → 集市」或面板登录 WorkBuddy 账号；若您已有连接器访问令牌，也可直接手动填写连接。',
            { fallbackToToken: true, reason: 'server-side-auth-required' },
          )
        }
        // 仅在 404（该候选名未在平台注册代管）时继续尝试下一个候选名。
        if (/404/.test(errorTextOf(error)) === false) break
      }
    }
    if (started === undefined) {
      const errText = errorTextOf(lastError)
      const notSupportedByPlatform = /404/.test(errText)
      throw new OAuthError(
        CODES.OAUTH_DISCOVERY,
        notSupportedByPlatform
          ? 'WorkBuddy 平台未为该连接器开通服务端代管授权（404）；如已有访问令牌，可改用手动填写令牌连接。'
          : `平台代管授权启动失败（${errText}）；如已有访问令牌，可改用手动填写令牌连接。`,
        {
          fallbackToToken: true,
          reason: notSupportedByPlatform ? 'server-side-not-supported' : 'server-side-start-failed',
        },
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

  async function prepareAuthorization(
    params: PrepareAuthorizationParams,
  ): Promise<PreparedAuthorization> {
    const redirectUri = params.redirectUri
    // ① 发现受保护资源 → 拿到 authorization_servers。
    //    若服务未公开标准 OAuth 发现端点（例如 ima-mcp）且具备 WorkBuddy 平台代管通道，转入 server-side 流程。
    let resource
    try {
      resource = await discoverProtectedResource(params.streamUrl)
    } catch (error) {
      if (errorDetailsOf(error)?.reason === 'oauth-unsupported' && serverSideAuth !== null) {
        return startServerSideFlow(params)
      }
      throw error
    }
    // ② 用第一个授权服务器取元数据。多服务器时只用第一个：RFC 9728 允许列多个，
    //    但「让用户选一个授权服务器」是一件没人想做的事，而上游实际都只有一个。
    const issuer = resource.authorizationServers[0]
    if (issuer === undefined) {
      throw new OAuthError(CODES.OAUTH_DISCOVERY, '授权元数据缺少 authorization_servers')
    }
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
            serverMetadata: metadataToPlainObject(serverMetadata),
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
      throw new OAuthError(
        CODES.OAUTH_DISCOVERY,
        '该授权服务器不支持动态客户端注册，无法自动完成授权；如已有访问令牌，可改用手动填写令牌连接。',
        {
          issuer,
          metadataUrl: serverMetadata.metadataUrl,
          fallbackToToken: true,
          reason: 'dcr-unsupported',
        },
      )
    }

    // ④ PKCE S256。上游明确不支持时**不降级**成 plain：公开客户端没有
    //    client_secret，降级等于把唯一的防护取掉。
    const methods = serverMetadata.codeChallengeMethodsSupported
    if (methods.length > 0 && methods.includes('S256') === false) {
      throw new OAuthError(CODES.OAUTH_PKCE, '该授权服务器不支持 PKCE S256，无法安全地完成授权', {
        issuer,
        methods,
      })
    }
    const pair = pkcePair()

    let client: { clientId: string; clientSecret: string | null }
    try {
      client = await registerClient({
        registrationEndpoint: serverMetadata.registrationEndpoint,
        redirectUri,
        clientName: params.clientName ?? undefined,
      })
    } catch (error) {
      // 腾讯系等服务商（如 QQ 邮箱 `wx.mail.qq.com/oauth/register`）公开了 DCR 端点但以 403 拒绝非受信任平台回调；
      // 具备 WorkBuddy 平台代管通道时先尝试无缝转入平台代管授权；若平台也未开通该连接器的代管（404），
      // 保留并合并原始 403 原因，绝不拿一句孤立的 404 掩盖真相。
      if (errorDetailsOf(error)?.reason === 'dcr-rejected' && serverSideAuth !== null) {
        try {
          return await startServerSideFlow(params)
        } catch (ssError) {
          if (errorDetailsOf(ssError)?.reason === 'server-side-not-supported') {
            throw new OAuthError(
              CODES.OAUTH_DISCOVERY,
              '该连接器的 OAuth 服务商拒绝了本机客户端注册（HTTP 403：回调地址不在受信任平台白名单内），且 WorkBuddy 平台未为该连接器开通服务端代管授权。如您已有访问令牌，可改用手动填写令牌连接。',
              {
                ...(errorDetailsOf(error) ?? {}),
                fallbackToToken: true,
                reason: 'dcr-rejected',
                serverSideSupported: false,
              },
            )
          }
          throw ssError
        }
      }
      throw error
    }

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
        serverMetadata: metadataToPlainObject(serverMetadata),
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
   */
  async function finishOAuthConnect(
    providerId: string,
    connectorId: string,
    tokens: TokenResponse,
    store: ConnectorStoreData,
    oauthMeta: OAuthConnectMeta = {},
  ): Promise<OkEnvelope | FailEnvelope> {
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
    const spec = buildEntry({
      serverName,
      target: toProvisionTarget(target),
      credentialRef,
      authMode,
    })
    const entryId = entryIdFor(providerId, item.id)
    const written = await provisioner.connect({ id: entryId, spec })
    if (written.ok === false) return written

    const record: ConnectorStoreRecord = recordOf(store, item.id) ?? {}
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

    const chatSessionId =
      typeof oauthMeta.chatSessionId === 'string' && oauthMeta.chatSessionId.trim() !== ''
        ? oauthMeta.chatSessionId.trim()
        : undefined
    if (written.applied === true && chatSessionId !== undefined && onSessionConnect !== null) {
      await Promise.resolve(onSessionConnect(chatSessionId, item.id, serverName)).catch(
        () => undefined,
      )
    }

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
  async function connectorActionFor(
    providerId: string,
    action: string,
    params: ConnectorActionParams = {},
  ): Promise<OkEnvelope | FailEnvelope> {
    const admitted = assertProviderId(providerId)
    if (admitted.ok === false) return admitted
    if ((SUPPORTED_ACTIONS as readonly string[]).includes(action) === false) {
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
      const found = await requireCatalogItem(providerId, id)
      if (found.ok === false) return found
      const item = found.item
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
      const redirectUri = redirectUriFor !== null ? redirectUriFor() : null
      if (oauthSessions !== null && typeof redirectUri === 'string' && redirectUri !== '') {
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
        let prepared: PreparedAuthorization
        try {
          prepared = await prepareAuthorization({
            providerId,
            item,
            itemId: item.id,
            streamUrl: target.url,
            scope: item.auth?.scope ?? '',
            clientName: item.auth?.clientName ?? null,
            redirectUri,
          })
        } catch (error) {
          // 发现 / 注册失败都折成信封：面板按 code 分支，不会去 catch。
          return fail(errorCodeOf(error) ?? CODES.OAUTH_DISCOVERY, errorTextOf(error), {
            providerId,
            id: item.id,
            ...(errorDetailsOf(error) ?? {}),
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
      const sessionId = authorizeSessionIdOf(params)
      if (sessionId === '')
        return fail(CODES.PARAM_INVALID, 'poll 需要 sessionId', { field: 'sessionId' })

      // 真流程：会话在 oauthSessions 里。它自己维护状态机与过期，
      // 所以这里先问它，再决定要不要落库。
      const cachedDone = readOAuthDone(sessionId)
      if (cachedDone !== undefined) return cachedDone
      if (oauthSessions !== null && oauthSessions.get(sessionId) !== undefined) {
        return pollOAuthSession(
          oauthSessions,
          providerId,
          sessionId,
          store,
          paramsSessionId(params),
        )
      }

      const session = store.sessions[sessionId]
      if (session === undefined) {
        return fail(CODES.CONNECTOR_NOT_FOUND, '授权会话不存在或已结束', { providerId, sessionId })
      }
      if (Date.now() - session.createdAt >= SESSION_TTL_MS) {
        delete store.sessions[sessionId]
        clearAuthorizing(recordOf(store, session.connectorId))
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
        const record: ConnectorStoreRecord = recordOf(store, session.connectorId) ?? {}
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
      const sessionId = authorizeSessionIdOf(params)
      if (sessionId === '')
        return fail(CODES.PARAM_INVALID, 'cancel 需要 sessionId', { field: 'sessionId' })
      // 真流程的会话在 oauthSessions 里。两处都清，否则取消之后
      // 那个 state 还留在内存里，5 分钟内再来一次回调就会被它接住。
      if (oauthSessions !== null) oauthSessions.cancel(sessionId)
      const session = store.sessions[sessionId]
      if (session === undefined) return ok({ action, done: true, cancelled: true })
      session.state = 'cancelled'
      clearAuthorizing(recordOf(store, session.connectorId))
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
      const found = await requireCatalogItem(providerId, id)
      if (found.ok === false) return found
      const item = found.item
      const record: ConnectorStoreRecord = recordOf(store, item.id) ?? {}
      const disabled = action === 'disable'
      record.enabled = disabled === false
      record.updatedAt = Date.now()
      store.configs[item.id] = record
      await save(providerId)
      // 只是把已挂载的条目切开/接通，不停连接、不动凭据：与「断开」是两件事，
      // 用户从列表上看到的是「本会话停用」而不是「没了」。
      const mounted: SetDisabledResult =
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
      const found = await requireCatalogItem(providerId, id)
      if (found.ok === false) return found
      const item = found.item
      const record = recordOf(store, item.id)
      // 端点优先取插件包里的真实配置；解不出来时回落到条目自身的字段。
      // 早前这里只给一个「名字 + 两坨空对象」的片段：粘到宿主 patch 里根本连不上，
      // 用户还以为复制成功了。宁可给出 target:null 并写清原因。
      const target = resolveTarget === null ? undefined : await resolveTarget(item)
      const serverName = target?.serverName ?? item.serverName ?? item.name ?? item.id
      // 只产文本：headers/env 来自调用方显式提供的覆盖值，绝不读宿主 patch，也绝不写回。
      const headers =
        params.headers !== null && typeof params.headers === 'object'
          ? (params.headers as PlainObject)
          : {}
      const env =
        params.env !== null && typeof params.env === 'object' ? (params.env as PlainObject) : {}
      const entry: {
        transport: string
        serverName: string
        headers: PlainObject
        env: PlainObject
        url?: string
        toolCallTimeoutMs?: number
      } = {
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
   * 成功收尾：先 `complete` 把令牌记进内存会话，再 `cancel` 销毁它。
   *
   * 这两步必须成对——只 complete 不 cancel 会让已完成的会话留在内存里，
   * 5 分钟内再来一次回调就被它接住；只 cancel 不 complete 则令牌丢失。
   * 三处调用点写法一致，收成一处。
   */
  function completeSession(
    sessions: OAuthSessionStore,
    sessionId: string,
    tokens: TokenResponse,
  ): void {
    sessions.complete(sessionId, tokens)
    sessions.cancel(sessionId)
  }

  /**
   * 授权会话的终结仪式。
   *
   * 一次授权结束要同时做完五件事：把内存会话推到终态、删掉持久化的 sessions 条目、
   * 清掉 record 上的 `authorizing` 与 `pendingSession`、落一次 lastReason、取消内存会话。
   * 这五件事此前在 `pollOAuthSession` 的 381 行里被抄了七遍，漏掉其中任何一件的后果都
   * 不是报错，而是「幽灵授权态」——面板一直转圈、`isLiveAuthorizing()` 一直为真、
   * 用户点什么都回 `exchanging`。抽成一处，漏不掉。
   */
  async function endSession(
    sessions: OAuthSessionStore,
    providerId: string,
    store: ConnectorStoreData,
    sessionId: string,
    session: OAuthSessionRecord,
    outcome: {
      state: 'failed' | 'granted'
      code?: string
      message?: string | null
      markFailed?: boolean
    },
  ): Promise<void> {
    if (outcome.state === 'failed' && outcome.markFailed === true) {
      sessions.fail(sessionId, outcome.message)
    }
    delete store.sessions[sessionId]
    const record = recordOf(store, session.connectorId)
    if (outcome.state === 'granted') {
      const next: ConnectorStoreRecord = record ?? {}
      next.authorized = true
      next.authorizing = false
      next.updatedAt = Date.now()
      delete next.pendingSession
      store.configs[session.connectorId] = next
      await save(providerId)
    } else if (record) {
      record.authorizing = false
      delete record.pendingSession
      record.lastReason = { code: outcome.code, message: outcome.message }
      record.updatedAt = Date.now()
      await save(providerId)
    }
    sessions.cancel(sessionId)
  }

  /**
   * 三个分支（设备码 / 服务端 / 授权码换令牌）在 `finishOAuthConnect` 失败时的收场完全一致：
   * 先把会话标失败并持久化，再给面板一个终态 poll 信封。收场判据只写这一处。
   */
  async function failedMountResult(
    sessions: OAuthSessionStore,
    providerId: string,
    store: ConnectorStoreData,
    sessionId: string,
    session: OAuthSessionRecord,
    finished: FailEnvelope,
  ): Promise<OkEnvelope> {
    const message = String(finished.message ?? '连接器挂载或凭据保存失败')
    await endSession(sessions, providerId, store, sessionId, session, {
      state: 'failed',
      markFailed: true,
      code: finished.code ?? CODES.CONNECTOR_HOT_APPLY,
      message,
    })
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
   */
  async function pollOAuthSession(
    sessions: OAuthSessionStore,
    providerId: string,
    sessionId: string,
    store: ConnectorStoreData,
    chatSessionId?: string,
  ): Promise<OkEnvelope | FailEnvelope> {
    const cachedDone = readOAuthDone(sessionId)
    if (cachedDone !== undefined) return cachedDone
    const session = sessions.get(sessionId)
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
        const tokenEndpoint = tokenEndpointOf(session.serverMetadata)
        const outcome = await pollDeviceToken({
          metadata: tokenEndpoint === undefined ? undefined : { tokenEndpoint },
          clientId: session.clientId ?? '',
          deviceCode: session.deviceCode ?? '',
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
            chatSessionId,
            clientId: session.clientId,
            serverMetadata: session.serverMetadata,
          },
        )
        if (finished.ok === false) {
          return rememberOAuthDone(
            sessionId,
            await failedMountResult(sessions, providerId, store, sessionId, session, finished),
          )
        }
        completeSession(sessions, sessionId, outcome.tokens)
        return rememberOAuthDone(sessionId, finished)
      } catch (error) {
        const message = errorTextOf(error)
        const errCode = errorCodeOf(error)
        const details = errorDetailsOf(error)
        const terminal =
          details?.terminal === true ||
          (errCode === CODES.OAUTH_DENIED && details?.transient !== true)
        if (!terminal && (details?.transient === true || errCode === CODES.OAUTH_TIMEOUT)) {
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
        await endSession(sessions, providerId, store, sessionId, session, {
          state: 'failed',
          markFailed: true,
          code: errCode ?? CODES.OAUTH_DENIED,
          message,
        })
        return ok({
          action: 'poll',
          done: true,
          success: false,
          failed: true,
          expired: details?.reason === 'expired_token',
          state: details?.reason === 'expired_token' ? 'expired' : 'failed',
          code: errCode ?? CODES.OAUTH_DENIED,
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
        const oauthName = session.oauthName ?? ''
        const st = await serverSideAuth.status(oauthName)
        if (st.connected !== true) {
          return ok({
            action: 'poll',
            done: false,
            state: 'pending',
            flow: 'server-side',
            connectorId: session.connectorId,
          })
        }
        const tokens = await serverSideAuth.fetchToken(oauthName)
        const finished = await finishOAuthConnect(providerId, session.connectorId, tokens, store, {
          flow: 'workbuddy-server',
          sessionId,
          chatSessionId,
          oauthName,
        })
        if (finished.ok === false) {
          return rememberOAuthDone(
            sessionId,
            await failedMountResult(sessions, providerId, store, sessionId, session, finished),
          )
        }
        completeSession(sessions, sessionId, tokens)
        return rememberOAuthDone(sessionId, finished)
      } catch (error) {
        const message = errorTextOf(error)
        const errCode = errorCodeOf(error)
        if (errCode === CODES.OAUTH_TIMEOUT) {
          return ok({
            action: 'poll',
            done: false,
            state: 'pending',
            flow: 'server-side',
            connectorId: session.connectorId,
            warning: message,
          })
        }
        await endSession(sessions, providerId, store, sessionId, session, {
          state: 'failed',
          markFailed: true,
          code: errCode ?? CODES.OAUTH_DENIED,
          message,
        })
        return ok({
          action: 'poll',
          done: true,
          success: false,
          failed: true,
          state: 'failed',
          code: errCode ?? CODES.OAUTH_DENIED,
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
      // 内存会话自己已经是 failed，不必再 fail 一次；只需要把持久化那侧收干净。
      await endSession(sessions, providerId, store, sessionId, session, {
        state: 'failed',
        code: 'BAZAAR_OAUTH_DENIED',
        message: session.error,
      })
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
      await endSession(sessions, providerId, store, sessionId, session, { state: 'granted' })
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
      const tokenEndpoint = tokenEndpointOf(session.serverMetadata)
      if (tokenEndpoint === undefined) {
        throw new Error('授权会话缺少令牌端点')
      }
      const tokens = await exchangeCode({
        metadata: { tokenEndpoint },
        clientId: session.clientId ?? '',
        clientSecret: session.clientSecret,
        code: session.code ?? '',
        redirectUri: session.redirectUri ?? '',
        verifier: session.verifier ?? '',
        resource: session.resource ?? undefined,
      })
      const finished = await finishOAuthConnect(providerId, session.connectorId, tokens, store, {
        flow: 'oauth',
        sessionId,
        chatSessionId,
        clientId: session.clientId,
        clientSecret: session.clientSecret,
        serverMetadata: session.serverMetadata,
      })
      if (finished.ok === false) {
        return rememberOAuthDone(
          sessionId,
          await failedMountResult(sessions, providerId, store, sessionId, session, finished),
        )
      }
      completeSession(sessions, sessionId, tokens)
      return rememberOAuthDone(sessionId, finished)
    } catch (error) {
      const message = errorTextOf(error)
      const errCode = errorCodeOf(error)
      // 授权码是一次性的：换失败说明这枚码已经不可用，重试同一个码不会成功。
      // 所以这里必须把它标成终态，而不是留给下一次 poll 再撞一遍。
      await endSession(sessions, providerId, store, sessionId, session, {
        state: 'failed',
        markFailed: true,
        code: errCode ?? CODES.OAUTH_DENIED,
        message,
      })
      return ok({
        action: 'poll',
        done: true,
        success: false,
        failed: true,
        state: 'failed',
        code: errCode ?? CODES.OAUTH_DENIED,
        message,
      })
    } finally {
      exchanging.delete(sessionId)
    }
  }

  /**
   * 刷新两条路（server-side 代取 / 刷新令牌交换）的收场完全一致：
   * 写回过期时间、落盘，再给面板同一个 refresh 终态信封。收场判据只写这一处。
   */
  async function finishRefresh(
    providerId: string,
    store: ConnectorStoreData,
    id: string,
    record: ConnectorStoreRecord,
    expiresAt: number | null | undefined,
  ): Promise<OkEnvelope<{ action: 'refresh'; done: true; expiresAt: number | null }>> {
    record.tokenExpiresAt = expiresAt ?? null
    record.updatedAt = Date.now()
    store.configs[id] = record
    await save(providerId)
    return ok({ action: 'refresh' as const, done: true as const, expiresAt: record.tokenExpiresAt })
  }

  /**
   * 刷新一条已连接连接器的令牌（`refreshAccessToken`）。
   *
   * 只在令牌快过期时才该被调用：面板在 `describe().expiresAt` 临近时触发，
   * 或者在某次工具调用 401 之后触发。刷新成功后**只改凭据记录**，
   * patch 与 loader 条目一个字节都不用动——`dsh-mcp-client` 监听
   * `credentials/reference-updated`（`Dcpc__connection.ts:278`）会自己重连。
   */
  async function refreshFor(
    providerId: string,
    id: string,
    store: ConnectorStoreData,
  ): Promise<OkEnvelope | FailEnvelope> {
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
          return finishRefresh(providerId, store, id, record, next.expiresAt)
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
      const tokenEndpoint = tokenEndpointOf(record.serverMetadata)
      if (tokenEndpoint === undefined) {
        throw new Error('该连接缺少授权服务器令牌端点')
      }
      const tokens = await refreshAccessToken({
        metadata: { tokenEndpoint },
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
      return finishRefresh(providerId, store, id, record, tokens.expiresAt)
    } catch (error) {
      return fail(errorCodeOf(error) ?? CODES.OAUTH_DENIED, errorTextOf(error), {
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
   */
  async function connectFor(
    providerId: string,
    id: string,
    params: ConnectorActionParams,
    store: ConnectorStoreData,
  ): Promise<OkEnvelope | FailEnvelope> {
    if (id === '') return fail(CODES.PARAM_INVALID, 'connect 需要 id', { field: 'id' })
    const found = await requireCatalogItem(providerId, id)
    if (found.ok === false) return found
    const item = found.item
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
    let effectiveAuthMode = authMode
    const needsCredential = PASSLESS_AUTH.has(String(authMode ?? '')) === false
    // `server-side` 是「上游替你做鉴权，具体机制未验证」（§8.4）。它不需要本地令牌，
    // 但也**不能**被当成「一定能连上」——下面会在结果里带一句提示。
    const serverSide = String(authMode) === 'server-side'
    let needsToken = needsCredential && serverSide === false

    // 标称免鉴权的远端 HTTP 端点（例如 QQ 邮箱插件包漏写 authMode），连前做一次轻量 401 探测：
    // 一旦发现远端要求 Bearer / OAuth，绝不零凭据假挂载，直接切入 OAuth / 平台代管 / 手填令牌流程。
    if (
      needsToken === false &&
      serverSide === false &&
      typeof target.url === 'string' &&
      target.url !== ''
    ) {
      const submittedToken = typeof params.token === 'string' ? params.token.trim() : ''
      if (submittedToken !== '') {
        needsToken = true
        effectiveAuthMode = 'bearer'
      } else {
        const requiresAuth = await probeEndpointRequiresAuth(target.url)
        if (requiresAuth === true) {
          const fallbackRef = connectorCredentialRef(providerId, item.id)
          const existingCred =
            credentials !== null
              ? await credentials.describe(fallbackRef).catch(() => ({ configured: false }))
              : { configured: false }
          if (existingCred.configured === true) {
            needsToken = true
            effectiveAuthMode = 'oauth2-pkce'
          } else {
            const redirectUri = redirectUriFor !== null ? redirectUriFor() : null
            if (
              (oauthSessions !== null && typeof redirectUri === 'string' && redirectUri !== '') ||
              serverSideAuth !== null
            ) {
              try {
                const prepared = await prepareAuthorization({
                  providerId,
                  item,
                  itemId: item.id,
                  streamUrl: target.url,
                  scope: item.auth?.scope ?? '',
                  clientName: item.auth?.clientName ?? null,
                  redirectUri: redirectUri ?? '',
                })
                const authSessionId = prepared.state
                const existingRecord = recordOf(store, item.id)
                store.sessions[authSessionId] = {
                  connectorId: item.id,
                  state: 'pending',
                  flow: prepared.flow ?? 'auth-code',
                  createdAt: Date.now(),
                }
                store.configs[item.id] = {
                  ...(existingRecord ?? {}),
                  authorizing: true,
                  pendingSession: authSessionId,
                  enabled: existingRecord?.enabled !== false,
                  updatedAt: Date.now(),
                }
                await save(providerId)
                if (prepared.flow === 'device-code') {
                  return ok({
                    action: 'connect',
                    done: false,
                    needsAuth: true,
                    sessionId: authSessionId,
                    authorizeUrl: prepared.authorizeUrl,
                    state: 'pending',
                    mode: 'device-code',
                    flow: 'device-code',
                    userCode: prepared.userCode,
                    verificationUri: prepared.verificationUri,
                    verificationUriComplete: prepared.verificationUriComplete,
                    interval: prepared.interval,
                    expiresIn: prepared.expiresIn,
                    message: '检测到该连接器需要授权，请按提示完成浏览器授权。',
                  })
                }
                return ok({
                  action: 'connect',
                  done: false,
                  needsAuth: true,
                  sessionId: authSessionId,
                  authorizeUrl: prepared.authorizeUrl,
                  state: 'pending',
                  mode: 'oauth',
                  flow: prepared.flow ?? 'auth-code',
                  callbackReceived: false,
                  message: '检测到该连接器需要授权，已自动发起授权流程。',
                })
              } catch (error) {
                const reasonText = errorTextOf(error)
                const details = errorDetailsOf(error)
                return ok({
                  action: 'connect',
                  done: false,
                  failed: true,
                  fallbackToToken: details?.fallbackToToken !== false,
                  credentialRef: fallbackRef,
                  connectorId: item.id,
                  credentialLabel: item.auth?.credentialName ?? '访问令牌',
                  credentialHelp:
                    '粘贴从服务商获取的访问令牌（Bearer Token），令牌仅保存在本机凭据库。',
                  message:
                    reasonText || '该连接器端点返回 401 需要鉴权，但当前无法完成浏览器自动授权。',
                })
              }
            }
            return ok({
              action: 'connect',
              done: false,
              needsToken: true,
              credentialRef: fallbackRef,
              connectorId: item.id,
              credentialLabel: item.auth?.credentialName ?? '访问令牌',
              credentialHelp:
                item.auth?.credentialDescription ??
                '该连接器端点返回 401 需要鉴权；请粘贴访问令牌（Bearer Token）连接。',
              message: '该连接器端点返回 401，需要完成授权或提供访问令牌后才能连接',
            })
          }
        }
      }
    }

    const credentialRef = needsToken ? connectorCredentialRef(providerId, item.id) : null
    if (needsToken === true && credentialRef !== null) {
      const token = typeof params.token === 'string' ? params.token : ''
      if (token === '') {
        const already =
          credentials !== null ? await credentials.describe(credentialRef) : { configured: false }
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
    const spec = buildEntry({
      serverName,
      target: toProvisionTarget(target),
      credentialRef,
      authMode: effectiveAuthMode,
    })
    const entryId = entryIdFor(providerId, item.id)
    const written = await provisioner.connect({ id: entryId, spec })
    if (written.ok === false) return written

    const record: ConnectorStoreRecord = recordOf(store, item.id) ?? {}
    record.serverName = serverName
    record.url = target.url ?? null
    record.transport = spec.transport
    record.authMode = effectiveAuthMode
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

    const chatSessionId = paramsSessionId(params)
    if (written.applied === true && chatSessionId !== undefined && onSessionConnect !== null) {
      await Promise.resolve(onSessionConnect(chatSessionId, item.id, serverName)).catch(
        () => undefined,
      )
    }

    return ok({
      action: 'connect',
      done: written.applied === true,
      connectorId: item.id,
      entryId,
      serverName,
      applied: written.applied === true,
      persisted: written.persisted === true,
      credentialRef,
      authMode: effectiveAuthMode,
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
   */
  async function disconnectFor(
    providerId: string,
    id: string,
    store: ConnectorStoreData,
  ): Promise<OkEnvelope | FailEnvelope> {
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
    let unmounted: { ok: true; applied?: boolean } = { ok: true, applied: false }
    if (provisioner !== null) {
      const result = await provisioner.disconnect({
        id: entryIdFor(providerId, key),
        serverName,
      })
      if (result.ok === false) return result
      unmounted = result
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
      await Promise.resolve(serverSideAuth.revoke?.(record.oauthName)).catch(() => undefined)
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
  async function completeAuthorizationFor(
    providerId: string,
    sessionId: string,
    outcome = 'granted',
  ): Promise<OkEnvelope<{ sessionId: string; state: string }> | FailEnvelope> {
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
