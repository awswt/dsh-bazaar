/**
 * 插件自更新：查 GitHub 的 latest Release，把 tgz 下载下来、校验后覆盖当前安装副本。
 *
 * 出网闸门：这里访问的是 GitHub 运维端点，不是任何 provider 的市场域名。
 * 因此由代码写死仓库地址，并对下载来的 asset 地址做唯一 host 白名单校验（`assertAssetUrl`），
 * 绝不允许调用方传入任意 URL。
 */
import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { x as tarExtract } from 'tar'

import type { LoggerLike } from '../types/common.js'

const GITHUB_API = 'https://api.github.com'
const GITHUB_REPO = 'awswt/dsh-bazaar'
const ASSET_HOSTS = new Set(['github.com', 'objects.githubusercontent.com', 'api.github.com'])
const DEFAULT_TIMEOUT_MS = 30000

export interface UpdateFetchResponse {
  ok: boolean
  status: number
  json?: () => Promise<unknown>
  arrayBuffer?: () => Promise<ArrayBuffer>
}

export type UpdateFetchLike = (url: string, init?: RequestInit) => Promise<UpdateFetchResponse>

export interface UpdateServiceOptions {
  packageRoot?: string
  fetchImpl?: UpdateFetchLike
  timeoutMs?: number
  token?: string | null
  currentVersion?: string | null
  logger?: LoggerLike
}

export interface UpdateCheckResult {
  currentVersion: string
  latestVersion: string
  updateAvailable: boolean
  htmlUrl: string
  assetUrl: string | null
  assetName: string | null
  assetDigest: string | null
  publishedAt: string | null
  notes: string | null
}

export type UpdateInstallResult =
  | {
      ok: true
      alreadyCurrent: true
      version: string
      message: string
    }
  | {
      ok: true
      alreadyCurrent: false
      version: string
      backup: string
      message: string
    }

export interface UpdateService {
  check: () => Promise<UpdateCheckResult>
  install: () => Promise<UpdateInstallResult>
  compareVersions: typeof compareVersions
  readonly currentVersion: string | null
}

/** 语义化版本比较：a>b 返回 1，a<b 返回 -1，相等返回 0。忽略 v 前缀与 prerelease 后缀。 */
export function compareVersions(left: unknown, right: unknown): -1 | 0 | 1 {
  const parts = (value: unknown): number[] =>
    (
      String(value ?? '')
        .trim()
        .replace(/^v/i, '')
        .split('-')[0] ?? ''
    )
      .split('.')
      .map((piece) => Number(piece) || 0)
  const a = parts(left)
  const b = parts(right)
  for (let index = 0; index < 3; index += 1) {
    const av = a[index] ?? 0
    const bv = b[index] ?? 0
    if (av > bv) return 1
    if (av < bv) return -1
  }
  return 0
}

/** release asset 的下载地址只能来自 GitHub 自己的域名，拒绝 URL 注入。 */
function assertAssetUrl(raw: unknown): string {
  let parsed: URL
  try {
    parsed = new URL(String(raw))
  } catch {
    throw new Error('update asset URL is invalid')
  }
  if (parsed.protocol !== 'https:' || !ASSET_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(`update asset host not allowed: ${parsed.hostname}`)
  }
  return parsed.toString()
}

/**
 * 运行时读 token：只认环境变量，绝不落盘、绝不进日志。
 * 公开仓库读 latest 不强制要 token；带上只是为了避开匿名限流。
 */
function runtimeToken(): string | null {
  for (const name of ['GITHUB_TOKEN', 'GH_TOKEN'] as const) {
    const value = process.env[name]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return null
}

export function createUpdateService(options: UpdateServiceOptions = {}): UpdateService {
  const ownDir = path.dirname(fileURLToPath(import.meta.url))
  // 默认更新「自己所在的包」：dist/core/update.js 往上两层即包根目录。
  const packageRoot = options.packageRoot ?? path.resolve(ownDir, '..', '..')
  const fetchImpl: UpdateFetchLike = options.fetchImpl ?? ((url, init) => fetch(url, init))
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const token = options.token === undefined ? runtimeToken() : options.token
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'dsh-bazaar-updater',
    ...(token !== null && token !== undefined && token !== ''
      ? { Authorization: `Bearer ${token}` }
      : {}),
  }
  const headersOf = (extra?: Record<string, string>): Record<string, string> => ({
    ...headers,
    ...(extra ?? {}),
  })
  let currentVersion: string | null = options.currentVersion ?? null

  async function readCurrentVersion(): Promise<string> {
    if (currentVersion !== null) return currentVersion
    const parsed: unknown = JSON.parse(
      await readFile(path.join(packageRoot, 'package.json'), 'utf8'),
    )
    const manifest =
      parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
    currentVersion = String(manifest.version ?? '0.0.0')
    return currentVersion
  }

  async function check(): Promise<UpdateCheckResult> {
    const version = await readCurrentVersion()
    const url = `${GITHUB_API}/repos/${GITHUB_REPO}/releases/latest`
    const response = await fetchImpl(url, {
      headers: headersOf(),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) {
      throw new Error(`check update failed (${response.status})`)
    }
    const rawData: unknown = typeof response.json === 'function' ? await response.json() : {}
    const data: Record<string, unknown> =
      rawData !== null && typeof rawData === 'object' ? (rawData as Record<string, unknown>) : {}
    const latestVersion = String(data.tag_name ?? '').replace(/^v/i, '')
    const rawAssets = Array.isArray(data.assets) ? data.assets : []
    const foundAsset = rawAssets.find((item): item is Record<string, unknown> => {
      if (item === null || typeof item !== 'object') return false
      const name = (item as Record<string, unknown>).name
      return typeof name === 'string' && /\.tgz$/i.test(name)
    })
    return {
      currentVersion: version,
      latestVersion,
      updateAvailable: latestVersion !== '' && compareVersions(latestVersion, version) > 0,
      htmlUrl:
        typeof data.html_url === 'string'
          ? data.html_url
          : `${GITHUB_API}/repos/${GITHUB_REPO}/releases/latest`,
      assetUrl:
        typeof foundAsset?.browser_download_url === 'string'
          ? foundAsset.browser_download_url
          : null,
      assetName: typeof foundAsset?.name === 'string' ? foundAsset.name : null,
      assetDigest: typeof foundAsset?.digest === 'string' ? foundAsset.digest : null,
      publishedAt: typeof data.published_at === 'string' ? data.published_at : null,
      notes: typeof data.body === 'string' ? data.body.slice(0, 2000) : null,
    }
  }

  async function install(): Promise<UpdateInstallResult> {
    const info = await check()
    if (info.updateAvailable !== true) {
      return {
        ok: true,
        alreadyCurrent: true,
        version: info.currentVersion,
        message: '当前已是最新版本',
      }
    }
    if (info.assetUrl === null) throw new Error('latest release has no tgz asset')

    const response = await fetchImpl(assertAssetUrl(info.assetUrl), {
      headers: headersOf(),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) throw new Error(`download update failed (${response.status})`)
    const arrayBuf =
      typeof response.arrayBuffer === 'function' ? await response.arrayBuffer() : new ArrayBuffer(0)
    const bytes = Buffer.from(arrayBuf)
    const expected =
      typeof info.assetDigest === 'string' && info.assetDigest.startsWith('sha256:')
        ? info.assetDigest.slice('sha256:'.length)
        : null
    if (expected !== null) {
      const actual = createHash('sha256').update(bytes).digest('hex')
      if (actual.toLowerCase() !== expected.toLowerCase()) {
        throw new Error('update asset sha256 mismatch — refusing to install')
      }
    }

    const parent = path.dirname(packageRoot)
    const stage = await mkdtemp(path.join(os.tmpdir(), 'dsh-bazaar-update-'))
    try {
      const archive = path.join(stage, 'package.tgz')
      const unpacked = path.join(stage, 'unpacked')
      await writeFile(archive, bytes)
      await mkdir(unpacked, { recursive: true })
      // npm pack 的产物顶层是 package/，strip:1 把这一层剥掉；tar.x 默认拒绝路径穿越。
      await tarExtract({ file: archive, cwd: unpacked, strip: 1 })
      // 先验证结构再动现网副本：解出来的不是本插件就立刻停手（兼容新 dist/ 与旧 lib/ 入口）。
      await readFile(path.join(unpacked, 'package.json'), 'utf8')
      try {
        await readFile(path.join(unpacked, 'dist', 'index.js'), 'utf8')
      } catch {
        await readFile(path.join(unpacked, 'lib', 'index.js'), 'utf8')
      }

      const backup = path.join(
        parent,
        `${path.basename(packageRoot)}.bak-${info.currentVersion}-${Date.now()}`,
      )
      await cp(packageRoot, backup, { recursive: true })
      // 逐文件覆盖而不是重命名目录：运行中的包目录可能仍被占用，重命名会失败。
      await cp(unpacked, packageRoot, { recursive: true, force: true })
      currentVersion = info.latestVersion
      options.logger?.info?.(`bazaar: updated to ${info.latestVersion}, backup at ${backup}`)
      return {
        ok: true,
        alreadyCurrent: false,
        version: info.latestVersion,
        backup,
        message: `已更新到 v${info.latestVersion}；请重启 DSH 生效。`,
      }
    } finally {
      await rm(stage, { recursive: true, force: true })
    }
  }

  return {
    check,
    install,
    compareVersions,
    get currentVersion(): string | null {
      return currentVersion
    },
  }
}
