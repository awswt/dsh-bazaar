/**
 * provider 注册表：register / unregister / list / get 四方法构成集合全部读写口。
 * 写路径串行化；对外只给声明面投影（declarationOf），编排层经内部口 getRecord 取 impl。
 */
import type { FailEnvelope, OkEnvelope } from '../types/common.js'
import {
  type CapabilityDomain,
  type ProviderDeclarationProjection,
  type ProviderRecord,
  declarationOf,
  validateContract,
} from './contract.js'
import { CODES, fail, ok, unknownProviderFailure } from './errors.js'

export interface RegistrySessionAdapter {
  clearProvider: (providerId: string) => Promise<OkEnvelope | FailEnvelope | undefined>
}

export type RegistryChangeEvent =
  | { type: 'registered'; providerId: string; provider: ProviderDeclarationProjection }
  | { type: 'unregistered'; providerId: string }

export interface ProviderRegistryOptions {
  session?: RegistrySessionAdapter
  onChange?: (event: RegistryChangeEvent) => void
}

export interface ProviderRegistry {
  register: (
    candidate: unknown,
  ) => Promise<OkEnvelope<{ provider: ProviderDeclarationProjection }> | FailEnvelope>
  unregister: (providerId: unknown) => Promise<OkEnvelope<{ providerId: string }> | FailEnvelope>
  list: () => ProviderDeclarationProjection[]
  get: (
    providerId: unknown,
  ) => OkEnvelope<{ provider: ProviderDeclarationProjection }> | FailEnvelope
  getRecord: (providerId: unknown) => ProviderRecord | undefined
  ids: () => string[]
  declares: (
    providerId: unknown,
    domain: CapabilityDomain | string,
  ) => { ok: true; declared: boolean } | FailEnvelope
}

function unknownFailure(providerId: unknown): FailEnvelope {
  return unknownProviderFailure(providerId ?? null)
}

export function createProviderRegistry(options?: ProviderRegistryOptions): ProviderRegistry {
  const session = options?.session
  const onChange = typeof options?.onChange === 'function' ? options.onChange : undefined

  const records = new Map<string, ProviderRecord>()
  let chain: Promise<void> = Promise.resolve()

  function enqueue<T>(task: () => T | Promise<T>): Promise<T> {
    const next = chain.then(task, task)
    chain = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  function notify(event: RegistryChangeEvent): void {
    if (onChange === undefined) return
    try {
      onChange(event)
    } catch {
      // 通知失败不回滚。
    }
  }

  return {
    async register(candidate) {
      const validated = validateContract(candidate)
      if (validated.ok === false) return validated
      return enqueue(() => {
        const record = validated.record
        if (records.has(record.id)) {
          return fail(
            CODES.PROVIDER_DUPLICATE,
            'provider ' + record.id + ' 已注册，重复注册被拒绝（如需替换实现请先注销）',
            { providerId: record.id },
          )
        }
        records.set(record.id, record)
        const provider = declarationOf(record)
        notify({ type: 'registered', providerId: record.id, provider })
        return ok({ provider })
      })
    },

    async unregister(providerId) {
      return enqueue(async () => {
        if (typeof providerId !== 'string' || records.has(providerId) === false) {
          return unknownFailure(providerId)
        }
        if (session === undefined || typeof session.clearProvider !== 'function') {
          return fail(
            CODES.PARAM_INVALID,
            '注册表未接线会话写入口，注销会留下悬空的会话分区，已拒绝（构造时传 options.session）',
            { providerId, field: 'session' },
          )
        }
        const cleared = await session.clearProvider(providerId)
        if (cleared === undefined || cleared.ok === false) {
          if (cleared !== undefined && cleared.ok === false) return cleared
          return fail(CODES.PARAM_INVALID, 'provider ' + providerId + ' 的会话分区清除未返回结果', {
            providerId,
          })
        }
        records.delete(providerId)
        notify({ type: 'unregistered', providerId })
        return ok({ providerId })
      })
    },

    list() {
      const out: ProviderDeclarationProjection[] = []
      for (const record of records.values()) out.push(declarationOf(record))
      return out
    },

    get(providerId) {
      const record = typeof providerId === 'string' ? records.get(providerId) : undefined
      if (record === undefined) return unknownFailure(providerId)
      return ok({ provider: declarationOf(record) })
    },

    getRecord(providerId) {
      return typeof providerId === 'string' ? records.get(providerId) : undefined
    },

    ids() {
      return Array.from(records.keys())
    },

    declares(providerId, domain) {
      const record = typeof providerId === 'string' ? records.get(providerId) : undefined
      if (record === undefined) return unknownFailure(providerId)
      const cap = (record.capabilities as Record<string, boolean | undefined>)[domain]
      return { ok: true, declared: cap === true }
    },
  }
}
