import { promises as fs, type Dirent } from 'node:fs'
import path from 'node:path'
import { unzipSync } from 'fflate'
import { x as extractTar } from 'tar'
import { parse as parseYaml } from 'yaml'
import type { PlainObject } from '../types/common.js'
import {
  ensureDir,
  expandHome,
  messageOf,
  readJson,
  renameWithRetry,
  safeJoin,
  sha256,
  truncate,
  writeJsonAtomic,
} from './util.js'

const PLUGIN_DIRS = ['.codebuddy-plugin', '.workbuddy-plugin'] as const
const ALLOWED_PREFIXES = [
  '.codebuddy-plugin/',
  '.workbuddy-plugin/',
  'agents/',
  'skills/',
  'avatars/',
  'license/',
  'README.md',
] as const
const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

export interface BundleExpertInput {
  id?: string
  plugin?: string
  agentName?: string
  displayName?: unknown
  version?: string | null
  plugin_version?: string | null
  updatedAt?: string | null
  promptFile?: string | null
  [key: string]: unknown
}

export interface LocalExpertRecord {
  id: string
  plugin: string
  agentName: string
  displayName: string | null
  profession: string | null
  description: string | null
  categoryId: string | null
  version: string | null
  source: 'local'
  path: string
  [key: string]: unknown
}

export interface ResolvedBundleArchive {
  url: string
  kind: 'zip' | 'tar' | string
  auth?: boolean
}

export interface DownloadedArchiveResult {
  bytes: number
  sha256: string
}

export interface BundleMarketAdapter {
  resolveBundle?: (
    expert: BundleExpertInput,
  ) => Promise<ResolvedBundleArchive> | ResolvedBundleArchive
  bundleUrl?: (expert: BundleExpertInput) => string
  download?: (
    url: string,
    destination: string,
    maxBytes: number,
    options?: { auth?: boolean },
  ) => Promise<DownloadedArchiveResult>
}

export interface BundleStoreOptions {
  cacheDir?: string
  market?: BundleMarketAdapter
  localRoots?: string[]
  maxBytes?: number
  maxFiles?: number
  maxPromptChars?: number
  maxSkillBodyChars?: number
}

export interface SkillInvocation {
  modelInvocable: boolean
  userInvocable: boolean
}

export interface ParsedBundleSkill {
  name: string
  description: string
  whenToUse: string | undefined
  content: string
  path: string
  root: string
  invocation: SkillInvocation
}

export interface ParsedBundle {
  expert: BundleExpertInput
  source: string
  root: string
  displayName: string | null
  version: string | null
  prompt: string
  promptChars: number
  promptTruncated: boolean
  skills: ParsedBundleSkill[]
  warnings: string[]
}

interface BundleCacheMeta {
  source?: string
  url?: string
  kind?: string
  sha256?: string
  bytes?: number
  expertId?: string
  plugin?: string
  extractedAt?: string
}

function isPlainRecord(value: unknown): value is PlainObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Accept both flat archives (`.codebuddy-plugin/...`) and archives wrapped in a
 * single top-level directory (`my-expert/.codebuddy-plugin/...`).
 */
function isAllowedBundlePath(normalized: string): boolean {
  const candidates = [normalized]
  const slash = normalized.indexOf('/')
  if (slash > 0) candidates.push(normalized.slice(slash + 1))
  return candidates.some((candidate) => {
    return ALLOWED_PREFIXES.some((prefix) => candidate === prefix || candidate.startsWith(prefix))
  })
}

function normalizeLocalText(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') return value
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    const localized = record.zh ?? record.en
    if (localized === null || localized === undefined) return null
    return typeof localized === 'string' ? localized : String(localized)
  }
  return String(value)
}

function frontmatter(text: string): { meta: PlainObject; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text)
  if (match === null) return { meta: {}, body: text }
  try {
    const parsed: unknown = parseYaml(match[1] ?? '')
    return {
      meta: isPlainRecord(parsed) ? parsed : {},
      body: text.slice(match[0].length),
    }
  } catch {
    return { meta: {}, body: text.slice(match[0].length) }
  }
}

function asBoolean(value: unknown, fallback: boolean): boolean {
  if (typeof value === 'boolean') return value
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase()
    if (['true', 'yes', 'on', '1'].includes(normalized)) return true
    if (['false', 'no', 'off', '0'].includes(normalized)) return false
  }
  return fallback
}

/**
 * Download, safely extract and parse a WorkBuddy expert bundle.
 *
 * A bundle is data, never code: only markdown, avatars and licenses are read,
 * symlinks and path traversal are rejected, and nothing is executed.
 */
export class BundleStore {
  cacheDir: string
  market: BundleMarketAdapter | undefined
  localRoots: string[]
  maxBytes: number
  maxFiles: number
  maxPromptChars: number
  maxSkillBodyChars: number
  bundlesDir: string
  downloadsDir: string

  constructor(options: BundleStoreOptions = {}) {
    this.cacheDir = options.cacheDir ?? ''
    this.market = options.market
    this.localRoots = (options.localRoots ?? []).map((root) => expandHome(root))
    this.maxBytes = options.maxBytes ?? 50 * 1024 * 1024
    this.maxFiles = options.maxFiles ?? 2000
    this.maxPromptChars = options.maxPromptChars ?? 60000
    this.maxSkillBodyChars = options.maxSkillBodyChars ?? 200000
    this.bundlesDir = path.join(this.cacheDir, 'bundles')
    this.downloadsDir = path.join(this.cacheDir, 'downloads')
  }

  async listLocal(): Promise<LocalExpertRecord[]> {
    const found: LocalExpertRecord[] = []
    const seen = new Set<string>()
    for (const root of this.localRoots) {
      let entries: Dirent[] = []
      try {
        entries = await fs.readdir(root, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        const candidate = path.join(root, entry.name)
        for (const dir of PLUGIN_DIRS) {
          try {
            const raw: unknown = JSON.parse(
              await fs.readFile(path.join(candidate, dir, 'plugin.json'), 'utf8'),
            )
            if (!isPlainRecord(raw)) continue
            const pluginJson = raw
            const plugin = String(pluginJson.plugin ?? pluginJson.name ?? entry.name)
            if (seen.has(plugin)) break
            seen.add(plugin)
            found.push({
              id: String(pluginJson.name ?? entry.name),
              plugin,
              agentName: typeof pluginJson.agentName === 'string' ? pluginJson.agentName : plugin,
              displayName: normalizeLocalText(pluginJson.displayName),
              profession: normalizeLocalText(pluginJson.profession),
              description: normalizeLocalText(
                pluginJson.displayDescription ?? pluginJson.description,
              ),
              categoryId: typeof pluginJson.categoryId === 'string' ? pluginJson.categoryId : null,
              version: typeof pluginJson.version === 'string' ? pluginJson.version : null,
              source: 'local',
              path: candidate,
            })
            break
          } catch {
            continue
          }
        }
      }
    }
    return found
  }

  async ensure(expert: BundleExpertInput): Promise<ParsedBundle> {
    const local = await this.findLocal(expert)
    if (local !== undefined) {
      return this.parse(local.root, expert, 'local')
    }

    const plugin = expert?.plugin ?? expert?.agentName ?? expert?.id
    const version = expert?.version ?? expert?.plugin_version ?? ''
    const cacheKey = sha256(`${plugin}@${version}@${expert?.updatedAt ?? expert?.id ?? ''}`).slice(
      0,
      16,
    )
    const safePlugin =
      String(plugin)
        .replace(/[^a-zA-Z0-9._-]/g, '_')
        .slice(0, 64) || 'expert'
    const root = path.join(this.bundlesDir, `${safePlugin}-${cacheKey}`)
    const meta = await readJson<BundleCacheMeta>(path.join(root, '.bazaar-bundle.json'))
    if (meta !== undefined) {
      return this.parse(root, expert, typeof meta.source === 'string' ? meta.source : 'market')
    }

    if (this.market === undefined) {
      throw new Error('bundle market client is not configured')
    }
    const resolved: ResolvedBundleArchive =
      typeof this.market.resolveBundle === 'function'
        ? await this.market.resolveBundle(expert)
        : typeof this.market.bundleUrl === 'function'
          ? { url: this.market.bundleUrl(expert), kind: 'tar', auth: true }
          : (() => {
              throw new Error('bundle market client has neither resolveBundle nor bundleUrl')
            })()
    if (typeof this.market.download !== 'function') {
      throw new Error('bundle market client has no download method')
    }
    const extension = resolved.kind === 'zip' ? '.zip' : '.tar.gz'
    const archivePath = path.join(this.downloadsDir, `${safePlugin}-${cacheKey}${extension}`)
    const downloaded = await this.market.download(resolved.url, archivePath, this.maxBytes, {
      auth: resolved.auth === true,
    })
    const tempRoot = `${root}.tmp-${process.pid}-${Date.now().toString(36)}`
    await fs.rm(tempRoot, { recursive: true, force: true })
    await ensureDir(tempRoot)
    try {
      if (resolved.kind === 'zip') {
        await this.extractZipSafely(archivePath, tempRoot)
      } else {
        await this.extractSafely(archivePath, tempRoot)
      }
      await this.promote(tempRoot, root)
      await writeJsonAtomic(path.join(root, '.bazaar-bundle.json'), {
        source: 'market',
        url: resolved.url,
        kind: resolved.kind,
        sha256: downloaded.sha256,
        bytes: downloaded.bytes,
        expertId: expert.id,
        plugin,
        extractedAt: new Date().toISOString(),
      })
    } catch (error) {
      await fs.rm(tempRoot, { recursive: true, force: true })
      throw error
    }
    return this.parse(root, expert, 'market')
  }

  async findLocal(
    expert: BundleExpertInput | null | undefined,
  ): Promise<{ root: string } | undefined> {
    const plugin = expert?.plugin ?? expert?.agentName ?? expert?.id
    if (typeof plugin !== 'string' || plugin.trim() === '') return undefined
    for (const root of this.localRoots) {
      const candidate = safeJoin(root, plugin)
      if (candidate === undefined) continue
      for (const dir of PLUGIN_DIRS) {
        try {
          await fs.access(path.join(candidate, dir, 'plugin.json'))
          return { root: candidate }
        } catch {
          continue
        }
      }
    }
    return undefined
  }

  async extractSafely(tarPath: string, destination: string): Promise<void> {
    let entries = 0
    let total = 0
    await extractTar({
      file: tarPath,
      cwd: destination,
      preservePaths: false,
      noChmod: true,
      filter: (entryPath, entry) => {
        const normalized = entryPath.replaceAll('\\', '/').replace(/^\.\//, '')
        if (normalized.startsWith('/') || normalized.split('/').includes('..')) return false
        if ('type' in entry && (entry.type === 'SymbolicLink' || entry.type === 'Link')) {
          return false
        }
        if (!isAllowedBundlePath(normalized)) return false
        entries += 1
        if (entries > this.maxFiles) return false
        return true
      },
      onentry: (entry) => {
        total += Number(entry.size ?? 0)
        if (total > this.maxBytes) throw new Error('bundle exceeds the uncompressed size limit')
      },
    })
  }

  /**
   * Extract a ZIP bundle without ever writing outside `destination`.
   *
   * `fflate` inflates into memory, so entry sizes are checked before any
   * decompression happens. The live market serves ZIP files; the public
   * snapshot serves tarballs.
   */
  async extractZipSafely(zipPath: string, destination: string): Promise<void> {
    const buffer = await fs.readFile(zipPath)
    let entries = 0
    let total = 0
    const files = unzipSync(new Uint8Array(buffer), {
      filter: (info) => {
        const normalized = String(info.name ?? '').replaceAll('\\', '/')
        if (normalized === '' || normalized.endsWith('/')) return false
        if (normalized.startsWith('/') || normalized.split('/').includes('..')) return false
        if (!isAllowedBundlePath(normalized)) return false
        entries += 1
        if (entries > this.maxFiles) return false
        total += Number(info.originalSize ?? info.size ?? 0)
        if (total > this.maxBytes) throw new Error('bundle exceeds the uncompressed size limit')
        return true
      },
    })
    for (const [name, data] of Object.entries(files)) {
      const normalized = name.replaceAll('\\', '/')
      const target = safeJoin(destination, normalized)
      if (target === undefined) continue
      await ensureDir(path.dirname(target))
      await fs.writeFile(target, Buffer.from(data), { mode: 0o600 })
    }
  }

  /**
   * Some archives wrap everything in one directory, some are flat. Move
   * whichever layout we got into `root`.
   */
  async promote(staging: string, root: string): Promise<void> {
    let sourceRoot = staging
    const hasPlugin = async (candidate: string): Promise<boolean> => {
      for (const dir of PLUGIN_DIRS) {
        try {
          await fs.access(path.join(candidate, dir, 'plugin.json'))
          return true
        } catch {
          continue
        }
      }
      return false
    }
    if (!(await hasPlugin(staging))) {
      const entries = await fs.readdir(staging, { withFileTypes: true }).catch((): Dirent[] => [])
      const directories = entries.filter((entry) => entry.isDirectory())
      const soleDir = directories.length === 1 ? directories[0] : undefined
      if (soleDir !== undefined) {
        const candidate = path.join(staging, soleDir.name)
        if (await hasPlugin(candidate)) sourceRoot = candidate
      }
    }
    await fs.rm(root, { recursive: true, force: true })
    await ensureDir(path.dirname(root))
    // 目录 rename 在 Windows 上最容易吃到瞬时 EPERM：刚写完的树里只要还有一个
    // 句柄（杀毒扫描、索引器、上一个 rm 的延迟释放）没放掉，rename 就拒一次。
    // 走 renameWithRetry 而不是裸 fs.rename——裸调用会让一次解压整包失败，
    // 而失败点是「原子换目录」这一步，重试是最小且语义不变的修法。
    if (sourceRoot === staging) {
      await renameWithRetry(staging, root)
    } else {
      await renameWithRetry(sourceRoot, root)
      await fs.rm(staging, { recursive: true, force: true })
    }
  }

  async parse(root: string, expert: BundleExpertInput, source: string): Promise<ParsedBundle> {
    const pluginJson = await this.readPluginJson(root)
    const promptRel = await this.resolvePromptPath(root, pluginJson, expert)
    if (promptRel === undefined) throw new Error('expert bundle has no agent prompt')
    const rawPrompt = await fs.readFile(promptRel, 'utf8')
    const prompt = truncate(rawPrompt, this.maxPromptChars)

    const skillPaths: unknown[] = Array.isArray(pluginJson.skills)
      ? pluginJson.skills
      : await this.scanSkills(root)
    const warnings: string[] = []
    const skills: ParsedBundleSkill[] = []
    for (const rel of skillPaths) {
      try {
        if (typeof rel !== 'string') throw new TypeError('skill path must be a string')
        const skill = await this.readSkill(root, rel)
        if (skill !== undefined) skills.push(skill)
      } catch (error) {
        warnings.push(`skill skipped: ${String(rel)}: ${messageOf(error)}`)
      }
    }

    return {
      expert,
      source,
      root,
      displayName: normalizeLocalText(pluginJson.displayName ?? pluginJson.profession),
      version: typeof pluginJson.version === 'string' ? pluginJson.version : null,
      prompt: prompt.text,
      promptChars: rawPrompt.length,
      promptTruncated: prompt.truncated,
      skills: skills.slice(0, 64),
      warnings,
    }
  }

  async readPluginJson(root: string): Promise<PlainObject> {
    for (const dir of PLUGIN_DIRS) {
      const file = path.join(root, dir, 'plugin.json')
      try {
        const parsed: unknown = JSON.parse(await fs.readFile(file, 'utf8'))
        if (isPlainRecord(parsed)) return parsed
      } catch {
        continue
      }
    }
    // 穷尽全部候选目录后才报错；文案列出所有找过的位置，而不是把「两个目录都没有」
    // 说成「没有 .codebuddy-plugin/plugin.json」（误导排障：真实包可能只带另一目录名）。
    throw new Error(
      `expert bundle has no plugin.json in: ${PLUGIN_DIRS.map((dir) => `${dir}/plugin.json`).join(', ')}`,
    )
  }

  async resolvePromptPath(
    root: string,
    pluginJson: PlainObject,
    expert: BundleExpertInput | null | undefined,
  ): Promise<string | undefined> {
    const agents = Array.isArray(pluginJson.agents) ? pluginJson.agents : []
    const firstAgent: unknown = agents[0]
    if (typeof firstAgent === 'string') {
      const target = safeJoin(root, firstAgent)
      if (target !== undefined) {
        try {
          await fs.access(target)
          return target
        } catch {
          // fall through to the manifest promptFile
        }
      }
    }
    if (typeof expert?.promptFile === 'string') {
      const plugin = expert.plugin ?? expert.agentName ?? expert.id
      const prefix = `/plugins/${plugin}/`
      const rel = expert.promptFile.startsWith(prefix)
        ? expert.promptFile.slice(prefix.length)
        : expert.promptFile.replace(/^\/+/, '')
      const target = safeJoin(root, rel)
      if (target !== undefined) {
        try {
          await fs.access(target)
          return target
        } catch {
          return undefined
        }
      }
    }
    return undefined
  }

  async scanSkills(root: string): Promise<string[]> {
    const dir = path.join(root, 'skills')
    let entries: Dirent[] = []
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return []
    }
    return entries.filter((entry) => entry.isDirectory()).map((entry) => `skills/${entry.name}`)
  }

  async readSkill(root: string, relative: string): Promise<ParsedBundleSkill> {
    let target = safeJoin(root, relative)
    if (target === undefined) throw new Error('skill path escapes the bundle root')
    let stat = await fs.stat(target).catch(() => undefined)
    if (stat === undefined) throw new Error('skill path does not exist')
    if (stat.isDirectory()) {
      target = path.join(target, 'SKILL.md')
      stat = await fs.stat(target).catch(() => undefined)
      if (stat === undefined) throw new Error('skill directory has no SKILL.md')
    }
    if (!stat.isFile()) throw new Error('skill path is not a file')

    const text = await fs.readFile(target, 'utf8')
    const { meta, body } = frontmatter(text)
    const base = path.basename(target)
    const fallbackName =
      base === 'SKILL.md'
        ? path.basename(path.dirname(target))
        : path.basename(target, path.extname(target))
    const name = String(meta.name ?? fallbackName)
    if (!SKILL_NAME.test(name)) throw new Error(`invalid skill name: ${name}`)
    const description = String(meta.description ?? '').trim()
    if (description === '') throw new Error(`skill ${name} has no description`)

    const modelInvocable = asBoolean(meta['disable-model-invocation'], false) ? false : true
    const userInvocable = asBoolean(meta['user-invocable'], true)
    const content = truncate(body, this.maxSkillBodyChars)

    return {
      name,
      description,
      whenToUse: typeof meta.whenToUse === 'string' ? meta.whenToUse : undefined,
      content: content.text,
      path: target,
      root: path.dirname(target),
      invocation: { modelInvocable, userInvocable },
    }
  }
}
