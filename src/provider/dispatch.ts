/**
 * 域入口判定：每个域动作进入实现之前，唯一一道「先查声明、再取契约承诺过的方法」。
 */
import type { FailEnvelope, OkEnvelope, PlainObject } from '../types/common.js'
import {
  CAPABILITY_DOMAINS,
  type CapabilityDomain,
  type DomainMethod,
  type ProviderRecord,
  declaresDomain,
  methodSurface,
} from './contract.js'
import { CODES, fail, isFailure, ok, toEnvelope, unknownProviderFailure } from './errors.js'
import type { ProviderRegistry } from './registry.js'

export interface DomainDispatchRequest {
  domain: string
  method: string
  providerId?: string
  params?: PlainObject
}

export interface DomainDispatcherOptions {
  resolveActive?: () => string[]
}

export interface DomainDispatcher {
  check: (
    request: unknown,
  ) => OkEnvelope<{ providerId: string; domain: CapabilityDomain; method: string }> | FailEnvelope
  call: (request: unknown) => Promise<OkEnvelope | FailEnvelope>
  available: (providerId: unknown, domain: string) => boolean
}

function providerRequiredMessage(hint?: unknown): string {
  const prefix = hint === undefined || hint === null ? '' : String(hint) + '；'
  return (
    '必须指定 provider：' +
    prefix +
    '先在会话面板勾选专家库，或调用时传 provider 参数（providers 动作可列举当前集合）'
  )
}

function isPlainObject(value: unknown): value is PlainObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isCapabilityDomain(value: string): value is CapabilityDomain {
  return (CAPABILITY_DOMAINS as readonly string[]).includes(value)
}

type ResolvedTarget =
  | {
      ok: true
      record: ProviderRecord
      providerId: string
      domain: CapabilityDomain
      method: string
      params: PlainObject
    }
  | FailEnvelope

export function createDomainDispatcher(
  registry: ProviderRegistry,
  options?: DomainDispatcherOptions,
): DomainDispatcher {
  const resolveActive =
    typeof options?.resolveActive === 'function' ? options.resolveActive : () => []

  function resolveTarget(request: unknown): ResolvedTarget {
    if (!isPlainObject(request)) {
      return fail(CODES.PARAM_INVALID, '域入口必须接收一个请求对象', { field: 'request' })
    }
    const domain = request.domain
    if (typeof domain !== 'string' || !isCapabilityDomain(domain)) {
      return fail(
        CODES.PARAM_INVALID,
        '未知能力域 ' +
          JSON.stringify(domain ?? null) +
          '，可用域：' +
          CAPABILITY_DOMAINS.join(', '),
        { field: 'domain', domain: domain ?? null, allowed: [...CAPABILITY_DOMAINS] },
      )
    }
    if (typeof request.method !== 'string' || request.method.length === 0) {
      return fail(CODES.PARAM_INVALID, '域方法名必须是非空字符串', {
        field: 'method',
        domain,
      })
    }

    const active = resolveActive()
    const activeList = Array.isArray(active) ? active : []
    const providerId = request.providerId ?? (activeList.length === 1 ? activeList[0] : undefined)
    if (typeof providerId !== 'string' || providerId.length === 0) {
      const hint =
        activeList.length === 0
          ? '当前会话未选择任何专家库'
          : '当前会话有 ' + activeList.length + ' 个活跃库，无法代为选择'
      return fail(CODES.PROVIDER_REQUIRED, providerRequiredMessage(hint), {
        field: 'providerId',
        activeProviders: activeList.slice(),
      })
    }

    const record = registry.getRecord(providerId)
    if (record === undefined) {
      return unknownProviderFailure(providerId, registry.ids(), { list: false })
    }

    if (declaresDomain(record, domain) === false) {
      const declared = CAPABILITY_DOMAINS.filter((key) => record.capabilities?.[key] === true)
      return fail(
        CODES.CAPABILITY_UNDECLARED,
        'provider ' +
          providerId +
          ' 未声明能力域 ' +
          domain +
          (declared.length === 0
            ? '（该库没有任何已声明域）'
            : '，它声明的域：' + declared.join(', ')),
        { providerId, domain, declared },
      )
    }

    const promised = methodSurface(record)[domain] ?? []
    if (promised.includes(request.method) === false) {
      return fail(
        CODES.PARAM_INVALID,
        '方法 ' +
          domain +
          '.' +
          request.method +
          ' 不在 apiVersion 1 的契约承诺范围内，可用方法：' +
          promised.join(', '),
        { providerId, field: 'method', domain, allowed: promised.slice() },
      )
    }

    const params = request.params
    if (params !== undefined && params !== null && !isPlainObject(params)) {
      return fail(CODES.PARAM_INVALID, '域方法入参必须是普通对象（契约规定单对象入参）', {
        providerId,
        field: 'params',
      })
    }

    return {
      ok: true,
      record,
      providerId,
      domain,
      method: request.method,
      params: params ?? {},
    }
  }

  return {
    check(request) {
      const target = resolveTarget(request)
      if (target.ok === false) return target
      return ok({ providerId: target.providerId, domain: target.domain, method: target.method })
    },

    async call(request) {
      const target = resolveTarget(request)
      if (target.ok === false) return target
      const context = {
        providerId: target.providerId,
        domain: target.domain,
        method: target.method,
      }
      const domainImpl = target.record.impl[target.domain] as Record<string, DomainMethod>
      const implementation = domainImpl[target.method] as DomainMethod
      let outcome: unknown
      try {
        outcome = await implementation(target.params)
      } catch (error) {
        return toEnvelope(error, context)
      }
      if (isFailure(outcome)) return outcome
      if (
        outcome !== undefined &&
        outcome !== null &&
        typeof outcome === 'object' &&
        (outcome as PlainObject).ok === true
      ) {
        return outcome as OkEnvelope
      }
      return ok(outcome)
    },

    available(providerId, domain) {
      const record = registry.getRecord(providerId)
      if (record === undefined) return false
      return declaresDomain(record, domain)
    },
  }
}
