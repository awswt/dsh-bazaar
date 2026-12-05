/**
 * 跨 provider 的分组返回层：按 providerId 拆组、逐组调用、故障隔离、外层补 providerId 与 qualifiedName。
 */
import type { FailEnvelope, OkEnvelope, PlainObject } from '../types/common.js'
import type { ActiveProviderSet } from './active-set.js'
import {
  CONNECTOR_STATUS_FILTERS,
  type ProviderCapabilities,
  type ProviderRecord,
} from './contract.js'
import type { DomainDispatcher } from './dispatch.js'
import { CODES, fail, ok, unknownProviderFailure } from './errors.js'
import { assertProviderId } from './paths.js'
import type { ProviderRegistry } from './registry.js'

const MAX_PAGE_SIZE = 100

export interface DomainViewsDeps {
  registry: ProviderRegistry
  active: ActiveProviderSet
  dispatcher: DomainDispatcher
}

export interface DomainGroupItem extends PlainObject {
  providerId: string
  qualifiedName?: string
}

export interface DomainGroup {
  providerId: string
  displayName: string
  capabilities: ProviderCapabilities
  status: 'ok' | 'undeclared' | 'error'
  code?: string
  message?: string
  items: DomainGroupItem[]
  total: number
  matchedTotal: number
  hasMore: boolean
  source?: unknown
  stale?: unknown
  warning?: unknown
  sources?: PlainObject
  own?: DomainGroupItem[]
  pending?: unknown[]
  summary?: unknown
}

export interface DomainViews {
  listExperts: (params?: PlainObject) => Promise<OkEnvelope | FailEnvelope>
  getExpert: (params?: PlainObject) => Promise<OkEnvelope | FailEnvelope>
  listSkills: (params?: PlainObject) => Promise<OkEnvelope | FailEnvelope>
  searchMemory: (params?: PlainObject) => Promise<OkEnvelope | FailEnvelope>
  installSkill: (params?: PlainObject) => Promise<OkEnvelope | FailEnvelope>
  listConnectors: (params?: PlainObject) => Promise<OkEnvelope | FailEnvelope>
  getConnector: (params?: PlainObject) => Promise<OkEnvelope | FailEnvelope>
  connectorAction: (params?: PlainObject) => Promise<OkEnvelope | FailEnvelope>
  listAccounts: (params?: PlainObject) => Promise<OkEnvelope | FailEnvelope>
  accountAction: (params?: PlainObject) => Promise<OkEnvelope | FailEnvelope>
  _internals: {
    targetGroups: (
      sessionId: unknown,
      providers: unknown,
    ) => Promise<{ ok: true; items: ProviderRecord[] } | FailEnvelope>
    groupOf: (
      record: ProviderRecord,
      outcome: OkEnvelope | FailEnvelope,
      decorateItem: (item: PlainObject) => DomainGroupItem,
    ) => DomainGroup
    qualify: (groups: DomainGroup[]) => DomainGroup[]
    filterConnectors: (items: PlainObject[], query: string, status: string) => PlainObject[]
    connectorStatusOf: (item: PlainObject | null | undefined) => string
  }
}

function positiveInt(
  value: unknown,
  field: string,
): { ok: true; value: number | undefined } | FailEnvelope {
  if (value === undefined || value === null || value === '') return { ok: true, value: undefined }
  const number = Number(value)
  if (Number.isInteger(number) === false || number < 1) {
    return fail(
      CODES.PARAM_INVALID,
      field + ' 必须是大于 0 的整数（收到 ' + JSON.stringify(value) + '）',
      { field },
    )
  }
  return { ok: true, value: number }
}

function pageOptions(
  params: PlainObject,
): { ok: true; page: number; pageSize: number | undefined } | FailEnvelope {
  const page = positiveInt(params.page, 'page')
  if (page.ok === false) return page
  const pageSize = positiveInt(params.pageSize, 'pageSize')
  if (pageSize.ok === false) return pageSize
  return {
    ok: true,
    page: page.value ?? 1,
    pageSize: pageSize.value === undefined ? undefined : Math.min(pageSize.value, MAX_PAGE_SIZE),
  }
}

function unknownProvider(registry: ProviderRegistry, providerId: unknown): FailEnvelope {
  return unknownProviderFailure(providerId, registry.ids(), { hint: true })
}

export function createDomainViews(deps: DomainViewsDeps): DomainViews {
  const registry = deps.registry
  const active = deps.active
  const dispatcher = deps.dispatcher

  async function targetGroups(
    sessionId: unknown,
    providers: unknown,
  ): Promise<{ ok: true; items: ProviderRecord[] } | FailEnvelope> {
    if (Array.isArray(providers) && providers.length > 0) {
      const records: ProviderRecord[] = []
      for (let index = 0; index < providers.length; index += 1) {
        const id: unknown = providers[index]
        const admitted = assertProviderId(id)
        if (admitted.ok === false) {
          return fail(admitted.code, 'providers[' + index + '] 非法：' + admitted.message, {
            field: 'providers[' + index + ']',
            providerId: id,
          })
        }
        const record = registry.getRecord(admitted.id)
        if (record === undefined) return unknownProvider(registry, admitted.id)
        records.push(record)
      }
      return ok(records)
    }
    const ids = await active.activeFor(sessionId)
    const records: ProviderRecord[] = []
    for (const id of ids) {
      const record = registry.getRecord(id)
      if (record !== undefined) records.push(record)
    }
    return ok(records)
  }

  function undeclared(code: string): boolean {
    return code === CODES.CAPABILITY_UNDECLARED
  }

  function groupOf(
    record: ProviderRecord,
    outcome: OkEnvelope | FailEnvelope,
    decorateItem: (item: PlainObject) => DomainGroupItem,
  ): DomainGroup {
    const base = {
      providerId: record.id,
      displayName: record.displayName,
      capabilities: record.capabilities,
    }
    if (outcome.ok === false) {
      return {
        ...base,
        status: undeclared(outcome.code) ? 'undeclared' : 'error',
        code: outcome.code,
        message: outcome.message,
        items: [],
        total: 0,
        matchedTotal: 0,
        hasMore: false,
      }
    }
    const rawItems = Array.isArray(outcome.items) ? (outcome.items as PlainObject[]) : []
    const items = rawItems.map(decorateItem)
    const total = Number.isFinite(Number(outcome.total)) ? Number(outcome.total) : items.length
    const matchedTotal = Number.isFinite(Number(outcome.matchedTotal))
      ? Number(outcome.matchedTotal)
      : total
    return {
      ...base,
      status: 'ok',
      items,
      total,
      matchedTotal,
      hasMore: Boolean(outcome.hasMore),
      source: outcome.source,
      stale: outcome.stale,
      warning: outcome.warning,
    }
  }

  function qualify(groups: DomainGroup[]): DomainGroup[] {
    const seen = new Map<string, string[]>()
    const displayOf = (item: DomainGroupItem): string => {
      if (typeof item.displayName === 'string' && item.displayName !== '') return item.displayName
      if (typeof item.nickname === 'string' && item.nickname !== '') return item.nickname
      if (typeof item.name === 'string' && item.name !== '') return item.name
      if (typeof item.id === 'string' && item.id !== '') return item.id
      if (typeof item.accountId === 'string' && item.accountId !== '') return item.accountId
      return ''
    }
    for (const group of groups) {
      for (const item of group.items) {
        const name = displayOf(item)
        let owners = seen.get(name)
        if (owners === undefined) {
          owners = []
          seen.set(name, owners)
        }
        owners.push(group.providerId)
      }
    }
    for (const group of groups) {
      for (const item of group.items) {
        const name = displayOf(item)
        const owners = seen.get(name) ?? []
        item.qualifiedName = owners.length > 1 ? group.displayName + ' · ' + name : name
      }
    }
    return groups
  }

  function flatten(groups: DomainGroup[]): DomainGroupItem[] {
    const items: DomainGroupItem[] = []
    for (const group of groups) {
      for (const item of group.items) items.push(item)
    }
    return items
  }

  async function listExperts(params: PlainObject = {}): Promise<OkEnvelope | FailEnvelope> {
    const paging = pageOptions(params)
    if (paging.ok === false) return paging
    const targets = await targetGroups(params.sessionId, params.providers)
    if (targets.ok === false) return targets

    const groups: DomainGroup[] = await Promise.all(
      targets.items.map(async (record) => {
        const outcome = await dispatcher.call({
          domain: 'expertMarket',
          method: 'listExperts',
          providerId: record.id,
          params: {
            query: typeof params.query === 'string' ? params.query : '',
            categoryId: params.categoryId,
            page: paging.page,
            pageSize: paging.pageSize,
          },
        })
        return groupOf(record, outcome, (item) => ({ ...item, providerId: record.id }))
      }),
    )
    qualify(groups)
    return ok({
      groups,
      items: flatten(groups),
      activeProviders: groups.map((group) => group.providerId),
      page: paging.page,
      pageSize: paging.pageSize,
    })
  }

  async function getExpert(params: PlainObject = {}): Promise<OkEnvelope | FailEnvelope> {
    const providerId = typeof params.providerId === 'string' ? params.providerId.trim() : ''
    if (providerId === '') {
      return fail(
        CODES.PROVIDER_REQUIRED,
        '专家详情必须带 providerId：同一 id 在不同库里可能是两个专家，请先选库（providers 动作可列举当前集合）',
        { field: 'providerId', registered: registry.ids() },
      )
    }
    const id = typeof params.id === 'string' ? params.id.trim() : ''
    if (id === '') return fail(CODES.PARAM_INVALID, '专家详情必须带 id', { field: 'id' })
    const admitted = assertProviderId(providerId)
    if (admitted.ok === false) return admitted
    const record = registry.getRecord(providerId)
    if (record === undefined) return unknownProvider(registry, providerId)

    const outcome = await dispatcher.call({
      domain: 'expertMarket',
      method: 'getExpert',
      providerId,
      params: { id },
    })
    if (outcome.ok === false) return outcome
    const item = outcome.item
    if (item === null || typeof item !== 'object') {
      return fail(
        CODES.EXPERT_NOT_FOUND,
        'provider ' + providerId + ' 没有返回专家 ' + JSON.stringify(id),
        { providerId, id },
      )
    }
    const itemRecord = item as PlainObject
    const displayName =
      typeof itemRecord.displayName === 'string' && itemRecord.displayName !== ''
        ? itemRecord.displayName
        : String(itemRecord.id ?? '')
    return ok({
      item: {
        ...itemRecord,
        providerId,
        providerDisplayName: record.displayName,
        displayName,
        qualifiedName: displayName,
      },
    })
  }

  async function collectSkillGroup(
    record: ProviderRecord,
    params: { query: unknown; page: number; pageSize: number | undefined },
  ): Promise<DomainGroup> {
    const sources: Record<string, PlainObject> = {}
    const items: DomainGroupItem[] = []
    const failures: FailEnvelope[] = []

    const market = await dispatcher.call({
      domain: 'skillMarket',
      method: 'listSkills',
      providerId: record.id,
      params: { query: params.query, page: params.page, pageSize: params.pageSize },
    })
    if (market.ok === false) {
      sources.skillMarket = {
        status: undeclared(market.code) ? 'undeclared' : 'unavailable',
        code: market.code,
        message: market.message,
      }
      failures.push(market)
    } else {
      sources.skillMarket = { status: 'ok', total: Number(market.total ?? 0) }
      const rawItems = Array.isArray(market.items) ? (market.items as PlainObject[]) : []
      for (const item of rawItems) {
        items.push({ ...item, providerId: record.id, source: 'skillMarket' })
      }
    }

    const usable = Object.values(sources).some((source) => source.status === 'ok')
    let status: 'ok' | 'undeclared' | 'error' = 'ok'
    let code: string | undefined
    let message: string | undefined
    if (usable === false) {
      const declaredButFailing = failures.find((failure) => undeclared(failure.code) === false)
      if (declaredButFailing === undefined) {
        status = 'undeclared'
        code = CODES.CAPABILITY_UNDECLARED
        message = 'provider ' + record.id + ' 未声明技能市场'
      } else {
        status = 'error'
        code = declaredButFailing.code
        message = declaredButFailing.message
      }
    }

    const marketTotal =
      sources.skillMarket?.status === 'ok'
        ? Number(sources.skillMarket.total ?? items.length)
        : items.length
    const hasMore =
      market.ok === true && market.hasMore === true
        ? true
        : (params.page ?? 1) * (params.pageSize ?? 24) < marketTotal

    return {
      providerId: record.id,
      displayName: record.displayName,
      capabilities: record.capabilities,
      status,
      code,
      message,
      sources,
      items,
      total: items.length,
      matchedTotal: marketTotal,
      hasMore,
    }
  }

  async function listSkills(params: PlainObject = {}): Promise<OkEnvelope | FailEnvelope> {
    const paging = pageOptions(params)
    if (paging.ok === false) return paging
    const targets = await targetGroups(params.sessionId, params.providers)
    if (targets.ok === false) return targets
    const groups: DomainGroup[] = await Promise.all(
      targets.items.map((record) =>
        collectSkillGroup(record, {
          query: params.query ?? '',
          page: paging.page,
          pageSize: paging.pageSize,
        }),
      ),
    )
    return ok({
      groups,
      items: flatten(groups),
      activeProviders: groups.map((group) => group.providerId),
      page: paging.page,
      pageSize: paging.pageSize,
    })
  }

  async function searchMemory(params: PlainObject = {}): Promise<OkEnvelope | FailEnvelope> {
    const providerId = typeof params.providerId === 'string' ? params.providerId.trim() : ''
    const query = typeof params.query === 'string' ? params.query.trim() : ''
    if (query === '') {
      return fail(CODES.PARAM_INVALID, 'searchMemory 需要 query', { field: 'query' })
    }
    const resolved =
      providerId === ''
        ? await active.resolveProvider(params.sessionId, undefined)
        : await active.resolveProvider(params.sessionId, providerId)
    if (resolved.ok === false) return resolved
    return dispatcher.call({
      domain: 'memoryMarket',
      method: 'searchMemory',
      providerId: resolved.providerId,
      params: { query, limit: params.limit },
    })
  }

  async function installSkill(params: PlainObject = {}): Promise<OkEnvelope | FailEnvelope> {
    const providerId = typeof params.providerId === 'string' ? params.providerId.trim() : ''
    if (providerId === '') {
      return fail(
        CODES.PROVIDER_REQUIRED,
        '安装技能必须带 providerId（技能归属按库记录，冲突检测依赖它）',
        { field: 'providerId', registered: registry.ids() },
      )
    }
    const admitted = assertProviderId(providerId)
    if (admitted.ok === false) return admitted
    if (registry.getRecord(providerId) === undefined) return unknownProvider(registry, providerId)
    const skillId = typeof params.skillId === 'string' ? params.skillId.trim() : ''
    if (skillId === '') {
      return fail(CODES.PARAM_INVALID, 'installSkill 需要 skillId', { field: 'skillId' })
    }
    return dispatcher.call({
      domain: 'skillMarket',
      method: 'installSkill',
      providerId,
      params: {
        skillId,
        force: params.force === true,
        workspace: params.workspace,
        ...(typeof params.skillsRootDir === 'string' && params.skillsRootDir.trim() !== ''
          ? { skillsRootDir: params.skillsRootDir.trim() }
          : {}),
      },
    })
  }

  function connectorStatusOf(item: PlainObject | null | undefined): string {
    const key = typeof item?.stateKey === 'string' ? item.stateKey : ''
    if (key !== '') return key
    const legacy = typeof item?.state === 'string' ? item.state : ''
    return legacy
  }

  function filterConnectors(items: PlainObject[], query: string, status: string): PlainObject[] {
    if (query === '' && status === '') return items
    return items.filter((item) => {
      if (query !== '') {
        const text = [
          item.id,
          item.name,
          item.displayName,
          item.vendor,
          item.summary,
          item.category,
          ...(Array.isArray(item.tags) ? item.tags : []),
        ]
          .filter((value): value is string => typeof value === 'string')
          .join(' ')
          .toLowerCase()
        if (text.includes(query) === false) return false
      }
      if (status !== '') {
        if (status === 'enabled') return item.enabled !== false
        if (status === 'disabled') return item.enabled === false
        if (connectorStatusOf(item) !== status) return false
      }
      return true
    })
  }

  async function listConnectors(params: PlainObject = {}): Promise<OkEnvelope | FailEnvelope> {
    const paging = pageOptions(params)
    if (paging.ok === false) return paging
    const targets = await targetGroups(params.sessionId, params.providers)
    if (targets.ok === false) return targets
    const query = typeof params.query === 'string' ? params.query.trim().toLowerCase() : ''
    const status = typeof params.status === 'string' ? params.status.trim().toLowerCase() : ''
    if (
      status !== '' &&
      (CONNECTOR_STATUS_FILTERS as readonly string[]).includes(status) === false
    ) {
      return fail(
        CODES.PARAM_INVALID,
        `连接器状态筛选只接受：${CONNECTOR_STATUS_FILTERS.join(' / ')}`,
        {
          field: 'status',
          value: status,
          allowed: CONNECTOR_STATUS_FILTERS,
        },
      )
    }
    const groups: DomainGroup[] = await Promise.all(
      targets.items.map(async (record) => {
        const outcome = await dispatcher.call({
          domain: 'connectorMarket',
          method: 'listConnectors',
          providerId: record.id,
          params: {
            query,
            status,
            sessionId: params.sessionId,
          },
        })
        if (outcome.ok === true) {
          const filtered = filterConnectors(
            Array.isArray(outcome.items) ? (outcome.items as PlainObject[]) : [],
            query,
            status,
          )
          const total = filtered.length
          const pageSize = paging.pageSize
          const offset = pageSize === undefined ? 0 : (paging.page - 1) * pageSize
          const pageItems =
            pageSize === undefined ? filtered : filtered.slice(offset, offset + pageSize)
          outcome.items = pageItems
          outcome.total = total
          outcome.matchedTotal = total
          outcome.hasMore = pageSize !== undefined && offset + pageItems.length < total
        }
        return groupOf(record, outcome, (item) => ({ ...item, providerId: record.id }))
      }),
    )
    qualify(groups)
    const total = groups.reduce((sum, group) => {
      const value = Number(group.matchedTotal ?? group.total ?? 0)
      return sum + (Number.isFinite(value) ? value : 0)
    }, 0)
    return ok({
      groups,
      items: flatten(groups),
      activeProviders: groups.map((group) => group.providerId),
      query,
      status,
      page: paging.page,
      pageSize: paging.pageSize,
      total,
      matchedTotal: total,
      hasMore: groups.some((group) => group.hasMore === true),
    })
  }

  async function getConnector(params: PlainObject = {}): Promise<OkEnvelope | FailEnvelope> {
    const providerId = typeof params.providerId === 'string' ? params.providerId.trim() : ''
    if (providerId === '') {
      return fail(
        CODES.PROVIDER_REQUIRED,
        '连接器详情必须带 providerId：同一 id 在不同库里可能是两个连接器',
        { field: 'providerId', registered: registry.ids() },
      )
    }
    const id = typeof params.id === 'string' ? params.id.trim() : ''
    if (id === '') return fail(CODES.PARAM_INVALID, '连接器详情必须带 id', { field: 'id' })
    const admitted = assertProviderId(providerId)
    if (admitted.ok === false) return admitted
    const record = registry.getRecord(providerId)
    if (record === undefined) return unknownProvider(registry, providerId)
    const outcome = await dispatcher.call({
      domain: 'connectorMarket',
      method: 'getConnector',
      providerId,
      params: { id },
    })
    if (outcome.ok === false) return outcome
    const item = outcome.item
    if (item === null || typeof item !== 'object') {
      return fail(
        CODES.CONNECTOR_NOT_FOUND,
        'provider ' + providerId + ' 没有连接器 ' + JSON.stringify(id),
        { providerId, id },
      )
    }
    return ok({ item: { ...(item as PlainObject), providerId } })
  }

  async function connectorAction(params: PlainObject = {}): Promise<OkEnvelope | FailEnvelope> {
    const providerId = typeof params.providerId === 'string' ? params.providerId.trim() : ''
    if (providerId === '') {
      return fail(
        CODES.PROVIDER_REQUIRED,
        '连接器动作必须带 providerId（授权状态按库隔离，写入必须落到确定的一家）',
        { field: 'providerId', registered: registry.ids() },
      )
    }
    const admitted = assertProviderId(providerId)
    if (admitted.ok === false) return admitted
    if (registry.getRecord(providerId) === undefined) return unknownProvider(registry, providerId)
    return dispatcher.call({
      domain: 'connectorMarket',
      method: 'connectorAction',
      providerId,
      params: { ...params, providerId },
    })
  }

  async function listAccounts(params: PlainObject = {}): Promise<OkEnvelope | FailEnvelope> {
    const targets = await targetGroups(params.sessionId, params.providers)
    if (targets.ok === false) return targets
    const groups: DomainGroup[] = []
    for (const record of targets.items) {
      const outcome = await dispatcher.call({
        domain: 'account',
        method: 'listAccounts',
        providerId: record.id,
        params: {},
      })
      const withProvider = (item: PlainObject): DomainGroupItem => ({
        ...item,
        providerId: record.id,
      })
      const group = groupOf(record, outcome, withProvider)
      if (outcome.ok !== false) {
        if (Array.isArray(outcome.all)) {
          group.items = (outcome.all as PlainObject[]).map(withProvider)
          group.total = group.items.length
          group.matchedTotal = group.items.length
        }
        if (Array.isArray(outcome.own)) {
          group.own = (outcome.own as PlainObject[]).map(withProvider)
        }
        if (Array.isArray(outcome.pending)) group.pending = outcome.pending
        if (outcome.summary !== undefined) group.summary = outcome.summary
      }
      groups.push(group)
    }
    qualify(groups)
    return ok({
      groups,
      items: flatten(groups),
      activeProviders: groups.map((group) => group.providerId),
    })
  }

  async function accountAction(params: PlainObject = {}): Promise<OkEnvelope | FailEnvelope> {
    const providerId = typeof params.providerId === 'string' ? params.providerId.trim() : ''
    if (providerId === '') {
      return fail(
        CODES.PROVIDER_REQUIRED,
        '账号动作必须带 providerId（账号按库分目录存放，写入必须落到确定的一家）',
        { field: 'providerId', registered: registry.ids() },
      )
    }
    const admitted = assertProviderId(providerId)
    if (admitted.ok === false) return admitted
    if (registry.getRecord(providerId) === undefined) return unknownProvider(registry, providerId)
    return dispatcher.call({
      domain: 'account',
      method: 'accountAction',
      providerId,
      params: { ...params, providerId },
    })
  }

  return {
    listExperts,
    getExpert,
    listSkills,
    searchMemory,
    installSkill,
    listConnectors,
    getConnector,
    connectorAction,
    listAccounts,
    accountAction,
    _internals: { targetGroups, groupOf, qualify, filterConnectors, connectorStatusOf },
  }
}
