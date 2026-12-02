/**
 * 单个 provider 的只读状态（设置页用）：凭据名/是否已配置、缓存目录用量、是否会话活跃。
 */
import fsPromises from 'node:fs/promises'
import path from 'node:path'

import type { FailEnvelope, OkEnvelope, PlainObject } from '../types/common.js'
import { type ProviderRecord, declarationOf } from './contract.js'
import { ok, unknownProviderFailure } from './errors.js'
import {
  type ProviderLayoutResult,
  assertProviderId,
  providerLayout,
  resolveCredentialName,
} from './paths.js'
import type { ProviderRegistry } from './registry.js'

const MAX_CACHE_ENTRIES = 5000
const MAX_CACHE_DEPTH = 4

export interface CredentialDescription {
  mode?: string
  configured?: boolean
  source?: string
  writable?: boolean
  last4?: string
  hint?: string
  preview?: string
  note?: string
}

export interface StatusFsLike {
  readdir: (
    dir: string,
    options: { withFileTypes: true },
  ) => Promise<Array<{ name: string; isDirectory: () => boolean; isFile: () => boolean }>>
  stat: (target: string) => Promise<{ size: number }>
  rm: (target: string, options?: { recursive?: boolean; force?: boolean }) => Promise<void>
}

export interface ProviderStatusDeps {
  registry: ProviderRegistry
  describeCredential: (
    providerId: string,
    record: ProviderRecord,
  ) => Promise<CredentialDescription> | CredentialDescription
  layoutOf: (providerId: string) => ProviderLayoutResult
  activeOf?: (sessionId: string) => Promise<string[]> | string[]
  fs?: StatusFsLike
}

export interface TreeCount {
  entries: number
  bytes: number
  truncated: boolean
}

export interface ProviderStatusService {
  describe: (providerId: unknown, sessionId?: unknown) => Promise<OkEnvelope | FailEnvelope>
  clearCache: (providerId: unknown) => Promise<OkEnvelope | FailEnvelope>
  _internals: {
    maskCredential: (info: CredentialDescription | null | undefined) => string
    countTree: (root: string, fsImpl: StatusFsLike) => Promise<TreeCount>
  }
}

function unknownProvider(registry: ProviderRegistry, providerId: unknown): FailEnvelope {
  return unknownProviderFailure(providerId, registry.ids())
}

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code
    return typeof code === 'string' ? code : undefined
  }
  return undefined
}

/** 掩码只由允许回显的尾部片段构造；绝不截断明文令牌。 */
export function maskCredential(info: CredentialDescription | null | undefined): string {
  if (info === undefined || info === null || info.configured !== true) return ''
  const tail =
    typeof info.last4 === 'string'
      ? info.last4
      : typeof info.hint === 'string'
        ? info.hint
        : typeof info.preview === 'string'
          ? info.preview
          : ''
  const visible = tail.replace(/[^0-9A-Za-z]/g, '').slice(-4)
  return visible === '' ? '••••••' : '••••' + visible
}

async function countTree(root: string, fsImpl: StatusFsLike): Promise<TreeCount> {
  let entries = 0
  let bytes = 0
  let truncated = false
  async function walk(dir: string, depth: number): Promise<void> {
    let dirents
    try {
      dirents = await fsImpl.readdir(dir, { withFileTypes: true })
    } catch (error) {
      if (errorCodeOf(error) === 'ENOENT') return
      throw error
    }
    for (const dirent of dirents) {
      if (entries >= MAX_CACHE_ENTRIES) {
        truncated = true
        return
      }
      entries += 1
      const target = path.join(dir, dirent.name)
      if (dirent.isDirectory()) {
        if (depth < MAX_CACHE_DEPTH) await walk(target, depth + 1)
        continue
      }
      if (dirent.isFile()) {
        try {
          const stat = await fsImpl.stat(target)
          bytes += Number(stat.size) || 0
        } catch {
          // 并发删除不计大小。
        }
      }
    }
  }
  await walk(root, 0)
  return { entries, bytes, truncated }
}

export function createProviderStatus(deps: ProviderStatusDeps): ProviderStatusService {
  const registry = deps.registry
  const describeCredential = deps.describeCredential
  const layoutOf = deps.layoutOf
  const activeOf = deps.activeOf
  const fsImpl: StatusFsLike = deps.fs ?? fsPromises

  async function cacheOf(providerId: string): Promise<OkEnvelope | FailEnvelope> {
    const layout = layoutOf(providerId)
    if (layout.ok === false) return layout
    const counted = await countTree(layout.cache, fsImpl)
    return ok({
      dir: layout.cache,
      entries: counted.entries,
      bytes: counted.bytes,
      truncated: counted.truncated,
    })
  }

  async function credentialOf(record: ProviderRecord): Promise<OkEnvelope | FailEnvelope> {
    const resolved = resolveCredentialName({
      providerId: record.id,
      credentialRef: record.credentialRef,
      knownProviderIds: registry.ids(),
    })
    if (resolved.ok === false) return resolved
    let described: CredentialDescription | undefined
    try {
      described = await describeCredential(record.id, record)
    } catch (error) {
      const msg =
        error instanceof Error
          ? error.message
          : typeof error === 'object' && error !== null && 'message' in error
            ? String((error as PlainObject).message)
            : String(error)
      described = { mode: 'unknown', configured: false, source: 'unavailable', note: msg }
    }
    const info: CredentialDescription =
      described !== null && typeof described === 'object' ? described : {}
    return ok({
      name: resolved.name,
      derived: resolved.derived,
      mode: typeof info.mode === 'string' ? info.mode : 'unknown',
      configured: info.configured === true,
      source: typeof info.source === 'string' ? info.source : 'unknown',
      writable: info.writable === true,
      masked: maskCredential(info),
      note: typeof info.note === 'string' ? info.note : undefined,
    })
  }

  async function describe(
    providerId: unknown,
    sessionId?: unknown,
  ): Promise<OkEnvelope | FailEnvelope> {
    const admitted = assertProviderId(providerId)
    if (admitted.ok === false) return admitted
    const record = registry.getRecord(admitted.id)
    if (record === undefined) return unknownProvider(registry, admitted.id)

    const credential = await credentialOf(record)
    if (credential.ok === false) return credential
    const cache = await cacheOf(admitted.id)
    if (cache.ok === false) return cache

    let active: boolean | null = null
    if (typeof activeOf === 'function' && typeof sessionId === 'string' && sessionId !== '') {
      try {
        const ids = await activeOf(sessionId)
        active = Array.isArray(ids) ? ids.includes(admitted.id) : null
      } catch {
        active = null
      }
    }

    return ok({
      provider: { ...declarationOf(record), active: active === true },
      credential,
      cache,
    })
  }

  async function clearCache(providerId: unknown): Promise<OkEnvelope | FailEnvelope> {
    const admitted = assertProviderId(providerId)
    if (admitted.ok === false) return admitted
    const record = registry.getRecord(admitted.id)
    if (record === undefined) return unknownProvider(registry, admitted.id)
    const layout = layoutOf(admitted.id)
    if (layout.ok === false) return layout

    let dirents
    try {
      dirents = await fsImpl.readdir(layout.cache, { withFileTypes: true })
    } catch (error) {
      if (errorCodeOf(error) === 'ENOENT') {
        return ok({ dir: layout.cache, removedEntries: 0, existed: false })
      }
      throw error
    }
    let removedEntries = 0
    for (const dirent of dirents) {
      const target = path.join(layout.cache, dirent.name)
      await fsImpl.rm(target, { recursive: true, force: true })
      removedEntries += 1
    }
    return ok({ dir: layout.cache, removedEntries, existed: true })
  }

  return {
    describe,
    clearCache,
    _internals: { maskCredential, countTree },
  }
}

/** 缓存目录推导入口。 */
export function providerLayoutOf(dataDir: string): (providerId: string) => ProviderLayoutResult {
  return function layoutOf(providerId: string) {
    return providerLayout(dataDir, providerId)
  }
}
