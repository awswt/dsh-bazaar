/**
 * Provider 的全局启用/禁用偏好：设置页「Provider 栏」开关的唯一落点。
 *
 * 纪律：缺省即启用；只记显式 false；原子替换 + 串行写；只碰 <dataDir>/preferences.json。
 */
import fsPromises from 'node:fs/promises'
import path from 'node:path'

import type { FailEnvelope, OkEnvelope } from '../types/common.js'
import { renameWithRetry } from '../core/util.js'
import { CODES, fail, ok } from './errors.js'
import { assertProviderId } from './paths.js'

const SCHEMA_VERSION = 1
const FILE_NAME = 'preferences.json'

export interface PreferencesFsLike {
  mkdir: (dir: string, options?: { recursive?: boolean }) => Promise<unknown>
  readFile: (file: string, encoding: BufferEncoding) => Promise<string>
  writeFile: (
    file: string,
    data: string,
    options?: { encoding?: BufferEncoding; mode?: number },
  ) => Promise<unknown>
  rename?: (from: string, to: string) => Promise<void>
}

export interface PreferencesState {
  schemaVersion: number
  enabled: Record<string, false>
  updatedAt: string
}

export interface ProviderPreferencesDeps {
  dataDir?: string
  fs?: PreferencesFsLike
}

export interface ProviderPreferences {
  readonly file: string
  isEnabled: (providerId: unknown) => Promise<boolean>
  disabledIds: () => Promise<string[]>
  filterEnabled: (ids: unknown) => Promise<string[]>
  setEnabled: (
    providerId: unknown,
    enabled: unknown,
  ) => Promise<OkEnvelope<{ providerId: string; enabled: boolean }> | FailEnvelope>
  _internals: {
    normalize: (value: unknown) => PreferencesState
    SCHEMA_VERSION: number
  }
}

function nowIso(): string {
  return new Date().toISOString()
}

async function writeAtomic(
  fsImpl: PreferencesFsLike,
  file: string,
  value: PreferencesState,
): Promise<void> {
  await fsImpl.mkdir(path.dirname(file), { recursive: true })
  const temp = file + '.tmp-' + String(process.pid) + '-' + Date.now().toString(36)
  await fsImpl.writeFile(temp, JSON.stringify(value, null, 2) + '\n', {
    encoding: 'utf8',
    mode: 0o600,
  })
  await renameWithRetry(temp, file, {
    rename: typeof fsImpl.rename === 'function' ? fsImpl.rename : undefined,
  })
}

function normalize(value: unknown): PreferencesState {
  const source =
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {}
  const raw =
    source.enabled !== null && typeof source.enabled === 'object'
      ? (source.enabled as Record<string, unknown>)
      : {}
  const enabled: Record<string, false> = {}
  for (const [id, flag] of Object.entries(raw)) {
    if (flag !== false) continue
    if (assertProviderId(id).ok !== true) continue
    enabled[id] = false
  }
  return {
    schemaVersion: SCHEMA_VERSION,
    enabled,
    updatedAt: typeof source.updatedAt === 'string' ? source.updatedAt : nowIso(),
  }
}

export function createProviderPreferences(deps?: ProviderPreferencesDeps): ProviderPreferences {
  const dataDir = typeof deps?.dataDir === 'string' ? deps.dataDir.trim() : ''
  const fsImpl: PreferencesFsLike = deps?.fs ?? fsPromises
  const file = dataDir === '' ? '' : path.join(dataDir, FILE_NAME)
  let cache: PreferencesState | null = null
  let chain: Promise<void> = Promise.resolve()

  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = chain.then(task, task)
    chain = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  async function load(): Promise<PreferencesState> {
    if (cache !== null) return cache
    if (file === '') {
      cache = normalize(undefined)
      return cache
    }
    let raw: unknown
    try {
      raw = JSON.parse(await fsImpl.readFile(file, 'utf8'))
    } catch {
      raw = undefined
    }
    cache = normalize(raw)
    return cache
  }

  async function persist(state: PreferencesState): Promise<void> {
    if (file === '') return
    await writeAtomic(fsImpl, file, state)
  }

  return {
    file,

    async isEnabled(providerId) {
      const admitted = assertProviderId(providerId)
      if (admitted.ok === false) return false
      const state = await load()
      return state.enabled[admitted.id] !== false
    },

    async disabledIds() {
      const state = await load()
      return Object.keys(state.enabled)
    },

    async filterEnabled(ids) {
      const list = Array.isArray(ids) ? ids : []
      const state = await load()
      return list.filter(
        (id): id is string => typeof id === 'string' && state.enabled[id] !== false,
      )
    },

    async setEnabled(providerId, enabled) {
      const admitted = assertProviderId(providerId)
      if (admitted.ok === false) return admitted
      if (typeof enabled !== 'boolean') {
        return fail(CODES.PARAM_INVALID, 'enabled 必须是布尔值', {
          field: 'enabled',
          providerId: admitted.id,
        })
      }
      return enqueue(async () => {
        const state = await load()
        const next: PreferencesState = {
          schemaVersion: SCHEMA_VERSION,
          enabled: { ...state.enabled },
          updatedAt: nowIso(),
        }
        if (enabled === true) delete next.enabled[admitted.id]
        else next.enabled[admitted.id] = false
        await persist(next)
        cache = next
        return ok({ providerId: admitted.id, enabled })
      })
    },

    _internals: { normalize, SCHEMA_VERSION },
  }
}
