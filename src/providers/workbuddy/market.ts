import { promises as fs } from 'node:fs'
import path from 'node:path'
import { assertAllowedUrl, type ResolvedAuth } from '../../core/auth.js'
import {
  ensureDir,
  joinUrl,
  messageOf,
  readJson,
  sha256,
  writeJsonAtomic,
} from '../../core/util.js'
import type { PlainObject, UrlConfig } from '../../types/common.js'
import type {
  PortalCategory,
  PortalDownloadInfo,
  PortalExpert,
  PortalExpertListResult,
  PortalListExpertsOptions,
} from './portal.js'
import { requestWithRetry, throwForStatus } from './retry.js'

const MAX_MANIFEST_BYTES = 8 * 1024 * 1024

export interface MarketFetchResponse {
  ok: boolean
  status: number
  headers: { get: (name: string) => string | null }
  arrayBuffer: () => Promise<ArrayBuffer>
}

export type MarketFetchLike = (
  input: string | URL,
  init?: RequestInit,
) => Promise<MarketFetchResponse>

export type MarketAuthProvider = () =>
  Promise<ResolvedAuth | null | undefined> | ResolvedAuth | null | undefined

export interface MarketPortalLike {
  baseUrl?: string
  listExperts: (options?: PortalListExpertsOptions) => Promise<PortalExpertListResult>
  getExpert: (idOrSlug: unknown) => Promise<PortalExpert>
  downloadInfo: (expertId: string) => Promise<PortalDownloadInfo>
  marketSize: () => Promise<number>
  categories: () => Promise<PortalCategory[]>
}

export interface MarketClientOptions {
  portal?: MarketPortalLike
  mode?: 'auto' | 'portal' | 'cos' | string
  baseUrl?: string
  manifestPath?: string
  timeoutMs?: number
  retries?: number
  baseDelayMs?: number
  maxDelayMs?: number
  cacheDir?: string
  cacheTtlMs?: number
  staleWhileErrorMs?: number
  allowHosts?: readonly string[]
  allowInsecureLoopback?: boolean
  authProvider?: MarketAuthProvider
  fetchImpl?: MarketFetchLike
}

export interface MarketExpertLike {
  id?: string
  marketExpertId?: string
  plugin?: string
  agentName?: string
  displayName?: unknown
  profession?: unknown
  description?: unknown
  categoryId?: string | null
  avatar?: string | null
  tags?: unknown[]
  bundleUrl?: string | null
}

export interface CosCategoryRaw {
  id?: unknown
  name?: unknown
  expertCount?: unknown
}

export interface CosManifest {
  version?: unknown
  experts: MarketExpertLike[]
  categories?: CosCategoryRaw[]
  [key: string]: unknown
}

export interface ManifestMeta {
  fetchedAtMs?: number
  fetchedAt?: string | null
  sourceUrl?: string
  version?: unknown
}

export interface GetManifestResult {
  manifest: CosManifest
  stale: boolean
  fetchedAt: string | null
  warning?: string
}

export interface CosExpertListItem {
  id: string | undefined
  plugin: string | undefined
  displayName: string
  profession: string
  description: string
  categoryId: string | null
  avatar: string | null
  tags: string[]
}

export interface CosExpertListResult {
  total: number
  matchedTotal: number
  matched: number
  page: number
  pageSize: number
  hasMore: boolean
  source: 'cos'
  stale: boolean
  fetchedAt: string | null
  items: CosExpertListItem[]
  warning?: string
}

export type MarketExpertListResult = PortalExpertListResult | CosExpertListResult

export interface ResolvedBundleInfo {
  url: string
  kind: 'zip' | 'tar'
  auth: boolean
}

export interface DescribedExpert {
  expert: MarketExpertLike
  stale: boolean
  fetchedAt: string | null
  marketSource: 'portal' | 'cos'
  bundleUrl: string
  bundleKind: 'zip' | 'tar'
  baseUrl: string
}

export interface MarketDownloadResult {
  bytes: number
  sha256: string
}

function normalizeText(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'object') {
    const localized = value as { zh?: unknown; en?: unknown }
    return [localized.zh, localized.en].filter(Boolean).join(' ')
  }
  return String(value)
}

/**
 * WorkBuddy expert market client.
 *
 * Two sources exist:
 *
 *   - `portal`: the live market served by the WorkBuddy app backend
 *     (`/portal/operation-platform/market/*`), which needs a signed-in account
 *     and currently returns 10,000 experts;
 *   - `cos`: the public static manifest under
 *     `/workbuddy/expert-marketplace/expert_center.json`, which is a periodic
 *     snapshot (429 experts when this was written).
 *
 * `mode: 'auto'` asks the portal first and falls back to the snapshot, which
 * keeps the plugin usable without an account while never presenting the
 * snapshot as the whole market.
 */
export class MarketClient {
  portal: MarketPortalLike | undefined
  mode: string
  baseUrl: string
  manifestPath: string
  timeoutMs: number
  retries: number
  baseDelayMs: number
  maxDelayMs: number
  cacheDir: string
  cacheTtlMs: number
  staleWhileErrorMs: number
  allowHosts: string[]
  allowInsecureLoopback: boolean
  authProvider: MarketAuthProvider
  fetchImpl: MarketFetchLike
  manifestFile: string
  metaFile: string

  constructor(options: MarketClientOptions = {}) {
    this.portal = options.portal
    this.mode = options.mode ?? 'auto'
    this.baseUrl = String(options.baseUrl ?? '').replace(/\/+$/, '')
    this.manifestPath = options.manifestPath ?? '/expert_center.json'
    this.timeoutMs = options.timeoutMs ?? 20000
    this.retries = options.retries ?? 1
    this.baseDelayMs = options.baseDelayMs ?? 400
    this.maxDelayMs = options.maxDelayMs ?? 4000
    this.cacheDir = options.cacheDir ?? ''
    this.cacheTtlMs = options.cacheTtlMs ?? 6 * 60 * 60 * 1000
    this.staleWhileErrorMs = options.staleWhileErrorMs ?? 7 * 24 * 60 * 60 * 1000
    this.allowHosts = [...(options.allowHosts ?? [])]
    this.allowInsecureLoopback = options.allowInsecureLoopback === true
    this.authProvider = options.authProvider ?? (async () => undefined)
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.manifestFile = path.join(this.cacheDir, 'manifest.json')
    this.metaFile = path.join(this.cacheDir, 'manifest.meta.json')
  }

  get urlConfig(): UrlConfig {
    return {
      allowHosts: this.allowHosts,
      allowInsecureLoopback: this.allowInsecureLoopback,
    }
  }

  manifestUrl(): string {
    return joinUrl(this.baseUrl, this.manifestPath)
  }

  bundleUrl(expert: MarketExpertLike | null | undefined): string {
    const explicit = typeof expert?.bundleUrl === 'string' ? expert.bundleUrl.trim() : ''
    if (explicit !== '') {
      const resolved = joinUrl(this.baseUrl, explicit)
      assertAllowedUrl(resolved, this.urlConfig)
      return resolved
    }
    const plugin = expert?.plugin ?? expert?.agentName ?? expert?.id
    if (typeof plugin !== 'string' || plugin.trim() === '') {
      throw new Error('expert has no plugin/agentName/id, cannot build bundle URL')
    }
    return joinUrl(this.baseUrl, `/bundles/${encodeURIComponent(plugin)}.tar.gz`)
  }

  async getManifest(options: { force?: boolean } = {}): Promise<GetManifestResult> {
    const force = options.force === true
    const cached = await readJson<CosManifest>(this.manifestFile)
    const meta = await readJson<ManifestMeta>(this.metaFile, {})
    const age = Date.now() - Number(meta.fetchedAtMs ?? 0)
    if (!force && cached && age >= 0 && age < this.cacheTtlMs) {
      return { manifest: cached, stale: false, fetchedAt: meta.fetchedAt ?? null }
    }

    try {
      const manifest = await this.fetchJson(this.manifestUrl(), MAX_MANIFEST_BYTES)
      this.validateManifest(manifest)
      await ensureDir(this.cacheDir)
      await writeJsonAtomic(this.manifestFile, manifest)
      await writeJsonAtomic(this.metaFile, {
        fetchedAtMs: Date.now(),
        fetchedAt: new Date().toISOString(),
        sourceUrl: this.manifestUrl(),
        version: manifest.version ?? null,
      })
      return { manifest, stale: false, fetchedAt: new Date().toISOString() }
    } catch (error) {
      if (cached && age >= 0 && age < this.staleWhileErrorMs) {
        return {
          manifest: cached,
          stale: true,
          fetchedAt: meta.fetchedAt ?? null,
          warning: messageOf(error),
        }
      }
      throw error
    }
  }

  validateManifest(manifest: unknown): asserts manifest is CosManifest {
    if (manifest === null || typeof manifest !== 'object') {
      throw new Error('market manifest is not an object')
    }
    const record = manifest as PlainObject
    if (!Array.isArray(record.experts)) {
      throw new Error('market manifest has no experts array')
    }
    if (record.categories !== undefined && !Array.isArray(record.categories)) {
      throw new Error('market manifest categories is not an array')
    }
  }

  async listExperts(options: PortalListExpertsOptions = {}): Promise<MarketExpertListResult> {
    if (this.mode !== 'cos' && this.portal !== undefined) {
      try {
        return await this.portal.listExperts(options)
      } catch (error) {
        if (this.mode === 'portal') throw error
        const fallback = await this.listCos(options)
        return {
          ...fallback,
          warning: `live market unavailable, showing the published snapshot: ${messageOf(error)}`,
        }
      }
    }
    return this.listCos(options)
  }

  async listCos(options: PortalListExpertsOptions = {}): Promise<CosExpertListResult> {
    const { manifest, stale, fetchedAt } = await this.getManifest()
    const query = String(options.query ?? '')
      .trim()
      .toLowerCase()
    const categoryId = options.categoryId
    const limit = Math.max(1, Math.min(Number(options.limit ?? options.pageSize ?? 50), 100))
    const page = Math.max(1, Number(options.page ?? 1))
    const filtered = manifest.experts
      .filter((item) => categoryId === undefined || item.categoryId === categoryId)
      .filter((item) => {
        if (query === '') return true
        const haystack = [
          item.id,
          item.plugin,
          item.agentName,
          normalizeText(item.displayName),
          normalizeText(item.profession),
          normalizeText(item.description),
          ...(Array.isArray(item.tags) ? item.tags.map(normalizeText) : []),
        ]
          .join(' ')
          .toLowerCase()
        return haystack.includes(query)
      })
    const items: CosExpertListItem[] = filtered
      .slice((page - 1) * limit, page * limit)
      .map((item) => ({
        id: item.id,
        plugin: item.plugin ?? item.agentName ?? item.id,
        displayName: normalizeText(item.displayName),
        profession: normalizeText(item.profession),
        description: normalizeText(item.description),
        categoryId: item.categoryId ?? null,
        avatar: item.avatar ? joinUrl(this.baseUrl, item.avatar) : null,
        tags: Array.isArray(item.tags) ? item.tags.map(normalizeText) : [],
      }))
    return {
      total: manifest.experts.length,
      matchedTotal: filtered.length,
      matched: items.length,
      page,
      pageSize: limit,
      hasMore: page * limit < filtered.length,
      source: 'cos',
      stale,
      fetchedAt,
      items,
    }
  }

  async getExpert(idOrPlugin: unknown): Promise<DescribedExpert> {
    if (this.mode !== 'cos' && this.portal !== undefined) {
      try {
        const expert = await this.portal.getExpert(idOrPlugin)
        return this.describeExpert(expert, 'portal', false, new Date().toISOString())
      } catch (error) {
        if (this.mode === 'portal') throw error
      }
    }
    return this.getCosExpert(idOrPlugin)
  }

  async getCosExpert(idOrPlugin: unknown): Promise<DescribedExpert> {
    const { manifest, stale, fetchedAt } = await this.getManifest()
    const needle = String(idOrPlugin ?? '')
      .trim()
      .toLowerCase()
    const expert = manifest.experts.find((item) => {
      return [item.id, item.plugin, item.agentName]
        .filter(Boolean)
        .some((value) => String(value).toLowerCase() === needle)
    })
    if (expert === undefined) {
      throw new Error(`expert not found: ${String(idOrPlugin)}`)
    }
    return this.describeExpert(expert, 'cos', stale, fetchedAt)
  }

  async describeExpert(
    expert: MarketExpertLike,
    source: 'portal' | 'cos',
    stale: boolean,
    fetchedAt: string | null,
  ): Promise<DescribedExpert> {
    const bundle = await this.resolveBundle(expert)
    return {
      expert,
      stale,
      fetchedAt,
      marketSource: source,
      bundleUrl: bundle.url,
      bundleKind: bundle.kind,
      baseUrl: source === 'portal' ? (this.portal?.baseUrl ?? this.baseUrl) : this.baseUrl,
    }
  }

  /**
   * Resolve a downloadable bundle. Live-market bundles are ZIP files behind a
   * signed CDN URL; snapshot bundles are public tarballs.
   */
  async resolveBundle(expert: MarketExpertLike | null | undefined): Promise<ResolvedBundleInfo> {
    const explicit = typeof expert?.bundleUrl === 'string' ? expert.bundleUrl.trim() : ''
    if (explicit !== '') {
      return {
        url: explicit,
        kind: /\.zip(?:$|\?)/i.test(explicit) ? 'zip' : 'tar',
        auth: false,
      }
    }
    const marketId =
      expert?.marketExpertId ??
      (String(expert?.id ?? '').startsWith('ex_') ? expert?.id : undefined)
    if (this.mode !== 'cos' && this.portal !== undefined && marketId !== undefined) {
      const info = await this.portal.downloadInfo(marketId)
      return { url: info.url, kind: info.kind, auth: false }
    }
    return { url: this.bundleUrl(expert), kind: 'tar', auth: false }
  }

  async marketSize(): Promise<number> {
    if (this.mode !== 'cos' && this.portal !== undefined) {
      try {
        return await this.portal.marketSize()
      } catch (error) {
        if (this.mode === 'portal') throw error
      }
    }
    const { manifest } = await this.getManifest()
    return manifest.experts.length
  }

  async categories(): Promise<PortalCategory[]> {
    if (this.mode !== 'cos' && this.portal !== undefined) {
      try {
        return await this.portal.categories()
      } catch (error) {
        if (this.mode === 'portal') throw error
      }
    }
    const { manifest } = await this.getManifest()
    const categories = Array.isArray(manifest.categories) ? manifest.categories : []
    return categories.map((category) => ({
      id: String(category.id ?? ''),
      name: normalizeText(category.name),
      count: Number(category.expertCount ?? 0),
    }))
  }

  async resolveAuthHeader(): Promise<ResolvedAuth | null | undefined> {
    return this.authProvider()
  }

  async fetchJson(url: string, maxBytes: number): Promise<unknown> {
    const auth = await this.resolveAuthHeader()
    const response = await this.requestWithRetry(url, auth ?? undefined)
    const buffer = Buffer.from(await response.arrayBuffer())
    if (buffer.byteLength > maxBytes) {
      throw new Error(`response exceeds ${maxBytes} bytes`)
    }
    try {
      return JSON.parse(buffer.toString('utf8')) as unknown
    } catch {
      throw new Error('response is not valid JSON')
    }
  }

  async download(
    url: string,
    destination: string,
    maxBytes: number,
    options: { auth?: boolean } = {},
  ): Promise<MarketDownloadResult> {
    const auth =
      options.auth === false ? undefined : ((await this.resolveAuthHeader()) ?? undefined)
    const response = await this.requestWithRetry(url, auth)
    const declared = Number(response.headers.get('content-length') ?? 0)
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new Error(`bundle exceeds ${maxBytes} bytes`)
    }
    const buffer = Buffer.from(await response.arrayBuffer())
    if (buffer.byteLength > maxBytes) {
      throw new Error(`bundle exceeds ${maxBytes} bytes`)
    }
    await ensureDir(path.dirname(destination))
    await fs.writeFile(destination, buffer, { mode: 0o600 })
    return { bytes: buffer.byteLength, sha256: sha256(buffer) }
  }

  async requestWithRetry(
    url: string,
    auth: ResolvedAuth | undefined,
  ): Promise<MarketFetchResponse> {
    return requestWithRetry({
      retries: this.retries,
      timeoutMs: this.timeoutMs,
      baseDelayMs: this.baseDelayMs,
      maxDelayMs: this.maxDelayMs,
      run: (signal) => this.requestFollowingRedirects(url, auth, signal),
    })
  }

  async requestFollowingRedirects(
    input: string | URL,
    auth: ResolvedAuth | undefined,
    signal: AbortSignal,
    depth = 0,
  ): Promise<MarketFetchResponse> {
    if (depth > 3) throw new Error('too many redirects')
    const url = assertAllowedUrl(input, this.urlConfig)
    const headers: Record<string, string> = {}
    if (auth !== undefined) headers[auth.header] = auth.value
    const response = await this.fetchImpl(url, { headers, redirect: 'manual', signal })
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location')
      if (location === null || location === '') throw new Error('redirect without location')
      const next = new URL(location, url).toString()
      assertAllowedUrl(next, this.urlConfig)
      return this.requestFollowingRedirects(next, auth, signal, depth + 1)
    }
    throwForStatus(response, {
      authMessage: `market rejected the credential (${response.status})`,
    })
    return response
  }
}
