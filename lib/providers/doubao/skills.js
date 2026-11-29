import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { CODES, fail } from '../../provider/errors.js'
import {
  ensureDir,
  nowIso,
  readJson,
  removeFileQuietly,
  truncate,
  writeJsonAtomic,
} from '../../util.js'
import { projectRootOf, skillSlug, withInstallLock } from '../../skill-install.js'

/**
 * 豆包技能市场（`skillMarket` 域）。
 *
 * 三条实测结论决定了这里的形状，别按「常见市场 API」的直觉改：
 *
 * 1. 豆包市场是按「技能包」组织的（企业微信、钉钉、腾讯会议…），一个包里有 1~5 个技能；
 *    真正可安装、可被引用的是技能（`skill_id` + `name` slug）。所以这里把包拍平成技能条目，
 *    包信息作为附加字段（`packageId`/`packageName`/`packageSkillCount`）挂上去，让界面能显示
 *    「企业微信 · 企业微信」这种归属关系，但安装单位仍是技能。
 * 2. 云端**没有整包下载通道**：`get_download_link` 恒返 `data:null`、`batch_get_package_urls`
 *    恒返 `packages:[]`。唯一能拿到正文的是 `manage/get_detail` 的 `include_markdown:true`
 *    （实测 6/6 技能都返回完整 SKILL.md）。因此安装分三级：本地 `.skills` 目录有就整包复制
 *    （含 references/scripts），没有就只落 SKILL.md 并在结果里标 `partial:true`。
 * 3. `store/list` 的包轴**没有分类维度**，分类只存在于插件轴（`store/list_featured_categories`）。
 *    所以 `category` 参数直接报不可用，而不是悄悄忽略——静默忽略会让人以为筛过了。
 */

const SKILL_TYPE = 5
const ITEM_TYPE_PACKAGE = 2
const ITEM_TYPE_PLUGIN = 3
const FEATURED_ROOT_ID = '354496512258'
const UPSTREAM_PAGE_SIZE = 50
const MAX_PAGES = 8
const CACHE_FILE = 'skills.json'
const DEFAULT_TTL_MS = 6 * 60 * 60 * 1000
const DEFAULT_PAGE = 1
const DEFAULT_PAGE_SIZE = 24
const MAX_PAGE_SIZE = 60
const SUMMARY_MAX = 220
const MAX_COPY_ENTRIES = 500
const SKILL_META_FILE = '.bazaar-skill.json'
const SKILLS_DIR = path.join('.dsh', 'skills')
const STORE_LIST = '/alice/office/skills/manage/store/list'
const FEATURED_CATEGORIES = '/alice/office/skills/manage/store/list_featured_categories'
const SKILL_DETAIL = '/alice/office/skills/manage/get_detail'

function clampPage(value) {
  const n = Number(value)
  return Number.isFinite(n) ? Math.max(1, Math.floor(n)) : DEFAULT_PAGE
}

function clampPageSize(value) {
  const n = Number(value)
  return Number.isFinite(n)
    ? Math.min(Math.max(1, Math.floor(n)), MAX_PAGE_SIZE)
    : DEFAULT_PAGE_SIZE
}

function asText(value) {
  return typeof value === 'string' ? value : ''
}

function describeConnector(raw) {
  const config = raw?.mcp_config
  const hasConfig = config !== null && typeof config === 'object'
  return {
    id: String(raw?.connector_id ?? ''),
    name: asText(raw?.display_name) || asText(raw?.name),
    hasConfig,
    transport: hasConfig ? Number(config.transport_type ?? 0) : 0,
  }
}

/**
 * 把一个上游技能条目拍成契约条目。
 *
 * `displayName` 必须给值：视图层的 `displayOf()` 按
 * `displayName → nickname → name → id` 取第一个非空值拼 `qualifiedName`，
 * 全空会让条目在跨库列表里变成无名项。
 */
export function describeSkill(skill, pkg = {}) {
  const slug = asText(skill?.name)
  const displayName = asText(skill?.display_name) || slug
  const rawSummary = asText(skill?.display_description) || asText(skill?.description)
  const connectors = Array.isArray(pkg?.connectors) ? pkg.connectors.map(describeConnector) : []
  return {
    id: String(skill?.skill_id ?? slug),
    slug,
    name: displayName,
    displayName,
    nickname: slug,
    // truncate() 返回的是 { text, truncated } 而不是字符串：直接赋值会让 summary 变成
    // 对象，列表里显示成 [object Object]，本地过滤也匹配不到任何关键词。
    summary: truncate(rawSummary, SUMMARY_MAX).text,
    icon: asText(pkg?.icon),
    version: asText(skill?.version),
    installStatus: Number(skill?.install_status ?? 0),
    enabled: skill?.enabled === true,
    usageCount: Number(skill?.usage_count ?? 0),
    installCount: Number(skill?.install_count ?? 0),
    packageId: String(pkg?.skill_package_id ?? ''),
    packageName: asText(pkg?.name),
    packageSkillCount: Number(pkg?.skill_count ?? 0),
    connectors,
    source: 'doubao',
  }
}

function matches(item, query) {
  const hay = [item.displayName, item.slug, item.summary, item.packageName, item.version]
    .join(' ')
    .toLowerCase()
  return hay.includes(query)
}

async function countEntries(dir, budget) {
  let total = 0
  const queue = [dir]
  while (queue.length > 0 && total < budget) {
    const current = queue.shift()
    let entries
    try {
      entries = await fsp.readdir(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      total += 1
      if (total >= budget) break
      if (entry.isDirectory()) queue.push(path.join(current, entry.name))
    }
  }
  return total
}

async function readSkillMeta(dir) {
  try {
    const text = await fsp.readFile(path.join(dir, SKILL_META_FILE), 'utf8')
    const parsed = JSON.parse(text)
    return parsed !== null && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

/**
 * @param {object} options
 * @param {object} options.http `createDoubaoHttp` 的返回值
 * @param {object} options.paths `doubaoPaths` 的返回值（要 `cacheDir`/`localSkillsDir`/`root`）
 */
export function createDoubaoSkills(options = {}) {
  const http = options.http
  if (http === null || typeof http !== 'object' || typeof http.post !== 'function') {
    throw new Error('createDoubaoSkills 需要 http（createDoubaoHttp 的返回值）')
  }
  const paths = options.paths ?? {}
  const logger = options.logger
  const ttlMs = Number.isFinite(Number(options.ttlMs)) ? Number(options.ttlMs) : DEFAULT_TTL_MS
  const cacheDir = asText(paths.cacheDir)
  const cacheFile = cacheDir === '' ? '' : path.join(cacheDir, CACHE_FILE)
  const localSkillsDir = asText(paths.localSkillsDir)
  const lockDir = asText(paths.root) === '' ? '' : path.join(paths.root, '.locks')

  let memory = null

  function fresh(snapshot) {
    return snapshot !== null && Date.now() - snapshot.fetchedAt < ttlMs
  }

  async function readCache() {
    if (cacheFile === '') return null
    const raw = await readJson(cacheFile, null)
    if (raw === null || typeof raw !== 'object' || !Array.isArray(raw.items)) return null
    return raw
  }

  async function writeCache(snapshot) {
    if (cacheFile === '') return
    try {
      await ensureDir(cacheDir)
      await writeJsonAtomic(cacheFile, snapshot)
    } catch (error) {
      if (logger !== undefined && typeof logger.warn === 'function') {
        logger.warn('豆包技能缓存写盘失败（不影响本次结果）：' + error.message)
      }
    }
  }

  /**
   * 作废缓存。**必须连磁盘快照一起删。**
   *
   * 只清 `memory` 的话，盘上那份 `skills.json` 还在 TTL 内，下一次 load() 会把它
   * 原样读回来 —— invalidate() 名义上生效、实际什么都没变，要等 TTL 到期才自愈。
   * 这就是「分页修好之后技能仍然只有 71 条」的真因：上游早就是 203 条了，读回的是
   * 修复前那份 71 条的快照。
   *
   * 保持同步签名（调用方 `provider.actions.invalidate()` 是同步的），删盘 fire-and-forget：
   * 删除失败不影响「内存已清」这个立即生效的部分，下次 load() 最多再读一次旧盘。
   */
  function invalidate() {
    memory = null
    void removeFileQuietly(cacheFile)
  }

  async function fetchPackages() {
    const collected = []
    let pageToken = ''
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const outcome = await http.post(STORE_LIST, {
        keyword: '',
        skill_packages_query: {
          page_size: UPSTREAM_PAGE_SIZE,
          page_token: pageToken,
          preview_skill_limit: 20,
        },
        skill_type_filters: [SKILL_TYPE],
        item_type_filters: [ITEM_TYPE_PACKAGE],
      })
      if (outcome.ok !== true) return outcome
      const block = outcome.data?.data?.skill_packages ?? {}
      const packages = Array.isArray(block.items) ? block.items : []
      for (const pkg of packages) {
        const skills = Array.isArray(pkg?.skills) ? pkg.skills : []
        for (const skill of skills) {
          if (asText(skill?.name) === '') continue
          collected.push(describeSkill(skill, pkg))
        }
      }
      // 上游翻页游标叫 next_page_token（实测 skill_packages 的键只有
      // has_more/items/next_page_token/total）；读 page_token 会恒得空串，
      // 于是每轮都拿第一页 —— 表现为「技能只有 71 条」而不是报错。
      pageToken = asText(block.next_page_token)
      if (block.has_more !== true || pageToken === '') break
    }
    return { ok: true, items: collected }
  }

  async function fetchCategories() {
    const outcome = await http.post(FEATURED_CATEGORIES, {
      skill_type_filters: [SKILL_TYPE],
      category_id: FEATURED_ROOT_ID,
      item_type_filters: [ITEM_TYPE_PLUGIN],
    })
    if (outcome.ok !== true) return []
    const categories = outcome.data?.data?.categories
    if (!Array.isArray(categories)) return []
    return categories
      .map((entry) => entry?.category)
      .filter((category) => category !== null && typeof category === 'object')
      .map((category) => ({
        id: String(category.id ?? ''),
        name: asText(category.name),
        order: Number(category.order ?? 0),
        isFeatured: category.is_featured === true,
      }))
      .filter((category) => category.id !== '' && category.name !== '')
  }

  async function load(loadOptions = {}) {
    if (loadOptions.refresh !== true) {
      if (fresh(memory)) return { ok: true, ...memory }
      const cached = await readCache()
      if (fresh(cached)) {
        memory = cached
        return { ok: true, ...cached }
      }
    }
    const packages = await fetchPackages()
    if (packages.ok !== true) return packages
    const categories = await fetchCategories()
    const snapshot = { items: packages.items, categories, fetchedAt: Date.now() }
    memory = snapshot
    await writeCache(snapshot)
    return { ok: true, ...snapshot }
  }

  async function listSkills(params = {}) {
    if (asText(params.category) !== '') {
      return fail(
        CODES.PARAM_INVALID,
        '豆包技能包轴没有分类维度：category 筛选不可用，请改用 query 关键字（分类只存在于插件轴）',
        { field: 'category' },
      )
    }
    const snapshot = await load({ refresh: params.refresh === true })
    if (snapshot.ok !== true) return snapshot
    const query = asText(params.query).trim().toLowerCase()
    const page = clampPage(params.page)
    const pageSize = clampPageSize(params.pageSize)
    const matched =
      query === '' ? snapshot.items : snapshot.items.filter((it) => matches(it, query))
    const start = (page - 1) * pageSize
    const items = matched.slice(start, start + pageSize)
    return {
      ok: true,
      items,
      total: items.length,
      matchedTotal: matched.length,
      hasMore: start + items.length < matched.length,
      categories: snapshot.categories,
      source: 'doubao',
    }
  }

  async function fetchDetail(skillId) {
    const outcome = await http.post(SKILL_DETAIL, {
      skill_id: skillId,
      skill_type: SKILL_TYPE,
      include_markdown: true,
    })
    if (outcome.ok !== true) return outcome
    const data = outcome.data?.data ?? {}
    return {
      ok: true,
      skill: data.skill ?? {},
      markdown: asText(data.skill_markdown),
    }
  }

  async function installSkill(params = {}) {
    const providerId = asText(params.providerId) || 'doubao'
    const skillId = asText(params.skillId)
    if (skillId === '') {
      return fail(CODES.PARAM_INVALID, 'installSkill 需要字符串 skillId', { field: 'skillId' })
    }
    const workspace = asText(params.workspace)
    if (workspace === '') {
      return fail(
        CODES.PARAM_INVALID,
        'installSkill 需要 workspace（技能装到该项目的 .dsh/skills）',
        {
          field: 'workspace',
        },
      )
    }

    const detail = await fetchDetail(skillId)
    if (detail.ok !== true) return detail
    const upstream = detail.skill
    let slug = ''
    try {
      slug = skillSlug({ name: asText(upstream.name), skill_id: skillId })
    } catch (error) {
      return fail(error.code ?? CODES.SKILL_SLUG_INVALID, error.message, error.details ?? {})
    }

    const root = await projectRootOf(workspace)
    const target = path.join(root, SKILLS_DIR, slug)
    const force = params.force === true

    return withInstallLock(
      'doubao:' + slug,
      async () => {
        const existing = await readSkillMeta(target)
        if (existing !== null && existing.providerId !== providerId) {
          return fail(
            CODES.SKILL_NAME_CONFLICT,
            'skill ' +
              slug +
              ' 已经由 provider ' +
              String(existing.providerId) +
              ' 安装，本次来自 ' +
              providerId +
              '；技能目录跨库共用，改去解冲突请先在 ' +
              String(existing.providerId) +
              ' 侧卸载',
            { slug, existingProviderId: existing.providerId, providerId },
          )
        }
        if (existing !== null && force !== true) {
          return {
            ok: true,
            slug,
            installedPath: target,
            providerId,
            mode: 'existing',
            partial: existing.partial === true,
            message: '技能 ' + slug + ' 已安装在本项目，未覆盖（force:true 可重装）',
          }
        }

        let mode
        let partial = false
        let files
        const localSource = localSkillsDir === '' ? '' : path.join(localSkillsDir, slug)
        const hasLocal = localSource !== '' && fs.existsSync(localSource)

        if (existing !== null && force === true) {
          await fsp.rm(target, { recursive: true, force: true })
        }

        if (hasLocal) {
          await ensureDir(path.dirname(target))
          await fsp.cp(localSource, target, { recursive: true, force: true })
          mode = 'local-copy'
          files = await countEntries(target, MAX_COPY_ENTRIES)
        } else if (detail.markdown !== '') {
          await ensureDir(target)
          await fsp.writeFile(path.join(target, 'SKILL.md'), detail.markdown, {
            encoding: 'utf8',
            mode: 0o600,
          })
          mode = 'markdown-only'
          partial = true
          files = 1
        } else {
          return fail(
            CODES.MARKET_UNAVAILABLE,
            '技能 ' +
              slug +
              ' 既不在本机豆包客户端的 .skills 目录里，云端也没有返回 SKILL.md 正文；没有可安装的内容',
            { slug, skillId, localSource },
          )
        }

        const meta = {
          schemaVersion: 1,
          slug,
          providerId,
          skillId,
          marketName: 'doubao',
          partial,
          mode,
          version: asText(upstream.version),
          installedAt: nowIso(),
        }
        await writeJsonAtomic(path.join(target, SKILL_META_FILE), meta)

        return {
          ok: true,
          slug,
          installedPath: target,
          providerId,
          mode,
          partial,
          files,
          version: meta.version,
          message:
            mode === 'markdown-only'
              ? '已写入 SKILL.md（仅正文）：豆包云端没有整包下载通道，references/ 与 scripts/ 未随之落地'
              : '已从本机豆包客户端 .skills 目录整包复制',
        }
      },
      lockDir === '' ? {} : { lockDir },
    )
  }

  return { listSkills, installSkill, load, invalidate }
}

export async function listSkillCategories(http) {
  if (http === null || typeof http !== 'object' || typeof http.post !== 'function') {
    return []
  }
  const outcome = await http.post(FEATURED_CATEGORIES, {
    skill_type_filters: [SKILL_TYPE],
    category_id: FEATURED_ROOT_ID,
    item_type_filters: [ITEM_TYPE_PLUGIN],
  })
  if (outcome.ok !== true) return []
  const categories = outcome.data?.data?.categories
  if (!Array.isArray(categories)) return []
  return categories
    .map((entry) => entry?.category)
    .filter((category) => category !== null && typeof category === 'object')
    .map((category) => ({ id: String(category.id ?? ''), name: asText(category.name) }))
    .filter((category) => category.id !== '' && category.name !== '')
}
