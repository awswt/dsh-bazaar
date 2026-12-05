/**
 * 内置与自定义第三方市场源管理（技能 / 专家 / 连接器）。
 *
 * - 持久化到 `<dataDir>/third-party-markets.json`（原子替换 + 串行写队列）。
 * - 技能市场默认内置 `official.json`（精选）与 `https://skills.sh`，支持实时查询与会话级安装。
 * - 专家与连接器市场预留配置位与 Demo 示例，暂不执行远端拉取。
 */
import { createHash } from 'node:crypto'
import fsPromises from 'node:fs/promises'
import path from 'node:path'

import type { LoggerLike, PlainObject } from '../types/common.js'
import { fetchWithSystemProxy } from './net-proxy.js'
import { renameWithRetry } from './util.js'

export type ThirdPartyMarketKind = 'skill' | 'expert' | 'connector'

export interface ThirdPartyMarketSource {
  id: string
  kind: ThirdPartyMarketKind
  name: string
  url: string
  builtin: boolean
  enabled: boolean
  demo?: boolean
  note?: string
}

export interface ThirdPartyMarketSourceView extends ThirdPartyMarketSource {
  itemCount: number
  status: 'idle' | 'ok' | 'error' | 'demo'
  error?: string
  updatedAt?: number
}

export interface ThirdPartyGithubSource {
  type: 'github'
  repo: string
  ref?: string
  path?: string
}

export interface ThirdPartySkillItem {
  id: string
  slug: string
  name: string
  displayName: string
  description: string
  category: string
  author: string
  homepage: string
  source: 'skillMarket'
  thirdParty: true
  providerId: 'third-party-market'
  providerName: string
  marketSourceId: string
  marketSourceName: string
  installs?: number
  githubSource?: ThirdPartyGithubSource
}

export interface ThirdPartyMarketService {
  listSources: (options?: { kind?: ThirdPartyMarketKind; refresh?: boolean }) => Promise<{
    skill: ThirdPartyMarketSourceView[]
    expert: ThirdPartyMarketSourceView[]
    connector: ThirdPartyMarketSourceView[]
  }>
  addSource: (input: {
    kind: ThirdPartyMarketKind
    url: string
    name?: string
  }) => Promise<{ ok: true; source: ThirdPartyMarketSource } | { ok: false; error: string }>
  toggleSource: (input: {
    kind: ThirdPartyMarketKind
    id: string
    enabled: boolean
  }) => Promise<{ ok: true; source: ThirdPartyMarketSource } | { ok: false; error: string }>
  removeSource: (input: {
    kind: ThirdPartyMarketKind
    id: string
  }) => Promise<{ ok: true; removed: boolean } | { ok: false; error: string }>
  querySkills: (options?: { query?: string; refresh?: boolean }) => Promise<{
    groups: Array<{
      providerId: string
      displayName: string
      status: 'ok' | 'error'
      message?: string
      total: number
      matchedTotal: number
      hasMore: boolean
      items: PlainObject[]
    }>
    items: ThirdPartySkillItem[]
  }>
  installSkill: (input: { skillId: string; targetRoot: string }) => Promise<
    | {
        ok: true
        slug: string
        name: string
        displayName: string
        description: string
        installedPath: string
        files: string[]
      }
    | { ok: false; error: string }
  >
}

export interface CreateThirdPartyMarketOptions {
  dataDir?: string
  fetchImpl?: typeof globalThis.fetch
  logger?: LoggerLike
  cacheTtlMs?: number
}

interface PersistedState {
  schemaVersion: 1
  overrides: Record<string, { enabled: boolean }>
  custom: ThirdPartyMarketSource[]
}

interface CachedSourceItems {
  at: number
  items: ThirdPartySkillItem[]
  error?: string
}

export const THIRD_PARTY_PROVIDER_ID = 'third-party-market'

const FILE_NAME = 'third-party-markets.json'
const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000
const FETCH_TIMEOUT_MS = 15_000
const MAX_SKILL_MD_BYTES = 512 * 1024

export const BUILTIN_THIRD_PARTY_SOURCES: readonly ThirdPartyMarketSource[] = [
  {
    id: 'featured-official',
    kind: 'skill',
    name: '精选',
    url: 'https://raw.githubusercontent.com/omdsh-dev/dsh-mnemon/main/plugins/dsh-mnemon-source-skills/market/official.json',
    builtin: true,
    enabled: true,
  },
  {
    id: 'skills-sh',
    kind: 'skill',
    name: 'skills-sh',
    url: 'https://skills.sh',
    builtin: true,
    enabled: true,
  },
  {
    id: 'demo-expert-market',
    kind: 'expert',
    name: '第三方专家市场（Demo）',
    url: 'https://example.com/experts-index.json',
    builtin: true,
    enabled: false,
    demo: true,
    note: '预留配置位，暂未接入远端拉取；后续支持标准 JSON 专家索引地址。',
  },
  {
    id: 'demo-connector-market',
    kind: 'connector',
    name: '第三方连接器市场（Demo）',
    url: 'https://example.com/connectors-index.json',
    builtin: true,
    enabled: false,
    demo: true,
    note: '预留配置位，暂未接入远端拉取；后续支持标准 MCP 连接器索引地址。',
  },
]

function isKind(value: unknown): value is ThirdPartyMarketKind {
  return value === 'skill' || value === 'expert' || value === 'connector'
}

function localizedText(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const rec = value as Record<string, unknown>
    for (const key of ['zh-CN', 'zh', 'en']) {
      if (typeof rec[key] === 'string' && rec[key].trim() !== '') return rec[key].trim()
    }
    for (const val of Object.values(rec)) {
      if (typeof val === 'string' && val.trim() !== '') return val.trim()
    }
  }
  return ''
}

function slugify(value: string): string {
  const clean = value
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
  return clean || 'skill'
}

function normalizeMarketUrl(
  raw: string,
): { ok: true; url: string; defaultName: string } | { ok: false; error: string } {
  const trimmed = raw.trim()
  if (trimmed === '') return { ok: false, error: '请输入市场地址' }
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(trimmed)) {
    return {
      ok: true,
      url: `https://raw.githubusercontent.com/${trimmed}/main/market/official.json`,
      defaultName: trimmed,
    }
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { ok: false, error: '请输入合法的 https:// 地址或 owner/repo 仓库名' }
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, error: '仅支持 http/https 市场地址' }
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return { ok: false, error: '市场地址不允许携带账号密码' }
  }
  const host = parsed.hostname.replace(/^www\./, '')
  const tail = parsed.pathname.split('/').filter(Boolean).pop() ?? ''
  const cleanTail = tail.replace(/\.json$/i, '')
  const defaultName = cleanTail !== '' && cleanTail !== 'official' ? cleanTail : host
  return { ok: true, url: parsed.href, defaultName }
}

function isSkillsShUrl(url: string): boolean {
  try {
    const parsed = new URL(url)
    return parsed.hostname === 'skills.sh' || parsed.hostname.endsWith('.skills.sh')
  } catch {
    return false
  }
}

export function createThirdPartyMarketService(
  options: CreateThirdPartyMarketOptions = {},
): ThirdPartyMarketService {
  const dataDir = typeof options.dataDir === 'string' ? options.dataDir.trim() : ''
  const file = dataDir === '' ? '' : path.join(dataDir, FILE_NAME)
  const ttlMs =
    typeof options.cacheTtlMs === 'number' && options.cacheTtlMs > 0
      ? options.cacheTtlMs
      : DEFAULT_CACHE_TTL_MS
  const logger = options.logger
  const fetchFn = (
    url: string | URL,
    init?: RequestInit,
  ): Promise<Pick<Response, 'ok' | 'status' | 'json' | 'text'>> =>
    typeof options.fetchImpl === 'function'
      ? options.fetchImpl(url, init)
      : fetchWithSystemProxy(url, init, globalThis.fetch)

  let persisted: PersistedState | null = null
  let writeChain: Promise<void> = Promise.resolve()
  const sourceCache = new Map<string, CachedSourceItems>()
  const skillIndex = new Map<string, ThirdPartySkillItem>()

  function enqueueWrite<T>(task: () => Promise<T>): Promise<T> {
    const next = writeChain.then(task, task)
    writeChain = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  async function loadPersisted(): Promise<PersistedState> {
    if (persisted !== null) return persisted
    const empty: PersistedState = { schemaVersion: 1, overrides: {}, custom: [] }
    if (file === '') {
      persisted = empty
      return persisted
    }
    try {
      const raw = JSON.parse(await fsPromises.readFile(file, 'utf8')) as unknown
      if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
        const rec = raw as Record<string, unknown>
        const overrides: Record<string, { enabled: boolean }> = {}
        if (
          rec.overrides !== null &&
          typeof rec.overrides === 'object' &&
          !Array.isArray(rec.overrides)
        ) {
          for (const [k, v] of Object.entries(rec.overrides as Record<string, unknown>)) {
            if (
              v !== null &&
              typeof v === 'object' &&
              typeof (v as { enabled?: unknown }).enabled === 'boolean'
            ) {
              overrides[k] = { enabled: (v as { enabled: boolean }).enabled }
            }
          }
        }
        const custom: ThirdPartyMarketSource[] = []
        if (Array.isArray(rec.custom)) {
          for (const entry of rec.custom) {
            if (entry === null || typeof entry !== 'object') continue
            const item = entry as Record<string, unknown>
            if (!isKind(item.kind)) continue
            const id = typeof item.id === 'string' ? item.id.trim() : ''
            const url = typeof item.url === 'string' ? item.url.trim() : ''
            const name = typeof item.name === 'string' ? item.name.trim() : ''
            if (id === '' || url === '') continue
            custom.push({
              id,
              kind: item.kind,
              name: name || url,
              url,
              builtin: false,
              enabled: item.enabled !== false,
            })
          }
        }
        persisted = { schemaVersion: 1, overrides, custom }
        return persisted
      }
    } catch {
      // Missing or invalid file falls back to defaults.
    }
    persisted = empty
    return persisted
  }

  async function savePersisted(next: PersistedState): Promise<void> {
    persisted = next
    if (file === '') return
    await fsPromises.mkdir(path.dirname(file), { recursive: true })
    const temp = file + '.tmp-' + String(process.pid) + '-' + Date.now().toString(36)
    await fsPromises.writeFile(temp, JSON.stringify(next, null, 2) + '\n', {
      encoding: 'utf8',
      mode: 0o600,
    })
    await renameWithRetry(temp, file)
  }

  async function allSources(): Promise<ThirdPartyMarketSource[]> {
    const state = await loadPersisted()
    const builtins = BUILTIN_THIRD_PARTY_SOURCES.map((src) => {
      const ov = state.overrides[`${src.kind}:${src.id}`]
      return ov !== undefined ? { ...src, enabled: ov.enabled } : { ...src }
    })
    return [...builtins, ...state.custom.map((src) => ({ ...src }))]
  }

  async function fetchJsonWithTimeout(url: string): Promise<unknown> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
    try {
      const response = await fetchFn(url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      })
      if (!response.ok) {
        throw new Error(`HTTP ${String(response.status)}`)
      }
      return (await response.json()) as unknown
    } finally {
      clearTimeout(timer)
    }
  }

  function parseJsonIndexItems(src: ThirdPartyMarketSource, raw: unknown): ThirdPartySkillItem[] {
    const rec =
      raw !== null && typeof raw === 'object' && !Array.isArray(raw)
        ? (raw as Record<string, unknown>)
        : null
    const list: unknown[] = Array.isArray(raw)
      ? raw
      : Array.isArray(rec?.skills)
        ? (rec.skills as unknown[])
        : Array.isArray(rec?.items)
          ? (rec.items as unknown[])
          : []
    const out: ThirdPartySkillItem[] = []
    for (const entry of list) {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
      const item = entry as Record<string, unknown>
      const rawName = typeof item.name === 'string' ? item.name.trim() : ''
      const rawSlug = typeof item.slug === 'string' ? item.slug.trim() : rawName
      const title = localizedText(item.title) || rawName || rawSlug
      if (title === '' && rawSlug === '') continue
      const slug = slugify(rawSlug || title)
      const description = localizedText(item.description) || localizedText(item.summary)
      const author = typeof item.author === 'string' ? item.author.trim() : ''
      const homepage = typeof item.homepage === 'string' ? item.homepage.trim() : ''
      const category = typeof item.category === 'string' ? item.category.trim() : ''
      let githubSource: ThirdPartyGithubSource | undefined
      if (item.source !== null && typeof item.source === 'object' && !Array.isArray(item.source)) {
        const s = item.source as Record<string, unknown>
        if (typeof s.repo === 'string' && s.repo.trim() !== '') {
          githubSource = {
            type: 'github',
            repo: s.repo.trim(),
            ref: typeof s.ref === 'string' && s.ref.trim() !== '' ? s.ref.trim() : 'main',
            path: typeof s.path === 'string' && s.path.trim() !== '' ? s.path.trim() : undefined,
          }
        }
      }
      const id = `tp:${src.id}:${slug}`
      const skill: ThirdPartySkillItem = {
        id,
        slug,
        name: title,
        displayName: title,
        description,
        category,
        author,
        homepage,
        source: 'skillMarket',
        thirdParty: true,
        providerId: THIRD_PARTY_PROVIDER_ID,
        providerName: src.name,
        marketSourceId: src.id,
        marketSourceName: src.name,
        githubSource,
      }
      out.push(skill)
      skillIndex.set(id, skill)
    }
    return out
  }

  async function fetchJsonSkillSource(
    src: ThirdPartyMarketSource,
    refresh = false,
  ): Promise<CachedSourceItems> {
    const cached = sourceCache.get(src.id)
    if (!refresh && cached !== undefined && Date.now() - cached.at < ttlMs) {
      return cached
    }
    try {
      const raw = await fetchJsonWithTimeout(src.url)
      const items = parseJsonIndexItems(src, raw)
      const next: CachedSourceItems = { at: Date.now(), items }
      sourceCache.set(src.id, next)
      return next
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      logger?.warn?.('bazaar: third-party market fetch failed (%s): %s', src.url, message)
      const next: CachedSourceItems = { at: Date.now(), items: cached?.items ?? [], error: message }
      sourceCache.set(src.id, next)
      return next
    }
  }

  async function searchSkillsSh(
    src: ThirdPartyMarketSource,
    query: string,
  ): Promise<{ items: ThirdPartySkillItem[]; error?: string }> {
    const q = query.trim()
    if (q === '') return { items: [] }
    try {
      const base = src.url.replace(/\/+$/, '')
      const raw = await fetchJsonWithTimeout(
        `${base}/api/search?q=${encodeURIComponent(q)}&limit=30`,
      )
      const rec =
        raw !== null && typeof raw === 'object' && !Array.isArray(raw)
          ? (raw as Record<string, unknown>)
          : null
      const list = Array.isArray(rec?.skills) ? (rec.skills as unknown[]) : []
      const items: ThirdPartySkillItem[] = []
      for (const entry of list) {
        if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
        const row = entry as Record<string, unknown>
        const repo = typeof row.source === 'string' ? row.source.trim() : ''
        const skillId = typeof row.skillId === 'string' ? row.skillId.trim() : ''
        const name = typeof row.name === 'string' ? row.name.trim() : skillId
        const installs = typeof row.installs === 'number' ? row.installs : undefined
        if (name === '' && skillId === '') continue
        const slug = slugify(skillId || name)
        const idHash = createHash('sha256')
          .update(`${repo}/${skillId || name}`)
          .digest('hex')
          .slice(0, 8)
        const id = `tp:${src.id}:${slug}-${idHash}`
        const descParts: string[] = []
        if (repo !== '') descParts.push(`仓库：${repo}`)
        if (installs !== undefined && installs > 0) descParts.push(`安装数 ${String(installs)}`)
        const skill: ThirdPartySkillItem = {
          id,
          slug,
          name,
          displayName: name,
          description: descParts.join(' · ') || '来自 skills.sh 社区技能市场',
          category: '',
          author: repo.split('/')[0] ?? '',
          homepage: repo !== '' ? `https://github.com/${repo}` : base,
          source: 'skillMarket',
          thirdParty: true,
          providerId: THIRD_PARTY_PROVIDER_ID,
          providerName: src.name,
          marketSourceId: src.id,
          marketSourceName: src.name,
          installs,
          githubSource:
            repo !== ''
              ? {
                  type: 'github',
                  repo,
                  ref: 'main',
                  path: skillId !== '' ? `skills/${skillId}` : undefined,
                }
              : undefined,
        }
        items.push(skill)
        skillIndex.set(id, skill)
      }
      return { items }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      logger?.warn?.('bazaar: skills.sh search failed: %s', message)
      return { items: [], error: message }
    }
  }

  async function listSources(options?: { kind?: ThirdPartyMarketKind; refresh?: boolean }) {
    const sources = await allSources()
    const refresh = options?.refresh === true
    const wantKind = options?.kind

    const views: ThirdPartyMarketSourceView[] = await Promise.all(
      sources.map(async (src) => {
        if (src.demo === true || src.kind !== 'skill') {
          return { ...src, itemCount: 0, status: 'demo' as const }
        }
        if (isSkillsShUrl(src.url)) {
          return { ...src, itemCount: 0, status: 'idle' as const }
        }
        if (wantKind !== undefined && wantKind !== src.kind) {
          const cached = sourceCache.get(src.id)
          return {
            ...src,
            itemCount: cached?.items.length ?? 0,
            status:
              cached === undefined
                ? ('idle' as const)
                : cached.error !== undefined
                  ? ('error' as const)
                  : ('ok' as const),
            error: cached?.error,
            updatedAt: cached?.at,
          }
        }
        if (!src.enabled && !refresh) {
          const cached = sourceCache.get(src.id)
          return {
            ...src,
            itemCount: cached?.items.length ?? 0,
            status: 'idle' as const,
          }
        }
        const result = await fetchJsonSkillSource(src, refresh)
        return {
          ...src,
          itemCount: result.items.length,
          status: result.error !== undefined ? ('error' as const) : ('ok' as const),
          error: result.error,
          updatedAt: result.at,
        }
      }),
    )

    return {
      skill: views.filter((s) => s.kind === 'skill'),
      expert: views.filter((s) => s.kind === 'expert'),
      connector: views.filter((s) => s.kind === 'connector'),
    }
  }

  async function addSource(input: { kind: ThirdPartyMarketKind; url: string; name?: string }) {
    if (!isKind(input.kind)) return { ok: false as const, error: '无效的市场类型' }
    const normalized = normalizeMarketUrl(input.url)
    if (normalized.ok === false) return normalized
    const name =
      typeof input.name === 'string' && input.name.trim() !== ''
        ? input.name.trim()
        : normalized.defaultName
    return enqueueWrite(async () => {
      const state = await loadPersisted()
      const existing = await allSources()
      if (existing.some((s) => s.kind === input.kind && s.url === normalized.url)) {
        return { ok: false as const, error: '该市场地址已存在' }
      }
      const id =
        'custom-' +
        createHash('sha256').update(`${input.kind}:${normalized.url}`).digest('hex').slice(0, 8)
      const created: ThirdPartyMarketSource = {
        id,
        kind: input.kind,
        name,
        url: normalized.url,
        builtin: false,
        enabled: true,
      }
      await savePersisted({
        ...state,
        custom: [...state.custom, created],
      })
      return { ok: true as const, source: created }
    })
  }

  async function toggleSource(input: { kind: ThirdPartyMarketKind; id: string; enabled: boolean }) {
    if (!isKind(input.kind)) return { ok: false as const, error: '无效的市场类型' }
    const id = input.id.trim()
    return enqueueWrite(async () => {
      const state = await loadPersisted()
      const builtin = BUILTIN_THIRD_PARTY_SOURCES.find((s) => s.kind === input.kind && s.id === id)
      if (builtin !== undefined) {
        const nextOverrides = {
          ...state.overrides,
          [`${input.kind}:${id}`]: { enabled: input.enabled },
        }
        await savePersisted({ ...state, overrides: nextOverrides })
        return { ok: true as const, source: { ...builtin, enabled: input.enabled } }
      }
      const idx = state.custom.findIndex((s) => s.kind === input.kind && s.id === id)
      if (idx === -1) return { ok: false as const, error: '未找到对应的市场源' }
      const updated = { ...state.custom[idx]!, enabled: input.enabled }
      const nextCustom = state.custom.slice()
      nextCustom[idx] = updated
      await savePersisted({ ...state, custom: nextCustom })
      return { ok: true as const, source: updated }
    })
  }

  async function removeSource(input: { kind: ThirdPartyMarketKind; id: string }) {
    if (!isKind(input.kind)) return { ok: false as const, error: '无效的市场类型' }
    const id = input.id.trim()
    if (BUILTIN_THIRD_PARTY_SOURCES.some((s) => s.kind === input.kind && s.id === id)) {
      return { ok: false as const, error: '内置市场源不可删除，可通过开关停用' }
    }
    return enqueueWrite(async () => {
      const state = await loadPersisted()
      const nextCustom = state.custom.filter((s) => !(s.kind === input.kind && s.id === id))
      const removed = nextCustom.length !== state.custom.length
      if (removed) {
        sourceCache.delete(id)
        await savePersisted({ ...state, custom: nextCustom })
      }
      return { ok: true as const, removed }
    })
  }

  async function querySkills(options?: { query?: string; refresh?: boolean }) {
    const query = typeof options?.query === 'string' ? options.query.trim() : ''
    const needle = query.toLowerCase()
    const refresh = options?.refresh === true
    const sources = (await allSources()).filter(
      (s) => s.kind === 'skill' && s.enabled === true && s.demo !== true,
    )
    const groups: Array<{
      providerId: string
      displayName: string
      status: 'ok' | 'error'
      message?: string
      total: number
      matchedTotal: number
      hasMore: boolean
      items: PlainObject[]
    }> = []
    const allItems: ThirdPartySkillItem[] = []

    await Promise.all(
      sources.map(async (src) => {
        if (isSkillsShUrl(src.url)) {
          if (query === '') return
          const res = await searchSkillsSh(src, query)
          allItems.push(...res.items)
          groups.push({
            providerId: THIRD_PARTY_PROVIDER_ID,
            displayName: src.name,
            status: res.error !== undefined && res.items.length === 0 ? 'error' : 'ok',
            message: res.error,
            total: res.items.length,
            matchedTotal: res.items.length,
            hasMore: false,
            items: res.items as unknown as PlainObject[],
          })
          return
        }
        const fetched = await fetchJsonSkillSource(src, refresh)
        const filtered =
          needle === ''
            ? fetched.items
            : fetched.items.filter((item) =>
                [
                  item.name,
                  item.displayName,
                  item.slug,
                  item.description,
                  item.author,
                  item.category,
                ]
                  .join(' ')
                  .toLowerCase()
                  .includes(needle),
              )
        allItems.push(...filtered)
        groups.push({
          providerId: THIRD_PARTY_PROVIDER_ID,
          displayName: src.name,
          status: fetched.error !== undefined && fetched.items.length === 0 ? 'error' : 'ok',
          message: fetched.error,
          total: fetched.items.length,
          matchedTotal: filtered.length,
          hasMore: false,
          items: filtered as unknown as PlainObject[],
        })
      }),
    )

    return { groups, items: allItems }
  }

  async function downloadGithubSkillMd(gh: ThirdPartyGithubSource, slug: string): Promise<string> {
    const refs = gh.ref && gh.ref !== 'main' ? [gh.ref, 'main', 'master'] : ['main', 'master']
    const paths = new Set<string>()
    if (gh.path && gh.path.trim() !== '') {
      const clean = gh.path.replace(/^\/+|\/+$/g, '')
      paths.add(clean.endsWith('SKILL.md') ? clean : `${clean}/SKILL.md`)
    }
    paths.add(`skills/${slug}/SKILL.md`)
    paths.add(`${slug}/SKILL.md`)
    paths.add('SKILL.md')

    let lastErr = '未找到 SKILL.md'
    for (const ref of refs) {
      for (const rel of paths) {
        const rawUrl = `https://raw.githubusercontent.com/${gh.repo}/${ref}/${rel}`
        try {
          const controller = new AbortController()
          const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
          try {
            const resp = await fetchFn(rawUrl, { method: 'GET', signal: controller.signal })
            if (!resp.ok) {
              lastErr = `HTTP ${String(resp.status)}`
              continue
            }
            const text = await resp.text()
            if (Buffer.byteLength(text, 'utf8') > MAX_SKILL_MD_BYTES) {
              throw new Error('SKILL.md 超出大小上限（512KB）')
            }
            if (text.trim() !== '') return text
          } finally {
            clearTimeout(timer)
          }
        } catch (error) {
          lastErr = error instanceof Error ? error.message : String(error)
        }
      }
    }
    throw new Error(`无法从 ${gh.repo} 拉取 SKILL.md（${lastErr}）`)
  }

  async function installSkill(input: { skillId: string; targetRoot: string }) {
    let item = skillIndex.get(input.skillId)
    if (item === undefined) {
      await querySkills()
      item = skillIndex.get(input.skillId)
    }
    if (item === undefined) {
      return { ok: false as const, error: '未在已启用的第三方技能市场中找到该技能，请先刷新列表' }
    }
    if (item.githubSource === undefined) {
      return { ok: false as const, error: '该技能条目缺少可下载的仓库来源信息' }
    }
    let content: string
    try {
      content = await downloadGithubSkillMd(item.githubSource, item.slug)
    } catch (error) {
      return { ok: false as const, error: error instanceof Error ? error.message : String(error) }
    }
    const destDir = path.join(input.targetRoot, item.slug)
    await fsPromises.mkdir(destDir, { recursive: true })
    const destFile = path.join(destDir, 'SKILL.md')
    await fsPromises.writeFile(destFile, content, 'utf8')
    return {
      ok: true as const,
      slug: item.slug,
      name: item.name,
      displayName: item.displayName,
      description: item.description,
      installedPath: destDir,
      files: ['SKILL.md'],
    }
  }

  return {
    listSources,
    addSource,
    toggleSource,
    removeSource,
    querySkills,
    installSkill,
  }
}
