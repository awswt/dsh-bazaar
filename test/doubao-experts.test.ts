/**
 * 豆包伙伴（专家）域的用例。
 *
 * 这个域有两处与契约不一致，必须在这里钉死，否则线上表现是「翻页翻出重复条目」或
 * 「明明有 96 个伙伴，界面上只显示 30 个」：
 *
 * 1. **上游是游标分页，契约是页码分页。** 上游一页 30 条、带 `next_page_token`、按热度
 *    排序。若把 `page` 直接透传上去，用户翻第 2 页时热度排名已经变了，第 1 页出现过的
 *    条目会再次出现、另一些永远看不到。所以实现是「一次拉全、本地切页」——这里用假 http
 *    造 3 页游标，断言第 2 页不重复、`hasMore` 在最后一页变 false，且翻页期间上游只被
 *    打过一次（第二次调用命中内存缓存）。
 *
 * 2. **`welcome_message` 只在 `content` 这个 JSON 字符串里。** `content_detail` 没有这个
 *    键，早前直接读 `content_detail.welcome_message.slice()` 会 `TypeError`。夹具里两个
 *    来源都放了值，断言 `describeExpert` 取到的是 `content` 里那份。
 *
 * 登录态是硬前提：未登录时 `ailyGet` 返 `MARKET_AUTH_REQUIRED`，域必须原样透传这个码
 * （由视图层折成「error 分区 + 空列表 + 提示」），不能吞成空数组——吞掉的话用户看到的是
 * 「豆包没有伙伴」，而真相是「没登录」。
 */

import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { CODES } from '../dist/provider/errors.js'
import { createActiveProviderSet } from '../dist/provider/active-set.js'
import { createDomainDispatcher } from '../dist/provider/dispatch.js'
import { createDomainViews } from '../dist/provider/domains.js'
import { createProviderRegistry } from '../dist/provider/registry.js'
import {
  createDoubaoExperts,
  describeExpert,
  type DoubaoExpertsDomain,
  type DoubaoExpertsHttp,
} from '../dist/providers/doubao/experts.js'
import type { FailEnvelope, PlainObject } from '../dist/types/common.js'
import { tempDir } from './temp.ts'

interface RawExpertFixture extends PlainObject {
  id: string
  content?: string
  content_detail: PlainObject
}

interface FakeHttpOptions {
  pageSize?: number
  failWith?: FailEnvelope
}

interface FakeExpertsHttp extends DoubaoExpertsHttp {
  calls: Array<{ route: string; query: PlainObject }>
}

const HERE = path.dirname(fileURLToPath(import.meta.url))
const FIXTURES = path.join(HERE, 'fixtures', 'doubao')

function readFixture<T = RawExpertFixture[]>(name: string): T {
  return JSON.parse(readFileSync(path.join(FIXTURES, name), 'utf8')) as T
}

/**
 * 假上游：把夹具里的 3 个伙伴按 2 + 1 拆成两页，第二页带 `has_more:false`。
 * `calls` 记录每次请求，用来断言「翻页不打上游」。
 */
function fakeHttp(experts: RawExpertFixture[], options: FakeHttpOptions = {}): FakeExpertsHttp {
  const calls: Array<{ route: string; query: PlainObject }> = []
  const pageSize = options.pageSize ?? 2
  return {
    calls,
    async ailyGet(route, params) {
      calls.push({ route, query: params?.query ?? {} })
      if (options.failWith !== undefined) return options.failWith
      if (route.endsWith('/runtime_template_types')) {
        return { ok: true, data: { data: { types: readFixture<unknown[]>('expert-types.json') } } }
      }
      const token = String(params?.query?.page_token ?? '')
      const start = token === '' ? 0 : Number(token)
      const slice = experts.slice(start, start + pageSize)
      const next = start + pageSize < experts.length ? String(start + pageSize) : ''
      return {
        ok: true,
        data: {
          data: {
            templates: slice,
            total: experts.length,
            has_more: next !== '',
            next_page_token: next,
          },
        },
      }
    },
  }
}

function contractStack(domain: DoubaoExpertsDomain) {
  const persisted = new Map<string, string[]>()
  const session = {
    async readActive(sessionId: string) {
      return persisted.get(sessionId)
    },
    async writeActive(sessionId: string, ids: readonly string[]) {
      persisted.set(sessionId, ids.slice())
      return { ok: true as const, activeProviders: ids.slice() }
    },
    async clearProvider() {
      return { ok: true as const }
    },
  }
  const registry = createProviderRegistry({ session })
  const active = createActiveProviderSet(registry, { session, defaultProvider: '' })
  const dispatcher = createDomainDispatcher(registry, {
    // 与原 .mjs 用例行为等价：原先传入的是返回 Promise 的 activeFor(sessionId)，
    // 分发器按 Array.isArray 判定后始终按「空活跃集」处理；这里直接给出同样的空列表。
    resolveActive: () => [],
  })
  const views = createDomainViews({ registry, active, dispatcher })
  return {
    registry,
    active,
    views,
    async boot() {
      await registry.register({
        apiVersion: 1,
        id: 'doubao',
        displayName: '豆包',
        capabilities: {
          expertMarket: true,
          skillMarket: false,
          memoryMarket: false,
          connectorMarket: false,
          account: false,
        },
        impl: { expertMarket: { listExperts: domain.listExperts, getExpert: domain.getExpert } },
      })
      await active.setActive('s1', ['doubao'])
    },
  }
}

test('getExpert：真正经过 domain 契约层仍返回 {item}，不能列表能看、选择失败', async () => {
  const experts = readFixture('experts-sample.json')
  const firstExpert = experts[0]
  assert.ok(firstExpert !== undefined)
  const domain = createDoubaoExperts({ http: fakeHttp(experts) })
  const stack = contractStack(domain)
  await stack.boot()
  const outcome = await stack.views.getExpert({ providerId: 'doubao', id: firstExpert.id })
  assert.equal(outcome.ok, true)
  if (!outcome.ok) return
  const item = outcome.item as PlainObject
  assert.equal(item.id, firstExpert.id)
  assert.equal(item.name, 'PPT 制作专家')
  assert.equal(String(item.prompt).startsWith('## 核心场景'), true)
})

test('describeExpert 把上游 19 个键映射成视图层认识的形状', () => {
  const raw = readFixture('experts-sample.json')[0]
  assert.ok(raw !== undefined)
  const expert = describeExpert(raw)
  assert.equal(expert.id, raw.id)
  assert.equal(expert.name, 'PPT 制作专家')
  // 视图层 displayOf() 优先读 displayName；给空会让 qualifiedName 变成空串。
  assert.equal(expert.displayName, 'PPT 制作专家')
  assert.equal(expert.summary.startsWith('把零散思路'), true)
  assert.equal(expert.icon.startsWith('https://'), true)
  assert.equal(expert.tags.length, 3)
  assert.deepEqual(expert.category, ['工作伙伴', '办公提效'])
  assert.equal(expert.installCount, 297842)
  assert.equal(expert.installed, false)
  assert.equal(expert.skills.length, 5)
  // 专家包在五个 CDN 前缀下都 404，本域不假装能装。
  assert.equal(expert.installable, false)
  assert.equal(expert.source, 'aily')
  // 没有 prompt 字段的库必须把公开 readme 映射成可挂载提示词，
  // 否则选择成功但 promptChars=0，下一轮对话完全没有专家人格。
  assert.equal(expert.prompt.startsWith('## 核心场景'), true)
  assert.equal(expert.prompt, expert.readme)
})

test('welcomeMessage 从 content 里取，content_detail 没有这个键也不报错', () => {
  const raw = readFixture('experts-sample.json')[0]
  assert.ok(raw !== undefined)
  // 夹具事实：content_detail 只有 skills/recommended_instructions/avatar/ai_tags/readme。
  assert.equal(raw.content_detail.welcome_message, undefined)
  const expert = describeExpert(raw)
  assert.equal(expert.welcomeMessage.startsWith('你好，我是你的'), true)
})

test('content 不是合法 JSON 时降级为空串，不让一条坏数据拖垮整页', () => {
  const raw = readFixture('experts-sample.json')[0]
  assert.ok(raw !== undefined)
  const broken = { ...raw, content: '{not json' }
  const expert = describeExpert(broken)
  assert.equal(expert.id, raw.id)
  assert.equal(expert.welcomeMessage, '')
})

test('游标分页：拉全两页后本地切页，第 2 页不重复第 1 页', async () => {
  const experts = readFixture('experts-sample.json')
  const http = fakeHttp(experts)
  const domain = createDoubaoExperts({ http })

  const first = await domain.listExperts({ page: 1, pageSize: 2 })
  assert.equal(first.ok, true)
  if (!first.ok) return
  assert.equal(first.items.length, 2)
  assert.equal(first.matchedTotal, 3)
  assert.equal(first.hasMore, true)
  assert.deepEqual(
    first.items.map((item) => item.name),
    ['PPT 制作专家', '高级开发工程师'],
  )

  const second = await domain.listExperts({ page: 2, pageSize: 2 })
  assert.equal(second.ok, true)
  if (!second.ok) return
  assert.equal(second.items.length, 1)
  assert.equal(second.hasMore, false)
  assert.deepEqual(
    second.items.map((item) => item.name),
    ['股票分析师'],
  )
  // 两页的 id 不重叠——这是「本地切页而不是逐页透传」的直接证据。
  const ids = new Set([...first.items, ...second.items].map((item) => item.id))
  assert.equal(ids.size, 3)
})

test('翻页不打上游：第二次调用命中缓存，上游只被问过一次', async () => {
  const experts = readFixture('experts-sample.json')
  const http = fakeHttp(experts)
  const domain = createDoubaoExperts({ http })
  await domain.listExperts({ page: 1, pageSize: 2 })
  const afterFirst = http.calls.length
  await domain.listExperts({ page: 2, pageSize: 2 })
  // 第一轮是「2 页模板 + 1 次分类」，第二轮应当一次都不多打。
  assert.equal(http.calls.length, afterFirst)
  assert.equal(afterFirst, 3)
})

test('query 与 category 都在本地过滤，且 matchedTotal 反映过滤后的条数', async () => {
  const experts = readFixture('experts-sample.json')
  const domain = createDoubaoExperts({ http: fakeHttp(experts) })

  const byQuery = await domain.listExperts({ query: '股票', pageSize: 24 })
  assert.equal(byQuery.ok, true)
  if (!byQuery.ok) return
  assert.equal(byQuery.matchedTotal, 1)
  assert.equal(byQuery.items[0]?.name, '股票分析师')

  const byCategory = await domain.listExperts({ category: '办公提效', pageSize: 24 })
  assert.equal(byCategory.ok, true)
  if (!byCategory.ok) return
  assert.equal(byCategory.matchedTotal >= 1, true)
  for (const item of byCategory.items) {
    assert.equal(item.category.includes('办公提效'), true)
  }
})

test('未登录时原样透传 MARKET_AUTH_REQUIRED，不吞成空列表', async () => {
  const failure: FailEnvelope = {
    ok: false,
    code: CODES.MARKET_AUTH_REQUIRED,
    message: '豆包伙伴市场需要浏览器登录态',
  }
  const domain = createDoubaoExperts({ http: fakeHttp([], { failWith: failure }) })
  const outcome = await domain.listExperts({ page: 1 })
  assert.equal(outcome.ok, false)
  if (!outcome.ok) assert.equal(outcome.code, CODES.MARKET_AUTH_REQUIRED)
})

test('getExpert：空 id 报 PARAM_INVALID，找不到报 EXPERT_NOT_FOUND 并带 id', async () => {
  const experts = readFixture('experts-sample.json')
  const firstExpert = experts[0]
  assert.ok(firstExpert !== undefined)
  const domain = createDoubaoExperts({ http: fakeHttp(experts) })

  const noId = await domain.getExpert({})
  assert.equal(noId.ok, false)
  if (!noId.ok) assert.equal(noId.code, CODES.PARAM_INVALID)

  const missing = await domain.getExpert({ id: 'no-such-expert' })
  assert.equal(missing.ok, false)
  if (!missing.ok) {
    assert.equal(missing.code, CODES.EXPERT_NOT_FOUND)
    const details = missing.details as PlainObject | undefined
    assert.equal(details?.expertId ?? missing.expertId, 'no-such-expert')
  }

  const hit = await domain.getExpert({ id: firstExpert.id })
  assert.equal(hit.ok, true)
  if (!hit.ok) return
  // 契约是 `{ item }`，不是 `{ expert }`。domains.getExpert 只读 outcome.item，
  // 返回 expert 会让界面先看到 96 条列表、点选却报「没有返回专家」。
  assert.equal(hit.item.name, 'PPT 制作专家')
  assert.equal(Object.hasOwn(hit, 'expert'), false)
})

test('分类轴失败不影响列表：fetchCategories 出错只返回空分类', async () => {
  const experts = readFixture('experts-sample.json')
  const calls: string[] = []
  const http: DoubaoExpertsHttp = {
    async ailyGet(route) {
      calls.push(route)
      if (route.endsWith('/runtime_template_types')) {
        return { ok: false, code: CODES.MARKET_UNAVAILABLE, message: '分类接口挂了' }
      }
      return {
        ok: true,
        data: {
          data: { templates: experts, total: experts.length, has_more: false, next_page_token: '' },
        },
      }
    },
  }
  const domain = createDoubaoExperts({ http })
  const outcome = await domain.listExperts({ page: 1, pageSize: 24 })
  assert.equal(outcome.ok, true)
  if (!outcome.ok) return
  assert.deepEqual(outcome.categories, [])
  assert.equal(outcome.items.length, 3)
  assert.equal(calls.length > 0, true)
})

test('缓存落盘后可被另一个实例复用（换实例不打上游）', async () => {
  const experts = readFixture('experts-sample.json')
  const cacheDir = await tempDir('bz-doubao-expert-cache-')
  const first = fakeHttp(experts)
  await createDoubaoExperts({ http: first, cacheDir }).listExperts({ page: 1, pageSize: 24 })
  assert.equal(first.calls.length, 3)

  const second = fakeHttp(experts)
  const outcome = await createDoubaoExperts({ http: second, cacheDir }).listExperts({
    page: 1,
    pageSize: 24,
  })
  assert.equal(outcome.ok, true)
  if (!outcome.ok) return
  assert.equal(outcome.items.length, 3)
  // 第二个实例从磁盘读到了缓存，一次上游都没打。
  assert.equal(second.calls.length, 0)
})

test('旧磁盘缓存没有 prompt 字段时，读取侧补出可挂载提示词', async () => {
  const experts = readFixture('experts-sample.json')
  const cacheDir = await tempDir('bz-doubao-expert-cache-prompt-')
  const cacheFile = path.join(cacheDir, 'experts.json')
  const stale = experts.map(function (raw) {
    const item = { ...describeExpert(raw) } as PlainObject
    delete item.prompt
    return item
  })
  writeFileSync(
    cacheFile,
    JSON.stringify({ at: Date.now(), experts: stale, categories: [] }),
    'utf8',
  )

  const http = fakeHttp(experts)
  const outcome = await createDoubaoExperts({ http, cacheDir }).listExperts({
    page: 1,
    pageSize: 24,
  })
  assert.equal(outcome.ok, true)
  if (!outcome.ok) return
  assert.equal(outcome.items.length, 3)
  assert.equal(outcome.items[0]?.prompt.startsWith('## 核心场景'), true)
  // 反向控制：补齐 prompt 不能为了保缓存去重新打上游。
  assert.equal(http.calls.length, 0)
})

test('refresh:true 绕过缓存重新拉取', async () => {
  const experts = readFixture('experts-sample.json')
  const http = fakeHttp(experts)
  const domain = createDoubaoExperts({ http })
  await domain.listExperts({ page: 1 })
  const before = http.calls.length
  await domain.listExperts({ page: 1, refresh: true })
  assert.equal(http.calls.length > before, true)
})

test('invalidate 必须连磁盘快照一起删，否则刚登录仍读回旧空态', async () => {
  const experts = readFixture('experts-sample.json')
  const cacheDir = await tempDir('bz-doubao-expert-invalidate-')
  const first = fakeHttp(experts)
  await createDoubaoExperts({ http: first, cacheDir }).listExperts({ page: 1, pageSize: 24 })
  const cacheFile = path.join(cacheDir, 'experts.json')
  assert.equal(existsSync(cacheFile), true, '前提：第一次拉取应当把快照落盘')

  const second = fakeHttp(experts)
  const domain = createDoubaoExperts({ http: second, cacheDir })
  domain.invalidate()
  // 删盘是 fire-and-forget（保持同步签名），给它一个 tick 落地
  await new Promise<void>((resolve) => setTimeout(resolve, 20))
  assert.equal(existsSync(cacheFile), false, 'invalidate 之后磁盘快照必须不在了')

  const outcome = await domain.listExperts({ page: 1, pageSize: 24 })
  assert.equal(outcome.ok, true)
  assert.equal(second.calls.length > 0, true, '缓存作废后必须重新打上游')
})

test('http 缺少 ailyGet 时构造即报错，不等到第一次调用', () => {
  assert.throws(
    () => createDoubaoExperts({ http: {} as unknown as DoubaoExpertsHttp }),
    /createDoubaoExperts 需要 http/,
  )
})
