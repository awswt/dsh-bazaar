/**
 * provider 契约（apiVersion 1）的两段校验：声明面 + 行为面。
 *
 * 校验全部在登记之前完成，确保注册表里不留半成品条目。
 * 纯函数、不碰磁盘、不碰网络。
 */
import type { FailEnvelope, PlainObject } from '../types/common.js'
import { CODES, fail } from './errors.js'

/** 本版唯一合法的契约版本。 */
export const API_VERSION = 1 as const

/** providerId 白名单：小写字母开头，仅小写字母 / 数字 / 连字符，总长 <= 32。 */
export const PROVIDER_ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/

/** 动作名白名单：驼峰标识符，以小写字母开头。 */
export const ACTION_NAME_PATTERN = /^[a-z][a-zA-Z0-9]{0,31}$/

/** 五个能力域；数组顺序即界面区块与错误码表的固定顺序。 */
export const CAPABILITY_DOMAINS = Object.freeze([
  'expertMarket',
  'skillMarket',
  'memoryMarket',
  'connectorMarket',
  'account',
] as const)

export type CapabilityDomain = (typeof CAPABILITY_DOMAINS)[number]

/** 各域必需方法 = apiVersion 1 的公开 ABI。 */
export const REQUIRED_METHODS = Object.freeze({
  expertMarket: Object.freeze(['listExperts', 'getExpert'] as const),
  skillMarket: Object.freeze(['listSkills', 'installSkill'] as const),
  memoryMarket: Object.freeze(['listMemorySkills', 'searchMemory'] as const),
  connectorMarket: Object.freeze(['listConnectors', 'getConnector', 'connectorAction'] as const),
  account: Object.freeze(['listAccounts', 'accountAction'] as const),
})

/** 连接器条目的状态词表（apiVersion 1 公开取值）。 */
export const CONNECTOR_STATE_KEYS = Object.freeze([
  'connectable',
  'needs-config',
  'authorizing',
  'connected',
  'session-disabled',
  'external',
  'unsupported',
] as const)

export type ConnectorStateKey = (typeof CONNECTOR_STATE_KEYS)[number]

/** listConnectors({ status }) 的合法取值：七个状态键 + enabled / disabled。 */
export const CONNECTOR_STATUS_FILTERS = Object.freeze([
  ...CONNECTOR_STATE_KEYS,
  'enabled',
  'disabled',
] as const)

export type ConnectorStatusFilter = (typeof CONNECTOR_STATUS_FILTERS)[number]

/** 连接器域的十二个动作（apiVersion 1 公开动作面唯一源）。 */
export const CONNECTOR_ACTIONS = Object.freeze([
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
  'refresh',
] as const)

export type ConnectorAction = (typeof CONNECTOR_ACTIONS)[number]

/** 账号域的六个动作（唯一源）。 */
export const ACCOUNT_ACTIONS = Object.freeze([
  'list',
  'login',
  'poll',
  'cancel',
  'refresh',
  'remove',
] as const)

export type AccountAction = (typeof ACCOUNT_ACTIONS)[number]

/** 声明面必填字段。 */
export const REQUIRED_DECLARATION_FIELDS = Object.freeze([
  'id',
  'displayName',
  'capabilities',
] as const)

export type ProviderCapabilities = Record<CapabilityDomain, boolean>

export type DomainMethod = (params: PlainObject) => unknown | Promise<unknown>
export type ProviderCustomAction = (params: PlainObject) => unknown | Promise<unknown>

export interface ExpertMarketImpl {
  listExperts: DomainMethod
  getExpert: DomainMethod
  [key: string]: unknown
}

export interface SkillMarketImpl {
  listSkills: DomainMethod
  installSkill: DomainMethod
  [key: string]: unknown
}

export interface MemoryMarketImpl {
  listMemorySkills: DomainMethod
  searchMemory: DomainMethod
  [key: string]: unknown
}

export interface ConnectorMarketImpl {
  listConnectors: DomainMethod
  getConnector: DomainMethod
  connectorAction: DomainMethod
  [key: string]: unknown
}

export interface AccountDomainImpl {
  listAccounts: DomainMethod
  accountAction: DomainMethod
  [key: string]: unknown
}

export interface ProviderImpl {
  expertMarket?: ExpertMarketImpl
  skillMarket?: SkillMarketImpl
  memoryMarket?: MemoryMarketImpl
  connectorMarket?: ConnectorMarketImpl
  account?: AccountDomainImpl
  [key: string]: unknown
}

export interface ProviderDeclaration {
  apiVersion: typeof API_VERSION
  id: string
  displayName: string
  capabilities: ProviderCapabilities
  icon?: string
  allowHosts?: string[]
  allowInsecureLoopback?: boolean
  credentialRef?: string
  actions?: Record<string, ProviderCustomAction>
}

export interface ProviderDeclarationProjection {
  apiVersion: typeof API_VERSION
  id: string
  displayName: string
  capabilities: ProviderCapabilities
  icon?: string
  allowHosts?: string[]
  allowInsecureLoopback?: boolean
  credentialRef?: string
  actions?: string[]
}

export interface ProviderRecord extends ProviderDeclaration {
  impl: ProviderImpl
}

export interface ProviderContractInput {
  apiVersion: number
  id: string
  displayName: string
  capabilities: Partial<ProviderCapabilities>
  icon?: string
  allowHosts?: string[]
  allowInsecureLoopback?: boolean
  credentialRef?: string
  actions?: Record<string, ProviderCustomAction>
  impl?: ProviderImpl
}

export type ValidateContractResult = { ok: true; record: ProviderRecord } | FailEnvelope

function isPlainObject(value: unknown): value is PlainObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isCapabilityDomain(key: string): key is CapabilityDomain {
  return (CAPABILITY_DOMAINS as readonly string[]).includes(key)
}

const OPTIONAL_SHAPES: Record<string, (value: unknown) => boolean> = {
  icon(value) {
    return typeof value === 'string' && value.length > 0
  },
  allowHosts(value) {
    return (
      Array.isArray(value) && value.every((host) => typeof host === 'string' && host.length > 0)
    )
  },
  allowInsecureLoopback(value) {
    return typeof value === 'boolean'
  },
  credentialRef(value) {
    return typeof value === 'string' && value.length > 0
  },
  actions(value) {
    if (!isPlainObject(value)) return false
    return Object.entries(value).every(
      (entry) => ACTION_NAME_PATTERN.test(entry[0]) && typeof entry[1] === 'function',
    )
  },
}

/** 归一化能力声明：未声明 / undefined 统一成 false，得到五键齐全的布尔表。 */
export function normalizeCapabilities(
  capabilities: Partial<Record<string, unknown>> | null | undefined,
): ProviderCapabilities {
  const out = {} as ProviderCapabilities
  for (const domain of CAPABILITY_DOMAINS) {
    out[domain] = capabilities?.[domain] === true
  }
  return out
}

/** 某域是否声明为 true。域入口的准入判定只用这一个函数。 */
export function declaresDomain(
  record: { capabilities?: Partial<Record<string, boolean>> } | null | undefined,
  domain: string,
): boolean {
  if (!isCapabilityDomain(domain)) return false
  return record?.capabilities?.[domain] === true
}

/** 契约承诺的方法面：已声明域 x 该域的必需方法。 */
export function methodSurface(
  record: { capabilities?: Partial<Record<string, boolean>> } | null | undefined,
): Partial<Record<CapabilityDomain, string[]>> {
  const surface: Partial<Record<CapabilityDomain, string[]>> = {}
  for (const domain of CAPABILITY_DOMAINS) {
    if (declaresDomain(record, domain)) {
      surface[domain] = [...REQUIRED_METHODS[domain]]
    }
  }
  return surface
}

type DeclarationOutcome = { ok?: undefined; declaration: ProviderDeclaration } | FailEnvelope

function validateDeclaration(candidate: unknown): DeclarationOutcome {
  if (!isPlainObject(candidate)) {
    return fail(
      CODES.PARAM_INVALID,
      'provider 契约必须是一个普通对象，收到 ' +
        (Array.isArray(candidate) ? 'array' : typeof candidate),
      { field: 'contract' },
    )
  }

  if (candidate.apiVersion !== API_VERSION) {
    return fail(
      CODES.PROVIDER_API_VERSION,
      'provider 契约的 apiVersion 必须是整数 ' +
        API_VERSION +
        '，收到 ' +
        JSON.stringify(candidate.apiVersion ?? null),
      { apiVersion: candidate.apiVersion ?? null, expected: API_VERSION },
    )
  }

  for (const field of REQUIRED_DECLARATION_FIELDS) {
    const value = candidate[field]
    const missing =
      field === 'id'
        ? value === undefined || value === null
        : value === undefined || value === null || value === ''
    if (missing) {
      return fail(CODES.PARAM_INVALID, 'provider 声明缺少必填字段 ' + field, { field })
    }
  }

  if (typeof candidate.id !== 'string' || !PROVIDER_ID_PATTERN.test(candidate.id)) {
    return fail(
      CODES.PROVIDER_INVALID_ID,
      'providerId 必须匹配 ^[a-z][a-z0-9-]{0,31}$，收到 ' + JSON.stringify(candidate.id),
      {
        id: candidate.id,
        field: 'id',
        pattern: PROVIDER_ID_PATTERN.source,
      },
    )
  }

  if (typeof candidate.displayName !== 'string') {
    return fail(
      CODES.PARAM_INVALID,
      'provider 声明的 displayName 必须是字符串，收到 ' + typeof candidate.displayName,
      { field: 'displayName' },
    )
  }

  if (!isPlainObject(candidate.capabilities)) {
    return fail(
      CODES.PARAM_INVALID,
      'provider 声明的 capabilities 必须是对象，收到 ' +
        (Array.isArray(candidate.capabilities) ? 'array' : typeof candidate.capabilities),
      { field: 'capabilities' },
    )
  }

  for (const [key, value] of Object.entries(candidate.capabilities)) {
    if (!isCapabilityDomain(key)) {
      return fail(
        CODES.PARAM_INVALID,
        'provider 声明了未知能力键 ' + key + '，可用键：' + CAPABILITY_DOMAINS.join(', '),
        { field: 'capabilities.' + key, allowed: [...CAPABILITY_DOMAINS] },
      )
    }
    if (typeof value !== 'boolean') {
      return fail(
        CODES.PARAM_INVALID,
        'capabilities.' + key + ' 必须是布尔值，收到 ' + JSON.stringify(value),
        { field: 'capabilities.' + key },
      )
    }
  }

  for (const [field, shape] of Object.entries(OPTIONAL_SHAPES)) {
    if (candidate[field] === undefined) continue
    if (!shape(candidate[field])) {
      return fail(CODES.PARAM_INVALID, 'provider 声明的可选字段 ' + field + ' 形状不合法', {
        field,
      })
    }
  }

  const declaration: ProviderDeclaration = {
    apiVersion: API_VERSION,
    id: candidate.id,
    displayName: candidate.displayName,
    capabilities: normalizeCapabilities(candidate.capabilities),
  }
  if (typeof candidate.icon === 'string') declaration.icon = candidate.icon
  if (Array.isArray(candidate.allowHosts)) {
    declaration.allowHosts = (candidate.allowHosts as string[]).slice()
  }
  if (typeof candidate.allowInsecureLoopback === 'boolean') {
    declaration.allowInsecureLoopback = candidate.allowInsecureLoopback
  }
  if (typeof candidate.credentialRef === 'string') {
    declaration.credentialRef = candidate.credentialRef
  }
  if (isPlainObject(candidate.actions)) {
    declaration.actions = candidate.actions as Record<string, ProviderCustomAction>
  }
  return { declaration }
}

type BehaviourOutcome = { ok?: undefined; impl: ProviderImpl } | FailEnvelope

function validateBehaviour(declaration: ProviderDeclaration, impl: unknown): BehaviourOutcome {
  const declared = CAPABILITY_DOMAINS.filter((domain) => declaration.capabilities[domain])
  if (declared.length === 0) return { impl: isPlainObject(impl) ? { ...impl } : {} }

  if (!isPlainObject(impl)) {
    return fail(
      CODES.PROVIDER_IMPL_MISSING,
      'provider ' + declaration.id + ' 声明了 ' + declared.join(', ') + '，但未提供 impl 对象',
      { providerId: declaration.id, domains: declared.slice() },
    )
  }

  for (const domain of declared) {
    const methods = impl[domain]
    if (!isPlainObject(methods)) {
      return fail(
        CODES.PROVIDER_IMPL_MISSING,
        'provider ' + declaration.id + ' 声明了 ' + domain + '，但 impl 缺少该域的方法对象',
        { providerId: declaration.id, domain, missing: [...REQUIRED_METHODS[domain]] },
      )
    }
    for (const method of REQUIRED_METHODS[domain]) {
      if (typeof methods[method] !== 'function') {
        const given =
          method in methods
            ? methods[method] === null
              ? 'null'
              : typeof methods[method]
            : 'undefined'
        return fail(
          CODES.PROVIDER_IMPL_MISSING,
          'provider ' +
            declaration.id +
            ' 的 ' +
            domain +
            '.' +
            method +
            ' 必须是函数，收到 ' +
            given,
          { providerId: declaration.id, domain, method },
        )
      }
    }
  }

  return { impl: impl as ProviderImpl }
}

/** 完整契约校验：两段都通过才产出可登记的 record。 */
export function validateContract(candidate: unknown): ValidateContractResult {
  const declaration = validateDeclaration(candidate)
  if (declaration.ok === false) return declaration

  const rawImpl = isPlainObject(candidate) ? candidate.impl : undefined
  const behaviour = validateBehaviour(declaration.declaration, rawImpl)
  if (behaviour.ok === false) return behaviour

  return { ok: true, record: { ...declaration.declaration, impl: behaviour.impl } }
}

/** record 的声明面投影（不含 impl，actions 只投影键名）。 */
export function declarationOf(record: ProviderDeclaration): ProviderDeclarationProjection {
  const declaration: ProviderDeclarationProjection = {
    apiVersion: record.apiVersion,
    id: record.id,
    displayName: record.displayName,
    capabilities: { ...record.capabilities },
  }
  if (record.icon !== undefined) declaration.icon = record.icon
  if (record.allowHosts !== undefined) declaration.allowHosts = [...record.allowHosts]
  if (record.allowInsecureLoopback !== undefined) {
    declaration.allowInsecureLoopback = record.allowInsecureLoopback
  }
  if (record.credentialRef !== undefined) declaration.credentialRef = record.credentialRef
  if (record.actions !== undefined) declaration.actions = Object.keys(record.actions).sort()
  return declaration
}
