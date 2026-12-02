/**
 * Credential resolution and request-header injection.
 *
 * This module has no DSH imports so it can be unit-tested without a running
 * harness. The host passes `{ credentials, connector }` as sources.
 *
 * Security rules:
 *   - configuration never contains a token;
 *   - a token is only attached to an allow-listed HTTPS host;
 *   - `auto` / `workbuddy-connector` ask the connector, which reads this plugin's
 *     own provider-scoped account store (no legacy vault fallback in 1.0.0);
 *   - errors and logs carry the credential reference, never the value;
 *   - missing credentials are reported as BAZAAR_AUTH_MISSING, never as a bare
 *     connector-specific code, so every provider shares one vocabulary.
 */

import type { UrlConfig } from '../types/common.js'
import { resolveCredentialName } from '../provider/paths.js'

export type AuthMode = 'none' | 'auto' | 'bearer' | 'header' | 'cookie' | 'workbuddy-connector'
export type ConnectorRegion = 'cn' | 'global'

export interface AuthConfig extends UrlConfig {
  mode?: AuthMode | string
  providerId?: string
  credentialRef?: string
  knownProviderIds?: readonly string[]
  headerName?: string
  headerPrefix?: string
  connectorRegion?: ConnectorRegion | string
  portalBaseUrl?: string
  excludeAccountIds?: readonly string[]
  token?: string
}

export interface ResolvedAuth {
  header: string
  value: string
  baseUrl?: string
  accountId?: string
  region?: string
}

export interface CredentialResolveHit {
  value?: string
  [key: string]: unknown
}

export interface AuthCredentialDescription {
  mode?: string
  configured?: boolean
  source?: string
  writable?: boolean
  last4?: string
  hint?: string
  preview?: string
  note?: string
  accounts?: number
  usableAccounts?: number
  [key: string]: unknown
}

export interface AuthCredentialsSource {
  resolve?: (
    name: string,
  ) => Promise<CredentialResolveHit | undefined> | CredentialResolveHit | undefined
  describe?: (name: string) => Promise<AuthCredentialDescription> | AuthCredentialDescription
}

export interface ConnectorTokenQuery {
  region?: string
  preferredRegion: ConnectorRegion
  excludeAccountIds?: readonly string[]
}

export interface ConnectorTokenHit {
  token: string
  accountId?: string
  region?: string
}

export interface ConnectorStatusSummary {
  tokenAvailable?: boolean
  accountCount?: number
  usableAccountCount?: number
  [key: string]: unknown
}

export interface AuthConnectorSource {
  resolveFreshToken?: (
    query: ConnectorTokenQuery,
  ) => Promise<ConnectorTokenHit | undefined> | ConnectorTokenHit | undefined
  resolveToken?: (
    query: ConnectorTokenQuery,
  ) => Promise<ConnectorTokenHit | undefined> | ConnectorTokenHit | undefined
  status?: () => Promise<ConnectorStatusSummary> | ConnectorStatusSummary
}

export interface AuthSources {
  credentials?: AuthCredentialsSource
  connector?: AuthConnectorSource
}

export class AuthError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'AuthError'
    this.code = code
  }
}

/**
 * 凭据名取值来源：credentialRef 覆盖优先，否则恒由 providerId 推导（BAZAAR_<ID>_TOKEN）。
 *
 * 推导与跨库拦截都在 `src/provider/paths.ts` 一处完成，这里只负责将其翻译为 AuthError。
 */
function credentialNameOf(config: AuthConfig): string {
  const resolved = resolveCredentialName({
    providerId: config.providerId,
    credentialRef: config.credentialRef,
    knownProviderIds: config.knownProviderIds,
  })
  if (resolved.ok === false) {
    // 跨库取凭据必须是硬失败，而不是回落到自己的名字：静默回落会让配置写错的人
    // 一直以为读到的是别人的令牌。
    throw new AuthError(resolved.code, resolved.message)
  }
  return resolved.name
}

function rejectInlineSecret(config: AuthConfig): void {
  if (typeof config.token === 'string' && config.token.length > 0) {
    throw new AuthError(
      'BAZAAR_AUTH_INLINE',
      'inline tokens are not accepted; sign in through this plugin (action=account) or use the DSH credential service',
    )
  }
}

const WORKBUDDY_PORTAL_BY_REGION: Readonly<Record<ConnectorRegion, string>> = {
  cn: 'https://www.workbuddy.cn',
  global: 'https://www.workbuddy.ai',
}

function preferredRegionOf(config: AuthConfig): ConnectorRegion {
  if (config.connectorRegion === 'cn' || config.connectorRegion === 'global') {
    return config.connectorRegion
  }
  if (typeof config.portalBaseUrl === 'string' && config.portalBaseUrl !== '') {
    try {
      const host = new URL(config.portalBaseUrl).hostname.toLowerCase()
      if (host === 'www.workbuddy.ai') return 'global'
      if (host === 'www.workbuddy.cn') return 'cn'
    } catch {
      // Ignore malformed portalBaseUrl; assertAllowedUrl will validate before egress.
    }
  }
  return 'cn'
}

/**
 * 只有面向官方 WorkBuddy 门户域名时才按命中账号的 region 修正 baseUrl（避免把国际版
 * token 发往国内版主机导致 401，或把自建/测试本地代理地址覆盖掉）。
 */
function matchedPortalBaseUrl(config: AuthConfig, region: unknown): string | undefined {
  if (region !== 'cn' && region !== 'global') return undefined
  if (typeof config.portalBaseUrl !== 'string' || config.portalBaseUrl === '') {
    return undefined
  }
  try {
    const host = new URL(config.portalBaseUrl).hostname.toLowerCase()
    if (host !== 'www.workbuddy.cn' && host !== 'www.workbuddy.ai') return undefined
  } catch {
    return undefined
  }
  return WORKBUDDY_PORTAL_BY_REGION[region]
}

async function resolveConnectorToken(
  connector: AuthConnectorSource,
  config: AuthConfig,
): Promise<ConnectorTokenHit | undefined> {
  const query: ConnectorTokenQuery = {
    region: config.connectorRegion,
    preferredRegion: preferredRegionOf(config),
    ...(Array.isArray(config.excludeAccountIds) && config.excludeAccountIds.length > 0
      ? { excludeAccountIds: config.excludeAccountIds }
      : {}),
  }
  if (typeof connector.resolveFreshToken === 'function') {
    return connector.resolveFreshToken(query)
  }
  return connector.resolveToken?.(query)
}

export async function resolveAuth(
  config: AuthConfig = {},
  sources: AuthSources = {},
): Promise<ResolvedAuth | undefined> {
  const mode = config.mode ?? 'none'
  rejectInlineSecret(config)
  if (mode === 'none') return undefined

  if (mode === 'auto') {
    if (sources.connector === undefined) return undefined
    let hit: ConnectorTokenHit | undefined
    try {
      hit = await resolveConnectorToken(sources.connector, config)
    } catch {
      return undefined
    }
    if (hit === undefined) return undefined
    const baseUrl = matchedPortalBaseUrl(config, hit.region)
    return {
      header: config.headerName ?? 'Authorization',
      value: `${config.headerPrefix ?? 'Bearer '}${hit.token}`,
      ...(baseUrl === undefined ? {} : { baseUrl }),
      ...(typeof hit.accountId === 'string' && hit.accountId !== ''
        ? { accountId: hit.accountId }
        : {}),
      ...(typeof hit.region === 'string' && hit.region !== '' ? { region: hit.region } : {}),
    }
  }

  if (mode === 'workbuddy-connector') {
    if (sources.connector === undefined) {
      throw new AuthError('BAZAAR_AUTH_MISSING', 'no account source is available for this provider')
    }
    const hit = await resolveConnectorToken(sources.connector, config)
    if (hit === undefined) {
      throw new AuthError(
        'BAZAAR_AUTH_MISSING',
        '尚未完成市场认证，请点击「立即登录认证」完成网页授权',
      )
    }
    const baseUrl = matchedPortalBaseUrl(config, hit.region)
    return {
      header: config.headerName ?? 'Authorization',
      value: `${config.headerPrefix ?? 'Bearer '}${hit.token}`,
      ...(baseUrl === undefined ? {} : { baseUrl }),
      ...(typeof hit.accountId === 'string' && hit.accountId !== ''
        ? { accountId: hit.accountId }
        : {}),
      ...(typeof hit.region === 'string' && hit.region !== '' ? { region: hit.region } : {}),
    }
  }

  if (sources.credentials === undefined) {
    throw new AuthError('BAZAAR_CREDENTIALS_MISSING', 'DSH credential service is not available')
  }
  const name = credentialNameOf(config)
  const hit = await sources.credentials.resolve?.(name)
  if (hit === undefined || typeof hit.value !== 'string' || hit.value.trim() === '') {
    throw new AuthError('BAZAAR_AUTH_MISSING', `credential "${name}" is not configured`)
  }
  const token = hit.value.trim()

  if (mode === 'bearer') {
    return {
      header: config.headerName ?? 'Authorization',
      value: `${config.headerPrefix ?? 'Bearer '}${token}`,
    }
  }
  if (mode === 'header') {
    if (typeof config.headerName !== 'string' || config.headerName.trim() === '') {
      throw new AuthError(
        'BAZAAR_AUTH_HEADER_MISSING',
        'headerName is required for auth.mode=header',
      )
    }
    return { header: config.headerName, value: `${config.headerPrefix ?? ''}${token}` }
  }
  if (mode === 'cookie') {
    return { header: 'Cookie', value: token }
  }
  throw new AuthError('BAZAAR_AUTH_MODE', `unsupported auth mode: ${String(mode)}`)
}

/**
 * Report status without returning any secret value.
 */
export async function describeAuth(
  config: AuthConfig = {},
  sources: AuthSources = {},
): Promise<AuthCredentialDescription> {
  const mode = config.mode ?? 'none'
  if (mode === 'none') return { mode, configured: true, source: 'none', writable: false }
  if (mode === 'auto') {
    if (sources.connector === undefined) {
      return { mode, configured: false, source: 'connector-missing', writable: false }
    }
    const status = (await sources.connector.status?.()) ?? {}
    const usable = status.tokenAvailable === true
    return {
      mode,
      configured: usable,
      // 1.0.0 只有本插件自己的 provider 分目录账号库，不再回落旧 vault。
      // 在线市场需要账号 token；没有 token 时不宣称回落公开快照。
      source: usable ? 'provider-accounts' : 'token-required',
      writable: false,
      accounts: status.accountCount,
      usableAccounts: status.usableAccountCount,
      note: usable ? 'live market enabled' : 'no account token; sign in to use the market',
    }
  }
  if (mode === 'workbuddy-connector') {
    if (sources.connector === undefined) {
      return { mode, configured: false, source: 'connector-missing', writable: false }
    }
    const status = (await sources.connector.status?.()) ?? {}
    return {
      mode,
      configured: status.tokenAvailable === true,
      source: status.tokenAvailable === true ? 'provider-accounts' : 'connector-missing',
      writable: false,
      accounts: status.accountCount,
      usableAccounts: status.usableAccountCount,
    }
  }
  if (sources.credentials === undefined) {
    return { mode, configured: false, source: 'credentials-missing', writable: false }
  }
  const name = credentialNameOf(config)
  const info = await sources.credentials.describe?.(name)
  return { mode, ...info }
}

/**
 * Enforce HTTPS and a host allow-list before a credential-bearing request.
 */
export function assertAllowedUrl(raw: string | URL, config: UrlConfig = {}): URL {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new AuthError('BAZAAR_URL_INVALID', `invalid URL: ${String(raw)}`)
  }
  if (url.username !== '' || url.password !== '') {
    throw new AuthError('BAZAAR_URL_USERINFO', 'credentials in URLs are not allowed')
  }
  const host = url.hostname.toLowerCase()
  const loopback =
    host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]'
  const insecureAllowed = config.allowInsecureLoopback === true && loopback
  if (url.protocol !== 'https:' && !insecureAllowed) {
    throw new AuthError('BAZAAR_URL_INSECURE', `HTTPS is required: ${url.origin}`)
  }
  const allowed = Array.isArray(config.allowHosts)
    ? config.allowHosts.map((item) => String(item).toLowerCase())
    : []
  if (!allowed.includes(host)) {
    throw new AuthError('BAZAAR_HOST_DENIED', `host is not allowed: ${host}`)
  }
  return url
}

/**
 * Remove known secret values from a string before logging or returning it.
 */
export function redact(
  value: unknown,
  secrets: ReadonlyArray<string | undefined | null> = [],
): string {
  let text = String(value)
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 8) {
      text = text.split(secret).join('[REDACTED]')
    }
  }
  return text
}
