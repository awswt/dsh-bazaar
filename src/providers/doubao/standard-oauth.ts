/**
 * 标准 MCP OAuth 2.1 适配器（PRM / DCR / PKCE）。
 *
 * 这一层只做「把浏览器授权变成 token」：发现保护资源与授权服务器、动态注册
 * 公共客户端、生成 PKCE、把授权码换成令牌。挂载、凭据落盘、工具数验收仍在
 * `connectors.ts` 与 `connector-provision.ts`，避免适配器越权写 profile。
 *
 * 不标准或未公开 OAuth 元数据的连接器返回 `fallbackToToken`，由上层决定是
 * 改走 provider 侧授权还是让用户手填令牌；绝不猜端点。
 */

import { CODES } from '../../provider/errors.js'
import {
  buildAuthorizeUrl,
  discoverAuthorizationServer,
  discoverProtectedResource,
  exchangeCode,
  generateState,
  pkcePair,
  registerClient,
  type AuthorizationServerMetadata,
  type TokenResponse,
} from '../../core/oauth-flow.js'
import type { OAuthSessionStore } from '../../core/oauth-session.js'
import { messageOf } from '../../core/util.js'
import type { LoggerLike, PlainObject } from '../../types/common.js'

export interface StandardOAuthDeps {
  providerId: string
  oauthSessions: OAuthSessionStore | null
  redirectUri: string | null
  logger?: LoggerLike
  fetchImpl?: typeof globalThis.fetch
}

export interface StandardOAuthTarget {
  id: string
  displayName: string
  url: string
}

export interface StandardOAuthStart {
  ok: true
  sessionId: string
  authorizeUrl: string
  interval: number
  resource: string
  scope: string
  message: string
}

export interface StandardOAuthStartFailure {
  ok: false
  code: string
  message: string
  fallbackToToken: boolean
}

export type StandardOAuthStartResult = StandardOAuthStart | StandardOAuthStartFailure
export type StandardOAuthPollResult =
  | { done: false; state: 'pending' | 'exchanging'; message?: string }
  | { done: true; success: true; tokens: TokenResponse; sessionId: string }
  | { done: true; success: false; expired: boolean; state: string; message: string }

const DISCOVERY_TIMEOUT_MS = 8_000
const CLIENT_NAME = 'DeepSeek Harness - dsh-bazaar'

function isAuthorizationMetadata(value: unknown): value is AuthorizationServerMetadata {
  if (value === null || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return typeof record.tokenEndpoint === 'string' && record.tokenEndpoint !== ''
}

/**
 * 发起一次标准 OAuth。
 *
 * `oauthSessions` 与回调地址是硬前提：缺任何一个都只能退回手动令牌，不能
 * 编一个本机拿不到 code 的链接。
 */
export async function beginStandardOAuth(
  item: StandardOAuthTarget,
  deps: StandardOAuthDeps,
): Promise<StandardOAuthStartResult> {
  const sessions = deps.oauthSessions
  const redirectUri = deps.redirectUri
  if (sessions === null || redirectUri === null || redirectUri === '') {
    return {
      ok: false,
      code: CODES.OAUTH_DISCOVERY,
      message: '本机 OAuth 回调未就绪（缺少 oauthSessions 或 redirectUri），无法发起浏览器授权。',
      fallbackToToken: true,
    }
  }

  let resource: string
  let issuer: string
  let scope: string
  try {
    const protectedResource = await discoverProtectedResource(item.url, {
      timeoutMs: DISCOVERY_TIMEOUT_MS,
      fetchImpl: deps.fetchImpl,
    })
    resource = protectedResource.resource
    issuer = protectedResource.authorizationServers[0] ?? ''
    scope = protectedResource.scopesSupported.join(' ')
    if (issuer === '') throw new Error('授权元数据没有 authorization_servers')
  } catch (error) {
    return {
      ok: false,
      code: CODES.OAUTH_DISCOVERY,
      message:
        '该连接器没有公开可用的 MCP OAuth 发现端点：' +
        messageOf(error) +
        '。可以改用手动令牌连接。',
      fallbackToToken: true,
    }
  }

  let metadata: AuthorizationServerMetadata
  try {
    metadata = await discoverAuthorizationServer(issuer, {
      timeoutMs: DISCOVERY_TIMEOUT_MS,
      fetchImpl: deps.fetchImpl,
    })
  } catch (error) {
    return {
      ok: false,
      code: CODES.OAUTH_DISCOVERY,
      message: '无法发现授权服务器：' + messageOf(error) + '。可以改用手动令牌连接。',
      fallbackToToken: true,
    }
  }
  if (metadata.registrationEndpoint === null) {
    return {
      ok: false,
      code: CODES.OAUTH_DISCOVERY,
      message: '该授权服务器没有动态客户端注册端点，本机无法自动申请客户端；请改用手动令牌连接。',
      fallbackToToken: true,
    }
  }
  if (
    metadata.codeChallengeMethodsSupported.length > 0 &&
    metadata.codeChallengeMethodsSupported.includes('S256') === false
  ) {
    return {
      ok: false,
      code: CODES.OAUTH_DISCOVERY,
      message: '该授权服务器不支持 PKCE S256，本机无法安全发起授权。',
      fallbackToToken: true,
    }
  }

  let client: { clientId: string; clientSecret: string | null }
  try {
    client = await registerClient({
      registrationEndpoint: metadata.registrationEndpoint,
      redirectUri,
      clientName: CLIENT_NAME,
      options: { timeoutMs: DISCOVERY_TIMEOUT_MS, fetchImpl: deps.fetchImpl },
    })
  } catch (error) {
    return {
      ok: false,
      code: CODES.OAUTH_DISCOVERY,
      message: '客户端注册失败：' + messageOf(error) + '。可以改用手动令牌连接。',
      fallbackToToken: true,
    }
  }

  const state = generateState()
  const pkce = pkcePair()
  let authorizeUrl: string
  try {
    authorizeUrl = buildAuthorizeUrl({
      metadata,
      clientId: client.clientId,
      redirectUri,
      state,
      challenge: pkce.challenge,
      resource,
      scope,
    })
  } catch (error) {
    return {
      ok: false,
      code: CODES.OAUTH_DISCOVERY,
      message: '生成授权链接失败：' + messageOf(error),
      fallbackToToken: true,
    }
  }

  sessions.create({
    providerId: deps.providerId,
    connectorId: item.id,
    state,
    flow: 'auth-code',
    verifier: pkce.verifier,
    clientId: client.clientId,
    clientSecret: client.clientSecret,
    redirectUri,
    authorizeUrl,
    resource,
    scope,
    serverMetadata: metadata as unknown as PlainObject,
  })

  deps.logger?.info?.('[doubao] 已发起标准 MCP OAuth：%s', item.displayName)
  return {
    ok: true,
    sessionId: state,
    authorizeUrl,
    interval: 2,
    resource,
    scope,
    message: '已打开标准 MCP OAuth 授权页，授权完成后会自动换取令牌并挂载。',
  }
}

/**
 * 轮询标准 OAuth 会话。
 *
 * 只有 `code-received` 会真正花掉一次授权码；调用方拿到 tokens 后必须先落
 * 凭据、再挂载，最后才 `complete`，否则会出现「令牌没存但会话已完成」。
 */
export async function pollStandardOAuth(
  sessionId: string,
  deps: StandardOAuthDeps,
): Promise<StandardOAuthPollResult> {
  const sessions = deps.oauthSessions
  if (sessions === null) {
    return {
      done: true,
      success: false,
      expired: true,
      state: 'aborted',
      message: '授权会话表不可用',
    }
  }
  const session = sessions.get(sessionId)
  if (session === undefined) {
    return {
      done: true,
      success: false,
      expired: true,
      state: 'aborted',
      message: '授权流程已中断（宿主重启过或已超时），请重新发起',
    }
  }
  if (session.status === 'pending') return { done: false, state: 'pending' }
  if (session.status === 'failed') {
    return {
      done: true,
      success: false,
      expired: false,
      state: 'failed',
      message: session.error ?? '授权失败',
    }
  }
  if (session.status === 'granted') {
    return { done: true, success: true, tokens: session.tokens as TokenResponse, sessionId }
  }
  if (session.status !== 'code-received') {
    return { done: false, state: 'exchanging', message: '授权状态未知，继续等待' }
  }

  const metadata = session.serverMetadata
  if (isAuthorizationMetadata(metadata) === false) {
    return {
      done: true,
      success: false,
      expired: false,
      state: 'failed',
      message: '授权会话缺少令牌端点，无法换取令牌',
    }
  }
  try {
    const tokens = await exchangeCode({
      metadata,
      clientId: session.clientId ?? '',
      clientSecret: session.clientSecret,
      code: session.code ?? '',
      redirectUri: session.redirectUri ?? '',
      verifier: session.verifier ?? '',
      resource: session.resource ?? undefined,
      options: { fetchImpl: deps.fetchImpl },
    })
    return { done: true, success: true, tokens, sessionId }
  } catch (error) {
    return {
      done: true,
      success: false,
      expired: false,
      state: 'failed',
      message: '换取令牌失败：' + messageOf(error),
    }
  }
}
