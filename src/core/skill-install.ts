import { createHash } from 'node:crypto'
import { promises as fs, type Dirent, type Stats } from 'node:fs'
import path from 'node:path'

import { unzipSync, type Unzipped } from 'fflate'

import { CODES } from '../provider/errors.js'
import type { PlainObject } from '../types/common.js'
import { assertAllowedUrl } from './auth.js'
import { messageOf, renameWithRetry } from './util.js'

/**
 * Install one WorkBuddy skill-market skill into the current workspace.
 *
 * Why a real install instead of "copy the ID": the skill loader
 * (`@deepseek-ai/dsh-skill-filesystem`) only discovers skills that sit in a
 * known root, and the *project* root that matters here is
 * `<projectRoot>/.dsh/skills` (`lib/index.js:150-188` of that package). A bare
 * ID is inert — nothing on disk means nothing in `<available_skills>`, so the
 * model never sees the skill. Writing `<workspace>/.dsh/skills/<slug>/SKILL.md`
 * makes the skill appear in the next session's catalog without any extra
 * index file: the directory watcher picks the new root entry up on its own.
 */

const MAX_PACKAGE_BYTES = 32 * 1024 * 1024
const MAX_ENTRIES = 400
const MAX_TOTAL_BYTES = 96 * 1024 * 1024
const DOWNLOAD_TIMEOUT_MS = 60000
const SKILL_DIR_NAME = path.join('.dsh', 'skills')
/**
 * 归属元数据。为什么放在技能目录**内部**：它必须和技能文件一起经受同一次
 * `rename(staging, target)`，否则「文件已落地、归属还没写」这个中间态会让冲突检测
 * 在最需要它的那一刻（安装中被打断、并发安装交错）失效。目录内每次覆盖都会被整体替换，
 * 所以天然跟着版本走。
 */
const SKILL_META_FILE = '.bazaar-skill.json'

export interface SkillError extends Error {
  code: string
  details?: PlainObject
}

export type SkillMeta = {
  providerId: string | null
  skillId: string | null
  slug: string | null
  installedAt: string | null
}

export interface SkillSlugInput {
  name?: unknown
  skill_id?: unknown
  id?: unknown
}

export type SkillFrontmatter = {
  name: string | null
  description: string | null
  version: string | null
  displayName: string | null
}

export type InstalledSkillEntry = {
  slug: string
  path: string
  name: string
  displayName: string
  description: string
  version: string | null
  updatedAt: number | null
  providerId: string | null
}

export type InstallLockOutcome = {
  acquired: boolean
  forced: boolean
}

export interface InstallLockOptions {
  lockDir?: string
  lockTimeoutMs?: number
  lockStaleMs?: number
  force?: boolean
}

export interface SkillFetchHeaders {
  get: (name: string) => string | null
}

export interface SkillFetchResponse {
  ok: boolean
  status: number
  headers: SkillFetchHeaders
  arrayBuffer: () => Promise<ArrayBuffer>
}

export type SkillFetchLike = (url: string, init?: RequestInit) => Promise<SkillFetchResponse>

export interface SkillPortalLike {
  post: (endpoint: string, body: PlainObject) => Promise<unknown>
  listSkills?: (options: { query: string; page: number; pageSize: number }) => Promise<unknown>
}

export interface InstallSkillOptions {
  portal?: SkillPortalLike | null
  skillId?: unknown
  workspace?: string | null
  skillsRootDir?: string | null
  providerId?: string | null
  allowHosts?: readonly string[]
  allowInsecureLoopback?: boolean
  fetchImpl?: SkillFetchLike
  timeoutMs?: number
  lockTimeoutMs?: number
  lockStaleMs?: number
  force?: boolean
}

export type InstalledSkillDetail = {
  slug: string
  providerId: string | null
  path: string
  name: string
  displayName: string
  description: string
  version: string | null
  skillId: string
  marketName: string | null
  packagePrefix: string | null
  filename: string | null
  expiresAt: number | null
}

export type InstallSkillResult = {
  ok: true
  installed: InstalledSkillDetail
  files: string[]
  bytes: number
  packageBytes: number
  fingerprintChecked: boolean
  forcedLock: boolean
  workspaceRoot: string
  projectRoot: string
}

export interface UninstallSkillOptions {
  slug?: unknown
  providerId?: string | null
  workspace?: string | null
  force?: boolean
}

export type UninstallSkillResult = {
  ok: true
  removed: boolean
  slug: string
  path: string
  providerId: string | null
  workspaceRoot: string
  projectRoot: string
}

function asRecord(value: unknown): PlainObject | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  return value as PlainObject
}

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code
    return typeof code === 'string' ? code : undefined
  }
  return undefined
}

/** 带 BAZAAR_* 码的 Error：契约要求域方法返信封，但安装走的是异常路径，码挂在 error.code 上。 */
function skillError(code: string, message: string, details?: PlainObject): SkillError {
  const error = new Error(message) as SkillError
  error.code = code
  if (details !== undefined) error.details = details
  return error
}

/** 读一个已装技能目录的归属；目录不存在或元数据读不动都按「无归属」处理，不抛。 */
async function readSkillMeta(dir: string): Promise<SkillMeta | null> {
  let text: string
  try {
    text = await fs.readFile(path.join(dir, SKILL_META_FILE), 'utf8')
  } catch {
    return null
  }
  try {
    const parsed: unknown = JSON.parse(text)
    if (parsed === null || typeof parsed !== 'object') return null
    const record = parsed as PlainObject
    return {
      providerId:
        typeof record.providerId === 'string' && record.providerId !== ''
          ? record.providerId
          : null,
      skillId: typeof record.skillId === 'string' ? record.skillId : null,
      slug: typeof record.slug === 'string' ? record.slug : null,
      installedAt: typeof record.installedAt === 'string' ? record.installedAt : null,
    }
  } catch {
    return null
  }
}

/**
 * 同名目录的归属判定（3.7）。三种情况：
 *   - 没有目录 / 没有归属记录：视为可接管（旧版本装出来的目录没有元数据，不该把升级挡死）
 *   - 归属就是自己：放行（同库重装 = 升级）
 *   - 归属是别人（或自己匿名而目录有主）：SKILL_NAME_CONFLICT，点名已有来源，且**不动内容**
 *
 * force 只用于破残留锁，不参与这里的判定：客户端绕过禁用态提交 force 仍然要拿到冲突。
 */
async function assertSkillOwnership(
  target: string,
  providerId: string | null,
): Promise<SkillMeta | null> {
  const owner = await readSkillMeta(target)
  if (owner === null || owner.providerId === null) return owner
  if (owner.providerId === providerId) return owner
  const slug = path.basename(target)
  const ownerLabel = owner.providerId
  const requesterLabel = providerId === null ? '（未声明 providerId）' : providerId
  throw skillError(
    CODES.SKILL_NAME_CONFLICT,
    'skill ' +
      slug +
      ' 已经由 provider ' +
      ownerLabel +
      ' 安装，本次来自 ' +
      requesterLabel +
      '；技能目录跨库共用，改去解冲突请先在' +
      ownerLabel +
      ' 侧卸载',
    { slug, existingProviderId: ownerLabel, providerId },
  )
}

/** Skill ids look like `skill_2095070772061040640`; the slug is the market `name`. */
export function skillSlug(skill?: SkillSlugInput | null): string {
  const candidate = typeof skill?.name === 'string' ? skill.name.trim() : ''
  if (candidate !== '' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(candidate)) return candidate
  const fallback = String(skill?.skill_id ?? skill?.id ?? '').trim()
  const cleaned = fallback.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
  if (cleaned === '') throw skillError(CODES.SKILL_SLUG_INVALID, 'skill has no usable name or id')
  return cleaned.slice(0, 64)
}

/** Minimal YAML frontmatter reader: the few scalar keys a skill catalog needs. */
export function parseSkillFrontmatter(text: unknown): SkillFrontmatter {
  const source = typeof text === 'string' ? text : ''
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(source)
  const result: SkillFrontmatter = {
    name: null,
    description: null,
    version: null,
    displayName: null,
  }
  if (match === null) return result
  const block = match[1] ?? ''
  for (const line of block.split(/\r?\n/)) {
    const pair = /^([A-Za-z0-9_-]+)\s*:\s*(.+)$/.exec(line)
    if (pair === null) continue
    const key = pair[1]
    const rawValue = pair[2]
    if (key === undefined || rawValue === undefined) continue
    const raw = rawValue.trim().replace(/^['"]|['"]$/g, '')
    if (key === 'name') result.name = raw
    else if (key === 'description') result.description = raw
    else if (key === 'version') result.version = raw
    else if (key === 'display_name') result.displayName = raw
  }
  return result
}

function skillsRoot(workspace?: string | null): string {
  const root =
    typeof workspace === 'string' && workspace.trim() !== '' ? workspace.trim() : process.cwd()
  return path.join(path.resolve(root), SKILL_DIR_NAME)
}

/**
 * The loader's project root is the nearest ancestor with a `.git` entry, not the
 * shell's cwd (`dsh-skill-filesystem` src/index.ts:937-947). A workspace nested
 * inside a repo therefore has to install into the REPO's `.dsh/skills`, or the
 * skill lands somewhere the loader never scans: "installed but invisible".
 */
export async function projectRootOf(workspace?: string | null): Promise<string> {
  const start = path.resolve(
    typeof workspace === 'string' && workspace.trim() !== '' ? workspace.trim() : process.cwd(),
  )
  let current = start
  for (let depth = 0; depth < 40; depth += 1) {
    try {
      const stat = await fs.stat(path.join(current, '.git'))
      if (stat !== null) return current
    } catch {
      // 没有 .git 就继续往上；到了根还没有就用起始目录。
    }
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return start
}

/**
 * Skills already on disk in the workspace, keyed by directory name.
 * Read-only: an empty list is a legitimate answer, a broken SKILL.md is skipped
 * rather than failing the whole listing.
 */
export async function listInstalledSkills(
  workspace?: string | null,
): Promise<InstalledSkillEntry[]> {
  // 和 installSkill 用同一个根：否则"装到 repo 根、却在子目录里列不出"。
  const root = skillsRoot(await projectRootOf(workspace))
  let entries: Dirent<string>[]
  try {
    entries = await fs.readdir(root, { withFileTypes: true })
  } catch (error) {
    if (errorCodeOf(error) === 'ENOENT') return []
    throw error
  }
  const installed: InstalledSkillEntry[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    const dir = path.join(root, entry.name)
    let text: string
    try {
      text = await fs.readFile(path.join(dir, 'SKILL.md'), 'utf8')
    } catch {
      continue
    }
    const meta = parseSkillFrontmatter(text)
    const owner = await readSkillMeta(dir)
    let stat: Stats | undefined
    try {
      stat = await fs.stat(path.join(dir, 'SKILL.md'))
    } catch {
      stat = undefined
    }
    installed.push({
      slug: entry.name,
      path: dir,
      name: meta.name ?? entry.name,
      displayName: meta.displayName ?? meta.name ?? entry.name,
      description: meta.description ?? '',
      version: meta.version ?? null,
      updatedAt: stat === undefined ? null : stat.mtimeMs,
      // 归属：面板按库分组、跨库冲突提示都靠它。没有元数据的老目录如实报 null。
      providerId: owner === null ? null : owner.providerId,
    })
  }
  installed.sort((a, b) => String(a.slug).localeCompare(String(b.slug)))
  return installed
}

/* ───────────────────────── install serialization ───────────────────────── */

/**
 * Two concurrent installs of the same slug used to interleave `rm(target)` and
 * `rename(staging, target)`, which can leave a half-written skill or lose files
 * from the other install. Serialization happens on two levels because the panel
 * and the `bazaar_helper` tool are different processes:
 *
 *   - in-process: a promise chain per target path (fast, no syscalls)
 *   - cross-process: `<root>/.lock-<slug>` created with `mkdir`, which is the
 *     one filesystem primitive that fails atomically with EEXIST on Windows,
 *     macOS and Linux alike
 *
 * The lock directory is dot-prefixed so `listInstalledSkills` skips it, and a
 * stale lock older than `LOCK_STALE_MS` is broken rather than wedging installs
 * forever after a crashed process.
 *
 * `force` skips the staleness wait entirely and breaks whatever lock is there.
 * It exists because the only automatic escape is the 5 minute mtime window, and
 * a lock left behind by a killed process that was created seconds ago still
 * blocks every install of that one skill for the full timeout — the operator
 * can see it is their own dead install, so let them say so.
 */
const LOCK_TIMEOUT_MS = 30000
const LOCK_STALE_MS = 5 * 60 * 1000
const LOCK_RETRY_MS = 40
const installQueues = new Map<string, Promise<void>>()

async function acquireDirLock(
  lockDir: string,
  options: InstallLockOptions = {},
): Promise<InstallLockOutcome> {
  const deadline = Date.now() + (Number(options.lockTimeoutMs) || LOCK_TIMEOUT_MS)
  const staleMs = Number(options.lockStaleMs) || LOCK_STALE_MS
  const force = options.force === true
  let forced = false
  for (;;) {
    try {
      // 锁住的是「技能根目录下的一个 .lock-<slug>」，而根目录本身可能还不存在
      // （没装过任何技能的 workspace 直接卸载就是不存在的场景）：先建父目录。
      // 父目录用 recursive，锁目录仍用 recursive:false——锁定语义靠 EEXIST。
      await fs.mkdir(path.dirname(lockDir), { recursive: true })
      await fs.mkdir(lockDir, { recursive: false })
      await fs
        .writeFile(
          path.join(lockDir, 'owner.json'),
          JSON.stringify({ pid: process.pid, at: new Date().toISOString() }),
          'utf8',
        )
        .catch(() => undefined)
      return { acquired: true, forced }
    } catch (error) {
      if (errorCodeOf(error) !== 'EEXIST') {
        // ENOTDIR/EACCES: the parent is unusable, surface it instead of spinning.
        throw error
      }
      let stat: Stats
      try {
        stat = await fs.stat(lockDir)
      } catch {
        // The holder released it between mkdir and stat: try again immediately.
        continue
      }
      const stale = Date.now() - stat.mtimeMs > staleMs
      // `force` breaks the lock once; a second EEXIST means someone else took it
      // between our rm and mkdir, so from then on behave like a normal waiter
      // instead of stealing from a live install in a loop.
      if (stale || (force && forced === false)) {
        await fs.rm(lockDir, { recursive: true, force: true }).catch(() => undefined)
        if (!stale) forced = true
        continue
      }
      if (Date.now() > deadline) {
        throw new Error(`another skill install is still running (${lockDir})`)
      }
      await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS))
    }
  }
}

async function releaseDirLock(lockDir: string): Promise<void> {
  await fs.rm(lockDir, { recursive: true, force: true }).catch(() => undefined)
}

/**
 * Move the staging directory onto the skill directory.
 *
 * Windows refuses the rename while any handle is still open on the source or
 * the destination — routine right after `fs.rm(target)` and while a scanner
 * reads the freshly written staging files. `renameWithRetry` (src/core/util.ts)
 * absorbs those transient refusals; a permanent failure still surfaces with
 * its original code.
 */
async function renameIntoPlace(staging: string, target: string): Promise<void> {
  await renameWithRetry(staging, target)
}

/**
 * Run `fn` while holding the install lock for `lockKey`. `lockDir` is the
 * cross-process handle; pass `undefined` to keep only the in-process queue
 * (tests do this so they never touch the real skills root).
 *
 * `fn` receives the lock outcome (`{ acquired, forced }`) so a caller can tell
 * the operator that a stale lock was broken; existing callers that ignore the
 * argument keep working.
 */
export async function withInstallLock<T>(
  lockKey: string,
  fn: (lock: InstallLockOutcome) => Promise<T> | T,
  options: InstallLockOptions = {},
): Promise<T> {
  const previous = installQueues.get(lockKey) ?? Promise.resolve()
  const run = previous.then(async () => {
    const lockDir =
      typeof options.lockDir === 'string' && options.lockDir !== '' ? options.lockDir : undefined
    let lock: InstallLockOutcome = { acquired: false, forced: false }
    if (lockDir !== undefined) lock = await acquireDirLock(lockDir, options)
    try {
      return await fn(lock)
    } finally {
      if (lockDir !== undefined) await releaseDirLock(lockDir)
    }
  })
  // Keep the chain alive after a rejection, and drop the entry once it reaches
  // the tail so a long-lived process does not keep one promise per skill path.
  const settled = run.then(
    () => undefined,
    () => undefined,
  )
  installQueues.set(lockKey, settled)
  try {
    return await run
  } finally {
    if (installQueues.get(lockKey) === settled) installQueues.delete(lockKey)
  }
}

/** Zip entries arrive as `slug/SKILL.md`; strip the shared outer folder when present. */
function stripCommonRoot(names: string[]): { prefix: string; names: string[] } {
  if (names.length === 0) return { prefix: '', names }
  const firstSegments = new Set(
    names.map((name) => (name.includes('/') ? (name.split('/')[0] ?? '') : '')),
  )
  if (firstSegments.size !== 1) return { prefix: '', names }
  const [only] = [...firstSegments]
  if (only === undefined || only === '') return { prefix: '', names }
  return { prefix: `${only}/`, names: names.map((name) => name.slice(only.length + 1)) }
}

function assertSafeEntry(name: unknown): string {
  const normalized = String(name).replace(/\\/g, '/')
  if (normalized === '') {
    throw skillError(CODES.PARAM_INVALID, 'skill package contains an empty path')
  }
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    throw skillError(CODES.PARAM_INVALID, `skill package contains an absolute path: ${normalized}`)
  }
  const segments = normalized.split('/')
  if (segments.some((segment) => segment === '..')) {
    throw skillError(CODES.PARAM_INVALID, `skill package path escapes its directory: ${normalized}`)
  }
  return normalized
}

async function fetchPackage(url: string, options: InstallSkillOptions): Promise<Uint8Array> {
  assertAllowedUrl(url, {
    allowHosts: options.allowHosts ?? [],
    allowInsecureLoopback: options.allowInsecureLoopback === true,
  })
  const fetchImpl: SkillFetchLike = options.fetchImpl ?? globalThis.fetch
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? DOWNLOAD_TIMEOUT_MS)
  try {
    const response = await fetchImpl(url, { signal: controller.signal, redirect: 'follow' })
    if (response.status === 401 || response.status === 403) {
      throw new Error(
        `skill download was rejected (${response.status}); the signed link probably expired, retry the install`,
      )
    }
    if (!response.ok) throw new Error(`skill download failed with HTTP ${response.status}`)
    const declared = Number(response.headers.get('content-length') ?? 0)
    if (Number.isFinite(declared) && declared > MAX_PACKAGE_BYTES) {
      throw skillError(
        CODES.SKILL_PACKAGE_TOO_LARGE,
        `skill package is too large (${declared} bytes)`,
      )
    }
    const bytes = new Uint8Array(await response.arrayBuffer())
    if (bytes.byteLength > MAX_PACKAGE_BYTES) {
      throw skillError(
        CODES.SKILL_PACKAGE_TOO_LARGE,
        `skill package is too large (${bytes.byteLength} bytes)`,
      )
    }
    return bytes
  } finally {
    clearTimeout(timer)
  }
}

function extractMarketSkills(detail: unknown): PlainObject[] {
  const data = asRecord(asRecord(detail)?.data)
  if (!Array.isArray(data?.skills)) return []
  return data.skills.filter((item): item is PlainObject => asRecord(item) !== undefined)
}

/**
 * Fetch detail, download the signed package, unpack it into
 * `<workspace>/.dsh/skills/<slug>/`. Idempotent: an existing install is
 * replaced wholesale, so a re-install never leaves stale files behind.
 */
export async function installSkill(options: InstallSkillOptions = {}): Promise<InstallSkillResult> {
  const { portal } = options
  const skillId = String(options.skillId ?? '').trim()
  if (skillId === '') {
    throw skillError(CODES.PARAM_INVALID, 'skillId is required', { field: 'skillId' })
  }
  if (portal === undefined || portal === null) throw new Error('portal client is not configured')
  const customRoot =
    typeof options.skillsRootDir === 'string' && options.skillsRootDir.trim() !== ''
      ? path.resolve(options.skillsRootDir.trim())
      : undefined
  const workspace = options.workspace
  if (customRoot === undefined && (typeof workspace !== 'string' || workspace.trim() === '')) {
    throw skillError(
      CODES.PARAM_INVALID,
      'workspace is required: skills are installed into <workspace>/.dsh/skills',
      { field: 'workspace' },
    )
  }

  let resolvedSkillId = skillId
  let detail = await portal.post('/operation-platform/market/skill/get-by-ids', {
    skill_ids: [resolvedSkillId],
  })
  let items = extractMarketSkills(detail)
  let skill = items.find((item) => String(item.skill_id ?? '') === resolvedSkillId) ?? items[0]
  if (skill === undefined && typeof portal.listSkills === 'function') {
    // 兼容调用方按 slug/name（如 "pdf"）请求安装：向市场搜索精确匹配项，换取真实 skill_id。
    const search = await portal.listSkills({ query: resolvedSkillId, page: 1, pageSize: 20 })
    const needle = resolvedSkillId.toLowerCase()
    const rawSearchItems = asRecord(search)?.items
    const searchItems = Array.isArray(rawSearchItems)
      ? rawSearchItems.filter((item): item is PlainObject => asRecord(item) !== undefined)
      : []
    const found = searchItems.find(
      (item) =>
        String(item.slug ?? '').toLowerCase() === needle ||
        String(item.name ?? '').toLowerCase() === needle,
    )
    if (found !== undefined && typeof found.id === 'string' && found.id.trim() !== '') {
      resolvedSkillId = found.id.trim()
      detail = await portal.post('/operation-platform/market/skill/get-by-ids', {
        skill_ids: [resolvedSkillId],
      })
      items = extractMarketSkills(detail)
      skill = items.find((item) => String(item.skill_id ?? '') === resolvedSkillId) ?? items[0]
    }
  }
  if (skill === undefined) {
    throw skillError(CODES.PARAM_INVALID, `skill not found in market: ${skillId}`, {
      field: 'skillId',
    })
  }

  // slug 与落位在下载之前就算出来：跨库同名冲突没必要先拖 32 MiB 压缩包才拒绝。
  const providerId =
    typeof options.providerId === 'string' && options.providerId.trim() !== ''
      ? options.providerId.trim()
      : null
  const slug = skillSlug(skill)
  const resolvedWorkspace =
    typeof workspace === 'string' && workspace.trim() !== ''
      ? path.resolve(workspace.trim())
      : (customRoot ?? process.cwd())
  const projectRoot = customRoot ?? (await projectRootOf(resolvedWorkspace))
  const root = customRoot ?? skillsRoot(projectRoot)
  const target = path.join(root, slug)
  const lockDir = path.join(root, `.lock-${slug}`)
  await assertSkillOwnership(target, providerId)

  let downloadUrl = typeof skill.download_url === 'string' ? skill.download_url.trim() : ''
  let filename: string | null = null
  let expiresAt: number | null = null
  if (downloadUrl === '') {
    const signed = await portal.post('/operation-platform/market/skill/download-url', {
      skill_id: resolvedSkillId,
    })
    const signedData = asRecord(asRecord(signed)?.data)
    downloadUrl = typeof signedData?.download_url === 'string' ? signedData.download_url.trim() : ''
    filename = typeof signedData?.filename === 'string' ? signedData.filename : null
    expiresAt = Number(signedData?.expires_at ?? 0) || null
  }
  if (downloadUrl === '') throw new Error(`market returned no download URL for ${resolvedSkillId}`)

  const bytes = await fetchPackage(downloadUrl, options)
  // The market's `fingerprint` is the sha256 of the zip (`get-by-ids` returns it).
  // Verify it when it has that shape: the package is UGC and the SKILL.md lands
  // straight in the model's context, so a swapped transfer should fail loudly.
  const expected =
    typeof skill.fingerprint === 'string' ? skill.fingerprint.trim().toLowerCase() : ''
  const fingerprintChecked = /^[a-f0-9]{64}$/.test(expected)
  if (fingerprintChecked) {
    const actual = createHash('sha256').update(bytes).digest('hex')
    if (actual !== expected) {
      throw new Error(
        `skill package failed its integrity check (sha256 ${actual} != fingerprint ${expected})`,
      )
    }
  }
  let entries: Unzipped
  try {
    entries = unzipSync(bytes)
  } catch (error) {
    throw skillError(
      CODES.PARAM_INVALID,
      `skill package is not a readable zip: ${messageOf(error)}`,
    )
  }

  const names = Object.keys(entries).filter((name) => !name.endsWith('/'))
  if (names.length === 0) throw skillError(CODES.PARAM_INVALID, 'skill package is empty')
  if (names.length > MAX_ENTRIES) {
    throw skillError(
      CODES.SKILL_PACKAGE_TOO_LARGE,
      `skill package has too many files (${names.length})`,
      { entries: names.length, maxEntries: MAX_ENTRIES },
    )
  }
  const { prefix, names: stripped } = stripCommonRoot(names)
  const mapping = names.map((original, index) => ({
    original,
    relative: assertSafeEntry(stripped[index] ?? ''),
  }))
  if (!mapping.some((entry) => /(^|\/)SKILL\.md$/i.test(entry.relative))) {
    throw skillError(
      CODES.PARAM_INVALID,
      'skill package has no SKILL.md; nothing would be loadable',
    )
  }

  let totalBytes = 0
  const written: string[] = []
  let forcedLock = false
  // The lock lives inside the skills root, so the root has to exist before we
  // can take it — creating it is idempotent and cheap.
  await fs.mkdir(root, { recursive: true })
  await withInstallLock(
    target,
    async (lock) => {
      forcedLock = lock !== null && typeof lock === 'object' && lock.forced === true
      // 预检到真正落盘之间可能有另一个进程装过同名目录，拿到锁后按最新现场再判一次。
      await assertSkillOwnership(target, providerId)
      const staging = path.join(root, `.staging-${slug}-${Date.now().toString(36)}`)
      try {
        await fs.mkdir(staging, { recursive: true })
        for (const entry of mapping) {
          const data = entries[entry.original]
          if (data === undefined) continue
          totalBytes += data.byteLength
          if (totalBytes > MAX_TOTAL_BYTES) {
            throw skillError(CODES.SKILL_PACKAGE_TOO_LARGE, 'skill package expands too large', {
              bytes: totalBytes,
              maxTotalBytes: MAX_TOTAL_BYTES,
            })
          }
          const destination = path.join(staging, entry.relative)
          const relativeCheck = path.relative(staging, destination)
          if (relativeCheck.startsWith('..') || path.isAbsolute(relativeCheck)) {
            throw skillError(
              CODES.PARAM_INVALID,
              `skill package path escapes its directory: ${entry.relative}`,
            )
          }
          await fs.mkdir(path.dirname(destination), { recursive: true })
          await fs.writeFile(destination, data)
          written.push(entry.relative)
        }
        // 归属元数据先写进 staging，再和技能文件一起被同一次 rename 搬到 target：
        // 磁盘上不存在「技能可见但归属缺失」的中间态。
        await fs.writeFile(
          path.join(staging, SKILL_META_FILE),
          JSON.stringify(
            {
              schemaVersion: 1,
              slug,
              providerId,
              skillId: resolvedSkillId,
              marketName: typeof skill.display_name_zh === 'string' ? skill.display_name_zh : null,
              files: written.length,
              installedAt: new Date().toISOString(),
            },
            null,
            2,
          ) + '\n',
          { encoding: 'utf8', mode: 0o600 },
        )
        await fs.rm(target, { recursive: true, force: true })
        await fs.mkdir(root, { recursive: true })
        await renameIntoPlace(staging, target)
      } catch (error) {
        await fs.rm(staging, { recursive: true, force: true }).catch(() => undefined)
        throw error
      }
    },
    {
      lockDir,
      lockTimeoutMs: options.lockTimeoutMs,
      lockStaleMs: options.lockStaleMs,
      force: options.force === true,
    },
  )

  const skillMd = await fs.readFile(path.join(target, 'SKILL.md'), 'utf8').catch(() => '')
  const meta = parseSkillFrontmatter(skillMd)
  return {
    ok: true,
    installed: {
      slug,
      providerId,
      path: target,
      name: meta.name ?? slug,
      displayName: meta.displayName ?? meta.name ?? slug,
      description:
        meta.description ?? (typeof skill.description_zh === 'string' ? skill.description_zh : ''),
      version: meta.version ?? (typeof skill.version === 'string' ? skill.version : null),
      skillId: resolvedSkillId,
      marketName: typeof skill.display_name_zh === 'string' ? skill.display_name_zh : null,
      packagePrefix: prefix === '' ? null : prefix.slice(0, -1),
      filename,
      expiresAt,
    },
    files: written,
    bytes: totalBytes,
    packageBytes: bytes.byteLength,
    fingerprintChecked,
    forcedLock,
    workspaceRoot: resolvedWorkspace,
    projectRoot,
  }
}

/**
 * 卸载一个已安装的技能：删掉 `<projectRoot>/.dsh/skills/<slug>/` 整个目录。
 *
 * 三条纪律：
 *   - **归属先判后删**。`assertSkillOwnership` 会拒绝删别家库装的同名技能（技能目录
 *     跨库共用，`providerId` 对不上就是「这不是我的东西」），并点名归属让用户去那边卸。
 *   - **和安装共用同一把锁**。锁目录名与 `installSkill` 完全一致（`<root>/.lock-<slug>`），
 *     否则「安装中被卸载」会读到半写目录：`fs.rm` 的 recursive 会把对方正在写的
 *     staging 之外的东西一起带走，装完只剩一堆孤儿文件。
 *   - **目录本来就不在 = 成功**（`removed: false`）。卸载是幂等操作，重复点不该报错。
 *
 * 只删 slug 那一层目录，不碰 `.dsh/skills` 本身：同目录下还有别家库的技能，
 * 以及 loader 的目录监听，把根删掉会让下一次安装重建出不同 inode 的根。
 */
export async function uninstallSkill(
  options: UninstallSkillOptions = {},
): Promise<UninstallSkillResult> {
  const raw = typeof options.slug === 'string' ? options.slug.trim() : ''
  if (raw === '') {
    throw skillError(CODES.PARAM_INVALID, 'uninstallSkill 需要 slug', { field: 'slug' })
  }
  const safe = assertSafeEntry(raw)
  if (safe.includes('/')) {
    throw skillError(CODES.PARAM_INVALID, `skill slug must be a single directory name: ${safe}`, {
      field: 'slug',
      slug: safe,
    })
  }
  const providerId =
    typeof options.providerId === 'string' && options.providerId.trim() !== ''
      ? options.providerId.trim()
      : null
  const workspace =
    typeof options.workspace === 'string' && options.workspace.trim() !== ''
      ? options.workspace.trim()
      : process.cwd()
  const projectRoot = await projectRootOf(workspace)
  const root = skillsRoot(projectRoot)
  const target = path.join(root, safe)
  const lockDir = path.join(root, `.lock-${safe}`)
  const removed = await withInstallLock(
    `skill:${safe}`,
    async () => {
      await assertSkillOwnership(target, providerId)
      const existed = await fs
        .stat(target)
        .then((stats) => stats.isDirectory())
        .catch(() => false)
      if (existed !== true) return false
      await fs.rm(target, { recursive: true, force: true })
      return true
    },
    { lockDir, force: options.force === true },
  )
  return {
    ok: true,
    removed,
    slug: safe,
    path: target,
    providerId,
    workspaceRoot: path.resolve(workspace),
    projectRoot,
  }
}
