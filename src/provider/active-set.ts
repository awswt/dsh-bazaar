/**
 * 「当前 provider 集合」的唯一取值口。
 * 面板、模型工具、斜杠命令、HTTP 路由四条入口共用此判定。
 */
import type { FailEnvelope, OkEnvelope } from '../types/common.js'
import type { ProviderDeclarationProjection } from './contract.js'
import { CODES, fail, ok, unknownProviderFailure } from './errors.js'
import { assertProviderId } from './paths.js'
import type { ProviderPreferences } from './preferences.js'
import type { ProviderRegistry } from './registry.js'

export interface ActiveSetSessionAdapter {
  readActive?: (sessionId: string) => Promise<string[] | undefined> | string[] | undefined
  writeActive?: (
    sessionId: string,
    ids: string[],
  ) => Promise<OkEnvelope | FailEnvelope | undefined> | OkEnvelope | FailEnvelope | undefined
}

export interface DefaultProviderNotice {
  code: string
  providerId: string
  fallback: string | undefined
  message: string
}

export interface ActiveProviderSetOptions {
  defaultProvider?: string
  session?: ActiveSetSessionAdapter
  onNotice?: (notice: DefaultProviderNotice) => void
  preferences?: Pick<ProviderPreferences, 'isEnabled' | 'filterEnabled' | 'disabledIds'>
}

export interface DescribedProviderItem extends ProviderDeclarationProjection {
  active: boolean
  enabled: boolean
  storedActive: boolean
}

export interface DescribedProvidersResult {
  items: DescribedProviderItem[]
  activeProviders: string[]
  storedActiveProviders: string[]
  disabledProviders: string[]
  defaultProvider: string
  initialized: boolean
}

export interface ActiveProviderSet {
  activeFor: (sessionId: unknown) => Promise<string[]>
  trackedSessions: () => string[]
  setActive: (
    sessionId: unknown,
    providerIds: unknown,
  ) => Promise<OkEnvelope<{ sessionId: string; activeProviders: string[] }> | FailEnvelope>
  clearProvider: (
    providerId: unknown,
  ) => Promise<OkEnvelope<{ providerId: string; cleared: string[] }> | FailEnvelope>
  resolveProvider: (
    sessionId: unknown,
    explicitProvider?: unknown,
  ) => Promise<OkEnvelope<{ providerId: string; source: 'argument' | 'session' }> | FailEnvelope>
  describeProviders: (sessionId?: unknown) => Promise<OkEnvelope<DescribedProvidersResult>>
}

function noticeMessage(defaultProvider: string, fallback: string | undefined): string {
  const tail =
    fallback === undefined
      ? '，且注册表为空：请先注册一个 provider'
      : '，已回落为首个已注册的 ' + fallback + '（按注册顺序）；请修正 defaultProvider'
  return '默认专家库 ' + JSON.stringify(defaultProvider) + ' 未注册' + tail
}

export function createActiveProviderSet(
  registry: ProviderRegistry,
  options: ActiveProviderSetOptions = {},
): ActiveProviderSet {
  const defaultProvider = typeof options.defaultProvider === 'string' ? options.defaultProvider : ''
  const onNotice = typeof options.onNotice === 'function' ? options.onNotice : undefined
  const preferences = options.preferences
  const memory = new Map<string, string[]>()
  const seen = new Set<string>()

  const read =
    typeof options.session?.readActive === 'function'
      ? options.session.readActive
      : async (sessionId: string) => memory.get(sessionId)

  const write =
    typeof options.session?.writeActive === 'function'
      ? options.session.writeActive
      : async (sessionId: string, ids: string[]) => {
          memory.set(sessionId, ids.slice())
          return ok({ activeProviders: ids.slice() })
        }

  function firstRegistered(): string | undefined {
    const ids = registry.ids()
    return ids.length === 0 ? undefined : ids[0]
  }

  function emitNotice(notice: DefaultProviderNotice): void {
    if (onNotice === undefined) return
    try {
      onNotice(notice)
    } catch {
      // 提示失败不改变集合判定。
    }
  }

  async function storedActiveFor(sessionId: unknown): Promise<string[]> {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return []
    seen.add(sessionId)
    const stored = await read(sessionId)
    if (Array.isArray(stored)) {
      return stored.filter((id): id is string => typeof id === 'string')
    }
    if (defaultProvider === '') return []
    const admitted = assertProviderId(defaultProvider)
    if (admitted.ok === false) {
      const fallback = firstRegistered()
      emitNotice({
        code: CODES.PROVIDER_INVALID_ID,
        providerId: defaultProvider,
        fallback,
        message: noticeMessage(defaultProvider, fallback),
      })
      return fallback === undefined ? [] : [fallback]
    }
    if (registry.getRecord(defaultProvider) === undefined) {
      const fallback = firstRegistered()
      emitNotice({
        code: CODES.PROVIDER_UNKNOWN,
        providerId: defaultProvider,
        fallback,
        message: noticeMessage(defaultProvider, fallback),
      })
      return fallback === undefined ? [] : [fallback]
    }
    return [defaultProvider]
  }

  async function activeFor(sessionId: unknown): Promise<string[]> {
    const stored = await storedActiveFor(sessionId)
    if (preferences === undefined || typeof preferences.filterEnabled !== 'function') return stored
    try {
      return await preferences.filterEnabled(stored)
    } catch {
      return stored
    }
  }

  function trackedSessions(): string[] {
    return Array.from(seen)
  }

  return {
    activeFor,
    trackedSessions,

    async setActive(sessionId, providerIds) {
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        return fail(CODES.PARAM_INVALID, '写入活跃集必须带 sessionId', { field: 'sessionId' })
      }
      seen.add(sessionId)
      if (Array.isArray(providerIds) === false) {
        return fail(CODES.PARAM_INVALID, 'activeProviders 必须是字符串数组', {
          field: 'activeProviders',
        })
      }
      const next: string[] = []
      for (const [index, id] of providerIds.entries()) {
        const admitted = assertProviderId(id)
        if (admitted.ok === false) {
          return fail(admitted.code, 'activeProviders[' + index + '] 非法：' + admitted.message, {
            field: 'activeProviders[' + index + ']',
          })
        }
        if (registry.getRecord(admitted.id) === undefined) {
          return unknownProviderFailure(admitted.id, registry.ids(), {
            subject: 'activeProviders[' + index + '] = ' + JSON.stringify(admitted.id),
            list: false,
            details: { field: 'activeProviders[' + index + ']' },
          })
        }
        if (
          preferences !== undefined &&
          typeof preferences.isEnabled === 'function' &&
          (await preferences.isEnabled(admitted.id)) !== true
        ) {
          return fail(
            CODES.PROVIDER_DISABLED,
            'provider ' + admitted.id + ' 已在设置页全局禁用：先在设置页启用，再在本会话选择它',
            {
              providerId: admitted.id,
              field: 'activeProviders[' + index + ']',
              disabled: true,
            },
          )
        }
        if (next.includes(admitted.id) === false) next.push(admitted.id)
      }
      const written = await write(sessionId, next)
      if (written === undefined || written.ok === false) {
        if (written !== undefined && written.ok === false) return written
        return fail(CODES.PARAM_INVALID, '活跃集写入未返回结果', { sessionId })
      }
      return ok({ sessionId, activeProviders: next })
    },

    async clearProvider(providerId) {
      if (typeof providerId !== 'string' || providerId.length === 0) {
        return fail(CODES.PARAM_INVALID, '清除活跃集必须带 providerId', { field: 'providerId' })
      }
      const cleared: string[] = []
      for (const sessionId of trackedSessions()) {
        const current = await storedActiveFor(sessionId)
        if (current.includes(providerId) === false) continue
        await write(
          sessionId,
          current.filter((id) => id !== providerId),
        )
        cleared.push(sessionId)
      }
      return ok({ providerId, cleared })
    },

    async resolveProvider(sessionId, explicitProvider) {
      if (explicitProvider !== undefined && explicitProvider !== null && explicitProvider !== '') {
        const admitted = assertProviderId(explicitProvider)
        if (admitted.ok === false) return admitted
        if (registry.getRecord(admitted.id) === undefined) {
          return unknownProviderFailure(admitted.id, registry.ids(), { hint: true })
        }
        if (
          preferences !== undefined &&
          typeof preferences.isEnabled === 'function' &&
          (await preferences.isEnabled(admitted.id)) !== true
        ) {
          return fail(
            CODES.PROVIDER_DISABLED,
            'provider ' +
              JSON.stringify(admitted.id) +
              ' 已在设置页全局禁用（请先在设置页启用它，再指定该库）',
            { providerId: admitted.id, disabled: true },
          )
        }
        return ok({ providerId: admitted.id, source: 'argument' as const })
      }
      const activeList = await activeFor(sessionId)
      if (activeList.length === 0) {
        return fail(
          CODES.PROVIDER_REQUIRED,
          '尚未选择专家库：请在会话面板勾选一家库，或调用时传 provider 参数（providers 动作可列举当前集合）',
          { activeProviders: [], registered: registry.ids() },
        )
      }
      if (activeList.length > 1) {
        return fail(
          CODES.PROVIDER_REQUIRED,
          '当前会话有 ' + activeList.length + ' 个活跃专家库，无法代为选择：请传 provider 参数',
          { activeProviders: activeList.slice(), registered: registry.ids() },
        )
      }
      const single = activeList[0] as string
      return ok({ providerId: single, source: 'session' as const })
    },

    async describeProviders(sessionId) {
      const rawStored =
        typeof sessionId === 'string' && sessionId.length > 0 ? await read(sessionId) : undefined
      const storedList = await storedActiveFor(sessionId)
      const activeList = await activeFor(sessionId)
      let disabledList: string[] = []
      if (preferences !== undefined && typeof preferences.disabledIds === 'function') {
        try {
          disabledList = await preferences.disabledIds()
        } catch {
          disabledList = []
        }
      }
      return ok({
        items: registry.list().map((provider) => {
          const enabled = disabledList.includes(provider.id) === false
          return {
            ...provider,
            active: activeList.includes(provider.id),
            enabled,
            storedActive: storedList.includes(provider.id),
          }
        }),
        activeProviders: activeList.slice(),
        storedActiveProviders: storedList.slice(),
        disabledProviders: disabledList.slice(),
        defaultProvider,
        initialized: Array.isArray(rawStored),
      })
    },
  }
}
