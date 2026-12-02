/**
 * providerId 准入判定、路径隔离拼装与凭据名推导。
 *
 * 纯函数：只算路径，绝不 mkdir、绝不读写磁盘。
 */
import path from 'node:path'

import type { FailEnvelope } from '../types/common.js'
import { PROVIDER_ID_PATTERN } from './contract.js'
import { CODES, fail } from './errors.js'

/** bazaar 数据目录下承载各 provider 的子目录名。 */
export const PROVIDERS_DIR_NAME = 'providers'

export type AssertProviderIdResult = { ok: true; id: string } | FailEnvelope
export type PathResult = { ok: true; path: string } | FailEnvelope
export type CredentialNameResult = { ok: true; name: string } | FailEnvelope
export type ResolvedCredentialNameResult =
  | { ok: true; name: string; derived: boolean }
  | FailEnvelope

export interface ResolveCredentialNameInput {
  providerId?: unknown
  credentialRef?: unknown
  knownProviderIds?: readonly string[]
}

export interface ProviderLayoutSuccess {
  ok: true
  providerId: string
  root: string
  accounts: string
  vault: string
  cache: string
  connectorsFile: string
}

export type ProviderLayoutResult = ProviderLayoutSuccess | FailEnvelope

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

/** 白名单判定：与 validateContract 用同一个 pattern。 */
export function assertProviderId(id: unknown): AssertProviderIdResult {
  if (typeof id !== 'string' || !PROVIDER_ID_PATTERN.test(id)) {
    return fail(
      CODES.PROVIDER_INVALID_ID,
      'providerId 必须匹配 ^[a-z][a-z0-9-]{0,31}$，收到 ' + JSON.stringify(id ?? null),
      { id: id ?? null, field: 'id', pattern: PROVIDER_ID_PATTERN.source },
    )
  }
  return { ok: true, id }
}

/** bazaar 数据目录下的 providers 根目录。 */
export function providersRoot(bazaarDir: unknown): PathResult {
  if (!isNonEmptyString(bazaarDir)) {
    return fail(CODES.PARAM_INVALID, 'bazaar 数据目录必须是非空字符串路径', { field: 'bazaarDir' })
  }
  return { ok: true, path: path.resolve(bazaarDir, PROVIDERS_DIR_NAME) }
}

/** 目录拼装第二道防线：先过白名单，再验落点仍在该 provider 自己的子树内。 */
export function safeJoin(
  bazaarDir: unknown,
  providerId: unknown,
  ...segments: unknown[]
): PathResult {
  const root = providersRoot(bazaarDir)
  if (root.ok === false) return root

  const admission = assertProviderId(providerId)
  if (admission.ok === false) return admission

  const typedSegments: string[] = []
  for (const [index, segment] of segments.entries()) {
    if (typeof segment !== 'string') {
      return fail(CODES.PARAM_INVALID, 'provider 路径片段必须是字符串', {
        providerId,
        field: 'segments[' + index + ']',
      })
    }
    typedSegments.push(segment)
  }

  const anchor = path.resolve(root.path, admission.id)
  const target = path.resolve(anchor, ...typedSegments)
  const inside = target === anchor || target.startsWith(anchor + path.sep)
  if (!inside) {
    return fail(CODES.PARAM_INVALID, 'provider 路径拼装越出该 provider 自己的目录，已拒绝', {
      providerId: admission.id,
      field: 'segments',
      escaped: true,
      segments: segments.length,
    })
  }

  return { ok: true, path: target }
}

/** provider 自己的数据目录：<base>/providers/<id>。 */
export function providerDir(bazaarDir: unknown, providerId: unknown): PathResult {
  return safeJoin(bazaarDir, providerId)
}

/** 凭据名恒由 providerId 推导：BAZAAR_<UPPER_SNAKE(id)>_TOKEN。 */
export function credentialNameFor(providerId: unknown): CredentialNameResult {
  const admitted = assertProviderId(providerId)
  if (admitted.ok === false) return admitted
  return { ok: true, name: 'BAZAAR_' + admitted.id.toUpperCase().replace(/-/g, '_') + '_TOKEN' }
}

/** 反查一个凭据名在已知集合里属于哪个 provider。 */
export function ownedProviderIdOf(
  credentialName: unknown,
  knownProviderIds: unknown,
): string | undefined {
  if (typeof credentialName !== 'string' || Array.isArray(knownProviderIds) === false) {
    return undefined
  }
  for (const id of knownProviderIds) {
    const derived = credentialNameFor(id)
    if (derived.ok === true && derived.name === credentialName) return String(id)
  }
  return undefined
}

/** 解析该 provider 实际使用的凭据名：credentialRef 覆盖优先，拒绝跨库读取。 */
export function resolveCredentialName(
  input: ResolveCredentialNameInput | null | undefined,
): ResolvedCredentialNameResult {
  const providerId = input?.providerId
  const admitted = assertProviderId(providerId)
  if (admitted.ok === false) return admitted

  const derived = credentialNameFor(admitted.id)
  if (derived.ok === false) return derived

  const ref = input?.credentialRef
  if (ref === undefined || ref === null || ref === '') {
    return { ok: true, name: derived.name, derived: true }
  }
  if (typeof ref !== 'string' || /^BAZAAR_[A-Z0-9_]+_TOKEN$/.test(ref) === false) {
    return fail(
      CODES.PARAM_INVALID,
      'credentialRef 必须是形如 BAZAAR_<NAME>_TOKEN 的凭据名，收到 ' + JSON.stringify(ref),
      {
        providerId: admitted.id,
        field: 'credentialRef',
      },
    )
  }

  const known = Array.isArray(input?.knownProviderIds) ? input.knownProviderIds : []
  const owner = ownedProviderIdOf(ref, known)
  if (owner !== undefined && owner !== admitted.id) {
    return fail(
      CODES.PARAM_INVALID,
      '凭据名 ' +
        ref +
        ' 属于 provider ' +
        owner +
        '，请求方是 ' +
        admitted.id +
        '，跨 provider 读取凭据被拒绝',
      {
        providerId: admitted.id,
        field: 'credentialRef',
        credentialRef: ref,
        ownerProviderId: owner,
      },
    )
  }
  return { ok: true, name: ref, derived: false }
}

/** provider 的四个落点：账号库、凭据库、缓存、连接器 store（绝不 mkdir）。 */
export function providerLayout(bazaarDir: unknown, providerId: unknown): ProviderLayoutResult {
  const root = providerDir(bazaarDir, providerId)
  if (root.ok === false) return root
  return {
    ok: true,
    providerId: String(providerId),
    root: root.path,
    accounts: path.join(root.path, 'accounts'),
    vault: path.join(root.path, 'vault'),
    cache: path.join(root.path, 'cache'),
    connectorsFile: path.join(root.path, 'connectors.json'),
  }
}
