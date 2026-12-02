/**
 * 豆包「伙伴」（= 专家库）域实现。
 *
 * 数据源是 `aily.doubao.com/play/api/v1/runtime_templates`（飞书 aPaaS 的 play API），
 * 不是 `www.doubao.com/alice/*`——伙伴与技能/插件在豆包前端共用 `/chat/skills` 路由，
 * 但伙伴的数据面完全落在 aily 这一侧。三个事实决定了本文件的形状：
 *
 * 1. 一页 30 条、`total: 96`、靠 `next_page_token` 翻页。契约里的 `listExperts({page, pageSize})`
 *    与上游的「游标 + 固定页长」不是一套东西，所以这里把**整个市场拉全再本地分页**：
 *    96 条一次全量缓存后，翻第 3 页不该再打一次上游（上游按 hottest 排序，翻页期间排名
 *    会变，逐页透传会出现「第 2 页重复第 1 页的条目」）。
 * 2. `welcome_message` / `recommended_instructions` 只存在于 `content`（JSON 字符串）里，
 *    `content_detail` 没有这两个键——早期实现直接读 `content_detail.welcome_message.slice()`
 *    会 `TypeError`。这里两个来源都读，缺就返回空串，绝不假定某个键一定在。
 * 3. 登录态是硬前提：aily 需要 `LARK_SUITE_ACCESS_TOKEN`（2026-12 起 `user_token` 已不再
 *    签发，suite token 单独就够；详见 auth.ts 顶部）。vault 里没有这枚 token 时本域返回
 *    `MARKET_AUTH_REQUIRED`，由视图层折成「error 分区 + 空列表 + 提示」，不是抛错。
 *
 * 安装：伙伴的 `content.tos_path`（如 `claw_template/agent/personal-ppt-expert.zip`）在五个
 * CDN 前缀下全部 404，上游没有可用的下载通道，因此本域**只声明 listExperts/getExpert**，
 * 不声明 installExpert——契约里专家域本来也只有这两个方法，装不了就不要假装能装。
 */

import path from 'node:path'

import {
  clampPage,
  clampPageSize,
  ensureDir,
  readJson,
  removeFileQuietly,
  writeJsonAtomic,
} from '../../core/util.js'
import { CODES, fail } from '../../provider/errors.js'
import type { FailEnvelope, LoggerLike, PlainObject } from '../../types/common.js'
import type { DoubaoAilyGetOptions } from './http.js'

/** 上游固定页长。改它等于改缓存里的翻页次数，不动上游语义。 */
const UPSTREAM_PAGE_SIZE = 30
/** 上限保护：上游当前 4 页，留一倍余量；命中上限说明上游改了分页契约，宁可少拿也不无限打。 */
const MAX_PAGES = 8
/** 缓存文件名，落在 `<provider>/cache/` 下。 */
const CACHE_FILE = 'experts.json'
/** 默认缓存时长：与 workbuddy 的 `cacheTtlMs` 对齐，6 小时。 */
const DEFAULT_TTL_MS = 6 * 60 * 60 * 1000
/** 分页默认值，与视图层 `params.pageSize ?? 24` 保持一致。 */
const DEFAULT_PAGE = 1
const DEFAULT_PAGE_SIZE = 24
const MAX_PAGE_SIZE = 60

/** 简体中文的 language_code。上游用 2052 标 zh-CN、1033 标 en-US。 */
const ZH_CODE = 2052

export interface DoubaoExpertSkillSummary {
  name: string
  description: string
  icon: string
}

export interface DoubaoExpertPackageInfo {
  tosPath: string
  zipMd5: string
  contentHash: string
  commitSha: string
}

export interface DoubaoExpert {
  id: string
  name: string
  displayName: string
  nickname: string
  summary: string
  description: string
  icon: string
  tags: string[]
  category: string[]
  recommendationType: string
  installCount: number
  viewCount: number
  installed: boolean
  welcomeMessage: string
  recommendedInstructions: string[]
  readme: string
  prompt: string
  skills: DoubaoExpertSkillSummary[]
  package: DoubaoExpertPackageInfo
  installable: false
  source: 'aily'
}

export interface DoubaoExpertCategory {
  type: string
  name: string
}

export interface DoubaoExpertsHttp {
  ailyGet: (
    apiPath: string,
    options?: DoubaoAilyGetOptions,
  ) => Promise<{ ok: true; data?: unknown; status?: number } | FailEnvelope>
}

export interface DoubaoExpertsOptions {
  http?: DoubaoExpertsHttp
  cacheDir?: string
  logger?: LoggerLike
  ttlMs?: number
}

export interface ListExpertsParams {
  refresh?: boolean
  query?: string
  category?: string
  page?: number | string
  pageSize?: number | string
}

export interface GetExpertParams {
  id?: string
  refresh?: boolean
}

export type ListExpertsResult =
  | {
      ok: true
      items: DoubaoExpert[]
      total: number
      matchedTotal: number
      hasMore: boolean
      categories: DoubaoExpertCategory[]
      source: 'aily'
    }
  | FailEnvelope

export type GetExpertResult = { ok: true; item: DoubaoExpert } | FailEnvelope

export type ListExpertCategoriesResult = { ok: true; items: DoubaoExpertCategory[] } | FailEnvelope

export interface DoubaoExpertsDomain {
  listExperts: (params?: ListExpertsParams | PlainObject) => Promise<ListExpertsResult>
  getExpert: (params?: GetExpertParams | PlainObject) => Promise<GetExpertResult>
  listExpertCategories: () => Promise<ListExpertCategoriesResult>
  invalidate: () => void
}

interface ExpertsCacheEntry {
  ok?: undefined
  at: number
  experts: DoubaoExpert[]
  categories: DoubaoExpertCategory[]
}

function asRecord(value: unknown): PlainObject | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  return value as PlainObject
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'object' && error !== null && 'message' in error) {
    return String((error as { message?: unknown }).message)
  }
  return String(error)
}

/**
 * 从 `[{language_code, text}]` 里取中文文案，退回英文，再退回空串。
 * 上游两种 i18n 形状都存在（`name_i18n` / `description_i18n`），字段缺失时不要炸。
 */
const pickI18n = function (list: unknown): string {
  if (Array.isArray(list) === false) return ''
  let english = ''
  for (const entry of list) {
    const record = asRecord(entry)
    if (record === null) continue
    const text = typeof record.text === 'string' ? record.text : ''
    if (text === '') continue
    if (Number(record.language_code) === ZH_CODE) return text
    if (english === '') english = text
  }
  return english
}

/**
 * `content` 是 JSON 字符串（不是对象）。解析失败回空对象——一条坏数据不该让整页失败。
 */
const parseContent = function (raw: unknown): PlainObject {
  if (typeof raw !== 'string' || raw === '') return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    return asRecord(parsed) ?? {}
  } catch {
    return {}
  }
}

/**
 * 多语言字典取值：`{"zh-CN": "..."}` / `{"zh-CN": ["..."]}`。
 */
const pickLocale = function <T>(dict: unknown, fallback: T): unknown {
  const record = asRecord(dict)
  if (record === null) return fallback
  if (record['zh-CN'] !== undefined) return record['zh-CN']
  const keys = Object.keys(record)
  const firstKey = keys[0]
  return firstKey !== undefined ? record[firstKey] : fallback
}

const asStringList = function (value: unknown): string[] {
  if (Array.isArray(value) === false) return []
  return value.filter(function (item): item is string {
    return typeof item === 'string' && item !== ''
  })
}

/**
 * 豆包没有 prompt 字段，readme 是公开的工作说明；它必须映射成可挂载提示词，
 * 否则选择只会写 displayName，promptChars 为 0，下一轮对话没有专家人格。
 * 这层同时用于旧磁盘缓存：升级前缓存的条目没有 prompt，读取时要补齐。
 */
const promptFrom = function (readme: unknown, instructions: unknown, summary: unknown): string {
  if (typeof readme === 'string' && readme !== '') return readme
  const list = asStringList(instructions)
  if (list.length > 0) return list.join('\n')
  return typeof summary === 'string' ? summary : ''
}

/**
 * 上游条目 → 本仓专家条目。
 *
 * 只做字段搬运与形状归一，不改写语义：名称、摘要、头像、标签、热度、已装状态照抄上游，
 * `displayName` 与 `name` 同值（视图层 `displayOf()` 优先读 displayName，缺了会退到 name，
 * 两个都给是为了跨库同名加前缀时行为稳定）。
 */
export function describeExpert(raw: unknown): DoubaoExpert {
  const item = asRecord(raw) ?? {}
  const content = parseContent(item.content)
  const detail = asRecord(item.content_detail) ?? {}
  const name =
    typeof item.name === 'string' && item.name !== '' ? item.name : pickI18n(item.name_i18n)
  const summary =
    pickI18n(item.description_i18n) ||
    (typeof item.description === 'string' ? item.description : '')
  const tags =
    asStringList(detail.ai_tags).length > 0
      ? asStringList(detail.ai_tags)
      : asStringList(content.ai_tags)
  const avatar =
    (typeof detail.avatar === 'string' && detail.avatar !== '' ? detail.avatar : '') ||
    (typeof content.avatar === 'string' ? content.avatar : '')
  const welcome = pickLocale(content.welcome_message, '')
  const instructions = pickLocale(content.recommended_instructions, [])
  const readme =
    (typeof detail.readme === 'string' && detail.readme !== '' ? detail.readme : '') ||
    (typeof content.readme === 'string' ? content.readme : '')
  // 豆包伙伴没有可下载的 prompt 字段，readme 就是它公开的完整工作说明。
  // SessionManager 只从 item.prompt 挂专家提示词；不映射这一层的话，选中后
  // promptChars 为 0，界面看似选中、下一轮对话完全没有专家人格。
  const prompt = promptFrom(readme, instructions, summary)
  const skillsRaw = Array.isArray(detail.skills) ? detail.skills : []
  const skills: DoubaoExpertSkillSummary[] = skillsRaw
    .map(asRecord)
    .filter((skill): skill is PlainObject => skill !== null)
    .map(function (skill) {
      return {
        name: typeof skill.name === 'string' ? skill.name : '',
        description: typeof skill.description === 'string' ? skill.description : '',
        icon: typeof skill.icon === 'string' ? skill.icon : '',
      }
    })
  return {
    id: typeof item.id === 'string' ? item.id : '',
    name: name,
    displayName: name,
    nickname: name,
    summary: summary,
    description: summary,
    icon: avatar,
    tags: tags,
    category:
      asStringList(item.all_types).length > 0
        ? asStringList(item.all_types)
        : typeof item.category === 'string' && item.category !== ''
          ? [item.category]
          : [],
    recommendationType:
      typeof item.recommendation_type === 'string' ? item.recommendation_type : '',
    installCount: Number.isFinite(Number(item.install_count)) ? Number(item.install_count) : 0,
    viewCount: Number.isFinite(Number(item.view_count)) ? Number(item.view_count) : 0,
    installed: item.installed === true,
    welcomeMessage: typeof welcome === 'string' ? welcome : '',
    recommendedInstructions: asStringList(instructions),
    readme: readme,
    prompt: prompt,
    skills: skills,
    // 上游给了打包信息，但没有可用的下载通道；如实透出，不承诺能装。
    package: {
      tosPath: typeof content.tos_path === 'string' ? content.tos_path : '',
      zipMd5: typeof content.zip_md5 === 'string' ? content.zip_md5 : '',
      contentHash: typeof content.content_hash === 'string' ? content.content_hash : '',
      commitSha: typeof content.commit_sha === 'string' ? content.commit_sha : '',
    },
    installable: false,
    source: 'aily',
  }
}

/** 查询匹配：名称 / 摘要 / 标签 / 分类任一命中即可，大小写不敏感。 */
const matches = function (expert: DoubaoExpert, query: string): boolean {
  if (query === '') return true
  const needle = query.toLowerCase()
  const haystack = [expert.name, expert.summary].concat(expert.tags, expert.category).join(' ')
  return haystack.toLowerCase().includes(needle)
}

/**
 * 伙伴域。
 */
export function createDoubaoExperts(options: DoubaoExpertsOptions = {}): DoubaoExpertsDomain {
  const http = options.http
  if (
    http === undefined ||
    http === null ||
    typeof http !== 'object' ||
    typeof http.ailyGet !== 'function'
  ) {
    throw new Error('createDoubaoExperts 需要 http（createDoubaoHttp 的返回值）')
  }
  const cacheDir = typeof options.cacheDir === 'string' ? options.cacheDir : ''
  const logger = options.logger ?? {}
  const ttlMs = Number.isFinite(Number(options.ttlMs)) ? Number(options.ttlMs) : DEFAULT_TTL_MS

  /** 进程内缓存：`{at, experts, categories}`。 */
  let memory: ExpertsCacheEntry | null = null

  const cacheFile = cacheDir === '' ? '' : path.join(cacheDir, CACHE_FILE)

  const warn = function (message: string): void {
    if (typeof logger.warn === 'function') logger.warn('[doubao] ' + message)
  }

  const isFresh = function (entry: unknown): boolean {
    const record = asRecord(entry)
    if (record === null) return false
    const at = Number(record.at)
    if (Number.isFinite(at) === false) return false
    return Date.now() - at < ttlMs
  }

  // ensureDir / writeJsonAtomic / readJson 都是 async：漏掉 await 不会报错，只会让缓存
  // 永远写不进去（表现为「每次启动都重新拉一遍 96 个伙伴」），所以这两个函数自身是 async。
  const readDisk = async function (): Promise<ExpertsCacheEntry | null> {
    if (cacheFile === '') return null
    const raw = await readJson<unknown>(cacheFile, null)
    const entry = asRecord(raw)
    if (entry === null || isFresh(entry) === false) return null
    if (Array.isArray(entry.experts) === false) return null
    const experts = (entry.experts as DoubaoExpert[]).map(function (expert) {
      if (expert === null || typeof expert !== 'object') return expert
      if (typeof expert.prompt === 'string' && expert.prompt !== '') return expert
      return {
        ...expert,
        prompt: promptFrom(expert.readme, expert.recommendedInstructions, expert.summary),
      }
    })
    const categories = Array.isArray(entry.categories)
      ? (entry.categories as DoubaoExpertCategory[])
      : []
    return { at: Number(entry.at), experts, categories }
  }

  const writeDisk = async function (entry: ExpertsCacheEntry): Promise<void> {
    if (cacheFile === '') return
    try {
      await ensureDir(cacheDir)
      await writeJsonAtomic(cacheFile, entry)
    } catch (error) {
      warn('伙伴缓存写盘失败：' + errorMessageOf(error))
    }
  }

  /** 拉一页；`pageToken` 为空表示第一页。 */
  const fetchPage = async function (pageToken: string) {
    const query: PlainObject = {
      page_size: UPSTREAM_PAGE_SIZE,
      order_type: 'hottest',
      recommendation_types: ['personal_agent', 'agent_squad'],
      source_type: 'default',
    }
    if (pageToken !== '') query.page_token = pageToken
    return http.ailyGet('/play/api/v1/runtime_templates', {
      svcMethod: 'AilyCanvasService_ListRuntimeTemplates',
      query: query,
    })
  }

  /** 拉全量：从第一页顺游标翻到底，最多 MAX_PAGES 页。 */
  const fetchAll = async function (): Promise<
    { ok: true; experts: DoubaoExpert[]; total: number; pages: number } | FailEnvelope
  > {
    const experts: DoubaoExpert[] = []
    let pageToken = ''
    let pages = 0
    let total = 0
    while (pages < MAX_PAGES) {
      const page = await fetchPage(pageToken)
      if (page.ok === false) return page
      const pageData = asRecord(page.data)
      const data = asRecord(pageData?.data) ?? pageData ?? {}
      const templates = Array.isArray(data.templates) ? data.templates : []
      for (const raw of templates) {
        const expert = describeExpert(raw)
        if (expert.id !== '') experts.push(expert)
      }
      pages += 1
      total = Number.isFinite(Number(data.total)) ? Number(data.total) : experts.length
      const next = typeof data.next_page_token === 'string' ? data.next_page_token : ''
      if (data.has_more !== true || next === '') break
      pageToken = next
    }
    return { ok: true, experts: experts, total: total, pages: pages }
  }

  /** 伙伴分类轴（13 个）。失败不影响列表——分类只是筛选辅助。 */
  const fetchCategories = async function (): Promise<DoubaoExpertCategory[]> {
    const result = await http.ailyGet('/play/api/v1/runtime_template_types', {
      svcMethod: 'AilyCanvasService_ListRuntimeTemplateTypes',
      query: { type: 'agent_template_types' },
    })
    if (result.ok === false) return []
    const resultData = asRecord(result.data)
    const data = asRecord(resultData?.data) ?? resultData ?? {}
    const types = Array.isArray(data.types) ? data.types : []
    return types
      .map(asRecord)
      .filter((entry): entry is PlainObject => entry !== null)
      .map(function (entry) {
        return {
          type: typeof entry.type === 'string' ? entry.type : '',
          name: typeof entry.name === 'string' ? entry.name : '',
        }
      })
      .filter(function (entry) {
        return entry.type !== ''
      })
  }

  /** 取全量（内存 → 磁盘 → 上游）。 */
  const load = async function (loadOptions?: {
    refresh?: boolean
  }): Promise<ExpertsCacheEntry | FailEnvelope> {
    const refresh = loadOptions?.refresh === true
    if (refresh === false && memory !== null && isFresh(memory)) return memory
    if (refresh === false) {
      const disk = await readDisk()
      if (disk !== null) {
        memory = disk
        return memory
      }
    }
    const result = await fetchAll()
    if (result.ok === false) return result
    const categories = await fetchCategories()
    memory = { at: Date.now(), experts: result.experts, categories: categories }
    await writeDisk(memory)
    return memory
  }

  /**
   * 专家列表。分页在本地做：上游是游标分页 + 按热度排序，逐页透传会在翻页期间错位。
   */
  const listExperts = async function (
    params: ListExpertsParams | PlainObject = {},
  ): Promise<ListExpertsResult> {
    const loaded = await load({ refresh: params.refresh === true })
    if (loaded.ok === false) return loaded
    const query = typeof params.query === 'string' ? params.query.trim() : ''
    const category = typeof params.category === 'string' ? params.category.trim() : ''
    let matched = loaded.experts
    if (query !== '') {
      matched = matched.filter(function (expert) {
        return matches(expert, query)
      })
    }
    if (category !== '') {
      matched = matched.filter(function (expert) {
        return expert.category.includes(category)
      })
    }
    const page = clampPage(params.page, DEFAULT_PAGE)
    const pageSize = clampPageSize(params.pageSize, DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE)
    const start = (page - 1) * pageSize
    const items = matched.slice(start, start + pageSize)
    return {
      ok: true,
      items: items,
      total: matched.length,
      matchedTotal: matched.length,
      hasMore: start + pageSize < matched.length,
      categories: loaded.categories,
      source: 'aily',
    }
  }

  /**
   * 单个专家。先走缓存全量再按 id 找——上游没有「按 id 取一条」的端点，
   * 且 96 条一次拉全比逐个 id 打上游便宜。
   */
  const getExpert = async function (
    params: GetExpertParams | PlainObject = {},
  ): Promise<GetExpertResult> {
    const id = typeof params.id === 'string' ? params.id.trim() : ''
    if (id === '') {
      return fail(CODES.PARAM_INVALID, 'getExpert 需要字符串 id', { field: 'id' })
    }
    const loaded = await load({ refresh: params.refresh === true })
    if (loaded.ok === false) return loaded
    for (const expert of loaded.experts) {
      if (expert.id === id) return { ok: true, item: expert }
    }
    return fail(
      CODES.EXPERT_NOT_FOUND,
      '豆包伙伴市场里没有 id 为 ' + JSON.stringify(id) + ' 的伙伴',
      {
        providerId: 'doubao',
        expertId: id,
      },
    )
  }

  return {
    listExperts: listExperts,
    getExpert: getExpert,
    listExpertCategories: async function (): Promise<ListExpertCategoriesResult> {
      const loaded = await load({})
      if (loaded.ok === false) return loaded
      return { ok: true, items: loaded.categories }
    },
    /**
     * 供登录动作成功后主动失效缓存，避免用户刚登录仍看到旧的空态。
     *
     * 必须连磁盘快照一起删：只清 `memory` 时盘上 `experts.json` 仍在 TTL 内，
     * 下一次 load() 会把它读回来 —— 用户刚扫码登录、界面却还是旧的空态/旧数据，
     * 看起来就像「登录没生效」。删盘 fire-and-forget 以保持同步签名。
     */
    invalidate: function (): void {
      memory = null
      void removeFileQuietly(cacheFile)
    },
  }
}
